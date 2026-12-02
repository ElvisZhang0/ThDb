import { createConnection, type Connection, type FieldPacket } from 'mysql2/promise'
import type {
  ConnectionConfig,
  DatabaseInfo,
  DatabaseOptions,
  DbKind,
  ColumnInfo,
  ForeignKeyInfo,
  QueryResult,
  RelationAccess,
  TableInfo,
  TableObjects,
  TablespaceRow,
  UserInfo,
  UserDbPriv,
  UserRow,
  RoleRow
} from '../../types'
import { explainError, nowMs, quoteIdent, toCell, type DbDriver } from './shared'

/*
 * 系统库不再隐藏：Navicat 的连接树是把 information_schema / performance_schema /
 * sys 和 mysql 一起列出来的，app 要对齐就得照列。之前藏掉是为了界面干净，
 * 但用户核对数量时对不上 —— 这类"看起来多余"的系统库反而是排查问题的入口
 * （查 information_schema 的列类型、performance_schema 的性能数据都常用）。
 */

/**
 * MySQL 的列类型名（CREATE TABLE 里能写的那些）。
 *
 * 这台服务器装的是 MySQL 还是 MariaDB、开了哪些引擎，从系统表里都读不出
 * "支持哪些类型" —— 类型是编进服务端的。所以这份是静态的，字段类型下拉
 * 直接照这些名字列出来，不加中文、不分组；数据里出现过的额外名字会由
 * `information_schema.columns` 补进来（见 columnPicks）。
 */
const MYSQL_TYPE_NAMES: string[] = [
  'tinyint',
  'smallint',
  'mediumint',
  'int',
  'int unsigned',
  'bigint',
  'bigint unsigned',
  'smallint unsigned',
  'mediumint unsigned',
  'tinyint unsigned',
  'decimal',
  'numeric',
  'float',
  'double',
  'bit',
  'boolean',
  'date',
  'datetime',
  'timestamp',
  'time',
  'year',
  'char',
  'varchar',
  'tinytext',
  'text',
  'mediumtext',
  'longtext',
  'binary',
  'varbinary',
  'tinyblob',
  'blob',
  'mediumblob',
  'longblob',
  'enum',
  'set',
  'json',
  'geometry',
  'point',
  'linestring',
  'polygon',
  'multipoint',
  'multilinestring',
  'multipolygon',
  'geometrycollection'
]

export class MysqlDriver implements DbDriver {
  readonly kind: DbKind
  private conn: Connection | null = null
  private current = ''

  /**
   * `kind` 允许注入 'mariadb' —— MariaDB 与 MySQL 同协议同字典，整套实现共用；
   * 区别只有版本串前缀和几个方言细节，都在本类里按 `this.mariadb` 分叉。
   */
  constructor(
    private cfg: ConnectionConfig,
    kind: DbKind = 'mysql'
  ) {
    this.kind = kind
  }

  /** 是不是 MariaDB。连上之前只能按配置猜，连上之后以服务端版本串为准 */
  private mariadb = false

  async connect(): Promise<string> {
    const conn = await createConnection({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.cfg.database || undefined,
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
      connectTimeout: 15000,
      charset: 'utf8mb4',
      /**
       * 三个都要开：
       * - dateStrings：DATETIME 直接给字符串。否则 mysql2 会按**本机时区**造 Date 对象，
       *   一个 `2026-11-10 00:00:00` 到了界面上可能变成 `2026-11-09 16:00:00`（差 8 小时），
       *   在数据库工具里这是最招骂的 bug。
       * - supportBigNumbers + bigNumberStrings:false：BIGINT 在安全范围内还是 number，
       *   超了就自动转字符串，不会悄悄丢精度。
       */
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: false,
      // 我们自己按分号拆语句，绝不交给驱动做多语句 —— 那是 SQL 注入的经典温床
      multipleStatements: false,
      // 让服务端把 GROUP BY / ORDER BY 的结果原样返回，别做隐式补全
      rowsAsArray: false
    })
    // 没有这个监听，连接被服务端掐掉时会抛未处理的 'error' 事件，进程直接崩
    conn.on('error', (err: Error) => console.error('[mysql] 连接异常', explainError(err)))
    this.conn = conn

    const [rows] = await conn.query('select version() as v, database() as db')
    const row = (rows as Array<{ v: string; db: string | null }>)[0]
    this.current = row?.db ?? this.cfg.database ?? ''
    const ver = row?.v ?? ''
    /*
     * MariaDB 的 version() 带 `-MariaDB` 后缀（有的版本前面还挂着 `5.5.5-` 伪装）。
     * 认后缀比认端口靠谱：同一台机器上 3306 既可能是 MySQL 也可能是 MariaDB。
     */
    this.mariadb = /mariadb/i.test(ver)
    return `${this.mariadb ? 'MariaDB' : 'MySQL'} ${ver}`.trim()
  }

  private need(): Connection {
    if (!this.conn) throw new Error('连接已关闭')
    return this.conn
  }

  async close(): Promise<void> {
    if (!this.conn) return
    const c = this.conn
    this.conn = null
    await c.end().catch(() => undefined)
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const conn = this.need()
    const t0 = nowMs()
    // rowsAsArray 让结果按列序返回，跟 pg 那边保持一致（同名列不会被覆盖）
    const [raw, fields] = await conn.query({ sql, rowsAsArray: true })
    const durationMs = nowMs() - t0
    const fps = (fields ?? []) as FieldPacket[]

    if (fps.length === 0) {
      // INSERT/UPDATE/DELETE/DDL：raw 是 ResultSetHeader
      const head = raw as unknown as { affectedRows?: number; info?: string }
      return {
        statement: sql,
        columns: [],
        rows: [],
        rowCount: 0,
        affectedRows: head?.affectedRows,
        durationMs
      }
    }

    const all = raw as unknown[][]
    // cap = Infinity 就是"有多少读多少"（设置里已经没有取回上限这一项）
    const cap = maxRows ?? Infinity
    const truncated = all.length > cap
    const rows = (truncated ? all.slice(0, cap) : all).map((r) => r.map(toCell))
    return {
      statement: sql,
      columns: fps.map((f) => ({
        name: f.name,
        dataType: mysqlTypeName(f.type),
        // flags & 1 = NOT_NULL_FLAG
        nullable: (Number(f.flags ?? 0) & 1) === 0
      })),
      rows,
      rowCount: rows.length,
      durationMs,
      truncated
    }
  }

