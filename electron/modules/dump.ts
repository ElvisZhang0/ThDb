import type {
  Cell,
  ColumnDef,
  ColumnInfo,
  DbKind,
  DdlOp,
  DumpMode,
  DumpResult,
  TableInfo,
  TableObjects
} from '../types'
import { isMysqlLike } from '../types'
import { quoteIdent, quoteLiteral } from './drivers/shared'
import type { DbDriver } from './drivers'
import { isCancelled, type IoReporter } from './io-task'

/**
 * 库级导出 / 导入。
 *
 * 为什么自己拼 SQL 而不用 pg_dump / mysqldump：
 * 这两样是外部程序，打包后的客户端机器上多半没有；有也不一定和库里版本对得上。
 * 纯 JS 实现的代价是要自己保证「导出的脚本能原样导回去」，所以这里的规矩是：
 *   1. 只写 SQL 文本（.sql），不搞自定义二进制格式 —— 用户随时能打开看一眼、改两句；
 *   2. 生成语句的活尽量交给**数据库自己**（PG 的 quote_nullable、MySQL 的 QUOTE），
 *      免得 JS 这边漏掉某个需要转义的字符（几何、bytea、数组全是坑）；
 *   3. 有把握的先做，没把握的记 warning 继续跑，不因为一张怪表整份导出失败。
 */

export interface DumpCtx {
  kind: DbKind
  database?: string
  schema: string
  /**
   * 只导这一张表。
   *
   * 单表导出走的是同一套逻辑，只是把"整片模式"收窄成一张表：
   * 序列、枚举、函数、视图这些库级对象不再输出，被这张表自己拥有的序列例外
   * （serial 列的默认值指着它，不带上就导不回去）。
   */
  onlyTable?: string
  /** 独占通道：一段逻辑在这条连接上跑完之前不插队 */
  run<T>(fn: (d: DbDriver) => Promise<T>): Promise<T>
  /** 复用设计器那套建表 DDL 生成，保证导出的表结构跟界面上看到的一致 */
  buildDdl(op: DdlOp): string[]
  /** 进度 / 暂停 / 取消。没带任务时（探针、老调用）整条链路自动退化成空转 */
  task?: IoReporter
}

/** 单批取多少行：太小往返多，太大一行行拼接会把内存顶住 */
const CHUNK = 2000
/** 整份脚本的上限，防止把主进程和渲染进程一起撑爆（200 MB 文本已经很难导入了） */
const MAX_BYTES = 200 * 1024 * 1024

/**
 * 撞到体积上限。
 *
 * 单独一个类型，是因为它**不能**被"这张表失败了，接着导下一张"那层 catch 吃掉：
 * 超限之后每一张表都会超限，全被记成"跳过"的结果就是一个看起来成功、
 * 实际少了上百张表数据的文件 —— 几十分钟换一份残缺备份，还以为是好的。
 * 撞上就整趟停下，把原因说清楚。
 */
class DumpOverflow extends Error {
  constructor() {
    super(
      '导出内容超过 200 MB 上限，已中止（没有生成文件）。请把「结构和数据」拆成两次导出，或用数据库自带的备份工具'
    )
    /*
     * 不要改 name。Electron 把跨进程的异常包成 `Name: message`，
     * 改成一个自己起的名字，界面上就会多出一段 `DumpOverflow: ` 前缀。
     * 认类型靠 instanceof，跟名字无关。
     */
  }
}

interface Stats {
  tables: number
  rows: number
  views: number
  bytes: number
}

