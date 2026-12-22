import { createRequire } from 'node:module'
import type {
  ConnectionConfig,
  DbKind,
  ColumnInfo,
  ForeignKeyInfo,
  QueryResult,
  RelationAccess,
  TableConstraintDef,
  TableIndexDef,
  TableInfo,
  TableObjects,
  TablespaceFile,
  TablespaceInfo,
  UserInfo
} from '../../types'
import { explainError, nowMs, quoteIdent, quoteLiteral, toCell, type DbDriver } from './shared'

/**
 * 达梦 DM 驱动。
 *
 * `dmdb` 是达梦官方随数据库安装包一起发的 Node 驱动（npm 上有发布，版本号形如 1.0.52452），
 * 放在 optionalDependencies 里 —— 它带原生 .node，在某些平台/Node ABI 上装不上，
 * 那种情况下其他三种库照用，只有达梦连不了。
 *
 * 它的 API 是照着 oracledb 做的，但有个麻烦：不同小版本的 execute() 既支持
 * "最后一个参数是回调"，也支持"直接返回 Promise"，而且没有文档写清楚哪个版本是哪种。
 * 所以下面统一用 invoke() 两种都接住 —— 这比死记某个版本的签名可靠得多。
 */
export class DmDriver implements DbDriver {
  readonly kind: DbKind = 'dm'
  private mod: any = null
  private conn: any = null

  constructor(private cfg: ConnectionConfig) {}

  /**
   * 用 createRequire 而不是 `import('dmdb')`：
   * 主进程产物是 CJS，rollup 处理动态 import 外部依赖时会包一层 interop，
   * 对原生模块容易出岔子。直接 require 最省事，而且失败能精确捕获。
   */
  private load(): any {
    if (this.mod) return this.mod
    const req = createRequire(__filename)
    this.mod = req('dmdb')
    return this.mod
  }

  async connect(): Promise<string> {
    const dmdb = this.load()
    // 大字段（TEXT 在达梦里就是 CLOB）默认返回 Lob 流对象，会整列显示成 [object Object]。
    // 必须在第一次 execute 之前设好，见函数注释
    tuneLobFetch(dmdb)
    const host = (this.cfg.host || '').trim()
    const port = this.cfg.port || 5236
    const opts = {
      /*
       * 这个版本的 dmdb 只认 connectString。
       *
       * 只给 host / port 两个字段时，它不会报"缺参数"，而是直接往一个默认地址连，
       * 然后抛 `[6001] 网络通信异常` —— 看上去像防火墙 / 证书问题，其实是参数没被读取。
       * 206 上实测：host+port 全失败，换成 `host:port` 立刻连上。
       */
      connectString: `${host}:${port}`,
      host,
      port,
      user: this.cfg.user,
      password: this.cfg.password,
      // dmdb 认 database / dbName 两种写法，都带上
      database: this.cfg.database || undefined,
      dbName: this.cfg.database || undefined,
      // 实例开了通讯加密就必须带证书目录，否则握手直接断（[6001] 网络通信异常）
      sslPath: this.cfg.sslPath || undefined,
      connectTimeout: 15000
    }
    const factory = typeof dmdb.getConnection === 'function' ? 'getConnection' : 'createConnection'
    this.conn = await invoke<any>(dmdb, factory, opts)

    // 版本串拿不到不影响用，失败就算了
    try {
      const r = await this.executeRaw('select banner as v from v$version')
      const first = r?.rows?.[0]
      const v = Array.isArray(first) ? first[0] : first?.V
      if (v) return String(v)
    } catch {
      /* v$version 在部分版本里没有，忽略 */
    }
    return 'DM 达梦'
  }

  async close(): Promise<void> {
    if (!this.conn) return
    const c = this.conn
    this.conn = null
    await invoke(c, 'close').catch(() => undefined)
  }

  private need(): any {
    if (!this.conn) throw new Error('连接已关闭')
    return this.conn
  }

