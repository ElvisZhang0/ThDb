import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { MYSQL_LIKE } from '../types'
import { MongoDriver } from './drivers/mongodb'
import { ElasticsearchDriver } from './drivers/elasticsearch'
import type {
  ByteValueRequest,
  ByteValueResult,
  Cell,
  CellUpdate,
  ColumnDef,
  ColumnPicks,
  ConnectionConfig,
  DatabaseInfo,
  DatabaseOptions,
  DbKind,
  DbMonitorRequest,
  DbSchema,
  DdlOp,
  DropObjectOp,
  DumpRequest,
  FindInDbRequest,
  DumpResult,
  CsvExportResult,
  XlsxExportResult,
  ExecuteResult,
  ExtensionList,
  ForeignKeyInfo,
  GeomValueRequest,
  GeomValueResult,
  GeomSridOption,
  ImportRequest,
  ImportResult,
  QueryResult,
  RelationAccess,
  RenameTarget,
  RedisKeyPage,
  RedisKvPage,
  RedisValue,
  RedisWriteOp,
  RowChangeResult,
  RowChanges,
  ShpExportResult,
  RowDelete,
  RowInsert,
  DocPage,
  DocStats,
  MongoDocQuery,
  MongoIndexInfo,
  MongoIoRequest,
  MongoIoResult,
  MongoUserInfo,
  MongoUserOp,
  MongoCollectionGrant,
  MongoWriteOp,
  EsDocWrite,
  EsApiQuery,
  EsApiResult,
  EsFieldInfo,
  EsIndexInfo,
  EsIndexOp,
  EsQuery,
  EsSearchResult,
  EsVersion,
  SchemaInfo,
  SessionInfo,
  SourceBody,
  SourceTarget,
  TableConstraintDef,
  TableDumpRequest,
  TableImportResult,
  TableIndexDef,
  TableIoRequest,
  TableObjects,
  TableStats,
  TableOptionsDef,
  TableSqlDef,
  UserInfo,
  FilegroupInfo,
  TablespaceFileSpec,
  UserQuotaSpec,
  ObjectPrivSpec
} from '../types'
import { createDriver, type DbDriver } from './drivers'
import { openTunnel, applyTunnel, type Tunnel } from './ssh-tunnel'
import { RedisDriver } from './drivers/redis'
import { dumpDatabase as dumpSchema } from './dump'
import {
  exportTableCsv as csvExportImpl,
  exportTableXlsx as xlsxExportImpl,
  exportTableShp as shpExportImpl,
  importTableCsv as csvImportImpl,
  importTableXlsx as xlsxImportImpl,
  importTableShp as shpImportImpl,
  type TableIoContext
} from './table-io'
import { explainError, nowMs, quoteIdent, quoteLiteral, splitStatements } from './drivers/shared'
import { isCancelled, type IoReporter } from './io-task'
import { packDump } from './archive'
import { monitorDatabase as monitorDriver } from './db-monitor'
import { checkGeometry, exportGeojson, spatialIndexes, transformSql } from './spatial-tools'

/**
 * 一条会话上的"一次只跑一条语句"闸门。
 *
 * pg 的 Client 同一时刻只能有一条语句在飞。并发调 `client.query()` 会走它内部的
 * 兼容排队，并在控制台甩一句
 * `Calling client.query() when the client is already executing a query is deprecated`
 * —— 到 pg@9 这就直接是错误了。
 *
 * 界面上撞上这件事很容易：展开一个模式要同时读表 / 视图 / 函数 / 序列 / 类型 / 触发器，
 * 两个标签同时翻页，或者一边跑查询一边刷新树。所以顺序不能寄望于驱动内部，
 * 得在这里明确排。
 *
 * 但**光排队还不够**：事务里的 begin / update / commit 必须连着走，
 * 中间插进一条别人的语句，那条语句就被卷进同一个事务里了，回滚时一起消失。
 * 所以闸门分两档：默认单条语句排队，`exclusive()` 整段独占。
 */
interface Gate {
  /** 队尾。新任务挂在它后面，而不是看谁先到 */
  tail: Promise<void>
}

interface Session {
  /** 排过队的外壳，业务代码都走它 —— 忘掉这件事也不会并发打库 */
  driver: DbDriver
  /** 真驱动。只在 exclusive() 的回调里用，否则会排到自己后面 */
  raw: DbDriver
  gate: Gate
  info: SessionInfo
  /** 当前活跃库，界面标题栏显示用 */
  database?: string
  /** SSH 隧道：断开会话时要一并关掉本地监听 + 跳板机连接 */
  tunnel?: { close: () => Promise<void> }
}

/**
 * 给驱动套一层排队。
 *
 * `close` / `cancel` 不排队：点「断开」「取消」时那条语句可能正飞着，
 * 排队等于让取消永远等不到执行（PG 的 cancel 走独立连接，本来就该立刻发）。
 */
function gatedDriver(raw: DbDriver, gate: Gate): DbDriver {
  return new Proxy(raw, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (typeof v !== 'function') return v
      const name = String(prop)
      if (name === 'close' || name === 'cancel') return v.bind(target)
      return (...args: unknown[]) =>
        enqueue(gate, () => (v as (...a: unknown[]) => Promise<unknown>).apply(target, args))
    }
  })
}

function createGate(): Gate {
  return { tail: Promise.resolve() }
}

/** 排到队尾。前一条失败不能把后面整队卡死，所以失败也放行 */
function enqueue<T>(gate: Gate, fn: () => Promise<T>): Promise<T> {
  const run = gate.tail.then(fn, fn)
  gate.tail = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/**
 * 独占一段逻辑：这条连接上从 now 到回调返回，不会被别的请求插进来。
 *
 * 回调收到的是真驱动，事务、多语句脚本、批量 DDL 都从这里发。
 * 回调用它自己的 `d`，**不要**回头再拿 `need(id).driver` —— 那是排队的外壳，
 * 在独占段里调它等于排到自己后面，直接死锁。
 */
export async function exclusive<T>(
  sessionId: string,
  fn: (d: DbDriver) => Promise<T>
): Promise<T> {
  const s = need(sessionId)
  return enqueue(s.gate, () => fn(s.raw))
}

const sessions = new Map<string, Session>()

/**
 * 函数清单缓存，key = `会话ID::库名`。
 *
 * 不做 TTL：一次查询在 3000 行量级、几十毫秒，但编辑器每次聚焦都查一遍没必要。
 * 用户新建了自定义函数后想立刻看到，重连一次即可（重连换 sessionId，缓存自然失效）。
 * 切库会换 key，所以不会把 A 库的函数补到 B 库里。
 */
const fnCache = new Map<string, string[]>()

/** 整库结构快照缓存，key 同 fnCache。切库换 key，不会把 A 库的字段补到 B 库 */
const structCache = new Map<string, DbSchema>()

/** 未抛错的连接过程：连上就返回版本串，连不上把错误翻译成人话再抛 */
export async function testConnection(cfg: ConnectionConfig): Promise<string> {
  let tunnel: Tunnel | null = null
  try {
    tunnel = await openTunnel(cfg)
    const driver = createDriver(applyTunnel(cfg, tunnel))
    try {
      return await driver.connect()
    } finally {
      await driver.close().catch(() => undefined)
    }
  } catch (err) {
    throw new Error(explainError(err))
  } finally {
    await tunnel?.close().catch(() => undefined)
  }
}

export async function openSession(cfg: ConnectionConfig): Promise<SessionInfo> {
  let tunnel: Tunnel | null = null
  let driver: DbDriver
  let version: string
  try {
    tunnel = await openTunnel(cfg)
    driver = createDriver(applyTunnel(cfg, tunnel))
    version = await driver.connect()
  } catch (err) {
    // 连接失败时 driver 内部可能已经建了半个连接池，隧道也要一起收掉
    await tunnel?.close().catch(() => undefined)
    throw new Error(explainError(err))
  }

  const info: SessionInfo = {
    sessionId: randomUUID(),
    connectionId: cfg.id,
    serverVersion: version,
    connectedAt: Date.now()
  }
  const gate = createGate()
  sessions.set(info.sessionId, {
    driver: gatedDriver(driver, gate),
    raw: driver,
    gate,
    info,
    database: cfg.database,
    tunnel
  } as Session)
  return info
}

export async function closeSession(sessionId: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s) return
  sessions.delete(sessionId)
  for (const key of fnCache.keys()) {
    if (key.startsWith(`${sessionId}::`)) fnCache.delete(key)
  }
  for (const key of structCache.keys()) {
    if (key.startsWith(`${sessionId}::`)) structCache.delete(key)
  }
  await s.driver.close().catch(() => undefined)
  await s.tunnel?.close().catch(() => undefined)
}

export async function closeAll(): Promise<void> {
  const all = [...sessions.values()]
  sessions.clear()
  fnCache.clear()
  structCache.clear()
  await Promise.all(
    all.map(async (s) => {
      await s.driver.close().catch(() => undefined)
      await s.tunnel?.close().catch(() => undefined)
    })
  )
}

function need(sessionId: string): Session {
  const s = sessions.get(sessionId)
  if (!s) throw new Error('会话已断开，请重新连接')
  return s
}

export function sessionDriver(sessionId: string): DbDriver {
  return need(sessionId).driver
}

export function sessionDatabase(sessionId: string): string | undefined {
  return sessions.get(sessionId)?.database
}

export async function useDatabase(sessionId: string, database: string): Promise<boolean> {
  const s = need(sessionId)
  const ok = await s.driver.useDatabase(database)
  if (ok) s.database = database
  return ok
}

/**
 * 切当前模式。
 * 驱动没实现（MySQL —— 库即模式）就直接 false，界面据此禁用那个下拉，
 * 而不是给一个点了没反应的控件。
 */
export async function useSchema(sessionId: string, schema: string): Promise<boolean> {
  const s = need(sessionId)
  if (!s.driver.useSchema) return false
  return s.driver.useSchema(schema)
}

/* ---------------------------------------------------------------- 函数清单 */

/**
 * PostgreSQL / 金仓取函数的语句。
 *
 * **不过滤**：`pg_proc` 里有什么就给什么，库里装了的、扩展带进来的、
 * 甚至是 `date_out` / `RI_FKey_cascade_del` 这种引擎内部函数 —— 全部进候选。
 *
 * 之前试过按"人会不会手写"筛掉六类（运算符实现、类型 I/O、trigger 返回值、
 * 索引支撑函数……），能砍到 1900 条，但代价是**用户想调什么、候选里没有，
 * 还得自己去翻文档**。补全的价值在于"这个库到底有什么"，不在于替用户
 * 判断什么"值得写"：筛掉的那些同样是合法可调用的函数，筛错一个就是一个坑。
 *
 * `distinct` 保留 —— 同名函数有重载（`date_trunc(text, timestamp)` 等几十个），
 * 去重后每个名字只出一条候选，这不是过滤。
 */
const PG_FUNCTION_SQL = `select distinct p.proname as name from pg_catalog.pg_proc p order by 1`

/**
 * 「当前库能用的函数」从哪查 —— 每库给一串候选，**按顺序试，第一条查到东西就用**。
 *
 * 为什么不维护静态函数表：函数集跟版本、扩展、当前库里装了什么全有关，
 * 写死的表必然会漏（而且一漏就漏掉最常用的那个）。系统表是运行时真相。
 *
 * 各家的情况：
 *   PG / 金仓 —— `pg_proc` 全表，一条 where 都不加。内置函数、用户函数、扩展带进来的、
 *               引擎内部那批（`date_out` / `RI_FKey_*`）全在里面；一个库就是一套
 *               `pg_proc`，所以切换库候选会跟着变，正是我们要的。
 *   MySQL     —— 内置函数不进 `information_schema`，唯一能翻到的是 `mysql.help_topic`
 *               （安装时由 `fill_help_tables.sql` 灌入）。如果这台机器没灌 help 表，
 *               退回 `INFORMATION_SCHEMA.ROUTINES`，只能拿到用户存储函数。
 *   达梦      —— `ALL_OBJECTS` 里 `OBJECT_TYPE='FUNCTION'` 覆盖面最广；
 *               拿不到再试 `SYS.SYSFUNCS`。达梦各版本系统视图差异大，串起来试最稳。
 */
/** MySQL / MariaDB 共用：这两家的 mysql.help_topic、information_schema.routines 是同一套 */
const MYSQL_FN_SQL = [
  `select distinct t.name as name
       from mysql.help_topic t
       join mysql.help_category c on c.help_category_id = t.help_category_id
      where c.name like '%Functions%'
        and t.name regexp '^[A-Za-z_][A-Za-z0-9_]*$'
      order by 1`,
  `select distinct routine_name as name
       from information_schema.routines
      where routine_type = 'FUNCTION'
      order by 1`
]

const FUNCTION_SQL: Record<DbKind, string[]> = {
  postgres: [`${PG_FUNCTION_SQL}`],
  kingbase: [
    `${PG_FUNCTION_SQL}`,
    `select distinct routine_name as name from information_schema.routines order by 1`
  ],
  mysql: MYSQL_FN_SQL,
  // MariaDB 与 MySQL 同一套字典视图，照搬即可
  mariadb: MYSQL_FN_SQL,
  dm: [
    `select distinct object_name as name from all_objects where object_type = 'FUNCTION' order by 1`,
    `select distinct name as name from sys.sysfuncs order by 1`,
    `select distinct routine_name as name from information_schema.routines order by 1`
  ],
  // SQL Server / Oracle 走 information_schema / ALL_OBJECTS，能查到就补候选
  mssql: [`select distinct routine_name as name from information_schema.routines order by 1`],
  oracle: [
    `select distinct object_name as name from all_objects where object_type = 'FUNCTION' order by 1`
  ],
  // Redis 没有函数这回事，编辑器里也用不上候选；MongoDB / ES 也没有 SQL 函数
  redis: [],
  mongodb: [],
  elasticsearch: []
}

/** 单条查询最多取这么多函数名。PG 15 的 pg_catalog 约 3 千，留足余量 */
const FN_LIMIT = 20000

/**
 * 取当前库可用的函数名。
 *
 * 失败不抛错 —— 这是补全的辅助数据，取不到就只是候选里少一截，
 * 不该把编辑器打成一片红。真正的错误留在主进程日志里。
 */
export async function listFunctions(sessionId: string): Promise<string[]> {
  const s = need(sessionId)
  const key = `${sessionId}::${s.database ?? ''}`
  const hit = fnCache.get(key)
  if (hit) return hit

  for (const sql of FUNCTION_SQL[s.driver.kind] ?? []) {
    try {
      const r = await s.driver.query(sql, FN_LIMIT)
      const names = [
        ...new Set(r.rows.map((row) => String(row[0] ?? '').trim()).filter(Boolean))
      ]
      if (!names.length) continue // 这张视图在版本里是空的，换下一句
      fnCache.set(key, names)
      return names
    } catch (err) {
      console.error('[thdb] 取函数清单失败，换下一种查法：', rawErrorText(err))
    }
  }

  fnCache.set(key, [])
  return []
}

/* ---------------------------------------------------------------- 库结构快照 */

/**
 * 整库「schema → 表 → 列」的取数语句，同样是按顺序试、第一条有结果就用。
 *
 * 为什么一次拉全库而不是按需查某张表：补全要在任意位置知道任意表的字段，
 * 用户敲 `where na` 的时候没法停下来先问你"你要查哪张表的 name"。
 * 所以只能连上就铺一次，缓存起来反复用。
 *
 * 系统 schema 都排除了 —— `pg_catalog` / `information_schema` / `mysql` 里的表
 * 用户几乎不会手写，留着只会把候选列表冲垮。
 */
/** MySQL / MariaDB 共用：`information_schema.columns` 口径一致 */
const MYSQL_STRUCT_SQL = [
  `select table_schema as sch, table_name as tbl, column_name as col
       from information_schema.columns
      where table_schema not in ('mysql','information_schema','performance_schema','sys')
      order by 1, 2, ordinal_position`
]

const STRUCTURE_SQL: Record<DbKind, string[]> = {
  postgres: [
    `select n.nspname as sch, c.relname as tbl, a.attname as col
       from pg_catalog.pg_attribute a
       join pg_catalog.pg_class c on c.oid = a.attrelid
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where a.attnum > 0
        and not a.attisdropped
        and c.relkind in ('r','v','m','p','f')
        and n.nspname not in ('pg_catalog','information_schema')
        and n.nspname not like 'pg\\_toast%'
        and n.nspname not like 'pg\\_temp%'
      order by 1, 2, a.attnum`
  ],
  kingbase: [
    `select n.nspname as sch, c.relname as tbl, a.attname as col
       from pg_catalog.pg_attribute a
       join pg_catalog.pg_class c on c.oid = a.attrelid
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where a.attnum > 0
        and not a.attisdropped
        and c.relkind in ('r','v','m','p','f')
        and n.nspname not in ('pg_catalog','information_schema')
        and n.nspname not like 'pg\\_toast%'
        and n.nspname not like 'pg\\_temp%'
      order by 1, 2, a.attnum`,
    `select table_schema as sch, table_name as tbl, column_name as col
       from information_schema.columns
      where table_schema not in ('sys','information_schema')
      order by 1, 2, ordinal_position`
  ],
  mysql: MYSQL_STRUCT_SQL,
  // MariaDB 的 information_schema.columns 与 MySQL 完全一致
  mariadb: MYSQL_STRUCT_SQL,
  dm: [
    `select owner as sch, table_name as tbl, column_name as col
       from all_tab_columns
      where owner not in ('SYS','SYSDBA','SYSAUDITOR','SYSSSO','CTISYS')
      order by 1, 2, column_id`,
    `select owner as sch, table_name as tbl, column_name as col
       from sys.all_tab_columns
      order by 1, 2, column_id`
  ],
  mssql: [
    `select table_schema as sch, table_name as tbl, column_name as col
       from information_schema.columns
      order by 1, 2, ordinal_position`
  ],
  oracle: [
    `select owner as sch, table_name as tbl, column_name as col
       from all_tab_columns
      where owner not in ('SYS','SYSTEM','SYSAUX','OUTLN')
      order by 1, 2, column_id`
  ],
  // Redis 的"结构"是 key，没法提前铺出来（几百万条），补全只给命令关键字；
  // MongoDB / ES 的结构是文档字段，schema-less，也没有 SQL 补全可铺
  redis: [],
  mongodb: [],
  elasticsearch: []
}

/** 一次最多铺多少条「表.列」。20 万条 ≈ 几千张表的量级，够用又不至于卡住 IPC */
const STRUCT_LIMIT = 200000

/**
 * 取整库结构快照。
 *
 * 返回的对象可能有上万条「表.列」，IPC 序列化要几百毫秒 —— 所以只在
 * 连接建立 / 切换库时各跑一次，之后走缓存。失败返回 `{}`，让补全退化成
 * 只有关键字和函数，不影响写 SQL。
 */
export async function listStructure(sessionId: string): Promise<DbSchema> {
  const s = need(sessionId)
  const key = `${sessionId}::${s.database ?? ''}`
  const hit = structCache.get(key)
  if (hit) return hit

  for (const sql of STRUCTURE_SQL[s.driver.kind] ?? []) {
    try {
      const r = await s.driver.query(sql, STRUCT_LIMIT)
      const out: DbSchema = {}
      for (const row of r.rows) {
        const sch = String(row[0] ?? '').trim()
        const tbl = String(row[1] ?? '').trim()
        const col = String(row[2] ?? '').trim()
        if (!sch || !tbl || !col) continue
        // 列已经按定义顺序排好（attnum / ordinal_position / column_id），
        // 这里直接 push，不做排序，保持建表时的字段顺序
        const tables = (out[sch] ??= {})
        ;(tables[tbl] ??= []).push(col)
      }
      if (!Object.keys(out).length) continue
      structCache.set(key, out)
      return out
    } catch (err) {
      console.error('[thdb] 取库结构失败，换下一种查法：', rawErrorText(err))
    }
  }

  structCache.set(key, {})
  return {}
}

/* ------------------------------------------------------------------ 重命名 */

/**
 * 生成重命名语句。
 *
 * 四家的支持面不一样，这里如实体现，而不是硬编一条"看起来通用"的 SQL：
 *   PG / 金仓：库、模式、表（含视图 / 物化视图）都能改
 *   MySQL    ：只能改表。库名被账号权限和复制配置绑死，也没有独立的模式层
 *   达梦      ：模式和表能改，库是实例级对象，改不了
 */
function renameSql(kind: DbKind, t: RenameTarget): string {
  const q = (n: string) => quoteIdent(kind, n)

  if (MYSQL_LIKE.has(kind)) {
    if (t.kind === 'database') {
      throw new Error(
        'MySQL 不支持重命名数据库：库名被账号权限和复制配置绑定，只能新建库后逐表迁移'
      )
    }
    if (t.kind === 'schema') {
      throw new Error('MySQL 没有独立的模式层（库即模式），请直接对数据库操作')
    }
    return `RENAME TABLE ${q(t.database!)}.${q(t.oldName)} TO ${q(t.database!)}.${q(t.newName)}`
  }

  if (t.kind === 'database') {
    if (kind === 'dm') throw new Error('达梦不支持重命名数据库：库是实例级对象')
    if (kind === 'oracle') throw new Error('Oracle 不支持在线改名数据库，请用 DBCA 重建')
    // SQL Server 用 MODIFY NAME，没有 RENAME TO 这套
    if (kind === 'mssql') return `ALTER DATABASE ${q(t.oldName)} MODIFY NAME = ${q(t.newName)}`
    return `ALTER DATABASE ${q(t.oldName)} RENAME TO ${q(t.newName)}`
  }

  if (t.kind === 'schema') {
    if (kind === 'mssql') {
      throw new Error('SQL Server 没有单条改模式名的语法，请新建模式后迁移对象')
    }
    /*
     * Oracle 的 schema 即用户，但 Oracle 压根没有"重命名用户"的语法
     * （RENAME 只作用于表 / 视图这类 schema 内对象，写成 RENAME USER 会 ORA-00900）。
     * 与其发一条注定失败的语句，不如把代价讲清楚：新建用户 + 迁移对象。
     */
    if (kind === 'oracle') {
      throw new Error(
        'Oracle 不支持重命名用户（schema）：请新建一个用户，再把对象逐个 ALTER … RENAME 或导出后重新导入'
      )
    }
    return `ALTER SCHEMA ${q(t.oldName)} RENAME TO ${q(t.newName)}`
  }

  // 表：视图和物化视图要用各自的 ALTER 动词，否则 PG 直接报 "... is not a table"
  const owner = t.schema ? `${q(t.schema)}.` : ''
  if (kind === 'mssql') {
    // SQL Server 统一走 sp_rename，对象名与新名都是字符串字面量
    return `EXEC sp_rename N${quoteLiteral(`${owner}${q(t.oldName)}`)}, N${quoteLiteral(t.newName)}`
  }
  if (kind === 'oracle') {
    // Oracle 的 ALTER TABLE/VIEW/MATERIALIZED VIEW … RENAME TO 支持带模式名
    const verb =
      t.relKind === 'view' ? 'VIEW' : t.relKind === 'matview' ? 'MATERIALIZED VIEW' : 'TABLE'
    return `ALTER ${verb} ${owner}${q(t.oldName)} RENAME TO ${q(t.newName)}`
  }
  const verb =
    t.relKind === 'view' ? 'VIEW' : t.relKind === 'matview' ? 'MATERIALIZED VIEW' : 'TABLE'
  return `ALTER ${verb} ${owner}${q(t.oldName)} RENAME TO ${q(t.newName)}`
}

export async function renameObject(sessionId: string, target: RenameTarget): Promise<void> {
  const s = need(sessionId)
  const newName = target.newName.trim()
  if (!newName) throw new Error('新名称不能为空')
  if (newName === target.oldName) return

  const sql = renameSql(s.driver.kind, { ...target, newName })

  try {
    // PG 系的表 / 模式可能不在当前活跃库里，得去目标库自己的连接上执行
    if (s.driver.queryIn && target.database && target.kind !== 'database') {
      await s.driver.queryIn(target.database, sql)
      return
    }
    // ALTER DATABASE 必须在别的库上发：PG 不允许重命名当前连接的库
    if (target.kind === 'database' && s.database && target.oldName === s.database) {
      throw new Error('不能重命名当前正在连接的数据库：先切到别的库，再回来改它')
    }
    await s.driver.query(sql, 0)
  } catch (err) {
    throw new Error(explainError(err))
  }
}

/**
 * 删除函数 / 过程 / 包 / 事件 / 序列 / 类型 / 触发器 / 同义词。
 *
 * 这里没有走 buildDdl：PG 的函数要带参数签名、触发器要带 ON <table>，
 * 两者都得先查字典才能拼出能跑的 DROP。同步的 DDL 构造器拿不到这些信息，
 * 所以删非表对象单独走一条异步通道 —— 前端的确认提示和失败反馈跟删表一样。
 */
export async function dropObject(sessionId: string, op: DropObjectOp): Promise<void> {
  const s = need(sessionId)
  const kind = s.driver.kind
  if (kind === 'redis' || kind === 'mongodb') {
    throw new Error('这个数据库没有这类对象')
  }
  const q = (n: string) => quoteIdent(kind, n)
  const full = `${q(op.schema)}.${q(op.name)}`
  const sql: string[] = []
  /** 读字典时尽量落到目标库，PG 一个连接可以挂多个库 */
  const meta = async (text: string): Promise<unknown[][]> => {
    const res: QueryResult | void =
      s.driver.queryIn && op.database
        ? await s.driver.queryIn(op.database, text)
        : await s.driver.query(text, 500)
    return res?.rows ?? []
  }

  if (MYSQL_LIKE.has(kind)) {
    const db = op.database ?? op.schema
    const obj = `\`${db.replace(/`/g, '``')}\`.\`${op.name.replace(/`/g, '``')}\``
    const verb =
      op.objectKind === 'function'
        ? 'FUNCTION'
        : op.objectKind === 'procedure'
          ? 'PROCEDURE'
          : op.objectKind === 'event'
            ? 'EVENT'
            : op.objectKind === 'trigger'
              ? 'TRIGGER'
              : // MariaDB 的序列是 ENGINE=SEQUENCE 的表，MySQL 8 没有这个对象
                op.objectKind === 'sequence' && kind === 'mariadb'
                ? 'SEQUENCE'
                : ''
    if (!verb) throw new Error('这个数据库没有这类对象')
    sql.push(`DROP ${verb} IF EXISTS ${obj}`)
  } else if (kind === 'postgres' || kind === 'kingbase') {
    if (op.objectKind === 'trigger') {
      const found = await meta(
        `select c.relname as tbl
           from pg_trigger t
           join pg_class c on c.oid = t.tgrelid
           join pg_namespace n on n.oid = c.relnamespace
          where not t.tgisinternal and n.nspname = ${quoteLiteral(op.schema)}
            and t.tgname = ${quoteLiteral(op.name)}`
      )
      if (!found.length) throw new Error(`找不到触发器 ${op.schema}.${op.name}`)
      sql.push(`DROP TRIGGER ${q(op.name)} ON ${q(op.schema)}.${q(strCell(found[0][0]))}`)
    } else if (op.objectKind === 'function') {
      // PG 的函数可以同名重载：签名必须按库里的原样带出来，不能省括号
      const found = await meta(
        `select pg_get_function_identity_arguments(p.oid) as args
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where p.proname = ${quoteLiteral(op.name)} and n.nspname = ${quoteLiteral(op.schema)}`
      )
      if (!found.length) throw new Error(`找不到函数 ${op.schema}.${op.name}`)
      for (const r of found) {
        sql.push(`DROP FUNCTION ${full}(${strCell(r[0])})`)
      }
    } else {
      const verb =
        op.objectKind === 'sequence'
          ? 'SEQUENCE'
          : op.objectKind === 'type'
            ? 'TYPE'
            : op.objectKind === 'synonym'
              ? 'SYNONYM'
              : op.objectKind === 'procedure'
                ? 'PROCEDURE'
                : ''
      if (!verb) throw new Error('这个数据库没有这类对象')
      sql.push(`DROP ${verb} ${full}`)
    }
  } else {
    const verb =
      op.objectKind === 'sequence'
        ? 'SEQUENCE'
        : op.objectKind === 'type'
          ? 'TYPE'
          : op.objectKind === 'trigger'
            ? 'TRIGGER'
            : op.objectKind === 'synonym'
              ? 'SYNONYM'
              : op.objectKind === 'package'
                ? 'PACKAGE'
                : op.objectKind === 'procedure'
                  ? 'PROCEDURE'
                  : op.objectKind === 'function'
                    ? 'FUNCTION'
                    : ''
    if (!verb) throw new Error('这个数据库没有这类对象')
    sql.push(`DROP ${verb} ${full}`)
  }

  try {
    for (const one of sql) await s.driver.query(one, 0)
  } catch (err) {
    throw new Error(explainError(err))
  }
}

function strCell(v: unknown): string {
  return v === null || v === undefined ? '' : String(v)
}

/* ---------------------------------------------------------------- 结构维护 */

/**
 * Oracle 的类型别名 → 原生类型，保留 (长度/精度) 参数。
 *
 * 设计器的类型列是通用的（varchar / int / text …），不少写法在 Oracle 里要么
 * 已废弃、要么只是兼容别名（12c 起 varchar 仍是 VARCHAR2 的同义词，但官方建议用
 * VARCHAR2）。这里做一层常见映射，让从 MySQL/PG 搬过来的类型也能直接建表；
 * 用户手输的其它类型（含已经是 VARCHAR2 / NUMBER 的）原样返回，不做猜测。
 */
function oracleType(t: string): string {
  // 拆成「基础类型名 + 可选的括号参数」：varchar(50) → ['varchar', '(50)']
  const m = /^([a-z0-9_ ]+?)(\s*\([^)]*\))?$/i.exec(t)
  if (!m) return t
  const base = m[1].trim().toLowerCase()
  const tail = m[2] ?? ''
  const map: Record<string, string> = {
    varchar: 'VARCHAR2',
    'character varying': 'VARCHAR2',
    int: 'NUMBER',
    integer: 'NUMBER',
    smallint: 'NUMBER',
    bigint: 'NUMBER',
    serial: 'NUMBER',
    bigserial: 'NUMBER',
    numeric: 'NUMBER',
    decimal: 'NUMBER',
    real: 'NUMBER',
    'double precision': 'NUMBER',
    float: 'NUMBER',
    bool: 'NUMBER(1)',
    boolean: 'NUMBER(1)',
    text: 'CLOB',
    longtext: 'CLOB',
    mediumtext: 'CLOB',
    blob: 'BLOB',
    bytea: 'BLOB',
    datetime: 'DATE',
    json: 'CLOB',
    jsonb: 'CLOB',
    uuid: 'VARCHAR2(36)'
  }
  return map[base] ? map[base] + tail : t
}

/**
 * 列类型那一整段：`varchar(50) COLLATE "C"`。
 *
 * 虚拟类型优先 —— 对应 Navicat 字段属性区的「Virtual Type」/Type 下拉里的
 * `(Type)`：选了域、枚举、自定义类型，就用它代替类型列里的原名。
 * 达梦 / Oracle 没有 PG 那种 COLLATE 子句写法，直接给类型。
 */
function typeSql(kind: DbKind, c: ColumnDef): string {
  const raw = c.virtualType?.trim() || c.type.trim() || 'text'
  // BINARY 属性就是 `COLLATE xxx_bin` 的另一种写法，两者同时出现 MySQL 会
  // 直接报 "COLLATION 'x' is not valid for CHARACTER SET 'binary'" 之类
  if (MYSQL_LIKE.has(kind) && c.binary) return `${raw} BINARY`
  const t = kind === 'oracle' ? oracleType(raw) : raw
  const coll = c.collation?.trim()
  if (!coll || kind === 'dm' || kind === 'oracle') return t
  return `${t} COLLATE ${quoteIdent(kind, coll)}`
}

/** 单列定义 → 列片段。建表和加列的措辞基本一致，合成一处 */
/**
 * Oracle 的类型原文里要带上字段属性区的「单位」：VARCHAR2(n BYTE|CHAR)。
 * 只作用于字符 / 二进制类型，且只往最后一对括号里塞 —— 别动 NUMBER(p,s)。
 * ALTER ... MODIFY 和 CREATE TABLE 共用这一份，读回来才能和界面一致。
 */