export async function dumpDatabase(ctx: DumpCtx, mode: DumpMode): Promise<DumpResult> {
  const t0 = Date.now()
  const out: string[] = []
  const warnings: string[] = []
  const stats: Stats = { tables: 0, rows: 0, views: 0, bytes: 0 }

  out.push(
    '-- ---------------------------------------------',
    `-- ThDb 导出：${ctx.onlyTable ? `表 ${ctx.onlyTable}` : modeText(mode)}`,
    `-- 数据库：${ctx.database ?? '(当前库)'}    模式：${ctx.schema || '(默认)'}`,
    `-- 时间：${stamp()}`,
    '-- ---------------------------------------------',
    ''
  )

  // MariaDB 与 MySQL 共用一套导出实现：引号、SET NAMES、information_schema 全都一致
  if (isMysqlLike(ctx.kind)) out.push('SET NAMES utf8mb4;', '')
  else if (ctx.kind !== 'dm') out.push("SET client_encoding = 'UTF8';", '')

  ctx.task?.progress({ phase: 'prepare', text: modeText(mode) })

  if (mode !== 'data') {
    if (isMysqlLike(ctx.kind)) await mysqlStructure(ctx, out, warnings, stats)
    else if (ctx.kind === 'dm') await dmStructure(ctx, out, warnings, stats)
    else await pgStructure(ctx, out, warnings, stats)
  }

  if (mode !== 'structure') {
    if (isMysqlLike(ctx.kind)) await mysqlData(ctx, out, warnings, stats)
    else if (ctx.kind === 'dm') await dmData(ctx, out, warnings, stats)
    else await pgData(ctx, out, warnings, stats)
  }

  const sql = out.join('\n') + '\n'
  /*
   * 收尾这一步不报数字。
   *
   * 面板上的「已处理」是"导到第几张表"，最后一条 read 进度已经把它顶到
   * 362 / 362 了；这里再发一个 done:1 / total:1，等于把总量改写成 1，
   * 进度条会从满格退回 0。收尾只说一句"脚本已生成"。
   */
  ctx.task?.progress({ phase: 'finish', text: '脚本已生成' })
  return {
    sql,
    fileName: `${safeName(ctx.onlyTable || ctx.schema || ctx.database || 'database')}_${fileStamp()}.sql`,
    tables: stats.tables,
    rows: stats.rows,
    views: stats.views,
    warnings,
    durationMs: Date.now() - t0
  }
}

/* ------------------------------------------------------------------ 小工具 */

function modeText(m: DumpMode): string {
  return m === 'structure' ? '仅结构' : m === 'data' ? '仅数据' : '结构与数据'
}

function stamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`
}

function fileStamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(
    d.getMinutes()
  )}${p(d.getSeconds())}`
}

function safeName(s: string): string {
  return s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'database'
}

const text = (v: Cell): string => (v === null || v === undefined ? '' : String(v))

function nameOf(ctx: DumpCtx, name: string): string {
  const q = (n: string) => quoteIdent(ctx.kind, n)
  if (isMysqlLike(ctx.kind)) return ctx.database ? `${q(ctx.database)}.${q(name)}` : q(name)
  return ctx.schema ? `${q(ctx.schema)}.${q(name)}` : q(name)
}

async function queryRows(ctx: DumpCtx, sql: string): Promise<Cell[][]> {
  // 翻页、逐表、逐函数的查询之间都是可以停的地方，顺手当成检查点
  await ctx.task?.gate()
  const r = await ctx.run((d) => d.query(sql))
  if (r.error) throw new Error(r.error)
  return r.rows ?? []
}

/**
 * 一张表开始导出时的进度。
 *
 * 导出这边没有"逐条 SQL"可看 —— 语句是在内存里拼出来的，一次攒一张表的量。
 * 所以日志按**表**给：一行一条，带它是结构还是数据、多少行。
 */
async function stepTable(
  ctx: DumpCtx,
  i: number,
  total: number,
  text: string
): Promise<void> {
  await ctx.task?.gate()
  ctx.task?.progress({ phase: 'read', done: i, total, text })
}

/** 一张表导完（或失败）记一行 */
function doneTable(
  ctx: DumpCtx,
  key: string,
  label: string,
  rows?: number,
  error?: string
): void {
  ctx.task?.stmt({ key, label, ok: !error, error, rows })
}

/**
 * 补分号。
 *
 * buildDdl 吐出来的是「一条条待执行的语句」，本来就不带分号（逐条发不需要）。
 * 但导出的是**脚本**，少一个分号就会把 CREATE TABLE 和 CREATE INDEX 粘成一句，
 * 导回去必然报语法错 —— 这是最容易在肉眼检查里漏掉的一类问题。
 */
function withSemi(sql: string): string {
  const t = sql.trim()
  return /;\s*$/.test(t) ? t : t + ';'
}

