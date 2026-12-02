/**
 * 序列 / 自定义类型 / 触发器 —— 读属性、拼 DDL。
 *
 * 为什么单独开一个模块而不塞进 db-manager：这三类对象都是"点开属性页 → 改几个字段
 * → 保存"，读写都是字典表 + 一点点语法拼装，和"执行用户 SQL"完全两回事。
 * db-manager 已经 1000 行了，再往里堆会看不出主线。
 *
 * 方言覆盖：
 *   - PostgreSQL / 人大金仓：三类都能改（金仓 V8 与 PG 12 的字典表基本一致）
 *   - MySQL：只有触发器（MySQL 8 没有序列，也没有用户自定义类型）
 *   - 达梦：序列能改；触发器只读展示（字典表够拿定义，但重建语法没有真机验证过，
 *     宁可只读，也不要给一个点了可能建坏的按钮）
 *   - Redis：三类都没有，界面上那几个分类节点根本不出现
 */
import type {
  DbKind,
  ObjectKind,
  QueryResult,
  SequenceInfo,
  TriggerInfo,
  TypeInfo
} from '../types'
import { isMysqlLike } from '../types'
import { quoteIdent, quoteLiteral } from './drivers/shared'
import { sessionDriver } from './db-manager'

/* ------------------------------------------------------------------ 小工具 */

type Row = Record<string, unknown>

/** 跑一条查询并把行转成对象；驱动出的是二维数组，这里按列名配一次 */
async function rows(sessionId: string, sql: string): Promise<Row[]> {
  const r: QueryResult = await sessionDriver(sessionId).query(sql, 5000)
  if (r.error) throw new Error(r.error)
  const names = r.columns.map((c) => c.name)
  return r.rows.map((cells) => {
    const o: Row = {}
    cells.forEach((v, i) => {
      const n = names[i]
      o[n] = v
      /*
       * 达梦会把别名折成大写：`select TYPE_NAME as name` 回来的列名是 `NAME`，
       * 按 `r.name` 取就全是 undefined（列表里变成一排空名字）。
       * 这里顺手再塞一份小写键，SQL 里怎么写都能取到。
       */
      const lower = n.toLowerCase()
      if (lower !== n && !(lower in o)) o[lower] = v
    })
    return o
  })
}

/**
 * 跑一条 DDL。
 *
 * 有 queryIn 的（PG / 金仓）必须走它：一条连接是绑死在一个库上的，
 * 要动别的库里的对象，只能去那个库自己的连接上执行。
 * 统一在这儿兜住，省得每个调用点自己判断。
 */
async function exec(
  sessionId: string,
  database: string | undefined,
  sql: string
): Promise<void> {
  const drv = sessionDriver(sessionId)
  if (drv.queryIn && database) {
    await drv.queryIn(database, sql)
    return
  }
  const r = await drv.query(sql, 0)
  if (r.error) throw new Error(r.error)
}

const num = (v: unknown, dflt = 0): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}
const bool = (v: unknown): boolean => v === true || v === 't' || v === 'true' || v === 'YES' || v === 1 || v === '1' || v === 'Y'
const str = (v: unknown): string => (v == null ? '' : String(v))

/** 只读的元数据视图：读不到就当没有，不让整棵树变成红条 */
async function soft(fn: () => Promise<string[]>): Promise<string[]> {
  try {
    return await fn()
  } catch {
    return []
  }
}

/* -------------------------------------------------------------- 列表 */

