// @ts-ignore oracledb 26 没有随包发布 .d.ts（package.json 里没有 types 字段），实际是 CommonJS 模块。
// 主进程产物是 CJS，esModuleInterop 下这个默认导入在运行时能拿到正确的 oracledb 对象。
import oracledb from 'oracledb'
import type {
  ColumnInfo,
  ColumnPicks,
  ConnectionConfig,
  DatabaseOptions,
  DbKind,
  ForeignKeyInfo,
  QueryResult,
  RelationAccess,
  RoleDetail,
  RoleRow,
  SchemaInfo,
  TableIndexDef,
  TableInfo,
  TableObjects,
  TableStats,
  TablespaceInfo,
  TablespaceRow,
  UserInfo,
  UserRow
} from '../../types'
import {
  explainError,
  nowMs,
  quoteIdent,
  statementVerb,
  toCell,
  type DbDriver
} from './shared'

/**
 * 可以当列类型用的 Oracle 类型名（不带长度 / 精度参数 —— 那是「长度」列的事）。
 *
 * Oracle 没有一张"本实例支持哪些列类型"的字典表，类型是编进服务端的，
 * ALL_TYPES 只列用户自定义类型。所以这份静态清单是唯一可靠的来源，
 * 自定义类型再由 columnPicks() 从 ALL_OBJECTS 补进来。
 */
const ORACLE_TYPE_NAMES: string[] = [
  'NUMBER',
  'VARCHAR2',
  'CHAR',
  'NVARCHAR2',
  'NCHAR',
  'DATE',
  'TIMESTAMP',
  'TIMESTAMP WITH TIME ZONE',
  'TIMESTAMP WITH LOCAL TIME ZONE',
  'INTERVAL YEAR TO MONTH',
  'INTERVAL DAY TO SECOND',
  'CLOB',
  'NCLOB',
  'BLOB',
  'BFILE',
  'RAW',
  'LONG',
  'LONG RAW',
  'BINARY_FLOAT',
  'BINARY_DOUBLE',
  'FLOAT',
  'ROWID',
  'UROWID',
  'XMLTYPE'
]

/**
 * 树里不想看的系统用户 —— 现在一个都不藏。
 *
 * 早先这里列了 SYS / DBSNMP / OUTLN 等十几个账号，理由是"撑成一张没人看的名单"。
 * 但 Navicat 的 Oracle 树是照列的（实拍：SYS、DVF、GSMCATUSER、XDB 都在树上，
 * 且 SYS 下能正常展开出表），要跟它保持一样的层级和内容，就得把过滤让开。
 * 保留这个常量是因为 schemas() 还按它做过滤，将来要藏某个账号直接往里加。
 */
const HIDDEN_USERS = new Set<string>([])

/**
 * Oracle 驱动（node-oracledb 26，纯 JS thin 模式）。
 *
 * 为什么用 thin：从 6.0 起 thin 是默认模式 —— 不调用 initOracleClient() 就不加载
 * 本机的 Oracle Instant Client，连接串直接写 `host:port/SERVICE` 即可。这让驱动
 * 装完就能连，不必让用户去下载配置几百 MB 的客户端库。
 *
 * oracledb 26 没有发布 TypeScript 声明文件，所以下面的 Connection / Result 一律
 * 用局部的 any 别名标注。项目的其他驱动（dm.ts）也是这个路子：驱动 API 形状稳定，
 * 用宽类型比写一份迟早过期的手写声明更省事。
 */
export class OracleDriver implements DbDriver {
  readonly kind: DbKind = 'oracle'
  private conn: any = null

  constructor(private cfg: ConnectionConfig) {}

  /**
   * thin 模式下 getConnection 直接走 TCP，不依赖 native 模块。
   *
   * connectString 用 EZCONNECT 的 `host:port/serviceName` 写法：Oracle 的 service
   * name 跟 MySQL 的"库"不是一回事（它是实例对外暴露的服务），但在这个工具里
   * 正好落在 ConnectionConfig.database 上，所以从那里取。
   */
  async connect(): Promise<string> {
    const host = (this.cfg.host || '').trim() || 'localhost'
    const port = this.cfg.port || 1521
    const service = (this.cfg.database || '').trim()
    const connectString = service ? `${host}:${port}/${service}` : `${host}:${port}`

    this.conn = await oracledb.getConnection({
      user: this.cfg.user,
      password: this.cfg.password ?? '',
      connectString,
      connectTimeout: 15000
    })

    /*
     * CLOB / NCLOB 默认返回 Lob 对象，toCell() 碰到它只会走 JSON.stringify，
     * 结果是一串 `{}` —— 在表格里等于丢了整列。设成按字符串取，拍平时就是普通文本。
     * 连接级设置，不影响别的连接。
     */
    try {
      this.conn.fetchAsString = [oracledb.CLOB, oracledb.NCLOB]
    } catch {
      /* 老版本没有这个属性也不影响主流程 */
    }

    // 版本串拿不到不影响用，失败就给个通用的名字
    try {
      const r = await this.executeRaw('select banner as v from v$version where rownum = 1')
      const v = normalize(r).rows[0]?.[0]
      if (v != null && String(v).trim()) return String(v)
    } catch {
      /* 权限受限的账号查不了 v$version，忽略 */
    }
    return 'Oracle Database'
  }

  async close(): Promise<void> {
    if (!this.conn) return
    const c = this.conn
    this.conn = null
    await c.close().catch(() => undefined)
  }

  private need(): any {
    if (!this.conn) throw new Error('连接已关闭')
    return this.conn
  }

