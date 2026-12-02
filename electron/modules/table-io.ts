import type {
  Cell,
  ColumnInfo,
  CsvExportResult,
  DbKind,
  ShpExportResult,
  TableImportResult,
  TableIoRequest,
  XlsxExportResult
} from '../types'
import { isMysqlLike } from '../types'
import { quoteIdent, quoteLiteral } from './drivers/shared'
import type { DbDriver } from './drivers'
import { buildShapefile, readShapefile, wkbToGeom, type ShpField, type ShpRecord } from './shapefile'
import type { IoReporter } from './io-task'

/**
 * 单表的导出 / 导入（CSV、Shapefile）。
 *
 * 和库级导出（dump.ts）的分工：
 *   dump.ts     按模式 / 库整批走，产出 .sql；
 *   这里        按表走，能出 CSV（给 Excel 看）和 shp 包（给 GIS 看）。
 *
 * 两条贯穿全篇的原则：
 *   1. **导出的是"能再导回来"的东西**，不是"看起来像那么回事"的东西。
 *      CSV 里 NULL 和空串必须能区分（NULL 写空、空串写 ""），
 *      否则导回来一列数据全从 null 变成 ''，而这个差别在老系统里是要命。
 *   2. **导入是"全有或全无"**。整份文件放一个事务里，第 3 万行出错就整体回滚 ——
 *      半个文件进库比一行都没进去更难收拾，而且没人知道停在哪。
 */

export type TableTarget = TableIoRequest

export interface TableIoContext {
  kind: DbKind
  /** 独占通道：一次导出 / 导入期间不让别的语句插进来 */
  run<T>(fn: (d: DbDriver) => Promise<T>): Promise<T>
  /** 进度 / 暂停 / 取消（见 io-task.ts）；不带任务时全部退化成空转 */
  task?: IoReporter
}

/* ------------------------------------------------------------------ 通用小工具 */

const text = (v: Cell): string => (v === null || v === undefined ? '' : String(v))

function ident(kind: DbKind, t: TableTarget): string {
  const q = (n: string) => quoteIdent(kind, n)
  const scope = isMysqlLike(kind) ? t.database : t.schema
  return scope ? `${q(scope)}.${q(t.table)}` : q(t.table)
}

function fileStamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function safeName(s: string): string {
  return s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'table'
}

async function rows(d: DbDriver, sql: string): Promise<Cell[][]> {
  const r = await d.query(sql)
  if (r.error) throw new Error(r.error)
  return r.rows ?? []
}

async function columnsOf(d: DbDriver, t: TableTarget): Promise<ColumnInfo[]> {
  const cols = await d.columns(t.database, t.schema, t.table)
  if (!cols.length) throw new Error(`没能读到 ${t.table} 的字段`)
  return cols
}

/* -------------------------------------------------------------- 空间列识别 */

const MYSQL_SPATIAL = /^(geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geomcollection|geometrycollection)$/i

export interface SpatialCol {
  name: string
  srid?: number
  geomType: string
}

/**
 * 找表里的几何列。
 *
 * PG 的 `point` 是内置的几何点（不是 PostGIS 的 geometry），所以只有带
 * `geometry(...)` / `geography(...)` 前缀的才算；MySQL 反过来，它的空间列
 * 就叫 `point` / `polygon`，不带前缀 —— 两边判法不能共用一套。
 */
export function spatialColumnOf(cols: ColumnInfo[], kind: DbKind): SpatialCol | null {
  if (kind === 'dm') return null
  for (const c of cols) {
    const t = (c.dataType ?? '').trim()
    if (isMysqlLike(kind)) {
      if (!MYSQL_SPATIAL.test(t)) continue
      return {
        name: c.name,
        srid: c.srid && c.srid > 0 ? c.srid : undefined,
        geomType: t.toUpperCase()
      }
    }
    const m = /^(geometry|geography)\s*(?:\(\s*([A-Za-z]+)\s*(?:,\s*(-?\d+))?\s*\))?/i.exec(t)
    if (!m) continue
    return {
      name: c.name,
      srid: m[3] ? Number(m[3]) : undefined,
      geomType: (m[2] || 'GEOMETRY').toUpperCase()
    }
  }
  return null
}