/** 把一段语句塞进脚本；超上限就抛错让上层收尾，别让进程 OOM */
function push(out: string[], stats: Stats, lines: string[]): void {
  for (const l of lines) stats.bytes += l.length + 1
  if (stats.bytes > MAX_BYTES) throw new DumpOverflow()
  out.push(...lines)
}

function toColumnDef(c: ColumnInfo, identity: boolean): ColumnDef {
  return {
    name: c.name,
    // identity 列没有 default，靠类型后缀带上，否则导回去会丢掉自增
    type: identity ? `${c.dataType} generated always as identity` : c.dataType,
    nullable: c.nullable !== false,
    primaryKey: c.primaryKey || undefined,
    defaultValue: c.defaultValue || undefined,
    comment: c.comment || undefined,
    collation: c.collation || undefined,
    virtualType: c.virtualType || undefined
  }
}

/* ------------------------------------------------------------ PostgreSQL 结构 */

async function pgStructure(
  ctx: DumpCtx,
  out: string[],
  warnings: string[],
  stats: Stats
): Promise<void> {
  const sch = quoteLiteral(ctx.schema)
  const q = (n: string) => quoteIdent(ctx.kind, n)

  /*
   * 模式本身也要写进脚本。
   * 导出的对象全部带模式前缀，脚本里不先把模式建出来，导回一个空库时
   * 第一条 create sequence 就会报 `schema does not exist` —— 这也是"导出的
   * 脚本拿不回去"最典型的断点。
   */
  if (ctx.schema && ctx.schema !== 'public') {
    push(out, stats, [`create schema if not exists ${q(ctx.schema)};`, ''])
  }

  if (ctx.onlyTable) {
    /*
     * 单表导出：库级对象（枚举 / 函数 / 视图）一律不带，唯独序列要带 ——
     * serial 列的默认值是 nextval('xxx_seq')，序列不在脚本里，导回去第一列就写不进去。
     * 只带这张表自己拥有的那些，不把整个模式的序列拖进来。
     */
    const own = await pgOwnedSequences(ctx, ctx.onlyTable)
    if (own.length) push(out, stats, ['-- 序列（这张表自己的）', ...own, ''])
  } else {
    /* ① 序列：列的默认值 nextval(...) 指向它，必须最先建 */
    const seq = await queryRows(
      ctx,
      `select c.relname, s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         join pg_sequence s on s.seqrelid = c.oid
        where n.nspname = ${sch} and c.relkind = 'S'
        order by c.relname`
    )
    if (seq.length) {
      const lines: string[] = ['-- 序列']
      for (const r of seq) {
        const name = nameOf(ctx, text(r[0]))
        lines.push(
          `create sequence ${name} start with ${text(r[1])} increment by ${text(r[2])} ` +
            `minvalue ${text(r[3])} maxvalue ${text(r[4])} cache ${text(r[5])}` +
            (text(r[6]) === 't' ? ' cycle' : '') +
            ';'
        )
      }
      push(out, stats, [...lines, ''])
    }

      /* ② 枚举类型：列的类型可能指向它 */
    const enums = await queryRows(
      ctx,
      `select t.typname,
              string_agg(quote_literal(e.enumlabel), ', ' order by e.enumsortorder) as labels
         from pg_type t
         join pg_namespace n on n.oid = t.typnamespace
         join pg_enum e on e.enumtypid = t.oid
        where n.nspname = ${sch}
        group by t.typname
        order by t.typname`
    )
    if (enums.length) {
      push(
        out,
        stats,
        ['-- 枚举类型']
          .concat(enums.map((r) => `create type ${nameOf(ctx, text(r[0]))} as enum (${text(r[1])});`))
          .concat('')
      )
    }

      /* ③ 函数：触发器函数要先于触发器存在，所以排在表前面 */
    const fns = await queryRows(
      ctx,
      `select p.proname, pg_get_functiondef(p.oid) as def
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = ${sch} and p.prokind in ('f', 'p', 'w')
        order by p.proname, p.oid`
    )
    if (fns.length) {
      const lines: string[] = ['-- 函数']
      for (const r of fns) {
        const def = text(r[1]).trim()
        if (!def) {
          warnings.push(`函数 ${text(r[0])} 的定义读不出来，已跳过`)
          continue
        }
        lines.push(def.replace(/;\s*$/, '') + ';')
      }
      push(out, stats, [...lines, ''])
    }
  }

  /* ④ 表：列 + 索引 + 约束（外键除外）+ 规则 + 触发器 */
  const tables = await tablesOf(ctx)
  const fks: string[] = []
  let ti = 0
  for (const t of tables) {
    if (t.kind === 'view' || t.kind === 'matview') continue
    if (t.kind === 'partitioned' || t.kind === 'foreign') {
      warnings.push(`${t.name} 是${t.kind === 'partitioned' ? '分区' : '外部'}表，暂不导出`)
      continue
    }
    await stepTable(ctx, ++ti, tables.length, `结构 ${t.name}`)
    try {
      const built = await pgTableDdl(ctx, t)
      push(out, stats, [`-- 表 ${t.name}`, ...built.sql.map(withSemi), ''])
      stats.tables++
      doneTable(ctx, `s:${t.name}`, `表 ${t.name} 结构`)

      // 外键单独排到所有表之后：否则被引用的表还没建，ALTER 就失败
      for (const c of built.objs?.constraints ?? []) {
        if (c.kind !== 'foreignKey') continue
        fks.push(`alter table ${nameOf(ctx, t.name)} add constraint ${q(c.name)} ${c.body};`)
        if (ctx.onlyTable) {
          warnings.push('这张表有外键：被引用的表要先存在，否则导回时会报「relation does not exist」')
        }
      }
    } catch (err) {
      if (isCancelled(err) || err instanceof DumpOverflow) throw err
      const msg = (err as Error).message
      warnings.push(`${t.name} 结构导出失败：${msg}`)
      doneTable(ctx, `s:${t.name}`, `表 ${t.name} 结构`, undefined, msg)
    }
  }

  if (fks.length) push(out, stats, ['-- 外键', ...fks, ''])

  /* ⑤ 视图 / 物化视图：依赖表和函数，放最后 */
  if (ctx.onlyTable) return
  const views = await queryRows(
    ctx,
    `select c.relname, c.relkind, pg_get_viewdef(c.oid, true) as def
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${sch} and c.relkind in ('v', 'm')
      order by c.relname`
  )
  if (views.length) {
    const lines: string[] = ['-- 视图']
    for (const r of views) {
      const name = nameOf(ctx, text(r[0]))
      const def = text(r[2]).trim().replace(/;\s*$/, '')
      if (!def) {
        warnings.push(`视图 ${text(r[0])} 没有可读的定义，已跳过`)
        continue
      }
      const head = text(r[1]) === 'm' ? 'create materialized view' : 'create or replace view'
      lines.push(`${head} ${name} as`, def + ';')
      stats.views++
    }
    push(out, stats, [...lines, ''])
  }
}

