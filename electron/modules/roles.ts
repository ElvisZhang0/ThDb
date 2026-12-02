/**
 * 角色维护：列角色、改属性、增删、以及按对象开关权限。
 *
 * 为什么单独一个模块：角色在 PG 里是**集群级**对象（不属某个库、某个模式），
 * 它的 DDL 也和表 / 序列那一套完全两回事 —— 没有 `db-manager` 里那种
 * 「库 → 模式 → 对象」的定位三件套。硬塞进去只会让每条语句都要先想
 * 「这个名字到底指库还是指角色」。
 *
 * 方言覆盖：
 *   - PostgreSQL / 人大金仓：完整（属性、密码、连接限制、有效期、备注、成员关系、
 *     库 / 模式 / 表三级权限）。金仓 V8 的字典表与 PG 12 基本一致，
 *     但部分版本没有 pg_shdescription，所以读备注的那一版查询留了降级。
 *   - MySQL：账号列表 + 新建 / 改密 / 删除。MySQL 的「权限」散在
 *     mysql.db / tables_priv 里，且 5.7 与 8.0 的列差异很大，
 *     这里不硬做，免得给出一个点了会报错的勾选框。
 *   - 达梦：只读列表（DBA_USERS）。改属性要 DM 自己的语法，没有真机验证过的不写。
 *   - Redis：没有角色这一层。
 */
import type {
  DbKind,
  DbRolePrivChange,
  DbRolePrivRow,
  QueryResult,
  RoleGrantChange,
  RoleGrantRow,
  RoleInfo,
  RoleInput
} from '../types'
import { isMysqlLike } from '../types'
import { quoteIdent, quoteLiteral } from './drivers/shared'
import { exclusive, sessionDatabase, sessionDriver } from './db-manager'

type Row = Record<string, unknown>

/** 跑一条查询并把行转成对象（同 objects.ts 里的同名工具） */
async function rows(sessionId: string, sql: string): Promise<Row[]> {
  const r: QueryResult = await sessionDriver(sessionId).query(sql, 5000)
  if (r.error) throw new Error(r.error)
  const names = r.columns.map((c) => c.name)
  return r.rows.map((cells) => {
    const o: Row = {}
    cells.forEach((v, i) => {
      const n = names[i]
      o[n] = v
      const lower = n.toLowerCase()
      if (lower !== n && !(lower in o)) o[lower] = v
    })
    return o
  })
}

async function exec(sessionId: string, sql: string): Promise<void> {
  const r = await sessionDriver(sessionId).query(sql, 0)
  if (r.error) throw new Error(r.error)
}

const bool = (v: unknown): boolean =>
  v === true || v === 't' || v === 'true' || v === 'YES' || v === 1 || v === '1' || v === 'Y'
const num = (v: unknown, dflt = -1): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}
const str = (v: unknown): string => (v == null ? '' : String(v))

/** 时间列：驱动给的可能是 Date、也可能是字符串；'infinity' 原样留着给前端判空 */
function timeText(v: unknown): string {
  if (v == null) return ''
  if (v instanceof Date) return v.toISOString()
  return String(v)
}

/* ---------------------------------------------------------------- 列表 */

export async function listRoles(sessionId: string): Promise<RoleInfo[]> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (k === 'postgres' || k === 'kingbase') return listPg(sessionId)
  // MariaDB 与 MySQL 账号字典同一套（mysql.user / mysql.roles_mapping），共用实现
  if (isMysqlLike(k)) return listMy(sessionId, k)
  if (k === 'dm') return listDm(sessionId)
  throw new Error('这个连接类型没有角色（Redis 只有键空间）')
}

/**
 * PG / 金仓。
 *
 * 两档：先按完整列查（含备注、复制、绕过 RLS），失败再退化到基础列。
 * 金仓有些版本没有 pg_shdescription，也有些版本缺 rolbypassrls ——
 * 一个字段读不到不该让整页角色列表变成红条。
 */