/* ------------------------------------------------------------------ CSV 导出 */

/** 一个字段要不要加引号：只加在会被误解的地方，文件才好看得下去 */
function csvCell(v: Cell): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  const s = String(v)
  if (s === '') return '""'
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

export async function exportTableCsv(
  ctx: TableIoContext,
  t: TableTarget
): Promise<CsvExportResult> {
  const warnings: string[] = []

  return ctx.run(async (d) => {
    const cols = await columnsOf(d, t)
    const spatial = spatialColumnOf(cols, ctx.kind)
    const full = ident(ctx.kind, t)
    const q = (n: string) => quoteIdent(ctx.kind, n)

    /*
     * 几何 / 二进制列必须转成文本再取，否则会是 Buffer / 原始字节，
     * 拼进 CSV 就是一堆乱码。几何转 WKT（人看得懂，也能原样导回来）。
     */
    const sel = cols
      .map((c) => {
        const name = q(c.name)
        if (spatial && c.name === spatial.name) {
          if (isMysqlLike(ctx.kind)) return `ST_AsText(${name})`
          return `ST_AsText(${name})`
        }
        if (/^(json|xml|bytea|blob|binary|varbinary|image|raw|clob|text|longtext|mediumtext)/i.test(c.dataType ?? '')) {
          return isMysqlLike(ctx.kind) ? `cast(${name} as char)` : `${name}::text`
        }
        return name
      })
      .join(', ')

    const lines: string[] = [cols.map((c) => csvCell(c.name)).join(',')]
    let total = 0
    let last = ''

    ctx.task?.progress({ phase: 'read', text: '正在读数据' })

    for (;;) {
      // 一页一个检查点：取消在这里生效，暂停时停在这一页之前
      await ctx.task?.gate()
      // PG 用 ctid 游标翻页：offset 越翻越慢，几百万行会从"一会儿"变成"一晚上"
      const where =
        ctx.kind === 'postgres' && last ? ` where ctid > ${quoteLiteral(last)}::tid` : ''
      const limit = isMysqlLike(ctx.kind) ? ` limit 2000 offset ${total}` : ' limit 2000'
      const sql =
        ctx.kind === 'postgres'
          ? // ctid 必须起别名，否则 `order by ctid` 会按输出列（文本）排序，成片漏行
            `select ctid::text as __ctid, ${sel} from ${full}${where} order by ctid limit 2000`
          : `select ${sel} from ${full}${limit}`

      const r = await rows(d, sql)
      if (!r.length) break
      for (const row of r) {
        const cells = ctx.kind === 'postgres' ? row.slice(1) : row
        lines.push(cells.map(csvCell).join(','))
      }
      total += r.length
      if (ctx.kind === 'postgres') last = text(r[r.length - 1][0])
      ctx.task?.progress({ phase: 'read', done: total, text: `已读出 ${total} 行` })
      if (r.length < 2000) break
    }

    if (spatial) warnings.push(`几何列「${spatial.name}」按 WKT 文本导出`)
    return {
      csv: lines.join('\r\n') + '\r\n',
      fileName: `${safeName(t.table)}_${fileStamp()}.csv`,
      rows: total,
      columns: cols.length,
      warnings
    }
  })
}

/* ------------------------------------------------------------------ CSV 解析 */

export interface CsvTable {
  /** 表头（已去 BOM、去首尾空白） */
  header: string[]
  /** 数据行：null = 未加引号的空（NULL）；'' = 引号里的空串 */
  rows: (string | null)[][]
}

/**
 * RFC4180 解析。
 *
 * 三件事必须做对，否则真实文件一定读歪：
 *   · 引号里的逗号 / 换行不算分隔（Excel 导出的单元格带换行是常事）；
 *   · `""` 是两个字符的转义，不是"空串结束"；
 *   · 未加引号的空 = NULL，加了引号的空 = 空串。分不清的话，
 *     导入后一排 null 会默默变成 ''，外键、唯一约束的判断全跟着变。
 */
