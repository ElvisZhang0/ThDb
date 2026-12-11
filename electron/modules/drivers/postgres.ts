import { Client } from 'pg'
import type {
  ConnectionConfig,
  DatabaseInfo,
  DatabaseOptions,
  DbKind,
  ColumnInfo,
  ColumnPicks,
  ExtensionItem,
  ExtensionList,
  ForeignKeyInfo,
  GeomSridOption,
  QueryResult,
  RelationAccess,
  SchemaInfo,
  TableConstraintDef,
  TableInfo,
  TableObjects,
  TablespaceInfo,
  TablespaceRow,
  UserRow,
  RoleRow,
  UserInfo
} from '../../types'
import { explainError, nowMs, quoteIdent, toCell, type DbDriver } from './shared'

/** pg_constraint.contype → 设计器里的约束分类。p（主键）不在其中，见 tableObjects 里的注释 */
const CONSTRAINT_KIND: Record<string, 'unique' | 'check' | 'foreignKey' | 'exclude'> = {
  u: 'unique',
  c: 'check',
  f: 'foreignKey',
  x: 'exclude'
}

/**
 * 几何子类型候选。
 *
 * 这里只写「规范里的名字」（OGC/ISO 19107 那套，PostGIS 沿用它），**认不认由库说**：
 * 每个名字过一遍 `postgis_type_name`，返回 `Invalid…` 的就是这个版本没有的。
 * 所以 PostGIS 3.x 上 `CURVE` / `SURFACE` 会自动消失，老版本缺 `TIN` /
 * `POLYHEDRALSURFACE` 也自动不出现 —— 不需要在这份清单里跟着版本改。
 *
 * 再 union 上 `geometry_columns` 里实际出现过的写法：别家扩展（如金仓的 GIS
 * 兼容层）造出来的 typmod 字符串如果不在规范名里，也能列出来。
 */
const GEOM_TYPES_SQL = `with cand(name) as (
    values ('GEOMETRY'::text), ('POINT'), ('LINESTRING'), ('POLYGON'), ('MULTIPOINT'),
           ('MULTILINESTRING'), ('MULTIPOLYGON'), ('GEOMETRYCOLLECTION'),
           ('CIRCULARSTRING'), ('COMPOUNDCURVE'), ('CURVEPOLYGON'),
           ('MULTICURVE'), ('MULTISURFACE'), ('CURVE'), ('SURFACE'),
           ('POLYHEDRALSURFACE'), ('TIN'), ('TRIANGLE')
  )
  select name from cand
   where postgis_type_name(name, 2, true) not ilike 'Invalid%'
  union
  select distinct upper(type) from geometry_columns where type is not null
  order by 1`

/**
 * 本库已经在用的 SRID（带坐标系名）。
 *
 * `srtext` 是 WKT，第一段引号里就是坐标系的名字（`PROJCS["CGCS2000 / …"`）；
 * 少数系统只填了 `proj4text`，那几行名字留空，界面上只显示号码。
 */
const GEOM_SRIDS_USED_SQL = `select s.srid::text as srid,
         coalesce(substring(s.srtext from '"([^"]+)"'), '') as name
    from spatial_ref_sys s
   where s.srid in (select distinct srid from geometry_columns
                     where srid is not null and srid > 0)
   order by s.srid`

/**
 * PG / 金仓目录里的规范类型名 → Navicat 字段页显示的名字。
 *
 * `format_type()` 回的是 SQL 标准写法（`integer` / `character varying(255)` /
 * `timestamp(6) with time zone`），Navicat 显示的是 parser 简写（`int4` /
 * `varchar(255)` / `timestamptz(6)`）。**这是同一个类型，不是两种类型** ——
 * parser 在 CREATE TABLE 时会把简写展开成规范名，落库后读回来又是规范名。
 *
 * 放在后端而不是界面里做，是为了让"读回来 → 显示在下拉 → 选中 → 写进 DDL"
 * 闭环：列类型串、下拉候选、DDL 用的都是同一套名字。简写本身是合法 DDL
 * （`int4` / `varchar` / `timestamptz(6)` 都能直接建列），所以存回去不用担心。
 *
 * 处理三种形状：`integer`、`varchar(255)` 这种带参数的、以及 `integer[]` 数组。
 * 参数尾巴原样保留，数组后缀不动；认不出的类型（域 / 枚举 / 扩展类型）原样返回。
 */
const PG_NAVICAT_ALIAS: Record<string, string> = {
  smallint: 'int2',
  integer: 'int4',
  bigint: 'int8',
  real: 'float4',
  'double precision': 'float8',
  boolean: 'bool',
  'character varying': 'varchar',
  'character': 'char',
  'timestamp with time zone': 'timestamptz',
  'timestamp without time zone': 'timestamp',
  'time with time zone': 'timetz',
  'time without time zone': 'time',
  'bit varying': 'varbit'
}