async function listPg(sessionId: string): Promise<RoleInfo[]> {
  const base = `
    select r.rolname as name,
           r.oid::int8 as oid,
           r.rolcanlogin as canlogin,
           r.rolsuper as superuser,
           r.rolcreatedb as createdb,
           r.rolcreaterole as createrole,
           r.rolinherit as inherits,
           r.rolconnlimit as connlimit,
           r.rolvaliduntil as validuntil`
  const tail = `
      from pg_roles r
     order by 1`

  let list: Row[]
  try {
    list = await rows(
      sessionId,
      `${base},
              r.rolreplication as replication,
              r.rolbypassrls as bypassrls,
              coalesce(d.description, '') as comment
         from pg_roles r
         left join pg_shdescription d
                on d.objoid = r.oid
               and d.classoid = 'pg_authid'::regclass
        order by 1`
    )
  } catch {
    list = await rows(
      sessionId,
      `${base},
              false as replication,
              false as bypassrls,
              '' as comment
       ${tail}`
    )
  }

  // 成员关系单独一条：拿不到就当没有，不影响主列表
  const parents = new Map<string, string[]>()
  try {
    const g = await rows(
      sessionId,
      `select a.rolname as member, p.rolname as parent
         from pg_auth_members m
         join pg_roles a on a.oid = m.member
         join pg_roles p on p.oid = m.roleid
        order by 1, 2`
    )
    for (const r of g) {
      const m = str(r.member)
      const p = str(r.parent)
      if (!m || !p) continue
      const arr = parents.get(m) ?? []
      arr.push(p)
      parents.set(m, arr)
    }
  } catch {
    // 权限受限的账号读不到成员关系，忽略
  }

  return list.map((r) => {
    const name = str(r.name)
    const until = timeText(r.validuntil)
    return {
      name,
      oid: num(r.oid, 0) || undefined,
      canLogin: bool(r.canlogin),
      superuser: bool(r.superuser),
      createDb: bool(r.createdb),
      createRole: bool(r.createrole),
      inherit: bool(r.inherits),
      replication: bool(r.replication),
      bypassRls: bool(r.bypassrls),
      connectionLimit: num(r.connlimit, -1),
      // PG 的无限期是字符串 Infinity / infinity（各版本大小写不一），统一当"不过期"
      validUntil: until.toLowerCase() === 'infinity' ? '' : until,
      comment: str(r.comment),
      memberOf: parents.get(name) ?? []
    }
  })
}

/** MySQL：mysql.user 一张表就是账号清单，列名各版本差异大，能少取就少取 */
async function listMy(sessionId: string, kind: DbKind = 'mysql'): Promise<RoleInfo[]> {
  let list: Row[]
  if (kind === 'mariadb') {
    /*
     * MariaDB 的 mysql.user 没有 account_locked / password_expired 两列
     * （锁定账号靠置空口令 + 收权限），照抄 MySQL 那句会被服务端判为"列不存在"，
     * 落进下面的 catch 后退化成只有名字的列表 —— 看起来像没权限读字典。
     */
    try {
      list = await rows(
        sessionId,
        `select User as name, Host as host,
                Super_priv as superuser,
                Create_priv as createdb,
                max_user_connections as connlimit
           from mysql.user
          order by User, Host`
      )
    } catch {
      list = await rows(
        sessionId,
        'select User as name, Host as host from mysql.user order by 1, 2'
      )
    }
  } else {
    try {
      list = await rows(
        sessionId,
        `select User as name, Host as host,
                Super_priv as superuser,
                Create_priv as createdb,
                max_user_connections as connlimit,
                password_expired as pexpired,
                account_locked as locked
           from mysql.user
          order by User, Host`
      )
    } catch {
      list = await rows(sessionId, 'select User as name, Host as host from mysql.user order by 1, 2')
    }
  }

  return list.map((r) => ({
    name: str(r.name),
    host: str(r.host),
    canLogin: true,
    superuser: bool(r.superuser),
    createDb: bool(r.createdb),
    createRole: false,
    inherit: false,
    replication: false,
    bypassRls: false,
    connectionLimit: num(r.connlimit, 0),
    validUntil: '',
    comment: '',
    memberOf: [],
    locked: bool(r.locked),
    passwordExpired: bool(r.pexpired)
  }))
}

/** 达梦：DBA_USERS 只读。查不到（权限不够）就直说 */
async function listDm(sessionId: string): Promise<RoleInfo[]> {
  const list = await rows(
    sessionId,
    `select USERNAME as name,
            USER_ID as oid,
            ACCOUNT_STATUS as status
       from DBA_USERS
      order by USERNAME`
  )
  return list.map((r) => ({
    name: str(r.name),
    oid: num(r.oid, 0) || undefined,
    // 达梦的锁定状态写在 ACCOUNT_STATUS 里（OPEN / LOCKED / EXPIRED）
    canLogin: str(r.status).toUpperCase() !== 'LOCKED',
    superuser: false,
    createDb: false,
    createRole: false,
    inherit: false,
    replication: false,
    bypassRls: false,
    connectionLimit: -1,
    validUntil: '',
    comment: str(r.status),
    memberOf: []
  }))
}

