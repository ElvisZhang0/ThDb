import { createRequire } from 'node:module'
import type {
  ConnectionConfig,
  DatabaseInfo,
  DatabaseOptions,
  DbKind,
  ColumnInfo,
  ColumnPicks,
  ForeignKeyInfo,
  QueryResult,
  RelationAccess,
  SchemaInfo,
  TableInfo,
  TableObjects,
  UserInfo,
  FilegroupInfo
} from '../../types'
import { explainError, nowMs, toCell, type DbDriver } from './shared'

/**
 * 连接树上不想看的系统库。
 *
 * 这里跟 MySQL 驱动留 `mysql` 的口径一致：保留 master —— 查 sys.databases、
 * 权限、作业这些事经常要在 master 上下文里做，它是"能点进去看"的库。
 * model / msdb / tempdb 是纯内部的模板 / 代理 / 临时库，列出来只会碍事。
 */
const HIDDEN_DATABASES = new Set(['model', 'msdb', 'tempdb'])

/** 跟着模式名一起隐藏的"伪模式" —— 它们不是用户能建对象的地方 */
/**
 * 不进树的架构。
 *
 * 除系统架构外，那几个 `db_owner` / `db_datareader` 是固定角色同名架构 ——
 * 它们是建库时白送的，名字和"角色"分组里的一模一样，摆在"架构"下面只会让人
 * 以为库里有十个用户架构。`dbo` 要留：用户对象默认都建在它下面。
 */
const HIDDEN_SCHEMAS = new Set([
  'INFORMATION_SCHEMA',
  'sys',
  'guest',
  'db_owner',
  'db_accessadmin',
  'db_securityadmin',
  'db_ddladmin',
  'db_backupoperator',
  'db_datareader',
  'db_datawriter',
  'db_denydatareader',
  'db_denydatawriter'
])

/**
 * SQL Server 的列类型名（CREATE TABLE / ALTER TABLE 里能写的那些）。
 *
 * 跟 MySQL 那份静态表同样的理由：类型是编进服务端的，没有一张字典表能回答
 * "支持哪些类型"。用户自定义类型（别名类型 / CLR 类型）另由 columnPicks 从
 * sys.types 补进来；这里只列系统类型，不加中文、不分组，界面照原样显示。
 */
const MSSQL_TYPE_NAMES: string[] = [
  'bigint',
  'int',
  'smallint',
  'tinyint',
  'bit',
  'decimal',
  'numeric',
  'money',
  'smallmoney',
  'float',
  'real',
  'date',
  'time',
  'datetime',
  'datetime2',
  'datetimeoffset',
  'smalldatetime',
  'char',
  'varchar',
  'text',
  'nchar',
  'nvarchar',
  'ntext',
  'binary',
  'varbinary',
  'image',
  'uniqueidentifier',
  'xml',
  'sql_variant',
  'timestamp',
  'rowversion',
  'hierarchyid',
  'geometry',
  'geography'
]

/** 方括号引用标识符：SQL Server 里 `]` 要靠 `]]` 转义（不是反斜杠） */
function bracket(name: string): string {
  return '[' + String(name).replace(/]/g, ']]') + ']'
}

/**
 * 结果集里一列的类型 → QueryResult.columns 用的类型名。
 *
 * mssql 的 recordset.columns 是个以列名为键的 map，每列的 `type` 是
 * mssql.TYPES 里的具名函数（Int / NVarChar / DateTime2 …）。直接取 `.name`
 * 再转小写就正好是 SQL Server 自己的类型写法，不必再维护一张 ID 对照表。
 * 用户自定义类型走 `udt.name`，拿不到才退回 type 的编号。
 */
function typeNameOf(col: any): string {
  const t = col?.type
  if (col?.udt?.name && (!t || t.name === 'UDT')) return String(col.udt.name)
  if (typeof t === 'function' && t.name) return String(t.name).toLowerCase()
  if (t && typeof t === 'object') {
    if (typeof t.name === 'string') return t.name.toLowerCase()
    if (typeof t.id === 'number') return `type:${t.id}`
  }
  return 'unknown'
}

/**
 * INFORMATION_SCHEMA.COLUMNS 里散落的几个长度字段 → 一个能直接写进 DDL 的类型串。
 *
 * 字符类型看 CHARACTER_MAXIMUM_LENGTH（-1 是 MAX），decimal/numeric 看精度 +
 * 小数位，datetime2/time/datetimeoffset 看 DATETIME_PRECISION。只取有值的那
 * 一支，拼出一个 `varchar(50)` / `decimal(10,2)` 形状的字符串给字段页回填。
 */
function displayType(
  dataType: unknown,
  charLen: unknown,
  numPrec: unknown,
  numScale: unknown,
  dtPrec: unknown
): string {
  const t = String(dataType ?? '').toLowerCase()
  if (charLen !== null && charLen !== undefined) {
    const n = Number(charLen)
    return `${t}(${n === -1 ? 'max' : n})`
  }
  if ((t === 'decimal' || t === 'numeric') && numPrec !== null && numPrec !== undefined) {
    return `${t}(${Number(numPrec)},${Number(numScale ?? 0)})`
  }
  if (
    (t === 'datetime2' || t === 'datetimeoffset' || t === 'time') &&
    dtPrec !== null &&
    dtPrec !== undefined
  ) {
    return `${t}(${Number(dtPrec)})`
  }
  return t
}