export async function listObjects(
  sessionId: string,
  database: string | undefined,
  schema: string,
  kind: ObjectKind
): Promise<string[]> {
  const k: DbKind = sessionDriver(sessionId).kind
  const s = quoteLiteral(schema)

  if (k === 'postgres' || k === 'kingbase') {
    if (kind === 'sequence') {
      return soft(async () =>
        (
          await rows(
            sessionId,
            `select c.relname as name
               from pg_class c
               join pg_namespace n on n.oid = c.relnamespace
              where c.relkind = 'S' and n.nspname = ${s}
              order by 1`
          )
        ).map((r) => str(r.name))
      )
    }
    if (kind === 'type') {
      return soft(async () =>
        (
          await rows(
            sessionId,
            `select t.typname as name
               from pg_type t
               join pg_namespace n on n.oid = t.typnamespace
              where n.nspname = ${s}
                -- e = 枚举（CREATE TYPE … AS ENUM）
                -- c = 复合（CREATE TYPE … AS (a int, …)）
                -- d = 域  （CREATE DOMAIN / CREATE TYPE … AS 带约束）
                -- r = 范围（CREATE TYPE … AS RANGE），PG 9.2+ / 金仓 V8 都有
                and t.typtype in ('e', 'c', 'd', 'r')
                -- typtype = 'c' 里包含了"每张表的行类型"和"每个视图的列类型"，
                -- 那不是用户建的类型，剔掉：只看 relkind = 'c' 的真复合类型。
                and (t.typtype <> 'c' or exists (
                      select 1 from pg_class c
                       where c.oid = t.typrelid and c.relkind = 'c'))
              order by 1`
          )
        ).map((r) => str(r.name))
      )
    }
    if (kind === 'trigger') {
      return soft(async () =>
        (
          await rows(
            sessionId,
            `select t.tgname as name
               from pg_trigger t
               join pg_class c on c.oid = t.tgrelid
               join pg_namespace n on n.oid = c.relnamespace
              where not t.tgisinternal and n.nspname = ${s}
              order by 1`
          )
        ).map((r) => str(r.name))
      )
    }
    /*
     * 金仓兼容 Oracle，有同义词（SYS_SYNONYM）；PG 本体没有 SYNONYM 对象。
     * 这里不给 PG 返回任何东西 —— 之前最后一段无条件走 pg_trigger，
     * 结果是"同义词 / 包 / 事件"全都返回触发器列表，属于静默错位。
     */
    if (k === 'kingbase' && kind === 'synonym') {
      const one = async (v: string) =>
        (await rows(sessionId, `select synname as name from ${v} order by 1`)).map((r) =>
          str(r.name)
        )
      return soft(async () => {
        try {
          return await one('sys_synonym')
        } catch {
          return await one('pg_synonym')
        }
      })
    }
    return []
  }

  if (isMysqlLike(k)) {
    const db = quoteLiteral(database ?? schema)
    if (kind === 'trigger') {
      return soft(async () =>
        (
          await rows(
            sessionId,
            `select TRIGGER_NAME as name
               from information_schema.TRIGGERS
              where EVENT_OBJECT_SCHEMA = ${db}
              order by 1`
          )
        ).map((r) => str(r.name))
      )
    }
    /*
     * MySQL 的存储过程与函数共用一个字典表，靠 ROUTINE_TYPE 分；
     * 事件（定时任务）在 EVENTS 表里，属于"存储对象"但不在 ROUTINES 中。
     */
    if (kind === 'procedure') {
      return soft(async () =>
        (
          await rows(
            sessionId,
            `select ROUTINE_NAME as name
               from information_schema.ROUTINES
              where ROUTINE_SCHEMA = ${db} and ROUTINE_TYPE = 'PROCEDURE'
              order by 1`
          )
        ).map((r) => str(r.name))
      )
    }
    if (kind === 'event') {
      return soft(async () =>
        (
          await rows(
            sessionId,
            `select EVENT_NAME as name
               from information_schema.EVENTS
              where EVENT_SCHEMA = ${db}
              order by 1`
          )
        ).map((r) => str(r.name))
      )
    }
    /*
     * MariaDB 10.3+ 的 SEQUENCE 是一张 ENGINE=SEQUENCE 的表；MySQL 8 没有这个对象。
     * 用 ENGINE 而不是 TABLE_TYPE 判定：MariaDB 各版本给 TABLE_TYPE 的取值不一致
     * （有的写 'SEQUENCE'，有的仍报 'BASE TABLE'），ENGINE 这一列是稳的。
     */
    if (k === 'mariadb' && kind === 'sequence') {
      return soft(async () =>
        (
          await rows(
            sessionId,
            `select TABLE_NAME as name
               from information_schema.TABLES
              where TABLE_SCHEMA = ${db} and ENGINE = 'SEQUENCE'
              order by 1`
          )
        ).map((r) => str(r.name))
      )
    }
    return []
  }

  if (k === 'oracle') {
    /*
     * Oracle 的字典视图分三层：DBA_*（全库，要权限）、ALL_*（当前用户可见）、
     * USER_*（当前用户自己的）。按这个顺序试，第一个能跑的为准。
     *
     * USER_* 那几个没有 OWNER 列，where 条件要单独给 —— 所以这里用
     * (视图, 条件) 的元组，而不是一个通用模板。
     */
    const o = quoteLiteral(schema.toUpperCase())
    /*
     * 字典视图里"名字"那一列不叫 NAME —— DBA_SEQUENCES 是 SEQUENCE_NAME、
     * DBA_TRIGGERS 是 TRIGGER_NAME、DBA_TYPES 是 TYPE_NAME、DBA_SYNONYMS 是
     * SYNONYM_NAME、DBA_OBJECTS 是 OBJECT_NAME。早先统一写 `select name`，
     * 每一条都 ORA-00904 被 catch 吞掉，这些分类于是一直显示 0。
     * 现在把列名一起放进元组里，统一别名成 name。
     */
    const pick = async (views: [string, string, string][]): Promise<string[]> => {
      for (const [v, where, col] of views) {
        try {
          return (
            await rows(
              sessionId,
              `select ${col} as name from ${v}${where ? ' where ' + where : ''} order by 1`
            )
          ).map((r) => str(r.name))
        } catch {
          /* 换下一层权限 */
        }
      }
      return []
    }
    if (kind === 'sequence') {
      return pick([
        ['DBA_SEQUENCES', `SEQUENCE_OWNER = ${o}`, 'SEQUENCE_NAME'],
        ['ALL_SEQUENCES', `SEQUENCE_OWNER = ${o}`, 'SEQUENCE_NAME'],
        ['USER_SEQUENCES', '', 'SEQUENCE_NAME']
      ])
    }
    if (kind === 'trigger') {
      return pick([
        ['DBA_TRIGGERS', `OWNER = ${o}`, 'TRIGGER_NAME'],
        ['ALL_TRIGGERS', `OWNER = ${o}`, 'TRIGGER_NAME'],
        ['USER_TRIGGERS', '', 'TRIGGER_NAME']
      ])
    }
    if (kind === 'type') {
      return pick([
        ['DBA_TYPES', `OWNER = ${o} and PREDEFINED = 'NO'`, 'TYPE_NAME'],
        ['ALL_TYPES', `OWNER = ${o} and PREDEFINED = 'NO'`, 'TYPE_NAME'],
        ['USER_TYPES', `PREDEFINED = 'NO'`, 'TYPE_NAME']
      ])
    }
    if (kind === 'package') {
      // 包体和包只有一份名字就够了，树上不重复列两行
      return pick([
        ['DBA_OBJECTS', `OWNER = ${o} and OBJECT_TYPE = 'PACKAGE'`, 'OBJECT_NAME'],
        ['ALL_OBJECTS', `OWNER = ${o} and OBJECT_TYPE = 'PACKAGE'`, 'OBJECT_NAME'],
        ['USER_OBJECTS', `OBJECT_TYPE = 'PACKAGE'`, 'OBJECT_NAME']
      ])
    }
    if (kind === 'synonym') {
      return pick([
        ['DBA_SYNONYMS', `OWNER = ${o}`, 'SYNONYM_NAME'],
        ['ALL_SYNONYMS', `OWNER = ${o}`, 'SYNONYM_NAME'],
        ['USER_SYNONYMS', '', 'SYNONYM_NAME']
      ])
    }
    /*
     * 存储过程：Oracle 里 FUNCTION 和 PROCEDURE 同属 all_objects，
     * 但树上有独立的"存储过程"分类时只列 PROCEDURE，别和"函数"重复。
     */
    if (kind === 'procedure') {
      return pick([
        ['DBA_OBJECTS', `OWNER = ${o} and OBJECT_TYPE = 'PROCEDURE'`, 'OBJECT_NAME'],
        ['ALL_OBJECTS', `OWNER = ${o} and OBJECT_TYPE = 'PROCEDURE'`, 'OBJECT_NAME'],
        ['USER_OBJECTS', `OBJECT_TYPE = 'PROCEDURE'`, 'OBJECT_NAME']
      ])
    }
    return []
  }

  if (k === 'mssql') {
    /*
     * SQL Server 的对象在 sys.* 里，跨库要写三段名 —— 树上一个连接能展开多个库，
     * 只按当前库查会把别的库的对象读成空。
     */
    const p = database ? `[${database.replace(/]/g, ']]')}].` : ''
    const sch = quoteLiteral(schema)
    const one = (sql: string) =>
      soft(async () => (await rows(sessionId, sql)).map((r) => str(r.name)))
    if (kind === 'sequence') return one(`select name from ${p}sys.sequences order by 1`)
    if (kind === 'trigger') {
      /*
       * sys.triggers 没有 schema_id 列（它只有 parent_id 指向所属表），
       * 所以不能像 sys.procedures 那样直接按 schema_id 过滤。
       * parent_id = 0 的是库级 DDL 触发器，没有所属表，一并列出来。
       */
      return one(
        `select name from ${p}sys.triggers
          where is_ms_shipped = 0
            and (parent_id = 0 or parent_id in (
                  select object_id from ${p}sys.objects where schema_id = SCHEMA_ID(${sch})
                ))
          order by 1`
      )
    }
    if (kind === 'type') {
      // is_user_defined = 1 才排除掉 int/nvarchar 这些系统类型
      return one(`select name from ${p}sys.types where is_user_defined = 1 order by 1`)
    }
    if (kind === 'synonym') {
      return one(
        `select name from ${p}sys.synonyms where schema_id = SCHEMA_ID(${sch}) order by 1`
      )
    }
    if (kind === 'procedure') {
      return one(
        `select name from ${p}sys.procedures
          where is_ms_shipped = 0 and schema_id = SCHEMA_ID(${sch}) order by 1`
      )
    }
    return []
  }

  if (k === 'dm') {
    const o = quoteLiteral(schema.toUpperCase())
    if (kind === 'sequence') {
      // 达梦兼容 Oracle 字典视图；两个都试，取到哪个算哪个
      const one = async (v: string) =>
        (await rows(sessionId, `select SEQUENCE_NAME as name from ${v} where SEQUENCE_OWNER = ${o} order by 1`)).map(
          (r) => str(r.name)
        )
      return soft(async () => {
        try {
          return await one('DBA_SEQUENCES')
        } catch {
          return await one('USER_SEQUENCES')
        }
      })
    }
    if (kind === 'trigger') {
      const one = async (v: string) =>
        (await rows(sessionId, `select TRIGGER_NAME as name from ${v} where OWNER = ${o} order by 1`)).map(
          (r) => str(r.name)
        )
      return soft(async () => {
        try {
          return await one('DBA_TRIGGERS')
        } catch {
          return await one('USER_TRIGGERS')
        }
      })
    }
    if (kind === 'type') {
      /*
       * 达梦的对象类型（`CREATE TYPE t AS OBJECT (…)` / `AS VARRAY`）在
       * DBA_TYPES / ALL_TYPES / USER_TYPES 里，和 Oracle 同构。
       *
       * 两个筛子：
       *   OWNER      —— 只列当前模式（SYSDBA 之类），别的模式不混进来
       *   PREDEFINED —— 'NO' 才是用户建的；SYS 自带的那一堆（AQ$_AGENT 之类）
       *                 也是 'NO'，但它们挂在 SYS 名下，配上 OWNER 就滤掉了
       */
      const one = async (v: string, where: string) =>
        (await rows(sessionId, `select TYPE_NAME as name from ${v} where ${where} order by 1`)).map(
          (r) => str(r.name)
        )
      return soft(async () => {
        try {
          return await one('DBA_TYPES', `OWNER = ${o} and PREDEFINED = 'NO'`)
        } catch {
          try {
            return await one('ALL_TYPES', `OWNER = ${o} and PREDEFINED = 'NO'`)
          } catch {
            return await one('USER_TYPES', `PREDEFINED = 'NO'`)
          }
        }
      })
    }
    return []
  }

  return []
}