/* ---------------------------------------------------------------- 权限 */

/** 每一层能勾的权限，顺序就是界面上从左到右的顺序 */
export const GRANT_PRIVS: Record<'database' | 'schema' | 'table', string[]> = {
  database: ['CONNECT', 'CREATE', 'TEMPORARY'],
  schema: ['USAGE', 'CREATE'],
  table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
}

export async function roleGrants(
  sessionId: string,
  role: string,
  kind: 'database' | 'schema' | 'table',
  database?: string,
  schema?: string
): Promise<RoleGrantRow[]> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (k !== 'postgres' && k !== 'kingbase') {
    throw new Error('这个连接类型暂不支持在这里改权限')
  }
  if (kind === 'table' && !schema) throw new Error('看表权限要先选模式')

  const r = quoteLiteral(role)
  let sql: string
  if (kind === 'database') {
    sql = `
      select d.datname as object,
             has_database_privilege(${r}, d.datname, 'CONNECT') as connect,
             has_database_privilege(${r}, d.datname, 'CREATE') as create,
             has_database_privilege(${r}, d.datname, 'TEMPORARY') as temporary
        from pg_database d
       where not d.datistemplate
       order by 1`
  } else if (kind === 'schema') {
    sql = `
      select n.nspname as object,
             has_schema_privilege(${r}, n.nspname, 'USAGE') as usage,
             has_schema_privilege(${r}, n.nspname, 'CREATE') as create
        from pg_namespace n
       where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
       order by 1`
  } else {
    sql = `
      select c.relname as object,
             has_table_privilege(${r}, c.oid, 'SELECT') as select,
             has_table_privilege(${r}, c.oid, 'INSERT') as insert,
             has_table_privilege(${r}, c.oid, 'UPDATE') as update,
             has_table_privilege(${r}, c.oid, 'DELETE') as delete,
             has_table_privilege(${r}, c.oid, 'TRUNCATE') as truncate,
             has_table_privilege(${r}, c.oid, 'REFERENCES') as references,
             has_table_privilege(${r}, c.oid, 'TRIGGER') as trigger
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = ${quoteLiteral(schema as string)}
         and c.relkind in ('r', 'v', 'm', 'p', 'f')
       order by 1`
  }

  /*
   * 模式 / 表权限是「每个库各一份」，必须落到目标库才能读对。
   * 目标库就是当前会话库时直接查；不是的话，PG 的一条连接只能连一个库，
   * 这里改为把库名拼进查询用不了（跨库没有 schema 前缀语法），
   * 于是干脆不查 —— 让界面把库切到目标库再做，比给一份错的勾选状态强。
   */
  const current = sessionDatabase(sessionId)
  if (kind !== 'database' && database && current && database !== current) {
    throw new Error(`权限按库各自一份。当前连接在 ${current}，切到 ${database} 再看这一层`)
  }

  const list = await rows(sessionId, sql)
  return list.map((row) => {
    const privs: string[] = []
    for (const p of GRANT_PRIVS[kind]) {
      if (bool(row[p.toLowerCase()])) privs.push(p)
    }
    return { object: str(row.object), privs }
  })
}

export async function saveRoleGrants(
  sessionId: string,
  role: string,
  changes: RoleGrantChange[]
): Promise<void> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (k !== 'postgres' && k !== 'kingbase') {
    throw new Error('这个连接类型暂不支持在这里改权限')
  }
  const r = quoteIdent(k, role)

  const target = (c: RoleGrantChange): string => {
    if (c.kind === 'database') return `DATABASE ${quoteIdent(k, c.object)}`
    if (c.kind === 'schema') return `SCHEMA ${quoteIdent(k, c.object)}`
    return `TABLE ${quoteIdent(k, c.schema ?? 'public')}.${quoteIdent(k, c.object)}`
  }

  for (const c of changes) {
    const on = target(c)
    if (c.grant.length) {
      await exec(sessionId, `GRANT ${c.grant.join(', ')} ON ${on} TO ${r}`)
    }
    if (c.revoke.length) {
      await exec(sessionId, `REVOKE ${c.revoke.join(', ')} ON ${on} FROM ${r}`)
    }
  }
}