  /**
   * 库的当前属性（编辑库表单回填）。
   *
   * MySQL / MariaDB 的库只有一个可改的属性组：默认字符集 + 排序规则，
   * 都在 information_schema.SCHEMATA 里。编码（utf8 / utf8mb4）就是"字符集"
   * 这一列，没有独立的 encoding；注释 MariaDB 的 CREATE DATABASE 支持，
   * 但 information_schema 不落这个字段，读不回来 —— 所以编辑页不摆注释页。
   */
  async databaseInfo(name: string): Promise<DatabaseInfo> {
    const conn = this.need()
    const [rows] = await conn.query(
      `select DEFAULT_CHARACTER_SET_NAME as cs, DEFAULT_COLLATION_NAME as co
         from information_schema.SCHEMATA
        where SCHEMA_NAME = ?`,
      [name]
    )
    const row = (rows as Array<{ cs: string; co: string }>)[0]
    if (!row) return { name, note: `读不到库 ${name} 的字符集（可能没有权限，或库已不存在）` }
    return { name, charset: row.cs, collate: row.co }
  }

  async databases(): Promise<string[]> {
    const conn = this.need()
    const [rows] = await conn.query(
      'select schema_name as n from information_schema.schemata order by 1'
    )
    return (rows as Array<{ n: string }>).map((r) => r.n).filter(Boolean)
  }

  /**
   * 服务端账号（user@host）。
   *
   * MySQL 的用户不属于任何一个库 —— 它是服务端级的账号，所以挂在连接下面、
   * 和库并列，不进库里面。`mysql.user` 读不到（非 root 很常见）就返回空，
   * 让"用户"分组变成一个空节点，比整棵树报错好。
   */
  async users(_database?: string): Promise<string[]> {
    try {
      const conn = this.need()
      const [rows] = await conn.query('select user as u, host as h from mysql.user order by 1, 2')
      return (rows as Array<{ u: string; h: string }>)
        .filter((r) => r.u)
        .map((r) => `${r.u}@${r.h}`)
    } catch {
      return []
    }
  }

  /**
   * 单个账号的属性。
   *
   * 只读"编辑表单要回填的"那几项：host 用来定位（`user@host` 是两段），
   * account_locked 让界面能提示"这号被锁了"。权限位（Super_priv 那一堆）
   * 不在这里展开 —— 编辑页不收它们，读了也只是噪音。
   * 口令读不到明文，也不该读摘要。
   */
  async userInfo(_database: string | undefined, name: string, host?: string): Promise<UserInfo> {
    const conn = this.need()
    const h = (host || '').trim() || '%'
    /*
     * 除了定位用的 user@host，这里多读 Navicat 「新建用户」里那几项：
     * plugin（认证插件）、max_* 四列（高级页的资源限制）、
     * ssl_type / x509_* / ssl_cipher（高级页的 SSL 分组）。
     * 都是短字符串或整数，一次查询带回来，不比原来多一次往返。
     */
    // MariaDB 的 mysql.user 没有 account_locked / password_lifetime 两列，用常量占位
    const lockedCol = this.mariadb ? `'N' as locked` : 'account_locked as locked'
    const lifeCol = this.mariadb ? 'null as pl' : 'password_lifetime as pl'
    const [rows] = await conn.query(
      `select user as u, host as h, ${lockedCol}, ${lifeCol}, plugin as p,
              max_questions as mq, max_updates as mu,
              max_connections as mc, max_user_connections as muc,
              ssl_type as st, ssl_cipher as sc,
              x509_issuer as xi, x509_subject as xs
         from mysql.user where user = ? and host = ?`,
      [name, h]
    )
    const row = (
      rows as Array<{
        u: string
        h: string
        locked: string
        pl: number | null
        p: string
        mq: number
        mu: number
        mc: number
        muc: number
        st: string | null
        sc: string | null
        xi: string | null
        xs: string | null
      }>
    )[0]
    if (!row) throw new Error(`账号 ${name}@${h} 不存在`)

    let roles: string[] = []
    try {
      const roleSql = this.mariadb
        ? 'select distinct role as r from mysql.roles_mapping where user = ? and host = ? order by 1'
        : 'select distinct from_user as r from mysql.role_edges where to_user = ? and to_host = ? order by 1'
      const [rs] = await conn.query(roleSql, [name, h])
      roles = (rs as Array<{ r: string }>).map((x) => x.r).filter(Boolean)
    } catch {
      /* 5.7 没有 role_edges：没有角色这回事，不是读失败 */
    }

    /*
     * 默认角色（Navicat「成员属于」页的"默认"列）。
     *
     * 只有 MySQL 8 有 DEFAULT ROLE 这个概念：角色授了还得 SET DEFAULT ROLE 才会
     * 登录即生效。MariaDB 里角色一授就生效，没有这一层，所以那边留空。
     */
    let defaultRoles: string[] = []
    if (!this.mariadb) {
      try {
        const [rs] = await conn.query(
          'select default_role_user as r from mysql.default_roles where user = ? and host = ? order by 1',
          [name, h]
        )
        defaultRoles = (rs as Array<{ r: string }>).map((x) => x.r).filter(Boolean)
      } catch {
        /* 5.7 / 非 DBA：读不到就当没有默认角色 */
      }
    }

    /*
     * SHOW GRANTS 是唯一能拿到"这个账号到底有什么权限"的入口：
     * mysql.user 里那四十个 *_priv 列只覆盖服务器级，库表和角色都不在里面。
     * 解析成两类，正好对应界面上的「服务器权限」和「权限」两页：
     *   - ON *.*        → 服务器权限
     *   - ON db.* / db.t → 库表权限
     * `USAGE` 是"没有任何权限"的占位词，不能当成一条真权限收进来。
     */
    let serverPrivs: string[] = []
    let dbPrivs: UserDbPriv[] = []
    try {
      const lit = (v: string): string => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
      const [gs] = await conn.query(`SHOW GRANTS FOR ${lit(name)}@${lit(h)}`)
      const lines = (gs as Array<Record<string, unknown>>).map((r) => String(Object.values(r)[0] ?? ''))
      for (const line of lines) {
        const m = /^GRANT\s+(.+?)\s+ON\s+(.+?)\s+TO\s+/i.exec(line)
        if (!m) continue // GRANT role TO user 这类：角色已经从 role_edges 读到了
        const privs = m[1]
          .split(',')
          .map((x) => x.trim().toUpperCase())
          .filter((x) => x && x !== 'USAGE')
        if (!privs.length) continue
        // ON 后面是反引号包起来的目标，剥掉反引号再判断层级
        const target = m[2].trim()
        const seg = target
          .split('.')
          .map((s) => s.trim().replace(/^`|`$/g, ''))
        if (seg.length !== 2) continue
        const [dbName, tblName] = seg
        if (dbName === '*' && tblName === '*') {
          serverPrivs = privs
          continue
        }
        if (dbName === '*') continue
        // 同一个库 / 表可能出现多行（权限被分批授过），合并成一格
        const hit = dbPrivs.find((d) => d.database === dbName && (d.table || '') === (tblName === '*' ? '' : tblName))
        if (hit) {
          for (const p of privs) if (!hit.privileges.includes(p)) hit.privileges.push(p)
        } else {
          dbPrivs.push({ database: dbName, table: tblName === '*' ? '' : tblName, privileges: privs })
        }
      }
    } catch {
      /* 没权限执行 SHOW GRANTS（非 DBA 账号）：这两页留空，不影响其它字段 */
    }

    /* 口令过期策略：password_lifetime = 0 → NEVER，> 0 → INTERVAL，null → 跟全局 */
    const life = row.pl === null || row.pl === undefined ? null : Number(row.pl)
    const expirePolicy: UserInfo['passwordExpirePolicy'] =
      life === null ? 'DEFAULT' : life === 0 ? 'NEVER' : 'INTERVAL'
    /* ssl_type 空 = 没要求；MariaDB 用 ANY / SPECIFIED / X509 三个词 */
    const sslType = (row.st || '').trim().toUpperCase()

    return {
      name: row.u,
      host: row.h,
      roles,
      defaultRoles,
      authPlugin: row.p || '',
      // 0 = 不限制，界面上的数字框就按 0 显示，不是"空着没读到"
      maxQuestions: Number(row.mq ?? 0) || 0,
      maxUpdates: Number(row.mu ?? 0) || 0,
      maxConnections: Number(row.mc ?? 0) || 0,
      maxUserConnections: Number(row.muc ?? 0) || 0,
      passwordExpirePolicy: expirePolicy,
      passwordExpireDays: life && life > 0 ? life : undefined,
      sslType: sslType === 'NONE' ? '' : sslType,
      sslCipher: (row.sc || '') || undefined,
      sslIssuer: (row.xi || '') || undefined,
      sslSubject: (row.xs || '') || undefined,
      sysPrivileges: serverPrivs,
      dbPrivs,
      note: row.locked === 'Y' ? '账号当前是锁定状态（ACCOUNT LOCK），改口令不会自动解锁' : undefined
    }
  }