function navicatPgType(raw: string): string {
  if (!raw) return raw
  const arr = /(?:\[\])+$/.exec(raw)?.[0] ?? ''
  let s = arr ? raw.slice(0, raw.length - arr.length) : raw
  /* `timestamp(6) with time zone`：括号夹在类型名中间，先挪到末尾再拆 */
  const mid = /^([^(]+)\(([^()]*)\)\s*((?:with|without) time zone)$/i.exec(s)
  if (mid) s = `${mid[1].trim()} ${mid[3].trim()}(${mid[2]})`
  const m = /^([^(]+?)(\(([^()]*)\))?$/.exec(s.trim())
  if (!m) return raw
  const name = m[1].trim().toLowerCase()
  return (PG_NAVICAT_ALIAS[name] ?? m[1].trim()) + (m[2] ?? '') + arr
}

/**
 * 从 `pg_get_indexdef` 里挖出括号里那一段（列或表达式）。
 *
 * 为什么不直接用 indkey 取列名：表达式索引（`lower(name)`）在 indkey 里是 0，
 * 根本还原不出表达式；而我们要的是"能和写出去的形状对上"的原文。
 * 表达式里还会套括号，所以用配对扫描而不是正则的惰性匹配。
 */
function indexColumns(def: string): string {
  const m = /\bUSING\s+\w+\s*\(/i.exec(def)
  const from = m ? m.index + m[0].length - 1 : def.indexOf('(', def.search(/\bON\b/i))
  if (from < 0) return ''
  let depth = 0
  for (let i = from; i < def.length; i++) {
    const ch = def[i]
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (!depth) return def.slice(from + 1, i).trim()
    }
  }
  return ''
}

/** pg_class.relkind → 界面上用的类型名 */
const REL_KIND: Record<string, string> = {
  r: 'table',
  p: 'table',
  v: 'view',
  m: 'matview',
  f: 'foreign',
  S: 'sequence',
  c: 'composite'
}

/**
 * `pg_relation_is_updatable` 里的 UPDATE 位。
 * 别改成 2：那是"按 1/2/4 顺序排列"的想当然，实测普通表返回 28（8+4+16）。
 */
const UPDATE_BIT = 4

/**
 * rolvaliduntil 转成表单能吃的本地时间串。
 *
 * PG 的"永不过期"存的是字面量 `infinity`，驱动会把它变成一个公元 294276 年的
 * Date —— 直接丢给日期选择器会渲染成一串看不懂的年份，所以按"年份大得离谱"
 * 判成空（空 = 永不过期，界面上一句话说明）。
 */
function pgTimeText(v: Date | string | null | undefined): string | undefined {
  if (!v) return undefined
  if (typeof v === 'string' && /^infinity$/i.test(v.trim())) return undefined
  const d = v instanceof Date ? v : new Date(v)
  if (Number.isNaN(d.getTime()) || d.getFullYear() > 9000) return undefined
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * PostgreSQL 驱动，同时服务人大金仓 KingBase。
 *
 * 为什么金仓能复用：KingBase V8 的通信协议就是 PG 的 wire protocol，
 * pg_catalog 也基本对齐 PG 12。`pg` 驱动连上去直接能用，差别只在
 * ① 默认端口 54321（有的部署改成 5432/5433）
 * ② 默认模式名有可能是大写的 PUBLIC 而不是 public
 * ③ 部分版本不支持 SCRAM 认证，得用 md5 —— 这个由服务端决定，客户端不用管
 */
export class PostgresDriver implements DbDriver {
  readonly kind: DbKind

  /**
   * 一个 PG 连接只能看到**一个**库，跨库查不了。
   * 想做出"连接树上能点到别的库"的体验，只能给每个库各开一条连接，按需建、用完留着。
   * Navicat 也是这么干的。
   */
  private clients = new Map<string, Client>()
  private active = ''
  private closed = false
  /** 当前活跃连接在服务端的 backend pid，取消查询要用它 */
  private pid = 0

  constructor(private cfg: ConnectionConfig) {
    this.kind = cfg.kind
  }

  async connect(): Promise<string> {
    const client = await this.makeClient(this.cfg.database)
    const db = await client.query<{ db: string; pid: number }>(
      'select current_database() as db, pg_backend_pid() as pid'
    )
    this.active = db.rows[0]?.db ?? this.cfg.database ?? ''
    this.pid = Number(db.rows[0]?.pid ?? 0)
    this.clients.set(this.active, client)
    const v = await client.query<{ v: string }>('select version() as v')
    return v.rows[0]?.v ?? 'PostgreSQL'
  }

  private async makeClient(database?: string): Promise<Client> {
    const client = new Client({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.cfg.password,
      database: database || undefined,
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
      application_name: 'ThBD',
      connectionTimeoutMillis: 15000
    })
    // 没有这个监听，服务端一断线（重启、被 DBA 杀掉会话）整个进程会因为
    // 未处理的 'error' 事件直接崩掉
    client.on('error', (err) => console.error('[pg] 连接异常', explainError(err)))
    await client.connect()
    return client
  }

  /** 取指定库的连接；不传就用当前活跃库 */
  private async get(database?: string): Promise<Client> {
    const name = database || this.active || this.cfg.database || ''
    const hit = name ? this.clients.get(name) : undefined
    if (hit) return hit
    const client = await this.makeClient(name || undefined)
    if (name) this.clients.set(name, client)
    return client
  }

  async close(): Promise<void> {
    this.closed = true
    const all = [...this.clients.values()]
    this.clients.clear()
    await Promise.all(all.map((c) => c.end().catch(() => undefined)))
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    if (this.closed) throw new Error('连接已关闭')
    const client = await this.get()
    const t0 = nowMs()
    // rowMode: 'array' —— 见 types.ts 里 QueryResult.rows 为什么要二维数组
    const res = await client.query({ text: sql, rowMode: 'array' })
    const durationMs = nowMs() - t0

    const fields = res.fields ?? []
    const rawRows = (res.rows ?? []) as unknown[][]
    // cap = Infinity 就是"有多少读多少"（设置里已经没有取回上限这一项）
    const cap = maxRows ?? Infinity
    const truncated = rawRows.length > cap
    const rows = (truncated ? rawRows.slice(0, cap) : rawRows).map((r) => r.map(toCell))

    return {
      statement: sql,
      columns: fields.map((f) => ({
        name: f.name,
        dataType: oidName(f.dataTypeID)
      })),
      rows,
      // SELECT 时 rowCount 是取到的行数；INSERT/UPDATE/DELETE 时是影响行数；
      // DDL 时是 null，这时候只说"执行成功"
      rowCount: rows.length,
      affectedRows: fields.length === 0 ? (res.rowCount ?? undefined) : undefined,
      durationMs,
      truncated
    }
  }

  /** 在指定库里执行一条语句，不动 active —— 跨库改名要用它 */
  async queryIn(database: string, sql: string): Promise<void> {
    if (this.closed) throw new Error('连接已关闭')
    const client = await this.get(database)
    await client.query(sql)
  }

  async databases(): Promise<string[]> {
    const client = await this.get()
    const r = await client.query<{ n: string }>(
      'select datname as n from pg_database where not datistemplate order by 1'
    )
    return r.rows.map((x) => x.n)
  }

  /**
   * 表空间。
   *
   * PG 的表空间是 **cluster 级**：官方目录文档对 `pg_tablespace` 的说明就是
   * "tablespaces within this database cluster"，表空间章节也写明
   * "a tablespace can be used from any database"。所以这里不切库 —— 挂到某个库
   * 下面反而是错的，树里它属于连接。
   *
   * 金仓正好相反：官方原文"一个表空间只隶属于一个数据库，只有在创建了数据库之后
   * 才能创建属于它的表空间"，所以必须切到目标库去查 `sys_tablespace`。
   */
  async tablespaces(database?: string): Promise<TablespaceInfo[]> {
    const kb = this.kind === 'kingbase'
    const client = await this.get(kb ? database : undefined)

    const fetch = async (catalog: string, sizeFn: string): Promise<TablespaceInfo[]> => {
      try {
        const r = await client.query<{ n: string; b: string | null }>(
          `select spcname as n, ${sizeFn}(oid) as b from ${catalog} order by 1`
        )
        return r.rows
          .filter((x) => x.n)
          .map((x) => ({
            name: x.n,
            sizeMB: x.b == null ? undefined : Math.round(Number(x.b) / 1048576),
            files: []
          }))
      } catch {
        // 读大小要额外权限，失败就退成"只有名字"，别让整个表空间节点打不开
        const r = await client.query<{ n: string }>(
          `select spcname as n from ${catalog} order by 1`
        )
        return r.rows.filter((x) => x.n).map((x) => ({ name: x.n, files: [] }))
      }
    }

    try {
      return await fetch(
        kb ? 'sys_tablespace' : 'pg_tablespace',
        kb ? 'sys_tablespace_size' : 'pg_tablespace_size'
      )
    } catch {
      // 金仓部分版本同时保留 pg_ 别名，倒过来再试一次
      if (!kb) return []
      try {
        return await fetch('pg_tablespace', 'pg_tablespace_size')
      } catch {
        return []
      }
    }
  }

  /**
   * 用户列表页（Navicat「用户」标签页）：能登录的角色。
   *
   * PG 没有"锁定帐号"，只有"到期时间"；这里把已过期的标成 EXPIRED，其余 OPEN，
   * 和 Oracle 那一列的语义对得上，界面上不用为 PG 换个说法。
   */
  async userRows(_database?: string): Promise<UserRow[]> {
    try {
      const client = await this.get()
      const r = await client.query<{ n: string; su: boolean; vu: Date | null; lim: number }>(
        `select rolname as n, rolsuper as su, rolvaliduntil as vu, rolconnlimit as lim
           from pg_roles where rolcanlogin order by 1`
      )
      const now = Date.now()
      return r.rows.map((x) => {
        /*
         * PG 的 rolvaliduntil 常是 'infinity'（永不过期）。new Date('infinity') 是
         * Invalid Date，再 .toISOString() 会抛 RangeError —— 整个列表就空了。
         * 所以先取时间戳判有效，无效一律当"不过期"。
         */
        const ms = x.vu ? new Date(x.vu).getTime() : Number.NaN
        const valid = Number.isFinite(ms)
        return {
          name: x.n,
          admin: x.su,
          status: valid && ms < now ? 'EXPIRED' : 'OPEN',
          expireDate: valid ? new Date(ms).toISOString() : undefined
        }
      })
    } catch {
      return []
    }
  }

  /** 角色列表页：不能登录的角色（PG 里角色和用户是同一张表，靠 rolcanlogin 分） */
  async roleRows(_database?: string): Promise<RoleRow[]> {
    try {
      const client = await this.get()
      const r = await client.query<{ n: string; su: boolean }>(
        `select rolname as n, rolsuper as su from pg_roles where not rolcanlogin order by 1`
      )
      return r.rows.map((x) => ({ name: x.n, admin: x.su }))
    } catch {
      return []
    }
  }

  /** 表空间列表页：PG 的表空间没有状态 / 区管理这些概念，只有名字和占用大小 */
  async tablespaceRows(database?: string): Promise<TablespaceRow[]> {
    const list = await this.tablespaces(database)
    return list.map((t) => ({ name: t.name, sizeMB: t.sizeMB }))
  }

  /**
   * 角色名。
   *
   * 角色和表空间一样是 cluster 级（`pg_authid` 是共享目录），所以不切库。
   * `pg_` 开头的是 PG 的内置角色（pg_read_all_data 之类），金仓对应的是 `sys_`
   * 开头（sys_monitor、sys_execute_server_program…），列出来只会干扰。
   */
  async roleNames(_database?: string): Promise<string[]> {
    const client = await this.get()
    const kb = this.kind === 'kingbase'
    const one = async (v: string): Promise<string[]> => {
      const r = await client.query<{ n: string }>(
        `select rolname as n from ${v}
          where rolname not like 'pg\\_%'${kb ? " and rolname not like 'sys\\_%'" : ''}
          order by 1`
      )
      return r.rows.map((x) => x.n).filter(Boolean)
    }
    try {
      return await one('pg_roles')
    } catch {
      try {
        return await one('sys_roles')
      } catch {
        return []
      }
    }
  }

  /**
   * 建库表单的候选值。
   *
   * 每条都是独立的"能拿到就给、拿不到就空"：金仓某些版本没有 pg_roles
   * （对应 sys_roles），权限受限的账号也查不到表空间。任何一条失败都只让
   * 那个下拉退化成空，而不是整个对话框报错 —— 建库这件事不该被一个字典卡住。
   */
  async databaseOptions(): Promise<DatabaseOptions> {
    const client = await this.get()
    const col = async (sql: string): Promise<string[]> => {
      try {
        const r = await client.query<{ n: string | null }>(sql)
        return r.rows.map((x) => x.n).filter((x): x is string => !!x)
      } catch {
        return []
      }
    }

    /*
     * 串行发，不 Promise.all：一条会话只有一条 client，五条字典查询同时塞进去
     * 会触发 pg 的 "client is already executing a query"（pg@9 直接报错）。
     * 这几条都是毫秒级的小字典，串起来也就多十几毫秒，比偶发告警值。
     */
    const owners = await col("select rolname as n from pg_roles where rolname !~ '^pg_' order by 1")
    /*
     * 模板候选 —— 口径对齐 Navicat：它把实例上全部库都列出来，因为 PG 确实允许
     * 「以任意库为模板复制」。服务端的判定是 `datistemplate` 或 `datallowconn`：
     * 两者都不满足的库（被 ALLOW_CONNECTIONS false 关掉的业务库）列出来只会白选一场，
     * 所以按这个条件过滤，再让真正的模板库排在前面。
     */
    const templates = await col(
      `select datname as n from pg_database
        where datistemplate or datallowconn
        order by datistemplate desc, datname`
    )
    // 哪些是真模板：界面据此把"复制一个业务库"和"基于模板建空库"分开说
    const builtinTemplates = await col(
      'select datname as n from pg_database where datistemplate order by 1'
    )
    // pg_encoding_to_char 对非法编号返回空串，正好当过滤条件用
    const encodings = await col(
      `select pg_encoding_to_char(i) as n
         from generate_series(1, 41) i
        where pg_encoding_to_char(i) <> ''
        order by 1`
    )
    // 只留和当前库同编码（或与编码无关的 -1）的排序规则，几千条全列出来没法用
    const collations = await col(
      `select distinct collname as n
         from pg_collation
        where collencoding = -1
           or collencoding = (select encoding from pg_database where datname = current_database())
        order by 1`
    )
    const tablespaces = await col('select spcname as n from pg_tablespace order by 1')

    // 默认值取当前库的实际配置：用户点开对话框看到的就是"照现在这个库来一份"
    let defaults: DatabaseOptions['defaults'] = {}
    try {
      const r = await client.query<{
        encoding: string
        collate: string
        ctype: string
        tablespace: string
        owner: string
      }>(
        `select pg_encoding_to_char(d.encoding) as encoding,
                d.datcollate as collate,
                d.datctype as ctype,
                (select spcname from pg_tablespace t where t.oid = d.dattablespace) as tablespace,
                current_user as owner
           from pg_database d
          where d.datname = current_database()`
      )
      const row = r.rows[0]
      if (row) {
        defaults = {
          owner: row.owner,
          template: templates.includes('template1') ? 'template1' : templates[0],
          encoding: row.encoding,
          collation: row.collate,
          ctype: row.ctype,
          tablespace: row.tablespace
        }
      }
    } catch {
      /* 拿不到就用表单自己的兜底值 */
    }

    return { supported: true, owners, templates, builtinTemplates, encodings, collations, tablespaces, defaults }
  }

  /**
   * 库的当前属性（编辑库表单回填）。
   *
   * 全在 pg_database 里，一条语句拿全：编码 / 排序规则 / 字符分类 / 所有者 /
   * 表空间 / 连接上限 / 允许连接 / 模板标记。注释放在**共享**目录
   * （pg_shdescription）里，所以用 shobj_description 而不是 obj_description ——
   * 后者查的是当前库的 pg_description，跨库拿不到。
   *
   * 查不到（库刚被别人删掉）抛错，让界面显示"这个库不见了"，
   * 比回一份空表单再让用户改完保存失败要清楚。
   */
  async databaseInfo(name: string): Promise<DatabaseInfo> {
    const client = await this.get()
    const r = await client.query<{
      name: string
      encoding: string
      collate: string
      owner: string
      tablespace: string
      connlimit: number
      allowconn: boolean
      istemplate: boolean
      comment: string | null
    }>(
      `select d.datname as name,
              pg_encoding_to_char(d.encoding) as encoding,
              d.datcollate as collate,
              pg_get_userbyid(d.datdba) as owner,
              (select spcname from pg_tablespace t where t.oid = d.dattablespace) as tablespace,
              d.datconnlimit as connlimit,
              d.datallowconn as allowconn,
              d.datistemplate as istemplate,
              shobj_description(d.oid, 'pg_database') as comment
         from pg_database d
        where d.datname = $1`,
      [name]
    )
    const row = r.rows[0]
    if (!row) throw new Error(`数据库 ${name} 不存在或没有权限查看`)
    return {
      name: row.name,
      // 编码只在建库时定得下来，编辑页不摆这一格；这里仍带出去，给"更改"摘要留个对照
      charset: row.encoding,
      collate: row.collate,
      owner: row.owner,
      tablespace: row.tablespace,
      connectionLimit: row.connlimit,
      allowConnections: row.allowconn,
      isTemplate: row.istemplate,
      comment: row.comment ?? ''
    }
  }

  async schemas(database?: string): Promise<string[]> {
    const client = await this.get(database)
    const r = await client.query<{ n: string }>(
      `select nspname as n from pg_namespace
        where nspname not in ('pg_catalog','information_schema','pg_toast')
          and nspname not like 'pg_temp%'
          and nspname not like 'pg_toast_temp%'
        order by 1`
    )
    return r.rows.map((x) => x.n)
  }

  /**
   * 模式属性：所有者 + 注释。
   *
   * 注释不用去翻 pg_description —— `obj_description(oid, 'pg_namespace')` 就是
   * 它；所有者用 `pg_get_userbyid(nspowner)`，直接给角色名而不是 oid。
   * 查不到（模式已被别人删掉）就抛错，让界面显示"这个模式不见了"，
   * 比回一份空表单再让保存失败要清楚。
   */
  async schemaInfo(database: string | undefined, schema: string): Promise<SchemaInfo> {
    const client = await this.get(database)
    const r = await client.query<{ name: string; owner: string; comment: string | null }>(
      `select n.nspname as name,
              pg_get_userbyid(n.nspowner) as owner,
              obj_description(n.oid, 'pg_namespace') as comment
         from pg_namespace n
        where n.nspname = $1`,
      [schema]
    )
    const row = r.rows[0]
    if (!row) throw new Error(`模式 ${schema} 不存在`)
    return { name: row.name, owner: row.owner, comment: row.comment ?? '' }
  }

  /**
   * 单个角色的属性。
   *
   * PG 里"用户"就是能登录的角色，所以这里查的还是 pg_roles —— 只是把
   * rolcanlogin / rolsuper 这些位拿出来，界面上才分得清"这是个人还是权限组"。
   * 已授角色走 pg_auth_members（member → roleid），注释在 pg_shdescription 里。
   */
  async userInfo(_database: string | undefined, name: string): Promise<UserInfo> {
    const client = await this.get()
    const r = await client.query<{
      name: string
      can_login: boolean
      super_user: boolean
      create_db: boolean
      create_role: boolean
      conn_limit: number
      comment: string | null
      valid_until: Date | string | null
    }>(
      `select r.rolname as name,
              r.rolcanlogin as can_login,
              r.rolsuper as super_user,
              r.rolcreatedb as create_db,
              r.rolcreaterole as create_role,
              r.rolconnlimit as conn_limit,
              r.rolvaliduntil as valid_until,
              d.description as comment
         from pg_roles r
         left join pg_shdescription d
                on d.objoid = r.oid and d.classoid = 'pg_authid'::regclass
        where r.rolname = $1`,
      [name]
    )
    const row = r.rows[0]
    if (!row) throw new Error(`用户 ${name} 不存在`)

    let roles: string[] = []
    try {
      const m = await client.query<{ n: string }>(
        `select g.rolname as n
           from pg_auth_members m
           join pg_roles g on g.oid = m.roleid
           join pg_roles u on u.oid = m.member
          where u.rolname = $1
          order by 1`,
        [name]
      )
      roles = m.rows.map((x) => x.n).filter(Boolean)
    } catch {
      /* 极老的兼容层没有 pg_auth_members，退化成"没有已授角色" */
    }

    return {
      name: row.name,
      canLogin: row.can_login,
      superuser: row.super_user,
      createDb: row.create_db,
      createRole: row.create_role,
      connectionLimit: row.conn_limit,
      validUntil: pgTimeText(row.valid_until),
      comment: row.comment ?? '',
      roles
    }
  }

  async tables(database: string | undefined, schema: string): Promise<TableInfo[]> {
    const client = await this.get(database)
    const r = await client.query<{
      schema: string
      name: string
      kind: string
      comment: string | null
    }>(
      `select n.nspname as schema,
              c.relname as name,
              case c.relkind
                when 'r' then 'table'
                when 'v' then 'view'
                when 'm' then 'matview'
                when 'p' then 'partitioned'
                when 'f' then 'foreign'
              end as kind,
              obj_description(c.oid, 'pg_class') as comment
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1
          and c.relkind in ('r','v','m','p','f')
        order by 1, 2`,
      [schema]
    )
    return r.rows.map((x) => ({
      schema: x.schema,
      name: x.name,
      kind: x.kind ?? 'table',
      comment: x.comment ?? undefined
    }))
  }

  /**
   * 某个模式下的函数名。
   *
   * 口径跟 `listFunctions`（补全用的全库清单）一致：pg_proc 里有什么就给什么，
   * 不按"像不像人写的"筛掉运算符实现和类型 I/O 那批 —— 树上的分类节点本来就该
   * 如实反映库里有什么。收窄只靠 nspname，重载靠 distinct 收成一条名字。
   */
  async routines(database: string | undefined, schema: string): Promise<string[]> {
    const client = await this.get(database)
    const r = await client.query<{ n: string }>(
      `select distinct p.proname as n
         from pg_proc p
         join pg_namespace ns on ns.oid = p.pronamespace
        where ns.nspname = $1
        order by 1`,
      [schema]
    )
    return r.rows.map((x) => x.n)
  }

  async columns(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ColumnInfo[]> {
    const client = await this.get(database)
    const r = await client.query<{
      name: string
      data_type: string
      nullable: boolean
      default_value: string | null
      comment: string | null
      pk: boolean
      collation: string | null
      virtual_type: string | null
      identity: string | null
    }>(
      `select a.attname as name,
              format_type(a.atttypid, a.atttypmod) as data_type,
              not a.attnotnull as nullable,
              pg_get_expr(d.adbin, d.adrelid) as default_value,
              /* 'd' = BY DEFAULT, 'a' = ALWAYS，空串 = 不是 identity 列。
                 设计器据此回显「自增」，改别处再保存时不会把自增抹掉。 */
              nullif(a.attidentity, '') as identity,
              col_description(a.attrelid, a.attnum) as comment,
              exists (
                select 1 from pg_index i
                 where i.indrelid = a.attrelid
                   and a.attnum = any(i.indkey)
                   and i.indisprimary
              ) as pk,
              /* 只在"显式指定、且与类型默认不同"时才读：PG 给 text 列的
                 attcollation 永远指向 default（100），照抄会让每列都写着 default */
              case when a.attcollation <> 0 and a.attcollation <> t.typcollation
                   then coll.collname end as collation,
              /* 域 / 枚举 / 组合 / 范围类型：Navicat 把这类叫"虚拟类型"，
                 类型列里只写这个名字，属性区单独回填一次 */
              case when t.typtype in ('d', 'e', 'c', 'r')
                   then format_type(a.atttypid, null) end as virtual_type
         from pg_attribute a
         join pg_class c on c.oid = a.attrelid
         join pg_namespace n on n.oid = c.relnamespace
         join pg_type t on t.oid = a.atttypid
         left join pg_collation coll on coll.oid = a.attcollation
         left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped
        order by a.attnum`,
      [schema, table]
    )
    return r.rows.map((x) => ({
      name: x.name,
      dataType: navicatPgType(x.data_type),
      nullable: x.nullable,
      primaryKey: x.pk,
      defaultValue: x.default_value ?? undefined,
      comment: x.comment ?? undefined,
      collation: x.collation ?? undefined,
      virtualType: x.virtual_type ? navicatPgType(x.virtual_type) : undefined,
      // identity 列没有 pg_attrdef（default_value 为空），自增全靠这一位
      autoIncrement: !!x.identity
    }))
  }

  /**
   * 属性区两个下拉的候选。
   *
   * 排序规则只取「当前库编码可用」的那些：`collencoding = -1` 是跟编码无关的
   * （C / POSIX / ICU），其余跟库编码对齐。不筛会拿到别的编码下的排序规则，
   * 选了一个 PG 直接报 `collation ... is not valid for encoding`。
   * 自定义类型只认用户建的（域 / 枚举 / 复合 / 范围），系统那几百个不算候选。
   */
  async columnPicks(database: string | undefined): Promise<ColumnPicks> {
    const client = await this.get(database)
    const coll = await client.query<{ collname: string }>(
      `select collname from pg_collation
        where collencoding = -1
           or collencoding = (select encoding from pg_database where datname = current_database())
        order by collname`
    )
    const types = await client.query<{ typname: string }>(
      `select t.typname
         from pg_type t
         join pg_namespace n on n.oid = t.typnamespace
        where t.typtype in ('d', 'e', 'c', 'r')
          and n.nspname not in ('pg_catalog', 'information_schema')
        order by t.typname`
    )
    /*
     * 列类型清单：直接用 `pg_type`，不在这里维护一份手写的表。
     *
     * · `format_type(oid, null)` 给的是 PG 自己的叫法（`integer`、
     *   `character varying`、`timestamp without time zone`），也正是
     *   `information_schema` / `\d` 里看到的那套 —— 界面上照原样显示，
     *   不做短名归一，也不翻译成中文。
     * · `typtype` 取 b/d/e/r/m：基类型、域、枚举、范围、多范围 —— 这五种都能
     *   直接写进 CREATE TABLE。伪类型（`any*` / `internal` / `record` /
     *   `trigger` / `cstring` / `void` / `unknown` 这一类）的 typtype 是 'p'，
     *   只能在函数签名里出现，靠这个条件一次性排掉，不必再逐个点名。
     * · 系统类型（`pg_catalog` 里的 `pg_lsn` / `pg_snapshot` / `regclass`
     *   家族 / `"char"` / `cid` / `aclitem`）**照收**：它们是合法的列类型，
     *   Navicat 那份下拉里也都在。以前用 `typname not like 'pg\_%'` 一刀切，
     *   等于把 `pg_lsn`、`pg_snapshot` 也砍了。
     * · 只排掉几种"能声明、但没法当普通列用"的内部结构：规划器/统计用的
     *   `pg_node_tree`、`pg_ndistinct`、`pg_dependencies`、`pg_mcv_list`、
     *   `pg_brin_*_summary`，以及 PostGIS 空间索引内部用的
     *   `box2d/box2df/box3d/gidx`。它们的值只有内部代码写得出，人工填不进去。
     * · 排除数组（`typcategory = 'A'` / `_int4` 这类内部名）：数组在 PG 里是
     *   独立类型（`int4[]`），真正的"数组"概念由属性区的「维度」处理。
     * · 非 pg_catalog 的那些同样照收：扩展装出来的类型（PostGIS 的 geometry /
     *   geography）和用户自建的域 / 枚举 / 复合 / 范围都是合法列类型。
     */
    const colTypes = await client.query<{ name: string }>(
      `select distinct format_type(t.oid, null) as name
         from pg_type t
         join pg_namespace n on n.oid = t.typnamespace
        where t.typisdefined
          and t.typtype in ('b', 'd', 'e', 'r', 'm')
          and t.typcategory <> 'A'
          and t.typname not like '\\_%'
          and t.typname not in (
                'pg_node_tree', 'pg_ndistinct', 'pg_dependencies', 'pg_mcv_list',
                'pg_brin_bloom_summary', 'pg_brin_minmax_multi_summary',
                'box2d', 'box2df', 'box3d', 'gidx'
              )
          and n.nspname not in ('information_schema', 'pg_toast')
        order by 1`
    )
    /*
     * 几何子类型 + 本库在用的 SRID。
     *
     * 子类型不写死在界面里：PostGIS 认哪几种由它自己说 —— 把 OGC/ISO 的规范名
     * 逐个丢给 `postgis_type_name`，返回 `Invalid…` 的就是这个版本没有的
     * （3.x 起 `CURVE` / `SURFACE` 就只剩别名）。再 union 上 `geometry_columns`
     * 里实际出现过的写法，别家扩展造出来的 typmod 也能冒出来。
     *
     * SRID 只取"本库已在用的"：`spatial_ref_sys` 有八千多行 / 三百多 KB，
     * 打开设计器就全量拉一遍，公网库要好几秒（金仓实测 7 s）。完整列表在
     * 用户真正要选的时候按关键字远程搜（见 geomSrids）。
     *
     * 没装 PostGIS 时这几条全是 `relation does not exist`，整段吞掉 ——
     * 界面上那两格本来就不会出现（只有 PG 系的 geometry 列才有）。
     */
    let geomTypes: string[] = []
    let geomSrids: GeomSridOption[] = []
    try {
      const gt = await client.query<{ name: string }>(GEOM_TYPES_SQL)
      geomTypes = gt.rows.map((r) => r.name)
      const gs = await client.query<{ srid: string; name: string }>(GEOM_SRIDS_USED_SQL)
      geomSrids = gs.rows.map((r) => ({ srid: r.srid, name: r.name }))
    } catch {
      // 没有 PostGIS：两个候选都留空，界面退回离线清单 + 手输
    }

    return {
      collations: coll.rows.map((r) => r.collname),
      types: types.rows.map((r) => r.typname),
      /* 下拉候选跟列类型用同一套名字，否则读回来的 `int4` 在清单里找不到自己 */
      columnTypes: [...new Set(colTypes.rows.map((r) => navicatPgType(r.name)))],
      geomTypes,
      geomSrids
    }
  }

  /**
   * 按关键字搜坐标系。
   *
   * 空串给"本库已在用的"（进设计器时的初始候选），有字就按 SRID 前缀 +
   * 坐标系名模糊匹配：输入 `4527` 先命中 4527 本身，再是 4527xxx 那族，
   * 最后才是名字里碰巧带这几个数字的。一次 50 条，八千多行不可能全塞给下拉。
   */
  async geomSrids(
    database: string | undefined,
    query: string,
    limit: number
  ): Promise<GeomSridOption[]> {
    const client = await this.get(database)
    const q = (query ?? '').trim()
    if (!q) {
      const r = await client.query<{ srid: string; name: string }>(GEOM_SRIDS_USED_SQL)
      return r.rows.map((x) => ({ srid: x.srid, name: x.name }))
    }
    const n = Math.max(1, Math.min(limit || 50, 200))
    const r = await client.query<{ srid: string; name: string }>(
      `select srid::text as srid,
              coalesce(substring(srtext from '"([^"]+)"'), '') as name
         from spatial_ref_sys
        where srid::text like $1 || '%' or srtext ilike '%' || $1 || '%'
        order by case when srid::text = $1 then 0
                      when srid::text like $1 || '%' then 1
                      else 2 end,
                 srid
        limit $2`,
      [q, n]
    )
    return r.rows.map((x) => ({ srid: x.srid, name: x.name }))
  }

  /**
   * 表上挂着的附属对象，逐类读一遍。
   * 五条查询**必须串行**：同一个 Client 同时在飞两条语句会踩到 pg 的并发告警
   * （pg@9 直接报错）。这类元数据一次读几毫秒，串行的代价可以忽略。
   */
  async tableObjects(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableObjects> {
    const client = await this.get(database)
    const out: TableObjects = { indexes: [], constraints: [], rules: [], triggers: [], options: {} }

    // ① 索引。主键和唯一约束背后的那些索引不算"用户建的索引"：
    //    它们归 字段(主键) / 唯一 两个标签页，这里再列一遍会让人以为是两份东西
    const idx = await client.query<{
      name: string
      uniq: boolean
      method: string
      def: string
      pred: string | null
      comment: string | null
    }>(
      `select c.relname as name,
              i.indisunique as uniq,
              am.amname as method,
              pg_get_indexdef(i.indexrelid) as def,
              pg_get_expr(i.indpred, i.indrelid) as pred,
              obj_description(c.oid, 'pg_class') as comment
         from pg_index i
         join pg_class c on c.oid = i.indexrelid
         join pg_class t on t.oid = i.indrelid
         join pg_namespace n on n.oid = t.relnamespace
         join pg_am am on am.oid = c.relam
        where n.nspname = $1 and t.relname = $2
          and not exists (select 1 from pg_constraint k where k.conindid = i.indexrelid)
        order by c.relname`,
      [schema, table]
    )
    out.indexes = idx.rows.map((r) => ({
      name: r.name,
      unique: r.uniq,
      method: r.method,
      columns: indexColumns(r.def),
      where: r.pred ?? undefined,
      comment: r.comment ?? undefined
    }))

    // ② 约束。p（主键）不在这里 —— 主键由"字段"页的勾选管，列两遍会打架
    const con = await client.query<{ name: string; contype: string; def: string }>(
      `select conname as name, contype, pg_get_constraintdef(oid) as def
         from pg_constraint
        where conrelid = format('%I.%I', $1::text, $2::text)::regclass
          and contype in ('u','c','f','x')
        order by conname`,
      [schema, table]
    )
    out.constraints = con.rows
      .map((r) => {
        const kind = CONSTRAINT_KIND[r.contype]
        return kind ? { kind, name: r.name, body: r.def.trim() } : null
      })
      .filter((x): x is TableConstraintDef => !!x)

    // ③ 规则。'_RETURN' 是视图的返回规则，不是用户写的
    const rules = await client.query<{ name: string; def: string }>(
      `select r.rulename as name, pg_get_ruledef(r.oid) as def
         from pg_rewrite r
         join pg_class c on c.oid = r.ev_class
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1 and c.relname = $2 and r.rulename <> '_RETURN'
        order by r.rulename`,
      [schema, table]
    )
    out.rules = rules.rows.map((r) => ({ name: r.name, sql: r.def.trim() }))

    // ④ 触发器。内部触发器（外键的实现、约束触发器）不给编辑
    const trg = await client.query<{ name: string; def: string }>(
      `select t.tgname as name, pg_get_triggerdef(t.oid, true) as def
         from pg_trigger t
         join pg_class c on c.oid = t.tgrelid
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1 and c.relname = $2 and not t.tgisinternal
        order by t.tgname`,
      [schema, table]
    )
    out.triggers = trg.rows.map((r) => ({ name: r.name, sql: r.def.trim() }))

    // ⑤ 表级选项 / 表空间 / 注释
    const rel = await client.query<{
      reloptions: string[] | null
      tablespace: string | null
      persistence: string
      owner: string
      comment: string | null
    }>(
      `select c.reloptions,
              ts.spcname as tablespace,
              c.relpersistence as persistence,
              pg_get_userbyid(c.relowner) as owner,
              obj_description(c.oid, 'pg_class') as comment
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         left join pg_tablespace ts on ts.oid = c.reltablespace
        where n.nspname = $1 and c.relname = $2`,
      [schema, table]
    )
    const row = rel.rows[0]
    if (row) {
      /*
       * pg 把存储参数存成 {fillfactor=70,autovacuum_enabled=false}。
       * fillfactor 在界面上有独立的「填充因子」一格（Navicat 那样），
       * 所以从这串里摘出来单独放；剩下的一律按逗号铺开给自由文本框。
       */
      const opts = row.reloptions ?? []
      const ff = opts.find((o) => /^fillfactor=/i.test(o))
      out.options = {
        storage: opts.filter((o) => !/^fillfactor=/i.test(o)).join(', '),
        fillFactor: ff ? ff.split('=')[1] : undefined,
        tablespace: row.tablespace ?? undefined,
        // relpersistence: p 普通 / u unlogged / t 临时
        unlogged: row.persistence === 'u',
        owner: row.owner ?? undefined
      }
      out.comment = row.comment ?? undefined
    }
    return out
  }

  /**

   * 用 `pg_constraint` 而不是 `information_schema`：后者在多列外键上会把
   * 「本表列」和「引用列」拆成两张表靠 position 对齐，写起来更绕；
   * `conkey` / `confkey` 本身就是一一对应的数组，`unnest(a, b)` 直接展开成行。
   */
  async foreignKeys(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ForeignKeyInfo[]> {
    const client = await this.get(database)
    const r = await client.query<{
      col_name: string
      ref_schema: string
      ref_table: string
      ref_column: string
    }>(
      `select a.attname as col_name,
              rn.nspname as ref_schema,
              rc.relname as ref_table,
              ra.attname as ref_column
         from pg_constraint con
         join pg_class c on c.oid = con.conrelid
         join pg_namespace n on n.oid = c.relnamespace
         join pg_class rc on rc.oid = con.confrelid
         join pg_namespace rn on rn.oid = rc.relnamespace
         join lateral unnest(con.conkey, con.confkey) as pair(attnum, refattnum) on true
         join pg_attribute a on a.attrelid = con.conrelid and a.attnum = pair.attnum
         join pg_attribute ra on ra.attrelid = con.confrelid and ra.attnum = pair.refattnum
        where con.contype = 'f' and n.nspname = $1 and c.relname = $2
        order by a.attnum`,
      [schema, table]
    )
    return r.rows.map((x) => ({
      column: x.col_name,
      refSchema: x.ref_schema,
      refTable: x.ref_table,
      refColumn: x.ref_column
    }))
  }

  /**
   * 视图 / 表能不能直接 update。
   *
   * `pg_relation_is_updatable(oid, include_triggers)` 返回位掩码。
   * 文档只写了"bitmask"，实际是 PG 内部按 `1 << CmdType` 位移出来的：
   * INSERT=8、**UPDATE=4**、DELETE=16 —— 一张普通表实测返回 28（8+4+16），
   * 不是常见的 1/2/4，第一次写的时候按 2 判断，结果全被当成只读。
   *
   * 第二个参数传 true 会把 **INSTEAD OF 触发器**算进去，正好是这里要的语义
   * （视图配触发器当写入口，写就算成功）。两次调用做差，还能分出
   * "视图本身可自动更新"和"全靠触发器"两种。
   *
   * 之所以不用 information_schema.views.is_updatable：那个字段只反映
   * 自动可更新视图，带 INSTEAD OF 触发器的复杂视图它照样报 NO，
   * 一问就漏掉最常见的那种情况。
   */
  async access(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<RelationAccess> {
    const client = await this.get(database)
    try {
      const r = await client.query<{ kind: string; plain: number; via: number }>(
        `select c.relkind::text as kind,
                pg_relation_is_updatable(c.oid, false) as plain,
                pg_relation_is_updatable(c.oid, true)  as via
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = $1 and c.relname = $2`,
        [schema, table]
      )
      const row = r.rows[0]
      if (!row) return { kind: 'table', updatable: true, viaTrigger: false }
      const plain = Number(row.plain ?? 0)
      const via = Number(row.via ?? 0)
      return {
        kind: REL_KIND[row.kind] ?? 'other',
        updatable: (via & UPDATE_BIT) !== 0,
        viaTrigger: (via & UPDATE_BIT) !== 0 && (plain & UPDATE_BIT) === 0
      }
    } catch {
      /*
       * 老版本 / 部分金仓发行版没有这个函数。退回 information_schema：
       * 拿到的只是"自动可更新视图"，带触发器的视图会被漏判成只读 ——
       * 漏判只是双击不进去，不会写坏数据，这个方向可以接受。
       */
      const r = await client.query<{ up: string | null }>(
        `select (select v.is_updatable
                   from information_schema.views v
                  where v.table_schema = $1 and v.table_name = $2) as up`,
        [schema, table]
      )
      const up = r.rows[0]?.up
      return { kind: up ? 'view' : 'table', updatable: up === 'YES', viaTrigger: false }
    }
  }

  /**
   * 扩展目录。
   *
   * 一次查询拿到「全实例有哪些扩展 + 当前库里装了哪些」：
   * `pg_available_extensions` 是实例级目录（每个库看到同一份清单），
   * `pg_extension` 是**当前库**装了哪些 —— 按名字左连，正好分出两栏。
   *
   * 不用 information_schema 是因为它没有 available 那一侧；
   * 而 PG 的扩展本来就是「介质上有文件、库里没装就等于没有」。
   */
  async extensions(database?: string): Promise<ExtensionList> {
    const client = await this.get(database)
    try {
      const r = await client.query<{
        name: string
        version: string | null
        installed: string | null
        comment: string | null
      }>(
        `select a.name::text as name,
                a.default_version::text as version,
                e.extversion::text as installed,
                a.comment::text as comment
           from pg_available_extensions a
           left join pg_extension e on e.extname = a.name
          order by a.name`
      )
      const available: ExtensionItem[] = []
      const installed: ExtensionItem[] = []
      for (const row of r.rows) {
        const item: ExtensionItem = {
          name: row.name,
          version: row.version ?? '',
          installedVersion: row.installed ?? undefined,
          comment: row.comment ?? undefined
        }
        // 有 extversion 才算装上了：左连出来是 null 就是没装
        if (row.installed) installed.push(item)
        else available.push(item)
      }
      return { available, installed, supported: true }
    } catch (err) {
      // 权限不足 / 老版本目录表缺失：说清是「读不到」，不是「一个扩展都没有」
      return { available: [], installed: [], supported: false, reason: explainError(err) }
    }
  }

  /**
   * 装一个扩展。
   *
   * 用 `if not exists` 而不是先查再装：两步之间别人装上了会撞车，
   * 而且界面上的列表到点确定时可能已经过时了。
   * 不指定 schema —— 交给扩展自己的 control 文件，硬塞 public 会盖掉它想要的布局。
   */
  async installExtension(database: string | undefined, name: string): Promise<void> {
    const client = await this.get(database)
    await client.query(`create extension if not exists ${quoteIdent(this.kind, name)}`)
  }

  /**
   * 卸一个扩展。
   *
   * 不加 cascade：那会把依赖它的对象（视图、类型、默认值）一起删掉，
   * 而用户此刻在「管理扩展」对话框里，根本没意识到自己在删表。
   * 有依赖就让它报错，把决定权留给人。
   */
  async removeExtension(database: string | undefined, name: string): Promise<void> {
    const client = await this.get(database)
    await client.query(`drop extension ${quoteIdent(this.kind, name)}`)
  }

  async useDatabase(database: string): Promise<boolean> {
    // 先保证连接建起来了；建不起来就抛给上层，别让界面以为切换成功
    await this.get(database)
    this.active = database
    const client = this.clients.get(database)
    if (client) {
      // 切库之后 pid 也变了，取消功能得跟着换
      client
        .query<{ pid: number }>('select pg_backend_pid() as pid')
        .then((r) => {
          if (this.active === database) this.pid = Number(r.rows[0]?.pid ?? 0)
        })
        .catch(() => undefined)
    }
    return true
  }

  /**
   * 切 search_path。
   *
   * 为什么不是"换一个 schema 连接"：PG 的模式不是一个连接维度，
   * 而是在会话里设 `search_path` —— 之后不带模式前缀的表名就按这个顺序找。
   * 只设同名模式一个，不保留 public：用户在界面上明确选了 public 之外的模式，
   * 就是想让 `select * from foo` 落到那个模式里去。
   *
   * `set` 不参与事务回滚（除非是 set local），这里正好要它持久。
   */
  async useSchema(schema: string): Promise<boolean> {
    const client = await this.get(this.active)
    await client.query(`set search_path to ${quoteIdent(this.kind, schema)}`)
    return true
  }

  /**
   * 取消正在跑的语句。
   *
   * 为什么不直接 destroy 客户端：那会把整条连接连同会话状态（临时表、SET 过的参数、
   * 事务）一起炸掉，用户只是想让一条慢查询停下来。
   * pg_cancel_backend 是官方支持的"只停这条语句"手段 —— 但它得**从另一条连接发**，
   * 因为我们自己的连接此刻正忙在查询里，再往上排任务只会排在后面等。
   */
  async cancel(): Promise<boolean> {
    if (!this.pid) return false
    const tmp = new Client({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.active || this.cfg.database || undefined,
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
      application_name: 'ThBD-cancel',
      connectionTimeoutMillis: 5000
    })
    try {
      await tmp.connect()
      const r = await tmp.query<{ ok: boolean }>('select pg_cancel_backend($1) as ok', [this.pid])
      return r.rows[0]?.ok === true
    } catch (err) {
      console.error('[pg] 取消查询失败', explainError(err))
      return false
    } finally {
      await tmp.end().catch(() => undefined)
    }
  }
}

/**
 * OID → 类型名。
 *
 * pg 的结果集只给 dataTypeID，不给类型名（省一次系统表查询）。
 * 这里列的是内置类型的全集里最常用的那批；查不到的显示 `oid:1234`，
 * 不影响使用，只是看着朴素一点。
 */
const OID: Record<number, string> = {
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  26: 'oid',
  114: 'json',
  142: 'xml',
  194: 'pg_node_tree',
  600: 'point',
  601: 'lseg',
  602: 'path',
  603: 'box',
  604: 'polygon',
  628: 'line',
  650: 'cidr',
  700: 'float4',
  701: 'float8',
  705: 'unknown',
  790: 'money',
  829: 'macaddr',
  869: 'inet',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1266: 'timetz',
  1560: 'bit',
  1562: 'varbit',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb',
  3904: 'int4range',
  3906: 'numrange',
  3908: 'tsrange',
  3910: 'tstzrange',
  3912: 'daterange'
}

function oidName(oid: number): string {
  return OID[oid] ?? `oid:${oid}`
}