  /**
   * 统一走一维 binds + OUT_FORMAT_ARRAY。
   *
   * 为什么强制数组输出：默认的对象输出遇到 `select a.id, b.id ...` 会把同名列
   * 覆盖掉，界面上平白少一列。数组按位置对齐，跟其余三家驱动一致。
   *
   * binds 默认给空对象 —— oracledb 的命名绑定（:schema）就是靠对象键匹配的。
   */
  private executeRaw(sql: string, binds: Record<string, unknown> = {}): Promise<any> {
    return this.need().execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_ARRAY })
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const conn = this.need()
    const t0 = nowMs()
    const res = await conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_ARRAY })

    /*
     * Oracle 的 SELECT 不隐式提交：DML 改完不 commit，别的会话看不见，断开连接
     * 还会全部回滚。对非查询语句显式 commit 一次，行为才跟 MySQL/PG 的自动提交
     * （以及用户的直觉）一致。DDL 本来就自带提交，再 commit 一次也没有副作用。
     */
    const verb = statementVerb(sql)
    if (verb !== 'SELECT' && verb !== 'WITH') {
      try {
        await conn.commit()
      } catch {
        /* DDL 已经提交过了，commit 失败不用把整条语句报成失败 */
      }
    }
    const durationMs = nowMs() - t0
    const { columns, rows } = normalize(res)

    if (!columns.length) {
      // DML / DDL：rowsAffected 是驱动给的影响行数，DDL 通常是 undefined
      return {
        statement: sql,
        columns: [],
        rows: [],
        rowCount: 0,
        affectedRows: res?.rowsAffected ?? undefined,
        durationMs
      }
    }

    const cap = maxRows ?? Infinity
    const truncated = rows.length > cap
    const kept = (truncated ? rows.slice(0, cap) : rows).map((r) => r.map(toCell))
    return {
      statement: sql,
      columns,
      rows: kept,
      rowCount: kept.length,
      durationMs,
      truncated
    }
  }

  /**
   * 一个 Oracle 实例就是"一个库"，没有 MySQL 那种多库可枚举。
   *
   * 先试 V$DATABASE（它给的是 DB 名，比 PDB 服务名更接近用户理解的"库"），
   * 没权限就退回连接配置里的服务名 —— 至少树结构不会是空的。
   */
  async databases(): Promise<string[]> {
    try {
      const r = await this.executeRaw('select name as n from v$database')
      const n = normalize(r).rows[0]?.[0]
      if (n != null && String(n).trim()) return [String(n)]
    } catch {
      /* 落到下面的兜底 */
    }
    return [this.cfg.database?.trim() || 'ORCL']
  }

  /**
   * 表空间。
   *
   * Oracle 官方把表空间和用户 / 角色一起归为"非 schema 对象"（Database Objects
   * 文档里列的就是 users / roles / tablespaces / profiles / directories），
   * 并且明确 "There is no relationship between schemas and tablespaces" ——
   * 所以它是库级对象，和模式并列，不能塞进某个用户下面。
   *
   * 数据文件在 DBA_DATA_FILES，临时表空间的文件在 DBA_TEMP_FILES；两张表都试，
   * 拿不到就退回 USER_TABLESPACES（只有名字，没有容量）。
   */
  async tablespaces(_database?: string): Promise<TablespaceInfo[]> {
    const files = new Map<string, TablespaceInfo['files']>()
    const collect = async (sql: string) => {
      const r = await this.executeRaw(sql)
      for (const row of normalize(r).rows) {
        const ts = String(row[0] ?? '').toUpperCase()
        if (!ts) continue
        const list = files.get(ts) ?? []
        list.push({
          path: String(row[1] ?? ''),
          sizeMB: row[2] == null ? undefined : Math.round(Number(row[2]) / 1048576),
          autoExtend: String(row[3] ?? '').toUpperCase() === 'YES',
          maxMB:
            row[4] != null && Number(row[4]) > 0
              ? Math.round(Number(row[4]) / 1048576)
              : undefined
        })
        files.set(ts, list)
      }
    }
    try {
      await collect(
        `select tablespace_name as ts, file_name as fn, bytes as b,
                autoextensible as ae, maxbytes as mb
           from dba_data_files order by 1, 2`
      )
      await collect(
        `select tablespace_name as ts, file_name as fn, bytes as b,
                autoextensible as ae, maxbytes as mb
           from dba_temp_files order by 1, 2`
      )
    } catch {
      /* 数据文件字典读不到就只列表空间名 */
    }

    const sizes = new Map<string, number>()
    for (const [ts, list] of files) {
      const sum = list.reduce((n, f) => n + (f.sizeMB ?? 0), 0)
      if (sum > 0) sizes.set(ts, sum)
    }

    const list = async (sql: string) =>
      normalize(await this.executeRaw(sql))
        .rows.map((row) => String(row[0] ?? ''))
        .filter(Boolean)

    let names: string[] = []
    /* DBA_TABLESPACES.CONTENTS：PERMANENT / TEMPORARY / UNDO —— 建用户要分临时表空间 */
    const contents = new Map<string, string>()
    try {
      const rows = normalize(
        await this.executeRaw('select tablespace_name, contents from dba_tablespaces order by 1')
      ).rows
      names = rows.map((r) => String(r[0] ?? '')).filter(Boolean)
      for (const r of rows) {
        contents.set(String(r[0] ?? '').toUpperCase(), String(r[1] ?? '').toUpperCase())
      }
    } catch {
      try {
        names = await list('select tablespace_name from user_tablespaces order by 1')
      } catch {
        names = []
      }
    }
    return names.map((name) => {
      const key = name.toUpperCase()
      return {
        name,
        type: contents.get(key),
        sizeMB: sizes.get(key),
        files: files.get(key) ?? []
      }
    })
  }

  /**
   * 概要文件名（新建用户表单的候选）。
   *
   * DBA_PROFILES 里每个 profile 会有十几行（每条资源限制一行），要 distinct。
   * 读不到就退回只有 DEFAULT —— 新建用户不写 PROFILE 时 Oracle 本来就给 DEFAULT。
   */
  async profiles(_database?: string): Promise<string[]> {
    try {
      const rows = normalize(await this.executeRaw('select distinct profile from dba_profiles order by 1')).rows
      const out = rows.map((r) => String(r[0] ?? '')).filter(Boolean)
      return out.length ? out : ['DEFAULT']
    } catch {
      return ['DEFAULT']
    }
  }

  /**
   * 单个用户的属性。
   *
   * Oracle 的用户名在数据字典里是大写，但用双引号建出来的可以是小写 ——
   * 所以这里按"给什么查什么"精确匹配，不做 upper()，否则把 `"land"` 查成 LAND。
   * 配额取 DBA_TS_QUOTAS：max_bytes = -1 就是 UNLIMITED。
   */
  async userInfo(_database: string | undefined, name: string): Promise<UserInfo> {
    const one = async (sql: string): Promise<any[]> => normalize(await this.executeRaw(sql)).rows
    const lit = `'${name.replace(/'/g, "''")}'`

    let row: any[] | undefined
    try {
      /*
       * 列名是 TEMPORARY_TABLESPACE，不是 DEFAULT_TEMPORARY_TABLESPACE ——
       * 写成后者会直接 ORA-00904，整段掉进下面的兜底分支，编辑态就读不到
       * 概要文件 / 临时表空间 / 账号状态了。
       */
      /*
       * AUTHENTICATION_TYPE 是 12c 起的列（PASSWORD / EXTERNAL / GLOBAL），
       * 11g 没有 —— 单独用一条查询读，老库报 ORA-00904 时退回 PASSWORD，
       * 不能让它把整段 userInfo 拖进 ALL_USERS 兜底。
       */
      row = (
        await one(
          `select default_tablespace, account_status, temporary_tablespace, profile
             from dba_users where username = ${lit}`
        )
      )[0]
    } catch {
      // 没有 DBA_USERS 权限时退回 ALL_USERS：只有用户名可查，其余几项空着
      row = (await one(`select '', 'OPEN', '', '' from all_users where username = ${lit}`))[0]
    }

    let authMode: UserInfo['authMode'] = 'PASSWORD'
    try {
      const a = (
        await one(`select authentication_type from dba_users where username = ${lit}`)
      )[0]?.[0]
      const t = String(a ?? '').toUpperCase()
      if (t === 'EXTERNAL' || t === 'GLOBAL') authMode = t
    } catch {
      /* 11g 没这一列，按 PASSWORD 处理 */
    }
    if (!row) throw new Error(`用户 ${name} 不存在`)

    let roles: string[] = []
    let roleAdmin: string[] = []
    try {
      const rs = await one(
        `select granted_role, admin_option, default_role from dba_role_privs where grantee = ${lit} order by 1`
      )
      roles = rs.map((x) => String(x[0] ?? '')).filter(Boolean)
      // 「成员属于」页的「管理选项」列：WITH ADMIN OPTION 能继续转授
      roleAdmin = rs
        .filter((x) => String(x[1] ?? '').toUpperCase() === 'YES')
        .map((x) => String(x[0] ?? ''))
        .filter(Boolean)
    } catch {
      try {
        roles = (await one('select role from user_role_privs order by 1'))
          .map((x) => String(x[0] ?? ''))
          .filter(Boolean)
      } catch {
        /* 读不到就空着 */
      }
    }

    let quotaUnlimited = false
    const tsp = String(row[0] ?? '')
    if (tsp) {
      try {
        const q = await one(
          `select max_bytes from dba_ts_quotas where username = ${lit} and tablespace_name = '${tsp.replace(/'/g, "''")}'`
        )
        quotaUnlimited = Number(q[0]?.[0]) === -1
      } catch {
        /* 没有 DBA_TS_QUOTAS 权限 */
      }
    }

    /*
     * 配额的全量清单（配额页是多表空间的，不止默认表空间那一行）。
     * MAX_BYTES = -1 是 UNLIMITED；其余按 MB 折回来。
     * 顺带把 DEFAULT_ROLE 一起读出来 —— 都在同一张 DBA_ROLE_PRIVS 里，
     * 分开查只是多跑一趟。
     */
    let quotas: UserInfo['quotas'] = []
    try {
      quotas = (await one(`select tablespace_name, max_bytes from dba_ts_quotas where username = ${lit} order by 1`))
        .map((x) => {
          const bytes = Number(x[1])
          return bytes === -1
            ? { tablespace: String(x[0] ?? ''), unlimited: true }
            : { tablespace: String(x[0] ?? ''), sizeMB: Math.round(bytes / 1048576) }
        })
        .filter((x) => x.tablespace)
    } catch {
      quotas = tsp ? [{ tablespace: tsp, unlimited: quotaUnlimited }] : []
    }

    let defaultRoles: string[] = []
    try {
      defaultRoles = (
        await one(
          `select granted_role from dba_role_privs where grantee = ${lit} and default_role = 'YES' order by 1`
        )
      )
        .map((x) => String(x[0] ?? ''))
        .filter(Boolean)
    } catch {
      defaultRoles = []
    }

    /*
     * 系统权限（服务器权限页）。DBA_SYS_PRIVS 里 grantee = 这个用户的才是直接授的；
     * 通过角色带进来的不在这里（那要递归展开，界面上勾了反而会多授一遍）。
     */
    let sysPrivileges: string[] = []
    let sysPrivWithGrant: string[] = []
    try {
      const ps = await one(
        `select privilege, admin_option from dba_sys_privs where grantee = ${lit} order by 1`
      )
      sysPrivileges = ps.map((x) => String(x[0] ?? '')).filter(Boolean)
      sysPrivWithGrant = ps
        .filter((x) => String(x[1] ?? '').toUpperCase() === 'YES')
        .map((x) => String(x[0] ?? ''))
        .filter(Boolean)
    } catch {
      sysPrivileges = []
    }

    /*
     * 对象级权限（对象权限页）。DBA_TAB_PRIVS 一行一个"对象 + 权限"，
     * 按 模式.对象 聚合回界面的行结构。GRANTABLE = YES 就是带 WITH GRANT OPTION。
     */
    let objectPrivs: UserInfo['objectPrivs'] = []
    try {
      const rows = await one(
        `select owner, table_name, privilege, grantable from dba_tab_privs where grantee = ${lit} order by 1, 2, 3`
      )
      const map = new Map<string, { owner: string; object: string; privileges: string[]; withGrantOption: boolean }>()
      for (const r of rows) {
        const owner = String(r[0] ?? '')
        const object = String(r[1] ?? '')
        if (!object) continue
        const key = `${owner}.${object}`.toUpperCase()
        let hit = map.get(key)
        if (!hit) {
          hit = { owner, object, privileges: [], withGrantOption: false }
          map.set(key, hit)
        }
        const priv = String(r[2] ?? '')
        if (priv) hit.privileges.push(priv)
        if (String(r[3] ?? '').toUpperCase() === 'YES') hit.withGrantOption = true
      }
      objectPrivs = [...map.values()]
    } catch {
      objectPrivs = []
    }

    const status = String(row[1] ?? '').toUpperCase()
    return {
      name,
      defaultTablespace: tsp,
      defaultTempTablespace: String(row[2] ?? ''),
      profile: String(row[3] ?? ''),
      accountStatus: status || undefined,
      authMode,
      roles,
      roleAdmin,
      quotaUnlimited,
      quotas,
      defaultRoles,
      sysPrivileges,
      sysPrivWithGrant,
      objectPrivs,
      /*
       * ACCOUNT_STATUS 不止 LOCKED 一种：EXPIRED / EXPIRED & LOCKED 也常见
       * （口令过期但账号没锁）。界面上按"是不是锁着"分两栏，这里给原文，
       * 让提示能说清到底是哪种。
       */
      note: status && status !== 'OPEN' ? `账号当前状态：${status}` : undefined
    }
  }

  /**
   * 角色名。
   *
   * 角色同样是"非 schema 对象"，属于库级。DBA_ROLES 读不到时退回 USER_ROLES
   * （只有当前用户被授予的那几个角色，是子集，但好过空着）。
   */
  async roleNames(_database?: string): Promise<string[]> {
    const one = async (sql: string) =>
      normalize(await this.executeRaw(sql))
        .rows.map((row) => String(row[0] ?? ''))
        .filter(Boolean)
    try {
      return await one('select role from dba_roles order by 1')
    } catch {
      try {
        return await one('select role from user_roles order by 1')
      } catch {
        return []
      }
    }
  }

  /**
   * 用户列表页的整行数据（Navicat「用户」标签页）。
   *
   * 一列都不翻译：「OPEN / LOCKED / EXPIRED(GRACE)」是 Oracle 的原话，
   * 翻译成中文反而对不上官方文档。时间戳直接取原值，格式化交给界面。
   * 权限管理员 = 有没有被直接授予 DBA，这是 DBA_USERS 里读不出来的信息。
   */
  async userRows(_database?: string): Promise<UserRow[]> {
    const q = async (sql: string): Promise<any[]> => normalize(await this.executeRaw(sql)).rows
    const s = (v: unknown): string => (v == null ? '' : String(v))
    let rows: any[] = []
    try {
      rows = await q(
        `select u.username, u.user_id, u.account_status, u.lock_date, u.expiry_date,
                u.default_tablespace, u.temporary_tablespace, u.profile, u.created,
                (select count(*) from dba_role_privs r
                  where r.grantee = u.username and r.granted_role = 'DBA') as is_dba
           from dba_users u order by u.username`
      )
    } catch {
      // 没有 DBA_USERS 时退回 ALL_USERS：只剩名字和 ID，其余列留空
      try {
        rows = await q('select username, user_id, "", "", "", "", "", "", "" from all_users order by 1')
      } catch {
        return []
      }
    }
    return rows.map((r) => ({
      name: s(r[0]),
      userId: r[1] == null ? undefined : Number(r[1]),
      status: s(r[2]) || undefined,
      lockDate: s(r[3]) || undefined,
      expireDate: s(r[4]) || undefined,
      defaultTablespace: s(r[5]) || undefined,
      temporaryTablespace: s(r[6]) || undefined,
      profile: s(r[7]) || undefined,
      created: s(r[8]) || undefined,
      admin: r[9] != null && Number(r[9]) > 0
    }))
  }

  /**
   * 角色列表页。AUTHENTICATION_TYPE 是 DBA_ROLES 里的验证方式
   * （NONE / PASSWORD / EXTERNAL / GLOBAL），Navicat 那一列显示的就是它 ——
   * 只有 NONE 才叫「NOT IDENTIFIED」。
   */
  async roleRows(_database?: string): Promise<RoleRow[]> {
    const q = async (sql: string): Promise<any[]> => normalize(await this.executeRaw(sql)).rows
    try {
      const rows = await q('select role, authentication_type from dba_roles order by 1')
      return rows.map((r) => {
        const auth = String(r[1] ?? 'NONE').toUpperCase()
        return {
          name: String(r[0] ?? ''),
          authentication: auth === 'NONE' ? 'NOT IDENTIFIED' : auth
        }
      })
    } catch {
      try {
        const rows = await q('select role from user_roles order by 1')
        return rows.map((r) => ({ name: String(r[0] ?? ''), authentication: 'NOT IDENTIFIED' }))
      } catch {
        return []
      }
    }
  }

  /**
   * 单个角色的明细：它就是 Navicat 角色属性后四页（成员属于 / 成员 / 服务器权限 / 权限）。
   *
   * 四段各查各的字典表 —— 少一张权限就会让整页空白，但 Oracle 不同版本对
   * DBA_* 的授权差别很大，所以逐个 try：能读到几段就显示几段。
   */
  async roleInfo(role: string): Promise<RoleDetail> {
    const q = async (sql: string): Promise<any[]> => normalize(await this.executeRaw(sql)).rows
    const s = (v: unknown): string => (v == null ? '' : String(v))
    const b = (v: unknown): boolean =>
      v === true || v === 'YES' || v === 'Y' || Number(v) === 1

    const name = role.trim()
    /** 字典表里的值一律按字符串字面量拼（和别处的 lit 同款） */
    const lit = (v: string): string => `'${String(v).replace(/'/g, "''")}'`
    const out: RoleDetail = { name, roles: [], members: [], sysPrivs: [], objPrivs: [] }

    try {
      const r = await q(`select authentication_type from dba_roles where role = ${lit(name)}`)
      if (r[0]) {
        const a = s(r[0][0]).toUpperCase()
        out.authentication = a === 'NONE' ? 'NOT IDENTIFIED' : a
      }
    } catch {
      /* 没有 DBA_ROLES 就只显示名字 */
    }

    try {
      for (const r of await q(
        `select granted_role, admin_option, default_role from dba_role_privs where grantee = ${lit(name)}`
      )) {
        out.roles.push({ name: s(r[0]), admin: b(r[1]), defaultRole: b(r[2]) })
      }
    } catch {
      /* 同上 */
    }

    try {
      for (const r of await q(
        `select grantee, admin_option from dba_role_privs where granted_role = ${lit(name)}`
      )) {
        out.members.push({ name: s(r[0]), admin: b(r[1]) })
      }
    } catch {
      /* 同上 */
    }

    try {
      for (const r of await q(
        `select privilege, admin_option from dba_sys_privs where grantee = ${lit(name)}`
      )) {
        out.sysPrivs.push({ name: s(r[0]), admin: b(r[1]) })
      }
    } catch {
      /* 同上 */
    }

    try {
      for (const r of await q(
        `select owner, table_name, privilege, grantable from dba_tab_privs where grantee = ${lit(name)}`
      )) {
        out.objPrivs.push({
          owner: s(r[0]),
          object: s(r[1]),
          privilege: s(r[2]),
          grantable: b(r[3])
        })
      }
    } catch {
      /* 同上 */
    }

    return out
  }

  /** 全部系统权限名：服务器权限页的候选清单（SYSTEM_PRIVILEGE_MAP 是只读视图，人人可查） */
  async systemPrivileges(): Promise<string[]> {
    try {
      const rows = normalize(await this.executeRaw('select name from system_privilege_map order by 1'))
        .rows
      return rows.map((r: any[]) => String(r[0] ?? '')).filter(Boolean)
    } catch {
      return []
    }
  }

  /**
   * 表空间列表页（状态 / 类型 / 大小 / 使用率 / 区管理 / 段空间管理 / 日志）。
   *
   * 大小优先用 DBA_DATA_FILES 的实际字节数；用不了再退回 USER_TABLESPACES 的块数。
   * 使用率只有 DBA_TABLESPACE_USAGE_METRICS 给，读不到就空着 —— 显示 0% 比空着更误导。
   */
  async tablespaceRows(_database?: string): Promise<TablespaceRow[]> {
    const q = async (sql: string): Promise<any[]> => normalize(await this.executeRaw(sql)).rows
    const s = (v: unknown): string => (v == null ? '' : String(v))

    const bytes = new Map<string, number>()
    try {
      for (const r of await q(
        'select tablespace_name, sum(bytes) from dba_data_files group by tablespace_name'
      )) {
        bytes.set(s(r[0]).toUpperCase(), Number(r[1] ?? 0))
      }
      for (const r of await q(
        'select tablespace_name, sum(bytes) from dba_temp_files group by tablespace_name'
      )) {
        const k = s(r[0]).toUpperCase()
        bytes.set(k, (bytes.get(k) ?? 0) + Number(r[1] ?? 0))
      }
    } catch {
      /* 没权限读文件字典，大小留空 */
    }

    /*
     * 使用率：Navicat 显示的是「(总大小 − 空闲) / 总大小」。
     *
     * 不用 DBA_TABLESPACE_USAGE_METRICS.USED_PERCENT：这个字段在 PDB 里给的是
     * 相对整个容器的小数（实测 SYSAUX 只有 0.04），跟 Navicat 的 95% 差了两个数量级，
     * 摆上去只会让人以为表空间是空的。用文件总大小减去空闲空间自己算，口径直观。
     */
    const free = new Map<string, number>()
    try {
      for (const r of await q('select tablespace_name, sum(bytes) from dba_free_space group by tablespace_name')) {
        free.set(s(r[0]).toUpperCase(), Number(r[1] ?? 0))
      }
    } catch {
      /* 没权限 */
    }
    try {
      // 临时表空间不在 DBA_FREE_SPACE 里，单独一份
      for (const r of await q('select tablespace_name, free_space from dba_temp_free_space')) {
        free.set(s(r[0]).toUpperCase(), Number(r[1] ?? 0))
      }
    } catch {
      /* 同理 */
    }

    const usedMetrics = new Map<string, number>()
    try {
      for (const r of await q(
        'select tablespace_name, used_percent from dba_tablespace_usage_metrics'
      )) {
        usedMetrics.set(s(r[0]).toUpperCase(), Number(r[1] ?? 0))
      }
    } catch {
      /* 兜底用不上也没关系 */
    }

    try {
      const rows = await q(
        `select tablespace_name, status, contents, extent_management,
                segment_space_management, logging
           from dba_tablespaces order by 1`
      )
      return rows.map((r) => {
        const name = s(r[0])
        const key = name.toUpperCase()
        const total = bytes.get(key)
        const f = free.get(key)
        let pct: number | undefined
        if (total && f !== undefined) {
          pct = Math.round(((total - f) / total) * 10000) / 100
          if (pct < 0) pct = 0
          if (pct > 100) pct = 100
        } else if (usedMetrics.has(key)) {
          pct = Math.round((usedMetrics.get(key) as number) * 100) / 100
        }
        return {
          name,
          status: s(r[1]) || undefined,
          type: s(r[2]) || undefined,
          sizeMB: total ? Math.round(total / 1048576) : undefined,
          usedPct: pct,
          extentManagement: s(r[3]) || undefined,
          segmentManagement: s(r[4]) || undefined,
          logging: s(r[5]) || undefined
        }
      })
    } catch {
      return []
    }
  }

  /**
   * Oracle 不能用普通 SQL 建库：CREATE DATABASE 是 DBA 流程，
   * CREATE PLUGGABLE DATABASE 还要指定 PDB 文件路径、受 CDB 授权限制。
   * 明确告诉界面"这里不建库"，比摆一个点了必报错的表单强。
   */
  async databaseOptions(): Promise<DatabaseOptions> {
    return {
      supported: false,
      reason:
        'Oracle 的库由实例 / PDB 决定，建库需要 DBA 权限和独立的建库流程，本工具不提供 SQL 建库'
    }
  }

  /**
   * Oracle 的 schema 就是 user（ALL_USERS 列出全部用户）。
   * 过滤掉纯运维的系统账号，保留 SYSTEM 等业务 / 管理常用的那个。
   */
  async schemas(): Promise<string[]> {
    const r = await this.executeRaw('select username as n from all_users order by 1')
    return normalize(r).rows
      .map((row) => String(row[0] ?? ''))
      .filter((name) => name && !HIDDEN_USERS.has(name.toUpperCase()))
  }

  /**
   * 模式属性。Oracle 的 schema 与用户一一对应，没有 COMMENT ON SCHEMA 这回事，
   * 能给的只有"它确实是个用户"这个事实 —— 读不到时也不抛错，让界面还能改名。
   */
  async schemaInfo(_database: string | undefined, schema: string): Promise<SchemaInfo> {
    try {
      const r = await this.executeRaw('select 1 from all_users where username = :schema', { schema })
      if (normalize(r).rows.length) {
        return {
          name: schema,
          owner: schema,
          note: 'Oracle 的模式与用户一一对应，没有独立的模式注释'
        }
      }
      return { name: schema, owner: schema, note: '模式不存在或当前账号没有查询权限' }
    } catch (err) {
      return { name: schema, owner: schema, note: explainError(err) }
    }
  }

  async tables(_database: string | undefined, schema: string): Promise<TableInfo[]> {
    /*
     * 表和视图分在 ALL_TABLES / ALL_VIEWS 两套字典里，UNION 一次拿完。
     * owner 走绑定变量而不是拼字符串：模式名来自用户输入，绑定变量天然免疫注入。
     */
    /*
     * 物化视图要单独拎出来。
     *
     * 它在 ALL_MVIEWS 里有一份，同时 ALL_TABLES 里还能查到同名的"容器表" ——
     * 只 UNION 表和视图的话，物化视图会被当成普通表混进"数据表"。所以表那一段
     * 先把 mview 名字排掉，再单独 UNION 一段 kind='matview'。
     */
    const r = await this.executeRaw(
      `select owner as schema_name, table_name as table_name, 'table' as kind
         from all_tables
        where owner = :schema
          and table_name not in (select mview_name from all_mviews where owner = :schema)
        union all
       select owner as schema_name, view_name as table_name, 'view' as kind
         from all_views where owner = :schema
        union all
       select owner as schema_name, mview_name as table_name, 'matview' as kind
         from all_mviews where owner = :schema
        order by 2`,
      { schema }
    )
    return normalize(r).rows.map((row) => {
      const k = String(row[2] ?? '').toUpperCase()
      return {
        schema: String(row[0] ?? ''),
        name: String(row[1] ?? ''),
        kind: k === 'VIEW' ? 'view' : k === 'MATVIEW' ? 'matview' : 'table'
      }
    })
  }

  async columns(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<ColumnInfo[]> {
    const binds = { schema, tbl: table }

    /*
     * 只读 DATA_TYPE 会丢掉括号里的长度 / 精度 —— 设计器里看到裸的 VARCHAR2，
     * 随便保存一下就把它改成了默认长度，等于悄悄改了列定义。所以长度、精度、
     * 小数位一起读出来，交给 withArgs() 拼回 Oracle 的类型原文。
     */
    let rows: unknown[][] = []
    try {
      const r = await this.executeRaw(
        `select column_name, data_type, data_length, data_precision, data_scale,
                nullable, data_default, char_used, char_col_decl_length, char_length
           from all_tab_columns
          where owner = :schema and table_name = :tbl
          order by column_id`,
        binds
      )
      rows = normalize(r).rows
    } catch {
      // 权限极受限时连长度列都取不到，退回最简查询 —— 总比整张表打不开强
      const r = await this.executeRaw(
        `select column_name, data_type, nullable
           from all_tab_columns
          where owner = :schema and table_name = :tbl
          order by column_id`,
        binds
      )
      rows = normalize(r).rows
    }

    /*
     * 自增列（12c+ 的 IDENTITY）。
     * 先认 ALL_TAB_IDENTITY_COLS；读不到时退回老式"序列 + 触发器"的写法 —— 那种
     * 没有字典标记，只能从 DEFAULT 里的 NEXTVAL 猜。两种都拿不到就是普通列。
     */
    let ids = new Set<string>()
    try {
      const r = await this.executeRaw(
        `select column_name
           from all_tab_identity_cols
          where owner = :schema and table_name = :tbl`,
        binds
      )
      ids = new Set(normalize(r).rows.map((row) => String(row[0] ?? '').toUpperCase()))
    } catch {
      /* 没有这个视图就只看 DEFAULT */
    }

    // 列注释不在 ALL_TAB_COLUMNS 里，另外查 ALL_COL_COMMENTS
    let comments = new Map<string, string>()
    try {
      const r = await this.executeRaw(
        `select column_name, comments
           from all_col_comments
          where owner = :schema and table_name = :tbl`,
        binds
      )
      comments = new Map(
        normalize(r).rows
          .filter((row) => row[1] != null && String(row[1]).trim() !== '')
          .map((row) => [String(row[0] ?? '').toUpperCase(), String(row[1])])
      )
    } catch {
      /* 权限不足时注释就是空的，不影响其余字段 */
    }

    /*
     * 字符列的「单位」（BYTE / CHAR）对应 Navicat 字段属性区那一项。
     * ALL_TAB_COLUMNS.CHAR_USED 是 'B' / 'C' / null（非字符列）。
     * 不可见列 12c 起在 ALL_TAB_COLUMNS 里看不到，要从 ALL_TAB_COLS 取，
     * 且只认 USER_GENERATED='YES'，否则会把系统为约束/索引生成的隐藏列也读出来。
     * 老版本没有这一列时读不到就算普通列，不影响主流程。
     */
    let invis = new Set<string>()
    try {
      const r = await this.executeRaw(
        `select column_name
           from all_tab_cols
          where owner = :schema and table_name = :tbl
            and hidden_column = 'YES' and user_generated = 'YES'`,
        binds
      )
      invis = new Set(normalize(r).rows.map((row) => String(row[0] ?? '').toUpperCase()))
    } catch {
      /* 11g 没有 USER_GENERATED / 权限不足：不可见属性就不回填 */
    }

    // 主键单独查：ALL_TAB_COLUMNS 里没有这个信息
    let pks = new Set<string>()
    try {
      const r = await this.executeRaw(
        `select cc.column_name
           from all_cons_columns cc
           join all_constraints c
             on c.owner = cc.owner and c.constraint_name = cc.constraint_name
          where c.constraint_type = 'P'
            and c.owner = :schema and c.table_name = :tbl`,
        binds
      )
      pks = new Set(normalize(r).rows.map((row) => String(row[0] ?? '').toUpperCase()))
    } catch {
      /* 字典视图权限不足时拿不到主键，不影响列表 */
    }

    return rows.map((row) => {
      const colName = String(row[0] ?? '')
      const base = String(row[1] ?? '')
      // 10 列是完整版；3 列是权限受限时的简版
      const rich = row.length >= 10
      const def = rich && row[6] != null ? String(row[6]) : ''
      const ch = rich && row[7] != null ? String(row[7]).trim().toUpperCase() : ''
      /*
       * CHAR 语义下 DATA_LENGTH 是字节数（VARCHAR2(64 CHAR) → 256），
       * 网格的「大小」要显示声明的字符数 64，所以用 CHAR_COL_DECL_LENGTH。
       * RAW / 老库没有这一列时退回 DATA_LENGTH。
       */
      const declLen =
        rich && row[9] != null && Number(row[9]) > 0
          ? row[9]
          : rich && row[8] != null
            ? row[8]
            : row[2]
      return {
        name: colName,
        dataType: rich ? withArgs(base, declLen, row[3], row[4]) : base,
        unit: ch === 'B' ? 'BYTE' : ch === 'C' ? 'CHAR' : undefined,
        invisible: invis.has(colName.toUpperCase()),
        // Oracle 的 NULLABLE 是 'Y' / 'N' 而不是布尔
        nullable: String(row[rich ? 5 : 2] ?? 'Y').toUpperCase() === 'Y',
        autoIncrement: ids.has(colName.toUpperCase()) || /NEXTVAL/i.test(def),
        defaultValue: def || undefined,
        primaryKey: pks.has(colName.toUpperCase()),
        comment: comments.get(colName.toUpperCase())
      }
    })
  }

  /**
   * 某个模式下的函数 / 存储过程名。
   * 重载只留一个名字（distinct）：树上列十几行同名的 date 没有意义。
   */
  async routines(_database: string | undefined, schema: string): Promise<string[]> {
    const r = await this.executeRaw(
      `select distinct object_name as n
         from all_objects
        where object_type in ('FUNCTION', 'PROCEDURE') and owner = :schema
        order by 1`,
      { schema }
    )
    return normalize(r).rows.map((row) => String(row[0] ?? '')).filter(Boolean)
  }

  /** 外键列 → 被引用列，走 Oracle 的 ALL_CONSTRAINTS / ALL_CONS_COLUMNS */
  async foreignKeys(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<ForeignKeyInfo[]> {
    try {
      const r = await this.executeRaw(
        `select cc.column_name as col_name,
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
            and c.owner = :schema and c.table_name = :tbl
          order by cc.position`,
        { schema, table }
      )
      return normalize(r).rows.map((row) => ({
        column: String(row[0] ?? ''),
        refSchema: String(row[1] ?? ''),
        refTable: String(row[2] ?? ''),
        refColumn: String(row[3] ?? '')
      }))
    } catch {
      // 权限受限时拿不到就当没有，界面退回普通输入框
      return []
    }
  }

  /**
   * 表信息（Navicat「数据字典」里那几项）。
   *
   * 每一块单独 try：DBA_* 要权限，普通开发者账号只有 ALL_* / USER_*，
   * 拿不到就留空，不能因为这个让整个面板打不开。
   * 大小用 BLOCKS × 块大小估算 —— 这是 DBA_SEGMENTS.BYTES 的口径，
   * 比 DBA_TABLES.BLOCKS 稳（后者未 ANALYZE 时是空）。
   */
  async tableStats(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableStats> {
    const lit = (s: string): string => `'${String(s).replace(/'/g, "''")}'`
    const one = async (sql: string): Promise<any[]> => normalize(await this.executeRaw(sql)).rows
    const out: TableStats = { schema, name: table, kind: 'table' }

    // 行数 / 统计时间 / 块数（块数是段大小的兜底，见下）
    let blocks = 0
    try {
      const r = (
        await one(
          `select num_rows, last_analyzed, blocks, tablespace_name from all_tables
            where owner = ${lit(schema)} and table_name = ${lit(table)}`
        )
      )[0]
      if (r) {
        if (r[0] !== null && r[0] !== undefined) out.rows = Number(r[0])
        if (r[1]) out.analyzedAt = String(r[1])
        if (r[2] != null) blocks = Number(r[2])
        if (r[3]) out.engine = String(r[3])
      }
    } catch {
      /* ALL_TABLES 都没有就读不到了 */
    }

    // 段大小 / 所属表空间
    try {
      const seg = (
        await one(
          `select bytes, tablespace_name from all_segments
            where owner = ${lit(schema)} and segment_name = ${lit(table)} and segment_type = 'TABLE'`
        )
      )[0]
      if (seg) {
        if (seg[0] !== null && seg[0] !== undefined) out.sizeBytes = Number(seg[0])
        if (seg[1]) out.engine = String(seg[1])
      }
    } catch {
      /* 没权限读 DBA_SEGMENTS 时 all_segments 只有自己能看到的那些 */
    }

    /*
     * 段大小的兜底：ALL_SEGMENTS 要权限，普通账号读别人的表时是空的，
     * 这时用 ALL_TABLES.BLOCKS × 块大小估算 —— 和 DBA_SEGMENTS.BYTES 是同一口径，
     * 只是块大小得单独问一次。宁可给个近似值，也别让"大小"这行空着。
     */
    if (!out.sizeBytes && blocks > 0) {
      let bs = 8192
      try {
        const r = (await one(`select value from v$parameter where name = 'db_block_size'`))[0]
        if (r?.[0]) bs = Number(r[0]) || 8192
      } catch {
        /* V$ 视图没权限就用默认 8K */
      }
      out.sizeBytes = blocks * bs
    }

    // 注释
    try {
      const c = (
        await one(
          `select comments from all_tab_comments
            where owner = ${lit(schema)} and table_name = ${lit(table)}`
        )
      )[0]
      if (c?.[0]) out.comment = String(c[0])
    } catch {
      /* 忽略 */
    }

    // 索引数（排掉主键/唯一约束自带的那两个）
    try {
      const r = (
        await one(
          `select count(*) from all_indexes i
            where i.table_owner = ${lit(schema)} and i.table_name = ${lit(table)}
              and not exists (
                select 1 from all_constraints c
                 where c.owner = i.table_owner and c.index_name = i.index_name
                   and c.constraint_type in ('P', 'U'))`
        )
      )[0]
      if (r) out.indexCount = Number(r[0])
    } catch {
      /* 忽略 */
    }

    try {
      const r = (
        await one(
          `select count(*) from all_triggers where table_owner = ${lit(schema)} and table_name = ${lit(table)}`
        )
      )[0]
      if (r) out.triggerCount = Number(r[0])
    } catch {
      /* 忽略 */
    }

    try {
      const r = (
        await one(
          `select count(*) from all_tab_columns where owner = ${lit(schema)} and table_name = ${lit(table)}`
        )
      )[0]
      if (r) out.columnCount = Number(r[0])
    } catch {
      /* 忽略 */
    }

    try {
      const r = (
        await one(
          `select created, last_ddl_time from all_objects
            where owner = ${lit(schema)} and object_name = ${lit(table)} and object_type = 'TABLE'`
        )
      )[0]
      if (r) {
        if (r[0]) out.createdAt = String(r[0])
        if (r[1]) out.updatedAt = String(r[1])
      }
    } catch {
      /* 忽略 */
    }

    out.owner = schema
    return out
  }

  /**
   * 表上的索引 / 唯一 / 检查 / 外键、表注释。
   *
   * 两处必须处理，否则读出来的东西比读不到更糟：
   * ① 主键 / 唯一约束各自配一个索引，用户没建过；当成普通索引让用户删，
   *    DROP 会被服务端拒掉（或把主键一起删了）。这里按约束登记的 index_name 排掉。
   * ② SEARCH_CONDITION 是 LONG 类型，Oracle 里只能靠 SUBSTR 取成 VARCHAR2 ——
   *    直接用 CAST(... AS VARCHAR2) 会报 ORA-00932，整条约束查询都失败。
   */
  async tableObjects(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableObjects> {
    const binds = { schema, tbl: table }
    const out: TableObjects = {
      indexes: [],
      constraints: [],
      rules: [],
      triggers: [],
      options: {}
    }

    /* ① 约束主体。顺带记下每个约束占用的索引名，后面排索引要用 */
    let consRows: unknown[][] = []
    try {
      const r = await this.executeRaw(
        `select constraint_name, constraint_type, index_name,
                r_owner, r_constraint_name, delete_rule
           from all_constraints
          where owner = :schema and table_name = :tbl
          order by constraint_name`,
        binds
      )
      consRows = normalize(r).rows
    } catch {
      out.note = '读取约束失败（账号可能没有查询数据字典的权限）'
    }

    /* ② 检查约束的条件。LONG 列只能 SUBSTR 成 VARCHAR2，单独查、失败也不影响主清单 */
    const checkCond = new Map<string, string>()
    try {
      const r = await this.executeRaw(
        `select constraint_name, substr(search_condition, 1, 4000)
           from all_constraints
          where constraint_type = 'C'
            and owner = :schema and table_name = :tbl`,
        binds
      )
      for (const row of normalize(r).rows) {
        checkCond.set(String(row[0] ?? ''), String(row[1] ?? '').trim())
      }
    } catch {
      /* 取不到条件时 CHECK 退化成空括号，界面能看出来，比编一个假的强 */
    }

    /* ③ 约束 → 列。一行一列，按约束名归组 */
    const conCols = new Map<string, string[]>()
    try {
      const r = await this.executeRaw(
        `select constraint_name, column_name
           from all_cons_columns
          where owner = :schema and table_name = :tbl
          order by constraint_name, position`,
        binds
      )
      for (const row of normalize(r).rows) {
        const key = String(row[0] ?? '')
        const col = String(row[1] ?? '')
        if (!key || !col) continue
        const list = conCols.get(key) ?? []
        list.push(col)
        conCols.set(key, list)
      }
    } catch {
      /* 拿不到列就退化成空括号 */
    }

    /*
     * ④ 外键的被引用表和列。被引用的表可能在别的模式，所以要单独 join 一次
     *    R_CONSTRAINT_NAME 指向的那个约束 —— 只在本表范围内查是查不到的。
     */
    const fkRef = new Map<string, { schema: string; table: string; cols: string[]; onDelete: string }>()
    try {
      const r = await this.executeRaw(
        `select c.constraint_name, cc.column_name,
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
            and c.owner = :schema and c.table_name = :tbl
          order by c.constraint_name, cc.position`,
        binds
      )
      for (const row of normalize(r).rows) {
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

    /* ⑤ 约束 → 界面上的三种形态。P（主键）归字段页，这里不管 */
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
        const cond = checkCond.get(conName) ?? ''
        // Oracle 把 NOT NULL 也可能登记成检查约束，那不是"检查"，是字段属性
        if (!cond || /\bis\s+not\s+null\s*$/i.test(cond)) continue
        out.constraints.push({ kind: 'check', name: conName, body: `CHECK (${cond})` })
      } else if (type === 'R') {
        const ref = fkRef.get(conName)
        const refCols = ref?.cols.length ? ref.cols : cols
        const target = ref ? `${ref.schema}.${ref.table}` : ''
        // NO ACTION / RESTRICT 是默认值，写出来只是噪音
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

    /* ⑥ 索引。一行一列，按索引名归组 */
    try {
      const r = await this.executeRaw(
        `select i.index_name, i.index_type, i.uniqueness, ic.column_name, ic.descend
           from all_indexes i
           join all_ind_columns ic
             on ic.index_owner = i.owner and ic.index_name = i.index_name
          where i.table_owner = :schema and i.table_name = :tbl
          order by i.index_name, ic.column_position`,
        binds
      )
      const groups = new Map<string, TableIndexDef & { cols: string[] }>()
      for (const row of normalize(r).rows) {
        const idxName = String(row[0] ?? '').trim()
        const idxType = String(row[1] ?? '').toUpperCase()
        if (!idxName) continue
        // 主键 / 唯一约束已经占了「字段」和「唯一」两页，这里不再重复
        if (hiddenIndexes.has(idxName.toUpperCase())) continue
        // 系统生成的约束名 / 回收站里的对象，都不是用户建的索引
        if (/^SYS_C\d+$/i.test(idxName) || idxName.startsWith('BIN$')) continue
        // 只认普通索引和位图索引；DOMAIN / LOB / CLUSTER 我们读得到但写不了，显示出来会被误改
        if (idxType !== 'NORMAL' && idxType !== 'NORMAL/REV' && idxType !== 'BITMAP') continue

        const g = groups.get(idxName) ?? {
          name: idxName,
          unique: String(row[2] ?? '').toUpperCase() === 'UNIQUE',
          // 普通索引给 'normal' 而不是空串：空串在下拉里等于"没选"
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

    /*
     * ⑦ 触发器。
     * TRIGGER_BODY 在老版本是 LONG、新版本是 CLOB，但无论哪种都拿不到可以直接
     * 写回的完整可编译语句（LONG 不能跨行读全，CLOB 自带换行但她那套 DDL 要
     * DBMS_METADATA）。与其列一个改了就会写坏的假定义，不如给出名字和到哪去看。
     */
    try {
      const r = await this.executeRaw(
        `select trigger_name
           from all_triggers
          where table_owner = :schema and table_name = :tbl
          order by trigger_name`,
        binds
      )
      const names = normalize(r).rows.map((row) => String(row[0] ?? '')).filter(Boolean)
      if (names.length) {
        out.note =
          (out.note ? out.note + '；' : '') +
          `表上有 ${names.length} 个触发器（${names.join(', ')}），定义需到 SQL 编辑器用 SELECT DBMS_METADATA.GET_DDL('TRIGGER', 名称, '${schema}') 查看`
      }
    } catch {
      /* 读不到触发器清单就当没有 */
    }

    /* ⑧ 表注释。Oracle 没有"表级选项"这一层，注释放在选项页 */
    try {
      const r = await this.executeRaw(
        `select comments from all_tab_comments
          where owner = :schema and table_name = :tbl`,
        binds
      )
      const c = normalize(r).rows[0]?.[0]
      if (c != null && String(c).trim() !== '') out.comment = String(c)
    } catch {
      /* 读不到注释就当没写 */
    }

    /* 表级六项：ALL_TABLES 里都有对应列，顺手读回来给「选项」页回填 */
    try {
      const r = await this.executeRaw(
        `select tablespace_name, logging, compression, cache, row_movement, degree
           from all_tables
          where owner = :schema and table_name = :tbl`,
        binds
      )
      const t = normalize(r).rows[0]
      if (t) {
        const s = (v: unknown) => (v == null ? '' : String(v).trim().toUpperCase())
        const o = out.options
        if (s(t[0])) o.tablespace = s(t[0])
        // ALL_TABLES.LOGGING 是 YES/NO，界面里用的是 SQL 关键字
        if (s(t[1])) o.logging = s(t[1]) === 'NO' ? 'NOLOGGING' : 'LOGGING'
        // 12c 的 COMPRESSION 可能是 ENABLED / DISABLED，或具体算法名
        const cp = s(t[2])
        if (cp) o.compress = cp === 'DISABLED' ? 'NOCOMPRESS' : cp === 'ENABLED' ? 'COMPRESS' : cp
        // 各版本字典里这列有 YES/NO、Y/N 两种写法，别把 'N' 当成 CACHE
        const cv = s(t[3])
        if (cv === 'NO' || cv === 'N') o.cache = 'NOCACHE'
        else if (cv === 'YES' || cv === 'Y') o.cache = 'CACHE'
        if (s(t[4])) o.rowMovement = s(t[4]) === 'ENABLED' ? 'ENABLE ROW MOVEMENT' : 'DISABLE ROW MOVEMENT'
        const deg = Number(t[5] ?? 1)
        o.parallel = Number.isFinite(deg) && deg > 1 ? String(deg) : ''
      }
    } catch {
      /* 字典读不到就留空：留空 = 不动，不会在保存时改掉这些属性 */
    }

    return out
  }

  /**
   * 字段属性区下拉的候选：Oracle 类型静态清单 + 本模式下的自定义类型。
   * 没有 COLLATE 这一层，collations 恒为空（界面那边允许手输，不会卡住）。
   */
  async columnPicks(_database: string | undefined, schema: string): Promise<ColumnPicks> {
    let types: string[] = []
    try {
      const r = await this.executeRaw(
        `select distinct object_name as n
           from all_objects
          where object_type = 'TYPE' and owner = :schema
          order by 1`,
        { schema }
      )
      types = normalize(r).rows.map((row) => String(row[0] ?? '')).filter(Boolean)
    } catch {
      /* 权限不足时自定义类型下拉就空着 */
    }
    return { collations: [], types, columnTypes: [...ORACLE_TYPE_NAMES] }
  }

  /**
   * 视图可写性：挂了 INSTEAD OF 触发器的视图，update 会被翻译到基表上。
   * 字典读不到时按"表可写"兜底 —— 误判只会让视图写到一半报错，不会写坏数据。
   */
  async access(
    _database: string | undefined,
    schema: string,
    table: string
  ): Promise<RelationAccess> {
    const binds = { schema, tbl: table }
    try {
      const r = await this.executeRaw(
        `select object_type from all_objects
          where owner = :schema and object_name = :tbl
            and object_type in ('TABLE', 'VIEW')`,
        binds
      )
      const kind = String(normalize(r).rows[0]?.[0] ?? '').toUpperCase()
      if (kind !== 'VIEW') return { kind: 'table', updatable: true, viaTrigger: false }

      const t = await this.executeRaw(
        `select trigger_type from all_triggers
          where table_owner = :schema and table_name = :tbl`,
        binds
      )
      const instead = normalize(t).rows.some((row) =>
        String(row[0] ?? '').toUpperCase().includes('INSTEAD OF')
      )
      return { kind: 'view', updatable: instead, viaTrigger: instead }
    } catch {
      return { kind: 'table', updatable: true, viaTrigger: false }
    }
  }

  /**
   * Oracle 没有"一个连接挂多个库"这回事，切库这层抽象诚实返回 false，
   * 界面据此不改"当前库"的高亮。
   */
  async useDatabase(): Promise<boolean> {
    return false
  }

  /**
   * 切当前模式：ALTER SESSION SET CURRENT_SCHEMA 之后，不带前缀的对象名按这个
   * 模式解析。这是 DDL，不能用绑定变量，标识符用双引号转义（Oracle 大写敏感）。
   */
  async useSchema(schema: string): Promise<boolean> {
    await this.executeRaw(`alter session set current_schema = ${quoteIdent('oracle', schema)}`)
    return true
  }
}

/* ------------------------------------------------------------------ 工具 */

/**
 * 带长度 / 精度的类型原文；DATA_TYPE 里已经带括号的不重复拼。
 * NUMBER(10,2) 这种精度必须原样保留，否则一保存就变成默认精度的 NUMBER。
 */
function withArgs(type: string, len: unknown, prec: unknown, scale: unknown): string {
  const base = type.trim()
  if (!base || base.includes('(')) return base
  const l = Number(len ?? 0)
  const p = prec == null ? null : Number(prec)
  const s = scale == null ? null : Number(scale)
  if (/^(NUMBER|DECIMAL|NUMERIC)$/i.test(base)) {
    if (p == null || Number.isNaN(p) || p <= 0) return base
    return s && s > 0 ? `${base}(${p},${s})` : `${base}(${p})`
  }
  if (/^(CHAR|VARCHAR2|VARCHAR|NCHAR|NVARCHAR2|RAW)$/i.test(base)) {
    return l > 0 ? `${base}(${l})` : base
  }
  return base
}

/**
 * 把 oracledb 的 Result 统一成 { columns, rows } 二维形式。
 *
 * execute 在 OUT_FORMAT_ARRAY 下 rows 已经是二维数组，这里仍兼容对象数组
 * （大小写两种键都试一遍）—— 万一某个查询被改成了对象输出，元数据查询不会
 * 悄悄变成一列 null。列名取 metaData[].name；类型取 dbTypeName（Oracle 给的
 * 原始类型名，如 NUMBER / VARCHAR2）。
 */
function normalize(result: any): {
  columns: { name: string; dataType: string }[]
  rows: unknown[][]
} {
  const meta: any[] = result?.metaData ?? []
  const columns = meta.map((m) => ({
    name: String(m?.name ?? m?.NAME ?? ''),
    dataType: String(m?.dbTypeName ?? m?.typeName ?? m?.dataType ?? '')
  }))
  const raw: any[] = result?.rows ?? []
  const rows = raw.map((r) => {
    if (Array.isArray(r)) return r
    return columns.map((c) => r?.[c.name] ?? r?.[c.name.toUpperCase()] ?? null)
  })
  return { columns, rows }
}