export function parseCsv(input: string): CsvTable {
  let s = input
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1)

  const rows: (string | null)[][] = []
  let row: (string | null)[] = []
  let i = 0
  let field = ''
  let quoted = false
  let inQuotes = false

  const endField = () => {
    row.push(!quoted && field === '' ? null : field)
    field = ''
    quoted = false
  }
  const endRow = () => {
    endField()
    // 整行都空（Excel 常在末尾留空行）直接丢
    if (row.some((c) => c !== null)) rows.push(row)
    row = []
  }

  while (i < s.length) {
    const ch = s[i]
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
      quoted = true
      i++
      continue
    }
    if (ch === ',') {
      endField()
      i++
      continue
    }
    if (ch === '\r') {
      if (s[i + 1] === '\n') i++
      endRow()
      i++
      continue
    }
    if (ch === '\n') {
      endRow()
      i++
      continue
    }
    field += ch
    i++
  }
  if (field !== '' || row.length) endRow()

  const header = (rows.shift() ?? []).map((c) => (c === null ? '' : c.trim()))
  return { header, rows }
}

/* ------------------------------------------------------------------ 字面量 */

/**
 * MySQL 的字符串字面量。
 *
 * 不能直接用 quoteLiteral：MySQL 默认把 `\` 当转义符，
 * 一个 `C:\data` 写进去会变成 `C:data`（`\d` 是未定义转义，反斜杠被吃掉），
 * 而库那边一点错都不报 —— 数据静默损坏，最难查的一类。
 */
function mysqlLiteral(s: string): string {
  return (
    "'" +
    s
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "''")
      .replace(/\u0000/g, '\\0')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\u001a/g, '\\Z') +
    "'"
  )
}

function strLiteral(kind: DbKind, s: string): string {
  return isMysqlLike(kind) ? mysqlLiteral(s) : quoteLiteral(s)
}

const NUM_TYPE = /^(smallint|integer|int2|int4|int8|bigint|serial|bigserial|smallserial|decimal|numeric|number|real|double|float4|float8|float|money|tinyint|mediumint|int|bit)/i
const BOOL_TYPE = /^(boolean|bool)/i

function isNumericText(s: string): boolean {
  return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s.trim())
}

/**
 * 把一个 CSV 单元格变成 SQL 里的一段值。
 *
 * 几何列额外做一次「WKT → 几何」：CSV 里几何是文本，
 * 直接当字符串写进 geometry 列会报类型错，必须 ST_GeomFromText。
 * 目标列声明了 SRID 且不是 4326 时再 ST_Transform —— 否则写进去就是
 * 一堆按米制投影解释的经纬度，图上跑到海里去了。
 */
function valueSql(
  kind: DbKind,
  raw: string | null,
  col: ColumnInfo,
  spatial: SpatialCol | null,
  srcSrid: number
): string {
  if (raw === null) return 'NULL'

  if (spatial && spatial.name === col.name) {
    const wkt = raw.trim()
    if (!wkt) return 'NULL'
    const from = `ST_GeomFromText(${strLiteral(kind, wkt)}, ${srcSrid})`
    if (!spatial.srid || spatial.srid === srcSrid) return from
    return `ST_Transform(${from}, ${spatial.srid})`
  }

  const type = col.dataType ?? ''
  if (BOOL_TYPE.test(type)) {
    const s = raw.trim().toLowerCase()
    if (['1', 't', 'true', 'y', 'yes', '是'].includes(s)) return isMysqlLike(kind) ? '1' : 'true'
    if (['0', 'f', 'false', 'n', 'no', '否'].includes(s)) return isMysqlLike(kind) ? '0' : 'false'
    return strLiteral(kind, raw)
  }
  if (NUM_TYPE.test(type) && isNumericText(raw)) return raw.trim()
  return strLiteral(kind, raw)
}

/* ------------------------------------------------------------- CSV / SHP 导入 */