function oracleTypeSql(c: ColumnDef): string {
  let type = typeSql('oracle', c)
  const unit = (c.unit ?? '').trim().toUpperCase()
  if (
    (unit === 'BYTE' || unit === 'CHAR') &&
    /(^|[^A-Z])(VARCHAR2?|NVARCHAR2|CHAR|NCHAR|RAW)\s*\(/i.test(type)
  ) {
    type = type.replace(/\(([^()]*)\)\s*$/, (_m, inner: string) => `(${inner.trim()} ${unit})`)
  }
  return type
}

function columnSql(kind: DbKind, c: ColumnDef): string {
  const q = (n: string) => quoteIdent(kind, n)
  const parts: string[] = [q(c.name), kind === 'oracle' ? oracleTypeSql(c) : typeSql(kind, c)]
  // Oracle 的「不可见」跟在类型后面；SELECT * 看不到它，显式列名仍可读写。
  if (kind === 'oracle' && c.invisible) parts.push('INVISIBLE')

  /*
   * 生成列（MySQL 的 Generated Column，Navicat 字段页那个「Virtual」勾）。
   *
   * 它跟普通列的规则不一样：**不能有 DEFAULT、不能 AUTO_INCREMENT**，值只能由
   * 表达式算出来，写反了服务端会报 "This column cannot have a default value"。
   * 所以这一支要抢在自增 / 默认值前面，并且直接 return —— 后面的主键、注释
   * 之外的那些属性对它没意义。
   *
   * VIRTUAL / STORED 必须显式写：不写时默认是 VIRTUAL，但 VIRTUAL 列不能建
   * 索引前缀、也不能被外键引用，用户勾了"存储"却掉成 VIRTUAL 是很难查的坑。
   */
  if (MYSQL_LIKE.has(kind) && c.generated !== undefined) {
    const expr = c.generated.trim()
    if (!expr) throw new Error(`字段「${c.name}」是生成列，但表达式是空的`)
    parts.push(`GENERATED ALWAYS AS (${expr})`, c.generatedStored ? 'STORED' : 'VIRTUAL')
    if (c.nullable === false) parts.push('NOT NULL')
    if (c.primaryKey) parts.push('PRIMARY KEY')
    if (c.comment?.trim()) parts.push(`COMMENT ${quoteLiteral(c.comment.trim())}`)
    return parts.join(' ')
  }

  /*
   * 自增的写法各家不同，且都紧跟类型：
   * · 达梦 / SQL Server：IDENTITY(种子, 步长)；
   * · PG / 金仓 / Oracle(12c+)：SQL 标准 `GENERATED BY DEFAULT AS IDENTITY`。
   *   BY DEFAULT 而不是 ALWAYS —— 迁移数据时常常要显式写进主键值，ALWAYS 会
   *   让那句 INSERT 报 "cannot insert a non-DEFAULT value"，除非加 OVERRIDING。
   *
   * IDENTITY 列自己带序列，**不能再有 DEFAULT**：PG / Oracle 会直接报
   * "column ... cannot have both a default and an identity"。所以勾了自增就把
   * 属性区填的默认值丢掉（界面上那格此时也该是空的）。
   */
  const pgLike = kind === 'postgres' || kind === 'kingbase'
  const identityCol = !!c.autoIncrement && (pgLike || kind === 'oracle' || kind === 'mssql' || kind === 'dm')
  if ((kind === 'dm' || kind === 'mssql') && c.autoIncrement) parts.push('IDENTITY(1,1)')
  if ((pgLike || kind === 'oracle') && c.autoIncrement) parts.push('GENERATED BY DEFAULT AS IDENTITY')
  if (c.nullable === false) parts.push('NOT NULL')
  if (c.defaultValue?.trim() && !identityCol) parts.push(`DEFAULT ${c.defaultValue.trim()}`)
  // 其余属性按 Navicat 写出来的顺序：类型 → NOT NULL → 默认值 → 自增 → 主键 → 注释
  if (MYSQL_LIKE.has(kind) && c.autoIncrement) parts.push('AUTO_INCREMENT')
  if (c.primaryKey) parts.push('PRIMARY KEY')
  // 列注释只有 MySQL 能写在列定义里，PG 系 / 达梦要走独立的 COMMENT ON COLUMN
  if (c.comment?.trim() && MYSQL_LIKE.has(kind)) parts.push(`COMMENT ${quoteLiteral(c.comment.trim())}`)

  return parts.join(' ')
}

/**
 * 达梦改单列：`ALTER TABLE t MODIFY 列 类型 [NOT NULL] [DEFAULT x]`。
 *
 * 达梦的 MODIFY 是「整列重新定义」，所以哪怕只改默认值，类型和 NOT NULL 也得
 * 一起写进去，否则会被当成"把类型改回去"。主键不在这里拼：达梦不允许通过
 * MODIFY 改主键，改主键要走 ADD/DROP CONSTRAINT。标识列同理（见调用处）。
 */
function dmModifySql(full: string, c: ColumnDef): string {
  const parts = [quoteIdent('dm', c.name), c.type.trim() || 'VARCHAR(255)']
  if (c.nullable === false) parts.push('NOT NULL')
  if (c.defaultValue?.trim()) parts.push(`DEFAULT ${c.defaultValue.trim()}`)
  return `ALTER TABLE ${full} MODIFY ${parts.join(' ')}`
}

/**
 * SQL Server 没有 COMMENT ON，表 / 列注释都挂在扩展属性 MS_Description 上。
 *
 * 扩展属性按「层级对象名」定位，这些名字是**字符串字面量**而不是标识符
 * （@level0name = N'dbo'），所以这里传的必须是原始名，不能用 quoteIdent 引用过的。
 * 有值时 ADD，清空时 DROP —— 对已存在的属性重复 ADD 会报错，这里在编辑场景
 * 由调用方配合；新建表时属性一定不存在，ADD 必然成功。
 */
function mssqlExtendedProperty(
  schema: string,
  table: string,
  column: string | undefined,
  comment: string
): string {
  const t = comment.trim()
  const args = [
    `@name = N'MS_Description'`,
    ...(t ? [`@value = N${quoteLiteral(t)}`] : []),
    `@level0type = N'SCHEMA', @level0name = ${quoteLiteral(schema)}`,
    `@level1type = N'TABLE', @level1name = ${quoteLiteral(table)}`,
    ...(column ? [`@level2type = N'COLUMN', @level2name = ${quoteLiteral(column)}`] : [])
  ]
  return `EXEC ${t ? 'sp_addextendedproperty' : 'sp_dropextendedproperty'} ${args.join(', ')}`
}

/**
 * 列注释。MySQL 的注释写在列定义里（见 columnSql）；SQL Server 走扩展属性；
 * Oracle / PG 系 / 达梦都是 `COMMENT ON COLUMN 表.列 IS '…'`，清空写 IS NULL。
 *
 * schema / table 只在 mssql 分支用到（扩展属性要按层级对象名定位）。
 */
function columnCommentSql(
  kind: DbKind,
  full: string,
  column: string,
  comment?: string,
  schema?: string,
  table?: string
): string {
  const t = (comment ?? '').trim()
  if (kind === 'mssql') return mssqlExtendedProperty(schema ?? 'dbo', table ?? '', column, t)
  return `COMMENT ON COLUMN ${full}.${quoteIdent(kind, column)} IS ${
    t ? quoteLiteral(t) : 'NULL'
  }`
}

/* ------------------------------------------------------ 附属对象 → 语句 */

/**
 * 白名单字符校验。
 *
 * 引擎名、字符集、排序规则、索引方法这些是**标识符不是字符串**，加引号就是语法错
 * （`ENGINE="InnoDB"`），只能裸拼。裸拼就得挡住引号、分号、空白 —— 否则这里
 * 就是一条能把任意语句塞进来的缝。
 */
function safeWord(label: string, v?: string): string {
  const t = (v ?? '').trim()
  if (!t) return ''
  if (!/^[A-Za-z0-9_]+$/.test(t)) {
    throw new Error(`${label}只能包含字母、数字和下划线：${t}`)
  }
  return t
}

/** 正整数选项（AUTO_INCREMENT / KEY_BLOCK_SIZE / STATS_SAMPLE_PAGES） */
function safeNum(label: string, v?: string): string {
  const t = (v ?? '').trim()
  if (!t) return ''
  if (!/^\d+$/.test(t)) throw new Error(`${label}要填非负整数：${t}`)
  return t
}

/**
 * 文件系统路径选项（DATA DIRECTORY / INDEX DIRECTORY）。
 *
 * 路径里会有 `/` `\` `:` 空格，不能套 safeWord；但它是要拼进引号里的字面量，
 * 必须挡住单引号 / 分号 / 反引号，否则又是一条注入缝。允许常见路径字符，
 * 拒绝引号与语句分隔符，再用 quoteLiteral 包一层。
 */
function safePath(label: string, v?: string): string {
  const t = (v ?? '').trim()
  if (!t) return ''
  if (/['";`]/.test(t)) throw new Error(`${label}不能包含引号或分号：${t}`)
  return t
}

/**
 * PARTITION BY 子句（Navicat MySQL 选项页那个「分区」按钮对应的整段定义）。
 * 只校验开头，后面是完整的分区表达式（HASH / RANGE / LIST / 子分区…），
 * 语法对错交给服务端 —— 分区是一整套独立语法，这里不做预判。
 */
function safePartition(v?: string): string {
  const t = (v ?? '').trim().replace(/;+\s*$/, '')
  if (!t) return ''
  if (!/^PARTITION\s+BY\s+/i.test(t)) {
    throw new Error('分区要以 PARTITION BY 开头，例如 PARTITION BY HASH(id) PARTITIONS 4')
  }
  return t
}

/** 索引。MySQL 的索引方法写在括号之后，其余家写在 ON 之后、括号之前 */
function indexSql(kind: DbKind, full: string, d: TableIndexDef): string {
  const name = d.name.trim()
  const cols = d.columns.trim()
  if (!name) throw new Error('索引名不能为空')
  if (!cols) throw new Error(`索引 ${name} 没有填列或表达式`)
  const unique = d.unique ? 'UNIQUE ' : ''
  // 达梦的 bitmap 也要过白名单：它是拼进语句的裸标识符，不是字符串
  const method = safeWord('索引方法', d.method).toLowerCase()

  if (MYSQL_LIKE.has(kind)) {
    // 没部分索引（WHERE）。方法列对齐 Navicat：BTREE / HASH / RTREE；
    // 类型列里 FULLTEXT / SPATIAL / VECTOR 走动词前缀，不带 USING。
    if (d.where?.trim()) throw new Error('MySQL 不支持部分索引（带 WHERE 的索引）')
    const m = method.toUpperCase()
    if (m === 'FULLTEXT' || m === 'SPATIAL' || m === 'VECTOR') {
      if (d.unique) throw new Error(`索引 ${name}：${m} 索引不能是唯一索引`)
      /*
       * VECTOR 是 MariaDB 11.7+ / MySQL 9+ 的向量索引（HNSW），语法
       * `CREATE VECTOR INDEX name ON t (col)`，跟 FULLTEXT / SPATIAL 同一位置。
       * 服务端版本不支持时由数据库报错；这里只管拼出合法的语句。
       */
      return `CREATE ${m} INDEX ${quoteIdent(kind, name)} ON ${full} (${cols})`
    }
    if (method && m !== 'BTREE' && m !== 'HASH' && m !== 'RTREE') {
      throw new Error(`索引 ${name}：只支持 BTREE / HASH / RTREE / FULLTEXT / SPATIAL / VECTOR`)
    }
    const tail = method ? ` USING ${m}` : ''
    return `CREATE ${unique}INDEX ${quoteIdent(kind, name)} ON ${full} (${cols})${tail}`
  }

  /*
   * 达梦的方法不是 `USING xxx`，而是动词前面的 `BITMAP` —— 位图索引用来
   * 加速等值查询，取值种类少的列（性别、状态）建它比 B 树省一大截。
   * 位图索引不能唯一，硬拼出来数据库会报错，这里先拦下。
   */
  if (kind === 'dm') {
    // 达梦没有部分索引，不能像 PG 那样在后面挂 WHERE —— 静默丢掉条件
    // 会建出一个「全表索引」冒充部分索引，比报错更糟
    if (d.where?.trim()) throw new Error(`索引 ${name}：达梦不支持部分索引（带 WHERE 的索引）`)
    if (method === 'bitmap') {
      if (d.unique) throw new Error(`索引 ${name}：位图索引不能是唯一索引`)
      return `CREATE BITMAP INDEX ${quoteIdent(kind, name)} ON ${full} (${cols})`
    }
    // 'normal' 是界面上的「普通」，不是方法名，不能拼进语句
    if (method && method !== 'normal') {
      throw new Error(`索引 ${name}：达梦只支持普通索引和位图索引`)
    }
    return `CREATE ${unique}INDEX ${quoteIdent(kind, name)} ON ${full} (${cols})`
  }

  /*
   * SQL Server / Oracle：两家都没有 USING 方法、部分索引 WHERE、CONCURRENTLY 这套语法，
   * 索引列直接写在括号里。这些属性可能是从 PG 表迁过来时残留的，静默忽略比报错
   * 更合理 —— 建出来的仍是等价的普通 / 唯一索引，主流程不受影响。
   */
  if (kind === 'mssql' || kind === 'oracle') {
    return `CREATE ${unique}INDEX ${quoteIdent(kind, name)} ON ${full} (${cols})`
  }

  const using = method ? ` USING ${method}` : ''
  const where = d.where?.trim() ? ` WHERE ${d.where.trim()}` : ''
  /*
   * CONCURRENTLY（Navicat 索引页那一列）：PG / 金仓在建索引时不锁表。
   * 两个限制要让人知道，而不是发出去让服务端报一句看不懂的错：
   *   1) 不能在事务块里执行 —— 这里的 DDL 是逐条自动提交的，没问题；
   *   2) 不能和 UNIQUE 一起用于排除约束（这里索引没有 EXCLUDE，安全）。
   * MySQL / 达梦没有这个语法，直接忽略。
   */
  const concurrently = d.concurrent ? 'CONCURRENTLY ' : ''
  return `CREATE ${unique}INDEX ${concurrently}${quoteIdent(kind, name)} ON ${full}${using} (${cols})${where}`
}

/** 唯一 / 检查 / 外键 / 排除：一律 `ALTER TABLE … ADD CONSTRAINT 名 体` */
function constraintSql(kind: DbKind, full: string, c: TableConstraintDef): string {
  const name = c.name.trim()
  const body = c.body.trim().replace(/;\s*$/, '')
  if (!name) throw new Error('约束名不能为空')
  if (!body) throw new Error(`约束 ${name} 的定义不能为空`)
  if (c.kind === 'exclude' && kind !== 'postgres' && kind !== 'kingbase') {
    throw new Error('只有 PostgreSQL / 金仓支持排除约束（EXCLUDE）')
  }
  return `ALTER TABLE ${full} ADD CONSTRAINT ${quoteIdent(kind, name)} ${body}`
}

/**
 * MySQL 的 `ENGINE=… CHARSET=… …` 片段。
 *
 * 建表尾部与 ALTER 共用一份，不然两处各写一遍、加选项时必然漏掉一处。
 *
 * 唯一的分歧是"没填怎么办"：建表时引擎和字符集必须有值（不写就跟着服务端配置
 * 走，同一份脚本在两台机器上可能一个 InnoDB 一个 MyISAM），ALTER 时没填就是
 * "不动这一项"，**绝不能填默认值**——那会把用户没碰过的属性改掉。
 *
 * Navicat 选项页的每一项（含 TABLESPACE / AVG_ROW_LENGTH / DATA DIRECTORY / 分区）
 * 这里都照写，语法 / 权限对错交给服务端 —— 跟界面"跟 Navicat 一模一样"对齐。
 *
 * TABLESPACE=名字：MySQL 8 的通用表空间，建表/ALTER 都 accepts；把已有表挪进去
 * 实际要 DISCARD/IMPORT TABLESPACE 才有数据，但 Navicat 既然列了这一格，就照写，
 * 需要的话用户自己配合 DISCARD/IMPORT（那两步是独立操作，不塞进这个表单）。
 */
function myOptionBits(o: TableOptionsDef, forCreate: boolean, kind?: DbKind): string[] {
  const bits: string[] = []
  const engine = safeWord('存储引擎', o.engine)
  const charset = safeWord('字符集', o.charset)
  if (forCreate) {
    bits.push(`ENGINE=${engine || 'InnoDB'}`)
    bits.push(`DEFAULT CHARSET=${charset || 'utf8mb4'}`)
  } else {
    if (engine) bits.push(`ENGINE=${engine}`)
    if (charset) bits.push(`DEFAULT CHARSET=${charset}`)
  }

  const collate = safeWord('排序规则', o.collate)
  if (collate) bits.push(`COLLATE=${collate}`)
  const rowFormat = safeWord('行格式', o.rowFormat)
  if (rowFormat) bits.push(`ROW_FORMAT=${rowFormat}`)

  /*
   * MariaDB「存储」（Navicat 选项页的 Storage）：STORAGE DISK / MEMORY。
   * 只有 MariaDB 认这个子句（MySQL 8 没有），所以 strictly 按 kind 放行 ——
   * 前端也只在 MariaDB 上给填这一格。
   */
  if (kind === 'mariadb' && o.storageMedium?.trim()) {
    const sm = safeWord('存储', o.storageMedium).toUpperCase()
    if (sm !== 'DEFAULT' && sm !== 'DISK' && sm !== 'MEMORY') {
      throw new Error(`存储只能填 DEFAULT、DISK 或 MEMORY：${sm}`)
    }
    bits.push(`STORAGE=${sm}`)
  }

  /*
   * Navicat MySQL 选项页的其余几项。它们是表提示 / 存储位置，服务端不一定
   * 采纳（MySQL 8 里 AVG_ROW_LENGTH / MAX_ROWS / MIN_ROWS 对 InnoDB 只是提示），
   * 但 Navicat 既然列出来，这里就照写 —— 用户要的是"跟 Navicat 一模一样"。
   */
  const arl = safeNum('平均行长度', o.avgRowLength)
  if (arl) bits.push(`AVG_ROW_LENGTH=${arl}`)
  const maxR = safeNum('最大行数', o.maxRows)
  if (maxR) bits.push(`MAX_ROWS=${maxR}`)
  const minR = safeNum('最小行数', o.minRows)
  if (minR) bits.push(`MIN_ROWS=${minR}`)
  // MySQL 通用表空间（TABLESPACE=名字）；建表 / ALTER 都能带，服务端校验存在性
  const ts = safeWord('表空间', o.tablespace)
  if (ts) bits.push(`TABLESPACE=${ts}`)

  const ai = safeNum('自增起点', o.autoIncrement)
  if (ai) bits.push(`AUTO_INCREMENT=${ai}`)
  const kbs = safeNum('索引块大小', o.keyBlockSize)
  if (kbs) bits.push(`KEY_BLOCK_SIZE=${kbs}`)

  // COMPRESSION / ENCRYPTION 的取值必须是带引号的字面量，裸写是语法错；
  // safeWord 已经把它们限制在字母数字里，加引号不会变成注入点
  const comp = safeWord('压缩算法', o.compression)
  if (comp) bits.push(`COMPRESSION='${comp.toLowerCase()}'`)
  const enc = safeWord('加密', o.encryption)
  if (enc) bits.push(`ENCRYPTION='${enc.toUpperCase()}'`)

  /*
   * 三个 STATS_* 的取值是 1 / 0 / DEFAULT —— `DEFAULT` 是关键字不能加引号，
   * 所以这里只接受这三种（写成别的值直接报错，比让服务端报一句
   * "Unknown system variable" 好查）
   */
  const stat = (label: string, v?: string): string => {
    const t = safeWord(label, v)
    if (!t) return ''
    const u = t.toUpperCase()
    if (u !== '0' && u !== '1' && u !== 'DEFAULT') {
      throw new Error(`${label}只能填 1、0 或 DEFAULT：${t}`)
    }
    return u
  }
  const sar = stat('统计自动重算', o.statsAutoRecalc)
  if (sar) bits.push(`STATS_AUTO_RECALC=${sar}`)
  const sp = stat('统计持久化', o.statsPersistent)
  if (sp) bits.push(`STATS_PERSISTENT=${sp}`)
  const ssp = safeNum('统计采样页数', o.statsSamplePages)
  if (ssp) bits.push(`STATS_SAMPLE_PAGES=${ssp}`)

  // 数据 / 索引目录：路径要带引号，且只在 MyISAM 上真正生效（InnoDB 会忽略）
  const dd = safePath('数据目录', o.dataDirectory)
  if (dd) bits.push(`DATA DIRECTORY=${quoteLiteral(dd)}`)
  const id = safePath('索引目录', o.indexDirectory)
  if (id) bits.push(`INDEX DIRECTORY=${quoteLiteral(id)}`)

  // 分区：整段接在最后（CREATE TABLE 尾部 / ALTER TABLE 末尾都合法）
  const part = safePartition(o.partition)
  if (part) bits.push(part)

  return bits
}

/**
 * 表级选项 → 语句。
 *
 * `mode = 'create'` 时返回的是接在 `CREATE TABLE (…)` 后面的尾巴（只有 MySQL 用得上），
 * `mode = 'alter'` 时返回独立的 ALTER 语句。PG 的存储参数两种模式都是一段括号内容，
 * 只是动词不同（建表用 WITH，改表用 SET）。
 */
/**
 * Navicat Oracle「选项」页的六项，白名单校验后生成两种形态：
 * · create：紧跟 `CREATE TABLE t (…) ` 的裸片段；
 * · alter ：`ALTER TABLE t ` 后面的动作（换表空间是 MOVE，不是 SET）。
 *
 * 每一项留空 = 不动。OPTION 名一律大写，值只走白名单 / 数字，
 * 绝不让界面上的自由文本直接进 DDL。
 */
function oracleOptionBits(o: TableOptionsDef): { create: string[]; alter: string[] } {
  const pick = (v: string | undefined, allow: string[]): string => {
    const s = (v ?? '').trim().toUpperCase()
    return allow.includes(s) ? s : ''
  }
  const create: string[] = []
  const alter: string[] = []
  const add = (bit: string, alterBit = bit) => {
    create.push(bit)
    alter.push(alterBit)
  }

  const ts = (o.tablespace ?? '').trim()
  if (ts && /^[\w$#]+$/.test(ts)) add(`TABLESPACE ${ts}`, `MOVE TABLESPACE ${ts}`)

  const logging = pick(o.logging, ['LOGGING', 'NOLOGGING'])
  if (logging) add(logging)

  const compress = (o.compress ?? '').trim().toUpperCase().replace(/\s+/g, ' ')
  if (
    ['COMPRESS', 'NOCOMPRESS', 'COMPRESS FOR OLTP', 'COMPRESS FOR ALL OPERATIONS', 'COMPRESS BASIC'].includes(
      compress
    )
  ) {
    add(compress)
  }

  const cache = pick(o.cache, ['CACHE', 'NOCACHE'])
  if (cache) add(cache)

  const rowMovement = pick(o.rowMovement, ['ENABLE ROW MOVEMENT', 'DISABLE ROW MOVEMENT'])
  if (rowMovement) add(rowMovement)

  const parallel = (o.parallel ?? '').trim()
  if (parallel) {
    const n = /^\d+$/.test(parallel) ? Math.min(128, Number(parallel)) : NaN
    if (Number.isFinite(n)) add(n ? `PARALLEL ${n}` : 'NOPARALLEL')
  }
  return { create, alter }
}

function optionsSql(
  kind: DbKind,
  full: string,
  o: TableOptionsDef | undefined,
  mode: 'create' | 'alter',
  resetStorage?: string,
  /** 打开时读到的那份：UNLOGGED / 所有者只在真变了的时候才发语句 */
  prev?: TableOptionsDef
): string[] {
  if (!o) return []
  const out: string[] = []

  if (MYSQL_LIKE.has(kind)) {
    if (mode === 'create') return [] // 建表时由 createTable 自己拼尾部，见下面
    const bits = myOptionBits(o, false, kind)
    if (!bits.length) return out
    out.push(`ALTER TABLE ${full} ${bits.join(' ')}`)
    return out
  }

  /*
   * SQL Server 没有这些表选项；Oracle 的六项是 Navicat「选项」页那一行，
   * CREATE 时接在建表括号后面，ALTER 时逐项发（prev 里已有的不重复发）。
   */
  if (kind === 'mssql') return []
  if (kind === 'oracle') {
    const bits = oracleOptionBits(o)
    if (mode === 'create') return bits.create
    const before = prev ? oracleOptionBits(prev).create : []
    for (const i in bits.alter) {
      if (!before.includes(bits.create[i])) out.push(`ALTER TABLE ${full} ${bits.alter[i]}`)
    }
    return out
  }

  /*
   * 存储参数分两半：自由输入的那串，和单独的「填充因子」（Navicat 的 Fill Factor）。
   * 读回来时 PG 给的 reloptions 里两者是混在一起的（`{fillfactor=70,...}`），
   * 驱动那边已经把 fillfactor 单独摘出来，这里按需拼回去 ——
   * 界面上有独立的输入框，就不能让它跟自由文本互相打架。
   */
  const ff = (o.fillFactor ?? '').trim()
  const ffBit = ff ? `fillfactor=${Math.max(10, Math.min(100, Math.trunc(Number(ff) || 0)))}` : ''
  const storage = [(o.storage ?? '').trim(), ffBit].filter(Boolean).join(', ')
  if (mode === 'create') {
    // 达梦没有存储参数这一套
    if (storage && kind !== 'dm') out.push(`WITH (${storage})`)
  } else {
    if (storage) {
      out.push(`ALTER TABLE ${full} SET (${storage})`)
    } else if (resetStorage?.trim()) {
      // 清空存储参数得点名 RESET，不然数据库不知道该撤哪几项
      out.push(`ALTER TABLE ${full} RESET (${resetStorage.trim()})`)
    }
    // UNLOGGED 是表的持久化属性，只能单独发；和原来一样就不发
    if (prev && !!o.unlogged !== !!prev.unlogged) {
      out.push(`ALTER TABLE ${full} SET ${o.unlogged ? 'UNLOGGED' : 'LOGGED'}`)
    }
    // 所有者：空表示"不动"，别把空字符串当成"改成空"
    if (prev && (o.owner ?? '').trim() && (o.owner ?? '').trim() !== (prev.owner ?? '').trim()) {
      out.push(`ALTER TABLE ${full} OWNER TO ${quoteIdent(kind, (o.owner ?? '').trim())}`)
    }
  }
  if (o.tablespace?.trim() && kind !== 'dm') {
    out.push(
      mode === 'create'
        ? `TABLESPACE ${quoteIdent(kind, o.tablespace.trim())}`
        : `ALTER TABLE ${full} SET TABLESPACE ${quoteIdent(kind, o.tablespace.trim())}`
    )
  }
  return out
}

/** 表注释：MySQL 走 ALTER TABLE … COMMENT，SQL Server 走扩展属性，其余家走 COMMENT ON */
function commentSql(
  kind: DbKind,
  full: string,
  comment: string,
  schema?: string,
  table?: string
): string[] {
  const t = comment.trim()
  if (MYSQL_LIKE.has(kind)) return [`ALTER TABLE ${full} COMMENT=${quoteLiteral(t)}`]
  if (kind === 'mssql') return [mssqlExtendedProperty(schema ?? 'dbo', table ?? '', undefined, t)]
  return [`COMMENT ON TABLE ${full} IS ${t ? quoteLiteral(t) : 'NULL'}`]
}

/**
 * 规则 / 触发器的定义是整段语句，原样执行。
 *
 * 只做两件校验：必须真的是 CREATE RULE / CREATE TRIGGER（防止用户把一句
 * DROP TABLE 粘进来当成"触发器的定义"），末尾的分号去掉（执行层逐条发）。
 * 定义体里长什么样不归我们管 —— 那是用户从数据字典里看到的东西。
 */
function verifyObjectSql(what: string, verb: RegExp, text: string): string {
  const t = text.trim().replace(/;+\s*$/, '')
  if (!t) throw new Error(`${what}的定义不能为空`)
  if (!verb.test(t)) throw new Error(`${what}的定义必须以 CREATE ${what} 开头`)
  return t
}

function ruleSql(r: TableSqlDef): string {
  return verifyObjectSql('RULE', /^create\s+(or\s+replace\s+)?rule\b/i, r.sql)
}

function triggerSql(t: TableSqlDef): string {
  // MySQL 从数据字典抄下来的句子常带 DEFINER=`root`@`%`，那也是合法的
  // CREATE TRIGGER，别因为前缀没匹配上就把整条定义判成"不是触发器"
  return verifyObjectSql(
    'TRIGGER',
    /^create\s+(?:definer\s*=\s*\S+\s+)?(?:or\s+replace\s+)?trigger\b/i,
    t.sql
  )
}

/**
 * 角色名数组清洗：去空、去重、挡掉引号分号这类明显的手滑。
 *
 * 角色名最后还是要过 quoteIdent / quoteLiteral，这里只是把"整段被拼进语句"
 * 的可能性提前掐掉 —— 界面上是勾选的，正常不会带这些东西。
 */
function cleanRoles(v?: string[]): string[] {
  if (!v?.length) return []
  const out: string[] = []
  for (const raw of v) {
    const t = String(raw ?? '').trim()
    if (!t || /["'`;\s]/.test(t)) continue
    if (!out.includes(t)) out.push(t)
  }
  return out
}

/**
 * Oracle 的系统权限名。
 *
 * 不能复用 cleanRoles：那边的规则是"含空格就丢掉"，因为角色名确实不该有空格；
 * 而系统权限全是两个词（CREATE TABLE / SELECT ANY TABLE），照那条规则会被清空。
 * 权限名只认字母数字和下划线，中间可以有单个空格，统一转大写 —— Oracle 的
 * 权限名本来就是大写的。
 */
function cleanPrivs(v?: string[]): string[] {
  if (!v?.length) return []
  const out: string[] = []
  for (const raw of v) {
    const t = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, ' ')
    if (!t || /["'`;]/.test(t)) continue
    if (!/^[A-Z][A-Z0-9_ ]*$/.test(t)) continue
    if (!out.includes(t)) out.push(t)
  }
  return out
}

/**
 * Oracle 的标识符加引号。
 *
 * 下面这几个辅助函数是模块级的（buildDdl 里的 q 是局部闭包，这里拿不到），
 * 而它们只服务 Oracle，所以直接按 Oracle 的规则拼双引号。
 */
const orQ = (n: string): string => quoteIdent('oracle', n)

/**
 * Oracle 的表空间配额子句。
 *
 * Navicat 的「配额」页是一张 表空间 / 配额 / 单位 的表，一个用户可以同时
 * 在多个表空间上各有配额 —— 拼出来就是同一句里连着几段 `QUOTA … ON …`。
 * sizeMB = 0 是合法写法（等于把这个人挡在这个表空间之外，ALTER 时用来收回）。
 */
function quotaClauses(quotas?: UserQuotaSpec[]): string[] {
  const out: string[] = []
  for (const z of quotas || []) {
    const t = String(z?.tablespace ?? '').trim()
    if (!t) continue
    if (z.unlimited) {
      out.push(`QUOTA UNLIMITED ON ${orQ(t)}`)
      continue
    }
    /*
     * Navicat「配额」页的单位列是 K / M / G，直接按用户选的单位拼，
     * 不要在这里折算成 M —— 128K 折成 0M 会把配额静默清零。
     */
    const unit = z.unit === 'K' || z.unit === 'G' ? z.unit : 'M'
    const n = Math.max(0, Math.trunc(Number(z.sizeMB) || 0))
    out.push(`QUOTA ${n}${unit} ON ${orQ(t)}`)
  }
  return out
}

/**
 * 对象权限的目标：`模式.对象` 两段标识符。
 *
 * 界面上允许只写对象名（默认用当前连接用户的模式），也允许写 `landrevive.t_parcel`。
 * 给了 owner 就以 owner 为准，对象名里带点的那种怪名字按最后一段切。
 */
function objectPrivTarget(spec: ObjectPrivSpec, defaultOwner?: string): string {
  const raw = String(spec.object ?? '').trim()
  const explicit = String(spec.owner ?? '').trim()
  const dot = raw.lastIndexOf('.')
  if (explicit) return `${orQ(explicit)}.${orQ(dot > 0 ? raw.slice(dot + 1) : raw)}`
  if (dot > 0) return `${orQ(raw.slice(0, dot))}.${orQ(raw.slice(dot + 1))}`
  return defaultOwner ? `${orQ(defaultOwner)}.${orQ(raw)}` : orQ(raw)
}

/** GRANT / REVOKE 一批对象权限；权限名走 cleanPrivs（大写、去重、拒掉危险字符） */
function objectPrivStmts(
  specs: ObjectPrivSpec[] | undefined,
  action: 'GRANT' | 'REVOKE',
  grantee: string,
  defaultOwner?: string
): string[] {
  const out: string[] = []
  for (const s of specs || []) {
    const privs = cleanPrivs(s?.privileges)
    const target = String(s?.object ?? '').trim()
    if (!privs.length || !target) continue
    const on = objectPrivTarget(s, defaultOwner)
    if (action === 'GRANT') {
      // WITH GRANT OPTION 只对 GRANT 有意义：被授者能继续把这条权限转授出去
      const opt = s.withGrantOption ? ' WITH GRANT OPTION' : ''
      out.push(`GRANT ${privs.join(', ')} ON ${on} TO ${orQ(grantee)}${opt}`)
    } else {
      out.push(`REVOKE ${privs.join(', ')} ON ${on} FROM ${orQ(grantee)}`)
    }
  }
  return out
}

/**
 * Oracle 的默认角色（DEFAULT ROLE）。
 *
 * 语义三态：列表 = 只有这几个角色默认生效；空数组 = NONE（全都不默认，要 SET ROLE）；
 * ['ALL'] = 全部已授角色都默认生效（Oracle 建号时的默认行为）。
 * 必须排在 GRANT 角色之后 —— 给一个还没授的角色设默认会报 ORA-01919。
 */
function defaultRoleStmt(user: string, roles?: string[]): string | null {
  if (roles === undefined) return null
  const list = cleanRoles(roles)
  if (!list.length) return `ALTER USER ${orQ(user)} DEFAULT ROLE NONE`
  if (list.length === 1 && list[0].toUpperCase() === 'ALL') {
    return `ALTER USER ${orQ(user)} DEFAULT ROLE ALL`
  }
  return `ALTER USER ${orQ(user)} DEFAULT ROLE ${list.map((r) => orQ(r)).join(', ')}`
}

/**
 * MySQL 的 REQUIRE 子句（Navicat「高级」页的 SSL 分组）。
 *
 * 四个选项对应 mysql.user 的 ssl_type / ssl_cipher / x509_issuer / x509_subject：
 *   - ANY  → 只要走加密连接就行（REQUIRE SSL）
 *   - X509 → 还要求带客户端证书（REQUIRE X509）
 *   - SPECIFIED → 逐项校验发行者 / 主题 / 密码，填几项拼几项，用 AND 连
 * 空 = 不加 REQUIRE 子句（账号可以用明文连接，也是 MySQL 的默认）。
 */
function mysqlRequireClause(op: {
  sslType?: string
  sslIssuer?: string
  sslSubject?: string
  sslCipher?: string
}): string {
  const t = (op.sslType || '').trim().toUpperCase()
  if (!t) return ''
  if (t === 'ANY' || t === 'SSL') return 'SSL'
  if (t === 'X509') return 'X509'
  const bits: string[] = []
  const issuer = (op.sslIssuer || '').trim()
  const subject = (op.sslSubject || '').trim()
  const cipher = (op.sslCipher || '').trim()
  if (issuer) bits.push(`ISSUER ${quoteLiteral(issuer)}`)
  if (subject) bits.push(`SUBJECT ${quoteLiteral(subject)}`)
  if (cipher) bits.push(`CIPHER ${quoteLiteral(cipher)}`)
  // 选了"指定"却一项没填：宁可不加限制，也不要凭空拼出一句语法不通的 REQUIRE
  return bits.length ? bits.join(' AND ') : ''
}

/**
 * MySQL 的口令过期策略（Navicat「常规」页最后一栏）。
 *
 * DEFAULT 是"跟着全局 default_password_lifetime 走"，不发子句；
 * NEVER 写 password_lifetime = 0；INTERVAL 用天数。
 */
function mysqlPasswordExpireClause(op: {
  passwordExpirePolicy?: 'DEFAULT' | 'NEVER' | 'INTERVAL'
  passwordExpireDays?: number
}): string {
  const p = op.passwordExpirePolicy
  if (!p || p === 'DEFAULT') return ''
  if (p === 'NEVER') return 'PASSWORD EXPIRE NEVER'
  // 0 / 负数当"没填"：PASSWORD EXPIRE INTERVAL 0 DAY 在 MySQL 里是语法错误
  const days = Math.max(1, Math.trunc(op.passwordExpireDays ?? 90))
  return `PASSWORD EXPIRE INTERVAL ${days} DAY`
}

/**
 * 权限名的白名单校验。
 *
 * 权限名是要拼进 SQL 的关键字（本身不能被引号包起来），所以只放行
 * `CREATE TEMPORARY TABLES` 这种"全大写单词 + 单个空格"的形状；
 * 带括号、分号、引号的一律拒掉 —— 这些只可能来自被改过的请求。
 */
function cleanSqlPrivs(list?: string[]): string[] {
  const out: string[] = []
  for (const raw of list || []) {
    const p = (raw || '').trim().replace(/\s+/g, ' ').toUpperCase()
    if (!p) continue
    if (!/^[A-Z_]+( [A-Z_]+)*$/.test(p)) throw new Error(`权限名不合法：${raw}`)
    out.push(p)
  }
  return out
}

/**
 * MySQL 的库 / 表级 GRANT / REVOKE（Navicat「权限」页那张表）。
 *
 * `table` 空 = 整库（ON `db`.*），填了 = 单表（ON `db`.`tbl`）。
 * 一个目标一句语句：MySQL 的 GRANT 不支持一次给多个目标。
 */
function mysqlDbPrivStmts(
  verb: 'GRANT' | 'REVOKE',
  user: string,
  list?: { database?: string; table?: string; privileges?: string[] }[]
): string[] {
  const out: string[] = []
  for (const r of list || []) {
    const db = (r.database || '').trim()
    const tbl = (r.table || '').trim()
    const privs = cleanSqlPrivs(r.privileges)
    if (!db || !privs.length) continue
    const on = tbl ? `${quoteIdent('mysql', db)}.${quoteIdent('mysql', tbl)}` : `${quoteIdent('mysql', db)}.*`
    out.push(`${verb} ${privs.join(', ')} ON ${on} ${verb === 'GRANT' ? 'TO' : 'FROM'} ${user}`)
  }
  return out
}

/**
 * MySQL 资源限制子句（Navicat 「高级」页那四栏）。
 *
 * 四列在 mysql.user 里都是整数，0 = 不限制；这里只在 > 0 时才拼进语句，
 * 免得 `MAX_USER_CONNECTIONS 0` 这种"看起来设了其实没设"的写法把人绕进去。
 * 顺序按 MySQL 文档：QUERIES → UPDATES → CONNECTIONS → USER_CONNECTIONS。
 */
function mysqlResourceClause(op: {
  maxQuestions?: number
  maxUpdates?: number
  maxConnections?: number
  maxUserConnections?: number
}): string {
  const parts: string[] = []
  const push = (label: string, v?: number): void => {
    // 0 是"不限制"，编辑态要能把原来的限制清掉，所以 0 也照拼；
    // 新建态前端把 0 换成 undefined，这里自然就不出现
    if (typeof v === 'number' && v >= 0) parts.push(`${label} ${Math.trunc(v)}`)
  }
  push('MAX_QUERIES_PER_HOUR', op.maxQuestions)
  push('MAX_UPDATES_PER_HOUR', op.maxUpdates)
  push('MAX_CONNECTIONS_PER_HOUR', op.maxConnections)
  push('MAX_USER_CONNECTIONS', op.maxUserConnections)
  return parts.length ? ` WITH ${parts.join(' ')}` : ''
}

/**
 * SQL Server 的 ADD FILE 子句。
 *
 * 单位必须带 MB：不写单位时 SQL Server 按"页/百分比"解释，64 会变成 64 个
 * 8KB 页（512KB），和界面上的"64 MB"差 128 倍 —— 这种错看不出来，只会在
 * 磁盘满的时候暴露。
 */
function fileClause(
  _kind: DbKind,
  f: { name?: string; path?: string; sizeMB?: number; growthMB?: number; maxMB?: number }
): string {
  const bits = [`NAME = N${quoteLiteral((f.name || '').trim())}`, `FILENAME = N${quoteLiteral((f.path || '').trim())}`]
  const size = Math.max(1, Math.trunc(f.sizeMB ?? 64))
  bits.push(`SIZE = ${size}MB`)
  /*
   * growthMB = 0 表示界面上没勾「允许自动增量」。
   * 不写 FILEGROWTH 就是"不自动增长"，而写 FILEGROWTH = 0MB 会被 SQL Server
   * 直接拒（"FILEGROWTH 的值无效"），所以这里是"省略"而不是"写 0"。
   */
  const growth = Math.trunc(f.growthMB ?? 64)
  if (growth > 0) bits.push(`FILEGROWTH = ${growth}MB`)
  bits.push(`MAXSIZE = ${f.maxMB && f.maxMB > 0 ? `${Math.trunc(f.maxMB)}MB` : 'UNLIMITED'}`)
  return bits.join(', ')
}

function buildDdl(kind: DbKind, op: DdlOp): { database?: string; sql: string[] } {
  const q = (n: string) => quoteIdent(kind, n)
  /** 表/视图全名：MySQL 用库前缀，PG 系用模式前缀 */
  const fullName = (database?: string, schema?: string, name = ''): string =>
    MYSQL_LIKE.has(kind)
      ? `${database ? q(database) + '.' : ''}${q(name)}`
      : `${schema ? q(schema) + '.' : ''}${q(name)}`

  switch (op.op) {
    case 'createDatabase': {
      if (kind === 'dm') throw new Error('达梦不支持用 SQL 建库：库是实例级对象，请用 dminit / DBCA')
      if (kind === 'redis') throw new Error('Redis 的逻辑库由配置文件决定数量，不能新建')
      // Oracle 建库要先建实例与参数文件，SQL 里的 CREATE DATABASE 远不止一条语句，交给 DBCA
      if (kind === 'oracle') throw new Error('Oracle 不能用 SQL 建库，请用 DBCA 创建数据库')
      // SQL Server 的 CREATE DATABASE 本体简单，但 Navicat 的常规 / 文件组 / 文件 /
      // 高级四页都会落成语句：文件走 ON / LOG ON，其余走建库后的 ALTER。
      // MySQL / SQL Server 都没有标准的 COMMENT ON DATABASE，PG 系的注释走另一条路。
      if (kind === 'mssql') {
        const plain = (label: string, v?: string): string => {
          const t = (v ?? '').trim()
          if (!t) return ''
          if (!/^[A-Za-z0-9_.\-]+$/.test(t)) {
            throw new Error(`${label}只能包含字母、数字、下划线、点和短横线：${t}`)
          }
          return t
        }
        const dbn = op.name
        const sql: string[] = []
        let stmt = `CREATE DATABASE ${q(dbn)}`

        const files = (op.files ?? []).filter((f) => (f.name || '').trim() || (f.path || '').trim())
        const dataFiles = files.filter((f) => f.type !== 'LOG')
        const logFiles = files.filter((f) => f.type === 'LOG')
        const clause = (f: {
          name?: string
          path?: string
          sizeMB?: number
          growthMB?: number
          maxMB?: number
          unlimited?: boolean
        }): string => fileClause(kind, { ...f, maxMB: f.unlimited ? 0 : f.maxMB })

        if (dataFiles.length) {
          /*
           * 按文件组分组：Navicat 文件页的一行就是一个文件，同一文件组的多个文件
           * 必须写进同一个括号里（`ON [PRIMARY] (…), (…)`），拆成两个 PRIMARY 会报
           * "多个 PRIMARY 文件组"。
           */
          const groups = new Map<string, typeof dataFiles>()
          for (const f of dataFiles) {
            const fg = (f.filegroup || 'PRIMARY').trim() || 'PRIMARY'
            const list = groups.get(fg)
            if (list) list.push(f)
            else groups.set(fg, [f])
          }
          const order = [...groups.keys()].sort((a, b) =>
            a === 'PRIMARY' ? -1 : b === 'PRIMARY' ? 1 : a.localeCompare(b)
          )
          stmt +=
            '\nON ' +
            order.map((fg) => `${q(fg)} (${groups.get(fg)!.map(clause).join(', ')})`).join(',\n')
        }
        if (logFiles.length) stmt += `\nLOG ON (${logFiles.map(clause).join(', ')})`
        const collate = plain('排序规则', op.collate)
        // COLLATE 必须贴在 CREATE DATABASE 末尾，放到 ALTER 里改也行但要重建索引，这里一次写完
        if (collate) stmt += `\nCOLLATE ${collate}`
        sql.push(stmt)

        // 注释用扩展属性，和 Navicat 的 Comment 页落到同一个位置（MS_Description）
        if (op.comment?.trim()) {
          sql.push(
            `EXEC sys.sp_addextendedproperty @name = N'MS_Description', ` +
              `@value = N${quoteLiteral(op.comment.trim())}, ` +
              `@level0type = N'DATABASE', @level0name = N${quoteLiteral(dbn)}`
          )
        }
        if (op.owner?.trim()) {
          // 所有者不是 CREATE DATABASE 的参数，只能建完再改归属
          sql.push(`ALTER AUTHORIZATION ON DATABASE::${q(dbn)} TO ${q(op.owner.trim())}`)
        }
        const recovery = plain('恢复模式', op.recovery)
        if (recovery) sql.push(`ALTER DATABASE ${q(dbn)} SET RECOVERY ${recovery.toUpperCase()}`)
        // 文件组只读是建完库才有的动作（新建的 PRIMARY 不能直接写成只读文件组）
        for (const g of op.filegroups ?? []) {
          if (g.name?.trim() && g.readOnly) {
            sql.push(`ALTER DATABASE ${q(dbn)} MODIFY FILEGROUP ${q(g.name.trim())} READONLY`)
          }
        }
        if (typeof op.compatLevel === 'number' && Number.isFinite(op.compatLevel)) {
          sql.push(`ALTER DATABASE ${q(dbn)} SET COMPATIBILITY_LEVEL = ${Math.trunc(op.compatLevel)}`)
        }
        const access = plain('限制访问', op.access)
        if (access && access.toUpperCase() !== 'MULTI_USER') {
          sql.push(`ALTER DATABASE ${q(dbn)} SET ${access.toUpperCase()}`)
        }
        // READ_ONLY 放最后：前面任何一条 ALTER 在只读库上都执行不了
        if (op.readOnly) sql.push(`ALTER DATABASE ${q(dbn)} SET READ_ONLY`)
        return { sql }
      }

      /**
       * 字符集 / 排序规则 / 编码这类名字不是标识符，没法加引号（`DEFAULT CHARACTER SET "utf8mb4"` 是语法错），
       * 只能白名单校验后裸拼 —— 这是唯一一处把用户输入直接拼进语句的地方，必须挡住引号和空白。
       */
      const plain = (label: string, v?: string): string => {
        const t = (v ?? '').trim()
        if (!t) return ''
        if (!/^[A-Za-z0-9_.\-]+$/.test(t)) {
          throw new Error(`${label}只能包含字母、数字、下划线、点和短横线：${t}`)
        }
        return t
      }

      if (MYSQL_LIKE.has(kind)) {
        const parts = [`CREATE DATABASE ${q(op.name)}`]
        const charset = plain('字符集', op.charset)
        const collate = plain('排序规则', op.collate)
        if (charset) parts.push(`DEFAULT CHARACTER SET ${charset}`)
        // collate 必须落在 charset 底下，单独写会报 "Unknown collation"
        if (collate) parts.push(`COLLATE ${collate}`)
        // 8.0.16 之前没有 DEFAULT ENCRYPTION 子句，界面上不选就不拼，5.7 也能用
        if (op.encryption) parts.push(`DEFAULT ENCRYPTION = '${op.encryption}'`)
        return { sql: [parts.join(' ')] }
      }

      // PG / 金仓：一条 CREATE DATABASE 带 WITH (...)，没填的项一律不写，让服务端按模板取默认
      const opts: string[] = []
      if (op.owner?.trim()) opts.push(`OWNER = ${q(op.owner.trim())}`)
      if (op.template?.trim()) opts.push(`TEMPLATE = ${q(op.template.trim())}`)
      const encoding = plain('编码', op.encoding)
      const collate = plain('排序规则', op.collate)
      const ctype = plain('字符分类', op.ctype)
      if (encoding) opts.push(`ENCODING = ${quoteLiteral(encoding)}`)
      if (collate) opts.push(`LC_COLLATE = ${quoteLiteral(collate)}`)
      if (ctype) opts.push(`LC_CTYPE = ${quoteLiteral(ctype)}`)
      if (op.tablespace?.trim()) opts.push(`TABLESPACE = ${q(op.tablespace.trim())}`)
      if (typeof op.connectionLimit === 'number' && Number.isFinite(op.connectionLimit)) {
        opts.push(`CONNECTION LIMIT = ${Math.trunc(op.connectionLimit)}`)
      }
      if (op.isTemplate) opts.push('IS_TEMPLATE = true')
      if (op.allowConnections === false) opts.push('ALLOW_CONNECTIONS = false')

      const sql = [`CREATE DATABASE ${q(op.name)}${opts.length ? ' WITH ' + opts.join(' ') : ''}`]
      // Navicat Edit Database 的 Comment 页。只有 PG 系支持 COMMENT ON DATABASE。
      if (op.comment?.trim()) {
        sql.push(`COMMENT ON DATABASE ${q(op.name)} IS ${quoteLiteral(op.comment.trim())}`)
      }
      return { sql }
    }

    /*
     * 改库。
     *
     * 和 alterSchema 一样"给什么改什么"：前端只会把**与读回来的原值不同**的项
     * 塞进来，所以这里每个字段都对应一句独立的 ALTER，没给的项一句都不出。
     * 这么做的另一个好处是预览 —— 打开 SQL 预览看到的几句，就是保存时执行的那几句。
     *
     * 改不了的三样（PG 系的编码 / 排序规则 / 模板）在界面那头就没摆出来：
     * 它们在建库时定死，要换只能新建一个库再迁，摆个能改的格子是骗人。
     */
    case 'alterDatabase': {
      if (kind === 'dm' || kind === 'oracle' || kind === 'redis') {
        throw new Error('这个数据库的库不是 SQL 层对象，改不了属性')
      }
      const dbn = op.name
      if (!dbn?.trim()) throw new Error('数据库名不能为空')
      const sql: string[] = []

      /** 字符集 / 排序规则 / 恢复模式这类名字不是标识符，不能加引号，只能白名单校验后裸拼 */
      const plain = (label: string, v?: string): string => {
        const t = (v ?? '').trim()
        if (!t) return ''
        if (!/^[A-Za-z0-9_.\-]+$/.test(t)) {
          throw new Error(`${label}只能包含字母、数字、下划线、点和短横线：${t}`)
        }
        return t
      }

      if (MYSQL_LIKE.has(kind)) {
        const parts = [`ALTER DATABASE ${q(dbn)}`]
        const charset = plain('字符集', op.charset)
        const collate = plain('排序规则', op.collate)
        if (charset) parts.push(`CHARACTER SET ${charset}`)
        // 排序规则必须挂在字符集底下，单独改会报 Unknown collation
        if (collate) parts.push(`COLLATE ${collate}`)
        if (parts.length === 1) throw new Error('没有要改的项')
        return { sql: [parts.join(' ')] }
      }

      if (kind === 'mssql') {
        const collate = plain('排序规则', op.collate)
        const recovery = plain('恢复模式', op.recovery)
        const access = plain('限制访问', op.access)
        // 排序规则要单独一条、且不能和别的 SET 混：改了它 SQL Server 会重建索引信息
        if (collate) sql.push(`ALTER DATABASE ${q(dbn)} COLLATE ${collate}`)
        if (recovery) sql.push(`ALTER DATABASE ${q(dbn)} SET RECOVERY ${recovery.toUpperCase()}`)
        if (typeof op.compatLevel === 'number' && Number.isFinite(op.compatLevel)) {
          sql.push(`ALTER DATABASE ${q(dbn)} SET COMPATIBILITY_LEVEL = ${Math.trunc(op.compatLevel)}`)
        }
        if (access) sql.push(`ALTER DATABASE ${q(dbn)} SET ${access.toUpperCase()}`)
        if (op.readOnly === true) sql.push(`ALTER DATABASE ${q(dbn)} SET READ_ONLY`)
        else if (op.readOnly === false) sql.push(`ALTER DATABASE ${q(dbn)} SET READ_WRITE`)
        if (op.owner?.trim()) {
          sql.push(`ALTER AUTHORIZATION ON DATABASE::${q(dbn)} TO ${q(op.owner.trim())}`)
        }
        if (op.comment !== undefined) {
          /*
           * 扩展属性没有"有就改、没有就加"的单条语句，只能自己判一下：
           * sp_updateextendedproperty 在属性不存在时报错，反之 sp_add 在已存在时报错。
           * 两条合在一个 IF … ELSE 里，执行器把它当一条语句发就行。
           */
          const lit = quoteLiteral(op.comment.trim())
          const lvl = `@level0type = N'DATABASE', @level0name = N${quoteLiteral(dbn)}`
          sql.push(
            `IF EXISTS (select 1 from sys.fn_listextendedproperty(N'MS_Description', N'DATABASE', N${quoteLiteral(dbn)}, null, null, null, null)) ` +
              `EXEC sys.sp_updateextendedproperty @name = N'MS_Description', @value = N${lit}, ${lvl} ` +
              `ELSE EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N${lit}, ${lvl}`
          )
        }
        if (!sql.length) throw new Error('没有要改的项')
        return { sql }
      }

      // PG / 金仓
      if (op.owner?.trim()) sql.push(`ALTER DATABASE ${q(dbn)} OWNER TO ${q(op.owner.trim())}`)
      if (typeof op.connectionLimit === 'number' && Number.isFinite(op.connectionLimit)) {
        sql.push(`ALTER DATABASE ${q(dbn)} WITH CONNECTION LIMIT ${Math.trunc(op.connectionLimit)}`)
      }
      if (op.allowConnections !== undefined) {
        sql.push(`ALTER DATABASE ${q(dbn)} WITH ALLOW_CONNECTIONS ${op.allowConnections ? 'true' : 'false'}`)
      }
      if (op.isTemplate !== undefined) {
        sql.push(`ALTER DATABASE ${q(dbn)} WITH IS_TEMPLATE ${op.isTemplate ? 'true' : 'false'}`)
      }
      // 换表空间要搬文件，服务端要求"此刻没有别的连接"，失败会原样报给用户
      if (op.tablespace?.trim()) {
        sql.push(`ALTER DATABASE ${q(dbn)} SET TABLESPACE ${q(op.tablespace.trim())}`)
      }
      // 空注释 = 把注释清掉，写 NULL 而不是空串（COMMENT ... IS '' 会留一个空注释）
      if (op.comment !== undefined) {
        const c = op.comment.trim()
        sql.push(`COMMENT ON DATABASE ${q(dbn)} IS ${c ? quoteLiteral(c) : 'NULL'}`)
      }
      if (!sql.length) throw new Error('没有要改的项')
      return { sql }
    }

    case 'dropDatabase': {
      if (kind === 'dm') throw new Error('达梦不支持用 SQL 删库')
      if (kind === 'oracle') throw new Error('Oracle 不能用 SQL 删库，请用 DBCA 删除数据库')
      // SQL Server 沿用通用 DROP DATABASE
      return { sql: [`DROP DATABASE ${q(op.name)}`] }
    }

    /* -------------------------------------------------------------- 用户 */

    /*
     * 建用户。
     *
     * 四家的"用户"根本不是同一个东西，所以没有一条通用语句可以套：
     *   - PG / 金仓：CREATE USER 就是 CREATE ROLE … LOGIN，权限位一次给全；
     *   - MySQL：账号是 `user@host` 两段，名字要用单引号而不是反引号；
     *   - 达梦 / Oracle：IDENTIFIED BY 后面是**双引号**的字符串，且默认表空间
     *     不指定就会落在实例默认表空间上（容量问题都在这里埋）；
     *   - SQL Server：用户是库级主体、登录名才是实例级，一次建用户要两条语句。
     */
    case 'createUser': {
      const name = (op.name || '').trim()
      if (!name) throw new Error('用户名不能为空')
      const pwd = (op.password || '').trim()
      const tsp = (op.defaultTablespace || '').trim()
      /**
       * 建完顺手授角色。
       *
       * 达梦 / Oracle 的新用户默认什么都不能干（达梦连建表都要 RESOURCE 或 DBA），
       * 不授就等于"建了个登得进去的空壳"。界面默认按需勾选，这里按给了才拼。
       * SQL Server 的库角色是库内语句，借目标库的 sp_executesql 落进去。
       */
      const grants = (stmts: string[]): string[] => {
        if (MYSQL_LIKE.has(kind)) return stmts
        /*
         * Oracle 的 WITH ADMIN OPTION：被授者拿到这条角色后还能继续转授。
         * 达梦的 GRANT 语法里没有这一段，所以只对 Oracle 拼。
         */
        /*
         * WITH ADMIN OPTION 现在是「成员属于」页逐角色的一列（roleAdmin）。
         * grantAdminOption 是老版本"一键全勾"的写法，仍兼容：给了就让所有角色都带。
         */
        const adminNames = cleanRoles(op.roleAdmin)
        for (const r of cleanRoles(op.grantRoles)) {
          const adminOpt =
            kind === 'oracle' && (op.grantAdminOption || adminNames.includes(r))
              ? ' WITH ADMIN OPTION'
              : ''
          if (kind === 'mssql') {
            /*
             * SQL Server 的"角色成员"不是 GRANT：GRANT 后面跟的是权限（SELECT 之类），
             * 把主体加进角色是 `ALTER ROLE <role> ADD MEMBER <user>`。
             * 写成 GRANT db_datareader TO u 会直接报 "Incorrect syntax near 'db_datareader'"。
             */
            const dbn = (op.database || '').trim()
            const g = `ALTER ROLE ${q(r)} ADD MEMBER ${q(name)}`
            stmts.push(dbn ? `EXEC ${q(dbn)}.sys.sp_executesql N${quoteLiteral(g)}` : g)
          } else {
            stmts.push(`GRANT ${q(r)} TO ${q(name)}${adminOpt}`)
          }
        }
        return stmts
      }

      if (kind === 'postgres' || kind === 'kingbase') {
        const flags = [op.canLogin === false ? 'NOLOGIN' : 'LOGIN']
        if (op.superuser) flags.push('SUPERUSER')
        if (op.createDb) flags.push('CREATEDB')
        if (op.createRole) flags.push('CREATEROLE')
        const bits = [`CREATE ROLE ${q(name)} WITH ${flags.join(' ')}`]
        if (pwd) bits.push(`PASSWORD ${quoteLiteral(pwd)}`)
        if (typeof op.connectionLimit === 'number' && op.connectionLimit >= 0) {
          bits.push(`CONNECTION LIMIT ${Math.trunc(op.connectionLimit)}`)
        }
        // 有效期：Navicat 的「过期」一栏。填了就带 VALID UNTIL，不填按永不过期（infinity）
        const until = (op.validUntil || '').trim()
        if (until) bits.push(`VALID UNTIL ${quoteLiteral(until)}`)
        const stmts = [bits.join(' ')]
        if (op.comment?.trim()) {
          stmts.push(`COMMENT ON ROLE ${q(name)} IS ${quoteLiteral(op.comment.trim())}`)
        }
        return { sql: grants(stmts) }
      }

      if (MYSQL_LIKE.has(kind)) {
        if (!pwd) throw new Error('MySQL 建账号必须给密码')
        /*
         * 账号是 `'user'@'host'`：MySQL 的用户名不是标识符，而是一对字符串，
         * 用反引号的 `\`u\`` 会被当成"没有 host 的账号"，建出来在 mysql.user 里
         * 显示成 `u@%` 以外的东西。host 留空按官方默认给 '%'（允许任意来源），
         * 这一点在界面上也写明了。
         */
        const host = (op.host || '').trim() || '%'
        const user = `${quoteLiteral(name)}@${quoteLiteral(host)}`
        /*
         * 认证插件是 Navicat 「常规」页底下那一栏：8.0 默认 caching_sha2_password，
         * 老客户端（5.x 的驱动、部分 BI 工具）连不上，实际运维里经常要建
         * mysql_native_password 的账号。空 = 不指定，跟服务端默认走。
         */
        const plugin = (op.authPlugin || '').trim()
        const quota = mysqlResourceClause(op)
        const ident = plugin
          ? `IDENTIFIED WITH ${q(plugin)} BY ${quoteLiteral(pwd)}`
          : `IDENTIFIED BY ${quoteLiteral(pwd)}`
        const sql = [`CREATE USER ${user} ${ident}${quota}`]
        /*
         * 下面这几组都用 ALTER USER / GRANT 单独发，不塞进 CREATE USER 那一句：
         * MySQL 与 MariaDB 对 REQUIRE / PASSWORD EXPIRE 在 CREATE USER 里的位置
         * 和可选性并不一致（MariaDB 的 CREATE USER 根本没有 REQUIRE 段），
         * 拆开发两个服务端都认，报错时也能一眼看出是哪一段不合法。
         */
        const req = mysqlRequireClause(op)
        if (req) sql.push(`ALTER USER ${user} REQUIRE ${req}`)
        const pwExpire = mysqlPasswordExpireClause(op)
        if (pwExpire) sql.push(`ALTER USER ${user} ${pwExpire}`)
        /* 成员属于：GRANT 角色给账号（MySQL 8 / MariaDB 10.x 都是这句） */
        for (const r of cleanRoles(op.grantRoles)) sql.push(`GRANT ${q(r)} TO ${user}`)
        /* 服务器权限：ON *.* —— 和「权限」页的库表级 GRANT 不是一回事 */
        const sysPrivs = cleanSqlPrivs(op.sysPrivileges)
        if (sysPrivs.length) sql.push(`GRANT ${sysPrivs.join(', ')} ON *.* TO ${user}`)
        /* 权限页：库 / 表级 GRANT */
        sql.push(...mysqlDbPrivStmts('GRANT', user, op.dbPrivs))
        /*
         * 默认角色：SET DEFAULT ROLE 只能点在已授过的角色上，所以必须排在
         * 上面那串 GRANT 之后；否则 MySQL 会报 "Role ... is not granted to ..."。
         */
        if (op.defaultRoles !== undefined) {
          const list = cleanRoles(op.defaultRoles)
          sql.push(
            list.length
              ? `SET DEFAULT ROLE ${list.map((r) => q(r)).join(', ')} TO ${user}`
              : `SET DEFAULT ROLE NONE TO ${user}`
          )
        }
        return { sql }
      }

      if (kind === 'dm' || kind === 'oracle') {
        /*
         * Navicat 常规页「验证」：PASSWORD / EXTERNAL / GLOBAL。
         * 只有 PASSWORD 要口令；EXTERNAL（操作系统认证）/ GLOBAL（目录认证）
         * 写 IDENTIFIED EXTERNALLY / GLOBALLY，带密码反而 ORA-00922。
         */
        const authMode = kind === 'oracle' ? (op.authMode || 'PASSWORD') : 'PASSWORD'
        if (authMode === 'PASSWORD' && !pwd) {
          throw new Error(`${kind === 'dm' ? '达梦' : 'Oracle'} 用口令验证必须给密码`)
        }
        /*
         * 口令在 Oracle / 达梦里是带双引号的字符串：这样大小写和特殊字符都原样保留。
         * GLOBAL 认证可带一个目录域名（IDENTIFIED GLOBALLY AS 'CN=...'），这里不提供
         * ——填不出来又容易写错，留空就是最简单的全局认证。
         */
        const ident =
          authMode === 'EXTERNAL'
            ? 'IDENTIFIED EXTERNALLY'
            : authMode === 'GLOBAL'
              ? 'IDENTIFIED GLOBALLY'
              : `IDENTIFIED BY ${'"' + pwd.replace(/"/g, '""') + '"'}`
        const bits = [`CREATE USER ${q(name)} ${ident}`]
        if (tsp) bits.push(`DEFAULT TABLESPACE ${q(tsp)}`)
        /*
         * 临时表空间 / 概要文件 / 账户状态 / 口令过期 —— 这四项是 Navicat
         * 「新建用户」常规页里跟着默认表空间一起给的，顺序也照 Oracle 文档来：
         * 默认表空间 → 临时表空间 → 配额 → 概要文件 → 口令过期 → 账户锁定。
         */
        const tmp = (op.defaultTempTablespace || '').trim()
        if (kind === 'oracle' && tmp) bits.push(`TEMPORARY TABLESPACE ${q(tmp)}`)
        /*
         * Oracle 的表空间配额管的是"能不能往这个表空间写数据"，跟登录权限没关系：
         * 不给 QUOTA 的账号能登录、但 CREATE TABLE 会报 ORA-01950。
         * 两种写法：quotas 数组（多表空间，配额页那张表）优先；否则退回
         * "默认表空间 + 不限 / 指定容量"的快捷写法。
         */
        if (kind === 'oracle') {
          const many = quotaClauses(op.quotas)
          if (many.length) {
            bits.push(...many)
          } else if (tsp) {
            const quotaMB = Math.trunc(op.quotaSizeMB ?? 0)
            if (op.quotaUnlimited !== false) bits.push(`QUOTA UNLIMITED ON ${q(tsp)}`)
            // 0 / 负数当"没填"：CREATE USER … QUOTA 0M 等于把这个人锁死在这个表空间外
            else if (quotaMB > 0) bits.push(`QUOTA ${quotaMB}M ON ${q(tsp)}`)
          }
        }
        const prof = (op.profile || '').trim()
        if (kind === 'oracle' && prof && prof.toUpperCase() !== 'DEFAULT') {
          bits.push(`PROFILE ${q(prof)}`)
        }
        if (kind === 'oracle' && op.passwordExpire) bits.push('PASSWORD EXPIRE')
        if (kind === 'oracle' && op.accountLocked) bits.push('ACCOUNT LOCK')
        const stmts = [bits.join(' ')]
        if (kind === 'oracle') {
          /*
           * 没被授过任何角色的 Oracle 账号连不上库（CREATE SESSION 不在 PUBLIC 默认权限里），
           * 建完就等于一个登不进去的空账号。所以默认顺手给 CONNECT —— 界面上可以取消。
           */
          if (op.grantConnect !== false) stmts.push(`GRANT CONNECT TO ${q(name)}`)
          /*
           * 系统权限（Navicat「服务器权限」页）。权限名在 Oracle 里是关键字，
           * 加引号反而变成"名为 CREATE TABLE 的权限"这种非法标识符，所以原样拼。
           */
          const adminPrivs = cleanPrivs(op.sysPrivWithGrant)
          for (const p of cleanPrivs(op.sysPrivileges)) {
            const opt = adminPrivs.includes(p) ? ' WITH ADMIN OPTION' : ''
            stmts.push(`GRANT ${p} TO ${q(name)}${opt}`)
          }
        }
        const withGrants = grants(stmts)
        if (kind === 'oracle') {
          // 默认角色必须排在 GRANT 角色之后：给还没授的角色设默认会报 ORA-01919
          const dr = defaultRoleStmt(name, op.defaultRoles)
          if (dr) withGrants.push(dr)
          // 对象权限（对象权限页）：GRANT SELECT ON owner.tbl TO u
          withGrants.push(...objectPrivStmts(op.objectPrivs, 'GRANT', name))
          if (op.comment?.trim()) {
            withGrants.push(`COMMENT ON USER ${q(name)} IS ${quoteLiteral(op.comment.trim())}`)
          }
        }
        return { sql: withGrants }
      }

      if (kind === 'mssql') {
        const db = (op.database || '').trim()
        const schema = (op.defaultSchema || '').trim() || 'dbo'
        /*
         * 登录名可以复用：Navicat 的「新建用户」里"登录名"是一个下拉，
         * 既能新建也能挑一个已经存在的。给了 loginName 就只建库用户 ——
         * 同一个登录名在多个库里各挂一个用户是常规做法（权限按库分开）。
         */
        const existing = (op.loginName || '').trim()
        const login = existing || name
        const stmts: string[] = []
        if (!existing) {
          if (!pwd) throw new Error('SQL Server 建登录名必须给密码（或改绑一个已有登录名）')
          const loginOpts = [`PASSWORD = N${quoteLiteral(pwd)}`, 'CHECK_POLICY = OFF']
          if (db) loginOpts.push(`DEFAULT_DATABASE = ${q(db)}`)
          stmts.push(`CREATE LOGIN ${q(name)} WITH ${loginOpts.join(', ')}`)
        }
        /*
         * CREATE USER 只能在目标库里执行，而这条连接是绑在一个库上的（驱动没有
         * 逐条切库的能力），所以用目标库自己的 sp_executesql 去跑 —— 不管当前
         * 会话停在哪个库，用户都会建到用户点的那一层。
         */
        const createUser = `CREATE USER ${q(name)} FOR LOGIN ${q(login)} WITH DEFAULT_SCHEMA = ${q(schema)}`
        stmts.push(
          db ? `EXEC ${q(db)}.sys.sp_executesql N${quoteLiteral(createUser)}` : createUser
        )
        return { sql: grants(stmts) }
      }

      throw new Error('这个连接类型没有用户（Redis 只有键空间）')
    }

    /* ---------------------------------------------------------- 表空间 */

    case 'createTablespace': {
      const name = (op.name || '').trim()
      if (!name) throw new Error('表空间名不能为空')
      const loc = (op.location || '').trim()
      /*
       * 数据文件清单。Navicat 的表空间属性是一列"文件名 + 初始大小 + 自动扩展"的行，
       * 新建时就能一次加好几个文件。前端给了 files 就用它，否则退回单文件那组字段。
       */
      const specs: TablespaceFileSpec[] = (
        op.files?.length
          ? op.files
          : [
              {
                path: loc,
                sizeMB: op.sizeMB,
                autoExtend: op.autoExtend,
                nextMB: op.nextMB,
                maxMB: op.maxMB
              }
            ]
      )
        .map((f) => ({ ...f, path: (f.path || '').trim() }))
        .filter((f) => f.path)
      /** 达梦 / Oracle 的 DATAFILE 子句；多个文件用逗号并列 */
      const datafileClauses = (unit: '' | 'M'): string[] =>
        specs.map((f) => {
          const size = Math.max(1, Math.trunc(f.sizeMB ?? 128))
          const bits = [`${quoteLiteral(f.path)} SIZE ${size}${unit}`]
          if (f.autoExtend) {
            bits.push('AUTOEXTEND ON')
            if (f.nextMB && f.nextMB > 0) bits.push(`NEXT ${Math.trunc(f.nextMB)}${unit}`)
            /*
             * Oracle 写 UNLIMITED；达梦不写 MAXSIZE 就是不限（写 UNLIMITED 反而报语法错），
             * 所以上限只在明确给了数值时才拼。
             */
            if (f.maxMB && f.maxMB > 0) bits.push(`MAXSIZE ${Math.trunc(f.maxMB)}${unit}`)
            else if (unit === 'M') bits.push('MAXSIZE UNLIMITED')
          }
          return bits.join(' ')
        })

      if (kind === 'postgres' || kind === 'kingbase') {
        /*
         * PG 的 LOCATION 是一个**目录**，不是数据文件：服务端会在这个目录里自己
         * 放 pg_tblspc 的软链和文件。相对路径一律拒 —— 相对的是服务端 data 目录，
         * 建出来的表空间在哪取决于别人怎么配的，事后没人找得到。
         */
        if (!loc) throw new Error('位置不能为空')
        if (!loc.startsWith('/')) {
          throw new Error('PostgreSQL / 金仓的 LOCATION 要写服务器上的绝对路径（例如 /data/pg/ts_land）')
        }
        const owner = (op.owner || '').trim()
        const sql = [
          `CREATE TABLESPACE ${q(name)}${owner ? ` OWNER ${q(owner)}` : ''} LOCATION ${quoteLiteral(loc)}`
        ]
        const cmt = (op.comment || '').trim()
        if (cmt) sql.push(`COMMENT ON TABLESPACE ${q(name)} IS ${quoteLiteral(cmt)}`)
        return { sql }
      }

      if (kind === 'dm') {
        if (!specs.length) throw new Error('至少要有一个数据文件')
        // 达梦的 SIZE / NEXT / MAXSIZE 不带单位时按 MB 算，和 Oracle 的 M 后缀是两种写法
        const sql = [`CREATE TABLESPACE ${q(name)} DATAFILE ${datafileClauses('').join(', ')}`]
        const cmt = (op.comment || '').trim()
        if (cmt) sql.push(`COMMENT ON TABLESPACE ${q(name)} IS ${quoteLiteral(cmt)}`)
        return { sql }
      }

      if (kind === 'oracle') {
        if (!specs.length) throw new Error('至少要有一个数据文件')
        /*
         * Oracle 的 CREATE TABLESPACE 子句是有**顺序**的，写乱了直接 ORA-00922：
         *   DATAFILE → BLOCKSIZE → [NO]LOGGING → FORCE LOGGING → ENCRYPTION →
         *   DEFAULT TABLE COMPRESS → ONLINE/OFFLINE → EXTENT MANAGEMENT →
         *   SEGMENT SPACE MANAGEMENT → FLASHBACK
         * 「存储 / 高级」两页上的项就照这个顺序往里塞。
         */
        const head =
          op.fileType === 'BIGFILE' || op.fileType === 'SMALLFILE'
            ? `CREATE ${op.fileType} TABLESPACE ${q(name)}`
            : `CREATE TABLESPACE ${q(name)}`
        const bits = [head, `DATAFILE ${datafileClauses('M').join(', ')}`]

        if (op.blockSize && op.blockSize > 0) bits.push(`BLOCKSIZE ${Math.trunc(op.blockSize)}`)

        if (op.logging === 'NOLOGGING') bits.push('NOLOGGING')
        else if (op.logging === 'LOGGING') bits.push('LOGGING')

        if (op.forceLogging) bits.push('FORCE LOGGING')

        // 加密：Oracle 要求先 ENCRYPTION USING 'alg' 再 DEFAULT STORAGE(ENCRYPT)，
        // 两步都要有，少一个就是 ORA-28353 / ORA-00922
        if (op.encrypted) {
          const alg = (op.encryptionAlgorithm || 'AES128').toUpperCase()
          bits.push(`ENCRYPTION USING '${alg}' DEFAULT STORAGE(ENCRYPT)`)
        }

        const comp = (op.tableCompression || '').trim().toUpperCase()
        if (comp && comp !== 'NONE') bits.push(`DEFAULT TABLE COMPRESS FOR ${comp}`)
        else if (comp === 'NONE') bits.push('DEFAULT TABLE NOCOMPRESS')

        if (op.extentManagement === 'LOCAL') {
          // UNIFORM SIZE 的单位只能是 K/M，界面上收 KB
          const u = op.uniformSizeKB && op.uniformSizeKB > 0 ? Math.trunc(op.uniformSizeKB) : 0
          bits.push(`EXTENT MANAGEMENT LOCAL${u ? ` UNIFORM SIZE ${u}K` : ' AUTOALLOCATE'}`)
        } else if (op.extentManagement === 'DICTIONARY') {
          bits.push('EXTENT MANAGEMENT DICTIONARY')
        }

        if (op.manualSegment !== undefined) {
          bits.push(`SEGMENT SPACE MANAGEMENT ${op.manualSegment ? 'MANUAL' : 'AUTO'}`)
        }

        if (op.flashback === 'ON' || op.flashback === 'OFF') bits.push(`FLASHBACK ${op.flashback}`)

        // OFFLINE 放最后：Oracle 允许建完即脱机，但必须在所有存储子句之后
        if (op.offline) bits.push('OFFLINE')

        const sql = [bits.join(' ')]
        const cmt = (op.comment || '').trim()
        if (cmt) sql.push(`COMMENT ON TABLESPACE ${q(name)} IS ${quoteLiteral(cmt)}`)
        return { sql }
      }

      if (MYSQL_LIKE.has(kind)) {
        /*
         * MySQL 8.0 的通用表空间：可以挂多张表，单个 .ibd 文件。
         *
         * 这里**不写 INITIAL_SIZE**：CREATE TABLESPACE 的 ADD DATAFILE 段只认
         * FILE_BLOCK_SIZE / ENGINE，INITIAL_SIZE 是 ALTER TABLESPACE … ADD DATAFILE
         * 才有的选项，写进 CREATE 会直接报语法错。文件初始大小由服务端决定，
         * 界面上能控制的只有"写满后每次长多少"（AUTOEXTEND_SIZE）。
         */
        if (!loc) throw new Error('位置不能为空')
        const engine = (op.engine || '').trim() || 'InnoDB'
        const bits = [`CREATE TABLESPACE ${q(name)} ADD DATAFILE ${quoteLiteral(loc)}`]
        bits.push(`ENGINE = ${engine}`)
        if (op.autoExtend && op.nextMB && op.nextMB > 0) {
          bits.push(`AUTOEXTEND_SIZE ${Math.trunc(op.nextMB)}M`)
        }
        return { sql: [bits.join(' ')] }
      }

      if (kind === 'mssql') {
        throw new Error(
          'SQL Server 没有表空间：最接近的概念是文件组（ALTER DATABASE … ADD FILEGROUP / ADD FILE … TO FILEGROUP），这个入口还没做'
        )
      }
      throw new Error('这个连接类型没有表空间')
    }

    /* ---------------------------------------------------------- Oracle 角色整页保存 */

    case 'oracleRole': {
      if (kind !== 'oracle') throw new Error('只有 Oracle 用这套角色语法')
      const name = (op.name || '').trim()
      if (!name) throw new Error('角色名不能为空')
      const orig = (op.original || '').trim()
      // Oracle 没有 ALTER ROLE … RENAME：改名只能建新的再搬权限
      if (orig && orig !== name) {
        throw new Error(`Oracle 不支持给角色改名（没有 ALTER ROLE … RENAME）：请新建角色 ${name}，再把 ${orig} 的权限搬过去`)
      }

      const rid = (n: string): string => `"${n.replace(/"/g, '""')}"`
      const out: string[] = []

      if (!orig) {
        const pwd = (op.password || '').trim()
        // 口令是标识符不是字符串：IDENTIFIED BY "pwd"
        out.push(
          pwd ? `CREATE ROLE ${rid(name)} IDENTIFIED BY "${pwd.replace(/"/g, '""')}"` : `CREATE ROLE ${rid(name)}`
        )
      } else if (op.password !== undefined) {
        const pwd = (op.password || '').trim()
        out.push(pwd ? `ALTER ROLE ${rid(name)} IDENTIFIED BY "${pwd.replace(/"/g, '""')}"` : `ALTER ROLE ${rid(name)} NOT IDENTIFIED`)
      }

      /*
       * 收在授之前：先掉的权限后面可能又用 WITH ADMIN OPTION 重新授回来，
       * 顺序反了会出现"授了又被收"。
       */
      for (const r of op.dropRoles ?? []) out.push(`REVOKE ${rid(r)} FROM ${rid(name)}`)
      for (const r of op.addRoles ?? []) {
        out.push(`GRANT ${rid(r.name)} TO ${rid(name)}${r.admin ? ' WITH ADMIN OPTION' : ''}`)
      }
      // 成员方向相反：本角色被授给谁
      for (const m of op.dropMembers ?? []) out.push(`REVOKE ${rid(name)} FROM ${rid(m)}`)
      for (const m of op.addMembers ?? []) {
        out.push(`GRANT ${rid(name)} TO ${rid(m.name)}${m.admin ? ' WITH ADMIN OPTION' : ''}`)
      }
      for (const p of op.dropSysPrivs ?? []) out.push(`REVOKE ${p} FROM ${rid(name)}`)
      for (const p of op.addSysPrivs ?? []) {
        out.push(`GRANT ${p.name} TO ${rid(name)}${p.admin ? ' WITH ADMIN OPTION' : ''}`)
      }
      // 对象权限的 REVOKE 要写对象名和权限名，和 GRANT 一样三件套
      for (const p of op.revokeObjPrivs ?? []) {
        out.push(`REVOKE ${p.privilege} ON ${rid(p.owner)}.${rid(p.object)} FROM ${rid(name)}`)
      }
      for (const p of op.grantObjPrivs ?? []) {
        out.push(
          `GRANT ${p.privilege} ON ${rid(p.owner)}.${rid(p.object)} TO ${rid(name)}${p.grantable ? ' WITH GRANT OPTION' : ''}`
        )
      }

      if (!out.length) throw new Error('没有要执行的改动')
      return { sql: out }
    }

    /* ---------------------------------------------------------- 用户（改 / 删） */

    /*
     * 改用户。
     *
     * 只做"这一项给了才改"：界面上密码留空就是不碰口令，默认表空间没动过
     * 就不发 ALTER —— 统一全量提交会让"只想改个密码"顺手把默认表空间清掉。
     * 改名不支持：MySQL 要 RENAME USER、PG 是 ALTER ROLE ... RENAME TO、
     * 达梦/Oracle 根本没有改用户名这回事，做半套不如把入口留空。
     */
    case 'alterUser': {
      const name = (op.name || '').trim()
      if (!name) throw new Error('用户名不能为空')
      const pwd = (op.password || '').trim()
      const tsp = (op.defaultTablespace || '').trim()
      const sql: string[] = []

      if (kind === 'postgres' || kind === 'kingbase') {
        const bits: string[] = []
        if (typeof op.canLogin === 'boolean') bits.push(op.canLogin ? 'LOGIN' : 'NOLOGIN')
        if (typeof op.superuser === 'boolean') bits.push(op.superuser ? 'SUPERUSER' : 'NOSUPERUSER')
        if (typeof op.createDb === 'boolean') bits.push(op.createDb ? 'CREATEDB' : 'NOCREATEDB')
        if (typeof op.createRole === 'boolean') {
          bits.push(op.createRole ? 'CREATEROLE' : 'NOCREATEROLE')
        }
        if (typeof op.connectionLimit === 'number' && op.connectionLimit >= 0) {
          bits.push(`CONNECTION LIMIT ${Math.trunc(op.connectionLimit)}`)
        }
        if (pwd) bits.push(`PASSWORD ${quoteLiteral(pwd)}`)
        // 清空有效期 = VALID UNTIL 'infinity'（PG 认这个字面量，等同于永不过期）
        const until = (op.validUntil || '').trim()
        if (until) bits.push(`VALID UNTIL ${quoteLiteral(until)}`)
        if (bits.length) sql.push(`ALTER ROLE ${q(name)} WITH ${bits.join(' ')}`)
        if (typeof op.comment === 'string') {
          sql.push(`COMMENT ON ROLE ${q(name)} IS ${quoteLiteral(op.comment)}`)
        }
      } else if (MYSQL_LIKE.has(kind)) {
        const host = (op.host || '').trim() || '%'
        const who = `${quoteLiteral(name)}@${quoteLiteral(host)}`
        /*
         * 认证插件：给了插件又给了口令 = WITH plug BY 'pwd'；只给插件 = 换插件但不重置口令
         * （MySQL 8 允许 `ALTER USER … IDENTIFIED WITH plug`）。
         */
        const plugin = (op.authPlugin || '').trim()
        const quota = mysqlResourceClause(op)
        if (plugin && pwd) sql.push(`ALTER USER ${who} IDENTIFIED WITH ${q(plugin)} BY ${quoteLiteral(pwd)}${quota}`)
        else if (plugin) sql.push(`ALTER USER ${who} IDENTIFIED WITH ${q(plugin)}`)
        else if (pwd) sql.push(`ALTER USER ${who} IDENTIFIED BY ${quoteLiteral(pwd)}${quota}`)
        else if (quota) sql.push(`ALTER USER ${who}${quota}`)
        /*
         * REQUIRE 子句：只有调用方明确传了 sslType 才动这一项。
         * 传空串 = 把原来的 REQUIRE 清掉（REQUIRE NONE）—— 这一步必须显式，
         * 否则"只改密码"的保存会顺手把 SSL 限制抹掉。
         */
        if (op.sslType !== undefined) {
          sql.push(`ALTER USER ${who} REQUIRE ${mysqlRequireClause(op) || 'NONE'}`)
        }
        /* 口令过期策略：DEFAULT 是"恢复跟随全局"，对应 PASSWORD EXPIRE DEFAULT */
        if (op.passwordExpirePolicy !== undefined) {
          sql.push(
            `ALTER USER ${who} ${mysqlPasswordExpireClause(op) || 'PASSWORD EXPIRE DEFAULT'}`
          )
        }
        /*
         * 服务器权限：差集由界面算好 —— 少掉的放 revokeSysPrivileges、多出来的放
         * sysPrivileges。ON *.* 是"整个实例"，和下面「权限」页的库表级不是一层。
         */
        for (const p of cleanSqlPrivs(op.revokeSysPrivileges)) {
          sql.push(`REVOKE ${p} ON *.* FROM ${who}`)
        }
        const sysPrivs = cleanSqlPrivs(op.sysPrivileges)
        if (sysPrivs.length) sql.push(`GRANT ${sysPrivs.join(', ')} ON *.* TO ${who}`)
        /*
         * 库 / 表级权限：先收回再补授。顺序反过来的话，"把 SELECT 换成 INSERT"
         * 这种改法会在两条语句之间短暂留下两个权限同时有效。
         */
        sql.push(...mysqlDbPrivStmts('REVOKE', who, op.revokeDbPrivs))
        sql.push(...mysqlDbPrivStmts('GRANT', who, op.dbPrivs))
        /* 成员属于：MySQL 的角色就是 GRANT role TO user */
        for (const r of cleanRoles(op.revokeRoles)) sql.push(`REVOKE ${q(r)} FROM ${who}`)
        for (const r of cleanRoles(op.grantRoles)) sql.push(`GRANT ${q(r)} TO ${who}`)
        /* 默认角色必须排在授权之后：没授过的角色不能设成默认 */
        if (op.defaultRoles !== undefined) {
          const list = cleanRoles(op.defaultRoles)
          sql.push(
            list.length
              ? `SET DEFAULT ROLE ${list.map((r) => q(r)).join(', ')} TO ${who}`
              : `SET DEFAULT ROLE NONE TO ${who}`
          )
        }
        if (!sql.length) throw new Error('没有要修改的内容')
      } else if (kind === 'dm' || kind === 'oracle') {
        const bits = [`ALTER USER ${q(name)}`]
        /*
         * 验证方式：「常规」页换了 PASSWORD / EXTERNAL / GLOBAL 时才改。
         * 有密码优先用密码（用户通常是一起改的），没有密码时按 authMode 发
         * EXTERNALLY / GLOBALLY 子句。PASSWORD 但没给密码 = 不改认证，
         * 不能发一句 `IDENTIFIED BY ""` 把口令清空。
         */
        const authMode = kind === 'oracle' ? op.authMode : undefined
        if (authMode === 'EXTERNAL' && !pwd) bits.push('IDENTIFIED EXTERNALLY')
        else if (authMode === 'GLOBAL' && !pwd) bits.push('IDENTIFIED GLOBALLY')
        else if (pwd) bits.push(`IDENTIFIED BY ${'"' + pwd.replace(/"/g, '""') + '"'}`)
        if (tsp) bits.push(`DEFAULT TABLESPACE ${q(tsp)}`)
        const tmp = (op.defaultTempTablespace || '').trim()
        if (kind === 'oracle' && tmp) bits.push(`TEMPORARY TABLESPACE ${q(tmp)}`)
        const prof = (op.profile || '').trim()
        if (kind === 'oracle' && prof && prof.toUpperCase() !== 'DEFAULT') {
          bits.push(`PROFILE ${q(prof)}`)
        }
        if (bits.length > 1) sql.push(bits.join(' '))
        if (kind === 'oracle') {
          /*
           * 配额是二选一：不限 or 具体容量。改配额必须锁定表空间名，
           * ALTER USER … QUOTA 后面省掉 ON 是语法错误。
           * quotas 数组（配额页）是**最终状态**：给了就逐行照设，
           * sizeMB = 0 的那句就是"收回这个表空间上的配额"。
           */
          const many = quotaClauses(op.quotas)
          if (many.length) {
            for (const c of many) sql.push(`ALTER USER ${q(name)} ${c}`)
          } else if (tsp && (op.quotaUnlimited !== undefined || op.quotaSizeMB !== undefined)) {
            /*
             * 只有在调用方真的传了"不限 / 容量"时才走这条老路。
             * 两者都没传（= 这次保存不涉及配额）时一句都不能发：默认当成
             * "不限"会给用户白白加一句 QUOTA UNLIMITED，预览里也解释不清。
             */
            const quotaMB = Math.trunc(op.quotaSizeMB ?? 0)
            if (op.quotaUnlimited !== false) {
              sql.push(`ALTER USER ${q(name)} QUOTA UNLIMITED ON ${q(tsp)}`)
            } else if (quotaMB > 0) {
              sql.push(`ALTER USER ${q(name)} QUOTA ${quotaMB}M ON ${q(tsp)}`)
            }
          }
        }
        // 锁定 / 解锁与口令过期各自成句：混在一条里看不出预览里到底改了什么
        if (kind === 'oracle' && typeof op.accountLocked === 'boolean') {
          sql.push(`ALTER USER ${q(name)} ACCOUNT ${op.accountLocked ? 'LOCK' : 'UNLOCK'}`)
        }
        if (kind === 'oracle' && op.passwordExpire) {
          sql.push(`ALTER USER ${q(name)} PASSWORD EXPIRE`)
        }
        /*
         * 系统权限：只做加法，收回要说清楚。前端把"少掉的那几条"单独放进
         * revokeSysPrivileges —— 收回权限会连带影响这个账号已经建出来的对象，
         * 不该跟"改个概要文件"一起悄悄发生，所以由界面显式标出来才做。
         */
        if (kind === 'oracle') {
          const adminPrivs = cleanPrivs(op.sysPrivWithGrant)
          for (const p of cleanPrivs(op.sysPrivileges)) {
            const opt = adminPrivs.includes(p) ? ' WITH ADMIN OPTION' : ''
            sql.push(`GRANT ${p} TO ${q(name)}${opt}`)
          }
          for (const p of cleanPrivs(op.revokeSysPrivileges)) {
            sql.push(`REVOKE ${p} FROM ${q(name)}`)
          }
        }
      } else if (kind === 'mssql') {
        const db = (op.database || '').trim()
        if (pwd) sql.push(`ALTER LOGIN ${q(name)} WITH PASSWORD = N${quoteLiteral(pwd)}`)
        const schema = (op.defaultSchema || '').trim()
        if (schema) {
          // CREATE/ALTER USER 只能在目标库内执行，借目标库的 sp_executesql 落进去
          const alter = `ALTER USER ${q(name)} WITH DEFAULT_SCHEMA = ${q(schema)}`
          sql.push(db ? `EXEC ${q(db)}.sys.sp_executesql N${quoteLiteral(alter)}` : alter)
        }
        // 改绑到另一个登录名（库用户在、登录名换掉）
        const login = (op.loginName || '').trim()
        if (login) {
          const rebind = `ALTER USER ${q(name)} WITH LOGIN = ${q(login)}`
          sql.push(db ? `EXEC ${q(db)}.sys.sp_executesql N${quoteLiteral(rebind)}` : rebind)
        }
        if (!sql.length) throw new Error('没有要修改的内容')
      } else {
        throw new Error('这个连接类型没有用户')
      }

      // 角色增删：PG / 达梦 / Oracle 是 GRANT / REVOKE；
      // SQL Server 的成员关系走 ALTER ROLE … ADD/DROP MEMBER（见 createUser 里的说明）
      if (!MYSQL_LIKE.has(kind)) {
        const dbn = (op.database || '').trim()
        const wrap = (stmt: string): string =>
          kind === 'mssql' && dbn
            ? `EXEC ${q(dbn)}.sys.sp_executesql N${quoteLiteral(stmt)}`
            : stmt
        for (const r of cleanRoles(op.revokeRoles)) {
          sql.push(
            wrap(
              kind === 'mssql'
                ? `ALTER ROLE ${q(r)} DROP MEMBER ${q(name)}`
                : `REVOKE ${q(r)} FROM ${q(name)}`
            )
          )
        }
        const adminRoles = cleanRoles(op.roleAdmin)
        for (const r of cleanRoles(op.grantRoles)) {
          // Oracle：管理选项在「成员属于」页逐角色勾选（老 grantAdminOption 仍兼容）
          const adminOpt =
            kind === 'oracle' && (op.grantAdminOption || adminRoles.includes(r))
              ? ' WITH ADMIN OPTION'
              : ''
          sql.push(
            wrap(
              kind === 'mssql'
                ? `ALTER ROLE ${q(r)} ADD MEMBER ${q(name)}`
                : `GRANT ${q(r)} TO ${q(name)}${adminOpt}`
            )
          )
        }
        /*
         * 对象权限与默认角色都排在角色增删之后：默认角色点名的角色得先存在，
         * 对象权限的 owner 也可能就是刚授的那个角色下的模式。
         */
        if (kind === 'oracle') {
          /*
           * 收回排在授予前面：转授权收窄的写法是"先 REVOKE 掉再按新状态 GRANT 回来"，
           * 顺序反了会把刚授的权限又收走。
           */
          sql.push(...objectPrivStmts(op.revokeObjectPrivs, 'REVOKE', name))
          sql.push(...objectPrivStmts(op.objectPrivs, 'GRANT', name))
          const dr = defaultRoleStmt(name, op.defaultRoles)
          if (dr) sql.push(dr)
        }
      }
      if (!sql.length) throw new Error('没有要修改的内容')
      return { database: op.database, sql }
    }

    case 'dropUser': {
      const name = (op.name || '').trim()
      if (!name) throw new Error('用户名不能为空')
      if (kind === 'postgres' || kind === 'kingbase') {
        /*
         * 角色一旦拥有对象就删不掉（报 "role cannot be dropped because some
         * objects depend on it"）。这是保护，不是 bug —— 不在这里悄悄
         * REASSIGN OWNED，那会把别人的对象搬家，后果比报错严重得多。
         */
        return { sql: [`DROP ROLE ${q(name)}`] }
      }
      if (MYSQL_LIKE.has(kind)) {
        const host = (op.host || '').trim() || '%'
        return { sql: [`DROP USER ${quoteLiteral(name)}@${quoteLiteral(host)}`] }
      }
      if (kind === 'dm') {
        // 达梦 DROP USER 会连带删掉这个用户模式下的所有对象，界面已二次确认
        return { sql: [`DROP USER ${q(name)}`] }
      }
      if (kind === 'oracle') {
        // Oracle 不加 CASCADE 时，用户下有对象就删不掉；界面上把"连带删对象"写明
        return { sql: [`DROP USER ${q(name)} CASCADE`] }
      }
      if (kind === 'mssql') {
        const db = (op.database || '').trim()
        const dropUser = `DROP USER ${q(name)}`
        return {
          sql: [
            db ? `EXEC ${q(db)}.sys.sp_executesql N${quoteLiteral(dropUser)}` : dropUser,
            // 登录名是实例级：库用户删掉之后它还会留在服务器上，顺手清掉
            `IF EXISTS (SELECT 1 FROM sys.sql_logins WHERE name = ${quoteLiteral(name)}) DROP LOGIN ${q(name)}`
          ]
        }
      }
      throw new Error('这个连接类型没有用户')
    }

    /* -------------------------------------------------------- 表空间（改 / 删） */

    case 'alterTablespace': {
      const name = (op.name || '').trim()
      if (!name) throw new Error('表空间名不能为空')
      const next = (op.newName || '').trim()
      const sql: string[] = []

      if (kind === 'postgres' || kind === 'kingbase') {
        if (next && next !== name) sql.push(`ALTER TABLESPACE ${q(name)} RENAME TO ${q(next)}`)
        if (op.owner?.trim()) {
          sql.push(`ALTER TABLESPACE ${next || name} OWNER TO ${q(op.owner.trim())}`)
        }
        if (typeof op.sizeMB === 'number') {
          throw new Error('PostgreSQL / 金仓的表空间大小由文件系统决定，没有 DDL 可以调整')
        }
        if (!sql.length) throw new Error('没有要修改的内容')
        return { sql }
      }

      if (MYSQL_LIKE.has(kind)) {
        if (!next || next === name) throw new Error('MySQL 的通用表空间只能改名')
        return { sql: [`ALTER TABLESPACE ${q(name)} RENAME TO ${q(next)}`] }
      }

      if (kind === 'dm') {
        if (next && next !== name) sql.push(`ALTER TABLESPACE ${q(name)} RENAME TO ${q(next)}`)
        if (typeof op.sizeMB === 'number' && op.sizeMB > 0) {
          const file = (op.datafile || '').trim()
          if (!file) throw new Error('达梦扩表空间要指定数据文件，请从树上的数据文件节点进入')
          sql.push(
            `ALTER TABLESPACE ${q(next || name)} RESIZE DATAFILE ${quoteLiteral(file)} TO ${Math.trunc(op.sizeMB)}`
          )
        }
        if (!sql.length) throw new Error('没有要修改的内容')
        return { sql }
      }

      if (kind === 'oracle') {
        if (next && next !== name) sql.push(`ALTER TABLESPACE ${q(name)} RENAME TO ${q(next)}`)
        if (typeof op.sizeMB === 'number' && op.sizeMB > 0) {
          const file = (op.datafile || '').trim()
          if (!file) throw new Error('Oracle 扩表空间要指定数据文件')
          /*
           * 缩容会报 ORA-03297（缩到已用空间以下），这是服务端的正确拒绝，
           * 前端不做预判 —— 已用大小随时在变，本地算出来的"安全值"照样会打脸。
           */
          let stmt = `ALTER DATABASE DATAFILE ${quoteLiteral(file)} RESIZE ${Math.trunc(op.sizeMB)}M`
          if (op.autoExtend) {
            stmt += ' AUTOEXTEND ON'
            if (op.nextMB && op.nextMB > 0) stmt += ` NEXT ${Math.trunc(op.nextMB)}M`
            stmt += ` MAXSIZE ${op.maxMB && op.maxMB > 0 ? `${Math.trunc(op.maxMB)}M` : 'UNLIMITED'}`
          }
          sql.push(stmt)
        }
        if (!sql.length) throw new Error('没有要修改的内容')
        return { sql }
      }

      if (kind === 'mssql') {
        throw new Error('SQL Server 没有表空间，文件组不支持改名；请用「文件组 → 添加数据文件」扩容')
      }
      throw new Error('这个连接类型没有表空间')
    }

    case 'dropTablespace': {
      const name = (op.name || '').trim()
      if (!name) throw new Error('表空间名不能为空')
      if (kind === 'postgres' || kind === 'kingbase') {
        // 非空表空间删不掉（服务端会拒），这正是我们要的：不静默带走数据
        return { sql: [`DROP TABLESPACE ${q(name)}`] }
      }
      if (MYSQL_LIKE.has(kind)) return { sql: [`DROP TABLESPACE ${q(name)}`] }
      if (kind === 'dm') return { sql: [`DROP TABLESPACE ${q(name)}`] }
      if (kind === 'oracle') {
        return {
          sql: [
            `DROP TABLESPACE ${q(name)}${op.includingContents ? ' INCLUDING CONTENTS AND DATAFILES' : ''}`
          ]
        }
      }
      if (kind === 'mssql') throw new Error('SQL Server 没有表空间，删除请在「文件组」上操作')
      throw new Error('这个连接类型没有表空间')
    }

    /* ------------------------------------------------------ SQL Server 文件组 */

    case 'createFilegroup': {
      if (kind !== 'mssql') throw new Error('只有 SQL Server 有文件组')
      const db = (op.database || '').trim()
      if (!db) throw new Error('文件组要建在具体的库上')
      if (!op.name?.trim()) throw new Error('文件组名不能为空')
      const sql = [`ALTER DATABASE ${q(db)} ADD FILEGROUP ${q(op.name.trim())}`]
      /*
       * 空的文件组能建，但不挂文件就存不了表 —— 建完不报错、建表时才说
       * "文件组没有文件"，是最难查的一类问题。界面上默认就带一个文件，
       * 这里按给了才拼。
       */
      if (op.file?.path?.trim()) {
        sql.push(
          `ALTER DATABASE ${q(db)} ADD FILE (${fileClause(kind, op.file)}) TO FILEGROUP ${q(op.name.trim())}`
        )
      }
      /*
       * 只读 / 默认文件组：SQL Server 的这两项只能建完之后再 MODIFY FILEGROUP，
       * CREATE 那一句里没有对应参数。顺序放在最后 —— 先加文件再设默认，
       * 否则默认文件组会是一个空组，建表那一下照样报"没有可用文件"。
       */
      if (op.isDefault) {
        sql.push(`ALTER DATABASE ${q(db)} MODIFY FILEGROUP ${q(op.name.trim())} DEFAULT`)
      }
      if (op.readOnly) {
        sql.push(`ALTER DATABASE ${q(db)} MODIFY FILEGROUP ${q(op.name.trim())} READONLY`)
      }
      return { database: db, sql }
    }

    case 'addFile': {
      if (kind !== 'mssql') throw new Error('只有 SQL Server 有数据文件组')
      const db = (op.database || '').trim()
      if (!db) throw new Error('要在具体的库上加文件')
      if (!op.filegroup?.trim()) throw new Error('没有指定文件组')
      if (!op.path?.trim()) throw new Error('文件路径不能为空')
      return {
        database: db,
        sql: [
          `ALTER DATABASE ${q(db)} ADD FILE (${fileClause(kind, op)}) TO FILEGROUP ${q(op.filegroup.trim())}`
        ]
      }
    }

    case 'dropFilegroup': {
      if (kind !== 'mssql') throw new Error('只有 SQL Server 有文件组')
      const db = (op.database || '').trim()
      if (!db) throw new Error('要指定库')
      /*
       * 文件组里还有文件时 REMOVE FILEGROUP 会被拒，所以先把文件逐个 REMOVE FILE。
       * 这正是 SQL Server 的保护：REMOVE FILE 只对"空文件"有效，文件里还有表就会
       * 失败 —— 我们没有绕过它，只是把"先删文件再删组"这两步一次做完。
       * 文件名由 runDdl / previewDdl 查字典补进 op.files，保证预览和执行一致。
       */
      const sql = (op.files || []).map(
        (f) => `ALTER DATABASE ${q(db)} REMOVE FILE ${q(f)}`
      )
      sql.push(`ALTER DATABASE ${q(db)} REMOVE FILEGROUP ${q(op.name)}`)
      return { database: db, sql }
    }

    case 'createSchema': {
      if (MYSQL_LIKE.has(kind)) throw new Error('MySQL 没有独立的模式层，请新建数据库')
      /*
       * Oracle 的模式就是用户，建模式实为 CREATE USER ... IDENTIFIED BY <密码>，
       * 而 DdlOp 里没有密码字段 —— 不在界面上凭空编一个口令，明确挡回去。
       */
      if (kind === 'oracle') {
        throw new Error('Oracle 的模式即用户，需用 CREATE USER ... IDENTIFIED BY 创建，请用 DBA 工具建用户')
      }
      /*
       * 所有者用 AUTHORIZATION 写在建语句里，而不是建完再 ALTER OWNER：
       * 后者中间会有一小段时间模式属于当前用户，权限敏感的库在那瞬间是错的。
       * 达梦的模式名和用户名是绑在一起的，同样吃 AUTHORIZATION；
       * SQL Server 的 CREATE SCHEMA 也支持 AUTHORIZATION。
       */
      const stmts = [`CREATE SCHEMA ${q(op.name)}${op.owner ? ` AUTHORIZATION ${q(op.owner)}` : ''}`]
      // 达梦 / SQL Server 没有 COMMENT ON SCHEMA
      if (kind !== 'dm' && kind !== 'mssql' && op.comment?.trim()) {
        stmts.push(`COMMENT ON SCHEMA ${q(op.name)} IS ${quoteLiteral(op.comment.trim())}`)
      }
      return { database: op.database, sql: stmts }
    }

    case 'alterSchema': {
      if (MYSQL_LIKE.has(kind)) throw new Error('MySQL 没有独立的模式层，请改库名')
      /*
       * 达梦的模式与用户一一对应（CREATE SCHEMA X AUTHORIZATION Y 会把 X 绑给 Y），
       * 没有 RENAME / OWNER TO 这套；界面那边也不会给出编辑入口。
       */
      if (kind === 'dm') throw new Error('达梦的模式与用户绑定，不支持修改属性')
      // SQL Server 没有单条 ALTER SCHEMA 改名 / 换所有者的语法；Oracle 改用户要 DBA 权限
      if (kind === 'mssql' || kind === 'oracle') {
        throw new Error(`${kind === 'mssql' ? 'SQL Server' : 'Oracle'} 暂不支持通过此入口修改模式属性，请用数据库原生工具`)
      }
      // 改了名之后，后面的 OWNER / COMMENT 都要落到新名字上
      const finalName = op.newName?.trim() || op.name
      const out: string[] = []
      if (finalName !== op.name) out.push(`ALTER SCHEMA ${q(op.name)} RENAME TO ${q(finalName)}`)
      if (op.owner) out.push(`ALTER SCHEMA ${q(finalName)} OWNER TO ${q(op.owner)}`)
      // undefined = 不动；空串 = 清空（COMMENT ... IS NULL）
      if (op.comment !== undefined) {
        out.push(
          `COMMENT ON SCHEMA ${q(finalName)} IS ${
            op.comment.trim() ? quoteLiteral(op.comment.trim()) : 'NULL'
          }`
        )
      }
      if (!out.length) throw new Error('没有需要变更的属性')
      return { database: op.database, sql: out }
    }

    case 'dropSchema': {
      if (MYSQL_LIKE.has(kind)) throw new Error('MySQL 没有独立的模式层，请删除数据库')
      // Oracle 的模式即用户，删用户用 DROP USER，cascade 对应 CASCADE
      if (kind === 'oracle') {
        return {
          database: op.database,
          sql: [`DROP USER ${q(op.name)}${op.cascade ? ' CASCADE' : ''}`]
        }
      }
      // SQL Server 的 DROP SCHEMA 没有 CASCADE 选项（要求模式已空）
      if (kind === 'mssql') {
        return { database: op.database, sql: [`DROP SCHEMA ${q(op.name)}`] }
      }
      return {
        database: op.database,
        sql: [`DROP SCHEMA ${q(op.name)}${op.cascade ? ' CASCADE' : ''}`]
      }
    }

    case 'createTable': {
      if (!op.columns.length) throw new Error('表至少要有一个字段')
      const full = fullName(op.database, op.schema, op.name)
      const cols = op.columns.map((c) => '  ' + columnSql(kind, c)).join(',\n')
      const opt = op.options ?? {}

      /*
       * 尾部（只有 MySQL 有）：引擎 / 字符集 / 排序规则 / 行格式 / 表注释。
       * 前两项没填就给默认值 —— 不写 ENGINE 的建表语句会跟着服务端配置走，
       * 同一份脚本在两台机器上出来的表可能一个 InnoDB 一个 MyISAM。
       */
      let tail = ''
      if (MYSQL_LIKE.has(kind)) {
        const bits = myOptionBits(opt, true, kind)
        if (op.comment?.trim()) bits.push(`COMMENT=${quoteLiteral(op.comment.trim())}`)
        tail = ' ' + bits.join(' ')
      } else if (kind !== 'dm') {
        // PG 系：WITH (…) 和 TABLESPACE 都接在右括号后面
        const extra = optionsSql(kind, full, opt, 'create')
        if (extra.length) tail = ' ' + extra.join(' ')
      }

      // UNLOGGED 是 PG 系专有；ALTER 改的话是单独一条（见 optionsSql）
      const head = (kind === 'postgres' || kind === 'kingbase') && opt.unlogged ? 'CREATE UNLOGGED TABLE' : 'CREATE TABLE'
      const sql = [`${head} ${full} (\n${cols}\n)${tail}`]

      // 所有者：只有 PG 系有 OWNER TO，mssql / oracle / dm 没有这一句
      if ((kind === 'postgres' || kind === 'kingbase') && opt.owner?.trim()) {
        sql.push(`ALTER TABLE ${full} OWNER TO ${q(opt.owner.trim())}`)
      }

      // 注释：Oracle / PG 系走 COMMENT ON，SQL Server 走扩展属性
      if (kind === 'mssql') {
        if (op.comment?.trim()) {
          sql.push(mssqlExtendedProperty(op.schema, op.name, undefined, op.comment.trim()))
        }
        for (const c of op.columns) {
          if (c.comment?.trim()) {
            sql.push(mssqlExtendedProperty(op.schema, op.name, c.name, c.comment.trim()))
          }
        }
      } else if (!MYSQL_LIKE.has(kind)) {
        if (op.comment?.trim()) {
          sql.push(`COMMENT ON TABLE ${full} IS ${quoteLiteral(op.comment.trim())}`)
        }
        for (const c of op.columns) {
          if (c.comment?.trim()) {
            sql.push(`COMMENT ON COLUMN ${full}.${q(c.name)} IS ${quoteLiteral(c.comment.trim())}`)
          }
        }
      }

      /*
       * 附属对象：索引 → 约束 → 规则 → 触发器。
       *
       * 必须放在建表和加完列之后：约束可能引用本表的列，索引也可能建在
       * 刚加的表达式上。顺序反了就是 "column does not exist"。
       */
      for (const i of op.indexes ?? []) sql.push(indexSql(kind, full, i))
      for (const c of op.constraints ?? []) sql.push(constraintSql(kind, full, c))
      // RULE 是 PG 系概念，SQL Server / Oracle 没有，静默跳过
      if (kind !== 'mssql' && kind !== 'oracle') {
        for (const r of op.rules ?? []) sql.push(ruleSql(r))
      }
      for (const t of op.triggers ?? []) sql.push(triggerSql(t))

      return { database: op.database, sql }
    }

    case 'tableObjects': {
      const full = fullName(op.database, op.schema, op.name)
      const sql: string[] = []

      // 先拆再建：同一批里换了列集合的索引，不先拆会撞名字
      for (const n of op.dropTriggers ?? []) {
        /*
         * 触发器名在 PG 里是模式级对象，删的时候要带 `ON 表`；
         * MySQL 是**库内唯一**的，语法 `DROP TRIGGER 库.名`；
         * SQL Server / Oracle 都是直接按名字删，没有 ON 子句 ——
         * 照 PG 那句发过去是语法错，而且错在"删旧触发器"这一步，
         * 表现为保存整批失败、表结构一动不动。
         *
         * PG / MySQL 加 IF EXISTS：改触发器就是"先删后建"，MySQL 的 DDL 又不能回滚，
         * 万一建的那条被服务端拒了，重试时再删一次会报"Trigger does not exist"，
         * 把真正的错盖掉。mssql / oracle 的语法没有 IF EXISTS，去掉即可。
         */
        if (MYSQL_LIKE.has(kind)) {
          sql.push(`DROP TRIGGER IF EXISTS ${op.database ? q(op.database) + '.' : ''}${q(n)}`)
        } else if (kind === 'mssql' || kind === 'oracle') {
          sql.push(`DROP TRIGGER ${q(n)}`)
        } else {
          sql.push(`DROP TRIGGER IF EXISTS ${q(n)} ON ${full}`)
        }
      }
      // RULE 是 PG 系概念，SQL Server / Oracle 没有，静默跳过
      if (kind !== 'mssql' && kind !== 'oracle') {
        for (const n of op.dropRules ?? []) {
          sql.push(`DROP RULE ${q(n)} ON ${full}`)
        }
      }
      for (const n of op.dropConstraints ?? []) {
        sql.push(`ALTER TABLE ${full} DROP CONSTRAINT ${q(n)}`)
      }
      for (const n of op.dropIndexes ?? []) {
        // PG / Oracle 的索引是独立对象，带模式名删；MySQL / SQL Server 的挂在表上，要带 ON
        if (MYSQL_LIKE.has(kind) || kind === 'mssql') {
          sql.push(`DROP INDEX ${q(n)} ON ${full}`)
        } else if (op.schema) {
          sql.push(`DROP INDEX ${quoteIdent(kind, op.schema)}.${q(n)}`)
        } else {
          sql.push(`DROP INDEX ${q(n)}`)
        }
      }

      for (const i of op.addIndexes ?? []) sql.push(indexSql(kind, full, i))
      for (const c of op.addConstraints ?? []) sql.push(constraintSql(kind, full, c))
      if (kind !== 'mssql' && kind !== 'oracle') {
        for (const r of op.addRules ?? []) sql.push(ruleSql(r))
      }
      for (const t of op.addTriggers ?? []) sql.push(triggerSql(t))

      if (op.options) sql.push(...optionsSql(kind, full, op.options, 'alter', op.resetStorage, op.prevOptions))
      if (op.comment !== undefined) sql.push(...commentSql(kind, full, op.comment, op.schema, op.name))

      if (!sql.length) throw new Error('没有需要变更的对象')
      return { database: op.database, sql }
    }

    case 'primaryKey': {
      const full = fullName(op.database, op.schema, op.name)
      const sql: string[] = []
      const prev = op.prevColumns ?? []

      if (prev.length) {
        if (MYSQL_LIKE.has(kind)) {
          // MySQL 的主键固定叫 PRIMARY，DROP 的时候不用点名
          sql.push(`ALTER TABLE ${full} DROP PRIMARY KEY`)
        } else if (op.prevName) {
          // PG 系 / 达梦的主键名是数据库起的（xxx_pkey、PK_t_xxx），只能按名字删
          sql.push(`ALTER TABLE ${full} DROP CONSTRAINT ${q(op.prevName)}`)
        } else {
          throw new Error('没能取到原主键的约束名，无法生成删除主键的语句')
        }
      }

      if (op.columns.length) {
        sql.push(`ALTER TABLE ${full} ADD PRIMARY KEY (${op.columns.map((c) => q(c)).join(', ')})`)
      }

      if (!sql.length) throw new Error('主键没有变化')
      return { database: op.database, sql }
    }

    case 'dropTable': {
      const verb =
        op.relKind === 'view' ? 'VIEW' : op.relKind === 'matview' ? 'MATERIALIZED VIEW' : 'TABLE'
      return {
        database: op.database,
        sql: [`DROP ${verb} ${fullName(op.database, op.schema, op.name)}${op.cascade ? ' CASCADE' : ''}`]
      }
    }

    case 'truncateTable': {
      return {
        database: op.database,
        sql: [`TRUNCATE TABLE ${fullName(op.database, op.schema, op.name)}`]
      }
    }

    /*
     * 清空表 = DELETE，跟上面的 TRUNCATE 是两种语义：
     * DELETE 能回滚、会走触发器、不重置高水位；TRUNCATE 反过来。
     * Navicat 的右键菜单两个都给，删错了还得有得救。
     */
    case 'clearTable': {
      return {
        database: op.database,
        sql: [`DELETE FROM ${fullName(op.database, op.schema, op.name)}`]
      }
    }

    /*
     * 复制表。
     *
     * MySQL 有 `CREATE TABLE x LIKE y`，能连索引 / 约束一起搬，比 CTAS 完整，
     * 所以 MySQL 走 LIKE（要数据再补一条 INSERT … SELECT）；
     * PG 的 `CREATE TABLE x (LIKE y INCLUDING ALL)` 同理。
     * 其余家（Oracle / 达梦 / SQL Server）只有 CTAS，索引和约束不会跟过去。
     */
    case 'copyTable': {
      const target = (op.target || '').trim()
      if (!target) throw new Error('新表名不能为空')
      if (!/^[A-Za-z_][A-Za-z0-9_$#]*$/.test(target)) {
        throw new Error('新表名只能用字母、数字、下划线，且不能以数字开头')
      }
      const src = fullName(op.database, op.schema, op.name)
      const dst = fullName(op.database, op.schema, target)
      const sql: string[] = []
      if (MYSQL_LIKE.has(kind)) {
        sql.push(`CREATE TABLE ${dst} LIKE ${src}`)
        if (op.withData) sql.push(`INSERT INTO ${dst} SELECT * FROM ${src}`)
      } else if (kind === 'postgres') {
        sql.push(`CREATE TABLE ${dst} (LIKE ${src} INCLUDING ALL)`)
        if (op.withData) sql.push(`INSERT INTO ${dst} SELECT * FROM ${src}`)
      } else if (kind === 'mssql') {
        // SELECT … INTO 自己建表带列，但没有约束 / 索引
        sql.push(`SELECT * INTO ${dst} FROM ${src}${op.withData ? '' : ' WHERE 1 = 0'}`)
      } else {
        // Oracle / 达梦：CTAS
        sql.push(`CREATE TABLE ${dst} AS SELECT * FROM ${src}${op.withData ? '' : ' WHERE 1 = 0'}`)
      }
      return { database: op.database, sql }
    }

    /*
     * 表维护。只有 Oracle 系有这四个开关，别家一律报「不支持」而不是静默成功 ——
     * 静默成功最坏：界面上勾了「禁用表锁定」，实际什么都没发生。
     */
    case 'tableMaintenance': {
      if (kind !== 'oracle' && kind !== 'dm') {
        throw new Error('该数据库没有表锁定 / 行移动这类表级开关')
      }
      const full = fullName(op.database, op.schema, op.name)
      const sql: string[] = []
      if (op.tableLock !== undefined) {
        sql.push(`ALTER TABLE ${full} ${op.tableLock ? 'ENABLE' : 'DISABLE'} TABLE LOCK`)
      }
      if (op.rowMovement !== undefined) {
        sql.push(`ALTER TABLE ${full} ${op.rowMovement ? 'ENABLE' : 'DISABLE'} ROW MOVEMENT`)
      }
      if (!sql.length) throw new Error('没有要改的维护项')
      return { database: op.database, sql }
    }

    case 'createView': {
      if (!op.query.trim()) throw new Error('视图定义不能为空')
      /*
       * 视图 DDL 的两套方言（对齐 Navicat 18 视图设计器）：
       *   MySQL / MariaDB：CREATE [ALGORITHM=…] [DEFINER=…] [SQL SECURITY …]
       *                    VIEW name AS select [WITH [CASCADED|LOCAL] CHECK OPTION]
       *   PG / 金仓：      CREATE [OR REPLACE] VIEW name [WITH (security_barrier)]
       *                    AS select [WITH [CASCADED|LOCAL] CHECK OPTION]
       * 顺序不能乱：MySQL 那三个选项必须排在 VIEW 前面，CHECK OPTION 跟在查询后面；
       * PG 的 reloption 夹在名字与 AS 之间。
       * 所有者的两种库都是建完再 ALTER VIEW … OWNER TO（CREATE 里写不了）。
       */
      const mysqlLike = kind === 'mysql' || kind === 'mariadb'
      const pgLike = kind === 'postgres' || kind === 'kingbase'
      const full = fullName(op.database, op.schema, op.name)
      const head: string[] = [op.replace ? 'CREATE OR REPLACE' : 'CREATE']
      if (mysqlLike && op.algorithm) head.push(`ALGORITHM = ${op.algorithm}`)
      if (mysqlLike && op.definer) head.push(`DEFINER = ${op.definer}`)
      if (mysqlLike && op.security) head.push(`SQL SECURITY ${op.security}`)
      head.push(`VIEW ${full}`)
      if (pgLike && op.securityBarrier) head.push('WITH (security_barrier = true)')
      head.push('AS')
      let body = op.query.trim().replace(/;\s*$/, '')
      if ((mysqlLike || pgLike) && op.checkOption) body += `\nWITH ${op.checkOption} CHECK OPTION`
      const sql: string[] = [`${head.join(' ')}\n${body}`]
      if (pgLike && op.owner?.trim()) sql.push(`ALTER VIEW ${full} OWNER TO ${q(op.owner.trim())}`)
      // 视图注释：MySQL 没有 COMMENT ON VIEW；SQL Server 走扩展属性，不在这条链上
      if ((pgLike || kind === 'oracle' || kind === 'dm') && op.comment !== undefined) {
        const c = op.comment.trim()
        sql.push(`COMMENT ON VIEW ${full} IS ${c ? quoteLiteral(c) : 'NULL'}`)
      }
      return { database: op.database, sql }
    }

    case 'createMatview': {
      if (!op.query.trim()) throw new Error('实体化视图定义不能为空')
      /*
       * 实体化视图的 DDL，两套方言：
       *   PG / 金仓：CREATE MATERIALIZED VIEW name
       *              [TABLESPACE ts] AS select [WITH [NO] DATA]
       *   Oracle / 达梦：CREATE MATERIALIZED VIEW name
       *              [REFRESH FAST|COMPLETE|FORCE] [ON DEMAND|ON COMMIT] AS select
       *
       * 三家都不支持 OR REPLACE，所以编辑已有对象只能先 DROP 再 CREATE。
       * 这会丢掉对象上的授权（GRANT），DROP 也会被"别的对象依赖它"挡住 ——
       * 两条都在前端提示里写清楚，不做静默 CASCADE。
       */
      const pgLikeMv = kind === 'postgres' || kind === 'kingbase'
      const oraLikeMv = kind === 'oracle' || kind === 'dm'
      if (!pgLikeMv && !oraLikeMv) throw new Error('这个数据库没有实体化视图')
      const fullMv = fullName(op.database, op.schema, op.name)
      const sql: string[] = []
      if (op.replace) sql.push(`DROP MATERIALIZED VIEW IF EXISTS ${fullMv}`)
      const headMv: string[] = ['CREATE MATERIALIZED VIEW', fullMv]
      let tailMv = ''
      if (pgLikeMv) {
        if (op.tablespace?.trim()) headMv.push(`TABLESPACE ${q(op.tablespace.trim())}`)
        headMv.push('AS')
        tailMv = op.withData === false ? '\nWITH NO DATA' : '\nWITH DATA'
      } else {
        if (op.refresh) headMv.push(`REFRESH ${op.refresh}`)
        if (op.refreshMode) headMv.push(op.refreshMode)
        headMv.push('AS')
      }
      sql.push(`${headMv.join(' ')}\n${op.query.trim().replace(/;\s*$/, '')}${tailMv}`)
      if (pgLikeMv && op.owner?.trim()) {
        sql.push(`ALTER MATERIALIZED VIEW ${fullMv} OWNER TO ${q(op.owner.trim())}`)
      }
      /*
       * 注释：PG / 金仓与 Oracle 都有 COMMENT ON MATERIALIZED VIEW；
       * 达梦没有这条语句（它的物化视图注释在字典里没有对应入口），不发。
       */
      if ((pgLikeMv || kind === 'oracle') && op.comment !== undefined) {
        const c = op.comment.trim()
        sql.push(`COMMENT ON MATERIALIZED VIEW ${fullMv} IS ${c ? quoteLiteral(c) : 'NULL'}`)
      }
      return { database: op.database, sql }
    }

    case 'refreshMatview': {
      /*
       * REFRESH MATERIALIZED VIEW 是 PG / 达梦都能直接发的语句；
       * Oracle 要调 DBMS_MVIEW.REFRESH（PL/SQL 块），不在这一条链上，
       * 前端也不会对 Oracle 显示这个入口。
       */
      if (kind !== 'postgres' && kind !== 'kingbase' && kind !== 'dm') {
        throw new Error('这个数据库请用查询标签刷新实体化视图')
      }
      return {
        database: op.database,
        sql: [`REFRESH MATERIALIZED VIEW ${fullName(op.database, op.schema, op.name)}`]
      }
    }

    case 'alterTable': {
      const full = fullName(op.database, op.schema, op.name)
      const sql: string[] = []

      for (const a of op.ops) {
        if (a.op === 'add') {
          const def = columnSql(kind, a.column)
          // 加列措辞各家不同：mssql 的 ADD 不写 COLUMN，oracle 整段要包括号
          if (kind === 'mssql') sql.push(`ALTER TABLE ${full} ADD ${def}`)
          else if (kind === 'oracle') sql.push(`ALTER TABLE ${full} ADD (${def})`)
          else sql.push(`ALTER TABLE ${full} ADD COLUMN ${def}`)
          // MySQL 的注释跟着列定义走，其余家要单独发一句，否则「加列时填的注释」直接丢了
          if (!MYSQL_LIKE.has(kind) && a.column.comment?.trim()) {
            sql.push(columnCommentSql(kind, full, a.column.name, a.column.comment, op.schema, op.name))
          }
        } else if (a.op === 'drop') {
          sql.push(`ALTER TABLE ${full} DROP COLUMN ${q(a.name)}`)
        } else if (MYSQL_LIKE.has(kind)) {
          // MODIFY 里带 PRIMARY KEY 会报错，主键得单独 ADD PRIMARY KEY，这里剥掉
          const c: ColumnDef = { ...a.column, primaryKey: undefined }
          sql.push(`ALTER TABLE ${full} MODIFY COLUMN ${columnSql(kind, c)}`)
        } else if (kind === 'dm') {
          /*
           * 达梦没有 PG 那三条 `ALTER COLUMN … TYPE / SET NOT NULL / SET DEFAULT`，
           * 那是别的库的语法。达梦（Oracle 口径）改列是 `MODIFY 列 类型 [NOT NULL] [DEFAULT x]`，
           * 而且是「整列重新定义」—— 只改默认值也得把类型和 NOT NULL 一起写全。
           *
           * 注释不在 MODIFY 里，达梦要独立发 COMMENT ON COLUMN；只改注释时
           * 绝不能顺手发一条 MODIFY，那等于把列定义重写一遍。
           */
          const c = a.column
          const p = a.prev
          const typeChanged = !p || p.type.trim() !== c.type.trim()
          const nullChanged = !p || (p.nullable === false) !== (c.nullable === false)
          const defChanged = !p || (p.defaultValue ?? '').trim() !== (c.defaultValue ?? '').trim()
          const cmtChanged = !p || (p.comment ?? '').trim() !== (c.comment ?? '').trim()

          if (p && !!p.autoIncrement !== !!c.autoIncrement) {
            throw new Error(
              `达梦不能在已有列上改「自增」：${c.name} 得删了重建，或者新建表时就设成标识列`
            )
          }
          if (typeChanged || nullChanged || defChanged) sql.push(dmModifySql(full, c))
          if (cmtChanged) sql.push(columnCommentSql('dm', full, c.name, c.comment))
        } else if (kind === 'mssql' || kind === 'oracle') {
          /*
           * SQL Server / Oracle 改列都是「整列重定义」，但措辞差很远：
           * · SQL Server：ALTER COLUMN c TYPE [NOT NULL]，DEFAULT 是独立约束要单独挂；
           * · Oracle：MODIFY (c TYPE [NOT NULL] [DEFAULT x])，一条写全。
           * 两家的 IDENTITY 都不能在已有列上开关，遇到了直接说明而不是发错语句。
           */
          const c = a.column
          const p = a.prev
          const typeChanged = !p || p.type.trim() !== c.type.trim()
          const nullChanged = !p || (p.nullable === false) !== (c.nullable === false)
          const defChanged = !p || (p.defaultValue ?? '').trim() !== (c.defaultValue ?? '').trim()
          const cmtChanged = !p || (p.comment ?? '').trim() !== (c.comment ?? '').trim()
          // Oracle 的「单位」是类型的一部分（VARCHAR2(n CHAR)），变了就得 MODIFY
          const unitChanged =
            kind === 'oracle' &&
            !!p &&
            (p.unit ?? '').trim().toUpperCase() !== (c.unit ?? '').trim().toUpperCase()

          if (p && !!p.autoIncrement !== !!c.autoIncrement) {
            throw new Error(
              `${kind === 'mssql' ? 'SQL Server' : 'Oracle'}不能在已有列上改「自增」：${c.name} 得删了重建`
            )
          }

          if (kind === 'mssql') {
            const hadDef = !!(p?.defaultValue ?? '').trim()
            const df = q(`DF_${op.name}_${c.name}`)
            // 列上挂着默认约束时 ALTER COLUMN 会报"被默认约束绑定"，改类型前先摘掉
            if (hadDef && (typeChanged || defChanged)) {
              sql.push(`ALTER TABLE ${full} DROP CONSTRAINT ${df}`)
            }
            // ALTER COLUMN 只认类型 + NULL/NOT NULL，不写 NULL 会悄悄把 NOT NULL 抹掉
            if (typeChanged || nullChanged) {
              sql.push(
                `ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} ${typeSql(kind, c)} ${
                  c.nullable === false ? 'NOT NULL' : 'NULL'
                }`
              )
            }
            if (defChanged && c.defaultValue?.trim()) {
              sql.push(
                `ALTER TABLE ${full} ADD CONSTRAINT ${df} DEFAULT ${c.defaultValue.trim()} FOR ${q(c.name)}`
              )
            }
          } else {
            // Oracle MODIFY：类型 / NOT NULL / DEFAULT 一条写全，空值即不改这一项
            if (typeChanged || nullChanged || defChanged || unitChanged) {
              const bits = [q(c.name), oracleTypeSql(c)]
              if (c.nullable === false) bits.push('NOT NULL')
              if (c.defaultValue?.trim()) bits.push(`DEFAULT ${c.defaultValue.trim()}`)
              sql.push(`ALTER TABLE ${full} MODIFY (${bits.join(' ')})`)
            }
            // INVISIBLE 是独立的列属性，跟类型 MODIFY 分开发，别把一条能成的语句搞复杂
            if (p && !!p.invisible !== !!c.invisible) {
              sql.push(`ALTER TABLE ${full} MODIFY (${q(c.name)} ${c.invisible ? 'INVISIBLE' : 'VISIBLE'})`)
            }
          }
          if (cmtChanged) {
            // SQL Server 改已有注释要先删再加，否则 ADD 会报"扩展属性已存在"
            if (kind === 'mssql' && p?.comment?.trim()) {
              sql.push(columnCommentSql(kind, full, c.name, '', op.schema, op.name))
            }
            // 新旧都没注释时别对不存在的属性发 DROP
            if (kind !== 'mssql' || c.comment?.trim() || p?.comment?.trim()) {
              sql.push(columnCommentSql(kind, full, c.name, c.comment, op.schema, op.name))
            }
          }
        } else {
          // PG 系没有 MODIFY，类型和约束要分开改
          const c = a.column
          const p = a.prev
          const pgLike = kind === 'postgres' || kind === 'kingbase'
          const wantIdentity = pgLike && !!c.autoIncrement
          const hadIdentity = !!p?.autoIncrement

          sql.push(`ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} TYPE ${typeSql(kind, c)}`)
          sql.push(
            `ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} ${c.nullable === false ? 'SET' : 'DROP'} NOT NULL`
          )

          /*
           * IDENTITY 的开关要单独发语句，PG 没有 "MODIFY 整列" 的写法。
           *
           * 顺序很讲究：ADD GENERATED 之前必须先把 DEFAULT 清掉（identity 列不允许
           * 同时有默认值），否则那句 ALTER 会报 "cannot have both a default and an
           * identity"。所以：
           *   新增 identity → DROP DEFAULT，再 ADD GENERATED …
           *   去掉 identity → 先 DROP IDENTITY，再按新的默认值 SET DEFAULT
           *   自增没变     → 维持原来的 DEFAULT 处理
           *
           * 没开 identity 时不能乱发 DROP IDENTITY —— 普通列上它虽然不报错，
           * 却是没必要的往返；更关键是别把用户手动设的默认值抹掉。
           */
          if (wantIdentity && !hadIdentity) {
            sql.push(`ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} DROP DEFAULT`)
            sql.push(
              `ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} ADD GENERATED BY DEFAULT AS IDENTITY`
            )
          } else if (!wantIdentity && hadIdentity) {
            sql.push(`ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} DROP IDENTITY IF EXISTS`)
            sql.push(
              `ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} ${
                c.defaultValue?.trim() ? `SET DEFAULT ${c.defaultValue.trim()}` : 'DROP DEFAULT'
              }`
            )
          } else {
            sql.push(
              `ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} ${
                c.defaultValue?.trim() && !wantIdentity
                  ? `SET DEFAULT ${c.defaultValue.trim()}`
                  : 'DROP DEFAULT'
              }`
            )
          }

          // 列注释是独立对象，ALTER COLUMN 管不到它
          if (!p || (p.comment ?? '').trim() !== (c.comment ?? '').trim()) {
            sql.push(columnCommentSql(kind, full, c.name, c.comment))
          }
        }
      }
      if (!sql.length) throw new Error('没有需要变更的字段')
      return { database: op.database, sql }
    }

    default:
      throw new Error('未支持的 DDL 操作')
  }
}

/**
 * 只生成 SQL，不执行。
 *
 * 预览和真正执行必须出自同一个 `buildDdl` —— 前端自己拼一份"看着差不多"的语句，
 * 预览里少了半句、保存时才报语法错，比不给预览更糟。
 * 生成失败（缺字段 / 这家库不支持某种对象）不抛错，把原因带回去就地显示。
 */
export async function previewDdl(
  sessionId: string,
  op: DdlOp
): Promise<{ sql: string[]; error?: string }> {
  const s = need(sessionId)
  try {
    // 和 runDdl 走同一条路：主键 / 文件组里的文件名要先把字典查出来，预览和执行才可能一模一样
    const fixed = await fillFilegroupFiles(s.raw, await fillPkName(s.raw, op))
    return { sql: buildDdl(s.driver.kind, fixed).sql }
  } catch (err) {
    return { sql: [], error: (err as Error).message }
  }
}

/**
 * 模式的属性（编辑模式表单回填）。
 *
 * 驱动没实现（达梦 / MySQL）不抛错，回一份只带名字 + note 的壳：
 * 界面上这块显示"这里读不到"，用户仍然能改名，而不是整个标签打不开。
 */
export async function schemaInfo(
  sessionId: string,
  database: string | undefined,
  schema: string
): Promise<SchemaInfo> {
  const s = need(sessionId)
  if (!s.driver.schemaInfo) {
    return { name: schema, note: '当前数据库读不到模式的所有者与注释' }
  }
  return s.driver.schemaInfo(database, schema)
}

/**
 * 用户的属性（编辑用户表单回填）。
 *
 * 驱动没实现（Redis、或某些库版本读不到字典）时回一份只带名字 + note 的壳：
 * 界面显示"这里读不到"，但密码框还能改，不至于整个标签打不开。
 */
export async function userInfo(
  sessionId: string,
  database: string | undefined,
  name: string,
  host?: string
): Promise<UserInfo> {
  const s = need(sessionId)
  if (!s.driver.userInfo) {
    return { name, host, note: '当前数据库读不到这个用户的详细属性' }
  }
  return s.driver.userInfo(database, name, host)
}

/** SQL Server 文件组。只有 mssql 驱动实现，其余家返回空数组（界面不显示这个分组） */
export async function filegroups(
  sessionId: string,
  database?: string
): Promise<FilegroupInfo[]> {
  const s = need(sessionId)
  if (!s.driver.filegroups) return []
  return s.driver.filegroups(database)
}

/** 概要文件名（Oracle / 达梦）。其余家返回空数组，表单上就不出现「概要文件」这一栏 */
export async function profiles(sessionId: string, database?: string): Promise<string[]> {
  const s = need(sessionId)
  if (!s.driver.profiles) return []
  return s.driver.profiles(database)
}

/**
 * 表上挂着的附属对象，给设计器的各个标签页回填。
 *
 * 驱动没实现就返回一份空壳 + note，而不是抛错：MySQL / 达梦的数据字典
 * 口径差得远，读不全的时候界面该说"这里读不到"，而不是让整个设计器打不开。
 */
export async function tableObjects(
  sessionId: string,
  database: string | undefined,
  schema: string,
  table: string
): Promise<TableObjects> {
  const s = need(sessionId)
  const empty: TableObjects = {
    indexes: [],
    constraints: [],
    rules: [],
    triggers: [],
    options: {}
  }
  if (!s.driver.tableObjects) {
    return { ...empty, note: '这个数据库类型暂不支持读取索引 / 约束，保存时只会写入你在这里新加的部分' }
  }
  try {
    return await s.driver.tableObjects(database, schema, table)
  } catch (err) {
    return { ...empty, note: '读取已有索引 / 约束失败：' + explainError(err) }
  }
}

/**
 * 表信息：行数 / 大小 / 索引数 / 注释。
 *
 * 驱动没实现或没权限时返回骨架（只有名字和列数），
 * 「数据字典」面板据此只显示读得到的那几行，不报错。
 */
export async function tableStats(
  sessionId: string,
  database: string | undefined,
  schema: string,
  table: string
): Promise<TableStats> {
  const s = need(sessionId)
  if (!s.driver.tableStats) return { schema, name: table, kind: 'table' }
  try {
    return await s.driver.tableStats(database, schema, table)
  } catch {
    return { schema, name: table, kind: 'table' }
  }
}

/**
 * 属性区几个下拉的候选：排序规则 + 用户自定义类型 + 本库可用的列类型。
 *
 * 驱动没实现、查不到、没权限，一律给空数组 —— 这几个下拉都允许手输，
 * 少几个候选不该让设计器打不开。
 */
export async function columnPicks(
  sessionId: string,
  database: string | undefined,
  schema: string
): Promise<ColumnPicks> {
  const s = need(sessionId)
  const empty: ColumnPicks = {
    collations: [],
    types: [],
    columnTypes: [],
    geomTypes: [],
    geomSrids: []
  }
  if (!s.driver.columnPicks) return empty
  try {
    return await s.driver.columnPicks(database, schema)
  } catch {
    return empty
  }
}

/**
 * 按关键字搜坐标系。
 *
 * 单独一条通道，不进 `columnPicks`：那张表八千多行，只在用户真去选 SRID 时
 * 才按关键字查，打开设计器时只取「本库已在用的」那几个。
 */
export async function geomSrids(
  sessionId: string,
  database: string | undefined,
  query: string,
  limit = 50
): Promise<GeomSridOption[]> {
  const s = need(sessionId)
  if (!s.driver.geomSrids) return []
  try {
    return await s.driver.geomSrids(database, query, limit)
  } catch {
    return []
  }
}

/**
 * 补上旧主键的约束名。
 *
 * PG 系与达梦删主键必须 `DROP CONSTRAINT <名字>`，而名字是数据库自己起的
 * （`t_pkey`、`PK_T_xxx`），前端读表结构时拿不到 —— 只能生成语句前现查一次。
 * MySQL 用 `DROP PRIMARY KEY`，固定叫 PRIMARY，不用查。
 *
 * 查不到不抛错：原样返回，让 buildDdl 报一句「没能取到原主键的约束名」——
 * 预览里能看见原因，比在执行前静默失败好定位。
 */
/**
 * 删文件组之前要把组里的文件名查出来。
 *
 * REMOVE FILEGROUP 不允许带着文件删，必须先 REMOVE FILE。文件名只有字典里有，
 * 所以这一步必须在拼语句**之前**做，而且预览与执行都要做 —— 否则预览显示的
 * 语句和真正跑的不是一回事，用户会以为少了一句。
 */
async function fillFilegroupFiles(d: DbDriver, op: DdlOp): Promise<DdlOp> {
  if (op.op !== 'dropFilegroup' || d.kind !== 'mssql' || op.files?.length) return op
  try {
    const list = d.filegroups ? await d.filegroups(op.database) : []
    const g = list.find((x) => x.name === op.name)
    return { ...op, files: (g?.files || []).map((f) => f.name) }
  } catch {
    // 查不到就按"没有文件"处理：REMOVE FILEGROUP 会由服务端给出真实原因
    return op
  }
}

async function fillPkName(d: DbDriver, op: DdlOp): Promise<DdlOp> {
  if (op.op !== 'primaryKey' || !op.prevColumns?.length || op.prevName) return op
  if (MYSQL_LIKE.has(d.kind)) return op

  try {
    if (d.kind === 'dm') {
      // 达梦的数据字典一律存大写，除非建表时用引号指定过小写；两边都 upper 一次最省事
      const r = await d.query(
        `select constraint_name from all_constraints
          where upper(owner) = ${quoteLiteral(op.schema.toUpperCase())}
            and upper(table_name) = ${quoteLiteral(op.name.toUpperCase())}
            and constraint_type = 'P'`,
        1
      )
      const n = r.rows[0]?.[0]
      return typeof n === 'string' && n ? { ...op, prevName: n } : op
    }
    if (d.kind === 'oracle') {
      // Oracle 和达梦一样走 ALL_CONSTRAINTS，名字默认大写
      const r = await d.query(
        `select constraint_name from all_constraints
          where upper(owner) = ${quoteLiteral(op.schema.toUpperCase())}
            and upper(table_name) = ${quoteLiteral(op.name.toUpperCase())}
            and constraint_type = 'P'`,
        1
      )
      const n = r.rows[0]?.[0]
      return typeof n === 'string' && n ? { ...op, prevName: n } : op
    }
    if (d.kind === 'mssql') {
      // SQL Server 的主键名在 sys.key_constraints 上，按 object_id 定位到表
      const full = `${quoteIdent(d.kind, op.schema)}.${quoteIdent(d.kind, op.name)}`
      const r = await d.query(
        `select kc.name from sys.key_constraints kc
          where kc.type = 'PK' and kc.parent_object_id = object_id(${quoteLiteral(full)})`,
        1
      )
      const n = r.rows[0]?.[0]
      return typeof n === 'string' && n ? { ...op, prevName: n } : op
    }
    // PG / 金仓：to_regclass 吃的是带引号的全名，模式或表名里有大写也不怕
    const r = await d.query(
      `select conname from pg_constraint
        where conrelid = to_regclass(${quoteLiteral(
          `${quoteIdent(d.kind, op.schema)}.${quoteIdent(d.kind, op.name)}`
        )}) and contype = 'p'`,
      1
    )
    const n = r.rows[0]?.[0]
    return typeof n === 'string' && n ? { ...op, prevName: n } : op
  } catch {
    return op
  }
}

/**
 * 执行一组结构化 DDL。库级操作在当前连接发，表/模式操作去目标库发。
 *
 * 整段独占：一次"新建表"会展开成 create table + 若干 comment / 索引，
 * 中间被别的语句插进去还好说，被一段事务卷进去就麻烦了。
 */
export async function runDdl(sessionId: string, op: DdlOp): Promise<void> {
  try {
    await exclusive(sessionId, async (d) => {
      // 主键的名字要先查出来才能拼 DROP，其余 op 原样返回
      const fixed = await fillFilegroupFiles(d, await fillPkName(d, op))
      const { database, sql } = buildDdl(d.kind, fixed)
      const targetDb = database || sessionDatabase(sessionId)
      /*
       * 库级语句必须在**库外面**执行：
       * - 建 / 删库本来就没有"当前库"可切；
       * - 改库（改表空间、改排序规则、SET READ_ONLY …）在 PG 里一旦连着目标库
       *   就会报 "cannot be executed from a connected database"，MySQL 虽然宽容，
       *   但统一走会话默认连接更稳。
       */
      const libraryLevel =
        op.op === 'createDatabase' || op.op === 'dropDatabase' || op.op === 'alterDatabase'
      /*
       * 逐条执行时把"跑到第几条"带进错误里。
       *
       * 一批 DDL 里前面几条已经生效了（MySQL 的 DDL 还会隐式提交，退不回去），
       * 只回一句服务端原文，用户不知道是整批没跑还是跑了一半 —— 尤其改触发器
       * 这种"先删后建"的批次，看到 `Trigger does not exist` 会以为是自己手滑。
       */
      let done = 0
      for (const st of sql) {
        try {
          if (d.queryIn && targetDb && !libraryLevel) {
            await d.queryIn(targetDb, st)
          } else {
            // 传 0 = 不要结果行：DDL 只关心成不成功，返回值本来也没人看
            await d.query(st, 0)
          }
        } catch (err) {
          const msg = (err as Error).message
          throw new Error(
            sql.length > 1
              ? `${msg}\n\n失败的语句（第 ${done + 1}/${sql.length} 条，前 ${done} 条已执行）：\n${st}`
              : msg
          )
        }
        done++
      }
    })
  } catch (err) {
    throw new Error(explainError(err))
  }
}

/**
 * 执行编辑器里的 SQL —— 可能是好几条。
 *
 * 三条规则：
 * ① **按分号拆开逐条跑**，不是整段丢给驱动。原因：MySQL 的多语句要求
 *    multipleStatements: true，那是 SQL 注入的经典入口；PG 虽然原生支持整段，
 *    但一次返回多个 ResultSet 时处理起来更乱。拆开跑，结果与错误都能精确到某一条。
 * ② **全部跑完，不因为第一条失败就收手**。批量 DDL（一整套建表脚本）要的是一份
 *    完整报告 —— "成功了 3 条、失败了 1 条、第 4 条因为什么失败"，而不是遇到
 *    第一个错就闭嘴，让人不知道后面还有多少没跑。
 * ③ **错误保留数据库原文**，不做"人话翻译"。DDL 报错里最有价值的就是
 *    `relation "xxx" already exists`、`column "yyy" of relation ... does not exist`
 *    这种精确措辞，翻成中文反而丢信息。翻译过的人话只用在连接失败、右键菜单
 *    那些"用户不知道下一步该干嘛"的地方。
 */
export async function execute(
  sessionId: string,
  sql: string,
  maxRows?: number
): Promise<ExecuteResult> {
  const statements = splitStatements(sql)
  if (!statements.length) return { results: [], durationMs: 0 }

  /*
   * 整段独占，不是逐条排队。
   *
   * 用户写的可能是一整个脚本：`begin; update ...; commit;`，或者一串有先后关系的
   * 建表 / 改表。逐条排队的话，两条之间可以插进别的标签发来的语句（甚至翻页的
   * select），插进事务里就跟着一起回滚了。这里按住整段，中途谁来都等。
   */
  return exclusive(sessionId, async (d) => {
    const t0 = nowMs()
    const results: QueryResult[] = []

    for (const st of statements) {
      const st0 = nowMs()
      try {
        results.push(await d.query(st, maxRows))
      } catch (err) {
        results.push({
          statement: st,
          columns: [],
          rows: [],
          rowCount: 0,
          durationMs: nowMs() - st0,
          error: rawErrorText(err)
        })
        // 这里没有 break —— 见上面第 ② 条
      }
    }

    return { results, durationMs: nowMs() - t0 }
  })
}

/**
 * 本表的外键列。驱动不支持或字典视图不可读时返回空数组 ——
 * 界面据此把外键列降级成普通输入框，而不是让整张表不能编辑。
 */
export async function listForeignKeys(
  sessionId: string,
  database: string | undefined,
  schema: string,
  table: string
): Promise<ForeignKeyInfo[]> {
  const s = need(sessionId)
  if (!s.driver.foreignKeys) return []
  try {
    return await s.driver.foreignKeys(database, schema, table)
  } catch {
    return []
  }
}

/**
 * 下面三个是 Redis 专属通道。
 *
 * 用 `instanceof` 判断而不是"kind 字段 + 类型断言"：别的驱动根本没这几个方法，
 * 拿到一个 PG 会话调 `redisKeys` 必须立刻报错，而不是在运行时怪异地失败。
 */
function asRedis(sessionId: string): RedisDriver {
  const s = need(sessionId)
  if (!(s.driver instanceof RedisDriver)) {
    throw new Error('当前连接不是 Redis，这个操作只对 Redis 有效')
  }
  return s.driver
}

export function redisKeys(
  sessionId: string,
  db: string,
  cursor?: string,
  pattern?: string,
  limit?: number
): Promise<RedisKeyPage> {
  return asRedis(sessionId).keys(db, cursor, pattern, limit)
}

export function redisValue(sessionId: string, db: string, key: string): Promise<RedisValue> {
  return asRedis(sessionId).value(db, key)
}

/** 整个库的 KEY / VALUE 列表。双击树上的库用它 */
export function redisKv(
  sessionId: string,
  db: string,
  cursor?: string,
  pattern?: string,
  limit?: number
): Promise<RedisKvPage> {
  return asRedis(sessionId).kvList(db, cursor, pattern, limit)
}

export function redisDel(sessionId: string, db: string, keys: string[]): Promise<number> {
  return asRedis(sessionId).del(db, keys)
}

/** 写 key / 改 TTL（复杂类型整块覆盖，比逐元素编辑安全） */
export function redisPut(sessionId: string, op: RedisWriteOp): Promise<void> {
  return asRedis(sessionId).put(op)
}

export function redisRename(
  sessionId: string,
  db: string,
  from: string,
  to: string
): Promise<void> {
  return asRedis(sessionId).rename(db, from, to)
}

export function redisExpire(
  sessionId: string,
  db: string,
  key: string,
  seconds: number
): Promise<void> {
  return asRedis(sessionId).expire(db, key, seconds)
}

/**
 * 这个关系能不能写。
 *
 * 拿不到就按"表可写"兜底：主体场景是表，误判只会让只读视图双击后报一次错，
 * 不会把数据写坏 —— 反方向（把表误判成只读）则是功能直接消失。
 */
export async function relationAccess(
  sessionId: string,
  database: string | undefined,
  schema: string,
  table: string
): Promise<RelationAccess> {
  const s = need(sessionId)
  const fallback: RelationAccess = { kind: 'table', updatable: true, viaTrigger: false }
  if (!s.driver.access) return fallback
  try {
    return await s.driver.access(database, schema, table)
  } catch {
    return fallback
  }
}

/**
 * 扩展目录。
 *
 * 不实现的数据库（MySQL / 达梦 / Redis）直接给 `supported:false`，
 * 而不是抛异常 —— 界面上这是"这家没有这功能"，不是错误。
 */
/**
 * 建库表单的候选值。
 *
 * 不支持 SQL 建库的两家给的是"为什么不行 + 该去哪儿"，而不是一句报错：
 * 达梦的库是实例级对象（要 dminit / DBCA，还得断开连接），
 * Redis 的逻辑库数量写死在 redis.conf 的 databases 里，改配置才能多一个。
 */
export async function databaseOptions(sessionId: string): Promise<DatabaseOptions> {
  const s = need(sessionId)
  const kind = s.driver.kind

  if (kind === 'dm') {
    return {
      supported: false,
      reason: '达梦的库是实例级对象，只能用 dminit / DBCA 在实例层创建（建库会断开当前连接）'
    }
  }
  if (kind === 'redis') {
    return {
      supported: false,
      reason: 'Redis 的库是逻辑分区，数量由 redis.conf 的 databases 决定，运行时不能新建'
    }
  }
  if (kind === 'oracle') {
    return { supported: false, reason: 'Oracle 不能用 SQL 建库，请用 DBCA 在实例层创建数据库' }
  }
  /*
   * SQL Server 也要候选值：常规页的排序规则 / 所有者、文件页的默认数据目录、
   * 恢复模式与兼容级别的预填值都得现查（见 drivers/mssql.ts）。
   * 查不到时驱动自己返回 supported: false，界面退化成"只填名字"。
   */
  if (!s.driver.databaseOptions) {
    return { supported: false, reason: '这个数据库不支持用 SQL 建库' }
  }

  try {
    return await s.driver.databaseOptions()
  } catch (err) {
    return { supported: false, reason: explainError(err) }
  }
}

/**
 * 一个库的当前属性（「编辑数据库」回填）。
 *
 * 和 schemaInfo / userInfo 一个套路：驱动没实现就回一份带 note 的壳，
 * 不抛错 —— 达梦 / Oracle / Redis 的"库"不是 SQL 层对象，本来就没有属性页。
 * 读取过程中的报错（没权限、库刚被删）同样折成 note，界面照常打开，
 * 只是页头多一行说明。
 */
export async function databaseInfo(sessionId: string, name: string): Promise<DatabaseInfo> {
  const s = need(sessionId)
  if (!s.driver.databaseInfo) {
    return { name, note: '这个数据库的库不是 SQL 层对象，读不到也改不了属性' }
  }
  try {
    return await s.driver.databaseInfo(name)
  } catch (err) {
    return { name, note: explainError(err) }
  }
}

export async function listExtensions(
  sessionId: string,
  database?: string
): Promise<ExtensionList> {
  const s = need(sessionId)
  if (!s.driver.extensions) {
    return { available: [], installed: [], supported: false, reason: '这个数据库没有扩展机制' }
  }
  try {
    return await s.driver.extensions(database)
  } catch (err) {
    return { available: [], installed: [], supported: false, reason: explainError(err) }
  }
}

/**
 * 装 / 卸扩展。
 *
 * 错误统一加一句前缀再抛：`create extension` 的原始报错往往是
 * `extension "x" is not available` 这种英文，后面跟一行 DETAIL，
 * 界面上只有一行位置，得先说清是哪个操作哪一项失败的。
 *
 * 成功要清掉这个库的函数 / 结构缓存：postgis 一次带进来几百个函数、
 * 还会建 `spatial_ref_sys` 表，不清的话补全和树上看到的仍是旧快照。
 */
export async function installExtension(
  sessionId: string,
  database: string | undefined,
  name: string
): Promise<void> {
  const s = need(sessionId)
  if (!s.driver.installExtension) throw new Error('这个数据库不支持安装扩展')
  try {
    await s.driver.installExtension(database, name)
    dropMetaCache(sessionId, database ?? s.database)
  } catch (err) {
    throw new Error(`安装 ${name} 失败：${explainError(err)}`)
  }
}

export async function removeExtension(
  sessionId: string,
  database: string | undefined,
  name: string
): Promise<void> {
  const s = need(sessionId)
  if (!s.driver.removeExtension) throw new Error('这个数据库不支持卸载扩展')
  try {
    await s.driver.removeExtension(database, name)
    dropMetaCache(sessionId, database ?? s.database)
  } catch (err) {
    throw new Error(`卸载 ${name} 失败：${explainError(err)}`)
  }
}

/** 元数据缓存按 `会话::库` 存的，扩展变了要按库清 */
function dropMetaCache(sessionId: string, database?: string): void {
  const key = `${sessionId}::${database ?? ''}`
  fnCache.delete(key)
  structCache.delete(key)
}

/**
 * 把字面量写成 SQL 里的样子。
 *
 * 不走占位符是因为驱动层只暴露 `query(sql)`，没有 param 通道；
 * 所有值都得在这里手工转义，所以三种基本类型各管一段，字符串一律走 quoteLiteral。
 *
 * `dataType` 只影响数组列：界面上看到的是 `[1,2]`（驱动把 JS 数组 JSON 化了），
 * 而 PG 认的数组文本格式是 `{1,2}` —— 原样当字符串写进去会报
 * `malformed array literal`，所以得先转一道。见 arrayLiteral()。
 */
function literalOf(kind: DbKind, v: Cell, dataType?: string): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'boolean') {
    // MySQL / SQL Server / Oracle 都没有真正的 boolean，一律用 1/0（Oracle 里存 NUMBER(1)）
    return MYSQL_LIKE.has(kind) || kind === 'mssql' || kind === 'oracle'
      ? v ? '1' : '0'
      : v ? 'true' : 'false'
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`不能写入非有限数值：${String(v)}`)
    return String(v)
  }
  if (isArrayType(dataType)) return arrayLiteral(kind, v)
  return quoteLiteral(v)
}

/** PG 系的数组类型：声明上是 `int8[]` / `numeric[][]`，系统表里偶尔是 `_int4` 这种内部名 */
function isArrayType(t?: string): boolean {
  if (!t) return false
  const s = t.trim()
  return s.endsWith('[]') || s.startsWith('_')
}

/**
 * 数组值 → 各家认的数组字面量。
 *
 * 界面上的数组值是 JSON（`toCell()` 把驱动返回的 JS 数组 JSON.stringify 了），
 * 而 PG / 金仓吃的是 `{1,2}` / `{"a","b"}`，两种写法必须在这里对齐。
 * 识别到用户直接写了 `{…}` 就原样放行 —— 那是数据库自己的语法，
 * 多维、空值、带引号的元素都由它自己解析，不要再转一遍。
 *
 * 元素一律加双引号（除了 NULL / 数字）：引号在 PG 数组输入里只表示"这是个字符串"，
 * 落到 int8[] 上会再按列类型转，所以 `'{"1","2"}'` 写进 int8[] 完全合法；
 * 而 int8 的大整数在 pg 驱动里本来就是字符串，一刀切加引号正好保住精度。
 */
function arrayLiteral(kind: DbKind, v: Cell): string {
  const text = String(v).trim()
  // MySQL / SQL Server 没有数组类型，达梦 / Oracle 的 VARRAY 也不是这套写法：
  // 不猜，原样交给数据库报错，比写进去一个错的形状安全
  if (MYSQL_LIKE.has(kind) || kind === 'mssql' || kind === 'dm' || kind === 'oracle') {
    return quoteLiteral(text)
  }
  if (text.startsWith('{') && text.endsWith('}')) return quoteLiteral(text)

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`「${text}」不是合法的数组：填 [1,2] 这种写法，或者 {1,2}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`「${text}」不是合法的数组：要一个用方括号包起来的列表`)
  }
  return quoteLiteral(`{${parsed.map(pgArrayElem).join(',')}}`)
}

/** 数组里的一个元素。嵌套数组（`numeric[][]`）靠递归摊平 */
function pgArrayElem(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (Array.isArray(v)) return `{${v.map(pgArrayElem).join(',')}}`
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`数组里不能有 ${String(v)}`)
    // JSON 解析出来已经不是整数了，说明原文超过了 2^53，静默写下去就是错数据
    if (!Number.isSafeInteger(v) && Number.isInteger(v)) {
      throw new Error(`数组里的整数 ${v} 超出精度，请改用 {…} 原生写法输入`)
    }
    return String(v)
  }
  if (typeof v === 'boolean') return v ? 't' : 'f'
  // 反斜杠和双引号是 PG 数组文本里仅有的两个转义字符
  return `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * 二进制字面量：界面上「导入文件」拿到的 base64 → 各家认的写法。
 *
 * 为什么不写成 `'\\x…'` 这种字符串：PG 里 `'\x1234'` 只有在显式 `::bytea` 或者
 * 列本身是 bytea 时才按十六进制解释，取决于 `standard_conforming_strings`；
 * `decode('…','hex')` 没有这层歧义。MySQL / 达梦也各有各的写法，压在这一层最省事。
 */
function binLiteral(kind: DbKind, base64: string): string {
  const hex = Buffer.from(base64, 'base64').toString('hex')
  if (MYSQL_LIKE.has(kind)) return `x'${hex}'`
  // Oracle 与达梦同宗，用 hextoraw；SQL Server 直接用 0x 前缀的二进制字面量
  if (kind === 'dm' || kind === 'oracle') return `hextoraw('${hex}')`
  if (kind === 'mssql') return `0x${hex}`
  return `decode('${hex}', 'hex')`
}

/**
 * 类型上不能参与 `=` 比较的列。
 *
 * 没有主键时只能靠整行值定位，可这些类型在 SQL 里根本没有等号：
 * PG 的 json / xml / 几何类型、Oracle 系的 LOB 都不行。硬塞进 where 会直接报
 * "operator does not exist"，所以先把它们剔掉，剩下的列继续用。
 */
const NO_EQ_TYPE =
  /^(json|xml|bytea|binary|varbinary|blob|longblob|mediumblob|tinyblob|image|raw|clob|nclob|long raw|geometry|geography|raster|point|line|lseg|box|path|polygon|circle|tsvector|tsquery)/i

/** 一张表（或视图）在 SQL 里的写法：MySQL 用库前缀，其余用模式前缀 */
function tableIdent(
  kind: DbKind,
  t: { database?: string; schema: string; table: string }
): string {
  const q = (n: string) => quoteIdent(kind, n)
  return MYSQL_LIKE.has(kind)
    ? t.database
      ? `${q(t.database)}.${q(t.table)}`
      : q(t.table)
    : `${q(t.schema)}.${q(t.table)}`
}

/** 定位一行要用的东西：update 和 delete 是同一套规则 */
interface RowLocator {
  database?: string
  schema: string
  table: string
  keyColumns: string[]
  keyValues: Cell[]
  matchRow?: { column: string; value: Cell }[]
}

/**
 * 拼出"正好指一行"的 where 条件。
 *
 * 定位一行的方式有两条路：
 *
 * 1. **有主键**（绝大多数表）：`where pk = v`。必须这样 —— `update t set c = v where c2 = x`
 *    里 c2 不唯一时一次改掉几百行，而结果区只显示改了 1 行，用户不知道自己闯了祸。
 *    要改的列本身可以是主键列：where 里用的 `v` 是界面上的**旧值**，
 *    新值走 set，所以 `update t set id = 5 where id = 3` 正是期望语义。
 * 2. **没有主键但可写**（无主键的表、带 INSTEAD OF 触发器的视图）：
 *    拿整行值拼 where，相当于乐观锁。执行前先数一次匹配行数：0 行说明记录被别人改了，
 *    多行说明存在完全重复的行、无法确认要动哪一条 —— 两种都拒绝。
 *
 * `skipColumn` 只给 update 用：要改的那一列不参与定位，它的旧值当条件是多余的。
 * delete 没有"正在改的列"，不传即可。
 *
 * 抽出来是因为 update / delete / 批量提交三条路要共用同一套定位与校验 ——
 * 删错行的代价比改错行更高，两边各写一份迟早会分叉。
 */
async function whereOf(
  d: DbDriver,
  loc: RowLocator,
  opts: { skipColumn?: string; verb?: string } = {}
): Promise<string> {
  const kind = d.kind
  const q = (n: string) => quoteIdent(kind, n)
  const verb = opts.verb ?? '改'

  const byKey = loc.keyColumns.length > 0
  if (byKey && loc.keyColumns.length !== loc.keyValues.length) {
    throw new Error('主键列与主键值数量不一致')
  }

  if (byKey) {
    return loc.keyColumns
      .map((c, i) => {
        const v = loc.keyValues[i]
        // 主键理论上不会是 null，但唯一索引当主键用的场景很难保证
        return v === null ? `${q(c)} is null` : `${q(c)} = ${literalOf(kind, v)}`
      })
      .join(' and ')
  }

  const row = (loc.matchRow ?? []).filter((c) => c.column !== opts.skipColumn)
  if (!row.length) throw new Error('没有主键，也没拿到整行数据，无法定位到一行')

  let usable = row
  try {
    const cols = await d.columns(loc.database, loc.schema, loc.table)
    const typeOf = new Map(cols.map((c) => [c.name, (c.dataType || '').trim()]))
    usable = row.filter((c) => {
      const t = typeOf.get(c.column)
      // 查不到类型的列保守留下：真报错时库里会指出是哪一列，比静默少定位一列安全
      if (!t) return true
      return !NO_EQ_TYPE.test(t) && !isArrayType(t)
    })
  } catch {
    /* 拿不到列类型就用全部列，交给数据库报错 */
  }
  if (!usable.length) {
    throw new Error('这些列都是大对象 / 几何类型，没法用来定位行')
  }

  const where = usable
    .map((c) =>
      c.value === null ? `${q(c.column)} is null` : `${q(c.column)} = ${literalOf(kind, c.value)}`
    )
    .join(' and ')

  const probe = await d.query(`select count(*) from ${tableIdent(kind, loc)} where ${where}`, 1)
  if (probe.error) throw new Error(probe.error)
  const n = Number(probe.rows?.[0]?.[0] ?? 0)
  if (n === 0) {
    throw new Error('没有匹配到行：这条记录可能已被别人修改或删除，刷新后再试')
  }
  if (n > 1) {
    throw new Error(
      `有 ${n} 行长得完全一样，无法确认要${verb}哪一条 —— 请直接写 SQL 带上你自己的条件`
    )
  }
  return where
}

/** 把一个格子的改动拼成 update 语句 */
async function buildUpdateSql(d: DbDriver, upd: CellUpdate): Promise<string> {
  const kind = d.kind
  const ident = tableIdent(kind, upd)
  const where = await whereOf(d, upd, { skipColumn: upd.column, verb: '改' })
  // bin 优先：那是「导入文件」给的真实字节，value 只是界面上那句摘要
  const val = upd.bin !== undefined
    ? binLiteral(kind, upd.bin)
    : literalOf(kind, upd.value, upd.dataType)
  return `update ${ident} set ${quoteIdent(kind, upd.column)} = ${val} where ${where}`
}

/**
 * 删一行。
 *
 * where 与 update 完全同源：有主键按主键，没有主键按整行乐观锁并数匹配行数。
 * 这条比 update 更不能放宽 —— update 定位错了还能再改回来，delete 定位错了
 * 那一行就没了。
 */
async function buildDeleteSql(d: DbDriver, del: RowDelete): Promise<string> {
  const where = await whereOf(d, del, { verb: '删' })
  return `delete from ${tableIdent(d.kind, del)} where ${where}`
}

/**
 * 插一行。
 *
 * **只写用户真正填过的列**，没填的不出现在语句里 —— 这样自增主键、默认值、
 * 触发器赋值的列都能正常工作。把整行（未填的当 NULL）都塞进去，自增主键会
 * 直接报 "null value in column id"，默认值也被冲成 NULL。
 */
function buildInsertSql(d: DbDriver, ins: RowInsert): string {
  const kind = d.kind
  const ident = tableIdent(kind, ins)
  if (!ins.values.length) {
    // 一列都没填：PG 系有标准的 default values；MySQL 是空列列表的写法。
    // 达梦跟 Oracle 一样不支持这两种，直接说清楚（界面上也不会走到：空行会被拦住）
    if (MYSQL_LIKE.has(kind)) return `insert into ${ident} () values ()`
    if (kind === 'dm' || kind === 'oracle') {
      throw new Error('新增行至少要填一列：达梦 / Oracle 不支持整行全默认的插入')
    }
    // PG 系和 SQL Server 都支持 DEFAULT VALUES
    return `insert into ${ident} default values`
  }
  const cols = ins.values.map((v) => quoteIdent(kind, v.column)).join(', ')
  const vals = ins.values
    .map((v) => (v.bin !== undefined ? binLiteral(kind, v.bin) : literalOf(kind, v.value, v.dataType)))
    .join(', ')
  return `insert into ${ident} (${cols}) values (${vals})`
}

/**
 * 取某一格几何的 WKT 全文（不带 `SRID=xxxx;` 前缀）。
 *
 * 「查看数据」的列表里几何列只放 EWKB 十六进制的**前 128 个字符** —— 面 / 线
 * 一页几十万顶点，转成文本既是几 MB 的字符串，又要过 IPC、再挂成 DOM 节点，
 * 换页时还一起还账。用户点开单元格预览时才走这里：**一次性只取那一行那一列**。
 *
 * 定位一行复用 update / delete 那套：有主键按主键，没有就整行乐观锁（会先数一遍匹配行数）。
 * 慢的只有几何本身（t_org 单行 4 MB / 约 0.5 秒），而这是用户主动点出来的，
 * 等得明白 —— 和"打开表就卡两秒"完全不是一回事。
 */
export async function readGeomValue(
  sessionId: string,
  req: GeomValueRequest
): Promise<GeomValueResult> {
  return exclusive(sessionId, async (d) => {
    const kind = d.kind
    const col = quoteIdent(kind, req.column)
    const where = await whereOf(d, req, { verb: '读' })
    /*
     * 达梦：空间字段底层是 ST_GEOMETRY 专有二进制，列表里保持原始字节；
     * 这里只给详情区现取一格 WKT，跟 PG 的 ST_AsText 一样只取那一行那一列。
     * 包名按新到旧试：DMGEO2（DM8 常见）→ DMGEO → 裸函数，只对「对象不存在」换下一个。
     */
    if (kind === 'dm') {
      const ident = tableIdent(kind, req)
      const t0 = Date.now()
      let lastErr: unknown = null
      for (const fn of ['DMGEO2.ST_AsText', 'DMGEO.ST_AsText', 'ST_AsText']) {
        try {
          const r = await d.query(`select ${fn}(${col}) as v from ${ident} where ${where}`, 1)
          if (r.error) throw new Error(r.error)
          const raw = r.rows?.[0]?.[0]
          const text = raw === null || raw === undefined ? null : String(raw)
          return {
            text,
            bytes: text ? Buffer.byteLength(text, 'utf8') : 0,
            ms: Date.now() - t0
          }
        } catch (err) {
          lastErr = err
          const msg = String((err as Error)?.message ?? err)
          // [-2207] 无法解析的成员访问表达式 = 这个库没装这个包 / 函数，换下一个候选
          if (!/\[-2207\]|无法解析的成员访问表达式/.test(msg)) break
        }
      }
      throw lastErr ?? new Error('取不到这一格的 WKT 文本')
    }
    if (kind === 'mssql' || kind === 'oracle') {
      throw new Error('这家数据库不支持把几何转成 WKT 文本（没有 PostGIS 那套空间函数）')
    }
    /*
     * `ST_AsText` 而不是 `ST_AsEWKT`：预览里要的是干净的 WKT（`MULTIPOLYGON(((...)))`），
     * 前面那段 `SRID=4527;` 只会占掉第一行、还容易被当成坐标序列的一部分复制走。
     * SRID 本身存在数据里，导出（SHP / SQL）时照样带着，这里不显示不等于丢了。
     */
    const expr = `ST_AsText(${col})`
    const ident = tableIdent(kind, req)

    const t0 = Date.now()
    const r = await d.query(`select ${expr} as v from ${ident} where ${where}`, 1)
    if (r.error) throw new Error(r.error)
    const raw = r.rows?.[0]?.[0]
    const text = raw === null || raw === undefined ? null : String(raw)
    return {
      text,
      bytes: text ? Buffer.byteLength(text, 'utf8') : 0,
      ms: Date.now() - t0
    }
  })
}

/**
 * 二进制列转文本 / 量字节的方言写法。
 *
 * 一律走"让数据库自己转十六进制"，而不是把 Buffer 一路搬回来：
 * 驱动层已经把二进制拍平成 `0x…` 的展示串（只有前 64 字节），拿不到原始字节；
 * 而 `encode` / `hex` / `rawtohex` 都是各家现成的函数，还能顺手用
 * `octet_length` / `length` 给出真实大小 —— 界面那句"共 N 字节"就来自这里。
 */
function byteExpr(kind: DbKind, col: string): { hex: string; len: string } {
  if (MYSQL_LIKE.has(kind)) return { hex: `hex(${col})`, len: `length(${col})` }
  if (kind === 'dm' || kind === 'oracle') return { hex: `rawtohex(${col})`, len: `lengthb(${col})` }
  // SQL Server 用 CONVERT(..., 2) 转十六进制串，DATALENGTH 量真实字节
  if (kind === 'mssql') return { hex: `CONVERT(varchar(max), ${col}, 2)`, len: `DATALENGTH(${col})` }
  return { hex: `encode(${col}, 'hex')`, len: `octet_length(${col})` }
}

/** 导出上限：再大的东西该用数据库自己的工具导，而不是塞进一个单元格面板 */
const MAX_BYTE_EXPORT = 64 * 1024 * 1024

/**
 * 读一格二进制内容的十六进制。
 *
 * 和 readGeom 同一套定位规则（有主键按主键，没有就整行乐观锁）；
 * 列表里那份 `0x…` 只是驱动拍平后的前 64 字节，真字节在这儿取。
 */
export async function readByteValue(
  sessionId: string,
  req: ByteValueRequest
): Promise<ByteValueResult> {
  return exclusive(sessionId, async (d) => {
    const kind = d.kind
    const col = quoteIdent(kind, req.column)
    const where = await whereOf(d, req, { verb: '读' })
    const ex = byteExpr(kind, col)
    const t0 = Date.now()
    const r = await d.query(
      `select ${ex.len} as n, ${ex.hex} as h from ${tableIdent(kind, req)} where ${where}`,
      1
    )
    if (r.error) throw new Error(r.error)
    const row = r.rows?.[0]
    if (!row) throw new Error('没有匹配到行：这条记录可能已被别人修改或删除，刷新后再试')
    const hex = row[1] === null || row[1] === undefined ? null : String(row[1])
    return { hex, bytes: Number(row[0] ?? 0), ms: Date.now() - t0 }
  })
}

/**
 * 把一格二进制内容写成文件，返回写入的字节数。
 *
 * 写盘放在主进程：几十 MB 的内容不过 IPC 来回两趟，失败也能第一时间报出来
 * （而不是"界面说成功了，文件其实没落下来"）。
 */
export async function writeByteFile(
  sessionId: string,
  req: ByteValueRequest,
  filePath: string
): Promise<number> {
  const r = await readByteValue(sessionId, req)
  if (r.hex === null) throw new Error('这一格是 NULL，没有内容可以导出')
  if (r.bytes > MAX_BYTE_EXPORT) {
    throw new Error(
      `这一格有 ${(r.bytes / 1024 / 1024).toFixed(0)} MB，超过 ${MAX_BYTE_EXPORT / 1024 / 1024} MB 上限`
    )
  }
  const buf = Buffer.from(r.hex, 'hex')
  writeFileSync(filePath, buf)
  return buf.length
}

/**
 * 改一个格子 —— 立即写库。
 * 界面已经改成"先攒草稿、点 √ 才提交"，走的是下面的 applyEdits；
 * 这个单条版本留给不需要批量的场合（以后可能有的快捷操作），逻辑与批量里的一条完全一致。
 *
 * 影响行数为 0 一律当失败：界面上那个旧值不能算"改成功了"。
 */
export async function updateCell(sessionId: string, upd: CellUpdate): Promise<QueryResult> {
  // "数一下匹配几行"和"update"必须连着走，中间插进别的语句就白数了
  return exclusive(sessionId, async (d) => {
    const sql = await buildUpdateSql(d, upd)
    const r = await d.query(sql, 1)
    if (r.error) throw new Error(r.error)
    if (!r.affectedRows) {
      throw new Error('没有匹配到行：这条记录可能已被别人修改或删除，刷新后再试')
    }
    return r
  })
}

/**
 * 提交一次 √ 下面的全部改动：改格子 / 删行 / 加行，装在一个事务里。
 *
 * 为什么必须是一个事务：改了三格，第二格撞了唯一约束 —— 如果三条各自自动提交，
 * 第三格没发、第一格已经落库，界面又只报了一句"提交失败"，用户没法判断到底改进去几条。
 * 事务里要么全成功、要么一条都没进。增删混在里面同理：删掉旧行、插入新行
 * 是一个动作的两半，只能一起成。
 *
 * `begin` / `commit` 用标准写法而不是驱动的专用 API：PG、金仓、MySQL、达梦都认，
 * 而查询本身走的是同一个 client，天然落在同一个连接的事务上下文里。
 *
 * **拼 SQL（含"匹配到几行"的探测）必须在事务内、一条一条地做。**
 * 同一行的多处改动是有关联的：先改了主键 / 定位列，后一条的 where 用的就是新值。
 * 之前把整批 SQL 先拼好再开事务，第二条的探测跑在第一条落库之前，
 * 于是"改 id + name 一起提交"必定被判成"没有匹配到行"。
 *
 * 顺序是 **改 → 删 → 插**：
 * - 删在插前面：把 id 3 删掉、再插一条 id 3，同一个事务里只有这个顺序才不撞唯一约束；
 * - 改在删前面：草稿是按界面上的行写的，先让用户看到"改成功了"，
 *   再让删除失败把整批回滚 —— 报错信息里行的内容还是他熟悉的那个。
 */
/**
 * 开启事务的语句。
 *
 * 达梦不认裸 `begin`（实测 DM8：`begin` 报 `[-2007] 语法分析出错`，第 1 行第 6 列），
 * 它吃的是 `start transaction`；`commit` / `rollback` 两种写法都与标准一致。
 * 不按方言分的话，达梦下任何一次提交改动（改格子 / 删行 / 加行）都会在校验前就挂掉。
 */
function txBeginSql(kind: DbKind): string {
  return kind === 'dm' ? 'start transaction' : 'begin'
}

export async function applyChanges(
  sessionId: string,
  changes: RowChanges
): Promise<RowChangeResult> {
  const edits = changes.edits ?? []
  const inserts = changes.inserts ?? []
  const deletes = changes.deletes ?? []
  if (!edits.length && !inserts.length && !deletes.length) {
    return { edited: 0, inserted: 0, deleted: 0 }
  }

  // 整段独占：从 begin 到 commit / rollback 之间绝不能让别的语句挤进来 ——
  // 挤进来的那条会落在这个事务里，提交时被一起写下去，回滚时一起消失
  return exclusive(sessionId, async (d) => {
    const begun = await d.query(txBeginSql(d.kind), 1)
    if (begun.error) throw new Error(begun.error)

    const out: RowChangeResult = { edited: 0, inserted: 0, deleted: 0 }
    try {
      for (const e of edits) {
        // 在事务内拼下一条：前面的改动对它可见，探测和 update 看到的也是同一份数据
        const sql = await buildUpdateSql(d, e)
        const r = await d.query(sql, 1)
        if (r.error) throw new Error(r.error)
        if (!r.affectedRows) {
          throw new Error('没有匹配到行：这条记录可能已被别人修改或删除，刷新后再试')
        }
        out.edited += r.affectedRows
      }

      for (const del of deletes) {
        const r = await d.query(await buildDeleteSql(d, del), 1)
        if (r.error) throw new Error(r.error)
        // delete 的 0 行不像 update 那么必然代表"定位失败"（可能刚被别人删了），
        // 但界面显示的那一行确实还在，所以照样当失败 —— 静默成功更难查
        if (!r.affectedRows) {
          throw new Error('要删的这行已经不在库里了：可能已被别人删除，刷新后再试')
        }
        out.deleted += r.affectedRows
      }

      for (const ins of inserts) {
        const r = await d.query(buildInsertSql(d, ins), 1)
        if (r.error) throw new Error(r.error)
        out.inserted += r.affectedRows ?? 1
      }

      const done = await d.query('commit', 1)
      if (done.error) throw new Error(done.error)
      return out
    } catch (err) {
      // 回滚本身失败没有可做的补救，原始错误更重要，别让它被覆盖掉
      await d.query('rollback', 1).catch(() => undefined)
      throw err
    }
  })
}

/**
 * 只提交格子改动的那条老路。
 *
 * 现在界面统一走 applyChanges，这里保留成一层薄包装：功能上等价，
 * 免得所有调用方都要包一个 `{ edits }`。
 */
export async function applyEdits(
  sessionId: string,
  edits: CellUpdate[]
): Promise<{ applied: number }> {
  const r = await applyChanges(sessionId, { edits })
  return { applied: r.edited }
}

/**
 * 数据库原始报错。
 *
 * `detail` / `hint` 是 PG 的附加信息（比如违反约束时到底哪一列冲突），
 * 它们本身就是给人看的原文，一并带上；不做任何措辞加工。
 */
function rawErrorText(err: unknown): string {
  const e = err as { message?: string; detail?: string; hint?: string }
  const head = e?.message ?? String(err)
  const extra = [e?.detail, e?.hint].filter(Boolean).join('\n')
  return extra ? `${head}\n${extra}` : head
}

export async function cancel(sessionId: string): Promise<boolean> {
  const s = sessions.get(sessionId)
  if (!s?.driver.cancel) return false
  return s.driver.cancel().catch(() => false)
}

/* ------------------------------------------------ 视图 / 函数的源码读写 */

/**
 * 视图和函数跟序列 / 类型 / 触发器不是一回事。
 *
 * 那三样是一组可以用表单摆平的属性（increment / labels / timing…），
 * 而视图和函数**本身就是一段 SQL**，拆成表单既拆不全也装不下 ——
 * 所以这里只给两件事：把定义原文读出来、把改完的原文执行回去。
 *
 * 方言差异全压在这一层，渲染层只见到一段可以直接编辑的语句。
 */

/** 对象的限定名（MySQL 用库前缀，PG 系用模式前缀）—— 按驱动的引号规则拼 */
function qualifiedName(
  kind: DbKind,
  database: string | undefined,
  schema: string,
  name: string
): string {
  const q = (n: string) => quoteIdent(kind, n)
  return MYSQL_LIKE.has(kind)
    ? `${database ? q(database) + '.' : ''}${q(name)}`
    : `${schema ? q(schema) + '.' : ''}${q(name)}`
}

/** 从驱动结果里抠出单个文本单元格 */
function firstText(r: QueryResult | undefined): string {
  if (r?.error) throw new Error(r.error)
  return String(r?.rows?.[0]?.[0] ?? '')
}

export async function objectSource(
  sessionId: string,
  t: SourceTarget
): Promise<SourceBody> {
  const s = need(sessionId)
  const kind = s.driver.kind
  const full = qualifiedName(kind, t.database, t.schema, t.name)

  if (kind === 'redis') throw new Error('Redis 没有视图和函数')

  // 达梦的函数体分散在 all_source 里，拼回来是个大工程，先只做视图
  if (kind === 'dm' && t.objectKind === 'function') {
    throw new Error('达梦的函数定义暂不支持在这里编辑，请用查询标签改')
  }

  const body = await exclusive(sessionId, async (d) => {
    /* --------------------- Oracle：过程 / 函数 / 包 --------------------- */
    /*
     * Oracle 没有 "get definition" 函数可用，源码只存在 DBA_SOURCE 这类字典视图里，
     * 一行一条、按 LINE 排序。要把行拼回去，并且第一行通常写作
     * `PACKAGE x AS` / `PROCEDURE x AS`，缺 `CREATE OR REPLACE`，得自己补上
     * 才算一条能执行的语句。
     *
     * 包是两段（规范 + 包体）。两段都读出来、用 SQL*Plus 的 `/` 分隔，
     * 这样编辑器里能看到完整定义，保存时也能分别重建。
     *
     * 权限兜底：DBA_SOURCE → ALL_SOURCE → USER_SOURCE（后者没有 OWNER 列）。
     */
    if (kind === 'oracle' && t.objectKind !== 'view' && t.objectKind !== 'matview') {
      /*
       * 同义词不在 DBA_SOURCE 里 —— 它就是字典表里的一行（指向哪个对象的哪个模式），
       * 定义是拼出来的，跟另外几类不是一条路。
       */
      if (t.objectKind === 'synonym') {
        const owner = t.schema.toUpperCase()
        const nm = t.name.toUpperCase()
        let row: QueryResult['rows'][number] | undefined
        for (const [v, w] of [
          ['dba_synonyms', `owner = ${quoteLiteral(owner)}`],
          ['all_synonyms', `owner = ${quoteLiteral(owner)}`],
          ['user_synonyms', '1 = 1']
        ]) {
          try {
            const r = await d.query(
              `select table_owner, table_name, db_link
                 from ${v}
                where ${w} and synonym_name = ${quoteLiteral(nm)}`,
              1
            )
            if (r.error) throw new Error(r.error)
            row = r.rows?.[0]
            if (row) break
          } catch {
            /* 没有这张字典的权限，换下一层 */
          }
        }
        if (!row) throw new Error('读不到这个同义词（可能已被删掉，或没有字典权限）')
        const q = (x: unknown) => quoteIdent('oracle', String(x ?? ''))
        const link = row[2] ? `@${String(row[2])}` : ''
        return {
          sql: `create or replace synonym ${q(owner)}.${q(nm)} for ${q(row[0])}.${q(row[1])}${link}`
        }
      }

      const types =
        t.objectKind === 'package'
          ? ['PACKAGE', 'PACKAGE BODY']
          : t.objectKind === 'type'
            ? ['TYPE', 'TYPE BODY']
            : t.objectKind === 'trigger'
              ? ['TRIGGER']
              : ['FUNCTION', 'PROCEDURE']
      const owner = quoteLiteral(t.schema.toUpperCase())
      const nm = quoteLiteral(t.name.toUpperCase())
      const load = async (view: string, where: string): Promise<QueryResult['rows']> => {
        const r = await d.query(
          `select "TYPE" as k, text as t
             from ${view}
            where ${where}
              and name = ${nm}
              and "TYPE" in (${types.map(quoteLiteral).join(', ')})
            order by case "TYPE" when 'PACKAGE' then 0 else 1 end, "TYPE", line`,
          4000
        )
        if (r.error) throw new Error(r.error)
        return r.rows ?? []
      }
      let rows: QueryResult['rows'] = []
      for (const [v, w] of [
        ['dba_source', `owner = ${owner}`],
        ['all_source', `owner = ${owner}`],
        ['user_source', '1 = 1']
      ]) {
        try {
          rows = await load(v, w)
          if (rows.length) break
        } catch {
          /* 没有这张字典的权限，换下一层 */
        }
      }
      if (!rows.length) throw new Error('读不到这个对象的源码（可能没有 DBA_SOURCE 权限）')

      // 同一类型内按行号连续，类型之间切开 —— 包规范和包体就是两段
      const blocks: string[] = []
      let cur = ''
      let curType = ''
      for (const row of rows) {
        const k = String(row[0] ?? '')
        if (cur && k !== curType) {
          blocks.push(cur.trim())
          cur = ''
        }
        curType = k
        /*
         * DBA_SOURCE.TEXT 每一行自带换行符，再补一个 `\n` 就会变成双倍行距 ——
         * 编辑器里读出来的函数 / 包 / 触发器定义会平白多出一倍空行。
         */
        cur += `${String(row[1] ?? '').replace(/\r?\n$/, '')}\n`
      }
      if (cur.trim()) blocks.push(cur.trim())

      const sql = blocks
        .map((b) => (/^\s*create\b/i.test(b) ? b : `create or replace ${b}`))
        .join('\n/\n')
      return {
        sql,
        note:
          blocks.length > 1
            ? '这个对象有规范与主体两段（包规范 / 包体、类型 / 类型体）；保存时会按顺序依次重建，先规范后主体'
            : undefined
      }
    }

    /* ----------------- MySQL 的存储过程 / 事件 ----------------- */
    if (MYSQL_LIKE.has(kind) && (t.objectKind === 'procedure' || t.objectKind === 'event')) {
      const r = await d.query(`show create ${t.objectKind} ${full}`, 1)
      if (r.error) throw new Error(r.error)
      /*
       * 不能取最后一列。SHOW CREATE PROCEDURE / EVENT 回来的是
       * [名字, sql_mode, 定义, character_set_client, collation_connection, 库排序]，
       * 定义夹在中间；按列名找 `Create Procedure` / `Create Event` 才稳。
       */
      const at = r.columns.findIndex((c) => /^create\b/i.test(c.name))
      const row = r.rows?.[0] ?? []
      const text = String(row[at >= 0 ? at : row.length - 3] ?? '')
      if (!text) throw new Error('读不到这个对象的定义（可能是权限不足）')
      return {
        sql: text,
        note: `MySQL 不支持 CREATE OR REPLACE ${t.objectKind.toUpperCase()}，保存时会先删掉再建（对象上的授权会丢失）`
      }
    }

    /* ----------------- SQL Server 的存储过程 ----------------- */
    if (kind === 'mssql' && t.objectKind === 'procedure') {
      const q = (n: string) => quoteIdent('mssql', n)
      const target = [t.database, t.schema, t.name]
        .filter(Boolean)
        .map((x) => q(String(x)))
        .join('.')
      /*
       * 树上一个连接能展开多个库，definition 必须去目标库的 sys.sql_modules 里取；
       * OBJECT_ID 吃三段名，返回的正是目标库里那个对象的 id。
       */
      const r = await d.query(
        `select m.definition
           from ${t.database ? q(t.database) + '.' : ''}sys.sql_modules m
          where m.object_id = OBJECT_ID(${quoteLiteral(target)})`,
        1
      )
      const text = firstText(r)
      if (!text) throw new Error('读不到这个存储过程的定义（可能是加密存储过程）')
      return {
        sql: text.trim(),
        note: '保存时会把 CREATE PROCEDURE 改写成 CREATE OR ALTER（需要 SQL Server 2016 SP1 及以上）'
      }
    }

    /* ---------------------------- 实体化视图 ---------------------------- */
    /*
     * 实体化视图的定义也只是一段 SELECT，但读法和视图不同：
     *   · PG / 金仓：pg_get_viewdef 对 relkind='m' 同样有效，外面套
     *     `create materialized view` 壳（前端按这个壳剥掉，只留 SELECT）；
     *   · Oracle / 达梦：ALL_MVIEWS.QUERY 存的就是定义体（达梦兼容 Oracle 字典）；
     *   · MySQL / SQL Server 没有这个对象，树里也不会出现，落到这里说明调用方传错了。
     */
    if (t.objectKind === 'matview') {
      if (kind === 'postgres' || kind === 'kingbase') {
        const r = await d.query(
          `select pg_get_viewdef(${quoteLiteral(full)}::regclass, true) as d`,
          1
        )
        const def = firstText(r).trim().replace(/;\s*$/, '')
        if (!def) throw new Error('读不到这个实体化视图的定义')
        return { sql: `create materialized view ${full} as\n${def}` }
      }
      if (kind === 'oracle' || kind === 'dm') {
        const owner = quoteLiteral(t.schema.toUpperCase())
        const nm = quoteLiteral(t.name.toUpperCase())
        const r = await d.query(
          `select query from all_mviews where owner = ${owner} and mview_name = ${nm}`,
          1
        )
        if (r.error) throw new Error(r.error)
        const text = firstText(r).trim().replace(/;\s*$/, '')
        if (!text) throw new Error('读不到这个实体化视图的定义（ALL_MVIEWS.QUERY 为空）')
        return { sql: `create materialized view ${full} as\n${text}` }
      }
      throw new Error('这个数据库没有实体化视图')
    }

    /* ------------------------------- 视图 ------------------------------- */
    if (t.objectKind === 'view') {
      if (MYSQL_LIKE.has(kind)) {
        // information_schema.views.view_definition 在 definer 不是自己时会返回空，
        // SHOW CREATE VIEW 则总是给完整语句（含 ALGORITHM / DEFINER / SQL SECURITY）
        const r = await d.query(`show create view ${full}`, 1)
        if (r.error) throw new Error(r.error)
        const row = r.rows?.[0] ?? []
        const text = String(row[row.length - 1] ?? '')
        if (!text) throw new Error('这个视图没有定义可读（可能是权限不足）')
        // MySQL 支持 CREATE OR REPLACE VIEW，直接改开头就能覆盖原名
        return {
          sql: text.replace(/^create\b/i, 'create or replace'),
          note: 'MySQL 的 SHOW CREATE VIEW 会带上创建者的 DEFINER；改成别人的账号可能没有权限'
        }
      }

      if (kind === 'dm') {
        const r = await d.query(
          `select text from all_views
            where owner = ${quoteLiteral(t.schema.toUpperCase())}
              and view_name = ${quoteLiteral(t.name.toUpperCase())}`,
          1
        )
        const text = firstText(r)
        if (!text) throw new Error('读不到这个视图的定义（all_views.text 为空）')
        return { sql: text.trim() }
      }

      // PG / 金仓：pg_get_viewdef 给的是 select 体，外面那层名字得自己补
      const r = await d.query(
        `select pg_get_viewdef(${quoteLiteral(full)}::regclass, true) as d`,
        1
      )
      const def = firstText(r).trim().replace(/;\s*$/, '')
      if (!def) throw new Error('读不到这个视图的定义')
      return { sql: `create or replace view ${full} as\n${def}` }
    }

    /* ------------------------------- 函数 ------------------------------- */
    if (MYSQL_LIKE.has(kind)) {
      const r = await d.query(`show create function ${full}`, 1)
      if (r.error) throw new Error(r.error)
      const row = r.rows?.[0] ?? []
      const text = String(row[row.length - 1] ?? '')
      if (!text) throw new Error('读不到这个函数的定义（可能是权限不足）')
      return {
        // 保存时主进程会先 drop 再 create —— MySQL 没有 CREATE OR REPLACE FUNCTION
        sql: text,
        note: 'MySQL 不支持 CREATE OR REPLACE FUNCTION，保存时会先删掉再建（函数上的授权会丢失）'
      }
    }

    // PG / 金仓：pg_get_functiondef 直接给完整的 CREATE OR REPLACE FUNCTION
    const r = await d.query(
      `select pg_get_functiondef(p.oid) as d,
              pg_get_function_identity_arguments(p.oid) as a
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = ${quoteLiteral(t.schema)}
          and p.proname = ${quoteLiteral(t.name)}
        order by p.oid`,
      200
    )
    if (r.error) throw new Error(r.error)
    const rows = r.rows ?? []
    if (!rows.length) throw new Error('找不到这个函数（可能刚刚被删了）')
    const sql = String(rows[0][0] ?? '').trim()
    if (!sql) throw new Error('读不到这个函数的定义')
    const note =
      rows.length > 1
        ? `这个函数有 ${rows.length} 个重载；编辑器里是第一个 (${String(
            rows[0][1] ?? ''
          )})，保存只影响它`
        : undefined
    return { sql, note }
  })

  return body
}

export async function saveObjectSource(
  sessionId: string,
  t: SourceTarget,
  text: string
): Promise<void> {
  const raw = text.trim()
  /*
   * Oracle 的 PL/SQL 块不能砍末尾分号：`END;` 那个分号是块结束符，
   * 砍掉之后 CREATE PROCEDURE 就是半句话。其它库的 DDL 带一个多余分号
   * 反而会被驱动当成两条语句，所以只对 Oracle 保留。
   */
  const body = need(sessionId).driver.kind === 'oracle' ? raw : raw.replace(/;\s*$/, '')
  if (!body) throw new Error('定义不能为空')

  try {
    await exclusive(sessionId, async (d) => {
      const kind = d.kind
      const full = qualifiedName(kind, t.database, t.schema, t.name)
      let sql = body

      /*
       * Oracle 的包 / 过程 / 函数里到处是分号（声明段、内部的每条语句、END;），
       * 按分号切会把一个块切成十几段，每一段都跑不起来。所以这里整块执行，
       * 块与块之间用 SQL*Plus 的 `/` 分隔（objectSource 就是这么拼的，
       * 用户在编辑器里手写一段也能识别）。
       */
      if (kind === 'oracle') {
        for (const raw of splitOracleBlocks(sql)) {
          /*
           * 纯 DDL（CREATE TYPE … / CREATE SYNONYM …）发过去不能带结尾分号 ——
           * oracledb 会当成多余字符报 ORA-00911。PL/SQL 块的 `END;` 是块的一部分，
           * 必须留着；所以只剥"不是以 end; 收尾"的那些。
           */
          const blk = /end\s*;\s*$/i.test(raw) ? raw : raw.replace(/;\s*$/, '')
          const r = await d.query(blk, 0)
          if (r.error) throw new Error(r.error)
        }
        return
      }

      /*
       * 过程 / 包 / 事件是"一个整体"，不能按分号切。
       *
       * MySQL 和 SQL Server 的过程体都是 BEGIN … END，里面每条语句都以分号结尾；
       * 切完之后第一段是 `create procedure x as begin select 1`，第二段是 `end`，
       * 两条都跑不动。这类对象整段发给驱动 —— 驱动把整串当一个 COM_QUERY
       * 发过去，服务端自己按块结构解析分号。
       */
      if (
        t.objectKind === 'procedure' ||
        t.objectKind === 'package' ||
        t.objectKind === 'event'
      ) {
        let one = sql
        if (kind === 'mssql' && t.objectKind === 'procedure') {
          one = one.replace(
            /^(\s*)create\s+(?:proc(?:edure)?)\b/i,
            '$1create or alter procedure'
          )
        }
        if (MYSQL_LIKE.has(kind)) {
          const drop = await d.query(`drop ${t.objectKind} if exists ${full}`, 0)
          if (drop.error) throw new Error(drop.error)
        }
        const r = await d.query(one, 0)
        if (r.error) throw new Error(r.error)
        return
      }

      /*
       * 只写了 select 的情况。
       *
       * 编辑器里给的是整段 `create or replace view … as select …`，但真有人会把它
       * 删到只剩查询体再保存。视图这里能救：补上名字包一层。函数不行 ——
       * 参数表、返回类型、语言都在外面，缺了就不是一个函数了，让它报错更诚实。
       */
      const head = sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/, '').slice(0, 12)
      if (t.objectKind === 'view' && !/^(create|alter|drop)\b/i.test(head)) {
        sql = `create or replace view ${full} as\n${body}`
      }

      for (const st of splitStatements(sql)) {
        /*
         * MySQL 的函数只能"先删后建"。
         * 不先 drop 会直接撞 `FUNCTION xxx already exists`；而 IF EXISTS 保证第一次
         * 保存（或者对象已经被别人删了）也不会半路失败。
         */
        if (
          MYSQL_LIKE.has(kind) &&
          t.objectKind === 'function' &&
          /^create\b/i.test(st.trim()) &&
          !/^create\s+or\s+replace/i.test(st.trim())
        ) {
          const drop = await d.query(`drop function if exists ${full}`, 0)
          if (drop.error) throw new Error(drop.error)
        }
        const r = await d.query(st, 0)
        if (r.error) throw new Error(r.error)
      }
    })
  } catch (err) {
    throw new Error(explainError(err))
  }
}

/**
 * Oracle 的 PL/SQL 块拆分。
 *
 * 两条路：
 *   · 编辑器里带 `/` 分隔行（objectSource 读包时就是这么拼的）—— 按它切；
 *   · 用户自己写的、或者只有一个对象 —— 按行首的 `create [or replace] xxx` 切。
 *
 * 为什么不按分号切：`BEGIN … ; … ; END;` 里每个分号都是语法的一部分。
 */
function splitOracleBlocks(text: string): string[] {
  const bySlash = text
    .split(/\n\s*\/\s*(?:\n|$)/)
    .map((x) => x.trim())
    .filter(Boolean)
  if (bySlash.length > 1) return bySlash

  const one = bySlash[0] ?? ''
  const lines = one.split('\n')
  const starts: number[] = []
  lines.forEach((ln, i) => {
    if (
      /^\s*create\s+(or\s+replace\s+)?(package|procedure|function|trigger|type|view|synonym)\b/i.test(
        ln
      )
    ) {
      starts.push(i)
    }
  })
  if (starts.length <= 1) return [one]
  return starts
    .map((at, i) => lines.slice(at, starts[i + 1] ?? lines.length).join('\n').trim())
    .filter(Boolean)
}

/* ---------------------------------------------------------------- 导出 / 导入 */

/**
 * 导出一个库（PG 系是模式，MySQL 是库）成一份 .sql 文本。
 *
 * DDL 走设计器那套 buildDdl：导出的建表语句必须和界面上"编辑表结构 → SQL 预览"
 * 里看到的一模一样，否则同一张表在程序里是一次性建对的、导出的脚本却圆不回去。
 */
export async function dumpDatabase(
  sessionId: string,
  req: DumpRequest,
  task?: IoReporter
): Promise<DumpResult> {
  const s = need(sessionId)
  if (s.driver.kind === 'redis') throw new Error('Redis 不支持导出为 SQL 脚本')

  const result = await dumpSchema(
    {
      kind: s.driver.kind,
      database: req.database ?? s.database,
      schema: req.schema,
      run: <T>(fn: (d: DbDriver) => Promise<T>) => exclusive(sessionId, fn),
      buildDdl: (op) => buildDdl(s.driver.kind, op).sql,
      task
    },
    req.mode
  )

  if (req.format !== 'dump') return { ...result, format: 'sql' }

  /*
   * 打包成归档。压缩一份几十 MB 的文本要几百毫秒到几秒，得先跟面板说一声 ——
   * 不然进度条会停在 100% 不动，看着像卡死。
   */
  task?.progress({ phase: 'write', done: 1, total: 1, text: '打包成 dump 归档' })
  const zip = packDump(result.sql, {
    kind: s.driver.kind,
    database: req.database ?? s.database,
    schema: req.schema,
    mode: req.mode,
    tables: result.tables,
    rows: result.rows,
    views: result.views,
    exportedAt: new Date().toLocaleString('zh-CN', { hour12: false })
  })

  return {
    ...result,
    sql: '',
    base64: zip.toString('base64'),
    fileName: result.fileName.replace(/\.sql$/, '.dump'),
    format: 'dump'
  }
}

/**
 * 导入一份 .sql 脚本。
 *
 * 遇错即停：这是"恢复一整个库"，不是随手跑两行调试 SQL。跑到第 37 条撞上语法错
 * 还把剩下 4000 条跑完，只会让库进入一半新一半旧的中间态，且错误信息被后面
 * 几十个连带失败的报错淹掉。停在第 37 条、把它原文带回去，人一次就能改对。
 */
export async function importSql(
  sessionId: string,
  req: ImportRequest,
  task?: IoReporter
): Promise<ImportResult> {
  const s = need(sessionId)
  if (s.driver.kind === 'redis') throw new Error('Redis 不支持导入 SQL 脚本')

  const statements = splitStatements(req.sql)
  if (!statements.length) throw new Error('这个文件里没有可执行的语句')
  const t0 = nowMs()

  return exclusive(sessionId, async (d) => {
    const kind = d.kind

    /*
     * 先把"这段脚本该落哪个模式"摆好。
     * 导出的脚本里对象都带模式前缀，但脚本里也可能有裸表名（用户手写的），
     * 不设 search_path 就会落到 public 里，让人以为"导入成功了但树上看不到"。
     */
    /*
     * 改 search_path 之前先记下原来的，导完还回去。
     *
     * 这是"导入一次之后整个程序变得怪怪的"的根源：search_path 是**会话级**设置，
     * 导入时把它设成目标模式、不还原，这个连接之后所有不带模式前缀的调用都会失效 ——
     * 最典型的是 PostGIS 的 ST_AsText / ST_Transform 全在 public 里，
     * 地图、Shapefile 导出会突然报 function does not exist，而重连一下又好了。
     */
    let prevPath = ''
    if (kind === 'postgres' || kind === 'kingbase') {
      const cur = await d.query('show search_path', 1)
      prevPath = cur.rows?.[0]?.[0] ? String(cur.rows[0][0]) : ''
    }

    if (MYSQL_LIKE.has(kind)) {
      if (req.database) await d.query(`use ${quoteIdent(kind, req.database)}`, 0)
    } else if (req.schema && kind !== 'mssql' && kind !== 'oracle') {
      // mssql / oracle 没有 search_path，脚本里用全限定名，不该发这句 PG 专属设置
      const setup =
        kind === 'dm'
          ? `set schema ${quoteIdent(kind, req.schema)}`
          : `set search_path to ${quoteIdent(kind, req.schema)}`
      // 设失败不该拦住导入：脚本里全是全限定名时它本来就用不上
      await d.query(setup, 0)
    }

    const restore = async (): Promise<void> => {
      if (!prevPath) return
      await d.query(`set search_path to ${prevPath}`, 0).catch(() => undefined)
    }

    let executed = 0
    task?.progress({ phase: 'write', done: 0, total: statements.length, text: '开始执行' })
    try {
      for (let i = 0; i < statements.length; i++) {
        const one = statements[i]
        // 每条语句之前是唯一的停顿点：暂停在这里等，取消在这里抛
        await task?.gate()
        const key = `s${i}`
        const t1 = nowMs()
        task?.stmt({ key, index: i + 1, total: statements.length, sql: one })
        try {
          const r = await d.query(one, 0)
          if (r.error) {
            task?.stmt({
              key,
              index: i + 1,
              total: statements.length,
              sql: one,
              ok: false,
              error: r.error,
              ms: nowMs() - t1
            })
            task?.progress({
              phase: 'write',
              done: i + 1,
              total: statements.length,
              text: `第 ${i + 1} 条失败`
            })
            return {
              total: statements.length,
              executed,
              failedAt: i + 1,
              error: r.error,
              durationMs: nowMs() - t0
            }
          }
          executed++
          task?.stmt({
            key,
            index: i + 1,
            total: statements.length,
            sql: one,
            ok: true,
            rows: r.affectedRows,
            ms: nowMs() - t1
          })
          task?.progress({
            phase: 'write',
            done: i + 1,
            total: statements.length,
            text: `已执行 ${executed} 条`
          })
        } catch (err) {
          if (isCancelled(err)) throw err
          const msg = rawErrorText(err)
          task?.stmt({
            key,
            index: i + 1,
            total: statements.length,
            sql: one,
            ok: false,
            error: msg,
            ms: nowMs() - t1
          })
          task?.progress({
            phase: 'write',
            done: i + 1,
            total: statements.length,
            text: `第 ${i + 1} 条失败`
          })
          return {
            total: statements.length,
            executed,
            failedAt: i + 1,
            error: msg,
            durationMs: nowMs() - t0
          }
        }
      }

      return { total: statements.length, executed, durationMs: nowMs() - t0 }
    } finally {
      await restore()
    }
  })
}


/* -------------------------------------------------------- 单表导出 / 导入 */

/** 单表这一族共用：同一套独占通道 + 同一份 DumpCtx 形状 */
function tableCtx(
  sessionId: string,
  req: TableIoRequest,
  task?: IoReporter
): TableIoContext {
  const s = need(sessionId)
  return {
    kind: s.driver.kind,
    run: <T>(fn: (d: DbDriver) => Promise<T>) => exclusive(sessionId, fn),
    task
  }
}

/**
 * 单表导出成 .sql。
 *
 * 复用库级那套 `dumpSchema`，只是把 `onlyTable` 立起来 ——
 * 同一个函数出的建表语句才跟「编辑表结构 → SQL 预览」逐字一致；
 * 另写一份"单表版"迟早会和设计器对不上（多一个分号、少一个 collate）。
 */
export async function dumpTable(
  sessionId: string,
  req: TableDumpRequest,
  task?: IoReporter
): Promise<DumpResult> {
  const s = need(sessionId)
  if (s.driver.kind === 'redis') throw new Error('Redis 不支持导出为 SQL 脚本')

  return dumpSchema(
    {
      kind: s.driver.kind,
      database: req.database ?? s.database,
      schema: req.schema,
      onlyTable: req.table,
      run: <T>(fn: (d: DbDriver) => Promise<T>) => exclusive(sessionId, fn),
      buildDdl: (op) => buildDdl(s.driver.kind, op).sql,
      task
    },
    req.mode
  )
}

export async function exportTableCsv(
  sessionId: string,
  req: TableIoRequest,
  task?: IoReporter
): Promise<CsvExportResult> {
  if (need(sessionId).driver.kind === 'redis') throw new Error('Redis 没有表结构，导不出 CSV')
  return csvExportImpl(tableCtx(sessionId, req, task), req)
}

export async function exportTableXlsx(
  sessionId: string,
  req: TableIoRequest,
  task?: IoReporter
): Promise<XlsxExportResult> {
  if (need(sessionId).driver.kind === 'redis') throw new Error('Redis 没有表结构，导不出 Excel')
  return xlsxExportImpl(tableCtx(sessionId, req, task), req)
}

export async function exportTableShp(
  sessionId: string,
  req: TableIoRequest,
  task?: IoReporter
): Promise<ShpExportResult> {
  if (need(sessionId).driver.kind === 'redis') throw new Error('Redis 没有表结构，导不出 Shapefile')
  return shpExportImpl(tableCtx(sessionId, req, task), req)
}

export async function importTableCsv(
  sessionId: string,
  req: TableIoRequest,
  content: string,
  task?: IoReporter
): Promise<TableImportResult> {
  if (need(sessionId).driver.kind === 'redis') throw new Error('Redis 不支持按表导入 CSV')
  return csvImportImpl(tableCtx(sessionId, req, task), req, content)
}

export async function importTableXlsx(
  sessionId: string,
  req: TableIoRequest,
  base64: string,
  task?: IoReporter
): Promise<TableImportResult> {
  if (need(sessionId).driver.kind === 'redis') throw new Error('Redis 不支持按表导入 Excel')
  return xlsxImportImpl(tableCtx(sessionId, req, task), req, base64)
}

export async function importTableShp(
  sessionId: string,
  req: TableIoRequest,
  path: string,
  task?: IoReporter
): Promise<TableImportResult> {
  const s = need(sessionId)
  if (s.driver.kind === 'redis') throw new Error('Redis 不支持导入 Shapefile')
  // 二进制在主进程里读：几百 MB 的包走 IPC 会被序列化两遍，慢且吃内存
  const fs = await import('node:fs')
  const stat = fs.statSync(path)
  if (stat.size > 500 * 1024 * 1024) {
    throw new Error(`压缩包有 ${(stat.size / 1024 / 1024).toFixed(0)} MB，超过 500 MB 上限`)
  }
  return shpImportImpl(tableCtx(sessionId, req, task), req, fs.readFileSync(path))
}


/* ---------------------------------------------------------- Elasticsearch */

/**
 * 取 ES 驱动。
 *
 * ES 的额外方法（索引 / 映射 / DSL 搜索 / 文档 CRUD）不在 DbDriver 契约里 ——
 * 只有它一家有，塞进契约会让其余七家都背一堆空实现。用 instanceof 取真驱动，
 * 和 Mongo 那套一个路子。
 */
function esOf(sessionId: string): ElasticsearchDriver {
  const d = need(sessionId).driver
  if (!(d instanceof ElasticsearchDriver)) throw new Error('当前连接不是 Elasticsearch')
  return d
}

export function esVersion(sessionId: string): Promise<EsVersion> {
  return Promise.resolve(esOf(sessionId).esVersionInfo())
}

export function esIndices(sessionId: string): Promise<EsIndexInfo[]> {
  return esOf(sessionId).listIndices()
}

export function esAliases(sessionId: string): Promise<{ aliases: string[]; dataStreams: string[] }> {
  return esOf(sessionId).aliasesAndStreams()
}

export function esMapping(sessionId: string, index: string): Promise<EsFieldInfo[]> {
  return esOf(sessionId).mappingOf(index)
}

export function esCreateIndex(sessionId: string, op: EsIndexOp): Promise<void> {
  return esOf(sessionId).createIndex(op)
}

export function esDeleteIndex(sessionId: string, name: string): Promise<void> {
  return esOf(sessionId).deleteIndex(name)
}

export function esPutMapping(sessionId: string, op: EsIndexOp): Promise<void> {
  return esOf(sessionId).putMapping(op)
}

export function esSettings(sessionId: string, index: string): Promise<string> {
  return esOf(sessionId).settingsOf(index)
}

export function esMappings(sessionId: string, index: string): Promise<string> {
  return esOf(sessionId).mappingsOf(index)
}

export function esPutSettings(sessionId: string, op: EsIndexOp): Promise<void> {
  return esOf(sessionId).putSettings(op)
}

export function esRemoveField(sessionId: string, index: string, field: string): Promise<number> {
  return esOf(sessionId).removeFieldData(index, field)
}

export function esRefresh(sessionId: string, index: string): Promise<void> {
  return esOf(sessionId).refresh(index)
}

export function esSearch(sessionId: string, q: EsQuery): Promise<EsSearchResult> {
  return esOf(sessionId).search(q)
}

export function esApi(sessionId: string, q: EsApiQuery): Promise<EsApiResult> {
  return esOf(sessionId).apiQuery(q)
}

export function esPutDoc(sessionId: string, op: EsDocWrite): Promise<string> {
  return esOf(sessionId).putDoc(op)
}

export function esGetDoc(sessionId: string, index: string, id: string): Promise<string> {
  return esOf(sessionId).getDoc(index, id)
}

export function esDeleteDoc(sessionId: string, index: string, id: string): Promise<void> {
  return esOf(sessionId).deleteDoc(index, id)
}

/* --------------------------------------------------------------- MongoDB */

/**
 * 取 MongoDB 驱动。
 *
 * 文档视图的三条通道（分页取文档 / 索引 / 统计）只有 MongoDB 有，
 * 别的库走到这里说明界面用错了入口，直接报错比安静返回空更省事。
 */
function mongoOf(sessionId: string): MongoDriver {
  const d = need(sessionId).driver
  if (!(d instanceof MongoDriver)) throw new Error('当前连接不是 MongoDB，无法读取文档')
  return d
}

export function mongoDocuments(
  sessionId: string,
  database: string,
  collection: string,
  opts?: MongoDocQuery
): Promise<DocPage> {
  return mongoOf(sessionId).documents(database, collection, opts)
}

export function mongoIndexes(
  sessionId: string,
  database: string,
  collection: string
): Promise<MongoIndexInfo[]> {
  return mongoOf(sessionId).indexes(database, collection)
}

export function mongoStats(
  sessionId: string,
  database: string,
  collection: string
): Promise<DocStats> {
  return mongoOf(sessionId).stats(database, collection)
}

export function mongoDropCollection(
  sessionId: string,
  database: string,
  collection: string
): Promise<void> {
  return mongoOf(sessionId).dropCollection(database, collection)
}

export function mongoClearCollection(
  sessionId: string,
  database: string,
  collection: string
): Promise<number> {
  return mongoOf(sessionId).clearCollection(database, collection)
}

export function mongoFunctions(sessionId: string, database: string): Promise<string[]> {
  return mongoOf(sessionId).functions(database)
}

export function mongoInsert(sessionId: string, op: MongoWriteOp): Promise<string> {
  const d = mongoOf(sessionId)
  return d.insert(op.database, op.collection, op.doc ?? '{}')
}

export function mongoReplace(sessionId: string, op: MongoWriteOp): Promise<boolean> {
  const d = mongoOf(sessionId)
  return d.replace(op.database, op.collection, op.id ?? '', op.doc ?? '{}')
}

export function mongoDelete(
  sessionId: string,
  database: string,
  collection: string,
  ids: string[]
): Promise<number> {
  return mongoOf(sessionId).remove(database, collection, ids)
}

export function mongoCreateCollection(
  sessionId: string,
  database: string,
  name: string
): Promise<void> {
  return mongoOf(sessionId).createCollection(database, name)
}

export function mongoRenameCollection(
  sessionId: string,
  database: string,
  from: string,
  to: string
): Promise<void> {
  return mongoOf(sessionId).renameCollection(database, from, to)
}

export function mongoCopyCollection(
  sessionId: string,
  database: string,
  from: string,
  to: string
): Promise<void> {
  return mongoOf(sessionId).copyCollection(database, from, to)
}

export function mongoCreateIndex(sessionId: string, op: MongoWriteOp): Promise<string> {
  const d = mongoOf(sessionId)
  return d.createIndex(op.database, op.collection, op.keys ?? '{}', op.name, op.unique, op.sparse)
}

export function mongoDropIndex(
  sessionId: string,
  database: string,
  collection: string,
  name: string
): Promise<void> {
  return mongoOf(sessionId).dropIndex(database, collection, name)
}

/* ------------------------------------- MongoDB：导出 / 导入 / 账号 / 管道 */

/**
 * 导出的落盘在主进程完成（`land` 在 main.ts 里），这里只负责生成文本。
 *
 * 和关系库导出的分工一致：驱动产出内容，写盘由 main 做，渲染进程只拿结果摘要。
 * 文本挂在 `text` 上一起返回，main 写完之后会把它从回传里摘掉。
 */
export interface MongoExportOut extends MongoIoResult {
  text: string
}

export async function mongoExport(
  sessionId: string,
  req: MongoIoRequest
): Promise<MongoExportOut> {
  const t0 = Date.now()
  const r = await mongoOf(sessionId).exportDocs(req)
  return {
    path: req.path,
    docs: r.docs,
    collections: r.collections,
    bytes: Buffer.byteLength(r.text, 'utf8'),
    warnings: r.warnings,
    durationMs: Date.now() - t0,
    text: r.text
  }
}

export async function mongoImport(
  sessionId: string,
  req: MongoIoRequest,
  text: string
): Promise<MongoIoResult> {
  const t0 = Date.now()
  const r = await mongoOf(sessionId).importDocs(req, text)
  return {
    path: req.path,
    docs: r.docs,
    collections: r.collections,
    bytes: Buffer.byteLength(text, 'utf8'),
    warnings: r.warnings,
    durationMs: Date.now() - t0
  }
}

export function mongoFunction(
  sessionId: string,
  database: string,
  name: string
): Promise<string> {
  return mongoOf(sessionId).functionSource(database, name)
}

export function mongoUsers(sessionId: string, database: string): Promise<MongoUserInfo[]> {
  return mongoOf(sessionId).listUsers(database)
}

export function mongoSaveUser(sessionId: string, op: MongoUserOp): Promise<void> {
  return mongoOf(sessionId).saveUser(op)
}

export function mongoDropUser(
  sessionId: string,
  database: string,
  name: string
): Promise<void> {
  return mongoOf(sessionId).dropUser(database, name)
}

export function mongoCollectionGrants(
  sessionId: string,
  database: string,
  user: string
): Promise<MongoCollectionGrant[]> {
  return mongoOf(sessionId).listCollectionGrants(database, user)
}

export function mongoSaveCollectionGrant(
  sessionId: string,
  database: string,
  user: string,
  grant: MongoCollectionGrant
): Promise<string> {
  return mongoOf(sessionId).saveCollectionGrant(database, user, grant)
}

export function mongoDropCollectionGrant(
  sessionId: string,
  database: string,
  user: string,
  grant: MongoCollectionGrant
): Promise<void> {
  return mongoOf(sessionId).dropCollectionGrant(database, user, grant)
}

export function mongoAggregate(
  sessionId: string,
  database: string,
  collection: string,
  pipeline: string,
  limit?: number
): Promise<DocPage> {
  return mongoOf(sessionId).aggregate(database, collection, pipeline, limit)
}

/** 跑一条 MongoDB runCommand（集合 / 库的维护入口） */
export function mongoCommand(
  sessionId: string,
  database: string,
  command: string
): Promise<QueryResult> {
  return mongoOf(sessionId).command(database, command)
}

/**
 * 在数据库中查找（Navicat 库右键的同名入口）。
 *
 * 跨所有字符列拼一条 UNION ALL，一张表只发一条语句 —— 逐列发的话几百张表
 * 要跑几千个往返，点一下等几分钟。每张表只带回前 N 条命中，避免一个
 * "status = 1" 把结果表冲垮；找不到/没权限的表跳过，不让一张表拖垮整次搜索。
 */
export async function findInDatabase(
  sessionId: string,
  req: FindInDbRequest
): Promise<QueryResult> {
  const s = need(sessionId)
  const kind = s.driver.kind
  if (req.mode !== 'structure' && (kind === 'redis' || kind === 'mongodb')) {
    throw new Error('这个数据库请用自带的检索方式（Redis 键过滤 / MongoDB 查询条件）')
  }
  const text = req.text.trim()
  if (!text) throw new Error('请输入要查找的内容')

  // 结构模式：不查数据，只翻元数据找表名 / 字段名 / 注释。
  // MongoDB 的列清单是采样推断出来的，所以一样能搜到常见字段名。
  if (req.mode === 'structure') {
    const t0s = nowMs()
    const needle = text.toLowerCase()
    const rows: Cell[][] = []
    const kindLabel = (k: string): string =>
      k === 'view' ? '视图' : k === 'matview' ? '物化视图' : k === 'sequence' ? '序列' : '表'
    const tables = (await s.driver.tables(req.database, req.schema)).slice(0, 300)
    for (const t of tables) {
      if (
        t.name.toLowerCase().includes(needle) ||
        t.comment?.toLowerCase().includes(needle)
      ) {
        rows.push([kindLabel(t.kind), t.name, '对象', t.comment || t.name])
      }
      try {
        const cols = await s.driver.columns(req.database, req.schema, t.name)
        for (const c of cols) {
          if (c.name.toLowerCase().includes(needle)) {
            rows.push([kindLabel(t.kind), t.name, '字段', `${c.name}${c.dataType ? ` (${c.dataType})` : ''}`])
          } else if (c.comment?.toLowerCase().includes(needle)) {
            rows.push([kindLabel(t.kind), t.name, '注释', `${c.name}: ${c.comment}`])
          }
        }
      } catch {
        // 单个对象的列清单读不到（权限 / 视图），跳过，不影响其它对象
      }
      if (rows.length >= 500) break
    }
    return {
      statement: `find '${text}' in structure of ${req.schema || req.database || ''}`,
      columns: [
        { name: '类型', dataType: 'text' },
        { name: '对象', dataType: 'text' },
        { name: '位置', dataType: 'text' },
        { name: '匹配', dataType: 'text' }
      ],
      rows: rows.slice(0, 500),
      rowCount: rows.length,
      durationMs: nowMs() - t0s
    }
  }
  const perTable = Math.min(Math.max(req.limit ?? 20, 1), 100)
  const q = (n: string) => quoteIdent(kind, n)
  const full = (name: string): string =>
    MYSQL_LIKE.has(kind)
      ? `${req.database ? q(req.database) + '.' : ''}${q(name)}`
      : `${req.schema ? q(req.schema) + '.' : ''}${q(name)}`
  const textExpr = (expr: string): string =>
    kind === 'mssql'
      ? `cast(${expr} as nvarchar(500))`
      : kind === 'oracle'
        ? `cast(${expr} as varchar2(500))`
        : kind === 'dm'
          ? `cast(${expr} as varchar(500))`
          : `cast(${expr} as ${MYSQL_LIKE.has(kind) ? 'char' : 'text'})`
  // 单引号交给 quoteLiteral；% 和 _ 在 LIKE 里是通配符，按字面量查就得转义。
  // 前后要补 %：这是"在库里找一段文本"，不是"找整列等于这个值"。
  const literal = quoteLiteral(`%${text.replace(/[\\%_]/g, (m) => `\\${m}`)}%`)
  // MySQL 的字符串字面量本身还要再吃一层反斜杠，escape '\' 在它会报语法错
  const escLiteral = MYSQL_LIKE.has(kind) ? `'\\\\'` : `'\\'`
  const isText = (t: string): boolean =>
    /char|text|clob|memo|string|enum|json/i.test(t) && !/blob|binary|bytea|image|raw/i.test(t)

  const tables = (await s.driver.tables(req.database, req.schema)).filter(
    (t) => !t.kind || t.kind === 'table' || t.kind === 'view' || t.kind === 'matview'
  )
  const rows: Cell[][] = []
  const t0 = nowMs()
  for (const t of tables) {
    if (rows.length >= perTable * 20) break
    try {
      const cols = (await s.driver.columns(req.database, req.schema, t.name))
        .filter((c) => isText(c.dataType || ''))
        .slice(0, 8)
      if (!cols.length) continue
      const parts = cols.map(
        (c) =>
          `select ${q(c.name)} as v, ${quoteLiteral(c.name)} as col from ${full(t.name)} ` +
          `where ${textExpr(q(c.name))} like ${literal} escape ${escLiteral}`
      )
      const sql =
        kind === 'mssql'
          ? parts.map((p) => p.replace(/^select /, `select top ${perTable} `)).join(' union all ')
          : kind === 'oracle'
            ? `select * from (${parts.join(' union all ')}) where rownum <= ${perTable}`
            : `${parts.join(' union all ')} limit ${perTable}`
      const res = await s.driver.query(sql, perTable)
      for (const r of res.rows) {
        rows.push([t.name, strCell(r[1]), strCell(r[0])])
      }
    } catch {
      // 单张表失败（权限 / 类型不能 cast）不该让整次查找报失败
    }
  }

  return {
    statement: `find '${text}' in ${req.schema || req.database || ''} (${tables.length} objects)`,
    columns: [
      { name: '对象', dataType: 'text' },
      { name: '字段', dataType: 'text' },
      { name: '匹配值', dataType: 'text' }
    ],
    rows: rows.slice(0, perTable * 20),
    rowCount: rows.length,
    durationMs: nowMs() - t0
  }
}

/** 会话 / 锁监控（Navicat「工具 → 服务器监控」） */
export async function monitorDatabase(
  sessionId: string,
  req: DbMonitorRequest
): Promise<QueryResult> {
  return monitorDriver(sessionDriver(sessionId), req)
}

/* ------------------------------------------------------------ 空间数据增强 */

/** 导出 GeoJSON；给了 savePath 就同时落盘，返回 base64 供渲染层兜底 */
export async function geojsonExport(
  sessionId: string,
  req: TableIoRequest,
  savePath?: string
): Promise<{ fileName: string; base64: string; rows: number; warnings: string[] }> {
  const s = need(sessionId)
  const cols = await s.driver.columns(req.database, req.schema, req.table)
  const res = await exportGeojson(s.driver, req, cols)
  if (savePath) writeFileSync(savePath, res.content, 'utf8')
  return {
    fileName: res.fileName,
    base64: Buffer.from(res.content, 'utf8').toString('base64'),
    rows: res.rows,
    warnings: res.warnings
  }
}

export async function geomCheck(sessionId: string, req: TableIoRequest): Promise<QueryResult> {
  const s = need(sessionId)
  const cols = await s.driver.columns(req.database, req.schema, req.table)
  return checkGeometry(s.driver, req, cols)
}

export async function geomIndexes(sessionId: string, req: TableIoRequest): Promise<QueryResult> {
  return spatialIndexes(sessionDriver(sessionId), req)
}

export async function geomTransformSql(
  sessionId: string,
  req: TableIoRequest,
  toSrid: number
): Promise<{ statement: string }> {
  const s = need(sessionId)
  const cols = await s.driver.columns(req.database, req.schema, req.table)
  return { statement: transformSql(s.driver, req, cols, toSrid) }
}