export class MssqlDriver implements DbDriver {
  readonly kind: DbKind = 'mssql'
  private mod: any = null
  private pool: any = null
  private current = ''

  constructor(private cfg: ConnectionConfig) {}

  /**
   * 用 createRequire 加载 mssql，而不是 `import sql from 'mssql'`：
   *
   * ① 这个包不带 .d.ts，静态 import 在 strict 模式下会报 TS7016（还正好被
   *    "grep -i mssql" 捞出来）；
   * ② 主进程是 CJS 产物，vite 的 external 名单里目前没有 mssql，静态 import
   *    会被 rollup 内联 —— 而 mssql 内部按配置动态 require tedious / msnodesqlv8，
   *    一打包就找不到驱动了。require 到手的东西全是 any，跟 dmdb 驱动一个套路。
   */
  private load(): any {
    if (this.mod) return this.mod
    this.mod = createRequire(__filename)('mssql')
    return this.mod
  }

  /** 建连接池。切库时复用它 —— 只用换 database 一项，认证与池参数都不变 */
  private makePool(database?: string): any {
    const sql = this.load()
    return new sql.ConnectionPool({
      server: this.cfg.host,
      port: this.cfg.port || 1433,
      user: this.cfg.user,
      password: this.cfg.password,
      database: database || this.cfg.database || undefined,
      options: {
        // 自签证书在内网很常见，trustServerCertificate 必须跟着开，否则握手直接断
        encrypt: !!this.cfg.ssl,
        trustServerCertificate: true
      },
      pool: { max: 5, min: 0 },
      connectionTimeout: 15000,
      requestTimeout: 15000
    })
  }

  /**
   * 字典查询的库前缀。
   *
   * 连接池虽然绑在一个库上，但 `[库名].INFORMATION_SCHEMA.xxx` / `[库名].sys.xxx`
   * 这种三段名可以直接查别的库，不必像 PG 那样给每个库单开连接。current 为空时
   * 就不加前缀，走连接自己的默认库。
   */
  private prefix(database?: string): string {
    const name = database || this.current
    return name ? bracket(name) + '.' : ''
  }

  private need(): any {
    if (!this.pool) throw new Error('连接已关闭')
    return this.pool
  }

  /** 带参数的字典查询；mssql 的 input() 自己按值推断类型，字符串一律 NVarChar */
  private async run(text: string, params?: Record<string, unknown>): Promise<any[]> {
    const req = this.need().request()
    if (params) {
      for (const [k, v] of Object.entries(params)) req.input(k.replace(/^@/, ''), v)
    }
    const res = await req.query(text)
    return (res?.recordset ?? []) as any[]
  }

  async connect(): Promise<string> {
    const pool = this.makePool()
    await pool.connect()
    this.pool = pool
    try {
      const r = await pool.request().query('select db_name() as db')
      this.current = String(r?.recordset?.[0]?.db ?? this.cfg.database ?? '')
    } catch {
      this.current = this.cfg.database ?? ''
    }
    // @@VERSION 原文自带 "Microsoft SQL Server ..."，跟 PG 一样原样回给状态栏
    const v = await pool.request().query('select @@version as v')
    return String(v?.recordset?.[0]?.v ?? 'SQL Server')
  }

  async close(): Promise<void> {
    const pool = this.pool
    this.pool = null
    if (pool) await pool.close().catch(() => undefined)
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const pool = this.need()
    const t0 = nowMs()
    const res = await pool.request().query(sql)
    const durationMs = nowMs() - t0
    const rs = res?.recordset

    /*
     * 没有结果集 = INSERT / UPDATE / DELETE / DDL。
     *
     * 判据不能只看 recordset 是不是空数组：SELECT 返回 0 行时 recordset 也是空
     * 数组，但它的 columns 上有列定义。rowsAffected 是数组（每条语句一项），
     * 这里逐条执行，取最后一项就是这条语句的影响行数。
     */
    const meta = rs?.columns ?? {}
    const names = Object.keys(meta)
    if (!rs || !names.length) {
      const affected = Array.isArray(res?.rowsAffected) && res.rowsAffected.length
        ? Number(res.rowsAffected[res.rowsAffected.length - 1])
        : undefined
      return {
        statement: sql,
        columns: [],
        rows: [],
        rowCount: 0,
        affectedRows: affected,
        durationMs
      }
    }

    const raw = rs as unknown[]
    const cap = maxRows ?? Infinity
    const truncated = raw.length > cap
    // 按列名取而不是 `Object.values(row)`：mssql 给的是对象数组，arr 模式下也保序
    const rows = (truncated ? raw.slice(0, cap) : raw).map((row: any) =>
      names.map((n) => toCell(row[n]))
    )
    return {
      statement: sql,
      columns: names.map((n) => ({
        name: n,
        dataType: typeNameOf(meta[n]),
        nullable: meta[n]?.nullable === true
      })),
      rows,
      rowCount: rows.length,
      durationMs,
      truncated
    }
  }