function buildInsert(
  kind: DbKind,
  full: string,
  cols: ColumnInfo[],
  values: (string | null)[][],
  spatial: SpatialCol | null,
  srcSrid: number
): string {
  const head = `insert into ${full} (${cols.map((c) => quoteIdent(kind, c.name)).join(', ')}) values `
  const body = values
    .map(
      (row) =>
        '(' +
        row
          .map((v, i) => valueSql(kind, v, cols[i], spatial, srcSrid))
          .join(', ') +
        ')'
    )
    .join(', ')
  return head + body
}

/** 每批多少行：一条 insert 塞太多会顶到库的语句长度上限，太少又是一堆往返 */
const BATCH = 200

async function runInserts(
  d: DbDriver,
  full: string,
  cols: ColumnInfo[],
  rowsIn: (string | null)[][],
  spatial: SpatialCol | null,
  srcSrid: number,
  /** 这批数据在文件里的起始行号（报错时指回去） */
  firstLine: number,
  warnings: string[],
  task?: IoReporter
): Promise<{ inserted: number; failedAt?: number; error?: string }> {
  const begun = await d.query('begin', 1)
  if (begun.error) throw new Error(begun.error)

  let inserted = 0
  try {
    for (let i = 0; i < rowsIn.length; i += BATCH) {
      /*
       * 批与批之间是这条导入唯一能停的地方。
       *
       * 取消抛 IoCancelled，落到下面的 catch 里 —— 它先回滚再往外抛，
       * 所以"取消"和"失败"走的是同一条收尾路径：库回到导入前的样子。
       */
      await task?.gate()

      const slice = rowsIn.slice(i, i + BATCH)
      const sql = buildInsert(d.kind, full, cols, slice, spatial, srcSrid)
      const key = `b${i}`
      const line = firstLine + i
      const t1 = Date.now()
      task?.stmt({ key, index: line, sql })

      /*
       * 驱动有两条出错的路：query 返回 `{error}`，或者直接抛异常。
       * 两条都得当失败处理 —— 只判 `r.error` 的话，PG 的语法 / 类型错会以
       * 异常形式逃出去，用户看到的是一句笼统的 "Error invoking remote method"，
       * 没有"第几行"，也没有"已回滚"。
       */
      let failed = ''
      try {
        const r = await d.query(sql, 1)
        if (r.error) failed = r.error
        else inserted += r.affectedRows ?? slice.length
      } catch (err) {
        failed = rawText(err)
      }

      if (failed) {
        await d.query('rollback', 1).catch(() => undefined)
        // 整批一起失败时，只报批首行等于让人在 200 行里自己找；单独定位一下
        const at = slice.length > 1 ? await findBadRow(d, full, cols, slice, spatial, srcSrid) : 0
        task?.stmt({ key, index: line, sql, ok: false, error: failed, ms: Date.now() - t1 })
        return { inserted: 0, failedAt: firstLine + i + at, error: failed }
      }
      task?.stmt({
        key,
        index: line,
        sql,
        ok: true,
        rows: slice.length,
        ms: Date.now() - t1
      })
      task?.progress({ phase: 'write', done: i + slice.length, text: `已写入 ${inserted} 行` })
    }
    const done = await d.query('commit', 1)
    if (done.error) throw new Error(done.error)
    return { inserted }
  } catch (err) {
    await d.query('rollback', 1).catch(() => undefined)
    throw err
  }
}

/**
 * 在一批里找出到底是第几行坏了。
 *
 * 批量 insert 的报错不带行号，200 行一批就意味着"文件第 1~200 行有一段有问题"。
 * 事务已经回滚了，这里在一条新事务里逐行试，找到第一条报错的就停，
 * 然后回滚 —— 只是为了让提示能精确到行，不留下任何数据。
 */
async function findBadRow(
  d: DbDriver,
  full: string,
  cols: ColumnInfo[],
  slice: (string | null)[][],
  spatial: SpatialCol | null,
  srcSrid: number
): Promise<number> {
  const begun = await d.query('begin', 1)
  if (begun.error) return 0
  let bad = 0
  for (let j = 0; j < slice.length; j++) {
    try {
      const r = await d.query(buildInsert(d.kind, full, cols, [slice[j]], spatial, srcSrid), 1)
      if (r.error) {
        bad = j
        break
      }
    } catch {
      bad = j
      break
    }
  }
  await d.query('rollback', 1).catch(() => undefined)
  return bad
}