async function tablesOf(ctx: DumpCtx): Promise<TableInfo[]> {
  const all = await ctx.run((d) => d.tables(ctx.database, ctx.schema))
  if (!ctx.onlyTable) return all
  const hit = all.filter((t) => t.name === ctx.onlyTable)
  if (!hit.length) throw new Error(`模式 ${ctx.schema} 里没有表 ${ctx.onlyTable}`)
  return hit
}

/**
 * 单表导出时，只带上这张表自己拥有的序列。
 *
 * serial 列的默认值就是 `nextval('...'::regclass)`，序列不在脚本里，
 * 导回去第一条 insert 就报 "relation ... does not exist"。
 * 用 `pg_get_serial_sequence` 一列列问，比自己写 pg_depend 稳妥：
 * 它认得 identity 列、也认得手工 `ALTER COLUMN SET DEFAULT nextval(...)` 的情况。
 */
async function pgOwnedSequences(ctx: DumpCtx, table: string): Promise<string[]> {
  const cols = await ctx.run((d) => d.columns(ctx.database, ctx.schema, table))
  const out: string[] = []
  const seen = new Set<string>()

  for (const c of cols) {
    const r = await queryRows(
      ctx,
      `select pg_get_serial_sequence(${quoteLiteral(nameOf(ctx, table))}, ${quoteLiteral(c.name)})`
    )
    const seq = r[0] ? text(r[0][0]) : ''
    if (!seq || seen.has(seq)) continue
    seen.add(seq)
    try {
      const m = await queryRows(
        ctx,
        `select s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle
           from pg_sequence s
          where s.seqrelid = ${quoteLiteral(seq)}::regclass`
      )
      if (!m.length) continue
      out.push(
        `create sequence if not exists ${seq} start with ${text(m[0][0])} ` +
          `increment by ${text(m[0][1])} minvalue ${text(m[0][2])} maxvalue ${text(m[0][3])} ` +
          `cache ${text(m[0][4])}` +
          (text(m[0][5]) === 't' ? ' cycle' : '') +
          ';'
      )
    } catch {
      out.push(`create sequence if not exists ${seq};`)
    }
  }
  return out
}