  /**
   * 达梦的 execute 有两种调用形态：
   *   execute(sql, cb)
   *   execute(sql, binds, options, cb)
   * 这里默认走两参形式 —— 我们的 SQL 里不传绑定变量（元数据查询里的名字直接内联转义）。
   * 要带 options 时只能走四参形式，binds 给空对象 {}。
   */
  private executeRaw(sql: string, opts?: Record<string, unknown>): Promise<any> {
    return opts
      ? invoke<any>(this.need(), 'execute', sql, {}, opts)
      : invoke<any>(this.need(), 'execute', sql)
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const t0 = nowMs()
    /*
     * 跟其他库一样：数据库返回什么就显示什么，不在这里把空间字段转 WKT。
     * 但 options 仍要 `extendedMetaData: true` —— 只有它才带回列的 `dbTypeName`
     * （ST_GEOMETRY），结果表格靠这个类型认出空间列，点开单元格时才会去取 WKT
     * （详情区走 readGeomValue → DMGEO2.ST_AsText）。值本身不受影响，列表仍是原始字节。
     */
    const res = await this.executeRaw(sql, { extendedMetaData: true })
    const base = normalize(res)

    if (!base.columns.length) {
      return {
        statement: sql,
        columns: [],
        rows: [],
        rowCount: 0,
        affectedRows: res?.rowsAffected ?? res?.rowsAffectedTotal ?? undefined,
        durationMs: nowMs() - t0
      }
    }

    const columns = base.columns
    const rows = base.rows

    // cap = Infinity 就是"有多少读多少"（设置里已经没有取回上限这一项）
    const cap = maxRows ?? Infinity
    const truncated = rows.length > cap
    // 逐格解包要异步（Lob.getData 返回 Promise），这里 async map 保持行序不变
    const kept = await Promise.all(
      (truncated ? rows.slice(0, cap) : rows).map(async (r) =>
        Promise.all(r.map(async (v) => toCell(await readLob(v))))
      )
    )
    return {
      statement: sql,
      columns,
      rows: kept,
      rowCount: kept.length,
      durationMs: nowMs() - t0,
      truncated
    }
  }

  /**
   * 达梦**有**"数据库"这一层，只是它不像 PG / MySQL 那样一个实例能挂多个库。
   *
   * 官方文档（DM8 系统管理员手册 · 逻辑结构）把"数据库"定义为磁盘上的文件集合
   * （数据文件 / 日志 / 控制文件），"实例"是操作这个库的内存 + 后台线程，
   * 并明确写着"在任何时候，一个实例只能与一个数据库进行关联"。所以这一层恒为
   * 一个节点，名字来自 V$DATABASE.NAME（dminit 时的 DB_NAME），不是实例名。
   *
   * 建库也没有 SQL 入口：`CREATE DATABASE` 不存在，必须用 dminit 初始化新实例，
   * 所以树里这一层只做"显示并承载模式列表"，不给新建 / 改名 / 删除入口。
   */
  async databases(): Promise<string[]> {
    try {
      const r = await this.executeRaw('select name as n from v$database')
      const list = normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
      if (list.length) return list
    } catch {
      /* 极老版本或权限受限读不到 V$DATABASE，往下退 */
    }
    try {
      const r = await this.executeRaw('select sys_context(\'userenv\', \'db_name\') as n from dual')
      const list = normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
      if (list.length) return list
    } catch {
      /* 继续退到配置里的名字 */
    }
    return [this.cfg.database || 'DAMENG']
  }

  async schemas(): Promise<string[]> {
    /*
     * 模式优先读 SYSOBJECTS 的 type$='SCH'。
     *
     * 达梦里"模式"和"用户"是两回事：ALL_USERS 只给用户（各带一个同名模式），
     * 独立创建的模式（206 上的 CTISYS / TEST 就是）在 ALL_USERS 里根本没有，
     * 用 ALL_USERS 当模式列表会少一大截 —— Navicat 的模式树取的就是 SYSOBJECTS 这份。
     */
    try {
      const r = await this.executeRaw(
        "select name as n from sysobjects where type$ = 'SCH' order by 1"
      )
      const list = normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
      if (list.length) return list
    } catch {
      /* 落到下面的兜底 */
    }
    // 兜底：权限受限读不到 SYSOBJECTS 时退回 ALL_USERS（至少能看到用户模式）
    try {
      const r = await this.executeRaw('select username as n from all_users order by 1')
      const list = normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
      if (list.length) return list
    } catch {
      /* 继续往下退 */
    }
    const r = await this.executeRaw(
      "select name as n from sysobjects where type$ = 'SCH' order by 1"
    )
    return normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
  }