/** 数据库原始报错（`detail` / `hint` 是 PG 的补充信息，原样带上更有用） */
function rawText(err: unknown): string {
  const e = err as { message?: string; detail?: string; hint?: string }
  const head = e?.message ?? String(err)
  const extra = [e?.detail, e?.hint].filter(Boolean).join('\n')
  return extra ? `${head}\n${extra}` : head
}

/** 表头 → 列：容忍大小写、首尾空格、以及 CSV 里常见的全角逗号残留 */
function mapHeader(header: string[], cols: ColumnInfo[]): { cols: ColumnInfo[]; idx: number[] } {
  const byName = new Map(cols.map((c, i) => [c.name.toLowerCase(), i]))
  const picked: ColumnInfo[] = []
  const idx: number[] = []
  const unknown: string[] = []

  header.forEach((h, i) => {
    const key = h.trim().toLowerCase()
    if (!key) {
      unknown.push(`第 ${i + 1} 列表头为空`)
      return
    }
    const at = byName.get(key)
    if (at === undefined) {
      unknown.push(h)
      return
    }
    picked.push(cols[at])
    idx.push(i)
  })

  if (!picked.length) {
    throw new Error(
      `表头里没有一列能对上 ${cols.map((c) => c.name).join(' / ')}，` +
        '导出的 CSV 请保留表头行'
    )
  }
  if (unknown.length) {
    throw new Error(`这些列在表里不存在：${unknown.join('、')}`)
  }
  return { cols: picked, idx }
}

export async function importTableCsv(
  ctx: TableIoContext,
  t: TableTarget,
  content: string
): Promise<TableImportResult> {
  const t0 = Date.now()
  ctx.task?.progress({ phase: 'prepare', text: '解析 CSV' })
  const parsed = parseCsv(content)
  if (!parsed.header.length) throw new Error('这个文件是空的，或者第一行不是表头')
  if (!parsed.rows.length) throw new Error('文件里只有表头，没有数据行')
  ctx.task?.progress({ phase: 'prepare', done: 0, total: parsed.rows.length, text: '对表头' })

  return ctx.run(async (d) => {
    const cols = await columnsOf(d, t)
    const spatial = spatialColumnOf(cols, ctx.kind)
    const { cols: picked, idx } = mapHeader(parsed.header, cols)
    const full = ident(ctx.kind, t)

    const data = parsed.rows.map((row) => idx.map((i) => row[i] ?? null))
    const warnings: string[] = []
    if (spatial && !picked.some((c) => c.name === spatial.name)) {
      warnings.push(`文件里没有几何列「${spatial.name}」的数据，这一列会写 NULL`)
    }

    const r = await runInserts(
      d,
      full,
      picked,
      data,
      spatial,
      4326,
      2,
      warnings,
      ctx.task
    )
    return {
      total: parsed.rows.length,
      inserted: r.inserted,
      failedAt: r.failedAt,
      error: r.error,
      warnings,
      durationMs: Date.now() - t0
    }
  })
}

/* ------------------------------------------------------------------ Excel 导入导出 */

/**
 * Excel 导入导出：复用 CSV 那条已经磨过的链路（列类型、几何 WKT、NULL/空串
 * 区分、全有或全无事务），只在两端做一次表格格式转换。
 *
 * 为什么不直接写一套 xlsx 专用的导入：CSV 链路里 valueSql / runInserts 那套
 * 方言处理有几百行，重写一遍必然和它漂移。xlsx 读出来本来就是一张二维表，
 * 转成 CSV 文本再喂进去，行为和 CSV 完全一致 —— 连错误行号都一样。
 */