  /** 用户列表页：mysql.user 一行一个 用户@主机 */
  async userRows(_database?: string): Promise<UserRow[]> {
    /*
     * MariaDB 的 mysql.user 没有 account_locked / password_expired ——
     * 它也不支持 ACCOUNT LOCK，锁定账号靠的是把 password 置空 + 收回权限。
     * 硬套 MySQL 那句 SQL 会 ORA 式地报"列不存在"，被 catch 吞掉后整页空白。
     */
    if (this.mariadb) {
      try {
        const conn = this.need()
        /*
         * 实测 MariaDB 11.8 的 mysql.user：有 password_expired、plugin、
         * authentication_string，但没有 password_lifetime 和 is_role
         * （角色只体现在 mysql.roles_mapping 里）。所以这边能读的比 MySQL 少，
         * 状态统一按 OPEN，过期只看 password_expired。
         */
        const [rows] = await conn.query(
          `select user as u, host as h, password_expired as pe
             from mysql.user order by 1, 2`
        )
        return (rows as Array<{ u: string; h: string; pe: string | null }>)
          .filter((r) => r.u)
          .map((r) => ({
            // 角色行（MariaDB 也登记在 mysql.user）的 Host 是空串，别拼出 `r_x@`
            name: r.h ? `${r.u}@${r.h}` : r.u,
            status: 'OPEN',
            expireDate: r.pe === 'Y' ? '已过期' : undefined
          }))
      } catch {
        return []
      }
    }
    try {
      const conn = this.need()
      const [rows] = await conn.query(
        `select user as u, host as h, account_locked as lk, password_expired as pe,
                password_lifetime as pl
           from mysql.user order by 1, 2`
      )
      return (rows as Array<{ u: string; h: string; lk: unknown; pe: unknown; pl: number | null }>)
        .filter((r) => r.u)
        .map((r) => ({
          name: `${r.u}@${r.h}`,
          status: r.lk === 'Y' ? 'LOCKED' : 'OPEN',
          expireDate:
            r.pl != null && Number(r.pl) > 0
              ? `每 ${r.pl} 天过期`
              : r.pe === 'Y'
                ? '已过期'
                : undefined
        }))
    } catch {
      return []
    }
  }