  /**
   * 表空间：库直接下属的存储单元，和"模式"平级（不是模式的子节点）。
   *
   * 建表时 `TABLESPACE x` 决定数据落到哪个数据文件，官方管理工具的"表空间模块"
   * 也是跟在库下面的 —— 所以树里必须有这一层，否则看不到容量和数据文件。
   *
   * 两份字典拼起来才够用：V$TABLESPACE 给名字 / 类型 / 总容量 / 已用容量，
   * DBA_DATA_FILES 给每个数据文件的路径 / 大小 / 是否自动扩展。不用 V$DATAFILE：
   * 它没有表空间名列（只有 GROUP_ID），JOIN 起来容易错位。
   */
  async tablespaces(_database?: string): Promise<TablespaceInfo[]> {
    const ts = await this.executeRaw(
      'select name, type$, total_size, used_size from v$tablespace order by 1'
    )
    /*
     * 容量单位是**页**，不是 MB。
     *
     * 实测：MAIN 的 TOTAL_SIZE = 8192，本库页大小 16KB，8192 × 16KB = 128MB，
     * 正好等于 DBA_DATA_FILES 里 MAIN.DBF 的 134217728 字节。按 MB 直接显示
     * 会得到"8 GB"，比真实容量大 64 倍。
     */
    let pageKB = 8
    try {
      const p = await this.executeRaw('select page_size from v$datafile limit 1')
      const bytes = Number(normalize(p).rows[0]?.[0] ?? 0)
      if (bytes >= 1024) pageKB = bytes / 1024
    } catch {
      /* 读不到就按 8KB 估算，比当成 MB 强得多 */
    }
    const toMB = (pages: unknown) =>
      pages == null ? undefined : Math.round((Number(pages) * pageKB) / 1024)

    const out: TablespaceInfo[] = normalize(ts).rows.map((row) => ({
      name: String(row[0]),
      type: String(row[1] ?? ''),
      sizeMB: toMB(row[2]),
      usedMB: toMB(row[3]),
      files: []
    }))
    /*
     * 文件清单读不到不算整层失败：名字 / 容量已经能显示，
     * 权限受限的账号看不到 DBA_DATA_FILES 是常事。
     */
    try {
      const f = await this.executeRaw(
        'select tablespace_name, file_name, bytes, autoextensible from dba_data_files order by 1, 2'
      )
      const byName = new Map(out.map((t) => [t.name.toUpperCase(), t]))
      for (const row of normalize(f).rows) {
        const owner = byName.get(String(row[0]).toUpperCase())
        if (!owner) continue
        const bytes = Number(row[2] ?? 0)
        const file: TablespaceFile = {
          path: String(row[1]),
          sizeMB: bytes > 0 ? Math.round(bytes / 1048576) : undefined,
          autoExtend: String(row[3] ?? '').toUpperCase() === 'YES'
        }
        owner.files.push(file)
      }
    } catch {
      /* 只显示表空间本身 */
    }
    return out
  }

  /** 库级用户（不是"当前连接用哪个用户"，是库里有哪些用户） */
  async users(_database?: string): Promise<string[]> {
    try {
      const r = await this.executeRaw('select username from dba_users order by 1')
      return normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
    } catch {
      return []
    }
  }