export async function exportTableXlsx(
  ctx: TableIoContext,
  t: TableTarget
): Promise<XlsxExportResult> {
  const csv = await exportTableCsv(ctx, t)
  const XLSX = await import('xlsx')
  const parsed = parseCsv(csv.csv)
  // 数字列保持数字类型：Excel 里能直接求和排序，不会被当成文本
  const aoa: unknown[][] = [parsed.header, ...parsed.rows].map((row, ri) =>
    row.map((v) => {
      if (ri === 0) return v
      if (v === null || v === '') return v
      if (/^-?\d+(\.\d+)?$/.test(v) && v.length < 16) return Number(v)
      return v
    })
  )
  const sheet = XLSX.utils.aoa_to_sheet(aoa)
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, safeName(t.table).slice(0, 31) || 'Sheet1')
  return {
    fileName: `${safeName(t.table)}_${fileStamp()}.xlsx`,
    base64: XLSX.write(book, { type: 'base64', bookType: 'xlsx' }),
    rows: csv.rows,
    columns: csv.columns,
    warnings: csv.warnings
  }
}

export async function importTableXlsx(
  ctx: TableIoContext,
  t: TableTarget,
  base64: string
): Promise<TableImportResult> {
  const XLSX = await import('xlsx')
  let book: ReturnType<typeof XLSX.read>
  try {
    book = XLSX.read(base64, { type: 'base64' })
  } catch {
    throw new Error('这不是一个有效的 Excel 文件（xlsx/xls）')
  }
  const name = book.SheetNames[0]
  if (!name) throw new Error('工作簿里没有工作表')
  const sheet = book.Sheets[name]
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', raw: false })
  if (!aoa.length) throw new Error('工作表是空的，第一行应当是要导入的列名')

  // 空单元格一律写空串：交给 CSV 链路的 parseCsv 按「"" vs 空」区分 NULL
  const csv = aoa
    .map((row) =>
      row
        .map((v) => csvCell(v === null || v === undefined ? '' : String(v)))
        .join(',')
    )
    .join('\r\n')
  const res = await importTableCsv(ctx, t, csv)
  if (book.SheetNames.length > 1) {
    res.warnings.push(`工作簿有 ${book.SheetNames.length} 张表，只导入了第一张「${name}」`)
  }
  return res
}

/* ------------------------------------------------------------------- SHP 导出 */

export async function exportTableShp(
  ctx: TableIoContext,
  t: TableTarget
): Promise<ShpExportResult> {
  return ctx.run(async (d) => {
    const cols = await columnsOf(d, t)
    if (ctx.kind === 'dm') throw new Error('达梦暂不支持导出 Shapefile')
    const spatial = spatialColumnOf(cols, ctx.kind)
    if (!spatial) throw new Error(`表 ${t.table} 没有几何列，导不出 Shapefile`)

    const warnings: string[] = []
    const full = ident(ctx.kind, t)
    const q = (n: string) => quoteIdent(ctx.kind, n)
    const attrs = cols.filter((c) => c.name !== spatial.name)

    /*
     * 坐标统一转 WGS84。
     * .prj 里写死了 WGS84，取数时没转过来就等于给了一份"标签对、坐标错"的包 ——
     * 打开后地块整体偏几百米，而且没有任何报错能提示你。
     */
    const needTransform = !!spatial.srid && spatial.srid !== 4326
    const geomExpr = (transform: boolean) => {
      const base = q(spatial.name)
      if (isMysqlLike(ctx.kind)) {
        return transform
          ? `hex(ST_AsBinary(ST_Transform(${base}, 4326)))`
          : `hex(ST_AsBinary(${base}))`
      }
      return transform
        ? `encode(ST_AsBinary(ST_Transform(${base}, 4326)), 'hex')`
        : `encode(ST_AsBinary(${base}), 'hex')`
    }

    if (needTransform) warnings.push(`几何从 EPSG:${spatial.srid} 转成 WGS84（4326）导出`)
    else if (!spatial.srid) {
      warnings.push('几何列没声明 SRID，坐标按 WGS84 原样写出（.prj 标的是 WGS84）')
    }

    const attrSel = attrs
      .map((c) => {
        const name = q(c.name)
        if (isMysqlLike(ctx.kind)) return `cast(${name} as char)`
        return `${name}::text`
      })
      .join(', ')

    const readSql = (transform: boolean) => {
      const sel = attrSel ? attrSel + ', ' : ''
      return `select ${sel}${geomExpr(transform)} as __wkb from ${full}`
    }

    let data: Cell[][]
    ctx.task?.progress({ phase: 'read', text: '读取几何与属性' })
    await ctx.task?.gate()
    try {
      data = await rows(d, readSql(needTransform))
    } catch (err) {
      // MySQL 的 ST_Transform 依赖 SRS 定义（国内 4527 之类常缺），转不了就原样导
      warnings.push(`坐标转换失败，按原坐标导出：${(err as Error).message}`)
      data = await rows(d, readSql(false))
    }

    const records: ShpRecord[] = []
    let bad = 0
    for (let i = 0; i < data.length; i++) {
      // 几十万行 WKB 解析是纯 CPU，隔一段给一次暂停 / 取消的机会
      if (i % 2000 === 0) {
        await ctx.task?.gate()
        ctx.task?.progress({ phase: 'write', done: i, total: data.length, text: '解析几何' })
      }
      const row = data[i]
      const hex = text(row[row.length - 1])
      if (!hex) continue
      try {
        const { geom } = wkbToGeom(hex)
        records.push({ values: row.slice(0, attrs.length), geom })
      } catch {
        bad++
      }
    }
    if (bad) warnings.push(`${bad} 行几何解析失败，已跳过`)
    if (!records.length) throw new Error('这张表里没有可导出的图元')

    const fields = dbfFieldsFor(attrs, records)
    const built = buildShapefile({
      baseName: safeName(t.table),
      fields,
      records
    })
    if (built.skipped) {
      warnings.push(
        `${built.skipped} 个图元形状和第一个不一致（点/线/面混在一列里），已跳过`
      )
    }

    return {
      base64: built.zip.toString('base64'),
      fileName: `${safeName(t.table)}_${fileStamp()}.zip`,
      features: records.length - built.skipped,
      shapeType: built.shapeType,
      warnings
    }
  })
}

