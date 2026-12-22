import type { DbKind } from '../../electron/types'

import { isMysqlLike } from '../../electron/types'
/**
 * 标识符加引号。
 *
 * 主进程那边有一份同样的逻辑（`drivers/shared.ts`），但渲染层要自己拼 SQL
 * （查看数据、树上的快捷动作），过一趟 IPC 只为了拼个引号不值当。
 */
export function quoteIdent(kind: DbKind, name: string): string {
  return isMysqlLike(kind)
    ? '`' + name.replace(/`/g, '``') + '`'
    : '"' + name.replace(/"/g, '""') + '"'
}

/**
 * 表 / 视图的全名：
 * MySQL 的命名空间是「库.表」，PG 系是「模式.表」（库在连接上，不能写进语句）。
 */
export function qualifiedName(
  kind: DbKind,
  target: { database?: string; schema?: string; table: string }
): string {
  const t = quoteIdent(kind, target.table)
  if (isMysqlLike(kind)) {
    return target.database ? `${quoteIdent(kind, target.database)}.${t}` : t
  }
  return target.schema ? `${quoteIdent(kind, target.schema)}.${t}` : t
}

/* ------------------------------------------------------------------ 过滤条件 */

/**
 * 过滤栏里能选的比较方式。
 *
 * 刻意只给这几种：`contains` 是大家真正会用的那个（等价于 DBeaver 的 contains），
 * 排序、正则、区间这些要么占地方没人用，要么应该回编辑器里写 SQL。
 */
export const FILTER_OPS = [
  { id: 'contains', label: '包含', needsValue: true },
  { id: 'notContains', label: '不包含', needsValue: true },
  { id: 'eq', label: '=', needsValue: true },
  { id: 'ne', label: '≠', needsValue: true },
  { id: 'gt', label: '>', needsValue: true },
  { id: 'ge', label: '≥', needsValue: true },
  { id: 'lt', label: '<', needsValue: true },
  { id: 'le', label: '≤', needsValue: true },
  { id: 'startsWith', label: '开头是', needsValue: true },
  { id: 'endsWith', label: '结尾是', needsValue: true },
  { id: 'isNull', label: '为 NULL', needsValue: false },
  { id: 'notNull', label: '不为 NULL', needsValue: false }
] as const

export type FilterOp = (typeof FILTER_OPS)[number]['id']

export interface FilterCond {
  column: string
  op: FilterOp
  value: string
}

/** 一个条件两侧的括号点：l = 这一行前面有个 `(`，r = 后面有个 `)` */
export interface CondMarks {
  l: boolean
  r: boolean
}

/**
 * 过滤栏的状态：一维的条件列表 + 每个条件两侧的括号开关。
 *
 * 不用树。树上要加括号得先勾选几条再按「分组」，而用户脑子里想的就是
 * "在这一行前面点个括号、在那行后面点个括号" —— 括号本来就是打在条件两侧的字符。
 *
 * joins[i] 连接 conds[i] 和 conds[i + 1]，长度 = conds.length - 1。
 * 括号在条件两侧、连接词夹在括号**外**，所以 `a or (b and c)` 里 or 归外层、
 * and 归括号内，拼 SQL 时按先后顺序分帧就自动对上了，不用额外的层级字段。
 */
export interface FilterState {
  conds: FilterCond[]
  joins: ('and' | 'or')[]
  marks: CondMarks[]
}

/** 字符串字面量：单引号加倍。过滤值全是用户手输，不走占位符就只能这样转 */
function strLiteral(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

/**
 * LIKE 的元字符转义。
 *
 * 不转的话用户输入 `50%` 会变成"以 50 开头"，`a_b` 里的下划线会匹配任意一个字符 ——
 * 看起来"过滤没生效"，其实是他自己输的字符被当成了通配符。
 * PG / MySQL / 达梦的默认转义符都是反斜杠，先转反斜杠本身。
 */
function likeEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

/**
 * 单个条件编译成 SQL 片段。
 *
 * 值一律写成带引号的字面量交给数据库做隐式转换：decimal(38,10) 用 JS 的 Number
 * 过一遍精度就丢了，而 `"amount" > '100.5'` 对各家都是合法的。
 *
 * 返回空串 = 这条不能用（列没选，或者 op 不认识），调用方丢掉即可。
 */
export function buildCond(kind: DbKind, c: FilterCond): string {
  if (!c.column) return ''
  const col = quoteIdent(kind, c.column)
  const v = c.value ?? ''
  switch (c.op) {
    case 'isNull':
      return `${col} is null`
    case 'notNull':
      return `${col} is not null`
    case 'contains':
      return `${col} like ${strLiteral('%' + likeEscape(v) + '%')}`
    case 'notContains':
      return `${col} not like ${strLiteral('%' + likeEscape(v) + '%')}`
    case 'startsWith':
      return `${col} like ${strLiteral(likeEscape(v) + '%')}`
    case 'endsWith':
      return `${col} like ${strLiteral('%' + likeEscape(v))}`
    case 'eq':
      return `${col} = ${strLiteral(v)}`
    case 'ne':
      return `${col} <> ${strLiteral(v)}`
    case 'gt':
      return `${col} > ${strLiteral(v)}`
    case 'ge':
      return `${col} >= ${strLiteral(v)}`
    case 'lt':
      return `${col} < ${strLiteral(v)}`
    case 'le':
      return `${col} <= ${strLiteral(v)}`
  }
  return ''
}

/**
 * 空间字段？
 *
 * PG 系从 `format_type` 拿到的是 `geometry(Point,4527)` / `geography(...)`，
 * 认前缀就够。MySQL 的 `column_type` 是裸的类型名（`point` / `multipolygon`），
 * 得单独认 —— 但**不能无条件认**：PostgreSQL 自己也有一组内置几何类型
 * （`point`、`polygon`、`line`…），那是普通的二维图形、没有 SRID，也不是 PostGIS 的
 * geometry。把它当空间列去包 `ST_AsEWKT()` 会直接报函数不存在，整张表就打不开了。
 * 所以裸类型名只在 MySQL 上算空间列。
 */
export function isSpatialType(t: string, kind?: DbKind): boolean {
  const s = (t ?? '').trim()
  if (/^(geometry|geography)\b/i.test(s)) return true
  /*
   * 达梦：新版本数据字典给出具体子类型（ST_POINT / ST_MULTIPOLYGON …），
   * 老版本是笼统的 ST_GEOMETRY，还有兼容 SDO_GEOMETRY。不认它们，地图会说
   * "这个对象没有空间字段"。具体形状交给 parseSpatialType 剥 ST_ 前缀。
   */
  if (kind === 'dm') return /^(ST_[A-Z]+|SDO_GEOMETRY)$/i.test(s)
  if (!isMysqlLike(kind)) return false
  return /^(point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection)$/i.test(
    s
  )
}

/**
 * 二进制 / 大对象列？
 *
 * 这类列在格子里只能显示十六进制（驱动拍平后是 `0x0a1b…`），让人在输入框里
 * 手敲字节既不现实也没意义 —— 编辑入口给的是「导入文件 / 导出文件」，见 ResultGrid。
 *
 * `clob` / `nclob` 不算：那是**文本**大对象，虽然也存不进输入框，但语义上不是字节。
 */
export function isBinaryType(t: string): boolean {
  const base = baseType(t)
  return /^(bytea|blob|tinyblob|mediumblob|longblob|binary|varbinary|image|raw|long raw)$/.test(base)
}

/**
 * 类型名的规范化形状。
 *
 * 各家给的类型名长得很不一样：`timestamp(6) with time zone`、
 * `TIMESTAMP(6) WITHOUT TIME ZONE`、`timestamp[]`、`datetime`……
 * 去数组、去精度、压小写、压空白之后才好用一个正则认。
 */
function baseType(t: string): string {
  return (t ?? '')
    .trim()
    .toLowerCase()
    .replace(/\[\s*\]/g, '')
    .replace(/\([^()]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 日期 / 时间列该用哪种选择器；不是这类列返回 null */
export type DateKind = 'date' | 'time' | 'datetime'

/**
 * 日期 / 时间 / 时间戳列 → 用哪个选择器。
 *
 * **带时区的也认**（`timestamptz` / `timestamp with time zone` / `timetz`）。
 * 早先这几种是故意排除的，理由是"偏移量在拍平时丢了，改成选择器等于把时区抹掉"。
 * 但 206 上 83 个时间列全是 `timestamp with time zone`（`t_client` 就有 39 个），
 * 排除的直接后果是这些格子**根本没有选择器**，只能手打 `2026-11-18 16:00:36` ——
 * 时区没保住，日期还更容易打错。
 *
 * 现在的做法：选择器照常给，墙钟时间按本地读；写回时由 ResultGrid 的
 * `tzValueFor()` 把本机偏移补上（`…+08:00`），服务端不需要再用会话时区猜一遍。
 */
export function dateKindOf(t: string): DateKind | null {
  // 数组（`date[]` / `timestamp[]`）不认：一格装的是 `{2026-01-01,...}`，
  // 选择器改不了这种形状，还是留给文本框
  if (/\[\s*\]/.test(t ?? '')) return null
  const base = baseType(t)
  if (/^(timestamptz|timestamp with time zone|timestamp with local time zone)$/.test(base)) {
    return 'datetime'
  }
  if (base === 'date') return 'date'
  if (/^(timetz|time|time without time zone|time with time zone)$/.test(base)) return 'time'
  if (
    /^(timestamp|timestamp without time zone|datetime|datetime2|smalldatetime)$/.test(base)
  ) {
    return 'datetime'
  }
  return null
}

/**
 * 这一列带不带时区。
 *
 * 只影响**写回**：带时区的列要把本机偏移补进字面量，否则服务端会拿会话时区
 * 把"本地 16:00"再解释一遍 —— 服务器在 UTC 时正好差 8 小时，还不报错。
 */
export function hasTimeZone(t: string): boolean {
  const base = baseType(t)
  return /with (local )?time zone$/.test(base) || /^(timestamptz|timetz)$/.test(base)
}

/**
 * 列头用的类型名。
 *
 * `format_type` 给的是 `geometry(Point,4527)`，srid 那段在 10px 的列头里纯属噪音；
 * 子类型大写是 PostGIS 自己的写法（`POINT` / `MULTIPOLYGON`），照抄一眼能认。
 */
export function prettyType(t: string): string {
  const m = /^(geometry|geography)\s*\(\s*([A-Za-z]+)\s*(?:,\s*-?\d+\s*)?\)$/i.exec((t ?? '').trim())
  if (m) return `${m[1].toLowerCase()}(${m[2].toUpperCase()})`
  return t ?? ''
}

/* -------------------------------------------------------------- 排序 */

/**
 * 「查看数据」的排序条件。一条 = 一列 + 方向。
 *
 * 是**数组**而不是单条：DBeaver 那种「Sort By」可以叠好几列，主键/时间之外
 * 再挂个次要列很常见（先按行政区分组、组内按面积倒序）。数组的顺序就是
 * order by 里的先后，第一条决定性最强。
 */
export interface SortSpec {
  column: string
  dir: 'asc' | 'desc'
}

/**
 * 附在 where 后面、limit 前面。没有排序时是空串，SQL 里就不出现 order by。
 *
 * `tiebreak` 是主键列：按一个不唯一的列排序时（比如 `status` 只有三个值），
 * `limit 50 offset 50` 的边界可能落在两行相同的值之间，同一条记录会在两页里
 * 都冒出来、或者哪一页都看不见。补一列主键把次序钉死就没这问题，
 * 而且只在值相同的时候起作用，不影响用户要的顺序。
 */
export function orderByOf(
  kind: DbKind,
  sorts?: SortSpec[] | null,
  tiebreak?: string[]
): string {
  const list = (sorts ?? []).filter((s) => !!s?.column)
  if (!list.length) return ''
  const parts = list.map(
    (s) => `${quoteIdent(kind, s.column)} ${s.dir === 'desc' ? 'desc' : 'asc'}`
  )
  // 主键兜底只补"没被排序列占掉"的那几个，否则同一列会在 order by 里出现两次
  for (const k of tiebreak ?? []) {
    if (!list.some((s) => s.column === k)) parts.push(quoteIdent(kind, k))
  }
  return `\n order by ${parts.join(', ')}`
}

/**
 * 这一列能不能 order by。
 *
 * geometry / geography / json / xml 在 PG 里没有 btree 排序操作符，
 * 点下去只会得到一句 `could not identify an ordering operator`。
 * 类型未知（手写 SQL 的结果列）时放行，交给数据库自己判。
 */
export function sortableType(t: string): boolean {
  const s = (t ?? '').trim()
  if (!s) return true
  // 注意 `jsonb` 有排序操作符，`json\b` 不会误伤它
  return !/^(geometry|geography|json|xml)\b/i.test(s)
}

/* -------------------------------------------------------------- 拼 where */

/**
 * 拼 SQL 时的一层「帧」。
 *
 * 括号一开就是新帧，闭括号把帧压成一个整体塞回外层 —— 连接词归属哪一层
 * 由它被记下的位置决定（记在开括号之前就留在外层），不需要额外标记。
 */
interface Frame {
  items: string[]
  /** 已经在 items 之间落好的连接词，长度 = items.length - 1 */
  joins: string[]
  /** 下一项进来时用的连接词。开新帧时旧的留在父帧上，等闭括号把它取走 */
  pending?: 'and' | 'or'
}

function addItem(f: Frame, sql: string): void {
  if (f.items.length) f.joins.push(f.pending === 'or' ? ' or ' : ' and ')
  f.pending = undefined
  f.items.push(sql)
}

function renderFrame(f: Frame): string {
  let out = ''
  for (let i = 0; i < f.items.length; i++) {
    if (i) out += f.joins[i - 1] ?? ' and '
    out += f.items[i]
  }
  return out
}

/**
 * 过滤状态 → where 子句的主体（不含 where 关键字）。
 *
 * 只点了 `(` 漏点 `)` 时一路包到最后一个条件，而不是让整条条件白填：
 * 界面上那半个括号是亮的，用户以为已经生效了。
 * 落单的 `)` 没有配对对象，直接跳过。
 */
export function buildWhere(kind: DbKind, st: FilterState): string {
  const top: Frame = { items: [], joins: [] }
  const stack: Frame[] = []
  let cur = top

  const closeFrame = (): void => {
    const closed = cur
    cur = stack.pop() as Frame
    const inner = renderFrame(closed)
    // 整组都没填出可用条件时 inner 为空：硬塞一对 `()` 会拼出语法错，整条 SQL 直接废掉
    if (inner) addItem(cur, `(${inner})`)
  }

  for (let i = 0; i < st.conds.length; i++) {
    const m = st.marks[i]
    // 顺序严格照界面：`(` → 条件 → `)` → 连接词。
    // 连接词在右括号之后记下，所以它落在闭括号之后的帧上（也就是括号外）
    if (m?.l) {
      stack.push(cur)
      cur = { items: [], joins: [] }
    }
    const sql = buildCond(kind, st.conds[i])
    if (sql) addItem(cur, sql)
    if (m?.r && stack.length) closeFrame()
    if (i < st.conds.length - 1) cur.pending = st.joins[i] ?? 'and'
  }
  while (stack.length) closeFrame()
  return renderFrame(top)
}