  /**
   * 单个用户的属性。
   *
   * 达梦没有参数绑定（执行层是 execute(sql)），用户名来自字典本身，
   * 这里只做单引号转义。口令读不到明文，不回填。
   * 已授角色在 DBA_ROLE_PRIVS 里，DBA 这类"系统角色"和自定义角色一视同仁。
   */
  async userInfo(_database: string | undefined, name: string): Promise<UserInfo> {
    const safe = name.replace(/'/g, "''")
    const r = await this.executeRaw(
      `select default_tablespace from dba_users where username = '${safe}'`
    )
    const row = normalize(r).rows[0]
    if (!row) throw new Error(`用户 ${name} 不存在`)

    let roles: string[] = []
    try {
      const rr = await this.executeRaw(
        `select granted_role from dba_role_privs where grantee = '${safe}' order by 1`
      )
      roles = normalize(rr).rows.map((x) => String(x[0])).filter(Boolean)
    } catch {
      /* 权限不够读 DBA_ROLE_PRIVS：不是"没有角色"，界面上显示空列表即可 */
    }

    return {
      name,
      defaultTablespace: row[0] ? String(row[0]) : '',
      roles
    }
  }

  /** 库级角色名（DBA_ROLES）。达梦没有 SQL 级角色创建入口之外的差别，这里只要名字 */
  async roleNames(_database?: string): Promise<string[]> {
    try {
      const r = await this.executeRaw('select role from dba_roles order by 1')
      return normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
    } catch {
      return []
    }
  }

  /** 概要文件名。达梦的 DBA_PROFILES 与 Oracle 同构，读不到就只给 DEFAULT */
  async profiles(_database?: string): Promise<string[]> {
    try {
      const r = await this.executeRaw('select distinct profile from dba_profiles order by 1')
      const out = normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
      return out.length ? out : ['DEFAULT']
    } catch {
      return ['DEFAULT']
    }
  }

  async tables(_database: string | undefined, schema: string): Promise<TableInfo[]> {
    /*
     * 表和视图分在两套字典里，UNION 起来一次拿完。
     *
     * 再排掉 `BM$_` 开头的内部表：建了位图索引之后，达梦会给索引单独建一张
     * 位图存储表挂在这个模式下，它没有主键、不能编辑，出现在树里只会让人点进去报错。
     */
    const sql = `
      select owner as schema_name, table_name as table_name, 'table' as kind
        from all_tables
       where owner = ${quoteLiteral(schema)}
         and substr(table_name, 1, 4) <> 'BM$_'
      union all
      select owner as schema_name, view_name as table_name, 'view' as kind
        from all_views where owner = ${quoteLiteral(schema)}
      order by 2`
    const r = await this.executeRaw(sql)
    const out: TableInfo[] = normalize(r).rows.map((row) => ({
      schema: String(row[0]),
      name: String(row[1]),
      kind: String(row[2]) === 'view' ? 'view' : 'table'
    }))

    /*
     * 物化视图单独查：Navicat 的达梦树里它是独立一类（Materialized Views），
     * 和普通视图分开摆。字典优先用 Oracle 兼容的 ALL_MVIEWS；老版本没有这个
     * 视图时退到 SYSOBJECTS 的 subtype$='MATVIEW'。
     *
     * 单独 try 的原因：读不到物化视图不该把表/视图一起打掉（权限、版本都可能缺字典）。
     */
    try {
      const mv = await this.executeRaw(`
        select owner as schema_name, mview_name as table_name
          from all_mviews where owner = ${quoteLiteral(schema)}`)
      for (const row of normalize(mv).rows)
        out.push({ schema: String(row[0]), name: String(row[1]), kind: 'matview' })
    } catch {
      try {
        const mv2 = await this.executeRaw(`
          select owner as schema_name, name as table_name
            from sysobjects
           where type$ = 'SCHOBJ' and subtype$ = 'MATVIEW' and name not like 'SYS%'
             and schid = (select id from sysobjects where type$ = 'SCH' and name = ${quoteLiteral(schema)})`)
        for (const row of normalize(mv2).rows)
          out.push({ schema: String(row[0]), name: String(row[1]), kind: 'matview' })
      } catch {
        /* 两种字典都拿不到：这一版达梦不暴露物化视图，保持表/视图即可 */
      }
    }

    out.sort((a, b) => a.name.localeCompare(b.name))
    return out
  }

  /**
   * 某个模式（达梦的 schema 就是 owner）下的函数名。
   * ALL_OBJECTS 比 SYS.SYSFUNCS 覆盖面广 —— 后者只装系统函数。
   */
  async routines(_database: string | undefined, schema: string): Promise<string[]> {
    const r = await this.executeRaw(`
      select distinct object_name as n
        from all_objects
       where object_type = 'FUNCTION' and owner = ${quoteLiteral(schema)}
       order by 1`)
    return normalize(r).rows.map((row) => String(row[0])).filter(Boolean)
  }

  async columns(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<ColumnInfo[]> {
    const owner = quoteLiteral(schema)
    const name = quoteLiteral(table)

    /*
     * 先按 Oracle 口径把长度 / 精度一起读出来。
     *
     * 只读 DATA_TYPE 的话拿回来的是 `VARCHAR`、`NUMBER`，括号里那截全丢了 ——
     * 设计器里看到 `varchar` 配一个空长度，随便一保存就把 `VARCHAR(50)` 改成
     * 了 `VARCHAR`（达梦会按默认长度建，等于悄悄改了定义）。
     * 老版本达梦 / 权限受限时这条查询可能整条失败，所以退回原来那句。
     */
    let rows: unknown[][] = []
    try {
      const r = await this.executeRaw(`
        select column_name, data_type, data_length, char_length,
               data_precision, data_scale, nullable, data_default
          from all_tab_columns
         where owner = ${owner} and table_name = ${name}
         order by column_id`)
      rows = normalize(r).rows as unknown[][]
    } catch {
      const r = await this.executeRaw(`
        select column_name, data_type, nullable, data_default
          from all_tab_columns
         where owner = ${owner} and table_name = ${name}
         order by column_id`)
      rows = normalize(r).rows as unknown[][]
    }

    /*
     * 标识列（IDENTITY）。
     *
     * 先试 ALL_TAB_IDENTITY_COLS（新版达梦有），没有就落到 SYSCOLUMNS 的位标记 ——
     * 206 那台（V8 2026 版）就没有这个视图，只走第一条的话自增永远读成 false，
     * 打开带 IDENTITY 的表改个别的东西再保存，自增就从建表语句里消失。
     * INFO2 的 bit0 是达梦内部的"标识列"位，bitand 取它。
     */
    let ids = new Set<string>()
    try {
      const id = await this.executeRaw(`
        select column_name
          from all_tab_identity_cols
         where owner = ${owner} and table_name = ${name}`)
      ids = new Set(normalize(id).rows.map((row) => String(row[0]).toUpperCase()))
    } catch {
      try {
        const id = await this.executeRaw(`
          select c.name
            from sysobjects o
            join syscolumns c on c.id = o.id
            join sysobjects s on s.id = o.schid
           where o.name = ${name} and o.subtype$ = 'UTAB'
             and s.name = ${owner} and bitand(c.info2, 1) = 1`)
        ids = new Set(normalize(id).rows.map((row) => String(row[0]).toUpperCase()))
      } catch {
        /* 两个视图都读不到就算了，自增留空 */
      }
    }

    // 列注释。ALL_TAB_COLUMNS 里没有这一栏，得单独查 ALL_COL_COMMENTS
    let comments = new Map<string, string>()
    try {
      const cm = await this.executeRaw(`
        select column_name, comments
          from all_col_comments
         where owner = ${owner} and table_name = ${name}`)
      comments = new Map(
        normalize(cm).rows
          .filter((row) => row[1] != null && String(row[1]).trim() !== '')
          .map((row) => [String(row[0]).toUpperCase(), String(row[1])])
      )
    } catch {
      /* 权限不足时注释就是空的，不影响其余字段 */
    }

    /** 带长度 / 精度的类型原文；DATA_TYPE 里已经带括号的不重复拼 */
    const withArgs = (t: string, len: unknown, prec: unknown, scale: unknown): string => {
      const base = t.trim()
      if (!base || base.includes('(')) return base
      const l = Number(len ?? 0)
      const p = prec == null ? null : Number(prec)
      const s = scale == null ? null : Number(scale)
      if (/^(NUMBER|DECIMAL|NUMERIC)$/i.test(base)) {
        if (p == null || Number.isNaN(p) || p <= 0) return base
        return s && s > 0 ? `${base}(${p},${s})` : `${base}(${p})`
      }
      if (/^(CHAR|VARCHAR|VARCHAR2|NCHAR|NVARCHAR2|BINARY|VARBINARY)$/i.test(base)) {
        return l > 0 ? `${base}(${l})` : base
      }
      return base
    }

    // 主键单独查一次：ALL_TAB_COLUMNS 里没有这个信息
    let pks = new Set<string>()
    try {
      const pk = await this.executeRaw(`
        select cc.column_name
          from all_cons_columns cc
          join all_constraints c
            on c.owner = cc.owner and c.constraint_name = cc.constraint_name
         where c.constraint_type = 'P' and c.owner = ${owner} and c.table_name = ${name}`)
      pks = new Set(normalize(pk).rows.map((row) => String(row[0]).toUpperCase()))
    } catch {
      /* 字典视图权限不足时拿不到主键，不影响列表 */
    }

    return rows.map((row) => {
      const colName = String(row[0] ?? '')
      const base = String(row[1] ?? '')
      // 两条查询的列数不同：8 列是带长度/精度的，4 列是退回的简版
      const rich = row.length >= 8
      return {
        name: colName,
        dataType: rich ? withArgs(base, row[3] ?? row[2], row[4], row[5]) : withArgs(base, null, null, null),
        // Oracle 风格：nullable 是 'Y'/'N' 而不是布尔
        nullable: String(row[rich ? 6 : 2] ?? 'Y').toUpperCase() === 'Y',
        autoIncrement: ids.has(colName.toUpperCase()),
        defaultValue: row[rich ? 7 : 3] == null ? undefined : String(row[rich ? 7 : 3]),
        primaryKey: pks.has(colName.toUpperCase()),
        comment: comments.get(colName.toUpperCase())
      }
    })
  }

  /**
   * 外键列 → 被引用列，走 Oracle 那套 ALL_CONSTRAINTS。
   *
   * 拿不到就当没有（权限不足的账号查不了字典视图很常见），
   * 上层会退回成普通输入框而不是报错。
   */
  async foreignKeys(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<ForeignKeyInfo[]> {
    try {
      const r = await this.executeRaw(`
        select cc.column_name as col_name,
               rc.owner as ref_schema,
               rc.table_name as ref_table,
               rcc.column_name as ref_column
          from all_constraints c
          join all_cons_columns cc
            on cc.owner = c.owner and cc.constraint_name = c.constraint_name
          join all_constraints rc
            on rc.owner = c.r_owner and rc.constraint_name = c.r_constraint_name
          join all_cons_columns rcc
            on rcc.owner = rc.owner and rcc.constraint_name = rc.constraint_name
         where c.constraint_type = 'R'
           and c.owner = ${quoteLiteral(schema)}
           and c.table_name = ${quoteLiteral(table)}
         order by cc.position`)
      return normalize(r).rows.map((row) => ({
        column: String(row[0] ?? ''),
        refSchema: String(row[1] ?? ''),
        refTable: String(row[2] ?? ''),
        refColumn: String(row[3] ?? '')
      }))
    } catch {
      return []
    }
  }

  /**
   * 表上的索引 / 唯一 / 检查 / 外键。
   *
   * 达梦的数据字典是 Oracle 那一套（ALL_INDEXES / ALL_CONSTRAINTS / ALL_CONS_COLUMNS），
   * 但有几处必须处理，否则读出来的东西比读不到更糟：
   *
   * ① 每张表都带一堆内部索引。主键、唯一约束各配一个 `INDEX33xxxxxx`，外键配一个
   *    VIRTUAL 索引，表本身还有个 CLUSTER 索引。不排掉的话，打开一张普通表会看到
   *    四五个"自己没建过"的索引，删掉其中一个等于把主键删了。这里三条规则一起排：
   *    约束里登记的 index_name、`INDEX+纯数字` 的内部命名、index_type 为 VIRTUAL 的。
   * ② ALL_IND_COLUMNS 里没有 CLUSTER 索引的列，内连接之后它们自然不出现。
   * ③ SEARCH_CONDITION 是 LONG 型，不 cast 成 varchar 读回来是空串 ——
   *    检查约束会显示成 `CHECK ()`，一保存就变成语法错。
   */
  async tableObjects(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableObjects> {
    const owner = quoteLiteral(schema)
    const name = quoteLiteral(table)
    const out: TableObjects = { indexes: [], constraints: [], rules: [], triggers: [], options: {} }

    /* ① 约束主体。顺带把每个约束占用的索引名记下来，后面排索引要用 */
    let consRows: unknown[][] = []
    try {
      const r = await this.executeRaw(`
        select constraint_name, constraint_type, index_name,
               r_owner, r_constraint_name, delete_rule,
               cast(search_condition as varchar(4000))
          from all_constraints
         where owner = ${owner} and table_name = ${name}
         order by constraint_name`)
      consRows = normalize(r).rows as unknown[][]
    } catch {
      out.note = '读取约束失败（账号可能没有查询数据字典的权限）'
    }

    /* ② 约束 → 列。一行一列，按约束名归组 */
    const conCols = new Map<string, string[]>()
    try {
      const r = await this.executeRaw(`
        select constraint_name, column_name
          from all_cons_columns
         where owner = ${owner} and table_name = ${name}
         order by constraint_name, position`)
      for (const row of normalize(r).rows as unknown[][]) {
        const key = String(row[0] ?? '')
        const col = String(row[1] ?? '')
        if (!key || !col) continue
        const list = conCols.get(key) ?? []
        list.push(col)
        conCols.set(key, list)
      }
    } catch {
      /* 拿不到列就退化成空括号，界面会显示出来，比编一个假的强 */
    }

    /*
     * ③ 外键的被引用表和列。被引用的表可能在别的模式，所以要单独 join 一次
     *    R_CONSTRAINT_NAME 指向的那个约束 —— 只在本表范围内查是查不到的。
     */
    const fkRef = new Map<string, { schema: string; table: string; cols: string[]; onDelete: string }>()
    try {
      const r = await this.executeRaw(`
        select c.constraint_name, cc.column_name,
               rc.owner, rc.table_name, rcc.column_name, c.delete_rule
          from all_constraints c
          join all_cons_columns cc
            on cc.owner = c.owner and cc.constraint_name = c.constraint_name
          join all_constraints rc
            on rc.owner = c.r_owner and rc.constraint_name = c.r_constraint_name
          join all_cons_columns rcc
            on rcc.owner = rc.owner and rcc.constraint_name = rc.constraint_name
           and rcc.position = cc.position
         where c.constraint_type = 'R'
           and c.owner = ${owner} and c.table_name = ${name}
         order by c.constraint_name, cc.position`)
      for (const row of normalize(r).rows as unknown[][]) {
        const key = String(row[0] ?? '')
        if (!key) continue
        const g = fkRef.get(key) ?? {
          schema: String(row[2] ?? ''),
          table: String(row[3] ?? ''),
          cols: [],
          onDelete: String(row[5] ?? '').toUpperCase()
        }
        g.cols.push(String(row[4] ?? ''))
        fkRef.set(key, g)
      }
    } catch {
      /* 外键退化成空引用列 */
    }

    /* ④ 约束 → 界面上的三种形态。P（主键）归字段页，这里不管 */
    const hiddenIndexes = new Set<string>()
    for (const row of consRows) {
      const type = String(row[1] ?? '').toUpperCase()
      const idx = String(row[2] ?? '').trim()
      if ((type === 'P' || type === 'U') && idx) hiddenIndexes.add(idx.toUpperCase())

      const conName = String(row[0] ?? '')
      const cols = conCols.get(conName) ?? []

      if (type === 'U') {
        out.constraints.push({
          kind: 'unique',
          name: conName,
          body: `UNIQUE (${cols.join(', ')})`
        })
      } else if (type === 'C') {
        const cond = String(row[6] ?? '').trim()
        // 达梦把 NOT NULL 也可能登记成检查约束，那不是"检查"，是字段属性
        if (!cond || /\bis\s+not\s+null\s*$/i.test(cond)) continue
        out.constraints.push({ kind: 'check', name: conName, body: `CHECK (${cond})` })
      } else if (type === 'R') {
        const ref = fkRef.get(conName)
        const refCols = ref?.cols.length ? ref.cols : cols
        const target = ref ? `${ref.schema}.${ref.table}` : ''
        // NO ACTION / RESTRICT 是默认行为，写出来只是噪音
        const rule =
          ref && ref.onDelete && !['NO ACTION', 'RESTRICT'].includes(ref.onDelete)
            ? ` ON DELETE ${ref.onDelete}`
            : ''
        out.constraints.push({
          kind: 'foreignKey',
          name: conName,
          body: `FOREIGN KEY (${cols.join(', ')}) REFERENCES ${target} (${refCols.join(', ')})${rule}`
        })
      }
    }

    /* ⑤ 索引。一行一列，按索引名归组 */
    try {
      const r = await this.executeRaw(`
        select i.index_name, i.index_type, i.uniqueness, ic.column_name, ic.descend
          from all_indexes i
          join all_ind_columns ic
            on ic.index_owner = i.owner and ic.index_name = i.index_name
         where i.table_owner = ${owner} and i.table_name = ${name}
         order by i.index_name, ic.column_position`)
      const groups = new Map<string, TableIndexDef & { cols: string[] }>()
      for (const row of normalize(r).rows as unknown[][]) {
        const idxName = String(row[0] ?? '').trim()
        const idxType = String(row[1] ?? '').toUpperCase()
        if (!idxName) continue
        // 主键 / 唯一约束已经占了「字段」和「唯一」两页，这里不再重复
        if (hiddenIndexes.has(idxName.toUpperCase())) continue
        // 达梦内部命名：INDEX + 对象号
        if (/^INDEX\d+$/i.test(idxName)) continue
        // VIRTUAL 是外键的辅助索引，DOMAIN 是建库时铺的类型索引，都不是用户建的
        if (idxType === 'VIRTUAL' || idxType === 'DOMAIN') continue
        // 只认普通索引和位图索引：CLUSTER 我们能读不能写，显示出来会被误改
        if (idxType !== 'NORMAL' && idxType !== 'BITMAP') continue

        const g = groups.get(idxName) ?? {
          name: idxName,
          unique: String(row[2] ?? '').toUpperCase() === 'UNIQUE',
          // 普通索引给 'normal' 而不是空串：下拉里空串等于「没选」，
          // 界面上会显示成「请选择」，看着像没读回来
          method: idxType === 'BITMAP' ? 'bitmap' : 'normal',
          columns: '',
          cols: []
        }
        const desc = String(row[4] ?? '').toUpperCase() === 'DESC' ? ' DESC' : ''
        g.cols.push(String(row[3] ?? '') + desc)
        groups.set(idxName, g)
      }
      out.indexes = [...groups.values()].map((g) => ({
        name: g.name,
        unique: g.unique,
        method: g.method,
        columns: g.cols.join(', ')
      }))
    } catch {
      out.note = (out.note ? out.note + '；' : '') + '读取索引失败'
    }

    /* ⑥ 表注释。达梦没有"表级选项"可调，注释放在选项页 */
    try {
      const r = await this.executeRaw(`
        select comments from all_tab_comments
         where owner = ${owner} and table_name = ${name}`)
      const c = normalize(r).rows[0]?.[0]
      if (c != null && String(c).trim() !== '') out.comment = String(c)
    } catch {
      /* 读不到注释就当没写 */
    }

    return out
  }

  /**
   * 达梦的视图可写性。
   *
   * 字典视图走 Oracle 那一套：`all_objects` 分表 / 视图，`all_triggers`
   * 里的 `trigger_type` 带 'INSTEAD OF' 字样。视图一旦挂了 INSTEAD OF 触发器，
   * update 会被翻译到基表上，界面就该放开编辑。
   *
   * 字典读不到时按"表可写"兜底：主体场景还是表，误判只会让视图写到一半报错，
   * 不会写坏数据。
   */
  async access(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<RelationAccess> {
    const owner = quoteLiteral(schema)
    const name = quoteLiteral(table)
    try {
      const r = await this.executeRaw(`
        select object_type from all_objects
         where owner = ${owner} and object_name = ${name}
           and object_type in ('TABLE', 'VIEW')`)
      const kind = String(normalize(r).rows[0]?.[0] ?? '').toUpperCase()
      if (kind !== 'VIEW') return { kind: 'table', updatable: true, viaTrigger: false }

      const t = await this.executeRaw(`
        select trigger_type from all_triggers
         where table_owner = ${owner} and table_name = ${name}`)
      const instead = normalize(t).rows.some((row) =>
        String(row[0] ?? '').toUpperCase().includes('INSTEAD OF')
      )
      return { kind: 'view', updatable: instead, viaTrigger: instead }
    } catch {
      return { kind: 'table', updatable: true, viaTrigger: false }
    }
  }

  /**
   * 达梦没有"切库"这回事，只有切模式（SET SCHEMA）。
   * 这层抽象的含义是"换库"，所以诚实地返回 false，让界面别改高亮。
   */
  async useDatabase(): Promise<boolean> {
    return false
  }

  /** 达梦的模式切换是 `set schema "NAME"`，之后不带前缀的对象名按这个模式解析 */
  async useSchema(schema: string): Promise<boolean> {
    await this.executeRaw(`set schema ${quoteIdent('dm', schema)}`)
    return true
  }
}

/* ------------------------------------------------------------------ 工具 */

/**
 * 把"回调风格 / Promise 风格"两种驱动 API 统一成 Promise。
 *
 * 两种都接的原因见类注释。注意必须先置 done 标志：
 * 有些实现回了回调又返回 Promise，不挡住就会二次 settle。
 */
function invoke<T>(target: any, method: string, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false
    const settle = (err: unknown, res?: T) => {
      if (done) return
      done = true
      if (err) reject(err instanceof Error ? err : new Error(explainError(err)))
      else resolve(res as T)
    }

    if (typeof target?.[method] !== 'function') {
      reject(new Error(`dmdb 驱动没有 ${method} 方法，可能是版本不匹配`))
      return
    }

    let ret: any
    try {
      ret = target[method](...args, (err: unknown, res: T) => settle(err, res))
    } catch (err) {
      settle(err)
      return
    }
    if (ret && typeof ret.then === 'function') {
      ret.then((v: T) => settle(null, v), (e: unknown) => settle(e))
    }
  })
}

/**
 * 达梦的 execute 结果形状不稳定：
 * - metaData 可能在 result.metaData / result.columns，字段叫 name 或 NAME
 * - rows 可能是二维数组（默认），也可能被配置成对象数组
 * 统一成 { columns, rows } 二维形式。
 */
function normalize(result: any): {
  columns: { name: string; dataType: string }[]
  rows: unknown[][]
} {
  const meta: any[] = result?.metaData ?? result?.columns ?? result?.columnMeta ?? []
  const columns = meta.map((m) => ({
    name: String(m?.name ?? m?.NAME ?? ''),
    dataType: String(m?.dbTypeName ?? m?.typeName ?? m?.dataType ?? m?.type?.name ?? '')
  }))
  const raw: any[] = result?.rows ?? []
  const rows = raw.map((r) => {
    if (Array.isArray(r)) return r
    // 对象数组：按列序取，大小写两种键都试
    return columns.map((c) => r?.[c.name] ?? r?.[c.name.toUpperCase()] ?? null)
  })
  return { columns, rows }
}

/**
 * 大字段默认返回 Lob（流对象）—— 这就是 TEXT 列整列 `[object Object]` 的原因。
 *
 * dmdb 的 db2j：CLOB / BLOB 默认 `new Lob(...)`；Lob 是 Duplex 流、带循环引用。
 * 进到 toCell 里 JSON.stringify 抛错，catch 退回 String(v) 就正好是这个字面量。
 * 官方开关在模块级：`fetchAsString` 含 CLOB → 直接拼成字符串；
 * `fetchAsBuffer` 含 BLOB → 直接给 Buffer（toCell 会转成十六进制摘要）。
 *
 * 不用 execute 的 options.fetchInfo：它按列名给，而列名得先跑一次才知道。
 */
function tuneLobFetch(dmdb: any): void {
  const add = (list: unknown, v: unknown): number[] => {
    const arr = Array.isArray(list) ? list : []
    return v === undefined || arr.includes(v) ? arr : [...arr, v]
  }
  if (dmdb?.CLOB !== undefined) dmdb.fetchAsString = add(dmdb.fetchAsString, dmdb.CLOB)
  if (dmdb?.BLOB !== undefined) dmdb.fetchAsBuffer = add(dmdb.fetchAsBuffer, dmdb.BLOB)
}

/**
 * 兜底解包残留的 Lob 对象。
 *
 * 全局开关不一定盖住所有情况（列级 fetchInfo 覆盖、驱动小版本不认这个配置），
 * 所以查询结果里还遇到 Lob 就现场 getData()。Lob 是流，同步拿不到内容，只能 await。
 * 读失败原样交回 toCell（宁可显示 [object Object] 也不能因为一格读不出来把整个结果打掉）。
 */
async function readLob(v: unknown): Promise<unknown> {
  if (v === null || typeof v !== 'object') return v
  const lob = v as { getData?: () => Promise<unknown>; close?: () => Promise<unknown> }
  if (typeof lob.getData !== 'function') return v
  try {
    return await lob.getData()
  } catch {
    return v
  } finally {
    try {
      await lob.close?.()
    } catch {
      /* 关流出错不影响已经读到的内容 */
    }
  }
}

/** 给 app.info 用：dmdb 到底装上了没有 */
export function dmdbAvailability(): { available: boolean; version?: string; reason?: string } {
  try {
    const req = createRequire(__filename)
    const mod = req('dmdb')
    return { available: true, version: mod?.version ?? mod?.VERSION }
  } catch (err) {
    return {
      available: false,
      reason: (err as Error).message.includes('Cannot find module')
        ? '未安装 dmdb（可选依赖，安装时可能被跳过）'
        : explainError(err)
    }
  }
}