  /**
   * 全部角色账号（MySQL 8.0 / MariaDB）。
   *
   * 不能只查 role_edges / roles_mapping：那两张表记的是「谁被授予了哪个角色」，
   * CREATE ROLE 建好但还没授给任何人的角色不在里面 —— 树上「角色」节点因此
   * 是空的，而 Navicat 从 mysql.user 账号字典认角色，照样列得出来。
   *
   * 两份来源取并集：
   *   1) 授权关系表：即使 mysql.user 读不到，已授出去的角色也还在；
   *   2) mysql.user：角色在这里也是一个账号，MySQL 8 的特征是
   *      account_locked='Y' + authentication_string=''（CREATE ROLE 建出来的账号
   *      默认锁登录且没有口令），MariaDB 的特征是 authentication_string='invalid '。
   *
   * 两边各自 try：5.7 没有 role_edges，非 DBA 又常读不到 mysql.user，
   * 单边的失败不该拖垮整个角色清单。
   */
  private async roleAccounts(): Promise<Array<{ n: string; h: string }>> {
    const conn = this.need()
    const found = new Map<string, { n: string; h: string }>()
    const add = (name: unknown, host: unknown): void => {
      const n = String(name ?? '')
      const h = String(host ?? '')
      if (!n) return
      const key = `${n}\u0000${h}`
      if (!found.has(key)) found.set(key, { n, h })
    }

    // 1) 授权关系里的角色（MySQL 8 / MariaDB 列名不同）
    try {
      const [grants] = await conn.query(
        this.mariadb
          ? 'select role as n, host as h from mysql.roles_mapping'
          : 'select from_user as n, from_host as h from mysql.role_edges'
      )
      for (const r of grants as Array<{ n: string; h: string }>) add(r.n, r.h)
    } catch {
      // 5.7 没有 role_edges，忽略即可
    }

    // 2) 账号字典里「角色形态」的行
    try {
      const [accounts] = await conn.query(
        this.mariadb
          ? `select User as n, Host as h from mysql.user
              where authentication_string = 'invalid '`
          : `select User as n, Host as h from mysql.user
              where account_locked = 'Y' and authentication_string = ''`
      )
      for (const r of accounts as Array<{ n: string; h: string }>) add(r.n, r.h)
    } catch {
      // 读不到 mysql.user 时至少还有授权表那份
    }

    return [...found.values()].sort((a, b) => a.n.localeCompare(b.n) || a.h.localeCompare(b.h))
  }

  /** 角色列表页 */
  async roleRows(_database?: string): Promise<RoleRow[]> {
    try {
      const seen = new Set<string>()
      const out: RoleRow[] = []
      for (const r of await this.roleAccounts()) {
        const name = r.h && r.h !== '%' ? `${r.n}@${r.h}` : r.n
        if (seen.has(name)) continue
        seen.add(name)
        out.push({ name })
      }
      return out
    } catch {
      return []
    }
  }

  /** 表空间列表页：information_schema.innodb_tablespaces（8.0 才有） */
  async tablespaceRows(_database?: string): Promise<TablespaceRow[]> {
    try {
      const conn = this.need()
      /*
       * MariaDB 没有 MySQL 8 的 innodb_tablespaces，对应的是 innodb_sys_tablespaces。
       * 实测（11.8）它的 FILE_SIZE 单位是**字节**（12582912 = 12MB），
       * MySQL 那边是 KB —— 直接套差三个数量级，所以分开写。
       */
      const sql = this.mariadb
        ? `select name as n, 'InnoDB' as t,
                  round(file_size / 1024 / 1024) as size_mb,
                  round((file_size - allocated_size) / 1024 / 1024) as free_mb
             from information_schema.innodb_sys_tablespaces order by 1`
        : `select name as n, space_type as t,
                  round(file_size / 1024) as size_mb,
                  round((file_size - allocated_size) / 1024) as free_mb
             from information_schema.innodb_tablespaces order by 1`
      const [rows] = await conn.query(sql)
      return (rows as Array<Record<string, unknown>>)
        .filter((r) => r.n)
        .map((r) => {
          const size = Number(r.size_mb ?? 0)
          const free = Number(r.free_mb ?? 0)
          return {
            name: String(r.n),
            type: r.t ? String(r.t) : undefined,
            sizeMB: size > 0 ? size : undefined,
            // 使用率 = 已用 / 总；MySQL 这边给的是剩余，反一下
            usedPct: size > 0 ? Math.round(((size - free) / size) * 10000) / 100 : undefined
          }
        })
    } catch {
      return []
    }
  }