/* ------------------------------------------------------- 权限总览（按库） */

/**
 * 一个库上所有角色的库级权限 —— Navicat 的 Privilege Manager 那页。
 *
 * 和 roleGrants(kind='database') 查的是同一批数据，只是把行列掉了个个儿：
 * 那个是「一个角色 × 所有库」，这里是「一个库 × 所有角色」。
 * 一条 SQL 展开，不按角色跑 N 遍 —— 几十个角色乘一次往返会明显卡。
 *
 * 两处需要说明：
 *   1. `has_database_privilege(oid, oid, ...)` 用 oid 传参，避开角色名里的引号 /
 *      大小写；`pg_roles` 里没有 public，它单独从库的 ACL 上读（见下面）。
 *   2. 超级用户那三列恒为真：PG 不查 ACL 直接放行。界面据此禁用勾选 ——
 *      给超管 REVOKE 不会报错，但一点效果都没有，会让人以为"权限收紧了"。
 */
export async function databaseRolePrivileges(
  sessionId: string,
  database: string
): Promise<DbRolePrivRow[]> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (k !== 'postgres' && k !== 'kingbase') {
    throw new Error('这个连接类型暂不支持在这里改权限')
  }

  const sql = `
    select r.rolname as role,
           r.rolsuper as superuser,
           has_database_privilege(r.oid, d.oid, 'CONNECT') as connect,
           has_database_privilege(r.oid, d.oid, 'CREATE') as create,
           has_database_privilege(r.oid, d.oid, 'TEMPORARY') as temporary
      from pg_roles r
      cross join pg_database d
     where d.datname = ${quoteLiteral(database)}
       and r.rolname !~ '^pg_'
     order by r.rolname`

  const list = await rows(sessionId, sql)
  const out: DbRolePrivRow[] = list.map((row) => {
    const privs: string[] = []
    for (const p of GRANT_PRIVS.database) {
      if (bool(row[p.toLowerCase()])) privs.push(p)
    }
    return { role: str(row.role), superuser: bool(row.superuser), privs }
  })

  /*
   * PUBLIC 不是 pg_roles 里的一行，但它在这个库上默认就带 CONNECT / TEMPORARY，
   * 漏掉它会让总览看起来"谁都没有连接权限"，而实际上人人能连。
   * aclexplode 在 PG 9.6+ 就有了，金仓 V8 也认；万一某个版本没有，宁可少一行也不要整页报错。
   */
  const pub = await publicDatabasePrivs(sessionId, database).catch(() => null)
  if (pub) out.unshift({ role: 'PUBLIC', superuser: false, privs: pub })
  return out
}

async function publicDatabasePrivs(sessionId: string, database: string): Promise<string[]> {
  const sql = `
    select
      exists (select 1 from aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
               where a.grantee = 0 and a.privilege_type = 'CONNECT') as connect,
      exists (select 1 from aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
               where a.grantee = 0 and a.privilege_type = 'CREATE') as create,
      exists (select 1 from aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
               where a.grantee = 0 and a.privilege_type = 'TEMPORARY') as temporary
      from pg_database d
     where d.datname = ${quoteLiteral(database)}`
  const row = (await rows(sessionId, sql))[0]
  if (!row) return []
  const privs: string[] = []
  for (const p of GRANT_PRIVS.database) {
    if (bool(row[p.toLowerCase()])) privs.push(p)
  }
  return privs
}

/**
 * 权限总览的保存：一批「角色 × 库级权限」的增删。
 *
 * 整批一个事务 —— 勾了十几行再点保存，中间撞上"库正在被连接"之类的错误时，
 * 不能留下"前五行进去了、后几行没进"的状态。GRANT / REVOKE 在 PG 里可以
 * 在任意库的会话里执行（数据库是集群级对象），所以不用切库。
 */