async function pgTableDdl(
  ctx: DumpCtx,
  t: TableInfo
): Promise<{ sql: string[]; objs?: TableObjects }> {
  const cols = await ctx.run((d) => d.columns(ctx.database, ctx.schema, t.name))
  if (!cols.length) throw new Error('没有读到字段')

  // identity 列：ColumnInfo 里没有这一位，问一次系统表
  const ident = await queryRows(
    ctx,
    `select a.attname
       from pg_attribute a
      where a.attrelid = ${quoteLiteral(nameOf(ctx, t.name))}::regclass
        and a.attidentity in ('a', 'd')`
  )
  const identNames = new Set(ident.map((r) => text(r[0])))

  let objs: TableObjects = { indexes: [], constraints: [], rules: [], triggers: [], options: {} }
  if (ctx.kind !== 'dm') {
    try {
      objs = await ctx.run((d) => {
        if (!d.tableObjects) throw new Error('这个连接读不到索引 / 约束')
        return d.tableObjects(ctx.database, ctx.schema, t.name)
      })
    } catch (err) {
      throw new Error('读取索引 / 约束失败：' + (err as Error).message)
    }
  }

  const sql = ctx.buildDdl({
    op: 'createTable',
    database: ctx.database,
    schema: ctx.schema,
    name: t.name,
    columns: cols.map((c) => toColumnDef(c, identNames.has(c.name))),
    comment: t.comment ?? objs.comment,
    indexes: objs.indexes,
    // 外键不在这里建，由调用方排到所有表之后
    constraints: (objs.constraints ?? []).filter((c) => c.kind !== 'foreignKey'),
    rules: objs.rules,
    triggers: objs.triggers,
    options: objs.options
  })
  return { sql, objs }
}

/* ---------------------------------------------------------------- MySQL 结构 */