/* -------------------------------------------------------------- 序列详情 */

export async function sequenceInfo(
  sessionId: string,
  database: string | undefined,
  schema: string,
  name: string
): Promise<SequenceInfo> {
  const k: DbKind = sessionDriver(sessionId).kind
  const s = quoteLiteral(schema)
  const n = quoteLiteral(name)

  if (k === 'postgres' || k === 'kingbase') {
    const base: SequenceInfo = {
      name,
      schema,
      increment: 1,
      current: null,
      start: 1,
      min: 1,
      max: 9223372036854775807,
      cache: 1,
      cycled: false
    }

    // pg_sequence 是 PG10+ 的目录；拿不到就退回默认值，只保留名字，别让属性页打不开
    try {
      const r = (
        await rows(
          sessionId,
          `select pg_get_userbyid(c.relowner) as owner,
                  q.seqstart                 as start_value,
                  q.seqincrement             as inc,
                  q.seqmin                   as min_value,
                  q.seqmax                   as max_value,
                  q.seqcache                 as cache_size,
                  q.seqcycle                 as cycled
             from pg_class c
             join pg_namespace ns on ns.oid = c.relnamespace
             join pg_sequence q on q.seqrelid = c.oid
            where ns.nspname = ${s} and c.relname = ${n}`
        )
      )[0]
      if (r) {
        base.owner = str(r.owner) || undefined
        base.start = num(r.start_value, 1)
        base.increment = num(r.inc, 1)
        base.min = num(r.min_value, 1)
        base.max = num(r.max_value, 9223372036854775807)
        base.cache = num(r.cache_size, 1)
        base.cycled = bool(r.cycled)
      }
    } catch {
      /* 金仓老版本没有 pg_sequence，保持默认值 */
    }

    // 当前值要 select 序列本身，没 SELECT 权限就留空 —— 显示 0 会误导
    try {
      const full = `${quoteIdent(k, schema)}.${quoteIdent(k, name)}`
      const cur = (await rows(sessionId, `select last_value as v from ${full}`))[0]
      if (cur) base.current = num(cur.v)
    } catch {
      base.current = null
    }

    try {
      const dep = (
        await rows(
          sessionId,
          `select t.relname as tbl, a.attname as col
             from pg_depend d
             join pg_class c on c.oid = d.objid
             join pg_namespace ns on ns.oid = c.relnamespace
             join pg_class t on t.oid = d.refobjid
             join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
            where d.deptype = 'a' and c.relkind = 'S'
              and ns.nspname = ${s} and c.relname = ${n}
            limit 1`
        )
      )[0]
      if (dep) base.ownedBy = { table: str(dep.tbl), column: str(dep.col) }
    } catch {
      /* 没依赖就是没 OWNED BY */
    }
    return base
  }

  if (k === 'dm') {
    const r = (
      await rows(
        sessionId,
        `select MIN_VALUE as mn, MAX_VALUE as mx, INCREMENT_BY as inc,
                CACHE_SIZE as cache_size, CYCLE_FLAG as cycled, LAST_NUMBER as last
           from DBA_SEQUENCES
          where SEQUENCE_OWNER = ${quoteLiteral(schema.toUpperCase())} and SEQUENCE_NAME = ${quoteLiteral(name.toUpperCase())}`
      )
    )[0]
    return {
      name,
      schema,
      increment: num(r?.inc, 1),
      current: r ? num(r.last) : null,
      // Oracle 系字典里没有"起始值"这一列，用最小值兜底
      start: num(r?.mn, 1),
      min: num(r?.mn, 1),
      max: num(r?.mx, 9223372036854775807),
      cache: num(r?.cache_size, 1),
      cycled: str(r?.cycled).toUpperCase() === 'Y'
    }
  }

  /*
   * Oracle 的序列是纯参数对象（增长量 / 区间 / 缓存 / 是否循环），表单能一对一映射，
   * 所以给可编辑。方言在 saveSequence 里单列：Oracle 是 NOCYCLE 一个词，
   * 设置当前值用 `ALTER SEQUENCE … RESTART START WITH`，没有 PG 的 setval。
   *
   * SQL Server 仍只读：它的 ALTER 方言（RESTART WITH / NO CACHE）和这套表单对不上，
   * 没有真机验证过。
   */
  if (k === 'oracle') {
    const o = quoteLiteral(schema.toUpperCase())
    const n = quoteLiteral(name.toUpperCase())
    const cols = `MIN_VALUE as mn, MAX_VALUE as mx, INCREMENT_BY as inc,
                  CACHE_SIZE as cache_size, CYCLE_FLAG as cycled, LAST_NUMBER as last`
    let r: Row | undefined
    for (const v of ['DBA_SEQUENCES', 'ALL_SEQUENCES', 'USER_SEQUENCES']) {
      try {
        const where =
          v === 'USER_SEQUENCES'
            ? `SEQUENCE_NAME = ${n}`
            : `SEQUENCE_OWNER = ${o} and SEQUENCE_NAME = ${n}`
        r = (await rows(sessionId, `select ${cols} from ${v} where ${where}`))[0]
        break
      } catch {
        /* 换下一层权限 */
      }
    }
    return {
      name,
      schema,
      increment: num(r?.inc, 1),
      current: r ? num(r.last) : null,
      start: num(r?.mn, 1),
      min: num(r?.mn, 1),
      max: num(r?.mx, 9223372036854775807),
      cache: num(r?.cache_size, 1),
      cycled: str(r?.cycled).toUpperCase() === 'Y',
      editable: true
    }
  }

  if (k === 'mssql') {
    const p = database ? `[${database.replace(/]/g, ']]')}].` : ''
    let r: Row | undefined
    try {
      r = (
        await rows(
          sessionId,
          `select start_value, increment, minimum_value, maximum_value,
                  is_cycling, cache_size, current_value
             from ${p}sys.sequences
            where name = ${quoteLiteral(name)}`
        )
      )[0]
    } catch {
      /* 字典读不到也把属性页打开，显示默认值 */
    }
    return {
      name,
      schema,
      increment: num(r?.increment, 1),
      current: r ? num(r.current_value) : null,
      start: num(r?.start_value, 1),
      min: num(r?.minimum_value, 1),
      max: num(r?.maximum_value, 9223372036854775807),
      cache: num(r?.cache_size, 1),
      cycled: bool(r?.is_cycling),
      editable: false
    }
  }

  /*
   * MariaDB 的序列就是一张 ENGINE=SEQUENCE 的表，读它那行元数据即可。
   * next_value 是"下一次 nextval 会返回的值"，当作当前值展示（PG 那边是 last_value，
   * 口径略有差别，但都是给用户看进度的，不需要为了对齐牺牲一次 extra 查询）。
   */
  if (k === 'mariadb') {
    const base: SequenceInfo = {
      name,
      schema,
      increment: 1,
      current: null,
      start: 1,
      min: 1,
      max: 9223372036854775807,
      cache: 1,
      cycled: false
    }
    try {
      const full = `${quoteIdent(k, database || schema)}.${quoteIdent(k, name)}`
      const r = (await rows(sessionId, `select * from ${full}`))[0]
      if (r) {
        base.current = r.next_value == null ? null : num(r.next_value)
        base.start = num(r.start_value, 1)
        base.min = num(r.min_value, 1)
        base.max = num(r.max_value, 9223372036854775807)
        base.increment = num(r.increment, 1)
        base.cache = num(r.cache, 1)
        base.cycled = bool(r.cycle)
      }
    } catch {
      /* 没权限读序列表就保留默认值，属性页照常打开 */
    }
    return base
  }

  throw new Error('这个数据库没有序列')
}