  async databases(): Promise<string[]> {
    const rows = await this.run("select name from sys.databases where state_desc = 'ONLINE' order by name")
    return rows.map((r: any) => String(r.name)).filter((n) => !HIDDEN_DATABASES.has(n))
  }

  /**
   * 库的当前属性（编辑库表单回填）。
   *
   * sys.databases 一条拿全：排序规则 / 恢复模式 / 兼容级别 / 访问限制 / 只读。
   * 所有者是 sid，要过 SUSER_SNAME 才是登录名 —— Navicat 的"所有者"那格显示的就是它。
   * 注释不在 sys.databases 里，是扩展属性 MS_Description，单独查一次；
   * 查不到就留空（库没写过注释是常态，不该冒错）。
   */
  async databaseInfo(name: string): Promise<DatabaseInfo> {
    const rows = await this.run(
      `select d.name as name,
              d.collation_name as collate,
              d.recovery_model_desc as recovery,
              d.compatibility_level as compat,
              d.user_access_desc as access,
              d.is_read_only as readonly,
              SUSER_SNAME(d.owner_sid) as owner
         from sys.databases d
        where d.name = @name`,
      { name }
    )
    const row = rows[0]
    if (!row) throw new Error(`数据库 ${name} 不存在或没有权限查看`)
    let comment = ''
    try {
      // 跨库读扩展属性只能用 fn_listextendedproperty，sys.extended_properties 只看当前库
      const t = await this.run(
        `select cast(value as nvarchar(max)) as v
           from sys.fn_listextendedproperty(N'MS_Description', N'DATABASE', N'${name.replace(/'/g, "''")}', null, null, null, null)`
      )
      comment = String(t[0]?.v ?? '')
    } catch {
      /* 扩展属性读不到就当没有注释 */
    }
    return {
      name: String(row.name),
      collate: row.collate ? String(row.collate) : '',
      owner: row.owner ? String(row.owner) : '',
      recovery: row.recovery ? String(row.recovery) : '',
      compatLevel: row.compat == null ? undefined : Number(row.compat),
      access: row.access ? String(row.access) : '',
      readOnly: Number(row.readonly) === 1,
      comment
    }
  }