/** DBF 字段定义：名字 ≤10 字节、宽度按实际值算（不然中文列全被截断） */
function dbfFieldsFor(cols: ColumnInfo[], records: ShpRecord[]): ShpField[] {
  const used = new Set<string>()
  return cols.map((c, i) => {
    const type = c.dataType ?? ''
    const isNum = NUM_TYPE.test(type) && !BOOL_TYPE.test(type)
    const isBool = BOOL_TYPE.test(type)
    const isDate = /^date$/i.test(type)

    let maxBytes = 1
    for (const r of records) {
      const v = r.values[i]
      if (v === null || v === undefined) continue
      maxBytes = Math.max(maxBytes, Buffer.byteLength(String(v)))
    }

    const kind: ShpField['kind'] = isBool ? 'L' : isDate ? 'D' : isNum ? 'N' : 'C'
    return {
      dbf: dbfFieldName(c.name, used, i),
      column: c.name,
      kind,
      width:
        kind === 'L' ? 1 : kind === 'D' ? 8 : kind === 'N' ? 20 : Math.min(254, maxBytes),
      decimals: kind === 'N' && /numeric|decimal|float|double|real/i.test(type) ? 6 : 0
    }
  })
}

function dbfFieldName(column: string, used: Set<string>, index: number): string {
  let name = ''
  let bytes = 0
  for (const ch of column.replace(/[\u0000-\u001f]/g, '').trim()) {
    const n = Buffer.byteLength(ch)
    if (bytes + n > 10) break
    name += ch
    bytes += n
  }
  if (!name) name = `F${index + 1}`
  let final = name
  let n = 1
  while (used.has(final.toLowerCase())) {
    const suffix = String(n++)
    let cut = ''
    let size = 0
    for (const ch of name) {
      const w = Buffer.byteLength(ch)
      if (size + w + suffix.length > 10) break
      cut += ch
      size += w
    }
    final = (cut || 'F') + suffix
  }
  used.add(final.toLowerCase())
  return final
}

/* ------------------------------------------------------------------- SHP 导入 */