async function mysqlStructure(
  ctx: DumpCtx,
  out: string[],
  warnings: string[],
  stats: Stats
): Promise<void> {
  const tables = await tablesOf(ctx)

  let ti = 0
  for (const t of tables) {
    if (t.kind === 'view') continue
    await stepTable(ctx, ++ti, tables.length, `结构 ${t.name}`)
    try {
      // SHOW CREATE TABLE 是 MySQL 自己的定义输出：索引、外键、注释、引擎一次给全
      const r = await queryRows(ctx, `show create table ${nameOf(ctx, t.name)}`)
      const raw = r[0] ? text(r[0][r[0].length - 1]) : ''
      if (!raw) throw new Error('SHOW CREATE TABLE 没有返回内容')
      push(out, stats, [`-- 表 ${t.name}`, raw.replace(/;\s*$/, '') + ';', ''])
      stats.tables++
      doneTable(ctx, `s:${t.name}`, `表 ${t.name} 结构`)
    } catch (err) {
      if (isCancelled(err) || err instanceof DumpOverflow) throw err
      const msg = (err as Error).message
      warnings.push(`${t.name} 结构导出失败：${msg}`)
      doneTable(ctx, `s:${t.name}`, `表 ${t.name} 结构`, undefined, msg)
    }
  }

  for (const t of tables) {
    if (t.kind !== 'view' || ctx.onlyTable) continue
    try {
      const r = await queryRows(ctx, `show create view ${nameOf(ctx, t.name)}`)
      const raw = r[0] ? text(r[0][r[0].length - 1]) : ''
      if (!raw) throw new Error('SHOW CREATE VIEW 没有返回内容')
      push(out, stats, [`-- 视图 ${t.name}`, raw.replace(/;\s*$/, '') + ';', ''])
      stats.views++
    } catch (err) {
      warnings.push(`${t.name} 视图导出失败：${(err as Error).message}`)
    }
  }

  // 触发器：SHOW CREATE TABLE 不含它，得单独取
  try {
    const trg = await queryRows(
      ctx,
      `select trigger_name from information_schema.triggers
        where trigger_schema = ${quoteLiteral(ctx.schema)}` +
        (ctx.onlyTable ? ` and event_object_table = ${quoteLiteral(ctx.onlyTable)}` : '') +
        ` order by trigger_name`
    )
    if (trg.length) {
      const lines: string[] = ['-- 触发器']
      for (const r of trg) {
        await ctx.task?.gate()
        const name = text(r[0])
        try {
          const d = await queryRows(ctx, `show create trigger ${quoteIdent(ctx.kind, ctx.schema)}.${quoteIdent(ctx.kind, name)}`)
          const raw = d[0] ? text(d[0][d[0].length - 1]) : ''
          if (raw) lines.push(raw.replace(/;\s*$/, '') + ';')
          doneTable(ctx, `t:${name}`, `触发器 ${name}`)
        } catch (err) {
          if (isCancelled(err) || err instanceof DumpOverflow) throw err
          const msg = (err as Error).message
          warnings.push(`触发器 ${name} 导出失败：${msg}`)
          doneTable(ctx, `t:${name}`, `触发器 ${name}`, undefined, msg)
        }
      }
      if (lines.length > 1) push(out, stats, [...lines, ''])
    }
  } catch (err) {
    warnings.push('读不到触发器清单：' + (err as Error).message)
  }
}

/* ------------------------------------------------------------------ 达梦结构 */

async function dmStructure(
  ctx: DumpCtx,
  out: string[],
  warnings: string[],
  stats: Stats
): Promise<void> {
  const tables = await tablesOf(ctx)
  let ti = 0
  for (const t of tables) {
    if (t.kind === 'view') continue
    await stepTable(ctx, ++ti, tables.length, `结构 ${t.name}`)
    try {
      const built = await pgTableDdl(ctx, t)
      push(out, stats, [`-- 表 ${t.name}`, ...built.sql.map(withSemi), ''])
      stats.tables++
      doneTable(ctx, `s:${t.name}`, `表 ${t.name} 结构`)
    } catch (err) {
      if (isCancelled(err) || err instanceof DumpOverflow) throw err
      const msg = (err as Error).message
      warnings.push(`${t.name} 结构导出失败：${msg}`)
      doneTable(ctx, `s:${t.name}`, `表 ${t.name} 结构`, undefined, msg)
    }
  }

  if (ctx.onlyTable) return
  try {
    const views = await queryRows(
      ctx,
      `select view_name, text from all_views
        where owner = ${quoteLiteral(ctx.schema.toUpperCase())}
        order by view_name`
    )
    if (views.length) {
      const lines: string[] = ['-- 视图']
      for (const r of views) {
        const def = text(r[1]).trim().replace(/;\s*$/, '')
        if (!def) {
          warnings.push(`视图 ${text(r[0])} 没有可读定义，已跳过`)
          continue
        }
        lines.push(`${def};`)
        stats.views++
      }
      push(out, stats, [...lines, ''])
    }
  } catch (err) {
    warnings.push('读视图定义失败：' + (err as Error).message)
  }
}

/* -------------------------------------------------------------------- 数据 */