export async function saveDatabaseRolePrivileges(
  sessionId: string,
  database: string,
  changes: DbRolePrivChange[]
): Promise<void> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (k !== 'postgres' && k !== 'kingbase') {
    throw new Error('这个连接类型暂不支持在这里改权限')
  }
  const db = quoteIdent(k, database)

  const stmts: string[] = []
  for (const c of changes) {
    // PUBLIC 是关键字，加了引号就变成名字叫 PUBLIC 的角色了
    const who = c.role === 'PUBLIC' ? 'PUBLIC' : quoteIdent(k, c.role)
    if (c.grant.length) {
      stmts.push(`GRANT ${c.grant.join(', ')} ON DATABASE ${db} TO ${who}`)
    }
    if (c.revoke.length) {
      stmts.push(`REVOKE ${c.revoke.join(', ')} ON DATABASE ${db} FROM ${who}`)
    }
  }
  if (!stmts.length) return

  await exclusive(sessionId, async (d) => {
    const begun = await d.query('begin', 1)
    if (begun.error) throw new Error(begun.error)
    try {
      for (const sql of stmts) {
        const r = await d.query(sql, 0)
        if (r.error) throw new Error(r.error)
      }
      const done = await d.query('commit', 1)
      if (done.error) throw new Error(done.error)
    } catch (err) {
      await d.query('rollback', 1).catch(() => undefined)
      throw err
    }
  })
}

/* ---------------------------------------------------------------- 保存 */

export async function saveRole(
  sessionId: string,
  data: RoleInput,
  original?: string
): Promise<void> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (k === 'postgres' || k === 'kingbase') return savePg(sessionId, data, original, k)
  if (isMysqlLike(k)) return saveMy(sessionId, data, original)
  if (k === 'dm') throw new Error('达梦的用户属性这里只做查看，改属性请用 DM 自己的工具')
  throw new Error('这个连接类型没有角色')
}

async function savePg(
  sessionId: string,
  data: RoleInput,
  original: string | undefined,
  k: DbKind
): Promise<void> {
  const q = (n: string): string => quoteIdent(k, n)
  const name = (data.name || '').trim()
  if (!name) throw new Error('角色名不能为空')
  if (original && original !== name && original.startsWith('pg_')) {
    throw new Error('pg_ 开头的系统角色不能改名')
  }

  const flags = [
    data.canLogin ? 'LOGIN' : 'NOLOGIN',
    data.superuser ? 'SUPERUSER' : 'NOSUPERUSER',
    data.createDb ? 'CREATEDB' : 'NOCREATEDB',
    data.createRole ? 'CREATEROLE' : 'NOCREATEROLE',
    data.inherit ? 'INHERIT' : 'NOINHERIT',
    data.replication ? 'REPLICATION' : 'NOREPLICATION',
    data.bypassRls ? 'BYPASSRLS' : 'NOBYPASSRLS'
  ]
  const limit = Number.isFinite(data.connectionLimit) ? Math.trunc(data.connectionLimit) : -1
  const until = (data.validUntil || '').trim()

  if (!original) {
    let sql = `CREATE ROLE ${q(name)} WITH ${flags.join(' ')} CONNECTION LIMIT ${limit}`
    if (until) sql += ` VALID UNTIL ${quoteLiteral(until)}`
    if (data.password) sql += ` PASSWORD ${quoteLiteral(data.password)}`
    await exec(sessionId, sql)
  } else {
    if (original !== name) {
      await exec(sessionId, `ALTER ROLE ${q(original)} RENAME TO ${q(name)}`)
    }
    const alter =
      `ALTER ROLE ${q(name)} WITH ${flags.join(' ')} CONNECTION LIMIT ${limit} ` +
      `VALID UNTIL ${until ? quoteLiteral(until) : "'infinity'"}`
    await exec(sessionId, alter)
    if (data.password) {
      await exec(sessionId, `ALTER ROLE ${q(name)} WITH PASSWORD ${quoteLiteral(data.password)}`)
    }
  }

  await exec(
    sessionId,
    data.comment
      ? `COMMENT ON ROLE ${q(name)} IS ${quoteLiteral(data.comment)}`
      : `COMMENT ON ROLE ${q(name)} IS NULL`
  )

  /* 成员关系：先读原来的，再把差异补上 —— 全删全加会把没动的也重写一遍 */
  const want = new Set(data.memberOf ?? [])
  const have = new Set<string>()
  try {
    const cur = await rows(
      sessionId,
      `select p.rolname as parent
         from pg_auth_members m
         join pg_roles a on a.oid = m.member
         join pg_roles p on p.oid = m.roleid
        where a.rolname = ${quoteLiteral(name)}`
    )
    for (const row of cur) have.add(str(row.parent))
  } catch {
    // 读不到就整份重建，反正 GRANT / REVOKE 都是幂等的
    if (original) {
      try {
        const old = await rows(
          sessionId,
          `select p.rolname as parent
             from pg_auth_members m
             join pg_roles a on a.oid = m.member
             join pg_roles p on p.oid = m.roleid
            where a.rolname = ${quoteLiteral(original)}`
        )
        for (const row of old) have.add(str(row.parent))
      } catch {
        /* ignore */
      }
    }
  }

  for (const p of want) {
    if (p === name) continue
    if (!have.has(p)) await exec(sessionId, `GRANT ${q(p)} TO ${q(name)}`)
  }
  for (const p of have) {
    if (!want.has(p)) await exec(sessionId, `REVOKE ${q(p)} FROM ${q(name)}`)
  }
}