/* -------------------------------------------------------------- 类型详情 */

export async function typeInfo(
  sessionId: string,
  database: string | undefined,
  schema: string,
  name: string
): Promise<TypeInfo> {
  const k: DbKind = sessionDriver(sessionId).kind

  /*
   * 达梦的对象类型：属性能从 DBA_TYPE_ATTRS 读全，但改（ALTER TYPE … ADD ATTRIBUTE /
   * 加方法 / 改继承）在达梦上的语法和 PG 差得远，没有真机验证过 ——
   * 和达梦触发器一样，只读展示，`editable: false` 让编辑器把保存按钮藏掉。
   */
  if (k === 'dm') {
    const o = quoteLiteral(schema.toUpperCase())
    /*
     * 名字按大小写不敏感去配：树上的标签就是 DBA_TYPES 里的 TYPE_NAME（达梦默认
     * 折成大写），但手工用双引号建的小写类型名进来也得能找到。
     */
    const nm = `upper(${quoteLiteral(name)})`
    const head = (
      await rows(
        sessionId,
        `select TYPE_NAME as name, TYPECODE as form
           from DBA_TYPES
          where OWNER = ${o} and upper(TYPE_NAME) = ${nm}`
      )
    )[0]
    if (!head) throw new Error(`类型 ${schema}.${name} 不存在`)

    const attrs = await rows(
      sessionId,
      `select ATTR_NAME as name, ATTR_TYPE_OWNER as owner, ATTR_TYPE_NAME as type,
              LENGTH as len
         from DBA_TYPE_ATTRS
        where OWNER = ${o} and upper(TYPE_NAME) = ${nm}
        order by ATTR_NO`
    )
    const code = str(head.form).toUpperCase()
    return {
      name,
      schema,
      // CLASS / OBJECT / TYPE 都是"一堆属性"的对象类型，界面上按复合类型展示就够了；
      // 集合类型（VARRAY / TABLE OF）attribute 层也是同一张字典表
      form: code === 'COLLECTION' || code === 'ARRAY' ? 'collection' : 'composite',
      attribs: attrs.map((a) => {
        const tn = str(a.type)
        const len = num(a.len)
        // 字符类型把长度带上，不然 varchar(20) 和 varchar(2000) 看着一样
        const withLen = len > 0 && /char|binary/i.test(tn) ? `${tn}(${len})` : tn
        const ow = str(a.owner)
        return {
          name: str(a.name),
          type: ow && ow !== 'NULL' && ow.toUpperCase() !== 'SYS' ? `${ow}.${withLen}` : withLen
        }
      }),
      editable: false
    }
  }

  if (k !== 'postgres' && k !== 'kingbase') throw new Error('这个数据库没有自定义类型')

  const s = quoteLiteral(schema)
  const n = quoteLiteral(name)
  const head = (
    await rows(
      sessionId,
      `select t.oid as oid, t.typtype as form, t.typrelid as relid,
              case when t.typtype = 'd'
                   then format_type(t.typbasetype, t.typtypmod) else null end as base_type,
              t.typnotnull as not_null, t.typdefault as dflt
         from pg_type t
         join pg_namespace ns on ns.oid = t.typnamespace
        where ns.nspname = ${s} and t.typname = ${n}`
    )
  )[0]
  if (!head) throw new Error(`类型 ${schema}.${name} 不存在`)

  const form = str(head.form)
  const out: TypeInfo = { name, schema, form: 'base' }

  if (form === 'e') {
    out.form = 'enum'
    out.labels = (
      await rows(
        sessionId,
        `select e.enumlabel as v
           from pg_enum e
          where e.enumtypid = ${num(head.oid)}
          order by e.enumsortorder`
      )
    ).map((r) => str(r.v))
    return out
  }

  if (form === 'c') {
    out.form = 'composite'
    out.attribs = (
      await rows(
        sessionId,
        `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type
           from pg_attribute a
          where a.attrelid = ${num(head.relid)} and a.attnum > 0 and not a.attisdropped
          order by a.attnum`
      )
    ).map((r) => ({ name: str(r.name), type: str(r.type) }))
    return out
  }

  if (form === 'd') {
    out.form = 'domain'
    out.baseType = str(head.base_type) || 'text'
    out.notNull = bool(head.not_null)
    out.defaultExpr = str(head.dflt) || undefined
    return out
  }

  out.form = 'range'
  return out
}