  /**
   * 角色名（下拉候选 / 左树「角色」节点）。
   *
   * 和 roleRows 共用同一份清单：只认授权表会漏掉「建了还没授出去」的角色。
   * 同名不同 host 的账号在树节点里显示成一份 —— 节点 id 只按名字生成，
   * 带 host 会重复，和原来的行为保持一致。
   */
  async roleNames(_database?: string): Promise<string[]> {
    try {
      const seen = new Set<string>()
      const out: string[] = []
      for (const r of await this.roleAccounts()) {
        if (seen.has(r.n)) continue
        seen.add(r.n)
        out.push(r.n)
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * 建库表单的候选值：字符集全量 + 排序规则全量 + 服务端默认。
   *
   * 排序规则有 300 多条，界面上按"字符集前缀"过滤（utf8mb4_xxx），
   * 所以这里不做裁剪，全给 —— 过滤放在渲染层，改字符集时立刻联动。
   */
  async databaseOptions(): Promise<DatabaseOptions> {
    const conn = this.need()
    try {
      const [csRows] = await conn.query('show character set')
      const [coRows] = await conn.query('show collation')
      const charsets = (csRows as Array<{ Charset: string }>).map((r) => r.Charset)
      const collations = (coRows as Array<{ Collation: string }>).map((r) => r.Collation)

      // 默认值跟服务端一致：character_set_server 也是新建库不写字符集时会用的那个
      let charset = ''
      let collate = ''
      try {
        const [vRows] = await conn.query(
          "show variables where variable_name in ('character_set_server','collation_server')"
        )
        for (const r of vRows as Array<{ Variable_name: string; Value: string }>) {
          if (r.Variable_name === 'character_set_server') charset = r.Value
          if (r.Variable_name === 'collation_server') collate = r.Value
        }
      } catch {
        /* 5.6 以前的权限可能不给 show variables，用下面的兜底 */
      }

      return {
        supported: true,
        charsets,
        collations,
        defaults: { charset: charset || 'utf8mb4', collation: collate || 'utf8mb4_general_ci' }
      }
    } catch (err) {
      return { supported: false, reason: explainError(err) }
    }
  }

  /**
   * MySQL 没有 schema 这一层 —— 库即 schema。
   * 为了让上层的"库 → 模式 → 表"三级树对四种库都成立，这里把库名当成唯一模式返回。
   */
  async schemas(database?: string): Promise<string[]> {
    const name = database || this.current
    return name ? [name] : []
  }

  async tables(database: string | undefined, schema: string): Promise<TableInfo[]> {
    const conn = this.need()
    const [rows] = await conn.query(
      `select table_schema as \`schema\`, table_name as name,
              table_type as type, table_comment as comment
         from information_schema.tables
        where table_schema = ?
        order by table_name`,
      [database || schema]
    )
    return (rows as Array<Record<string, string>>).map((r) => ({
      schema: r.schema,
      name: r.name,
      /*
       * information_schema.tables.table_type 有三种取值：
       *   'BASE TABLE'   普通表
       *   'VIEW'         用户建的视图
       *   'SYSTEM VIEW'  系统库（information_schema / performance_schema / sys）里的对象
       *
       * 之前用 /view/i 一刀切，把 'SYSTEM VIEW' 也判成视图 —— 结果系统库下的
       * COLUMNS / ENGINES 这些全跑到「视图」分类里，Navicat 是把它们列在「表」下的
       * （它们本质上是数据字典，不是用户视图）。这里改成精确匹配 'VIEW' 才算视图。
       * sys 库里用户真正能查的那些 summary 视图 table_type 就是 'VIEW'，不受影响。
       */
      kind: /^view$/i.test(String(r.type ?? '').trim()) ? 'view' : 'table',
      comment: r.comment || undefined
    }))
  }

  /**
   * 某个库（MySQL 里库即模式）下的用户自定义函数名。
   *
   * 只到 information_schema.routines —— 内置函数（`now()` / `concat()` 那些）
   * 根本不在任何数据字典里（要去 mysql.help_topic 翻，而那张表未必灌过）。
   * 所以这个节点在 MySQL 上反映的是"这个库自己建的函数"，不是全量可调函数。
   */
  async routines(database: string | undefined, schema: string): Promise<string[]> {
    const conn = this.need()
    const [rows] = await conn.query(
      `select distinct routine_name as n
         from information_schema.routines
        where routine_schema = ? and routine_type = 'FUNCTION'
        order by 1`,
      [database || schema]
    )
    return (rows as Array<{ n: string }>).map((r) => r.n)
  }

  async columns(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ColumnInfo[]> {
    const conn = this.need()
    /*
     * srs_id / generation_expression 都是版本相关的列：
     * · srs_id 只有 8.0 有（5.7 连 SRID 这个概念都没有）；
     * · generation_expression 5.7.6 才有。
     *
     * 缺了它们，空间列的 SRID 和生成列都会被当成"这张表根本没有"，
     * 用户随便改点别的再保存，virtual 列就被改写成普通列了 —— 而生成列
     * 改成普通列要么报错（它是 STORED 时数据要重算），要么默默变成一列 NULL。
     * 但硬加也不行：老版本上整条查询报 `Unknown column`，连列清单都取不回来，
     * 那张表直接打不开。所以按"最全 → 逐项退让"的顺序试，取第一个能跑的。
     */
    const head = `select column_name as name, column_type as data_type,
              is_nullable as nullable, column_default as default_value,
              column_key as key_col, column_comment as comment,
              extra as extra, collation_name as collation`
    const tail = `from information_schema.columns
        where table_schema = ? and table_name = ?
        order by ordinal_position`
    /*
     * 两个可选列必须起别名。
     *
     * MySQL 的 information_schema 里列名是**大写**的（`GENERATION_EXPRESSION`），
     * 而 mysql2 原样返回服务端给的标签 —— 不带别名时取 `r.generation_expression`
     * 永远是 undefined，注意是**静默**的：查询没报错、行数也对，只是生成列
     * 和 SRID 全都读成"没有"。这个坑很贵：生成列读成普通列，用户改一下别的
     * 属性再保存，那一列就被改写成真的要存值了。
     */
    const variants = [
      ', srs_id as srs, generation_expression as gen',
      ', generation_expression as gen',
      ', srs_id as srs',
      ''
    ]

    let rows: Array<Record<string, unknown>> = []
    for (const v of variants) {
      try {
        ;[rows] = (await conn.query(`${head}${v} ${tail}`, [database || schema, table])) as any
        break
      } catch {
        /* 换下一档 */
      }
    }
    return (rows as Array<Record<string, string | null>>).map((r) => {
      const srid = Number(r.srs)
      const gen = r.gen ? String(r.gen) : ''
      const extra = String(r.extra ?? '')
      return {
        name: String(r.name),
        dataType: String(r.data_type ?? ''),
        nullable: r.nullable === 'YES',
        primaryKey: r.key_col === 'PRI',
        // extra 里是 `auto_increment` / `DEFAULT_GENERATED` / `VIRTUAL GENERATED`
        // 这种标记串，可能同时有多个
        autoIncrement: /auto_increment/i.test(extra),
        defaultValue: r.default_value ?? undefined,
        comment: r.comment || undefined,
        // 只有字符类型才有排序规则，其它列是 NULL；读回来原样回填，
        // 保存时没改动就不会进 ALTER，不会给每列都补一句 COLLATE
        collation: r.collation ? String(r.collation) : undefined,
        // BINARY 属性没有独立的字典列，它就是 `*_bin` 那一族排序规则
        binary: r.collation ? /_bin$/i.test(String(r.collation)) : undefined,
        // 生成列的表达式；空串 = 普通列（不能写成 undefined，否则"有但为空"
        // 和"没有"分不开，界面上的勾会自己弹回去）
        generated: gen ? gen : undefined,
        generatedStored: gen ? /STORED/i.test(extra) : undefined,
        // SRID=0 是 MySQL 的"没指定"，跟 5.7 一样当未知，别拿 0 去拼 EPSG:0
        srid: Number.isFinite(srid) && srid > 0 ? srid : undefined
      }
    })
  }

  /**
   * 属性区下拉的候选：排序规则 + 本库可用的列类型（MySQL 没有自定义类型这一层）。
   *
   * `information_schema.collations` 里是整台服务器上的全部排序规则（几百条），
   * 大部分跟当前字符集不搭，选了要报错 —— 但喂给 filterable 的下拉正合适：
   * 用户敲 `utf8mb4` 就能筛出自己那几条，比只给五个写死的值强。
   */
  async columnPicks(database?: string): Promise<{
    collations: string[]
    defaultCollation?: string
    types: string[]
    columnTypes: string[]
  }> {
    const conn = this.need()
    const [rows] = (await conn.query(
      'select collation_name as c from information_schema.collations order by 1'
    )) as any
    /*
     * 库的默认排序规则：系统库（information_schema / performance_schema / sys）
     * 的表在 information_schema.tables / columns 里 TABLE_COLLATION / COLLATION_NAME
     * 都是 NULL，表设计器的列属性区读不到就只剩「跟随表默认（库默认）」占位。
     * Navicat 是回落到库默认显示的 —— 这里同样从 SCHEMATA 取，
     * information_schema 库在 MariaDB 上就是 utf8mb3_general_ci。
     * 失败不影响其它候选，返回 undefined 让界面照旧显示占位。
     */
    let defaultCollation: string | undefined
    try {
      const db = database ?? this.current
      const [sr] = (await conn.query(
        `select default_collation_name as c from information_schema.schemata
          where schema_name = ?`,
        [db]
      )) as any
      const c = (sr as Array<{ c: string | null }>)[0]?.c
      if (c) defaultCollation = String(c)
    } catch {
      /* 老版本 / 权限不足：没有兜底值，界面显示占位 */
    }
    /*
     * MySQL 没有一张"本服务器支持哪些列类型"的字典表（类型是编译进去的），
     * 能读到的最接近的是库里已经用过的那些（`information_schema.columns`）。
     * 两者合起来才是完整清单：静态那份是全部语法类型，库里那份补上
     * MariaDB / 旧版本才有的名字（`uuid`、`inet6` …）。
     *
     * 只扫目标库：表多的实例上全局 distinct 会让"右键 → 编辑表结构"
     * 多等几百毫秒，而补漏这点收益不值那个价。
     */
    const db = database ?? this.current
    const [used] = (await conn.query(
      'select distinct data_type as t from information_schema.columns where table_schema = ? order by 1',
      [db]
    )) as any
    const names = new Set<string>(MYSQL_TYPE_NAMES)
    for (const r of used as Array<{ t: string }>) if (r.t) names.add(String(r.t).toLowerCase())
    return {
      collations: (rows as Array<{ c: string }>).map((r) => String(r.c)),
      defaultCollation,
      types: [],
      columnTypes: [...names]
    }
  }

  /**
   * 索引（含唯一键）/ 检查 / 外键 / 表级选项。
   *
   * MySQL 没有规则和排除约束，触发器的定义要 `SHOW CREATE TRIGGER`（还要 TRIGGER
   * 权限）才能拿到完整 BEGIN…END，这里都不列 —— 界面按 kind 隐藏那几页。
   */
  async tableObjects(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableObjects> {
    const conn = this.need()
    const db = database || schema
    const out: TableObjects = { indexes: [], constraints: [], rules: [], triggers: [], options: {} }

    // ① 索引。show index 一行一列，按 Key_name 归组；PRIMARY 是主键，归"字段"页
    try {
      // 表名不能走占位符：SHOW INDEX 不接受参数，只能拼，标识符用反引号转义
      const [rows] = await conn.query(
        `show index from ${quoteIdent('mysql', db)}.${quoteIdent('mysql', table)}`
      )
      const groups = new Map<
        string,
        { unique: boolean; method: string; cols: string[]; comment: string; collation: string; cardinality: string }
      >()
      for (const r of rows as Array<Record<string, string | number | null>>) {
        const name = String(r.Key_name ?? '')
        if (!name || name === 'PRIMARY') continue
        const g = groups.get(name) ?? {
          unique: Number(r.Non_unique ?? 1) === 0,
          method: String(r.Index_type ?? 'BTREE').toLowerCase(),
          cols: [],
          comment: String(r.Index_comment ?? ''),
          // Navicat 索引页底部的只读信息：Collation / Cardinality（SHOW INDEX 直接给）
          collation: r.Collation ? String(r.Collation) : '',
          cardinality: r.Cardinality !== null && r.Cardinality !== undefined ? String(r.Cardinality) : ''
        }
        // Expression 列是 8.0.13+ 的函数索引；老版本没有这一列，取到 null 就用列名
        g.cols.push(String(r.Expression ?? r.Column_name ?? ''))
        groups.set(name, g)
      }
      out.indexes = [...groups].map(([name, g]) => ({
        name,
        unique: g.unique,
        method: g.method,
        columns: g.cols.join(', '),
        comment: g.comment || undefined,
        collation: g.collation || undefined,
        cardinality: g.cardinality || undefined
      }))
    } catch {
      // 没有权限看索引：留空，界面会提示"读不到已有对象"
    }

    /*
     * ② 唯一键不单列。
     *
     * MySQL 里"唯一约束"和"唯一索引"是同一个东西（SHOW INDEX 的 Non_unique=0），
     * Navicat 的 MySQL 表设计器里也就没有「唯一」页 —— 唯一键在「索引」页
     * 用那个勾表达。以前这里另外收了一份 UNIQUE 约束，于是同一个东西在两页各出现
     * 一次，而且索引那一份还被下面的过滤器摘掉了：在索引页建的唯一索引，存完再进来
     * 就"跑"到唯一页去了。现在统一交给索引页。
     */

    // ③ 外键：key_column_usage 一行一列，按约束名归组后再和 referential_constraints 对规则
    try {
      const [rows] = await conn.query(
        `select kcu.constraint_name as name,
                kcu.column_name as col,
                kcu.referenced_table_schema as ref_schema,
                kcu.referenced_table_name as ref_table,
                kcu.referenced_column_name as ref_col,
                rc.update_rule as on_update,
                rc.delete_rule as on_delete
           from information_schema.key_column_usage kcu
           join information_schema.referential_constraints rc
             on rc.constraint_schema = kcu.constraint_schema
            and rc.constraint_name = kcu.constraint_name
          where kcu.table_schema = ? and kcu.table_name = ?
          order by kcu.constraint_name, kcu.ordinal_position`,
        [db, table]
      )
      const groups = new Map<string, { cols: string[]; ref: string; refCols: string[]; upd: string; del: string }>()
      for (const r of rows as Array<Record<string, string>>) {
        const name = String(r.name)
        const g = groups.get(name) ?? {
          cols: [],
          ref: `${String(r.ref_schema)}.${String(r.ref_table)}`,
          refCols: [],
          upd: String(r.on_update ?? ''),
          del: String(r.on_delete ?? '')
        }
        g.cols.push(String(r.col))
        g.refCols.push(String(r.ref_col))
        groups.set(name, g)
      }
      for (const [name, g] of groups) {
        const rules: string[] = []
        // MySQL 的 NO ACTION / RESTRICT 是默认值，写出来只是噪音
        if (g.del && !['NO ACTION', 'RESTRICT'].includes(g.del)) rules.push(`ON DELETE ${g.del}`)
        if (g.upd && !['NO ACTION', 'RESTRICT'].includes(g.upd)) rules.push(`ON UPDATE ${g.upd}`)
        out.constraints.push({
          kind: 'foreignKey',
          name,
          body: `FOREIGN KEY (${g.cols.join(', ')}) REFERENCES ${g.ref} (${g.refCols.join(', ')})${
            rules.length ? ' ' + rules.join(' ') : ''
          }`
        })
      }
    } catch {
      /* 同上 */
    }

    // ④ 检查约束（8.0.16 起才有 CHECK 的字典表）
    try {
      const [rows] = await conn.query(
        // ENFORCED 在 TABLE_CONSTRAINTS 上，不在 CHECK_CONSTRAINTS 上 ——
        // 挂到 cc 后面会直接 ER_BAD_FIELD_ERROR，然后被 catch 静静吞掉，
        // 表现为「表里有检查约束，设计器里一条都看不见」
        `select tc.constraint_name as name, cc.check_clause as clause,
                tc.enforced as enf
           from information_schema.table_constraints tc
           join information_schema.check_constraints cc
             on cc.constraint_schema = tc.constraint_schema
            and cc.constraint_name = tc.constraint_name
          where tc.table_schema = ? and tc.table_name = ? and tc.constraint_type = 'CHECK'
          order by tc.constraint_name`,
        [db, table]
      )
      for (const r of rows as Array<Record<string, string>>) {
        // ENFORCED='NO' 的约束只留在字典里，插入时并不校验 —— 不带上这一句，
        // 一保存就会把「不强制」的约束改成真校验，之后插入直接失败
        const tail = String(r.enf ?? 'YES').toUpperCase() === 'NO' ? ' NOT ENFORCED' : ''
        out.constraints.push({
          kind: 'check',
          name: String(r.name),
          body: `CHECK (${String(r.clause)})${tail}`
        })
      }
    } catch {
      /* 5.7 没有 check_constraints，忽略 */
    }

    /*
     * ⑤ 触发器。
     *
     * Navicat 的 MySQL 表设计器里有一页 Triggers，所以这里要读。数据字典
     * `information_schema.TRIGGERS` 直接给整段 `ACTION_STATEMENT`（含 BEGIN…END
     * 里的分号），不需要 SHOW CREATE TRIGGER 那种"要 TRIGGER 权限 + 改
     * delimiter"的麻烦路径。
     *
     * 拼回完整语句时 ON 后面必须带库名：同一台服务器上两个库可以有同名表，
     * 只写表名的话在别的库上执行这句会挂到错的表上。
     */
    try {
      const [rows] = await conn.query(
        `select trigger_name as name,
                action_timing as timing,
                event_manipulation as ev,
                action_statement as body
           from information_schema.triggers
          where trigger_schema = ? and event_object_table = ?
          order by action_order, trigger_name`,
        [db, table]
      )
      out.triggers = (rows as Array<Record<string, string>>).map((r) => ({
        name: String(r.name),
        sql: `CREATE TRIGGER ${quoteIdent('mysql', String(r.name))} ${String(r.timing).toUpperCase()} ${String(
          r.ev
        ).toUpperCase()} ON ${quoteIdent('mysql', db)}.${quoteIdent('mysql', table)} FOR EACH ROW ${String(
          r.body ?? ''
        ).trim()}`
      }))
    } catch {
      // 没有 TRIGGER 权限时字典表也读不到对应行，留空即可
    }

    /*
     * ⑦ 把「约束背后的索引」从索引清单里摘掉。
     *
     * MySQL 的唯一约束和外键都会自动建一个同名索引，show index 里照样列出来。
     * 把它们当成普通索引给用户改，DROP INDEX 会被服务端拒掉
     * （needed in a foreign key constraint）—— 索引归「唯一」「外键」两页管。
     */
    const constraintNames = new Set(out.constraints.map((c) => c.name))
    out.indexes = out.indexes.filter((i) => !constraintNames.has(i.name))

    // ⑥ 表级选项
    try {
      /*
       * 关掉 information_schema 的统计缓存（8.0 起默认缓存 24 小时）。
       *
       * 不关的话：ALTER TABLE … AUTO_INCREMENT=500 之后立刻读，拿回来的还是
       * 旧值 100 —— 用户重新打开设计器看到 100，再点一次保存又把 500 写回 100，
       * 改了个寂寞。`information_schema_stats_expiry` 是 8.0 才有的变量，
       * 5.7 上会报未知系统变量，忽略即可（5.7 本来就没有这个缓存）。
       */
      try {
        await conn.query('SET SESSION information_schema_stats_expiry = 0')
      } catch {
        /* 5.7 / MariaDB：没有这个变量，也不需要 */
      }
      const [rows] = await conn.query(
        // 别写裸 engine：MySQL 返回的列名是大写 ENGINE，按小写取会是 undefined
        /*
         * 选项分散在两处：
         *   · information_schema.tables 有专门的列（AVG_ROW_LENGTH / MAX_ROWS /
         *     MIN_ROWS / TABLESPACE_NAME），直接取；
         *   · 另一些在 CREATE_OPTIONS 那串 key=value 里（key_block_size /
         *     COMPRESSION / STATS_*），用下面的 kv 解析。
         * 分区定义 CREATE_OPTIONS 里没有，留空 —— Navicat 也是从 SHOW CREATE
         * 里另取，这里不强求（分区改起来本来就要走独立 DDL）。
         * 列名大小写按 mysql2 返回的来（这些一般是大写）。
         */
        `select engine as engine, table_collation as coll, row_format as rf,
                table_comment as comment, auto_increment as ai, create_options as co,
                avg_row_length as arl, max_rows as maxr, min_rows as minr,
                tablespace_name as tsp
           from information_schema.tables
          where table_schema = ? and table_name = ?`,
        [db, table]
      )
      const r = (rows as Array<Record<string, string | number | null>>)[0]
      if (r) {
        const coll = String(r.coll ?? '')
        /*
         * CREATE_OPTIONS 是一串 `key=value` 用空格隔开的东西，比如
         *   `row_format=DYNAMIC key_block_size=8 COMPRESSION='zlib' STATS_PERSISTENT=1`
         * 键的大小写不固定、值可能带单引号 —— 摊平成一张小写键的表再取。
         * 这一串里没有的项表示"没显式设"，留 undefined 才对：
         * 填个默认值进去，一保存就会给表补一堆它本来没有的选项。
         */
        const kv = new Map<string, string>()
        for (const m of String(r.co ?? '').matchAll(/([A-Za-z_]+)\s*=\s*('[^']*'|\S+)/g)) {
          kv.set(m[1].toLowerCase(), m[2].replace(/^'|'$/g, ''))
        }
        out.options = {
          engine: r.engine ? String(r.engine) : undefined,
          // 排序规则是 utf8mb4_general_ci 这种形状，下划线前面就是字符集
          charset: coll.includes('_') ? coll.split('_')[0] : undefined,
          collate: coll || undefined,
          rowFormat: r.rf ? String(r.rf) : undefined,
          // AUTO_INCREMENT 取的是"下一行会用到的值"，界面照原样显示
          autoIncrement: r.ai !== null && r.ai !== undefined ? String(r.ai) : undefined,
          keyBlockSize: kv.get('key_block_size'),
          // MariaDB 的 STORAGE=DISK/MEMORY 在 CREATE_OPTIONS 里；MySQL 8 没有这个键
          storageMedium: kv.get('storage'),
          compression: kv.get('compression'),
          encryption: kv.get('encryption'),
          statsAutoRecalc: kv.get('stats_auto_recalc'),
          statsPersistent: kv.get('stats_persistent'),
          statsSamplePages: kv.get('stats_sample_pages'),
          // 专门的列：0 表示没设（Navicat 里也是空的），不写进表单
          avgRowLength: r.arl ? String(r.arl) : undefined,
          maxRows: r.maxr ? String(r.maxr) : undefined,
          minRows: r.minr ? String(r.minr) : undefined,
          // TABLESPACE_NAME 在 8.0 有，5.7 / MariaDB 取不到就是 undefined
          tablespace: r.tsp ? String(r.tsp) : undefined
        }
        out.comment = r.comment ? String(r.comment) : undefined
      }
    } catch {
      /* 同上 */
    }

    return out
  }

  async foreignKeys(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ForeignKeyInfo[]> {
    const conn = this.need()
    const [rows] = await conn.query(
      `select column_name as col_name,
              referenced_table_schema as ref_schema,
              referenced_table_name as ref_table,
              referenced_column_name as ref_column
         from information_schema.key_column_usage
        where table_schema = ? and table_name = ?
          and referenced_table_name is not null
        order by ordinal_position`,
      [database || schema, table]
    )
    return (rows as Array<Record<string, string | null>>).map((r) => ({
      column: String(r.col_name),
      refSchema: String(r.ref_schema ?? ''),
      refTable: String(r.ref_table ?? ''),
      refColumn: String(r.ref_column ?? '')
    }))
  }

  /**
   * 能不能直接 update。
   *
   * MySQL 没有 INSTEAD OF 触发器（只有 BEFORE / AFTER），所以视图可写与否
   * 全看 `information_schema.views.is_updatable`。这个字段本身偏乐观 ——
   * 带 join 的视图也可能报 YES，真写下去才报"not updatable"。
   * 就按它来：不阻止用户试，失败了把库的原文报回去。
   */
  async access(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<RelationAccess> {
    const conn = this.need()
    const [rows] = await conn.query(
      `select t.table_type as type, v.is_updatable as upd
         from information_schema.tables t
         left join information_schema.views v
           on v.table_schema = t.table_schema and v.table_name = t.table_name
        where t.table_schema = ? and t.table_name = ?`,
      [database || schema, table]
    )
    const row = (rows as Array<Record<string, string | null>>)[0]
    if (!row) return { kind: 'table', updatable: true, viaTrigger: false }
    const isView = String(row.type ?? '').toUpperCase().includes('VIEW')
    return {
      kind: isView ? 'view' : 'table',
      updatable: isView ? row.upd === 'YES' : true,
      viaTrigger: false
    }
  }

  async useDatabase(database: string): Promise<boolean> {
    const conn = this.need()
    // 库名是用户配置里来的，可能带反引号，先转义再拼 —— 反引号没法用占位符传
    await conn.query('use ' + '`' + database.replace(/`/g, '``') + '`')
    this.current = database
    return true
  }
}

/**
 * MySQL 协议里的类型码 → 类型名。
 * mysql2 只给数字，官方的常量表在 mysql2/lib/constants/types.js，不在公开导出里，
 * 所以这儿手抄一份常用的。
 */
const MY_TYPE: Record<number, string> = {
  0: 'decimal',
  1: 'tinyint',
  2: 'smallint',
  3: 'int',
  4: 'float',
  5: 'double',
  6: 'null',
  7: 'timestamp',
  8: 'bigint',
  9: 'mediumint',
  10: 'date',
  11: 'time',
  12: 'datetime',
  13: 'year',
  14: 'date',
  15: 'varchar',
  16: 'bit',
  245: 'json',
  246: 'decimal',
  247: 'enum',
  248: 'set',
  249: 'tinyblob',
  250: 'mediumblob',
  251: 'longblob',
  252: 'blob',
  253: 'varchar',
  254: 'char',
  255: 'geometry'
}

function mysqlTypeName(code?: number): string {
  return MY_TYPE[code ?? -1] ?? `type:${code}`
}