async function saveMy(
  sessionId: string,
  data: RoleInput,
  original: string | undefined
): Promise<void> {
  const ql = (s: string): string => quoteLiteral(s)
  const name = (data.name || '').trim()
  if (!name) throw new Error('用户名不能为空')
  const host = (data.host || '%').trim() || '%'
  const account = `${ql(name)}@${ql(host)}`

  if (!original) {
    if (!data.password) throw new Error('新建账号必须给一个密码')
    await exec(sessionId, `CREATE USER ${account} IDENTIFIED BY ${ql(data.password)}`)
  } else {
    /*
     * original 是「用户名@主机」的完整 key：MySQL 里换掉其中任何一段都等于换了
     * 一个账号（授权跟着旧账号走）。RENAME USER 会把授权一起搬走，但这里宁可
     * 让用户显式"新建 + 删除"，也不要半个账号留在那儿。
     */
    const at = original.lastIndexOf('@')
    const oldName = at > 0 ? original.slice(0, at) : original
    const oldHost = at > 0 ? original.slice(at + 1) : '%'
    if (oldName !== name || oldHost !== host) {
      throw new Error('MySQL 账号改名或换主机等于换一个账号：请新建一个，再删掉旧的')
    }
    const oldAccount = `${ql(oldName)}@${ql(oldHost)}`
    if (data.password) {
      await exec(sessionId, `ALTER USER ${oldAccount} IDENTIFIED BY ${ql(data.password)}`)
    }
    // 连接上限 / 锁定这两项在 5.7 与 8.0 语法不同，能成就成，不成不打断
    try {
      await exec(
        sessionId,
        `ALTER USER ${oldAccount} WITH MAX_USER_CONNECTIONS ${Math.trunc(data.connectionLimit || 0)}`
      )
    } catch {
      /* 老版本不支持 WITH，跳过 */
    }
    try {
      await exec(sessionId, `ALTER USER ${oldAccount} ACCOUNT ${data.locked ? 'LOCK' : 'UNLOCK'}`)
    } catch {
      /* 同上 */
    }
    if (data.superuser) {
      await exec(sessionId, `GRANT SUPER ON *.* TO ${oldAccount}`)
    } else {
      try {
        await exec(sessionId, `REVOKE SUPER ON *.* FROM ${oldAccount}`)
      } catch {
        /* 本来就没有也会走这里（REVOKE 对不存在的授权报错） */
      }
    }
    if (data.createDb) {
      await exec(sessionId, `GRANT CREATE ON *.* TO ${oldAccount}`)
    } else {
      try {
        await exec(sessionId, `REVOKE CREATE ON *.* FROM ${oldAccount}`)
      } catch {
        /* ignore */
      }
    }
  }
}

export async function dropRole(sessionId: string, role: string): Promise<void> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (!role) throw new Error('没有选角色')
  if ((k === 'postgres' || k === 'kingbase') && role.startsWith('pg_')) {
    throw new Error('pg_ 开头的系统角色不能删除')
  }
  if (k === 'dm') throw new Error('达梦的用户这里只做查看')

  if (isMysqlLike(k)) {
    /*
     * MySQL / MariaDB 的账号名和主机是一对，前端把 host 拼在名字后面传进来
     * （列表里显示成 user@host，删除时按最后那个 @ 拆回去）。
     */
    const at = role.lastIndexOf('@')
    const user = at > 0 ? role.slice(0, at) : role
    const host = at > 0 ? role.slice(at + 1) : '%'
    await exec(sessionId, `DROP USER ${quoteLiteral(user)}@${quoteLiteral(host)}`)
    return
  }
  await exec(sessionId, `DROP ROLE ${quoteIdent(k, role)}`)
}