/* ------------------------------------------------------------ 触发器详情 */

export async function triggerInfo(
  sessionId: string,
  database: string | undefined,
  schema: string,
  name: string
): Promise<TriggerInfo> {
  const k: DbKind = sessionDriver(sessionId).kind

  if (k === 'postgres' || k === 'kingbase') {
    const d = (
      await rows(
        sessionId,
        `select t.tgname            as name,
                c.relname           as tbl,
                t.tgenabled         as enabled,
                t.tgtype            as tgtype,
                p.proname           as fn,
                pn.nspname          as fn_schema,
                pg_get_triggerdef(t.oid, true) as def
           from pg_trigger t
           join pg_class c on c.oid = t.tgrelid
           join pg_namespace ns on ns.oid = c.relnamespace
           left join pg_proc p on p.oid = t.tgfoid
           left join pg_namespace pn on pn.oid = p.pronamespace
          where not t.tgisinternal and ns.nspname = ${quoteLiteral(schema)} and t.tgname = ${quoteLiteral(name)}`
      )
    )[0]
    if (!d) throw new Error(`触发器 ${schema}.${name} 不存在`)

    // tgtype 是位掩码：低位几个 bit 就是这些属性，别去解析 pg_get_triggerdef 的文本
    const bits = num(d.tgtype)
    const before = (bits & 2) !== 0
    const instead = (bits & 64) !== 0
    const events: string[] = []
    if (bits & 4) events.push('insert')
    if (bits & 16) events.push('update')
    if (bits & 8) events.push('delete')
    if (bits & 32) events.push('truncate')

    const def = str(d.def)
    // UPDATE OF a, b —— 只有列了列才有这一段
    const ofMatch = /update\s+of\s+([^,]+(?:,\s*[^ ]+)*?)\s+on\s/i.exec(def)
    const updateColumns = ofMatch
      ? ofMatch[1]
          .split(',')
          .map((x) => x.trim().replace(/^"|"$/g, ''))
          .filter(Boolean)
      : []

    // WHEN (...) 在 EXECUTE 之前
    const whenMatch = /when\s*\((.*)\)\s*execute/is.exec(def)

    // 参数：EXECUTE FUNCTION fn('a', 1) —— 取函数名后面那对括号
    const argMatch = /execute\s+(?:function|procedure)\s+[^(]+\((.*)\)\s*$/is.exec(def)

    return {
      name,
      schema,
      table: str(d.tbl),
      enabled: str(d.enabled) !== 'D',
      timing: instead ? 'INSTEAD OF' : before ? 'BEFORE' : 'AFTER',
      level: (bits & 1) !== 0 ? 'ROW' : 'STATEMENT',
      events,
      updateColumns: events.includes('update') ? updateColumns : undefined,
      when: whenMatch ? whenMatch[1].trim() : undefined,
      functionName: str(d.fn) || undefined,
      functionSchema: str(d.fn_schema) || undefined,
      args: argMatch ? argMatch[1].trim() : undefined,
      definition: def,
      editable: true
    }
  }

  if (isMysqlLike(k)) {
    const d = (
      await rows(
        sessionId,
        `select TRIGGER_NAME as name, EVENT_OBJECT_TABLE as tbl, ACTION_TIMING as timing,
                EVENT_MANIPULATION as ev, ACTION_STATEMENT as body,
                DEFINER as definer, ACTION_ORIENTATION as lvl
           from information_schema.TRIGGERS
          where EVENT_OBJECT_SCHEMA = ${quoteLiteral(database ?? schema)}
            and TRIGGER_NAME = ${quoteLiteral(name)}`
      )
    )[0]
    if (!d) throw new Error(`触发器 ${name} 不存在`)
    return {
      name,
      schema,
      table: str(d.tbl),
      // MySQL 不能单独启停触发器，只能删了重建；界面上这个勾选框会置灰
      enabled: true,
      timing: str(d.timing).toUpperCase(),
      level: 'ROW',
      events: [str(d.ev).toLowerCase()],
      body: str(d.body),
      definer: str(d.definer) || undefined,
      definition: str(d.body),
      editable: true
    }
  }

  if (k === 'dm') {
    const d = (
      await rows(
        sessionId,
        `select TRIGGER_NAME as name, TABLE_NAME as tbl, TRIGGERING_EVENT as ev,
                TRIGGER_TYPE as typ, STATUS as status, TRIGGER_BODY as body
           from DBA_TRIGGERS
          where OWNER = ${quoteLiteral(schema.toUpperCase())} and TRIGGER_NAME = ${quoteLiteral(name.toUpperCase())}`
      )
    )[0]
    if (!d) throw new Error(`触发器 ${name} 不存在`)
    const typ = str(d.typ).toUpperCase()
    return {
      name,
      schema,
      table: str(d.tbl),
      enabled: str(d.status).toUpperCase() !== 'DISABLED',
      timing: typ.includes('BEFORE') ? 'BEFORE' : 'AFTER',
      level: typ.includes('EACH ROW') ? 'ROW' : 'STATEMENT',
      events: str(d.ev)
        .toLowerCase()
        .split(/[ ,|]+/)
        .filter(Boolean),
      body: str(d.body),
      definition: str(d.body),
      // 达梦这条链路没有真机验证过重建语法，先只让看
      editable: false
    }
  }

  throw new Error('这个数据库没有触发器')
}

/* ------------------------------------------------------------ 表单候选值 */

export async function objectOptions(
  sessionId: string,
  database: string | undefined,
  schema: string
): Promise<{ tables: string[]; functions: string[] }> {
  const drv = sessionDriver(sessionId)
  const [tables, functions] = await Promise.all([
    drv.tables(database, schema).catch(() => []),
    drv.routines(database, schema).catch(() => [])
  ])
  return {
    tables: tables.map((t) => t.name).sort((a, b) => a.localeCompare(b)),
    functions
  }
}

/* ------------------------------------------------------------------ 保存 */

/** 序列 */
export async function saveSequence(
  sessionId: string,
  database: string | undefined,
  schema: string,
  data: SequenceInfo,
  original?: string
): Promise<void> {
  const k: DbKind = sessionDriver(sessionId).kind
  // MariaDB 有 SEQUENCE 引擎；MySQL 8 真的没有序列，不能按 isMysqlLike 一刀切
  if (k === 'mysql') throw new Error('MySQL 8 没有序列')

  const q = (n: string) => quoteIdent(k, n)
  const full = `${q(data.schema)}.${q(data.name)}`
  const int = (v: number, dflt: number) => (Number.isFinite(v) ? Math.trunc(v) : dflt)

  const inc = int(data.increment, 1)
  const min = int(data.min, 1)
  const max = int(data.max, 9223372036854775807)
  const start = int(data.start, min)
  const cache = Math.max(1, int(data.cache, 1))

  if (k === 'dm') {
    // 达梦认 Oracle 那套：CYCLE / NOCYCLE，没有 "NO CYCLE" 这种写法
    const sql =
      `ALTER SEQUENCE ${full} INCREMENT BY ${inc} MINVALUE ${min} MAXVALUE ${max} ` +
      `CACHE ${cache} ${data.cycled ? 'CYCLE' : 'NOCYCLE'}`
    await exec(sessionId, database, sql)
    return
  }

  /*
   * Oracle：和达梦同一套 CYCLE / NOCYCLE 语法，但改名和"当前值"两处不同：
   *   · 改名不是 `ALTER SEQUENCE … RENAME TO`，而是独立的 `RENAME 旧 TO 新`
   *     且必须在对象所属用户的会话下执行（RENAME 不接受 schema 前缀）；
   *   · 当前值不能用 setval（那是 PG 的函数），12c 起用
   *     `ALTER SEQUENCE … RESTART START WITH n`。
   */
  if (k === 'oracle') {
    /*
     * Oracle 不接受 CACHE 1：`CACHE n` 要求 n >= 2，缓存关闭要写 NOCACHE。
     * 表单只有一个数字格，所以 1 在这里翻译成 NOCACHE。
     */
    const cacheClause = cache >= 2 ? `CACHE ${cache}` : 'NOCACHE'
    const opts =
      `INCREMENT BY ${inc} MINVALUE ${min} MAXVALUE ${max} ` +
      `${cacheClause} ${data.cycled ? 'CYCLE' : 'NOCYCLE'}`

    if (!original) {
      await exec(sessionId, database, `CREATE SEQUENCE ${full} ${opts} START WITH ${start}`)
    } else {
      if (original !== data.name) {
        // RENAME 只能改"自己 schema 里的对象"，先把会话切到目标 schema
        await exec(
          sessionId,
          database,
          `ALTER SESSION SET CURRENT_SCHEMA = ${q(data.schema)}`
        )
        await exec(sessionId, database, `RENAME ${q(original)} TO ${q(data.name)}`)
      }
      await exec(sessionId, database, `ALTER SEQUENCE ${full} ${opts}`)
    }

    if (data.current !== null && Number.isFinite(data.current)) {
      if (data.current < min || data.current > max) {
        throw new Error(`当前值 ${data.current} 不在 ${min} … ${max} 之间`)
      }
      await exec(
        sessionId,
        database,
        `ALTER SEQUENCE ${full} RESTART START WITH ${Math.trunc(data.current)}`
      )
    }
    return
  }

  if (k === 'mariadb') {
    // MariaDB 也是 NOCYCLE 一个词；它不支持 PG 的 OWNED BY / setval
    // 库名以 database 为准：MySQL 系树上 schema 有时是空的，直接拿 data.schema 会拼出 ``.`seq`
    const db = database || data.schema || schema
    const target = `${q(db)}.${q(data.name)}`
    const opts =
      `INCREMENT BY ${inc} MINVALUE ${min} MAXVALUE ${max} ` +
      `CACHE ${cache} ${data.cycled ? 'CYCLE' : 'NOCYCLE'}`
    if (!original) {
      await exec(sessionId, database, `CREATE SEQUENCE ${target} ${opts} START WITH ${start}`)
    } else {
      if (original !== data.name) {
        // 序列在 MariaDB 里就是一张 ENGINE=SEQUENCE 的表，改名走 RENAME TABLE
        await exec(sessionId, database, `RENAME TABLE ${q(db)}.${q(original)} TO ${q(data.name)}`)
      }
      await exec(sessionId, database, `ALTER SEQUENCE ${target} ${opts}`)
    }
    if (data.current !== null && Number.isFinite(data.current)) {
      if (data.current < min || data.current > max) {
        throw new Error(`当前值 ${data.current} 不在 ${min} … ${max} 之间`)
      }
      await exec(sessionId, database, `ALTER SEQUENCE ${target} RESTART WITH ${Math.trunc(data.current)}`)
    }
    return
  }

  const sql: string[] = []
  if (original && original !== data.name) {
    const old = `${q(data.schema)}.${q(original)}`
    sql.push(`ALTER SEQUENCE ${old} RENAME TO ${q(data.name)}`)
  }
  if (!original) {
    // 新建时就带全所有属性：先建再 alter 会多打一次库，也让"当前值"无处安放
    sql.push(
      `CREATE SEQUENCE ${full} INCREMENT BY ${inc} MINVALUE ${min} MAXVALUE ${max} ` +
        `START WITH ${start} CACHE ${cache} ${data.cycled ? 'CYCLE' : 'NO CYCLE'}`
    )
  } else {
    sql.push(
      `ALTER SEQUENCE ${full} INCREMENT BY ${inc} MINVALUE ${min} MAXVALUE ${max} ` +
        `CACHE ${cache} ${data.cycled ? 'CYCLE' : 'NO CYCLE'}`
    )
  }

  // 当前值只能 setval；值超出 min..max 时 setval 自己会报错，这里先挡一下
  if (data.current !== null && Number.isFinite(data.current)) {
    if (data.current < min || data.current > max) {
      throw new Error(`当前值 ${data.current} 不在 ${min} … ${max} 之间`)
    }
    sql.push(`SELECT setval(${quoteLiteral(full)}::regclass, ${Math.trunc(data.current)}, true)`)
  }

  if (original) {
    const owned = data.ownedBy
    sql.push(
      owned?.table && owned.column
        ? `ALTER SEQUENCE ${full} OWNED BY ${q(data.schema)}.${q(owned.table)}.${q(owned.column)}`
        : `ALTER SEQUENCE ${full} OWNED BY NONE`
    )
  }

  for (const st of sql) await exec(sessionId, database, st)
}

/** 自定义类型 */
export async function saveType(
  sessionId: string,
  database: string | undefined,
  schema: string,
  data: TypeInfo,
  original?: string
): Promise<void> {
  const k: DbKind = sessionDriver(sessionId).kind
  if (k !== 'postgres' && k !== 'kingbase') throw new Error('这个数据库没有自定义类型')

  const q = (n: string) => quoteIdent(k, n)
  const full = `${q(data.schema)}.${q(data.name)}`
  const lit = (v: string) => quoteLiteral(v)

  if (!original) {
    if (data.form === 'enum') {
      if (!data.labels?.length) throw new Error('枚举至少要有一个值')
      await exec(
        sessionId,
        database,
        `CREATE TYPE ${full} AS ENUM (${data.labels.map(lit).join(', ')})`
      )
      return
    }
    if (data.form === 'composite') {
      const attrs = (data.attribs ?? []).filter((a) => a.name.trim() && a.type.trim())
      if (!attrs.length) throw new Error('复合类型至少要有一个属性')
      await exec(
        sessionId,
        database,
        `CREATE TYPE ${full} AS (${attrs.map((a) => `${q(a.name.trim())} ${a.type.trim()}`).join(', ')})`
      )
      return
    }
    const base = (data.baseType ?? '').trim() || 'text'
    await exec(
      sessionId,
      database,
      `CREATE DOMAIN ${full} AS ${base}` +
        (data.notNull ? ' NOT NULL' : '') +
        (data.defaultExpr?.trim() ? ` DEFAULT ${data.defaultExpr.trim()}` : '')
    )
    return
  }

  const sql: string[] = []
  if (original !== data.name) {
    sql.push(`ALTER TYPE ${q(data.schema)}.${q(original)} RENAME TO ${q(data.name)}`)
  }

  if (data.form === 'enum') {
    const before = ((await typeInfo(sessionId, database, schema, original)).labels ?? []).slice()
    const after = (data.labels ?? []).map((x) => x.trim()).filter(Boolean)
    const removed = before.filter((x) => !after.includes(x))
    if (removed.length) {
      throw new Error(
        `PostgreSQL 不支持删除枚举值（${removed.join('、')}）：只能新建一个类型、把列改过去再删旧的`
      )
    }
    // 只追加：BEFORE / AFTER 会影响枚举排序，界面没暴露顺序，统一追加到末尾
    for (const v of after) {
      if (!before.includes(v)) sql.push(`ALTER TYPE ${full} ADD VALUE ${lit(v)}`)
    }
  } else if (data.form === 'composite') {
    const before = (await typeInfo(sessionId, database, schema, original)).attribs ?? []
    const after = (data.attribs ?? []).filter((a) => a.name.trim() && a.type.trim())
    for (const a of after) {
      const old = before.find((b) => b.name === a.name.trim())
      if (!old) sql.push(`ALTER TYPE ${full} ADD ATTRIBUTE ${q(a.name.trim())} ${a.type.trim()}`)
      else if (old.type !== a.type.trim())
        sql.push(`ALTER TYPE ${full} ALTER ATTRIBUTE ${q(a.name.trim())} TYPE ${a.type.trim()}`)
    }
    for (const b of before) {
      if (!after.some((a) => a.name.trim() === b.name))
        sql.push(`ALTER TYPE ${full} DROP ATTRIBUTE ${q(b.name)}`)
    }
  } else if (data.form === 'domain') {
    const before = await typeInfo(sessionId, database, schema, original)
    if ((before.baseType ?? '') !== (data.baseType ?? '').trim() && (data.baseType ?? '').trim()) {
      throw new Error('域的基类型不能改：需要新建一个域再把列迁过去')
    }
    sql.push(`ALTER DOMAIN ${full} ${data.notNull ? 'SET' : 'DROP'} NOT NULL`)
    sql.push(
      data.defaultExpr?.trim()
        ? `ALTER DOMAIN ${full} SET DEFAULT ${data.defaultExpr.trim()}`
        : `ALTER DOMAIN ${full} DROP DEFAULT`
    )
  } else {
    throw new Error('这种类型不支持在界面上修改')
  }

  if (!sql.length) return
  for (const st of sql) await exec(sessionId, database, st)
}

/** 触发器 */
export async function saveTrigger(
  sessionId: string,
  database: string | undefined,
  schema: string,
  data: TriggerInfo,
  original?: string
): Promise<void> {
  const k: DbKind = sessionDriver(sessionId).kind
  const q = (n: string) => quoteIdent(k, n)

  if (!data.editable) throw new Error('这类数据库的触发器只能查看，不能在这里改')
  if (!data.table) throw new Error('触发器必须挂在某张表上')
  if (!data.events.length) throw new Error('至少要选一个触发事件')

  if (isMysqlLike(k)) {
    const db = database ?? data.schema
    const old = `\`${db}\`.\`${original ?? data.name}\``
    await exec(sessionId, database, `DROP TRIGGER IF EXISTS ${old}`)
    const rowsSql = [
      `CREATE TRIGGER \`${data.name}\` ${data.timing} ${data.events[0].toUpperCase()}`,
      `ON \`${db}\`.\`${data.table}\` FOR EACH ROW`,
      data.body?.trim() || 'BEGIN END'
    ].join('\n')
    await exec(sessionId, database, rowsSql)
    return
  }

  if (k !== 'postgres' && k !== 'kingbase') throw new Error('这个数据库暂不支持在界面上改触发器')

  const full = `${q(data.schema)}.${q(data.table)}`
  const trigFull = `${q(data.schema)}.${q(data.name)}`
  const oldName = original ?? data.name

  // 只动了启停：PG 有现成的语法，不用 DROP 重建。
  // 新建时没有"旧的那个"可查（triggerInfo 找不到会直接抛错），构造一个空的即可；
  // definitionChanged 因 `!original` 恒为 true，下面照常走 DROP IF EXISTS + CREATE。
  const old: TriggerInfo = original
    ? await triggerInfo(sessionId, database, schema, original)
    : {
        name: data.name,
        schema: data.schema,
        table: data.table,
        enabled: data.enabled,
        timing: data.timing,
        level: data.level,
        events: []
      }
  const definitionChanged =
    !original ||
    old.table !== data.table ||
    old.timing !== data.timing ||
    old.level !== data.level ||
    old.events.join(',') !== data.events.join(',') ||
    (old.updateColumns ?? []).join(',') !== (data.updateColumns ?? []).join(',') ||
    (old.when ?? '') !== (data.when ?? '') ||
    (old.functionName ?? '') !== (data.functionName ?? '') ||
    (old.args ?? '') !== (data.args ?? '') ||
    original !== data.name

  const head = `${data.timing} ${data.events
    .map((e) =>
      e === 'update' && data.updateColumns?.length
        ? `UPDATE OF ${data.updateColumns.map((c) => q(c)).join(', ')}`
        : e.toUpperCase()
    )
    .join(' OR ')}`

  if (definitionChanged) {
    const fn = data.functionName?.trim()
    if (!fn) throw new Error('触发器要指定执行哪个函数')
    const fnFull = data.functionSchema ? `${q(data.functionSchema)}.${q(fn)}` : q(fn)
    const tail = `EXECUTE FUNCTION ${fnFull}(${data.args?.trim() ?? ''})`
    const when = data.when?.trim() ? `WHEN (${data.when.trim()}) ` : ''
    // DROP 必须落在**旧**表上：改表时触发器还在旧表里，按新表删是删不掉的
    const oldFull = `${q(data.schema)}.${q(old.table || data.table)}`
    const sql = [
      `DROP TRIGGER IF EXISTS ${q(oldName)} ON ${oldFull}`,
      `CREATE TRIGGER ${q(data.name)}\n  ${head} ON ${full}\n  FOR EACH ${data.level} ${when}${tail}`
    ]
    for (const st of sql) await exec(sessionId, database, st)
  }

  // 启停放在最后：勾了"启用"就是启用，和重建分两步，重建后默认就是启用的
  if (old.enabled !== data.enabled) {
    await exec(
      sessionId,
      database,
      `ALTER TABLE ${full} ${data.enabled ? 'ENABLE' : 'DISABLE'} TRIGGER ${q(data.name)}`
    )
  }
}