export async function importTableShp(
  ctx: TableIoContext,
  t: TableTarget,
  zip: Buffer
): Promise<TableImportResult> {
  const t0 = Date.now()
  ctx.task?.progress({ phase: 'prepare', text: '解压压缩包' })
  const read = readShapefile(zip)
  ctx.task?.progress({ phase: 'prepare', done: 0, total: read.features.length, text: '对字段' })

  return ctx.run(async (d) => {
    const cols = await columnsOf(d, t)
    const spatial = spatialColumnOf(cols, ctx.kind)
    if (!spatial) throw new Error(`表 ${t.table} 没有几何列，装不下 Shapefile 的图形`)

    const warnings = [...read.warnings]
    const byName = new Map(cols.map((c) => [c.name.toLowerCase(), c]))

    /*
     * 属性字段对表列：先按 DBF 字段名对上，对不上再按「去掉下划线、忽略大小写」对一次。
     * shp 的字段名被截到 10 字节（中文只剩 3 个字），所以还要允许"表列以字段名开头"
     * 这种前缀匹配 —— 不然中文列名的表几乎每列都"对不上"。
     */
    const attrCols: ColumnInfo[] = []
    const attrKeys: string[] = []
    const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '')
    const skippedAuto: string[] = []

    for (const f of read.fieldNames) {
      if (!f) continue
      let hit = byName.get(f.toLowerCase())
      if (!hit) {
        const key = norm(f)
        hit = cols.find((c) => norm(c.name) === key)
      }
      if (!hit) {
        const key = norm(f)
        hit = cols.find((c) => c.name !== spatial.name && norm(c.name).startsWith(key))
      }
      if (!hit) {
        warnings.push(`属性字段「${f}」在表里找不到对应列，已忽略`)
        continue
      }
      if (hit.name === spatial.name) {
        warnings.push(`属性字段「${f}」对应的是几何列，已忽略`)
        continue
      }
      /*
       * 自增列跳过。
       *
       * DBF 里的 id 是"导出那一刻的库内编号"，不是用户填的业务数据；
       * 原样写回去几乎必然撞主键（导进同一张表就是百分之百撞）。
       * CSV 那边不跳：那个文件是人打开看过的，留着 id 列说明他想保留。
       */
      if (isAutoColumn(hit)) {
        skippedAuto.push(hit.name)
        continue
      }
      attrCols.push(hit)
      attrKeys.push(f)
    }

    if (skippedAuto.length) {
      warnings.push(`自增列 ${skippedAuto.join('、')} 已跳过（由数据库自己生成）`)
    }

    if (!attrCols.length) {
      warnings.push('没有属性字段能对上，只导入几何')
    }

    // 逐行组装：几何放第一，其余按字段顺序
    const insertCols: ColumnInfo[] = [spatial2col(spatial, cols), ...attrCols]
    const payload = read.features.map((f) => {
      const vals: (string | null)[] = [f.wkt]
      for (const key of attrKeys) {
        const v = f.props[key]
        vals.push(v === null || v === undefined ? null : String(v))
      }
      return vals
    })

    const r = await runInserts(
      d,
      ident(ctx.kind, t),
      insertCols,
      payload,
      spatial,
      read.srid,
      1,
      warnings,
      ctx.task
    )
    return {
      total: read.features.length,
      inserted: r.inserted,
      failedAt: r.failedAt,
      error: r.error,
      warnings,
      durationMs: Date.now() - t0
    }
  })
}

/** 自增 / 标识列：serial 的默认值是 nextval(...)，identity 在类型串里 */
function isAutoColumn(c: ColumnInfo): boolean {
  if (c.autoIncrement) return true
  if (/^nextval\(/i.test((c.defaultValue ?? '').trim())) return true
  return /generated\s+(always|by default)\s+as\s+identity/i.test(c.dataType ?? '')
}

/** 几何列在 ColumnInfo 里本来就有，这里只是按名字取回它（保持列顺序和 SQL 一致） */
function spatial2col(spatial: SpatialCol, cols: ColumnInfo[]): ColumnInfo {
  return cols.find((c) => c.name === spatial.name) ?? {
    name: spatial.name,
    dataType: spatial.srid ? `geometry(Geometry,${spatial.srid})` : 'geometry'
  }
}