  /**
   * 建库表单候选：排序规则全量 + 可当所有者的登录名 + 实例默认目录 /
   * model 库的恢复模式与兼容级别（Navicat 的预填值就取自这三处）。
   *
   * 三段查询各自降级：**候选值查不到不等于不能建库** —— SQL Server 只要一个名字
   * 就能 CREATE DATABASE，把 supported 置成 false 会让用户连对话框都打不开。
   */
  async databaseOptions(): Promise<DatabaseOptions> {
    const pick = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await fn()
      } catch {
        return fallback
      }
    }
    const coll = await pick(
      async () => (await this.run('select name from sys.fn_helpcollations() order by name')).map((r: any) => String(r.name)),
      [] as string[]
    )
    const own = await pick(
      async () =>
        (
          await this.run(
            "select name from sys.server_principals where type in ('S','U') and name not like '##%' order by name"
          )
        ).map((r: any) => String(r.name)),
      [] as string[]
    )
    /*
     * 文件页的"文件目录"必须给个真有写权限的路径，否则建库必失败（操作系统错误 5）。
     * SERVERPROPERTY 在个别版本返回 nvarchar(128) 会截断长路径，这里 cast 一下。
     */
    const inst = await pick(
      async () =>
        (
          await this.run(
            `select cast(serverproperty('InstanceDefaultDataPath') as nvarchar(4000)) as dp,
                    cast(serverproperty('InstanceDefaultLogPath') as nvarchar(4000)) as lp`
          )
        )[0],
      undefined as any
    )
    const model = await pick(
      async () =>
        (
          await this.run(
            "select compatibility_level as cl, recovery_model_desc as rm from sys.databases where name = 'model'"
          )
        )[0],
      undefined as any
    )
    const dataPath = String(inst?.dp ?? '')
    const logPath = String(inst?.lp ?? '') || dataPath
    const cl = Number(model?.cl)
    return {
      supported: true,
      collations: coll,
      owners: own,
      // 90（2005）到 160（2022）；超出实例能力的值服务端自己会拒
      compatLevels: [90, 100, 110, 120, 130, 140, 150, 160],
      recoveries: ['FULL', 'SIMPLE', 'BULK_LOGGED'],
      accesses: ['MULTI_USER', 'SINGLE_USER', 'RESTRICTED_USER'],
      filegroups: ['PRIMARY'],
      defaults: {
        dataPath,
        logPath,
        recovery: String(model?.rm ?? ''),
        compatLevel: Number.isFinite(cl) && cl > 0 ? cl : undefined
      }
    }
  }

  async schemas(database?: string): Promise<string[]> {
    const rows = await this.run(
      `select SCHEMA_NAME as name from ${this.prefix(database)}INFORMATION_SCHEMA.SCHEMATA order by 1`
    )
    return rows
      .map((r: any) => String(r.name))
      .filter((n) => !HIDDEN_SCHEMAS.has(n))
  }

  /**
   * 库内用户。
   *
   * SQL Server 的用户是"登录名在本库里的映射"，主体存在 `sys.database_principals`
   * 里（type S=SQL 用户 / U=Windows 用户 / G=Windows 组），换一个库就是另一批 ——
   * 所以它是库级对象，挂在库下面，不进连接。固定角色（db_owner 之类）不是用户，
   * 这里用 is_fixed_role = 0 排掉。
   */
  async users(database?: string): Promise<string[]> {
    /*
     * principal_id > 4 是"用户建出来的主体"的分界：1=dbo、2=guest、
     * 3=INFORMATION_SCHEMA、4=sys，这四个每个库里都有，列出来只是噪音。
     */
    return this.principals(
      database,
      "type in ('S','U','G') and is_fixed_role = 0 and principal_id > 4"
    )
  }

  /**
   * 库内角色：`type = 'R'`（public 与 db_owner 这些固定角色也都在这类里）。
   *
   * 注意它和 roles.ts 那份 RoleInfo 不是一回事 —— 那一份是"角色维护"页的完整定义，
   * 这里只要名字，树上是容器节点。
   */
  async roleNames(database?: string): Promise<string[]> {
    return this.principals(database, "type = 'R'")
  }

  /** 主体查询的公共部分：读不到（权限不足 / 库不可访问）就当空，别让树节点报错 */
  private async principals(database: string | undefined, where: string): Promise<string[]> {
    try {
      const rows = await this.run(
        `select name from ${this.prefix(database)}sys.database_principals
          where ${where} and name not like '##%'
          order by name`
      )
      return rows.map((r: any) => String(r.name)).filter(Boolean)
    } catch {
      return []
    }
  }

  /**
   * 单个库用户的属性。
   *
   * 默认架构在 sys.database_principals.default_schema_name 里（dbo 之外的值
   * 只有在显式 ALTER USER 过之后才有）。角色成员走 database_role_members，
   * 两个 id 都是 principal_id，要各自再 join 一次拿名字。
   * 口令在 sys.sql_logins 的密码摘要里，不读、不回填。
   */
  async userInfo(database: string | undefined, name: string): Promise<UserInfo> {
    const p = this.prefix(database)
    const rows = await this.run(
      `select name, default_schema_name as ds, type_desc as t
         from ${p}sys.database_principals
        where name = @n`,
      { n: name }
    )
    const row = rows[0]
    if (!row) throw new Error(`用户 ${name} 不存在`)

    let roles: string[] = []
    try {
      const rs = await this.run(
        `select r.name as n
           from ${p}sys.database_role_members m
           join ${p}sys.database_principals r on r.principal_id = m.role_principal_id
           join ${p}sys.database_principals u on u.principal_id = m.member_principal_id
          where u.name = @n
          order by 1`,
        { n: name }
      )
      roles = rs.map((x: any) => String(x.n)).filter(Boolean)
    } catch {
      /* 权限不足就空着 */
    }

    return { name, defaultSchema: row.ds ? String(row.ds) : '', roles }
  }

  /**
   * 文件组（SQL Server 的"表空间"）。
   *
   * 一个文件组挂 0..n 个数据文件，所以按 data_space_id 左连接 database_files，
   * 一个文件组会重复出现多行 —— 在内存里归并，别让界面自己去重。
   * `size` / `growth` 的单位是 8KB 页，`max_size` 为 -1 表示不限。
   */
  async filegroups(database?: string): Promise<FilegroupInfo[]> {
    const p = this.prefix(database)
    const rows = await this.run(
      `select fg.name as fg, fg.type_desc as fg_type, fg.is_default as is_default,
              fg.is_read_only as ro,
              f.name as f_name, f.physical_name as f_path,
              f.size as f_size, f.growth as f_growth, f.is_percent_growth as f_pct,
              f.max_size as f_max
         from ${p}sys.filegroups fg
         left join ${p}sys.database_files f on f.data_space_id = fg.data_space_id
        order by fg.name, f.file_id`
    )
    const out = new Map<string, FilegroupInfo>()
    for (const r of rows) {
      const name = String(r.fg)
      let g = out.get(name)
      if (!g) {
        g = {
          name,
          type: r.fg_type ? String(r.fg_type) : undefined,
          isDefault: !!r.is_default,
          isReadOnly: !!r.ro,
          files: []
        }
        out.set(name, g)
      }
      if (r.f_name) {
        g.files.push({
          name: String(r.f_name),
          path: r.f_path ? String(r.f_path) : undefined,
          sizeMB: Number(r.f_size) * 8 / 1024,
          // 按百分比自增的 growth 不是 MB，换算不了 —— 报 0，界面不显示"每次 +0MB"
          growthMB: r.f_pct ? 0 : (Number(r.f_growth) * 8) / 1024,
          maxMB: Number(r.f_max) === -1 ? -1 : (Number(r.f_max) * 8) / 1024
        })
      }
    }
    return [...out.values()]
  }

  /** 模式属性：所有者从 sys.schemas + sys.database_principals 拿，读不到就回带 note 的壳 */
  async schemaInfo(database: string | undefined, schema: string): Promise<SchemaInfo> {
    try {
      const p = this.prefix(database)
      const rows = await this.run(
        `select s.name as name, dp.name as owner
           from ${p}sys.schemas s
           left join ${p}sys.database_principals dp on dp.principal_id = s.principal_id
          where s.name = @schema`,
        { schema }
      )
      const row = rows[0]
      if (!row) return { name: schema, note: '模式不存在，或当前账号读不到属性' }
      return { name: String(row.name), owner: row.owner ? String(row.owner) : undefined }
    } catch (err) {
      return { name: schema, note: explainError(err) }
    }
  }

  async tables(database: string | undefined, schema: string): Promise<TableInfo[]> {
    const p = this.prefix(database)
    const rows = await this.run(
      `select t.TABLE_SCHEMA as sch, t.TABLE_NAME as name, t.TABLE_TYPE as type,
              (select top 1 cast(ep.value as nvarchar(max))
                 from ${p}sys.schemas s
                 join ${p}sys.objects o on o.name = t.TABLE_NAME and o.schema_id = s.schema_id
                 join ${p}sys.extended_properties ep
                   on ep.class = 1 and ep.major_id = o.object_id and ep.name = 'MS_Description'
                where s.name = t.TABLE_SCHEMA) as comment
         from ${p}INFORMATION_SCHEMA.TABLES t
        where t.TABLE_SCHEMA = @schema
        order by t.TABLE_NAME`,
      { schema }
    )
    return rows.map((r: any) => ({
      schema: String(r.sch),
      name: String(r.name),
      // 数据字典给的是 'BASE TABLE' / 'VIEW'
      kind: /view/i.test(String(r.type)) ? 'view' : 'table',
      comment: r.comment ? String(r.comment) : undefined
    }))
  }

  /**
   * 某个模式下的函数名。
   *
   * 只到 INFORMATION_SCHEMA.ROUTINES 的 FUNCTION —— 系统函数不在这张表里，
   * 所以这反映的是"这个库自己建的函数"。重载靠 distinct 收成一条名字，
   * 树上重复列几十行同名函数没有意义。
   */
  async routines(database: string | undefined, schema: string): Promise<string[]> {
    const rows = await this.run(
      `select distinct ROUTINE_NAME as n
         from ${this.prefix(database)}INFORMATION_SCHEMA.ROUTINES
        where ROUTINE_SCHEMA = @schema and ROUTINE_TYPE = 'FUNCTION'
        order by 1`,
      { schema }
    )
    return rows.map((r: any) => String(r.n))
  }

  async columns(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ColumnInfo[]> {
    const p = this.prefix(database)
    /*
     * 自增 / 主键 / 计算列 / 注释都不在 INFORMATION_SCHEMA.COLUMNS 里，得回 sys 那边拿。
     *
     * 用 sys.tables + sys.schemas 关联而不是 object_id('schema.table')：后者只认
     * 当前库的上下文，跨库查别的库时会静默返回 NULL，于是那一库所有表的自增和
     * 注释全被读成"没有" —— 用户改点别的再保存，自增就丢了。
     */
    const rows = await this.run(
      `select c.COLUMN_NAME as name, c.DATA_TYPE as data_type,
              c.CHARACTER_MAXIMUM_LENGTH as char_len,
              c.NUMERIC_PRECISION as num_prec, c.NUMERIC_SCALE as num_scale,
              c.DATETIME_PRECISION as dt_prec,
              c.IS_NULLABLE as nullable, c.COLUMN_DEFAULT as default_value,
              c.COLLATION_NAME as collation,
              sc.is_identity as identity_col, cc.definition as generated,
              cc.is_persisted as persisted,
              case when exists (
                select 1 from ${p}INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
                join ${p}INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
                  on kcu.CONSTRAINT_CATALOG = tc.CONSTRAINT_CATALOG
                 and kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
                 and kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
               where tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
                 and tc.TABLE_SCHEMA = c.TABLE_SCHEMA and tc.TABLE_NAME = c.TABLE_NAME
                 and kcu.COLUMN_NAME = c.COLUMN_NAME
              ) then cast(1 as bit) else cast(0 as bit) end as pk,
              (select top 1 cast(ep.value as nvarchar(max))
                 from ${p}sys.extended_properties ep
                where ep.class = 2 and ep.major_id = sc.object_id
                  and ep.minor_id = sc.column_id and ep.name = 'MS_Description') as comment
         from ${p}INFORMATION_SCHEMA.COLUMNS c
         left join ${p}sys.schemas ss on ss.name = c.TABLE_SCHEMA
         left join ${p}sys.tables st on st.name = c.TABLE_NAME and st.schema_id = ss.schema_id
         left join ${p}sys.columns sc on sc.object_id = st.object_id and sc.name = c.COLUMN_NAME
         left join ${p}sys.computed_columns cc
           on cc.object_id = sc.object_id and cc.column_id = sc.column_id
        where c.TABLE_SCHEMA = @schema and c.TABLE_NAME = @table
        order by c.ORDINAL_POSITION`,
      { schema, table }
    )
    return rows.map((r: any) => {
      const gen = r.generated ? String(r.generated) : ''
      return {
        name: String(r.name),
        dataType: displayType(r.data_type, r.char_len, r.num_prec, r.num_scale, r.dt_prec),
        nullable: String(r.nullable).toUpperCase() === 'YES',
        primaryKey: !!r.pk,
        autoIncrement: !!r.identity_col,
        defaultValue: r.default_value === null || r.default_value === undefined
          ? undefined
          : String(r.default_value),
        comment: r.comment ? String(r.comment) : undefined,
        // 只有字符类型才有排序规则，其它列是 NULL；原样回填，没改就不进 ALTER
        collation: r.collation ? String(r.collation) : undefined,
        // 计算列的表达式；空串 = 普通列（不能写 undefined，否则界面的勾会弹回去）
        generated: gen || undefined,
        generatedStored: gen ? !!r.persisted : undefined
      }
    })
  }

  /**
   * 表上挂着的索引 / 约束 / 触发器。
   *
   * 每一类都单独 try：字典视图在权限受限的账号下可能只缺其中一类，为这个让
   * 整个表设计器打不开太亏了 —— 能读几页就显示几页，其余给个 note。
   * 主键索引和唯一约束背后的索引不列进「索引」页（它们归「字段」和「唯一」），
   * 否则同一份东西在两页各出现一次，改完存回去还会打架。
   */
  async tableObjects(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableObjects> {
    const p = this.prefix(database)
    const out: TableObjects = { indexes: [], constraints: [], rules: [], triggers: [], options: {} }
    const notes: string[] = []

    // ① 索引。FOR XML PATH 是 SQL Server 里把多行拼成一串的老办法，2005+ 都能用
    try {
      const rows = await this.run(
        `select i.name as name, i.is_unique as uniq, i.type_desc as method,
                i.filter_definition as filter_def,
                stuff((
                  select ', ' + c.name
                    from ${p}sys.index_columns ic
                    join ${p}sys.columns c
                      on c.object_id = ic.object_id and c.column_id = ic.column_id
                   where ic.object_id = i.object_id and ic.index_id = i.index_id
                     and ic.is_included_column = 0
                   order by ic.key_ordinal
                     for xml path(''), type
                ).value('.', 'nvarchar(max)'), 1, 2, '') as cols
           from ${p}sys.indexes i
           join ${p}sys.tables t on t.object_id = i.object_id
           join ${p}sys.schemas s on s.schema_id = t.schema_id
          where s.name = @schema and t.name = @table
            and i.name is not null and i.is_primary_key = 0 and i.is_unique_constraint = 0
          order by i.name`,
        { schema, table }
      )
      out.indexes = rows.map((r: any) => ({
        name: String(r.name),
        unique: !!r.uniq,
        method: String(r.method ?? '').toLowerCase(),
        columns: String(r.cols ?? ''),
        where: r.filter_def ? String(r.filter_def) : undefined
      }))
    } catch (err) {
      notes.push(`索引：${explainError(err)}`)
    }

    // ② 外键约束。body 用「ADD CONSTRAINT 名 后接的那一段」形状，跟别的库一致
    try {
      const rows = await this.run(
        `select fk.name as name,
                stuff((
                  select ', ' + c.name
                    from ${p}sys.foreign_key_columns fkc
                    join ${p}sys.columns c
                      on c.object_id = fkc.parent_object_id and c.column_id = fkc.parent_column_id
                   where fkc.constraint_object_id = fk.object_id
                   order by fkc.constraint_column_id
                     for xml path(''), type
                ).value('.', 'nvarchar(max)'), 1, 2, '') as cols,
                stuff((
                  select ', ' + c.name
                    from ${p}sys.foreign_key_columns fkc
                    join ${p}sys.columns c
                      on c.object_id = fkc.referenced_object_id and c.column_id = fkc.referenced_column_id
                   where fkc.constraint_object_id = fk.object_id
                   order by fkc.constraint_column_id
                     for xml path(''), type
                ).value('.', 'nvarchar(max)'), 1, 2, '') as ref_cols,
                rs.name as ref_schema, rt.name as ref_table,
                fk.delete_referential_action_desc as on_delete,
                fk.update_referential_action_desc as on_update
           from ${p}sys.foreign_keys fk
           join ${p}sys.tables t on t.object_id = fk.parent_object_id
           join ${p}sys.schemas s on s.schema_id = t.schema_id
           join ${p}sys.tables rt on rt.object_id = fk.referenced_object_id
           join ${p}sys.schemas rs on rs.schema_id = rt.schema_id
          where s.name = @schema and t.name = @table
          order by fk.name`,
        { schema, table }
      )
      for (const r of rows) {
        const rules: string[] = []
        // NO_ACTION 是默认值，写出来只是噪音
        if (r.on_delete && String(r.on_delete) !== 'NO_ACTION') {
          rules.push(`ON DELETE ${String(r.on_delete).replace(/_/g, ' ')}`)
        }
        if (r.on_update && String(r.on_update) !== 'NO_ACTION') {
          rules.push(`ON UPDATE ${String(r.on_update).replace(/_/g, ' ')}`)
        }
        out.constraints.push({
          kind: 'foreignKey',
          name: String(r.name),
          body:
            `FOREIGN KEY (${String(r.cols ?? '')}) REFERENCES ` +
            `${bracket(String(r.ref_schema))}.${bracket(String(r.ref_table))} (${String(r.ref_cols ?? '')})` +
            (rules.length ? ' ' + rules.join(' ') : '')
        })
      }
    } catch (err) {
      notes.push(`外键：${explainError(err)}`)
    }

    // ③ 检查约束。sys.check_constraints.definition 已经带外层括号，直接用
    try {
      const rows = await this.run(
        `select cc.name as name, cc.definition as body
           from ${p}sys.check_constraints cc
           join ${p}sys.tables t on t.object_id = cc.parent_object_id
           join ${p}sys.schemas s on s.schema_id = t.schema_id
          where s.name = @schema and t.name = @table
          order by cc.name`,
        { schema, table }
      )
      for (const r of rows) {
        out.constraints.push({ kind: 'check', name: String(r.name), body: String(r.body ?? '') })
      }
    } catch (err) {
      notes.push(`检查约束：${explainError(err)}`)
    }

    // ④ 唯一约束。SQL Server 的唯一约束是独立于索引的对象，要单独列一页
    try {
      const rows = await this.run(
        `select kc.name as name,
                stuff((
                  select ', ' + c.name
                    from ${p}sys.index_columns ic
                    join ${p}sys.columns c
                      on c.object_id = ic.object_id and c.column_id = ic.column_id
                   where ic.object_id = kc.parent_object_id and ic.index_id = kc.unique_index_id
                   order by ic.key_ordinal
                     for xml path(''), type
                ).value('.', 'nvarchar(max)'), 1, 2, '') as cols
           from ${p}sys.key_constraints kc
           join ${p}sys.tables t on t.object_id = kc.parent_object_id
           join ${p}sys.schemas s on s.schema_id = t.schema_id
          where kc.type = 'UQ' and s.name = @schema and t.name = @table
          order by kc.name`,
        { schema, table }
      )
      for (const r of rows) {
        out.constraints.push({
          kind: 'unique',
          name: String(r.name),
          body: `UNIQUE (${String(r.cols ?? '')})`
        })
      }
    } catch (err) {
      notes.push(`唯一约束：${explainError(err)}`)
    }

    // ⑤ 触发器。从 sys.sql_modules 取定义而不是 OBJECT_DEFINITION()：后者只认
    //    当前库的对象 ID，跨库查时会拿到空定义
    try {
      const rows = await this.run(
        `select tr.name as name, m.definition as body
           from ${p}sys.triggers tr
           join ${p}sys.tables t on t.object_id = tr.parent_id
           join ${p}sys.schemas s on s.schema_id = t.schema_id
           left join ${p}sys.sql_modules m on m.object_id = tr.object_id
          where s.name = @schema and t.name = @table
          order by tr.name`,
        { schema, table }
      )
      out.triggers = rows.map((r: any) => ({
        name: String(r.name),
        sql: String(r.body ?? '').trim()
      }))
    } catch (err) {
      notes.push(`触发器：${explainError(err)}`)
    }

    // ⑥ 表级信息：文件组当成「表空间」的位置，注释来自 MS_Description
    try {
      const rows = await this.run(
        `select ds.name as filegroup,
                cast(ep.value as nvarchar(max)) as comment
           from ${p}sys.tables t
           join ${p}sys.schemas s on s.schema_id = t.schema_id
           left join ${p}sys.indexes i on i.object_id = t.object_id and i.type in (0, 1)
           left join ${p}sys.data_spaces ds on ds.data_space_id = i.data_space_id
           left join ${p}sys.extended_properties ep
             on ep.class = 1 and ep.major_id = t.object_id and ep.name = 'MS_Description'
          where s.name = @schema and t.name = @table`,
        { schema, table }
      )
      const row = rows[0]
      if (row) {
        // tablespace 在 SQL Server 里对应文件组，界面上那格照这个值回填
        out.options = { tablespace: row.filegroup ? String(row.filegroup) : undefined }
        out.comment = row.comment ? String(row.comment) : undefined
      }
    } catch (err) {
      notes.push(`表选项：${explainError(err)}`)
    }

    if (notes.length) out.note = notes.join('\n')
    return out
  }

  async columnPicks(database: string | undefined, schema: string): Promise<ColumnPicks> {
    // 排序规则是实例级的，不跟着库走；fn_helpcollations 全量有几百条，界面自己过滤
    let collations: string[] = []
    let types: string[] = []
    try {
      const rows = await this.run('select name from sys.fn_helpcollations() order by name')
      collations = rows.map((r: any) => String(r.name))
    } catch {
      /* 权限不足：下拉退化成手输，不卡住设计器 */
    }
    try {
      // 系统类型由静态表给，这里只补用户建的别名类型 / CLR 类型
      const rows = await this.run(
        `select name from ${this.prefix(database)}sys.types
          where is_user_defined = 1 order by name`
      )
      types = rows.map((r: any) => String(r.name))
    } catch {
      /* 同上 */
    }
    // schema 参数保留在签名里对齐接口；类型清单是库级的，不随模式变
    void schema
    return { collations, types, columnTypes: [...MSSQL_TYPE_NAMES] }
  }

  async foreignKeys(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ForeignKeyInfo[]> {
    /*
     * 用 sys 目录而不是 INFORMATION_SCHEMA：SQL Server 的 KEY_COLUMN_USAGE 根本没有
     * REFERENCED_TABLE_NAME / REFERENCED_COLUMN_NAME 那几列（那是 MySQL 的扩展），
     * 照 MySQL 的写法查会直接报 Invalid column name。
     */
    const p = this.prefix(database)
    const rows = await this.run(
      `select c.name as col,
              rs.name as ref_schema,
              rt.name as ref_table,
              rc.name as ref_col
         from ${p}sys.foreign_keys fk
         join ${p}sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id
         join ${p}sys.tables t on t.object_id = fk.parent_object_id
         join ${p}sys.schemas s on s.schema_id = t.schema_id
         join ${p}sys.columns c
           on c.object_id = fkc.parent_object_id and c.column_id = fkc.parent_column_id
         join ${p}sys.tables rt on rt.object_id = fk.referenced_object_id
         join ${p}sys.schemas rs on rs.schema_id = rt.schema_id
         join ${p}sys.columns rc
           on rc.object_id = fkc.referenced_object_id and rc.column_id = fkc.referenced_column_id
        where s.name = @schema and t.name = @table
        order by fkc.constraint_column_id`,
      { schema, table }
    )
    return rows.map((r: any) => ({
      column: String(r.col),
      refSchema: String(r.ref_schema ?? ''),
      refTable: String(r.ref_table ?? ''),
      refColumn: String(r.ref_col ?? '')
    }))
  }

  /**
   * 能不能直接 update。
   *
   * 表恒可写。视图这边 SQL Server 没有 PG 那种 "is_updatable" 字段，保守起见：
   * 只把配了 INSTEAD OF 触发器的视图认成可写（那就是用户刻意开的写入口）；
   * 其余视图按只读处理 —— 误判成只读最多是双击进不去，不会写坏数据，
   * 这个方向更安全。
   */
  async access(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<RelationAccess> {
    try {
      const p = this.prefix(database)
      const rows = await this.run(
        `select case when exists (
                  select 1 from ${p}INFORMATION_SCHEMA.TABLES t
                   where t.TABLE_SCHEMA = @schema and t.TABLE_NAME = @table
                     and t.TABLE_TYPE = 'VIEW'
                ) then 'view' else 'table' end as kind,
                exists (
                  select 1 from ${p}sys.triggers tr
                  join ${p}sys.tables t on t.object_id = tr.parent_id
                  join ${p}sys.schemas s on s.schema_id = t.schema_id
                 where s.name = @schema and t.name = @table and tr.is_instead_of_trigger = 1
                ) as via`,
        { schema, table }
      )
      const row = rows[0]
      const kind = String(row?.kind ?? 'table')
      const via = !!row?.via
      return {
        kind,
        updatable: kind !== 'view' || via,
        viaTrigger: kind === 'view' && via
      }
    } catch {
      return { kind: 'table', updatable: true, viaTrigger: false }
    }
  }

  /** 切库：连接是绑库的，建一个新池换上去，再把旧池关掉 */
  async useDatabase(database: string): Promise<boolean> {
    const old = this.need()
    const next = this.makePool(database)
    // 先建新的再关旧的：万一目标库连不上，当前会话还留着，不至于整个断开
    await next.connect()
    this.pool = next
    this.current = database
    this.cfg.database = database
    if (old !== next) old.close().catch(() => undefined)
    return true
  }

  /**
   * 切模式。
   *
   * SQL Server 没有 PG 的 search_path 那种会话级切换；ALTER USER 改的是库里的
   * 持久默认模式，要额外权限、还会影响这个账号在别处的会话，代价太大。这里只
   * 校验模式确实存在 —— 字典查询和 DDL 本来都带显式的 schema 参数，会话无需
   * 改动；返回 true 让界面把高亮切过去就够了。
   */
  async useSchema(schema: string): Promise<boolean> {
    try {
      const rows = await this.run(
        `select name from ${this.prefix()}sys.schemas where name = @schema`,
        { schema }
      )
      return rows.length > 0
    } catch {
      return false
    }
  }
}