/** PG：让服务端自己拼 INSERT。几何 / bytea / 数组的转义全交给 quote_nullable */
async function pgData(
  ctx: DumpCtx,
  out: string[],
  warnings: string[],
  stats: Stats
): Promise<void> {
  const tables = (await tablesOf(ctx)).filter((t) => t.kind === 'table')

  let ti = 0
  for (const t of tables) {
    const full = nameOf(ctx, t.name)
    await stepTable(ctx, ++ti, tables.length, `数据 ${t.name}`)
    try {
      const cols = await ctx.run((d) => d.columns(ctx.database, ctx.schema, t.name))
      // 生成列不能插入；identity always 要 OVERRIDING SYSTEM VALUE 才能写值
      const flags = await queryRows(
        ctx,
        `select a.attname, a.attidentity, a.attgenerated
           from pg_attribute a
          where a.attrelid = ${quoteLiteral(full)}::regclass
            and a.attnum > 0 and not a.attisdropped`
      )
      const gen = new Set(flags.filter((r) => text(r[2]) === 's').map((r) => text(r[0])))
      const alwaysIdent = flags.some((r) => text(r[1]) === 'a')
      const use = cols.filter((c) => !gen.has(c.name))
      if (!use.length) continue

      const colList = use.map((c) => quoteIdent(ctx.kind, c.name)).join(', ')
      /*
       * 值之间用 `|| ', ' ||` 连，不能用 `, ', ', ` 那种"逗号分隔"的拼法：
       * 那会把整条 select 拆成好几列（`'head' || a`、`', '`、`b || ');'`），
       * 取 row[0] 就只剩前半截 —— 导出文件里全是半句 insert。
       */
      const valList = use
        .map((c) => `quote_nullable(${quoteIdent(ctx.kind, c.name)}::text)`)
        .join(" || ', ' || ")
      const head =
        `'insert into ${full} (${colList})` +
        (alwaysIdent ? ' overriding system value' : '') +
        ` values ('`
      const tail = `');'`
      /*
       * 分页用 ctid 游标，不用 limit/offset。
       *
       * offset 每翻一页都要把前面所有行重新数一遍（PG 没有"跳到第 N 行"的捷径），
       * 一张几百万行的表翻到底就是 O(n²)，导出直接从"等一会儿"变成"等一晚上"。
       * ctid 是行的物理位置，`where ctid > 上一页最后一行` 每页只扫后面那段，
       * 而且顺序稳定 —— 不会出现 offset 那种"翻页时数据被改了就漏行"。
       */
      /*
       * ctid 这一列**必须起别名**。
       *
       * `select ctid::text, ... order by ctid` 里那个裸标识符会先匹配"输出列名"，
       * 而 `ctid::text` 的输出列名恰好就叫 ctid —— 于是排序按**文本**走
       * （`(0,1)` < `(0,10)` < `(0,100)`），配上下面的 `where ctid > '…'::tid`
       * （真实 tid 比较）就会成片跳过还没导出的行。
       * 实测 5000 行的表只导出了 3589 行，而且不报任何错 —— 数据静默丢失。
       */
      const body =
        `select ctid::text as __ctid, ${head} || ${valList} || ${tail} from ${full}`

      const lines: string[] = [`-- 表 ${t.name} 数据`]
      let last = ''
      let n = 0
      for (;;) {
        const where = last ? ` where ctid > ${quoteLiteral(last)}::tid` : ''
        const r = await queryRows(ctx, `${body}${where} order by ctid limit ${CHUNK}`)
        if (!r.length) break
        // 第 0 列是 ctid，真正要的 insert 文本在第 1 列
        for (const row of r) lines.push(text(row[1]))
        n += r.length
        last = text(r[r.length - 1][0])
        ctx.task?.progress({ phase: 'read', done: n, text: `数据 ${t.name}（已 ${n} 行）` })
        if (r.length < CHUNK) break
      }
      if (n) {
        // 自增列：把序列推到 max+1，否则导入后第一条 insert 就撞主键
        const seqs = await queryRows(
          ctx,
          `select a.attname, pg_get_serial_sequence(${quoteLiteral(full)}, a.attname)
             from pg_attribute a
            where a.attrelid = ${quoteLiteral(full)}::regclass
              and a.attnum > 0 and not a.attisdropped`
        )
        for (const row of seqs) {
          const seq = text(row[1])
          if (!seq) continue
          lines.push(
            `select setval(${quoteLiteral(seq)}, ` +
              `(select coalesce(max(${quoteIdent(ctx.kind, text(row[0]))}), 0) from ${full}) + 1, false);`
          )
        }
      }
      push(out, stats, [...lines, ''])
      stats.rows += n
      doneTable(ctx, `d:${t.name}`, `表 ${t.name} 数据`, n)
    } catch (err) {
      if (isCancelled(err) || err instanceof DumpOverflow) throw err
      const msg = (err as Error).message
      warnings.push(`${t.name} 数据导出失败：${msg}`)
      doneTable(ctx, `d:${t.name}`, `表 ${t.name} 数据`, undefined, msg)
    }
  }
}

async function mysqlData(
  ctx: DumpCtx,
  out: string[],
  warnings: string[],
  stats: Stats
): Promise<void> {
  const tables = (await tablesOf(ctx)).filter((t) => t.kind === 'table')
  let ti = 0
  for (const t of tables) {
    const full = nameOf(ctx, t.name)
    await stepTable(ctx, ++ti, tables.length, `数据 ${t.name}`)
    try {
      const cols = await ctx.run((d) => d.columns(ctx.database, ctx.schema, t.name))
      if (!cols.length) continue
      const colList = cols.map((c) => quoteIdent(ctx.kind, c.name)).join(', ')
      const vals = cols.map((c) => `ifnull(quote(${quoteIdent(ctx.kind, c.name)}), 'null')`)
      const sql =
        `select concat('insert into ${full} (${colList}) values (', ` +
        vals.join(", ', ', ") +
        `, ');') from ${full}`

      const lines: string[] = [`-- 表 ${t.name} 数据`]
      let offset = 0
      let n = 0
      for (;;) {
        const r = await queryRows(ctx, `${sql} limit ${CHUNK} offset ${offset}`)
        if (!r.length) break
        for (const row of r) lines.push(text(row[0]))
        n += r.length
        offset += r.length
        ctx.task?.progress({ phase: 'read', done: n, text: `数据 ${t.name}（已 ${n} 行）` })
        if (r.length < CHUNK) break
      }
      push(out, stats, [...lines, ''])
      stats.rows += n
      doneTable(ctx, `d:${t.name}`, `表 ${t.name} 数据`, n)
    } catch (err) {
      if (isCancelled(err) || err instanceof DumpOverflow) throw err
      const msg = (err as Error).message
      warnings.push(`${t.name} 数据导出失败：${msg}`)
      doneTable(ctx, `d:${t.name}`, `表 ${t.name} 数据`, undefined, msg)
    }
  }
}

async function dmData(
  ctx: DumpCtx,
  out: string[],
  warnings: string[],
  stats: Stats
): Promise<void> {
  const tables = (await tablesOf(ctx)).filter((t) => t.kind === 'table')
  let ti = 0
  for (const t of tables) {
    const full = nameOf(ctx, t.name)
    await stepTable(ctx, ++ti, tables.length, `数据 ${t.name}`)
    try {
      const cols = await ctx.run((d) => d.columns(ctx.database, ctx.schema, t.name))
      if (!cols.length) continue
      const q = (n: string) => quoteIdent(ctx.kind, n)
      const colList = cols.map((c) => q(c.name)).join(', ')
      const vals = cols.map(
        (c) =>
          `case when ${q(c.name)} is null then 'null' else ''''||replace(cast(${q(c.name)} as varchar(4000)), '''','''''')||'''' end`
      )
      const sql =
        `select 'insert into ${full} (${colList}) values (' || ` +
        vals.join(` || ', ' || `) +
        ` || ');' from ${full}`
      const r = await queryRows(ctx, sql)
      const lines: string[] = [`-- 表 ${t.name} 数据`]
      for (const row of r) lines.push(text(row[0]))
      push(out, stats, [...lines, ''])
      stats.rows += r.length
      doneTable(ctx, `d:${t.name}`, `表 ${t.name} 数据`, r.length)
      if (r.length) {
        warnings.push('达梦的数据导出把值转成 4000 字符的文本，超长的大字段（CLOB / BLOB）会被截断')
      }
    } catch (err) {
      if (isCancelled(err) || err instanceof DumpOverflow) throw err
      const msg = (err as Error).message
      warnings.push(`${t.name} 数据导出失败：${msg}`)
      doneTable(ctx, `d:${t.name}`, `表 ${t.name} 数据`, undefined, msg)
    }
  }
}
