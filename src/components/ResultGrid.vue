<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import type { Cell, ColumnMeta, DbKind, QueryResult } from '../../electron/types'
import { useAppStore } from '../stores/app'
import { PAGE_SIZES, readPageSize, writePageSize, type ServerPaging } from '../utils/paging'
import { copyText, openContextMenu, readClipboard, type MenuEntry } from '../utils/contextMenu'
import {
  dateKindOf,
  hasTimeZone,
  isBinaryType,
  isSpatialType,
  quoteIdent,
  sortableType,
  type DateKind,
  type SortSpec
} from '../utils/sql'
import { isJsonType, prettyJson } from '../utils/json'
import DateField from './DateField.vue'
import SelectBox from './SelectBox.vue'
import UiIcon from './UiIcon.vue'
import JsonPreview from './JsonPreview.vue'

const props = defineProps<{
  result: QueryResult
  /** 有值就是「查看数据」模式：翻页真的去查库，不是切内存数组 */
  paging?: ServerPaging
  /**
   * Redis 概览表：第一列是 key 名。
   *
   * 这种表没有表结构，行内编辑不适用；右键行给的是"看完整内容 / 复制 / 删除"，
   * 而不是表上的那些操作。开这个标记就只多这套菜单，其它逻辑不动。
   */
  kvMode?: boolean
  /**
   * 列头是否带字段类型。
   *
   * 只有「查看数据」才带：这时候类型是真正的信息（这一列是 `geometry(POINT)` 还是
   * `varchar(50)`，决定你要不要 ST_ 函数）。手写 SQL 的结果不带 —— 那些列大多是
   * 表达式算出来的，`int4` / `text` 帮不上忙，还占掉半行宽度。
   */
  showType?: boolean
  /**
   * 当前的排序（只有「查看数据」会有）。
   *
   * 排序状态放在 store 的 TableTarget 上，不放在这里：翻页、改过滤、提交改动
   * 之后重查都要照抄这个排序，组件内部存一份就跟库里的顺序脱节了。
   * 是数组 —— 排序条可以叠多列，第一个是主序。
   */
  sort?: SortSpec[] | null
}>()

const emit = defineEmits<{
  /** 列头点排序：null = 取消这一列的排序；append = Shift 点击，追加成次要条件 */
  sort: [column: string, dir: 'asc' | 'desc' | null, append?: boolean]
  /** 右键「查看完整内容」：打开单个 key 的全部元素 */
  openKey: [key: string]
  /** 右键「删除 key」：确认框由上层弹，这里只报意图 */
  deleteKey: [key: string]
  /** 右键「重命名 key」 */
  renameKey: [key: string]
  /** 右键「设置过期时间」 */
  setTtl: [key: string]
}>()

const store = useAppStore()

/** 固定行高是虚拟滚动的前提：高度不用问浏览器，滚动位置直接算术换算 */
const ROW_H = 26
const OVERSCAN = 6

/**
 * 左侧行号列的宽度。
 *
 * Navicat / DBeaver 都有这一列：它同时干三件事 —— 告诉用户"这是第几行"、
 * 提供一个"选中整行"的落点（点格子只能选中一格）、给新增 / 删除留一个
 * 不占用数据列的位置。46px 装得下六位行号加左右留白。
 */
const GUTTER_W = 46

const scroller = ref<HTMLDivElement | null>(null)
const scrollTop = ref(0)
const viewportH = ref(400)
/** 容器可视宽度：列宽铺不满时按这个值拉伸 */
const containerW = ref(0)

/** 选中的格子：col = -1 表示选中了整行（点行号） */
const sel = ref<{ row: number; col: number } | null>(null)

/**
 * 表格下方那块「完整内容」面板。
 *
 * 只记**位置**（row / ci），不存值快照：这一格被改过（草稿）、或者正在编辑时，
 * 面板里的内容得跟着变 —— 存一份字符串的话，改完还得手动同步一次，
 * 漏一处就是"上面已经改了、下面还是旧值"。
 *
 * `canEdit` 只用来提示"双击能改"，别让用户以为这块就是只读展示。
 */
const detail = ref<{
  row: number
  ci: number
  col: string
  type: string
  note: string
  canEdit: boolean
  /**
   * 这一格的 WKT 要现取（几何列，且当前是「查看数据」）。
   *
   * 格子里只有 EWKB 十六进制，WKT 是按行单独查出来的。
   * 取回来之前 `text` 是 undefined、`loading` 为 true；取到之后
   * `text = null` 表示这一格真的是 NULL（和"还没取"必须分开，
   * 否则空几何和没加载长得一模一样）。
   */
  geom?: boolean
  loading?: boolean
  text?: string | null
  error?: string
  /** 文本字节数与数据库耗时，面板上给一句"4.2 MB / 489 ms" */
  bytes?: number
  ms?: number
} | null>(null)

/** 这一列是不是空间列（geom / geography / 各种子类型；达梦的 ST_GEOMETRY 要按方言认） */
function isGeomCol(ci: number): boolean {
  const c = props.result.columns[ci]
  return !!c && isSpatialType(c.dataType, sqlKind())
}

/** 这一列是不是二进制 / 大对象列（bytea / blob …）—— 编辑入口是「导入文件 / 导出文件」 */
function isBinaryCol(ci: number): boolean {
  const c = props.result.columns[ci]
  return !!c && isBinaryType(c.dataType)
}

/** 这一列是不是 JSON（PG/金仓 json/jsonb、MySQL json）—— 详情区改用 CodeMirror 看 */
function isJsonCol(ci: number): boolean {
  const c = props.result.columns[ci]
  return !!c && isJsonType(c.dataType)
}

/** 这一列该用哪种日期 / 时间选择器；不是这类列返回 null */
function dateKind(ci: number): DateKind | null {
  const c = props.result.columns[ci]
  return c ? dateKindOf(c.dataType) : null
}

/**
 * 日期选择器的面板开着没有。
 *
 * 选择器把面板 teleport 到 body 去了，焦点从输入框挪进面板时 `blur` 照样会响
 * —— 那一下可不代表"改完了"。面板开着的时候 blur 一律不算收工，交给
 * 「面板收起」和「回车」两个时机。
 */
const datePopOpen = ref(false)

/** 选择器挑中的值直接就是库格式（`YYYY-MM-DD HH:mm:ss`），写进草稿即可 */
function onDatePick(v: string): void {
  const ed = editing.value
  if (!ed) return
  ed.text = v
  ed.error = ''
}

/**
 * 面板开合。
 *
 * 收起时如果焦点没回到输入框，就说明这次交互结束了（点了别的格子、或选完
 * 直接把面板关掉）—— 这时候才是提交的时机。延一拍看 `activeElement` 才准，
 * 收起瞬间焦点还在飘。
 */
function onDateOpen(open: boolean): void {
  datePopOpen.value = open
  if (open) return
  // 记住是谁的面板：收起要延一拍才判得准，这一拍里用户可能已经跳到别的格子上
  const mine = editing.value
  window.setTimeout(() => {
    if (datePopOpen.value) return
    const a = document.activeElement as HTMLElement | null
    if (a && a.closest('.dtf')) return
    // 换格子了就交给 beginEdit 那边收（它开头会补一次），这里别对着新草稿提交
    if (editing.value && editing.value !== mine) return
    if (editing.value) void commitEdit()
  }, 0)
}

/** 面板收起时按回车 = 提交（格子和详情区共用） */
function onDateEnter(): void {
  void commitEdit()
}

/**
 * 格子里的文字：原样返回，不做任何截取。
 *
 * 几何列是完整的 EWKB 十六进制 —— 库里是什么就显示什么。CSS 上单元格
 * `white-space:nowrap + overflow:hidden`，视觉上只露出列宽内那一段，
 * 这是布局裁切，不是改数据；点开单元格预览看 WKT，整列数据走导出。
 */
function cellShown(v: Cell): string {
  if (v === null || v === undefined) return 'NULL'
  return typeof v === 'string' ? v : String(v)
}

/**
 * 点开这一格能不能按行取 WKT。
 *
 * 两个前提：这是「查看数据」（有 tableTarget 才走得回去），且这一列是空间列。
 * 编辑器里手写 SQL 出来的结果没有表目标，只能显示驱动原值（同样是 EWKB 十六进制）。
 */
function canPreviewGeom(ci: number): boolean {
  if (!props.paging || !store.tableTarget) return false
  return isGeomCol(ci)
}

/**
 * 新增行在表格里的行号：取负数（-1 是第一行新增）。
 *
 * 为什么用负数而不是另起一套索引：草稿表、选中态、脏格标记、行内编辑
 * 全都是按"行号 + 列号"记的，新增行只要能拿到一个不会跟已有行撞号的行号，
 * 这一整套就能原样复用 —— 否则每个数据结构都得分两支写。
 */
function newRowIndex(row: number): number {
  return -row - 1
}

function isNewRow(row: number): boolean {
  return row < 0
}

/** 某一格"现在该显示的值"：有草稿用草稿，否则用库里这一页的原始值 */
function currentCell(row: number, ci: number): Cell {
  const dm = draftByRow.value.get(row)
  if (dm?.has(ci)) return dm.get(ci)!
  if (isNewRow(row)) return newRows.value[newRowIndex(row)]?.cells[ci] ?? null
  return pageRows.value[row]?.[ci]
}

/** 几何全文的分块大小：一块大约 60 行，滚起来一屏半，不多不少 */
const WKT_CHUNK = 8192

/**
 * 几何全文按块切好给模板用；非几何格（或还在取）返回 null，走原来那一路单块显示。
 *
 * 为什么要切块：4.2 MB 的 WKT 塞进一个 div 排完要 1.7 秒（实测
 * `scripts/wktrender-probe.cjs`），切块后每块加 `content-visibility:auto`，
 * Chromium 会跳过屏幕外的块的排版 —— 首屏只排看得见的那几块，15 ms 就出来了。
 * 滚到哪排到哪，内容一个字不少，DOM 里也是全文。
 */
const wktChunks = computed<string[] | null>(() => {
  const d = detail.value
  if (!d?.geom || d.loading || d.text == null) return null
  const t = d.text
  if (t.length <= WKT_CHUNK) return null
  const out: string[] = []
  for (let i = 0; i < t.length; i += WKT_CHUNK) out.push(t.slice(i, i + WKT_CHUNK))
  return out
})

/**
 * 详情区显示的文字。
 *
 * 几何格给的是**完整的 WKT**（不带 `SRID=…;`），不做任何截断：用户点开这一格就是为了看全文，
 * 只给个开头还得再点一次复制，等于白点。渲染代价靠分块 + content-visibility 摊掉。
 * NULL 显示成灰字 `NULL`，跟格子里一致。
 */
const detailValue = computed(() => {
  const d = detail.value
  if (!d) return ''
  if (d.geom) {
    if (d.loading) return '正在取这一格的几何并转成 WKT…'
    if (d.text === null) return 'NULL'
    return d.text ?? ''
  }
  const v = currentCell(d.row, d.ci)
  return v === null || v === undefined ? 'NULL' : String(v)
})

/**
 * 详情面板最下面那行说明。
 *
 * 几何格不再挂"多大 / 多少字符"这类说明：内容是全文，没有"上面只显示前 N 个"
 * 这种事要说。只有出错时才占这一行，其余情况把版面留给 WKT 本身。
 */
const detailNote = computed(() => {
  const d = detail.value
  if (!d) return ''
  if (d.error) return d.error
  if (d.geom) return ''
  return d.note
})

/** 详情区这一格是不是正开着编辑框（双击进来后就为 true，面板变成可编辑） */
const detailEditing = computed(() => {
  const d = detail.value
  const e = editing.value
  return !!d && !!e && e.row === d.row && e.ci === d.ci
})

/** 这一格有没有未提交的草稿 —— 详情区给一句提示，不然改了看不出来 */
const detailDirty = computed(() => {
  const d = detail.value
  if (!d) return false
  return !!draftByRow.value.get(d.row)?.has(d.ci)
})

/** 详情区这一格是不是二进制列 —— 决定正文给不给输入框、给不给文件按钮 */
const detailBinary = computed(() => {
  const d = detail.value
  return !!d && !!props.paging && isBinaryCol(d.ci)
})

/**
 * JSON 列在详情区用 CodeMirror：查看态只读、编辑态可写，同一套高亮 / 折叠 / 行号。
 *
 * 只在「查看数据」（有列类型）时启用：手写 SQL 的结果列大多是表达式，
 * dataType 不可靠，贸然按 JSON 排版会把普通文本排得四不像。
 *
 * 编辑态不再是 textarea：JsonPreview 内部显示 pretty 文本给人看，对外 emit
 * 紧凑原文（compactJson），所以写库 / 脏判断 / 草稿看到的还是原来的字节。
 */
const detailJson = computed(() => {
  const d = detail.value
  if (!d || !props.paging || !isJsonCol(d.ci) || d.geom) return false
  // 编辑态即使是 NULL / 空串也给编辑器（用户就是要往里填）；
  // 查看态 NULL 没有可排版的内容，交给普通的 detail-value 显示 NULL 灰字。
  if (detailEditing.value) return true
  const v = currentCell(d.row, d.ci)
  return v !== null && v !== undefined && String(v).trim().length > 0
})

/** 交给 JsonPreview 的文本：词法级重排，数字精度、转义写法一个字节不动 */
const detailJsonText = computed(() => {
  const d = detail.value
  if (!d) return ''
  const v = currentCell(d.row, d.ci)
  return prettyJson(v === null || v === undefined ? '' : String(v))
})

/**
 * 这一格二进制内容的来源与摘要。
 *
 * `staged` = 草稿里刚导入的那份（还没写库）；否则就是库里原来那份，
 * 摘要直接用格子里那句 `0x…（共 N 字节）`（驱动拍平时就长这样）。
 */
const binState = computed(() => {
  const d = detail.value
  if (!d || !detailBinary.value) return null
  const dr = drafts.value[draftKey(d.row, d.ci)]
  if (dr?.bin) {
    return {
      staged: true,
      name: dr.binName ?? '',
      bytes: dr.binBytes ?? 0,
      text: String(dr.value ?? '')
    }
  }
  const v = currentCell(d.row, d.ci)
  return { staged: false, name: '', bytes: 0, text: v === null || v === undefined ? 'NULL' : String(v) }
})

/** 编辑态下这一列该用哪种日期 / 时间选择器（其余情况为 null，走原来的 textarea） */
const detailDateKind = computed(() => {
  const d = detail.value
  return d && detailEditing.value ? dateKind(d.ci) : null
})

/** 编辑态下这一列是不是外键 —— 是就给带候选的输入框（能打字筛选，也能点箭头挑） */
const detailFk = computed(() => {
  const d = detail.value
  if (!d || !detailEditing.value) return false
  return !!store.tableMeta?.fk[d.col]
})

/* 详情的日期选择器和格子里那个是同一个组件，值也共用 `editing.text`，
   上面只是把"这一列该不该给选择器"算出来。 */

/* ------------------------------------------------------ 行选中 / 右键动作 */

/**
 * 选中的**行**（当前页下标；新增行取负），也就是 Navicat 里点行号选中那一整行。
 *
 * 为什么除了格子上的 `sel` 还要有这一层：Navicat 的右键菜单是按行说话的 ——
 * 「删除 11 行」「复制 11 行」「Insert Statement × 11」，没有行集合就只能一次一行，
 * 删十条数据得点十次。`sel` 留着不动，它管的是"光标在哪一格"（看详情、
 * 复制单元格、粘贴到此单元格）。两者互斥：点格子清行选中，点行号清格子。
 */
const rowSel = ref<Set<number>>(new Set())

/** Shift 连选的锚点：上一次单击落在哪一行 */
const rowAnchor = ref<number | null>(null)

/** 按表格里看到的顺序排：先已有行（自上而下），再新增行 —— 复制和生成 SQL 都照这个顺序 */
function rowOrder(a: number, b: number): number {
  if (a >= 0 && b >= 0) return a - b
  if (a < 0 && b < 0) return b - a
  return a >= 0 ? -1 : 1
}

const pickedRows = computed(() => [...rowSel.value].sort(rowOrder))
const pickedCount = computed(() => pickedRows.value.length)

/** 整页（含新增行）是不是都选中了 —— 表头那个 # 和菜单里的"全选/取消全选"看它 */
const allPicked = computed(
  () => pickedCount.value > 0 && pickedCount.value === total.value + newRows.value.length
)

const cellText = (v: Cell): string => (v === null || v === undefined ? '' : String(v))

function rowKeyAt(row: number): string {
  return cellText(pageRows.value[row]?.[0])
}

/**
 * 一行的 TSV。
 *
 * 走 `currentCell` 而不是直接读 `pageRows`：改过还没提交的值也该跟着复制出去，
 * 否则用户改完一列去别处粘贴，粘出来还是旧值 —— 这是最容易踩的一次。
 */
function rowTextOf(row: number): string {
  return props.result.columns.map((_, ci) => cellText(currentCell(row, ci))).join('\t')
}

async function copyCell(row: number, ci: number): Promise<void> {
  await copyText(cellText(currentCell(row, ci)))
}

/** 复制选中的行（TSV，不带表头）—— 多行时每行一条，粘进表格软件直接分列分行 */
async function copySelected(): Promise<void> {
  const n = pickedCount.value
  if (!n) return
  await copyText(pickedRows.value.map(rowTextOf).join('\n'))
  ElMessage.success(`已复制 ${n} 行`)
}

async function copyFieldNames(): Promise<void> {
  const head = props.result.columns.map((c) => c.name).join('\t')
  if (!head) return
  await copyText(head)
  ElMessage.success(`已复制 ${props.result.columns.length} 个字段名`)
}

/** 整页 + 表头，和右上角「复制」按钮同一种格式（TSV），粘进表格软件直接分列 */
async function copyAll(): Promise<void> {
  const head = props.result.columns.map((c) => c.name).join('\t')
  const body = pageRows.value.map((r) => r.map(cellText).join('\t'))
  await copyText([head, ...body].join('\n'))
  ElMessage.success(`已复制 ${pageRows.value.length} 行`)
}

/* -------------------------------------- 生成 SQL（Navicat 的 Insert / Update Statement） */

/** 当前连接的方言：标识符要不要反引号、布尔字面量怎么写，全看它 */
function sqlKind(): DbKind {
  return store.activeTab?.dbKind ?? 'postgres'
}

/** 表 / 视图在语句里的全名（带库或模式），「查看数据」的 target 上已经算好了 */
function sqlIdent(): string {
  return store.tableTarget?.ident ?? ''
}

/**
 * 一个值写成 SQL 字面量。
 *
 * 加不加引号**按列类型**判断，不看值的形状 —— 数值列拿回来的是字符串
 * （decimal(38,10) 过一遍 Number 精度就没了），而 text 列里恰好存着 "123"
 * 时，按形状判断会生成 `where code = 123`，查出来是另一行。
 */
function sqlLiteral(v: Cell, dataType: string): string {
  if (v === null || v === undefined) return 'null'
  const t = (dataType || '').trim()
  const s = String(v)
  // 数组列：格子里的 `[1,2]` 得写成 PG 认的 `'{1,2}'`，
  // 否则复制出去的 insert 一执行就报 malformed array literal
  if (isArrayCol(t)) return "'" + arraySqlText(s).replace(/'/g, "''") + "'"
  if (BOOL_TYPES.test(t)) {
    return s.toLowerCase() === 'true' || s === '1' || s.toLowerCase() === 't' ? 'true' : 'false'
  }
  if (NUM_TYPES.test(t) && /^-?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(s)) return s
  return "'" + s.replace(/'/g, "''") + "'"
}

/**
 * 数组值的文本 → PG 数组字面量的**内层**（不含外层单引号）。
 *
 * 写库那条路走主进程的 arrayLiteral（按方言分支，MySQL / 达梦原样放行）；
 * 这里只服务「复制为 insert 语句」这一处纯文本生成，能出数组的只有 PG 系，
 * 所以不做方言判断。两边的格式必须一致，改一处记得看另一处。
 */
function arraySqlText(s: string): string {
  const text = s.trim()
  if (text.startsWith('{') && text.endsWith('}')) return text
  try {
    const arr = JSON.parse(text)
    if (Array.isArray(arr)) return '{' + arr.map(arrayElemText).join(',') + '}'
  } catch {
    /* 不是 JSON：原样交出去，让数据库自己报错 */
  }
  return text
}

function arrayElemText(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (Array.isArray(v)) return '{' + v.map(arrayElemText).join(',') + '}'
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

/** 选中的行 → 一条条 insert，一次复制走 */
async function copyInsertSql(): Promise<void> {
  const ident = sqlIdent()
  if (!ident) return
  const kind = sqlKind()
  const cols = props.result.columns
  const colList = cols.map((c) => quoteIdent(kind, c.name)).join(', ')
  const sql = pickedRows.value.map((row) => {
    const vals = cols.map((c, ci) => sqlLiteral(currentCell(row, ci), c.dataType ?? '')).join(', ')
    return `insert into ${ident} (${colList}) values (${vals});`
  })
  if (!sql.length) return
  await copyText(sql.join('\n'))
  ElMessage.success(`已复制 ${sql.length} 条 insert`)
}

/**
 * 选中的行 → 一条条 update。
 *
 * where 用主键；没有主键（或主键不在结果里）退回整行值 —— 跟页脚那个 ✓ 的
 * 定位规则一致，写出来的语句和程序自己发的是同一句，不会出现"菜单给的 SQL
 * 跑起来改了 3 行、程序只改 1 行"这种落差。
 */
async function copyUpdateSql(): Promise<void> {
  const ident = sqlIdent()
  if (!ident) return
  const kind = sqlKind()
  const cols = props.result.columns
  const keys = store.tableMeta?.keyColumns ?? []
  const keyIdx = keys.map((k) => cols.findIndex((c) => c.name === k)).filter((i) => i >= 0)
  const whereIdx = keyIdx.length ? keyIdx : cols.map((_, i) => i)

  const sql = pickedRows.value
    .filter((r) => !isNewRow(r))
    .map((row) => {
      const sets = cols
        .map((c, ci) => `${quoteIdent(kind, c.name)} = ${sqlLiteral(currentCell(row, ci), c.dataType ?? '')}`)
        .join(', ')
      const where = whereIdx
        .map(
          (ci) =>
            `${quoteIdent(kind, cols[ci].name)} = ${sqlLiteral(currentCell(row, ci), cols[ci].dataType ?? '')}`
        )
        .join(' and ')
      return `update ${ident} set ${sets} where ${where};`
    })
  if (!sql.length) {
    ElMessage.info('新增行还没写库，没有 update 可生成')
    return
  }
  await copyText(sql.join('\n'))
  ElMessage.success(`已复制 ${sql.length} 条 update`)
}

/* ------------------------------------------------------------ 行选中的动作 */

function selectOnlyRow(row: number): void {
  rowSel.value = new Set([row])
  rowAnchor.value = row
  // 点行号就退出"格子光标"：这时候 Ctrl+C 该复制整行，不是复制某一格
  sel.value = null
}

function toggleRow(row: number): void {
  const next = new Set(rowSel.value)
  if (next.has(row)) next.delete(row)
  else next.add(row)
  rowSel.value = next
  rowAnchor.value = row
  sel.value = null
}

/** 行号在"显示顺序"里的位置：已有行 0..n-1，新增行接在后面 */
function rowPos(row: number): number {
  return isNewRow(row) ? total.value + newRowIndex(row) : row
}

function posRow(pos: number): number {
  return pos < total.value ? pos : -1 - (pos - total.value)
}

/** Shift 连选：锚点 → 这一行整段选上 */
function extendRowsTo(row: number): void {
  const a = rowPos(rowAnchor.value ?? row)
  const b = rowPos(row)
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  const last = total.value + newRows.value.length - 1
  const next = new Set<number>()
  for (let p = Math.max(0, lo); p <= Math.min(last, hi); p += 1) next.add(posRow(p))
  rowSel.value = next
  sel.value = null
}

/** 点行号：按下就定锚点，拖动经过的行一路连选（Navicat / Excel 的手感） */
let gutterDrag = false

function onGutterDown(e: MouseEvent, row: number): void {
  if (e.button !== 0) return
  // 不拦默认行为的话，拖着选行会顺手把页面文字也选出一片
  e.preventDefault()
  // preventDefault 同时挡掉了"点一下就把焦点交给表格"，Ctrl+C / Ctrl+A 挂在
  // .grid 上，不手动补回来，选完行按 Ctrl+C 会一点反应都没有
  scroller.value?.focus({ preventScroll: true })
  if (e.shiftKey && rowAnchor.value !== null) {
    extendRowsTo(row)
    gutterDrag = true
    return
  }
  if (e.ctrlKey || e.metaKey) {
    toggleRow(row)
    return
  }
  selectOnlyRow(row)
  gutterDrag = true
}

function onGutterEnter(row: number): void {
  if (gutterDrag) extendRowsTo(row)
}

function endGutterDrag(): void {
  gutterDrag = false
}

/** 全选 / 取消全选本页（Ctrl+A、表头 `#`） */
function selectPage(): void {
  if (allPicked.value) {
    rowSel.value = new Set()
    rowAnchor.value = null
    return
  }
  const next = new Set<number>()
  for (let i = 0; i < total.value; i += 1) next.add(i)
  for (let k = 0; k < newRows.value.length; k += 1) next.add(-k - 1)
  rowSel.value = next
  rowAnchor.value = null
}

/** 点格子 / 翻页时清掉行选中：两种选中不该同时挂着 */
function clearRows(): void {
  if (!rowSel.value.size) return
  rowSel.value = new Set()
  rowAnchor.value = null
}

/* ------------------------------------------------------------ 右键菜单 */

/**
 * 右键这套动作放在表格里，而不是各页面自己画一份。
 *
 * 「复制」和「全选」是看图看数的基本动作，任何一屏数据都该有；以前只有
 * Ctrl+C 一条路，而 Ctrl+C 得先点一下格子 —— 鼠标已经在右键上了，还得多点一下。
 *
 * 条目顺序照 Navicat：删除在最前（危险项，手的动线最短），然后是各种复制，
 * 再是生成 SQL 语句，最后是全选。带 `{n}` 的那几项跟着选中的行数变字。
 *
 * Redis 概览表额外多三件事（看完整内容 / 复制 key 名 / 删除 key）：Redis 的
 * key 不再往树上挂，这几件事的入口就落在这张表上。
 */
function onCellContextMenu(e: MouseEvent, row: number): void {
  // 编辑框（含外键下拉）上的右键交给全局菜单：那里要的是复制粘贴，不是表格操作
  const t = e.target as HTMLElement | null
  if (t?.closest('input, select, textarea')) return
  if (!pageRows.value[row] && !isNewRow(row)) return

  const cellEl = t?.closest('.cell') as HTMLElement | null
  const raw = cellEl?.dataset.ci
  const ci = raw === undefined ? -1 : Number(raw)

  /*
   * 右键落在选中之外的行 → 先把选中换成这一行。
   *
   * 不这么做的话，对着 11 行点右键再选「删除 11 行」，删的是手底下那一行，
   * 另外 10 行还亮着 —— Navicat 在这件事上很明确：右键换选中，右键之内保持多选。
   */
  if (!rowSel.value.has(row)) selectOnlyRow(row)
  sel.value = { row, col: ci }

  /*
   * 右键落在数据格（ci >= 0）和落在行号（ci === -1）是两回事：
   *   · 单元格右键 —— 只给单元格级动作（复制单元格 / 字段名 / 整表 / 粘贴）
   *   · 行号右键   —— 才给行级动作（删除行 / 复制整行 / INSERT / UPDATE / 全选本页）
   * 之前两种场景混成一张菜单，对着一个格子点右键，菜单里一半是"删除这行"
   * 这种会误删的动作，跟 Navicat 分开的写法不一致，也容易误点。
   */
  const onCell = ci >= 0
  const n = pickedCount.value
  const items: MenuEntry[] = []
  const key = props.kvMode ? rowKeyAt(row) : ''
  /** 补分隔线：上一段自己收过尾时不重复画 */
  const sep = () => {
    const last = items[items.length - 1]
    if (last && !('separator' in last)) items.push({ separator: true })
  }

  // Redis 的 key 级操作跟落在格子还是行号无关，两种右键都给
  if (key) {
    items.push(
      { label: '查看完整内容', action: () => emit('openKey', key) },
      { label: '复制 key 名', action: () => copyText(key) },
      { separator: true },
      { label: '重命名 key…', action: () => emit('renameKey', key) },
      { label: '设置过期时间…', action: () => emit('setTtl', key) },
      { separator: true }
    )
  }

  // 行级动作：只在行号右键出现
  if (!onCell) {
    if (canEditRelation()) {
      items.push({
        label: n > 1 ? `删除 ${n} 行` : '删除这行',
        hint: delRows.value.size ? '标记后点 ✓ 才写库' : undefined,
        danger: true,
        action: deleteSelected
      })
      sep()
    }
    items.push({ label: n > 1 ? `复制 ${n} 行` : '复制整行', action: copySelected })
  }

  // 单元格级 + 整表复制：两种右键都给
  if (onCell) items.push({ label: '复制单元格', action: () => copyCell(row, ci) })
  items.push(
    { label: '复制字段名', action: copyFieldNames },
    { label: '复制全部（含表头）', action: copyAll }
  )

  if (onCell && cellEditable(ci)) {
    sep()
    items.push({ label: '粘贴到此单元格', action: () => pasteCell(row, ci) })
  }

  // SQL 语句 / 全选本页：也是行级动作，只在行号右键出现
  if (!onCell) {
    sep()
    items.push(
      { label: '复制为 INSERT 语句', disabled: !sqlIdent(), action: copyInsertSql },
      { label: '复制为 UPDATE 语句', disabled: !sqlIdent(), action: copyUpdateSql }
    )
    sep()
    items.push({
      label: allPicked.value ? '取消全选' : '全选本页',
      hint: `本页 ${total.value} 行`,
      action: selectPage
    })
  }

  if (key) {
    sep()
    items.push({ label: '删除 key', danger: true, action: () => emit('deleteKey', key) })
  }

  openContextMenu(e, items)
}

/* ---------------------------------------------------------------- 列宽 */

/**
 * 列宽按内容估。
 *
 * 为什么不用 CSS 的自动表格布局：几百行 × 几十列时浏览器要为每个格子做一次
 * 文本测量，滚动会明显掉帧。这里只在结果变化时采样前 200 行估一次，
 * 之后宽度就是常量，滚动时零计算。
 *
 * 7.4px 是等宽字体 12px 下的平均字宽，中文按 2 个字宽算。
 */
/**
 * 基础列宽：只按表头算 —— 列名 + 字段类型。
 *
 * 不采样数据内容：一条长文本就能把某列撑到 400px，整张表横竖不齐；
 * 表头装得下就够，超长值靠省略号 + title 兜底。
 * 总宽不足容器时会在 widths 里按比例拉伸，实际显示通常比这里更宽。
 */
const baseWidths = computed(() =>
  props.result.columns.map((col) => {
    // 列名用正文字宽（7.2px/字），字段类型字号小一档（6.6px/字）
    const nameW = visualLen(col.name) * 7.2
    // 不显示类型时列宽只按列名算，否则每列都白留一条类型的位置
    const typeW = props.showType ? visualLen(col.dataType ?? '') * 6.6 + 6 : 0
    // 左右各 8px 内边距
    return Math.min(360, Math.max(72, nameW + typeW + 16))
  })
)

function visualLen(s: string): number {
  let n = 0
  for (let i = 0; i < s.length && i < 120; i += 1) {
    n += s.charCodeAt(i) > 0x2e80 ? 2 : 1
  }
  return n
}

/**
 * 用户手动拖出来的宽度，按列名记。
 *
 * 按列名而不是列下标：翻页、排序之后结果列的顺序不会变，但换一张表时
 * 下标会指到别的列上，按名字记才不会把 A 表的宽度带到 B 表。
 */
const userWidths = ref<Record<string, number>>({})

/** 拖动中的那一列。null = 没在拖 */
const resizing = ref<{ name: string; startX: number; startW: number } | null>(null)

/** 列宽夹在这个区间里：再窄列名就只剩一个省略号，再宽横向滚动会失控 */
const MIN_W = 56
const MAX_W = 800

/**
 * 最终列宽：
 * - 手动拖过的列用拖出来的值，且不再参与拉伸 —— 用户拉窄就是想让它窄，
 *   再按比例把空间塞回去，等于白拉；
 * - 剩下的列把容器里的空余按基础宽度比例分掉，表铺满；
 * - 超过容器宽 → 保持原宽，交给 .grid 的横向滚动条。
 *
 * 算"还剩多少宽度"时要先扣掉行号列：它常驻在最左边，不参与拉伸，
 * 不扣的话最后一列永远多出一个 GUTTER_W 的宽度，横向滚动条会无故出现。
 */
const widths = computed(() => {
  const cols = props.result.columns
  const base = baseWidths.value.map((w, i) => userWidths.value[cols[i]?.name ?? ''] ?? w)
  if (!base.length) return base
  const avail = containerW.value - GUTTER_W
  const contentW = base.reduce((a, b) => a + b, 0)
  // 容器还没量到（首帧）或本来就要滚动时，用原始宽度
  if (!avail || contentW >= avail) return base
  const auto = base.map((_, i) => i).filter((i) => userWidths.value[cols[i]?.name ?? ''] === undefined)
  const autoW = auto.reduce((a, i) => a + base[i], 0)
  // 每一列都被手动拖过 → 不再拉伸，用户自己定的宽度就是最终宽度
  if (!auto.length || autoW <= 0) return base

  const extra = avail - contentW
  const out = base.slice()
  for (const i of auto) out[i] = base[i] + (extra * base[i]) / autoW
  return out
})

const totalWidth = computed(() => GUTTER_W + widths.value.reduce((a, b) => a + b, 0))

/**
 * 拖动过程的两个小状态。
 *
 * `dragMoved` 判断这次按下到底有没有真的拖动（只点一下把手不该改宽度）。
 * `suppressSort` 是必须的：拖到一半松手时，浏览器会在「按下」和「松开」两个
 * 元素的共同祖先上补发一个 click —— 也就是列头本身，不拦住的话每拖一次
 * 列宽就顺手排一次序（缩窄时尤其容易踩到，因为松手时鼠标还在列头里）。
 */
let dragMoved = false
let suppressSort = false

/**
 * 拖动列边界改宽度。
 *
 * 用 window 上的 mousemove / mouseup 而不是在把手上监听：鼠标拖快了会离开
 * 那条 6px 的窄条，只挂在自己身上就断了，得一直按着才跟手。
 */
function startResize(e: MouseEvent, ci: number): void {
  const col = props.result.columns[ci]
  if (!col) return
  dragMoved = false
  resizing.value = { name: col.name, startX: e.clientX, startW: widths.value[ci] ?? 80 }
  window.addEventListener('mousemove', onResizeMove)
  window.addEventListener('mouseup', endResize)
  // 拖动时整页都会跟着变光标，否则手一离开表头就变回箭头，看不出还在拖
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
}

function onResizeMove(e: MouseEvent): void {
  const r = resizing.value
  if (!r) return
  const dx = e.clientX - r.startX
  if (Math.abs(dx) > 2) dragMoved = true
  const w = Math.min(MAX_W, Math.max(MIN_W, r.startW + dx))
  userWidths.value = { ...userWidths.value, [r.name]: Math.round(w) }
}

function endResize(): void {
  if (!resizing.value) return
  resizing.value = null
  window.removeEventListener('mousemove', onResizeMove)
  window.removeEventListener('mouseup', endResize)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  if (dragMoved) {
    suppressSort = true
    // click 就在 mouseup 之后同步派发，把它挡掉再放开
    setTimeout(() => {
      suppressSort = false
    }, 0)
  }
}

/** 双击把手：这一列回到自动宽度 */
function resetWidth(ci: number): void {
  const name = props.result.columns[ci]?.name
  if (!name || userWidths.value[name] === undefined) return
  const next = { ...userWidths.value }
  delete next[name]
  userWidths.value = next
}

// 换结果集时把已经不存在的列宽丢掉，免得越攒越多、下次撞名还串宽度
watch(
  () => props.result.columns.map((c) => c.name).join('\u0001'),
  () => {
    const keep = new Set(props.result.columns.map((c) => c.name))
    const next: Record<string, number> = {}
    for (const [k, v] of Object.entries(userWidths.value)) if (keep.has(k)) next[k] = v
    userWidths.value = next
  }
)

/* ------------------------------------------------------------------ 排序 */

/** 当前生效的排序条件（按优先级）。没有 paging 的时候不给排序 —— 手写 SQL 的顺序由语句决定 */
const sorts = computed<SortSpec[]>(() => (props.paging ? (props.sort ?? []) : []))

/** 这一列在第几个排序条件上：-1 = 没参与排序 */
function sortIndex(name: string): number {
  return sorts.value.findIndex((s) => s.column === name)
}
function sortDirOf(name: string): 'asc' | 'desc' | null {
  const i = sortIndex(name)
  return i < 0 ? null : sorts.value[i].dir
}

/** 这一列能不能点：paging + 类型上支持 order by */
function canSort(ci: number): boolean {
  if (!props.paging) return false
  const col = props.result.columns[ci]
  return !!col && sortableType(col.dataType ?? '')
}

/**
 * 列头点击：升序 → 降序 → 取消。
 *
 * 加第三档是为了能回到表本来的顺序（物理顺序 / 主键顺序），
 * 只有两档的话用户只能二选一，想"不排序"只能去翻 SQL。
 *
 * Shift + 点击是另一条路：把这个列**追加**成次要条件，而不是替换掉整组 ——
 * 多列排序在列头上没法一眼配完，快捷键至少要能顺手叠第二列。
 */
function toggleSort(ci: number, ev?: MouseEvent): void {
  if (suppressSort || !canSort(ci)) return
  const col = props.result.columns[ci]
  const cur = sortDirOf(col.name)
  const next: 'asc' | 'desc' | null =
    cur === null ? 'asc' : cur === 'asc' ? 'desc' : null
  // 还有没提交的改动时不许换顺序：整页换一批行之后，草稿挂在原来的行号上会串行
  if (draftCount.value > 0) {
    ElMessage.warning('还有改动没提交，先点页脚的 ✓ 写库（或撤销）再排序')
    return
  }
  emit('sort', col.name, next, !!ev?.shiftKey)
}

/* ------------------------------------------------------------------ 分页 */

/**
 * 两套分页，按有没有 `paging` 切换。
 *
 * **client（默认）**：编辑器里执行的 SQL。输入是任意语句（多句、DML、CTE），
 * 统一包一层 LIMIT 语法位置不可靠，所以主进程把结果全部取回之后在内存里切片
 * —— 零延迟，也不会和 SQL 语义打架。
 *
 * **server**：「查看数据」。表可能几百万行，一次性 select 回来只为显示 50 条
 * 既慢又占内存，所以翻页时真的发一条 `limit / offset` 查询，总数由 count(*) 给出。
 * 页大小和页码这时由上层（store）持有，这里只负责喊 load。
 */
const isServer = computed(() => !!props.paging)

/** client 模式自己的页码 / 页大小；server 模式下页码跟着 paging 走 */
const pageSize = ref(readPageSize())
const page = ref(0)

const curPage = computed(() =>
  isServer.value ? Math.floor(props.paging!.offset / props.paging!.limit) : page.value
)
const curSize = computed(() => (isServer.value ? props.paging!.limit : pageSize.value))
const rowTotal = computed(() =>
  isServer.value ? props.paging!.total : props.result.rows.length
)
const pageCount = computed(() =>
  curSize.value <= 0 ? 1 : Math.max(1, Math.ceil(rowTotal.value / curSize.value))
)
const pageStart = computed(() =>
  isServer.value ? props.paging!.offset : page.value * pageSize.value
)

/** client 模式下从整份结果里切出当前页；server 模式结果本身就是一页 */
const pageRows = computed(() => {
  if (isServer.value) return props.result.rows
  if (pageSize.value <= 0) return props.result.rows
  const s = page.value * pageSize.value
  return props.result.rows.slice(s, s + pageSize.value)
})

/** 服务端分页不提供"全部" —— 那正是这套机制要避免的事 */
const sizeOptions = computed(() =>
  isServer.value ? PAGE_SIZES.filter((n) => n > 0) : PAGE_SIZES
)

/* -------------------------------------------------- 页脚的行号区间 */

/*
 * 这里曾经有一个「行上限」下拉（500 / 1000 / 5000 / …），后来收进设置，
 * 现在连设置项也一起去掉了 —— 结果有多少行就取回多少行。
 *
 * 页脚只留真正的翻页控件：首页 / 上页 / 页码 / 下页 / 末页 + 每页条数。
 * 要少取数据就在 SQL 里自己写 LIMIT，那比一个藏在设置里的全局上限直观得多。
 */

/** 当前页第一条 / 最后一条的全局行号（1 基），显示在页脚 */
const rangeText = computed(() => {
  if (!rowTotal.value) return '0 行'
  const from = pageStart.value + 1
  const to = Math.min(pageStart.value + pageRows.value.length, rowTotal.value)
  return `${from}-${to} / ${rowTotal.value}`
})

/**
 * 页脚中间那行 SQL：驱动记下来的、真正发给库的那条语句。
 *
 * 过滤 / 排序 / 翻页都会重查，result 换成新的，statement 自然跟着换 ——
 * 所以这里不用监听任何条件，展示的就是"这一页数据是怎么查出来的"。
 *
 * 显示把它压成单行（页脚只有 30px 高），title 留原文（带换行），
 * 放不下时悬停能看到完整的、带格式的 SQL。
 */
const sqlText = computed(() => (props.result.statement || '').replace(/\s+/g, ' ').trim())
const sqlFull = computed(() => props.result.statement || '')

/**
 * 页脚 SQL 的右键菜单。
 *
 * 复制的是 `statement` 原文（带换行、带参数占位后的真实语句），
 * 不是页脚那行压成单行的显示文本 —— 粘到编辑器里直接能跑。
 */
function onSqlContextMenu(e: MouseEvent): void {
  if (!sqlFull.value) return
  openContextMenu(e, [{ label: '复制 SQL', action: () => copyText(sqlFull.value) }])
}

function goPage(p: number): void {
  const next = Math.min(Math.max(0, p), pageCount.value - 1)
  if (next === curPage.value) return
  if (isServer.value) {
    // 先把视图复位再发请求：数据回来时页面已经在顶部，不会看到"滚动条跳一下"
    resetView()
    void props.paging!.load(next * curSize.value, curSize.value)
    return
  }
  page.value = next
  resetView()
}

function onSizeChange(n: number): void {
  pageSize.value = n
  writePageSize(n)
  resetView()
  if (isServer.value) {
    // 换了页大小，页码归零重查 —— 原来的"第 5 页"在新尺寸下没有意义
    void props.paging!.load(0, n || 50)
    return
  }
  page.value = 0
}

/** 翻页 / 改页大小后：滚回顶部、清掉选中与详情 —— 行都换了一批，选中没有意义了 */
function resetView(): void {
  if (scroller.value) scroller.value.scrollTop = 0
  scrollTop.value = 0
  sel.value = null
  rowSel.value = new Set()
  rowAnchor.value = null
  detail.value = null
  dropDetailTimer()
  // 草稿按"页内行号"存的，换了一批行之后同一串 key 会指到别的数据上，必须先清掉
  if (draftCount.value) {
    drafts.value = {}
    // 这条消息也会在"刷新 / 改过滤条件重查"之后出现，不只是翻页
    ElMessage.warning('数据重新读取了，未提交的改动已丢弃')
  }
  // 新增行 / 待删除标记同理：它们指的是这一页的行，换了页就无从谈起
  newRows.value = []
  delRows.value = new Set()
}

/* -------------------------------------------------------------- 虚拟滚动 */

const total = computed(() => pageRows.value.length)

const visible = computed(() => {
  const start = Math.max(0, Math.floor(scrollTop.value / ROW_H) - OVERSCAN)
  const count = Math.ceil(viewportH.value / ROW_H) + OVERSCAN * 2
  const end = Math.min(total.value, start + count)
  const out: { i: number; cells: Cell[]; dirty: Map<number, Cell> | null }[] = []
  for (let i = start; i < end; i += 1) {
    const base = pageRows.value[i] ?? []
    // 草稿直接叠在渲染用的这份数组上：模板不用关心"这一格有没有改过"，
    // 拿到的就是该显示的值，只有样式需要 dirty 标记。
    // displayOf 把数值列的字符串草稿还原成数字，右对齐和 NULL 灰字才不会突然变样
    const dm = draftByRow.value.get(i)
    const cells = dm
      ? base.map((v, ci) => (dm.has(ci) ? displayOf(v, dm.get(ci)!) : v))
      : base
    out.push({ i, cells, dirty: dm ?? null })
  }
  return out
})

/**
 * 新增行不在虚拟列表里：它们是用户手动加的少数几行，永远挂在末尾，
 * 数量可控（几十行也就几十个 div），不需要参与滚动窗口计算。
 */
const visibleNew = computed(() =>
  newRows.value.map((_, k) => {
    const row = -k - 1
    const dm = draftByRow.value.get(row) ?? null
    const cells = props.result.columns.map((__, ci) => currentCell(row, ci))
    return { k, row, cells, dirty: dm }
  })
)

function onScroll(): void {
  scrollTop.value = scroller.value?.scrollTop ?? 0
  // 行被虚拟滚动换掉了，气泡还挂在旧坐标上就是错的
  if (tip.value) hideTip()
  // 候选浮层是 fixed 的，得自己跟着走；编辑框已随虚拟滚动卸载就直接收掉
  if (fkOpen.value) {
    if (fkAnchor.value?.isConnected) placeFk()
    else closeFk()
  }
}

let ro: ResizeObserver | null = null

/** 窗口尺寸变了，候选浮层得重新贴回编辑框 */
function onFkResize(): void {
  if (fkOpen.value) placeFk()
}

onMounted(() => {
  // 行号列的拖动连选要靠全局的 mouseup 收尾：鼠标可能松在表格外面
  window.addEventListener('mouseup', endGutterDrag)
  window.addEventListener('resize', onFkResize)
  if (!scroller.value) return
  viewportH.value = scroller.value.clientHeight
  containerW.value = scroller.value.clientWidth
  ro = new ResizeObserver(() => {
    viewportH.value = scroller.value?.clientHeight ?? 400
    // 容器变宽/变窄时列宽要重算：宽了铺满，窄了出滚动条
    containerW.value = scroller.value?.clientWidth ?? 0
  })
  ro.observe(scroller.value)
})

onBeforeUnmount(() => {
  window.removeEventListener('mouseup', endGutterDrag)
  window.removeEventListener('resize', onFkResize)
  ro?.disconnect()
  ro = null
  clearTipTimer()
  dropDetailTimer()
})

// 换了一条结果就回到第一页，并把滚动和选中清零
// server 模式下页码由 paging.offset 决定（受控），这里不能改它，否则翻页立刻被弹回第一页
watch(
  () => props.result,
  () => {
    if (!isServer.value) page.value = 0
    resetView()
  }
)

/* ---------------------------------------------------------------- 提示气泡 */

/**
 * 列头放不下时浮出的完整文字（列名 + 类型 + 为什么不能排序）。
 *
 * 只给**列头**用。数据格子本来也有这个气泡，但单击格子就已经把完整值摊在
 * 表格下方了 —— 同一个信息给两条路径，鼠标扫过整张表时不停闪，反而碍事。
 * 列头没有那条路：列名被省略号截掉之后，除了拖宽这一列就没别的办法看全，
 * 所以气泡留着。
 *
 * 为什么不用 el-tooltip：表格是虚拟滚动的，可见区里仍常驻几百个格子，
 * 每个都包一层触发组件（还要各自挂一个 popper 实例）在滚动时开销很直观。
 * 这里用一份共享状态 + 一个气泡，靠事件委托在 mouseover 时才判断"这一块有没有真的溢出"。
 *
 * 溢出必须以 scrollWidth 实测。原来的 `:title` 用的是"字符串超过 24 字"猜的，
 * 而列宽按表头估出来 —— 24 个窄字符（数字、英文缩写）放得下也会弹，8 个汉字放不下却不弹。
 */
const TIP_DELAY = 260
/** 超长值（JSON、大文本）不整段塞进 DOM，否则光标一过就卡一下 */
const TIP_MAX_CHARS = 1200

const tip = ref<{
  text: string
  hint: boolean
  x: number
  y: number
  ready: boolean
  /** 气泡被顶到格子上面去了（箭头要挪到下缘） */
  above: boolean
  /** 箭头在气泡内的横向位置 */
  arrow: number
} | null>(null)
const tipBox = ref<HTMLDivElement | null>(null)
/** 当前锚定的格子：鼠标在同一格里移动不该重弹 */
let tipAnchor: HTMLElement | null = null
let tipTimer: number | undefined

function clearTipTimer(): void {
  if (tipTimer !== undefined) {
    window.clearTimeout(tipTimer)
    tipTimer = undefined
  }
}

function hideTip(): void {
  clearTipTimer()
  tipAnchor = null
  tip.value = null
}

/**
 * 摆位：横向贴格子左缘并防右溢出，纵向优先在下方，塞不下翻到上方。
 *
 * 顺带算箭头该落在哪：小三角永远指着这一格的中心（而不是气泡的左角），
 * 气泡被贴着窗口右边推回来时也不会指错地方 —— 这就是 Element Plus
 * 气泡的做法，这里手算一遍，是因为几百个格子不可能各挂一个 popper。
 */
function placeTip(el: HTMLElement): void {
  const box = tipBox.value
  if (!box || !tip.value) return
  const r = el.getBoundingClientRect()
  const w = box.offsetWidth
  const h = box.offsetHeight
  const pad = 8

  let x = r.left
  if (x + w > window.innerWidth - pad) x = window.innerWidth - pad - w
  if (x < pad) x = pad

  let y = r.bottom + 6
  let above = false
  if (y + h > window.innerHeight - pad) {
    const up = r.top - 6 - h
    above = up >= pad
    y = above ? up : Math.max(pad, window.innerHeight - pad - h)
  }

  // 箭头对准格子中心，再夹在气泡内（留 12px 免得三角戳出圆角）
  const arrow = Math.min(Math.max(r.left + r.width / 2 - x, 12), Math.max(12, w - 12))

  tip.value = {
    ...tip.value,
    x: Math.round(x),
    y: Math.round(y),
    above,
    arrow: Math.round(arrow),
    ready: true
  }
}

async function openTip(el: HTMLElement, raw: string): Promise<void> {
  if (tipAnchor !== el) return
  const cut = raw.length > TIP_MAX_CHARS
  tip.value = {
    text: cut ? raw.slice(0, TIP_MAX_CHARS) + '…' : raw,
    hint: cut,
    x: 0,
    y: 0,
    ready: false,
    above: false,
    arrow: 16
  }
  // 首帧藏起来排版，量到真实宽高之后再定位，避免从左上角闪过来
  await nextTick()
  const box = tipBox.value
  if (!box || tipAnchor !== el) return
  // 撞到高度上限被裁掉，就得告诉用户完整值的出口
  const body = box.querySelector('.rg-tip-text') as HTMLElement | null
  if (!tip.value.hint && body && body.scrollHeight > body.clientHeight + 1) {
    tip.value = { ...tip.value, hint: true }
    await nextTick()
    if (tipAnchor !== el) return
  }
  placeTip(el)
}

/** 这一块是不是真的有字被裁掉了 */
function overflowed(el: HTMLElement): boolean {
  if (el.scrollWidth > el.clientWidth + 1) return true
  // 表头是 flex 里的两段文字，列名自己缩出省略号时父级的 scrollWidth 不会涨，
  // 得单独问一句 —— 否则"列名太长"这种情况永远弹不出提示
  const name = el.querySelector('.hname') as HTMLElement | null
  return !!name && name.scrollWidth > name.clientWidth + 1
}

function onGridOver(e: MouseEvent): void {
  // 只看列头。数据格子的完整值走「单击 → 表格下方详情」那条路，见 showDetail()
  const el = (e.target as HTMLElement | null)?.closest?.('.hcell') as HTMLElement | null
  if (!el) {
    hideTip()
    return
  }
  if (el === tipAnchor) return

  tipAnchor = el
  clearTipTimer()
  tip.value = null

  // 多留 1px 容差，吃掉亚像素取整带来的假溢出
  if (!overflowed(el)) return

  // 表头是"列名 + 类型"两段文字，直接读 textContent 会黏成一串
  const raw = el.dataset.tip ?? el.textContent ?? ''
  if (!raw.trim()) return

  tipTimer = window.setTimeout(() => {
    tipTimer = undefined
    void openTip(el, raw)
  }, TIP_DELAY)
}

/* ------------------------------------------------------------------ 交互 */

function select(row: number, col: number): void {
  sel.value = { row, col }
  // 点任何一格都退出行选中：否则表面上只选中一格，Ctrl+C 却复制整片
  clearRows()
}

/**
 * 双击单元格：**查看数据**进来的结果直接进编辑，其余情况仍把完整值摊到下方。
 *
 * 只要这个关系可写就允许编辑，不再额外要求主键 —— 没有主键的相邻整行值定位
 * 就跟视图一样（服务端提交前会数一次匹配行数，0 行 / 多行都拒绝）。
 * 双击没反应是最难排查的体验，所以不能进编辑时一律在详情里写明原因。
 */
/**
 * 把某一格的完整值摊到表格下方。
 *
 * 能不能改也一并算出来：详情里直接写「双击可编辑」，用户不用先试着点两下。
 * 单击、双击（进编辑）、右键定位都走这里 —— 三种进入方式看到的是同一块面板。
 */
function showDetail(row: number, col: number): void {
  const c = props.result.columns[col]
  if (!c) return
  if (!isNewRow(row) && !pageRows.value[row]) return
  const geom = canPreviewGeom(col)
  // 二进制列不给文本框：字节没法"打字"，编辑入口是下面那两个文件按钮
  const bin = !!props.paging && isBinaryCol(col)
  detail.value = {
    row,
    ci: col,
    col: c.name,
    type: c.dataType ?? '',
    note: geom
      ? ''
      : bin
        ? canInlineEdit.value
          ? '二进制列没有输入框：用左边的「导入文件」把本地文件读进这一格，「导出文件」把这一格的内容存出来。导入后同样要点 ✓ 才写库'
          : '二进制列没有输入框，这一格是只读的：可以用「导出文件」把内容存出来'
        : isBinaryCol(col)
          ? '编辑器里的结果没有表目标：二进制列只能看十六进制摘要，导入 / 导出文件请到「查看数据」里做'
          : isGeomCol(col)
            ? '编辑器里的结果没有表目标，取不到这一行的 WKT，只能看到驱动原值（EWKB 十六进制）'
            : editNote(),
    canEdit: !bin && cellEditable(col),
    geom,
    loading: geom
  }
  if (geom) void loadGeomDetail(row, col)
}

/**
 * 双击没能进编辑时，告诉用户卡在哪一步。
 *
 * 视图这条分支要说得具体：能不能写取决于有没有 INSTEAD OF 触发器，
 * 用户看到"不能改"却不知道为什么，第一反应会是软件坏了。
 */
/**
 * 取这一格几何的文本。
 *
 * 只有用户点了这个格子才会走到这里，而且一次只取一行一列 ——
 * t_org 那种两万多个点的行政区划是 4 MB / 半秒，等得明白；
 * 列表一次性拼 50 行才是"打开表就卡两秒"的来源。
 *
 * 结果回来时用户可能已经点了别的格子：`detail` 变了就丢掉，
 * 否则会出现"点的是 A 格、显示的是 B 格坐标"。
 */
/**
 * 定位一行要发给主进程的那几项，摊平成可以过 IPC 的形状。
 *
 * 表结构是跟第一页并行去问库的，用户手快时这边可能还没回来 ——
 * 那时 keyColumns 是空的，会退化成"整行值定位"，几何 / 二进制列本身又没法
 * 参与 `=` 比较，条件里少一列就数不到行，用户会看到"记录可能已被修改或删除"。
 * 等一下（最多 3 秒）比报一条唬人的错误强。
 *
 * 值一律摊平再发：store 里的 row / meta 都是响应式 Proxy，
 * 直接塞进 IPC 会报 `An object could not be cloned` —— 而且是在用户点开的那一刻。
 */
async function locatorPayload(row: number): Promise<{
  keyColumns: string[]
  keyValues: Cell[]
  matchRow?: { column: string; value: Cell }[]
} | null> {
  for (let i = 0; i < 30 && (store.tableMeta?.loading ?? false); i++) {
    await new Promise((r) => setTimeout(r, 100))
  }
  const loc = locatorOf(row)
  if (!loc) return null
  const plain = (v: Cell): Cell =>
    v === null || v === undefined || typeof v !== 'object'
      ? (v ?? null)
      : JSON.parse(JSON.stringify(v))
  return {
    keyColumns: [...(store.tableMeta?.keyColumns ?? [])],
    keyValues: loc.keys.map(plain),
    matchRow: loc.matchRow.length
      ? loc.matchRow.map((x) => ({ column: x.column, value: plain(x.value) }))
      : undefined
  }
}

async function loadGeomDetail(row: number, ci: number): Promise<void> {
  const c = props.result.columns[ci]
  const t = store.tableTarget
  if (!c || !t) return

  const loc = await locatorPayload(row)
  if (!loc) {
    if (detail.value?.row === row && detail.value?.ci === ci) {
      detail.value = { ...detail.value, loading: false, error: '这一行定位不到（缺主键，或主键列被 select 掉了）' }
    }
    return
  }
  try {
    const res = await store.withSid(t.connId, (sid) =>
      window.api.db.readGeom(sid, {
        database: t.database,
        schema: t.schema,
        table: t.table,
        ...loc,
        column: c.name
      })
    )
    const d = detail.value
    if (!d || d.row !== row || d.ci !== ci) return
    /*
     * 兜一道：主进程已经改用 ST_AsText（不带 SRID 前缀），但换驱动 / 换库时
     * 可能又给出 `SRID=4527;MULTIPOLYGON(...)`。预览要的是纯 WKT，这里统一剥掉，
     * 免得第一行被那串前缀占掉。
     */
    const text = res.text === null ? null : res.text.replace(/^SRID=-?\d+;/, '')
    detail.value = { ...d, loading: false, text, bytes: res.bytes, ms: res.ms }
  } catch (e) {
    const d = detail.value
    if (!d || d.row !== row || d.ci !== ci) return
    detail.value = { ...d, loading: false, error: errText(e) }
  }
}

/** Electron 的 IPC 错误会被包成 `Error invoking remote method 'xxx': Error: `，界面上只要数据库原文 */
function errText(err: unknown): string {
  return (err as Error).message
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
}

function editNote(): string {
  if (!props.paging) return ''
  const m = store.tableMeta
  if (!m || m.loading) return '正在读取表结构，稍后再双击试试'
  if (!m.writable) {
    return m.kind === 'view'
      ? '这个视图不可写：没有 INSTEAD OF 触发器，改不进去'
      : '这个对象是只读的'
  }
  return ''
}

/* ------------------------------------------------------------------ 行内编辑 */

/**
 * 只有「查看数据」进来的结果才能改。
 *
 * 编辑器里手写 SQL 出来的结果不行：那一批列可能是 join、聚合、表达式，
 * 名字对得上表里的列只是巧合，写回去就是错的。
 */
const editable = computed(() => !!props.paging)

/**
 * 这个关系现在能行内编辑吗：元数据就绪、对象可写。
 *
 * 有主键就拿主键定位；没有主键（表或视图）退回整行值定位，
 * 两条路在服务端都带"匹配行数"校验，所以这里不必再卡主键。
 */
function canEditRelation(): boolean {
  const m = store.tableMeta
  if (!editable.value || !m || m.loading || !m.writable) return false
  return true
}

/** 能不能行内编辑：编辑工具条和单元格双击都看它 */
const canInlineEdit = computed(() => canEditRelation())

/** 编辑中的一个格子。同一时刻只允许有一个 */
const editing = ref<{
  row: number
  ci: number
  text: string
  saving: boolean
  error: string
} | null>(null)

/** 编辑框本身（input / 日期选择器组件），进编辑态要自动聚焦 —— 只要能 focus 就够 */
const editEl = ref<{ focus: () => void } | null>(null)

/** 外键列的候选值。空数组 = 不是外键列，按普通文本编辑 */
const fkValues = ref<Cell[]>([])
const fkLoading = ref(false)

/* -------------------------------------------------------- 外键候选浮层 */

/**
 * 外键格的候选列表。
 *
 * 之前挂的是原生 `<datalist>`：它那层列表是浏览器的悬浮窗，样式一行也改不动，
 * 展开后是系统白底 + 系统蓝高亮，跟应用里"选中 = 淡青底"完全是两套东西；
 * 过滤条那两个下拉（SelectBox）就在同一块屏幕上，一对比特别出戏。
 * 所以这里自己画一层，观感照抄 SelectBox 的 `.sb-pop`。
 *
 * 输入框本身仍是普通 input（可以照旧打字），浮层只负责"挑一个"：
 * 打字 → 过滤，上下键 → 移动，回车 / 点一下 → 选中并收进草稿。
 */
const fkOpen = ref(false)
/** 浮层贴着谁：格子里的 input，或下方详情里的 input */
const fkAnchor = ref<HTMLElement | null>(null)
/** 高亮项。-1 = 没有高亮（此时回车按原样提交输入的文字） */
const fkCursor = ref(-1)
/** 打开之后用户打了什么。和 editing.text 分开：打开那一刻要看到全部候选，不是只剩当前值一个 */
const fkQuery = ref('')
const fkPop = ref<HTMLDivElement | null>(null)
const fkPopStyle = ref<Record<string, string>>({})

const fkList = computed<string[]>(() => {
  const all = fkValues.value.map((v) => String(v))
  const q = fkQuery.value.trim().toLowerCase()
  if (!q) return all
  return all.filter((v) => v.toLowerCase().includes(q))
})

/** 按锚点位置摆浮层：下面放得下就朝下，放不下且上面更宽裕就翻上去 */
function placeFk(): void {
  const r = fkAnchor.value?.getBoundingClientRect()
  if (!r) return
  // 格子可能只有几十像素宽，候选值又长，太窄了全被省略号吃掉
  const w = Math.max(r.width, 180)
  const h = fkPop.value?.offsetHeight ?? 0
  const below = window.innerHeight - r.bottom - 8
  if (h > below && r.top - 8 > below) {
    fkPopStyle.value = {
      left: `${r.left}px`,
      bottom: `${window.innerHeight - r.top + 2}px`,
      minWidth: `${w}px`
    }
  } else {
    // 4px 的间隙和 SelectBox 的浮层一致：两个控件并排看是同一支
    fkPopStyle.value = { left: `${r.left}px`, top: `${r.bottom + 4}px`, minWidth: `${w}px` }
  }
}

function openFkAt(el: HTMLElement | null): void {
  if (!el || !fkValues.value.length) return
  fkAnchor.value = el
  fkQuery.value = ''
  // 当前值就是候选之一时先停在它上面（和 SelectBox 展开时一致），
  // 否则不给高亮 —— 免得用户直接回车，选走了列表第一项
  const cur = editing.value?.text ?? ''
  fkCursor.value = fkValues.value.map((v) => String(v)).indexOf(cur)
  fkOpen.value = true
  void nextTick(() => {
    placeFk()
    fkPop.value?.querySelector('.fk-item.on')?.scrollIntoView({ block: 'nearest' })
  })
}

function closeFk(): void {
  fkOpen.value = false
  fkCursor.value = -1
  fkQuery.value = ''
}

/** 输入框拿到焦点：记下锚点，候选已经到位就直接展开 */
function onFkFocus(e: FocusEvent): void {
  const el = e.target as HTMLElement | null
  if (!el) return
  fkAnchor.value = el
  if (fkValues.value.length) openFkAt(el)
}

/** 点输入框右边那个小箭头：锚点要取它旁边那个 input，不能用按钮自己 */
function toggleFk(e: MouseEvent): void {
  const btn = e.currentTarget as HTMLElement | null
  if (!btn) return
  if (fkOpen.value) {
    closeFk()
    return
  }
  const cell = btn.closest('.cell')
  openFkAt((cell?.querySelector('input') as HTMLElement | null) ?? fkAnchor.value)
}

function moveFk(step: number): void {
  const n = fkList.value.length
  if (!n) return
  const from = fkCursor.value < 0 ? (step > 0 ? -1 : n) : fkCursor.value
  fkCursor.value = (from + step + n) % n
  fkPop.value?.querySelector('.fk-item.on')?.scrollIntoView({ block: 'nearest' })
}

function pickFk(v: string): void {
  if (!editing.value) return
  editing.value.text = v
  editing.value.error = ''
  closeFk()
  void commitEdit()
}

/**
 * 未提交的格子改动。
 *
 * 双击改完**不直接写库**：改五个格子就发五条 update，中途一条撞了唯一约束，
 * 前几条已经落库、后面几条没发，而界面上看不出哪几个成了。改成攒在这里，
 * 点页脚的 ✓ 才一次性提交（主进程在一个事务里跑完），✗ 整批丢弃。
 *
 * key 是 `行号|列号`，行号是**当前页内**的下标 —— 所以翻页 / 换结果前必须清空，
 * 否则同一串 key 会指到另一批行上去。
 */
interface Draft {
  row: number
  ci: number
  column: string
  value: Cell
  /**
   * 二进制列的新字节（base64），来自「导入文件」。
   *
   * `value` 那边只是给格子看的一句摘要（`0x0a1b…（共 12 字节）`），
   * 真要写库得用这里 —— 摘要写进去就是一段文本，不是字节。
   */
  bin?: string
  /** 导入的那个文件名 / 字节数，只用于界面上"这是从哪来的" */
  binName?: string
  binBytes?: number
  /**
   * 真正写进库的值，和 `value` 只在不带时区列时不同。
   *
   * `value` 要留在格子里显示，必须是人看的形状（`2026-11-18 16:00:36`）；
   * 带时区的列写库得带上偏移（`…+08:00`），两者不能混。只在真的改了值、
   * 且列带时区时才填，见 `tzValueFor()`。
   */
  write?: Cell
}
const drafts = ref<Record<string, Draft>>({})
const savingDrafts = ref(false)

const draftCount = computed(() => Object.keys(drafts.value).length)

/** 行号 → (列号 → 新值)：虚拟滚动渲染时按行取，不用每次遍历全部草稿 */
const draftByRow = computed(() => {
  const m = new Map<number, Map<number, Cell>>()
  for (const k of Object.keys(drafts.value)) {
    const d = drafts.value[k]
    if (!d) continue
    let row = m.get(d.row)
    if (!row) {
      row = new Map<number, Cell>()
      m.set(d.row, row)
    }
    row.set(d.ci, d.value)
  }
  return m
})

/* ------------------------------------------------- 二进制列：导入 / 导出文件 */

/**
 * 一格二进制内容在界面上的摘要。
 *
 * 和驱动拍平的格式刻意保持一致（`0x0a1b2c… （共 12 字节）`）：
 * 同一格在"库里原来那份"和"刚导入这份"之间，长得一样，
 * 只有底色（dirty）在说"这条还没提交"。
 */
function binSummary(headHex: string, bytes: number): string {
  const head = headHex.replace(/(..)/g, '$1 ').trim()
  return bytes * 2 > headHex.length ? `0x${head} …（共 ${bytes} 字节）` : `0x${head}`
}

/** base64 的前 n 个字节 → 十六进制。只为了那句摘要，不还原全文 */
function b64Head(b64: string, n = 24): string {
  const raw = atob(b64)
  let out = ''
  for (let i = 0; i < raw.length && i < n; i += 1) {
    out += raw.charCodeAt(i).toString(16).padStart(2, '0')
  }
  return out
}

function sizeText(n: number): string {
  if (n >= 1048576) return `${(n / 1048576).toFixed(2)} MB`
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`
  return `${n} 字节`
}

/**
 * 「导入文件」：把本地文件的字节换成这一格的新值。
 *
 * 只写草稿，不碰数据库 —— 跟改文字一样，点 ✓ 才在一个事务里落库。
 * 用户可能只是导错了文件，这时候点 × 就该什么都没发生。
 */
async function importBinary(): Promise<void> {
  const d = detail.value
  if (!d) return
  try {
    const picked = await window.api.dialog.openBinary()
    if (!picked) return
    const summary = binSummary(b64Head(picked.base64), picked.size)
    drafts.value[draftKey(d.row, d.ci)] = {
      row: d.row,
      ci: d.ci,
      column: d.col,
      value: summary,
      bin: picked.base64,
      binName: picked.name,
      binBytes: picked.size
    }
    // 新增行还要把摘要记进 cells：撤销草稿之后这一格显示的仍是导进来的那份
    if (isNewRow(d.row)) {
      const nr = newRows.value[newRowIndex(d.row)]
      if (nr) nr.cells[d.ci] = summary
    }
    ElMessage.success(`已读入 ${picked.name}（${sizeText(picked.size)}），点 ✓ 写入库`)
  } catch (e) {
    ElMessage.error(errText(e))
  }
}

/**
 * 「导出文件」：把这一格的字节存到本地。
 *
 * 有两种来源：草稿里刚导入的那份（直接写盘，不用问库），
 * 或者库里原来那份（按行定位去取，和几何预览同一条路）。
 */
async function exportBinary(): Promise<void> {
  const d = detail.value
  const t = store.tableTarget
  if (!d) return
  const dr = drafts.value[draftKey(d.row, d.ci)]
  const name = dr?.binName || `${d.col}.bin`
  try {
    if (dr?.bin) {
      const saved = await window.api.dialog.saveBinary(name, dr.bin)
      if (saved) ElMessage.success(`已保存到 ${saved}`)
      return
    }
    if (isNewRow(d.row) || !t) {
      ElMessage.warning('这一格还没有内容')
      return
    }
    const loc = await locatorPayload(d.row)
    if (!loc) {
      ElMessage.error('这一行定位不到（缺主键，或主键列被 select 掉了）')
      return
    }
    const res = await store.withSid(t.connId, (sid) =>
      window.api.db.saveBytes(
        sid,
        { database: t.database, schema: t.schema, table: t.table, ...loc, column: d.col },
        name
      )
    )
    if (res.path) ElMessage.success(`已导出 ${sizeText(res.bytes)} 到 ${res.path}`)
  } catch (e) {
    ElMessage.error(errText(e))
  }
}

function draftKey(row: number, ci: number): string {
  return `${row}|${ci}`
}

/** 界面值和库里值算不算同一个：数值列拿回来的是字符串，'3' 和 3 不该算改动 */
function sameValue(a: Cell, b: Cell): boolean {
  if (a === b) return true
  if (a === null || b === null || a === undefined || b === undefined) return false
  return String(a) === String(b)
}

/* ---------------------------------------------- 新增行 / 待删除行（类似 Navicat） */

/**
 * 新增行：还没写库的行，永远挂在当前页末尾。
 *
 * `cells` 只记**用户真正填过的列**。没填的列不出现在 insert 里 ——
 * 自增主键、默认值、触发器赋值的列全靠这一条才能正常工作。
 *
 * 行上的编辑仍然走 `drafts`（行号取负），所以脏格样式、未提交计数、
 * 撤销那一套不用为新增行单写一份。
 */
const newRows = ref<{ cells: Record<number, Cell> }[]>([])

/**
 * 标记待删除的行（当前页下标）。
 *
 * 点 − 只是打标记，点 ✓ 才真的 `delete`。跟格子改动一样：一次误点不该
 * 立刻把库里的数据删掉，而且删除要和改动在同一个事务里提交。
 */
const delRows = ref<Set<number>>(new Set())

/** 有没有待写库的东西（空的新增行不算改动） */
const pendingCount = computed(() => draftCount.value + delRows.value.size)

/**
 * 把"有未提交改动"这件事报给 store。
 *
 * 排序条在面板上，管不到表格内部的草稿；它要拦"有改动时别换顺序"就得知道这个数。
 * 卸载时清零：表格没了就不存在挂着的草稿，别让下一张表被上一张的计数拦住。
 */
watch(pendingCount, (n) => (store.editPending = n), { immediate: true })
onBeforeUnmount(() => (store.editPending = 0))

/** 有没有待提交的东西（空的新增行也算：点了 + 得能收回来） */
const hasPending = computed(() => pendingCount.value > 0 || newRows.value.length > 0)

/**
 * 编辑框里的字，跟库里那一格的值不一样了没有。
 *
 * 双击进来之后，改的东西还只在 `editing.text` 里，草稿一条都没有 —— 所以
 * ✓ / × 要是只看「有没有草稿」，眼前这一格明明已经改了、按下去却没反应，
 * 用户会以为按钮坏了（这正是改成"看这个"之前的样子）。
 *
 * 先按原文比一次：数字 / 文字这类情况一步就能判掉，不用走类型转换。
 */
const editDirty = computed(() => {
  const e = editing.value
  if (!e) return false
  const col = props.result.columns[e.ci]
  if (!col) return false
  const orig = isNewRow(e.row) ? null : (pageRows.value[e.row]?.[e.ci] ?? null)
  if (e.text === (orig === null || orig === undefined ? '' : String(orig))) return false
  try {
    return !sameValue(parseCell(col, e.text), orig)
  } catch {
    // 值不合法（数值列填了字母）：也算"改过"，否则 ✓ 一直灰着，
    // 用户连"我填错了"这个反馈都点不出来
    return true
  }
})

/** ✓ 亮不亮：有草稿 / 待删行 / 新增行，或者正开着编辑框且内容变了 */
const canCommit = computed(() => hasPending.value || editDirty.value)

/** × 亮不亮：编辑框开着也算 —— 它就是用来"取消眼前这次输入"的 */
const canDiscard = computed(() => hasPending.value || !!editing.value)

/** 页脚那句提示里的数字：共几处（改 / 增 / 删都算一处） */
const pendingText = computed(() => {
  const parts: string[] = []
  if (draftCount.value) parts.push(`${draftCount.value} 处改动`)
  if (delRows.value.size) parts.push(`${delRows.value.size} 行待删除`)
  if (newRows.value.length) parts.push(`${newRows.value.length} 行新增`)
  return parts.join(' · ')
})

/**
 * 这一列能不能改：关系本身可写就行。
 *
 * 主键列也放开 —— 写的时候用**旧主键值**定位、把新值放进 set，
 * 跟 Navicat 一致；主键被别的表引用时数据库会自己拦下来（外键约束），
 * 报错原文比"不让改"更有信息量。
 */
function cellEditable(ci: number): boolean {
  if (!canEditRelation()) return false
  const c = props.result.columns[ci]
  if (!c) return false
  /*
   * 几何列不进编辑框。
   *
   * 格子里是 EWKB 十六进制，而且只有前 128 个字符 —— 让用户在这儿改，
   * 等于要求他手写一段能用的十六进制几何（还要自己算字节序和 SRID）。
   * 写几何本来就得 `ST_GeomFromText('MULTIPOLYGON((...))', 4527)`，
   * 在 SQL 编辑器里写一条 update 才是正路。
   */
  if (isSpatialType(c.dataType, sqlKind())) return false
  /*
   * 二进制列同样不进编辑框：格子里是 `0x…` 的前 64 字节，改它等于让用户
   * 手敲一段十六进制。入口是详情区的「导入文件 / 导出文件」——
   * 那条路拿到的是真实字节，写库时按各家语法拼十六进制字面量。
   */
  if (isBinaryType(c.dataType)) return false
  return true
}

/** 这一列是不是外键（表结构还没到时按"不是"处理，加载完会自己切成下拉） */
function isFkCol(ci: number): boolean {
  const c = props.result.columns[ci]
  return !!c && !!store.tableMeta?.fk[c.name]
}

function isEditing(row: number, ci: number): boolean {
  return editing.value?.row === row && editing.value?.ci === ci
}

/**
 * 定位一行要用的东西。
 *
 * 有主键就走主键。没有主键（表或视图）只能把整行值都带上当乐观锁 ——
 * 服务端会剔掉 json / 二进制 / 几何这些没法用 `=` 比较的列，
 * 再数一次匹配行数，0 行 / 超过 1 行都拒绝（否则可能一次改掉一批重复行）。
 */
function locatorOf(
  row: number
): { keys: Cell[]; matchRow: { column: string; value: Cell }[] } | null {
  const m = store.tableMeta
  const r = pageRows.value[row]
  if (!m || !r) return null

  if (m.keyColumns.length) {
    const keys: Cell[] = []
    for (const k of m.keyColumns) {
      const i = props.result.columns.findIndex((c) => c.name === k)
      // 主键列不在结果里就没法定位（列被改过名、或者 select 掉了）
      if (i < 0) return null
      // 主键恰好是 timestamptz 时同样要补偏移，否则 where 的比较对象会差一个时区
      keys.push(tzValueFor(props.result.columns[i], r[i]))
    }
    return { keys, matchRow: [] }
  }

  return {
    keys: [],
    matchRow: props.result.columns.map((c, i) => ({
      column: c.name,
      value: tzValueFor(c, r[i])
    }))
  }
}

async function beginEdit(row: number, ci: number): Promise<void> {
  const col = props.result.columns[ci]
  if (!col) return
  // 新增行不在 pageRows 里，它的值来自 newRows
  if (!isNewRow(row) && !pageRows.value[row]) return

  /*
   * 上一格可能还开着。
   *
   * 文本格靠 input 的 blur 提交，双击别人时早收干净了；日期格不一样 ——
   * 面板开着的时候我们故意不认那几个 blur（焦点进面板也会响）。所以这里补一次，
   * 否则 `editing` 一换，那一格刚挑好的日期就没了。
   */
  if (editing.value) await commitEdit()

  const v = currentCell(row, ci)
  editing.value = { row, ci, text: v === null ? '' : String(v), saving: false, error: '' }
  fkValues.value = []
  // 换格子了，上一格的候选浮层得先收掉（锚点也失效了）
  closeFk()
  editFromDetail = false
  hideTip()
  // 下方详情同步进入编辑态：长文本 / JSON 在 26px 的行里根本改不了，
  // 真正的编辑面得摊到下面那块去
  showDetail(row, ci)

  const t = store.tableTarget
  const isFk = !!t && !!store.tableMeta?.fk[col.name]
  if (t && isFk) {
    fkLoading.value = true
    try {
      const opts = await store.fkOptions(t, col.name)
      // 期间用户可能已经点到别的格子上了
      if (isEditing(row, ci)) {
        fkValues.value = opts
        // 候选取回来得比聚焦晚（本地库往往如此）：焦点已经在框里就把列表补开
        const active = document.activeElement as HTMLElement | null
        if (active && active.classList.contains('cell-edit')) openFkAt(active)
      }
    } finally {
      fkLoading.value = false
    }
  }
  void nextTick(() => editEl.value?.focus())
}

/**
 * 右键「粘贴到此单元格」。
 *
 * 刻意复用编辑态的提交路径，而不是直接写库：先开编辑态（拿到这一格的原文），
 * 换上剪贴板内容再提交 —— 类型校验（数值列粘进了字母要报错）、主键定位、
 * 视图的整行乐观锁全都还在一条路上，不用在第二处再实现一遍。
 */
async function pasteCell(row: number, ci: number): Promise<void> {
  const text = await readClipboard()
  if (!text) return
  await beginEdit(row, ci)
  const ed = editing.value
  if (!ed) return
  ed.text = text
  await commitEdit()
}

function cancelEdit(): void {
  editing.value = null
  fkValues.value = []
  fkLoading.value = false
  datePopOpen.value = false
  closeFk()
}

const NUM_TYPES =
  /^(int|integer|smallint|bigint|tinyint|mediumint|serial|bigserial|numeric|decimal|number|float|double|real|money|dec)/i
const BOOL_TYPES = /^(bool|boolean)$/i

/**
 * 数组列（PG / 金仓：`int8[]`、`numeric[][]`，系统表里的内部名是 `_int4`）。
 *
 * 必须比数值列先判：`int8[]` 以 `int` 开头，会被 NUM_TYPES 当成数值列，
 * 于是 `[1,2]` 一提交就报"不是合法的数值" —— 这一类格子在界面上根本改不了。
 */
function isArrayCol(t: string): boolean {
  return t.endsWith('[]') || t.startsWith('_')
}

/**
 * 输入框里的文字 → 要写进库里的值。
 *
 * 留空一律当 NULL：编辑框空着时的占位符就写着 NULL，用户不会误以为是空字符串。
 * 数值列返回**原字符串**让数据库自己转 —— decimal(38,10) 用 JS 的 Number 过一遍
 * 精度就没了，而 `set col = '123.45'` 对各家都是合法的隐式转换。
 */
/**
 * 库里的时间串 → 一个统一的比较形状。
 *
 * 只用在「值其实没改」的判断上：选择器精度到秒，库里却可能带着 `.123` 毫秒，
 * 用户点开看一眼就收工也会被判成改动 —— 归一化之后一样就当没改，原串照旧用。
 * 各家回来的形状不一样（PG / MySQL 都是 `2024-05-01 12:00:00.123`，`date` 只有
 * 日期、`time` 只有时间），这里按列的种类各取各的那一段。
 */
function pickerValue(kind: DateKind, raw: string): string {
  const s = (raw ?? '').trim()
  if (!s) return ''
  const d = /^(\d{4}-\d{2}-\d{2})/.exec(s)
  const t = /(\d{2}:\d{2}(?::\d{2})?)/.exec(s)
  if (kind === 'date') return d ? d[1] : ''
  if (kind === 'time') return t ? t[1] : ''
  return d && t ? `${d[1]} ${t[1]}` : ''
}

/**
 * 带时区的列：把本地墙钟时间补上这台机器的 UTC 偏移，再交给数据库。
 *
 * 为什么必须补：驱动读 `timestamptz` 拿到的是 Date，`toCell()` 拍平成
 * `2026-11-18 16:00:36`（本地墙钟，偏移在那一层就丢了）。原样写回去，
 * PG 会按**会话**的 TimeZone 再解释一次 —— 服务端在 UTC 时整整差 8 小时，
 * 而且不报错，是最难发现的一类错。
 *
 * 偏移按"那个墙钟时刻"算而不是按今天，跨夏令时的历史值也不会偏一小时。
 * 只处理不带偏移的串：原来就带 `+08` / `Z` 的（手打的、别处粘的）原样放行。
 */
function tzValueFor(col: ColumnMeta | undefined, value: Cell): Cell {
  if (typeof value !== 'string') return value
  if (!col || !hasTimeZone(col.dataType || '')) return value
  const s = value.trim()
  if (!s || /(?:[+-]\d{2}:?\d{2}|Z)$/i.test(s)) return value

  const pad = (n: number): string => String(n).padStart(2, '0')
  const offText = (d: Date): string => {
    const m = -d.getTimezoneOffset()
    const a = Math.abs(m)
    return `${m >= 0 ? '+' : '-'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
  }

  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s)
  if (m) {
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))
    if (Number.isNaN(d.getTime())) return value
    return `${s}${offText(d)}`
  }
  // 纯时间（timetz）：没有日期，只能借今天的偏移
  if (/^\d{2}:\d{2}(?::\d{2})?$/.test(s)) return `${s}${offText(new Date())}`
  return value
}

function parseCell(col: ColumnMeta, text: string): Cell {
  if (text.trim() === '') return null
  const t = (col.dataType || '').trim()

  /*
   * 数组列：不套标量校验，但要求是**列表**。
   *
   * 屏幕上这一格显示的就是 `[1,2]`（驱动把 JS 数组 JSON 化了），所以默认按 JSON 数组收；
   * 顺手也认 `{1,2}` —— 那是 PG 自己的数组语法，用惯了 psql 的人会直接这么敲。
   * 返回原文，怎么变成本地字面量由主进程按方言决定（见 db-manager 的 arrayLiteral）。
   */
  if (isArrayCol(t)) {
    const s = text.trim()
    if (s.startsWith('{') && s.endsWith('}')) return s
    let parsed: unknown
    try {
      parsed = JSON.parse(s)
    } catch {
      throw new Error(`「${text}」不是合法的数组：填 [1,2] 这种写法，或者 {1,2}`)
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`「${text}」不是合法的数组：要一个用方括号包起来的列表`)
    }
    return s
  }

  if (BOOL_TYPES.test(t)) {
    const s = text.trim().toLowerCase()
    if (['true', 't', '1', 'y', 'yes', '是'].includes(s)) return true
    if (['false', 'f', '0', 'n', 'no', '否'].includes(s)) return false
    throw new Error(`「${text}」不是布尔值，填 true / false`)
  }
  if (NUM_TYPES.test(t)) {
    const s = text.trim()
    if (!/^-?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(s)) {
      throw new Error(`「${text}」不是合法的数值`)
    }
    return s
  }
  return text
}

/** 本地回填时尽量还原成原来的类型，右对齐和 NULL 灰字才不会突然变样 */
function displayOf(orig: Cell, value: Cell): Cell {
  if (typeof orig === 'number' && typeof value === 'string') {
    const n = Number(value)
    if (Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return n
  }
  return value
}

async function commitEdit(): Promise<void> {
  const e = editing.value
  if (!e || e.saving) return

  const col = props.result.columns[e.ci]
  const row = pageRows.value[e.row]
  const isNew = isNewRow(e.row)
  if (!col || (!isNew && !row)) {
    cancelEdit()
    return
  }

  // 新增行没有"原值"：留空 = 这一列不写进 insert（交给库里的默认值）
  const orig = isNew ? null : row![e.ci]

  /*
   * 日期 / 时间选择器的精度只到秒，库里却可能有 `.123` 毫秒。
   * 用户点开看一眼就收工，也会因为"少了 .123"被判成改动、并真的写回去 ——
   * 归一化之后一样就当没改，原串照旧用（毫秒不被悄悄抹掉）。
   */
  const dk = dateKind(e.ci)
  let text = e.text
  if (dk && !isNew) {
    const before = orig === null || orig === undefined ? '' : String(orig)
    if (pickerValue(dk, before) === pickerValue(dk, text)) text = before
  }

  let value: Cell
  try {
    value = parseCell(col, text)
  } catch (err) {
    e.error = (err as Error).message
    const fromDetail = editFromDetail
    void nextTick(() => (fromDetail ? detailEditEl.value : editEl.value)?.focus())
    return
  }

  /*
   * 只写草稿，不碰数据库 —— 真正落库要等页脚那个 ✓。
   *
   * 改回原样就把这条草稿删掉，而不是留一条"值等于原值"的记录：
   * 否则页脚会一直挂着一个未提交计数，点提交还会白发一条什么都没改的 update。
   */
  const key = draftKey(e.row, e.ci)
  if (sameValue(value, orig)) {
    delete drafts.value[key]
  } else {
    // 带时区的列：显示用 `value`（墙钟），写库用 `write`（带本机偏移）
    const write = tzValueFor(col, value)
    drafts.value[key] =
      write === value
        ? { row: e.row, ci: e.ci, column: col.name, value }
        : { row: e.row, ci: e.ci, column: col.name, value, write }
  }

  // 新增行额外把值记进 cells：撤销草稿之后，这一格显示的还是用户填的内容
  if (isNew) {
    const nr = newRows.value[newRowIndex(e.row)]
    if (nr) {
      if (value === null) delete nr.cells[e.ci]
      else nr.cells[e.ci] = value
    }
  }

  // 只在"还是自己"的时候收编辑态：提交是同步的，但用户可能已经双击到下一个格子
  if (editing.value === e) {
    editing.value = null
    fkValues.value = []
    closeFk()
  }
}

/**
 * 提交一次 ✓：改格子 + 删标记行 + 插新增行，一条 IPC 装进一个事务。
 *
 * 定位方式跟单格提交完全一样（有主键走主键、没有就整行），区别只在于
 * 这里先攒齐再发 —— 任何一条定位不出来就整体放弃，不提交半批。
 *
 * **同一行的多条改动要按顺序定位**：主键列被改掉之后，同一行后面的 update
 * 再用旧主键去找就 0 行了，整个事务会回滚。所以按行分组，先改非主键列，
 * 再依次改主键列，并且每发一条就把接下来要用的定位值同步成新值 ——
 * 这样「同一行改 id + name 再一起点 ✓」也能一次成功。
 */
async function commitChanges(): Promise<void> {
  if (savingDrafts.value) return
  // 还有一格开着编辑框时先把它收进来，否则点了 ✓ 反而漏掉眼前正在改的那一格
  if (editing.value) {
    await commitEdit()
    // 值不合法时 commitEdit 会保持编辑态、把错因留在详情条上：
    // 这时候要停下，别让"这一格没进去、别的改动却写库了"这种事发生
    if (editing.value) return
  }

  const list = Object.keys(drafts.value)
    .map((k) => drafts.value[k])
    .filter((d): d is Draft => !!d)
  if (!list.length && !delRows.value.size && !newRows.value.length) return

  const byRow = new Map<number, Draft[]>()
  for (const d of list) {
    const arr = byRow.get(d.row)
    if (arr) arr.push(d)
    else byRow.set(d.row, [d])
  }
  const keyIndex = (column: string): number =>
    store.tableMeta?.keyColumns.indexOf(column) ?? -1
  /*
   * 数组列的写法和标量不同（主进程要拼 `{1,2}` 而不是 `'[1,2]'`），
   * 所以把列类型一路带下去 —— 主进程没有列元数据，为了一个类型再查系统表不值当。
   */
  const typeOfDraft = (d: Draft): string | undefined => props.result.columns[d.ci]?.dataType

  const edits: {
    column: string
    value: Cell
    bin?: string
    dataType?: string
    keyValues: Cell[]
    matchRow?: { column: string; value: Cell }[]
  }[] = []
  /** 新增行：负行号 → 要写进 insert 的列值 */
  const inserts: { column: string; value: Cell; bin?: string; dataType?: string }[][] = []
  /** 要删的行：定位信息 */
  const deletes: { keyValues: Cell[]; matchRow?: { column: string; value: Cell }[] }[] = []

  for (const [row, ds] of byRow) {
    // 新增行的草稿归 insert，不参与定位
    if (isNewRow(row)) {
      inserts.push(
        ds.map((d) => ({
          column: d.column,
          value: d.write ?? d.value,
          bin: d.bin,
          dataType: typeOfDraft(d)
        }))
      )
      continue
    }
    // 这一行已经被标了删除：改动没有意义，直接跳过（删除会连它一起带走）
    if (delRows.value.has(row)) continue

    const loc = locatorOf(row)
    if (!loc) {
      const why = store.tableMeta?.keyColumns.length
        ? '主键列不在结果里'
        : '这一行不在当前页'
      ElMessage.error(`第 ${pageStart.value + row + 1} 行定位不到（${why}），已中止提交`)
      return
    }

    const keys = [...loc.keys]
    const matchRow = loc.matchRow.map((c) => ({ ...c }))
    // 非主键列先改：它们的定位值还是旧主键，改完不影响后面的定位
    const ordered = [...ds].sort(
      (a, b) => Number(keyIndex(a.column) >= 0) - Number(keyIndex(b.column) >= 0)
    )
    for (const d of ordered) {
      edits.push({
        column: d.column,
        // 定位值（keyValues / matchRow）仍旧用显示值，只有 set 的值走 write
        value: d.write ?? d.value,
        bin: d.bin,
        dataType: typeOfDraft(d),
        keyValues: [...keys],
        matchRow: matchRow.length ? matchRow.map((c) => ({ ...c })) : undefined
      })
      // 这一条把定位值也改了，后面同行的语句得跟着走
      const ki = keyIndex(d.column)
      if (ki >= 0) keys[ki] = d.write ?? d.value
      const mi = matchRow.findIndex((c) => c.column === d.column)
      // 服务端会跳过"正在改的那一列"，这里同步只是为了后面的语句不拿旧值当条件
      if (mi >= 0) matchRow[mi].value = d.write ?? d.value
    }
  }

  // 待删除的行：定位规则与 update 一致，定位不出来就别发 —— 删错行没法撤销
  for (const row of delRows.value) {
    const loc = locatorOf(row)
    if (!loc) {
      const why = store.tableMeta?.keyColumns.length
        ? '主键列不在结果里'
        : '这一行不在当前页'
      ElMessage.error(`第 ${pageStart.value + row + 1} 行定位不到（${why}），已中止删除`)
      return
    }
    deletes.push({
      keyValues: [...loc.keys],
      matchRow: loc.matchRow.length ? loc.matchRow.map((c) => ({ ...c })) : undefined
    })
  }

  // 一列都没填的新增行：不发 insert（发出去也只能写一行全默认的空行），
  // 但也别默默清掉 —— 用户点过 +，得知道这行为什么没进库
  if (inserts.length < newRows.value.length) {
    const empty = newRows.value.length - inserts.length
    ElMessage.warning(`还有 ${empty} 个新增行没填任何值：填一列，或点 × 收掉`)
    return
  }

  savingDrafts.value = true
  try {
    const r = await store.applyChanges({ edits, inserts, deletes })
    drafts.value = {}
    newRows.value = []
    delRows.value = new Set()

    const done: string[] = []
    if (r.edited) done.push(`${r.edited} 处改动`)
    if (r.inserted) done.push(`新增 ${r.inserted} 行`)
    if (r.deleted) done.push(`删除 ${r.deleted} 行`)
    ElMessage.success(done.length ? `已提交：${done.join('，')}` : '已提交')
    // 重查这一页：触发器算出来的列、默认值、别的会话刚改的数据都能一次性对齐
    if (isServer.value) void props.paging!.load(props.paging!.offset, props.paging!.limit)
  } catch (err) {
    ElMessage.error(
      (err as Error).message
        .replace(/^Error invoking remote method '[^']+': /, '')
        .replace(/^Error: /, '')
    )
  } finally {
    savingDrafts.value = false
  }
}

/** × 撤销：正开着的编辑框、改的、删的、新增的一起丢 */
function discardAll(): void {
  /*
   * 编辑框也一起收掉。
   *
   * 不先收的话：光标还在格子里、字也还在，只是底下的草稿被清了 ——
   * 点完 × 屏幕上什么都没有变化，人只能再点一次，或者以为按钮没生效。
   */
  if (editing.value) cancelEdit()
  if (!hasPending.value) return
  drafts.value = {}
  newRows.value = []
  delRows.value = new Set()
  ElMessage.info('已丢弃未提交的改动')
}

/* ------------------------------------------------- 行号列与表格底部工具条 */

/** 这一行在不在选中集合里 —— 行号格和整行底色都问它 */
function rowSelected(row: number): boolean {
  return rowSel.value.has(row)
}

/** 工具条上的 − 需不需要亮：先得有一行被选中 */
const canDeleteRow = computed(() => pickedCount.value > 0 && canEditRelation())

/**
 * 收掉若干新增行（−、右键删除都会用到）。
 *
 * 新增行的行号是 -1、-2… 的连号，删掉中间某几个，后面的行号会整体前移 ——
 * 草稿是按行号存的，所以这里必须一趟把草稿的 key 一起搬，否则撤销之后
 * 第 3 行的值会跑到第 2 行去。
 *
 * 一遍扫描而不是循环调单行版：单行版每次都要重排一遍草稿，连着删 5 行就是
 * 5 次重排，中间还夹着已经搬错位的中间态。
 */
function dropNewRows(rows: number[]): void {
  const drop = new Set(rows.filter((r) => isNewRow(r)).map((r) => newRowIndex(r)))
  if (!drop.size) return

  // 旧下标 → 新下标：决定每个保留行的新行号，也决定草稿该搬到哪个 key 上
  const idxMap = new Map<number, number>()
  const keep: { cells: Record<number, Cell> }[] = []
  newRows.value.forEach((nr, i) => {
    if (drop.has(i)) return
    idxMap.set(i, keep.length)
    keep.push(nr)
  })

  const nextDrafts: Record<string, Draft> = {}
  for (const k of Object.keys(drafts.value)) {
    const d = drafts.value[k]
    if (!d) continue
    if (!isNewRow(d.row)) {
      nextDrafts[k] = d
      continue
    }
    const ni = idxMap.get(newRowIndex(d.row))
    if (ni === undefined) continue
    const row = -ni - 1
    nextDrafts[draftKey(row, d.ci)] = { ...d, row }
  }
  drafts.value = nextDrafts
  newRows.value = keep

  // 编辑态 / 详情 / 选中如果正指着被收掉的新增行，一起清掉，别指到别的行上去
  if (editing.value && isNewRow(editing.value.row)) cancelEdit()
  if (detail.value && isNewRow(detail.value.row)) detail.value = null
  if (sel.value && isNewRow(sel.value.row)) sel.value = null
  clearRows()
}

function dropNewRow(row: number): void {
  dropNewRows([row])
}

/**
 * + 新增一行：挂在当前页末尾，光标直接落到第一个能填的格子里。
 *
 * 不预填任何值：整行的默认值该由数据库决定（自增、now()、序列），
 * 前端猜一个再写回去，等于把默认值变成硬编码。
 */
async function addRow(): Promise<void> {
  if (!canEditRelation()) return
  newRows.value = [...newRows.value, { cells: {} }]
  const row = -newRows.value.length
  const first = props.result.columns.findIndex((c, i) => cellEditable(i))
  // 滚到底：新增行在末尾，不滚过去用户会以为按钮没反应
  void nextTick(() => {
    if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
    if (first >= 0) void beginEdit(row, first)
  })
}

/**
 * 删除选中的行（工具条的 − 和右键菜单共用）。
 *
 * 分两种：新增行还没进库，直接收掉；已有行只打删除标记，点 ✓ 才真的 delete
 * —— 一次误点不该立刻少一行数据，而这个操作没有撤销。
 *
 * 选中的已有行**全部**标过删除时，再点一次是取消标记（跟上一版单行"再点一次 −"
 * 的手感一致），否则整批标上。
 */
function deleteSelected(): void {
  const rows = pickedRows.value
  if (!rows.length) {
    ElMessage.info('先在左侧点一下行号选中一行（Shift 连选、Ctrl 加选）')
    return
  }
  // 新增行还没进库，"删除"就是把它收掉（跟 Navicat 里 − 删掉当前行是一个意思）
  dropNewRows(rows)

  const olds = rows.filter((r) => !isNewRow(r))
  if (!olds.length) return

  const next = new Set(delRows.value)
  const allMarked = olds.every((r) => next.has(r))
  for (const r of olds) {
    if (allMarked) next.delete(r)
    else next.add(r)
  }
  // 整批标记时，这几行上面的改动就没意义了：留着只会让 ✓ 发几条多余的 update
  if (!allMarked) {
    const dead = new Set(olds)
    const keep: Record<string, Draft> = {}
    for (const k of Object.keys(drafts.value)) {
      const d = drafts.value[k]
      if (d && !dead.has(d.row)) keep[k] = d
    }
    drafts.value = keep
  }
  delRows.value = next
  if (allMarked) ElMessage.info(`已取消 ${olds.length} 行的删除标记`)
}

/**
 * ↺ 刷新：重新读这一页。
 *
 * 有没提交的改动时**先问一句**，不让人自己去点 × 再回来点 ↺ ——
 * Navicat 也是这个流程：刷一笔就少一笔改动，这种"删掉别人劳动"的动作
 * 得由用户在对话框里明确点一下，而不是靠按钮灰着让他自己去猜。
 */
async function reloadPage(): Promise<void> {
  if (savingDrafts.value) return

  // 眼前这一格改了还没收进草稿：先收一次，否则刷新会把它静默吞掉
  if (editing.value) {
    await commitEdit()
    // 值不合法：commitEdit 保持编辑态并显示错因，此时刷新等于把这段输入扔了
    if (editing.value) return
  }

  if (hasPending.value) {
    const table = store.tableTarget?.table
    try {
      await ElMessageBox.confirm(
        table
          ? `表 ${table} 有未提交的改动，确定不应用这些改动就刷新吗？`
          : '这份结果有未提交的改动，确定不应用这些改动就刷新吗？',
        '确认刷新',
        {
          type: 'warning',
          confirmButtonText: '放弃改动并刷新',
          cancelButtonText: '取消',
          // 点右上角 × 和点「取消」都是"不动"，但都要能从 reject 里区分出来
          distinguishCancelAndClose: true
        }
      )
    } catch {
      return
    }
    // 答应了就真空掉：草稿按页内行号存的，留着会叠在重读回来的值上面，
    // 看着像"改了没生效"；新增行 / 删除标记同理
    drafts.value = {}
    newRows.value = []
    delRows.value = new Set()
  }

  // 刷新就是"重新读这一页"：滚动位置、选中、详情都跟着重来，别再指着旧数据
  resetView()
  if (isServer.value) await props.paging!.load(props.paging!.offset, props.paging!.limit)
}

function onEditKey(e: KeyboardEvent): void {
  // 候选浮层开着的时候，上下键归它用（光标还在输入框里，要自己拦）
  if (fkOpen.value) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveFk(1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveFk(-1)
      return
    }
    if (e.key === 'Enter' && fkCursor.value >= 0 && fkList.value[fkCursor.value] !== undefined) {
      e.preventDefault()
      pickFk(fkList.value[fkCursor.value])
      return
    }
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    void commitEdit()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    cancelEdit()
  }
}

/* ------------------------------------------------ 下方详情里的编辑框 */

/**
 * 格子里的编辑框失焦时**不要**急着提交。
 *
 * 双击之后下方详情也变成了可编辑的，用户点进去接着改（长 JSON 只能在那儿改）
 * 的那一刻，格子里那个 input 会先收到 blur —— 照旧提交，编辑态就没了，
 * 手刚按下去的面板直接消失。这里认出"焦点是挪到详情里去了"，放行。
 *
 * 不只看 relatedTarget：有些情况（拖选文字、点面板空白处再点回来）它会是 null，
 * 所以按下鼠标时就先立一个标记，双保险。
 */
let editToDetail = false

/**
 * 刚才是在哪儿改的：格子里那个单行 input，还是下方详情的 textarea。
 *
 * 只有一个用处：校验失败时把焦点还给用户刚在打的那个框 —— 在 textarea 里
 * 改长文本，一按 Ctrl+Enter 报错、光标却被甩到上面那格 26px 高的输入框里，
 * 接着打的内容就全进错地方了。
 */
let editFromDetail = false
/** 详情里的编辑控件本身（textarea 或日期/外键那个 input），报错时要把焦点还回来 */
const detailEditEl = ref<
  HTMLTextAreaElement | HTMLInputElement | { focus: () => void } | null
>(null)

function onEditBlur(e: FocusEvent): void {
  if (editToDetail) {
    editToDetail = false
    return
  }
  const to = e.relatedTarget as HTMLElement | null
  if (to?.closest?.('.detail-body')) return
  // 焦点进了日期面板（teleport 到 body 的那层）：不算离开，面板收起时再说
  if (datePopOpen.value || to?.closest?.('.dt-pop')) return
  closeFk()
  void commitEdit()
}

/** 详情编辑框按下时立标记：紧接着的 input blur 属于"换地方继续改"，不是收工 */
function onDetailDown(): void {
  editToDetail = true
  // 之后要是类型不对，错误提示得回到用户刚在打的那个框里，别把人甩到格子上去
  editFromDetail = true
}

/**
 * 详情编辑框的按键。
 *
 * 和格子里那个 input 的规则不同：这里是 textarea，Enter 必须是换行 ——
 * 长文本、JSON 里换行是内容的一部分，按一下就提交等于没法写多行。
 * 所以收工用 Ctrl/Cmd+Enter，取消仍是 Esc。
 */
function onDetailKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    cancelEdit()
    return
  }
  // 外键列在详情里也是一个"选择框"：上下键挑、回车选中；普通长文本仍是换行
  if (fkOpen.value) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveFk(1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveFk(-1)
      return
    }
    if (e.key === 'Enter' && fkCursor.value >= 0 && fkList.value[fkCursor.value] !== undefined) {
      e.preventDefault()
      pickFk(fkList.value[fkCursor.value])
      return
    }
  }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault()
    void commitEdit()
  }
}

/** 详情编辑框失焦 → 收进草稿（跟格子里那个 input 的规矩一致） */
function onDetailBlur(e: FocusEvent): void {
  // 同格子那份：焦点移进日期面板不是收工
  const to = e.relatedTarget as HTMLElement | null
  if (datePopOpen.value || to?.closest?.('.dt-pop')) return
  void commitEdit()
}

/**
 * JSON 编辑器的输入：组件 emit 的是 compactJson 后的原文（不是界面上的缩进），
 * 所以跟 textarea 的 onEditInput 一样直接落到 editing.text 即可 —— 脏判断、
 * 草稿、写库看到的都是紧凑串，不会因为显示格式被误判成改动。
 */
function onJsonInput(text: string): void {
  if (!editing.value) return
  editing.value.text = text
  editing.value.error = ''
}

/**
 * 编辑框放在 v-for 里，`ref="xxx"` 会被收成数组，所以走函数 ref：
 * 只有当前正在编辑的那一个会被记下来。
 */
function setEditEl(el: unknown): void {
  if (el) editEl.value = el as { focus: () => void }
}

/** 格子里的 input 和下方详情的 textarea 共用这一个处理器：两边改的是同一份 text */
function onEditInput(e: Event): void {
  const el = e.target as HTMLInputElement | HTMLTextAreaElement
  if (!editing.value) return
  editing.value.text = el.value
  // 一动手就把上一次的错清掉：红字挂着不走，用户会以为新值还是错的
  editing.value.error = ''
  // 外键列：打的字就是过滤词。列表跟着变，光标退回"没有高亮"，
  // 免得用户打完字直接回车，选走的是过滤后恰好排第一的那一项
  if (fkOpen.value) {
    fkQuery.value = el.value
    fkCursor.value = -1
    void nextTick(placeFk)
  }
}

/**
 * 单击单元格：选中它，并把完整值摊到表格下方。
 *
 * 以前「看数据」和「改数据」抢同一个双击 —— 能编辑的表上永远看不到详情，
 * 不能编辑的地方点两下才出详情。现在拆开：单击只看，双击才进编辑。
 * 编辑框内部的单击（鼠标挪光标）不算，那是输入框自己的事。
 *
 * 详情**延后一拍**再弹，不等这一拍就双击的话直接取消：
 * 面板撑在表格下方会挤掉 grid 的高度，滚到底时还会触发 scrollTop 回夹，
 * 内容跟着挪一行 —— 第二次点击就落到别的格子上，双击编辑会静默失效。
 */
let detailTimer: number | null = null

function dropDetailTimer(): void {
  if (detailTimer !== null) {
    window.clearTimeout(detailTimer)
    detailTimer = null
  }
}

function onCellClick(e: MouseEvent, row: number, ci: number): void {
  const t = e.target as HTMLElement | null
  if (t?.closest('input, select, textarea')) return
  select(row, ci)
  dropDetailTimer()
  detailTimer = window.setTimeout(() => {
    detailTimer = null
    showDetail(row, ci)
  }, 220)
}

/**
 * 双击单元格：进编辑。
 *
 * 只要这个关系可写就允许编辑，不再额外要求主键 —— 没有主键的相邻整行值定位
 * 就跟视图一样（服务端提交前会数一次匹配行数，0 行 / 多行都拒绝）。
 * 双击没反应是最难排查的体验，所以不能进编辑时把原因写进详情里。
 */
function onCellDblClick(row: number, ci: number): void {
  dropDetailTimer()
  if (cellEditable(ci)) {
    void beginEdit(row, ci)
    return
  }
  showDetail(row, ci)
}

function isSel(row: number, col: number): boolean {
  return sel.value?.row === row && sel.value?.col === col
}

/**
 * Ctrl/Cmd+C 复制。
 *
 * 走主进程的剪贴板而不是 navigator.clipboard：应用是 file:// 加载的，
 * 不属于安全上下文，Chromium 会直接拒绝 navigator.clipboard.writeText。
 */
async function onKeydown(e: KeyboardEvent): Promise<void> {
  // Alt+←/→ 翻页：手在键盘上时不用去够页脚那几个小按钮
  if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault()
    goPage(page.value + (e.key === 'ArrowRight' ? 1 : -1))
    return
  }
  if (!(e.ctrlKey || e.metaKey)) return
  const k = e.key.toLowerCase()

  // Ctrl+S 提交草稿：改完一列数据手不用离开键盘
  if (k === 's') {
    e.preventDefault()
    void commitChanges()
    return
  }

  // Ctrl+A 全选整页 —— 表格里没有"浏览器选区"这回事，全选只能是这套选中模型
  if (k === 'a') {
    e.preventDefault()
    selectPage()
    return
  }
  // Ctrl+F / Ctrl+H 打开查找条，Ctrl+V 矩形粘贴 —— 必须先于 Ctrl+C 的早退
  if (k === 'f' || k === 'h') {
    e.preventDefault()
    openFind()
    return
  }
  if (k === 'v') {
    e.preventDefault()
    void pasteMatrix()
    return
  }
  if (k !== 'c') return

  // 选中了行（行号列点出来的）→ 复制这些行；单格光标在 → 复制那一格
  if (pickedCount.value) {
    e.preventDefault()
    await copySelected()
    return
  }
  if (!sel.value) return
  e.preventDefault()
  await copyText(cellText(currentCell(sel.value.row, sel.value.col)))
}

/* ------------------------------------------------- 查找替换 / 批量粘贴 */

const findOpen = ref(false)
const findText = ref('')
const replaceText = ref('')
const findCase = ref(false)
const findInputEl = ref<HTMLInputElement | null>(null)
const matches = ref<Array<{ row: number; ci: number }>>([])
const matchAt = ref(-1)
const findMsg = ref('')

/** 虚拟滚动每帧都要问"这格是不是命中"，用 Set 别在渲染里遍历整个结果 */
const matchSet = computed(() => new Set(matches.value.map((m) => `${m.row}|${m.ci}`)))
const curMatch = computed(() => matches.value[matchAt.value] ?? null)

/** 虚拟表格里新增行用负数行号（-1, -2 …），把它换算成"第几行"用于滚动定位 */
function toRowIndex(i: number): number {
  return i < pageRows.value.length ? i : pageRows.value.length - i - 1
}

/** 一格当前显示的值：有草稿就显示草稿，否则是库里的原值 */
function shownValue(row: number, ci: number): string {
  const d = drafts.value[draftKey(row, ci)]
  const v = d ? d.value : currentCell(row, ci)
  return v === null || v === undefined ? '' : String(v)
}

function jumpTo(m: { row: number; ci: number }): void {
  sel.value = { row: m.row, col: m.ci }
  /* 虚拟表格里新增行用负数行号（-1, -2 …），滚动位置得换算成"第几行" */
  const idx = m.row < 0 ? pageRows.value.length - m.row - 1 : m.row
  const top = idx * ROW_H
  const sc = scroller.value
  if (sc && (top < sc.scrollTop || top + ROW_H > sc.scrollTop + viewportH.value)) {
    sc.scrollTop = Math.max(0, top - viewportH.value / 2)
    onScroll()
  }
}

function runFind(direction = 1): void {
  const q = findCase.value ? findText.value : findText.value.toLowerCase()
  if (!q) {
    matches.value = []
    matchAt.value = -1
    findMsg.value = ''
    return
  }
  const out: Array<{ row: number; ci: number }> = []
  const total = pageRows.value.length + newRows.value.length
  for (let i = 0; i < total; i += 1) {
    const row = toRowIndex(i)
    for (let ci = 0; ci < props.result.columns.length; ci += 1) {
      const raw = shownValue(row, ci)
      if ((findCase.value ? raw : raw.toLowerCase()).includes(q)) out.push({ row, ci })
    }
  }
  matches.value = out
  matchAt.value = out.length ? (direction > 0 ? 0 : out.length - 1) : -1
  findMsg.value = out.length ? `第 1 / ${out.length} 处` : '没有找到'
  if (out.length) jumpTo(out[matchAt.value])
}

function findNext(direction = 1): void {
  if (!matches.value.length) {
    runFind(direction)
    return
  }
  matchAt.value = (matchAt.value + direction + matches.value.length) % matches.value.length
  findMsg.value = `第 ${matchAt.value + 1} / ${matches.value.length} 处`
  jumpTo(matches.value[matchAt.value])
}

function openFind(): void {
  findOpen.value = true
  void nextTick(() => findInputEl.value?.focus())
}

/**
 * 写一个格子的草稿。批量粘贴、替换、表单视图三条路都走这里 ——
 * 类型校验（parseCell）、时区处理、主键定位仍是 commitEdit 那一套，
 * 不在这里另写第二份，否则粘贴进去的值提交时会对不上。
 */
function setCellValue(row: number, ci: number, text: string): boolean {
  const col = props.result.columns[ci]
  if (!col || !cellEditable(ci)) return false
  const isNew = isNewRow(row)
  const orig = isNew
    ? (newRows.value[newRowIndex(row)]?.cells[ci] ?? null)
    : (pageRows.value[row]?.[ci] ?? null)
  let value: Cell
  try {
    value = parseCell(col, text)
  } catch {
    return false
  }
  if (sameValue(value, orig)) {
    delete drafts.value[draftKey(row, ci)]
  } else {
    const write = tzValueFor(col, value)
    drafts.value[draftKey(row, ci)] =
      write === value
        ? { row, ci, column: col.name, value }
        : { row, ci, column: col.name, value, write }
  }
  if (isNew) {
    const nr = newRows.value[newRowIndex(row)]
    if (nr) {
      if (value === null) delete nr.cells[ci]
      else nr.cells[ci] = value
    }
  }
  return true
}

function replaceCurrent(): void {
  const m = matches.value[matchAt.value]
  if (!m || !canInlineEdit.value) return
  if (!setCellValue(m.row, m.ci, replaceText.value)) {
    findMsg.value = '这个值格式不对，没有替换'
    return
  }
  runFind(0)
}

function replaceAll(): void {
  if (!canInlineEdit.value) return
  let n = 0
  for (const m of [...matches.value]) {
    if (setCellValue(m.row, m.ci, replaceText.value)) n += 1
  }
  findMsg.value = `已替换 ${n} 处`
  runFind(0)
}

/** 拆一行 TSV / CSV：Excel 复制过来的字段带双引号，不能简单 split */
function splitPasteLine(line: string, sep: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"'
        i += 1
      } else {
        quoted = !quoted
      }
    } else if (ch === sep && !quoted) {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

/** 从选中格开始的矩形批量粘贴；行数不够就自动补新增行（跟 Navicat 一致） */
async function pasteMatrix(): Promise<void> {
  const text = await readClipboard()
  if (!text) return
  if (!canInlineEdit.value) {
    ElMessage.warning('当前结果不可编辑，不能批量粘贴')
    return
  }
  const lines = text.replace(/\r/g, '').split('\n')
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  if (!lines.length) return
  const sep = lines[0].includes('\t') ? '\t' : ','
  const matrix = lines.map((l) => splitPasteLine(l, sep))
  const start = sel.value ?? { row: 0, col: 0 }
  let row = start.row
  let ok = 0
  let fail = 0
  let added = 0
  for (let ri = 0; ri < matrix.length; ri += 1) {
    if (ri > 0) row = row >= 0 ? row + 1 : row - 1
    // 正数行超出当前页就转成新增行：第一条新增行是 -1
    if (row >= pageRows.value.length) row = -(newRows.value.length + 1)
    if (row < 0) {
      const need = -row - newRows.value.length
      for (let k = 0; k < need; k += 1) {
        newRows.value = [...newRows.value, { cells: {} }]
        added += 1
      }
    }
    for (let ci = 0; ci < matrix[ri].length; ci += 1) {
      const target = start.col + ci
      if (target >= props.result.columns.length) break
      if (setCellValue(row, target, matrix[ri][ci])) ok += 1
      else fail += 1
    }
  }
  ElMessage.success(
    `批量粘贴：${ok} 格${added ? `，新增 ${added} 行` : ''}${fail ? `，${fail} 格格式不对被跳过` : ''}`
  )
}

/** 按列类型给单元格一点颜色提示：数字蓝、日期紫、JSON 绿、几何橙 */
function typeClass(ci: number): string {
  const t = props.result.columns[ci]?.dataType || ''
  if (isGeomCol(ci)) return ' typ-geom'
  if (isBinaryCol(ci)) return ' typ-bin'
  if (isJsonCol(ci)) return ' typ-json'
  if (dateKind(ci)) return ' typ-date'
  if (NUM_TYPES.test(t)) return ' typ-num'
  return ''
}
</script>

<template>
  <div class="wrap">
    <!--
      查找条只在 Ctrl+F / Ctrl+H 时出现，不占常驻的一条工具条 ——
      结果区上面已经有列过滤、下面有数据操作条，再加一排"表格 / 表单 / 查找 /
      粘贴多行"的按钮条，网格就被压矮一行，而这四件事都有键盘快捷键。
    -->
    <div v-if="findOpen" class="findbar">
      <input
        ref="findInputEl"
        v-model="findText"
        class="fi"
        placeholder="查找…"
        @keyup.enter="findNext(1)"
        @input="runFind(1)"
      />
      <button class="fb" title="上一个" @click="findNext(-1)">‹</button>
      <button class="fb" title="下一个" @click="findNext(1)">›</button>
      <label class="fc"><input v-model="findCase" type="checkbox" /> 区分大小写</label>
      <template v-if="canInlineEdit">
        <input v-model="replaceText" class="fi repl" placeholder="替换为…" />
        <button class="fb wide" @click="replaceCurrent">替换</button>
        <button class="fb wide" @click="replaceAll">全部替换</button>
      </template>
      <span class="fmsg">{{ findMsg }}</span>
      <button class="fb" title="关闭" @click="findOpen = false">×</button>
    </div>

    <div
      ref="scroller"
      class="grid"
      tabindex="0"
      @scroll="onScroll"
      @keydown="onKeydown"
      @mouseover="onGridOver"
      @mouseleave="hideTip"
    >
      <div class="inner" :style="{ width: totalWidth + 'px' }">
        <!-- 表头 sticky：横向滚动时跟着走，纵向滚动时钉在顶部 -->
        <div class="hrow" :style="{ height: ROW_H + 'px' }">
          <!--
            行号列的列头：没有列名，点它是"全选 / 取消全选本页"。
            空着也能用，但空白的列头会让人以为这里是废位；给个落点标签，
            和 Ctrl+A 是同一个动作。
          -->
          <div
            class="hcell gutter"
            :class="{ on: allPicked }"
            :style="{ width: GUTTER_W + 'px' }"
            :title="allPicked ? '取消全选（Ctrl+A）' : '全选本页（Ctrl+A）'"
            @click="selectPage"
          >
            <span class="gnum">#</span>
          </div>
          <div
            v-for="(col, ci) in result.columns"
            :key="ci"
            class="hcell"
            :class="{
              sorted: sortIndex(col.name) >= 0,
              sortable: canSort(ci),
              resizing: resizing?.name === col.name
            }"
            :style="{ width: widths[ci] + 'px' }"
            :data-tip="
              col.name +
              (showType && col.dataType ? ' · ' + col.dataType : '') +
              (paging && !canSort(ci) ? ' · 这种类型不支持排序' : '')
            "
            @click="toggleSort(ci, $event)"
          >
            <span class="hname">{{ col.name }}</span>
            <!--
              多列排序时把次序也标出来：两个列头都挂着 ▲，光看箭头分不出谁是主序。
              只有一列时不加数字，免得表头多出个没信息量的 "1"。
            -->
            <span
              v-if="sortIndex(col.name) >= 0"
              class="hsort"
              :class="sortDirOf(col.name) ?? ''"
              :title="`第 ${sortIndex(col.name) + 1} 排序条件`"
            >
              <span v-if="sorts.length > 1" class="hord">{{ sortIndex(col.name) + 1 }}</span>
              {{ sortDirOf(col.name) === 'desc' ? '▼' : '▲' }}
            </span>
            <span v-if="showType" class="htype">{{ col.dataType }}</span>
            <!-- 拖这条边改列宽；双击回到自动宽度 -->
            <span
              class="hgrip"
              title="拖动改列宽，双击恢复自动宽度"
              @mousedown.stop.prevent="startResize($event, ci)"
              @dblclick.stop="resetWidth(ci)"
              @click.stop
            />
          </div>
        </div>

        <div class="body" :style="{ height: (total + newRows.length) * ROW_H + 'px' }">
          <div
            v-for="r in visible"
            :key="r.i"
            class="row"
            :class="{ odd: r.i % 2 === 1, pick: rowSel.has(r.i), del: delRows.has(r.i) }"
            :style="{ transform: `translateY(${r.i * ROW_H}px)`, height: ROW_H + 'px' }"
            @contextmenu="onCellContextMenu($event, r.i)"
          >
            <!--
              行号列：点它选中整行，拖着划过一片是连选，Shift 从锚点连选、Ctrl 加选。
              它 sticky 在左边，横向滚动时不会跟着数据跑掉。
            -->
            <div
              class="gutter"
              :class="{ on: rowSelected(r.i), del: delRows.has(r.i) }"
              :style="{ width: GUTTER_W + 'px' }"
              :title="
                delRows.has(r.i)
                  ? '已标记删除，点 ✓ 才写库；再点一次 − 取消'
                  : '点这里选中整行（Shift 连选 / Ctrl 加选 / 拖动划选）'
              "
              @mousedown="onGutterDown($event, r.i)"
              @mouseenter="onGutterEnter(r.i)"
            >
              {{ pageStart + r.i + 1 }}
            </div>
            <div
              v-for="(v, ci) in r.cells"
              :key="ci"
              class="cell"
              :data-ci="ci"
              :class="[
                typeClass(ci),
                {
                  match: matchSet.has(`${r.i}|${ci}`),
                  'match-on': !!curMatch && curMatch.row === r.i && curMatch.ci === ci,
                  null: v === null && !isEditing(r.i, ci),
                  num: typeof v === 'number',
                  on: isSel(r.i, ci),
                  editing: isEditing(r.i, ci),
                  dirty: !!r.dirty?.has(ci)
                }
              ]"
              :style="{ width: widths[ci] + 'px' }"
              @click="onCellClick($event, r.i, ci)"
              @dblclick.stop="onCellDblClick(r.i, ci)"
            >
              <template v-if="isEditing(r.i, ci)">
                <!-- 日期 / 时间列给选择器：手打 `2024-05-01 12:00:00` 太容易错 -->
                <DateField
                  v-if="dateKind(ci)"
                  :ref="(el) => setEditEl(el)"
                  class="cell-dtf"
                  :kind="dateKind(ci)!"
                  :model-value="editing?.text ?? ''"
                  @update:model-value="onDatePick"
                  @open="onDateOpen"
                  @enter="onDateEnter"
                  @esc="cancelEdit"
                  @blur.capture="onEditBlur"
                />
                <!-- 外键列挂候选列表：能直接打字筛选，也能点右边的箭头挑 -->
                <template v-else>
                  <input
                    :ref="(el) => setEditEl(el)"
                    class="cell-edit"
                    :class="{ 'has-fk': isFkCol(ci) }"
                    :value="editing?.text ?? ''"
                    :placeholder="fkLoading ? '加载候选值…' : isFkCol(ci) ? '可输入筛选，或点箭头挑' : '默认值'"
                    spellcheck="false"
                    @input="onEditInput"
                    @focus="onFkFocus"
                    @keydown.stop="onEditKey"
                    @blur="onEditBlur"
                  />
                  <button
                    v-if="isFkCol(ci)"
                    type="button"
                    class="fk-chev"
                    :class="{ open: fkOpen }"
                    title="挑一个候选值"
                    @mousedown.prevent
                    @click.stop="toggleFk"
                  />
                </template>
              </template>
              <template v-else>
                <span
                  v-if="isGeomCol(ci) && typeof v === 'string'"
                  class="hex"
                  title="响应里的几何值（EWKB 十六进制）；点一下看 WKT"
                  >{{ cellShown(v) }}</span
                >
                <template v-else>{{ cellShown(v) }}</template>
              </template>
            </div>
          </div>

          <!--
            新增行：和已有行走同一套渲染（编辑、脏格、详情都能用），
            区别只是行号取负、样式带一道左侧绿线，提示"这行还没写库"。
          -->
          <div
            v-for="nr in visibleNew"
            :key="'new' + nr.k"
            class="row fresh"
            :style="{ transform: `translateY(${(total + nr.k) * ROW_H}px)`, height: ROW_H + 'px' }"
          >
            <div
              class="gutter new"
              :class="{ on: rowSelected(nr.row) }"
              :style="{ width: GUTTER_W + 'px' }"
              title="新增行：填完点 ✓ 才写库（点行号可选中）"
              @mousedown="onGutterDown($event, nr.row)"
              @mouseenter="onGutterEnter(nr.row)"
            >
              +
            </div>
            <div
              v-for="(v, ci) in nr.cells"
              :key="ci"
              class="cell"
              :data-ci="ci"
              :class="{
                null: v === null && !isEditing(nr.row, ci),
                num: typeof v === 'number',
                on: isSel(nr.row, ci),
                editing: isEditing(nr.row, ci),
                dirty: !!nr.dirty?.has(ci)
              }"
              :style="{ width: widths[ci] + 'px' }"
              @click="onCellClick($event, nr.row, ci)"
              @dblclick.stop="onCellDblClick(nr.row, ci)"
            >
              <template v-if="isEditing(nr.row, ci)">
                <DateField
                  v-if="dateKind(ci)"
                  :ref="(el) => setEditEl(el)"
                  class="cell-dtf"
                  :kind="dateKind(ci)!"
                  :model-value="editing?.text ?? ''"
                  @update:model-value="onDatePick"
                  @open="onDateOpen"
                  @enter="onDateEnter"
                  @esc="cancelEdit"
                  @blur.capture="onEditBlur"
                />
                <template v-else>
                  <input
                    :ref="(el) => setEditEl(el)"
                    class="cell-edit"
                    :class="{ 'has-fk': isFkCol(ci) }"
                    :value="editing?.text ?? ''"
                    :placeholder="
                      fkLoading
                        ? '加载候选值…'
                        : isFkCol(ci)
                          ? '可输入筛选，或点箭头挑'
                          : '留空 = 用库里的默认值'
                    "
                    spellcheck="false"
                    @input="onEditInput"
                    @focus="onFkFocus"
                    @keydown.stop="onEditKey"
                    @blur="onEditBlur"
                  />
                  <button
                    v-if="isFkCol(ci)"
                    type="button"
                    class="fk-chev"
                    :class="{ open: fkOpen }"
                    title="挑一个候选值"
                    @mousedown.prevent
                    @click.stop="toggleFk"
                  />
                </template>
              </template>
              <template v-else>{{ v === null ? '' : v }}</template>
            </div>
          </div>

          <!--
            外键候选浮层。整个表格共用一份（同一时刻只有一格在编辑）。
            挂到 body：表格容器自己有 overflow，留在原地会被裁掉一截；
            fixed 定位 + 自己跟滚动，位置在 placeFk() 里算。
          -->
          <Teleport to="body">
            <div v-if="fkOpen" ref="fkPop" class="fk-pop" :style="fkPopStyle">
              <button
                v-for="(v, i) in fkList"
                :key="v + '#' + i"
                type="button"
                class="fk-item"
                :class="{ on: i === fkCursor }"
                :title="v"
                @mouseenter="fkCursor = i"
                @mousedown.prevent
                @click="pickFk(v)"
              >
                {{ v }}
              </button>
              <div v-if="!fkList.length" class="fk-empty">
                {{ fkLoading ? '加载候选值…' : fkQuery ? '没有匹配的候选值' : '这张表没有可选值' }}
              </div>
            </div>
          </Teleport>
        </div>
      </div>
    </div>

    <!--
      单元格详情：单击摊开看，双击进编辑之后这块跟着变成可编辑。
      长文本、JSON 这类值在 26px 的行里根本没法改，编辑面就得放这儿。
    -->
    <div v-if="detail" class="detail">
      <div class="detail-head">
        <span class="detail-name">{{ detail.col }}</span>
        <span v-if="detail.type" class="detail-type">{{ detail.type }}</span>
        <span v-if="detailEditing" class="detail-hint on">编辑中</span>
        <span v-else-if="detailDirty" class="detail-hint dirty">已改，待提交</span>
        <span v-else-if="detail.canEdit" class="detail-hint">双击编辑</span>
        <button class="detail-close" title="关闭" @click="detail = null">
          <UiIcon name="close" />
        </button>
      </div>

      <div class="detail-body">
        <!--
          二进制列：左边两个按钮、右边一句"这一格现在是什么"。
          字节没法打字，所以这里不给输入框 —— 导入的字节同样先放草稿，点 ✓ 才写库。
        -->
        <div v-if="detailBinary" class="detail-bin">
          <div class="bin-side">
            <button
              v-if="canInlineEdit"
              class="bin-btn"
              title="选一个本地文件，把它的字节读进这一格（点 ✓ 才写库）"
              @click="importBinary"
            >
              导入文件
            </button>
            <button
              class="bin-btn"
              :disabled="binState?.text === 'NULL'"
              title="把这一格的字节存成文件；NULL 没有内容可导"
              @click="exportBinary"
            >
              导出文件
            </button>
          </div>
          <div class="bin-info">
            <div class="bin-line">{{ binState?.text }}</div>
            <div class="bin-sub">
              {{
                binState?.staged
                  ? `来自 ${binState.name}（${sizeText(binState.bytes)}），点 ✓ 写入库`
                  : '这是库里原来的内容'
              }}
            </div>
          </div>
        </div>
        <!-- 日期 / 时间列给选择器，编辑框和格子里那份共用 editing.text -->
        <DateField
          v-else-if="detailEditing && detailDateKind"
          ref="detailEditEl"
          class="detail-dtf"
          :kind="detailDateKind"
          :model-value="editing?.text ?? ''"
          @update:model-value="onDatePick"
          @open="onDateOpen"
          @enter="onDateEnter"
          @esc="cancelEdit"
          @blur.capture="onDetailBlur"
        />
        <!-- 外键列：可输入筛选，候选来自被引用的那张表（浮层和格子里共用） -->
        <input
          v-else-if="detailEditing && detailFk"
          ref="detailEditEl"
          class="detail-input"
          :value="editing?.text ?? ''"
          :placeholder="fkLoading ? '加载候选值…' : '可输入筛选，或从列表里挑'"
          spellcheck="false"
          @input="onEditInput"
          @focus="onFkFocus"
          @keydown.stop="onDetailKey"
          @mousedown="onDetailDown"
          @blur="onDetailBlur"
        />
        <!--
          JSON 列编辑态：跟只读态同一套 CodeMirror（高亮 / 行号 / 折叠 / 括号匹配）。
          组件内部显示 pretty 文本，emit 出来的却是紧凑原文 —— 写库和脏判断看到的
          还是原来的字节，不会因为缩进被判成"改过"。
        -->
        <JsonPreview
          v-else-if="detailEditing && detailJson"
          ref="detailEditEl"
          :value="editing?.text ?? ''"
          :dark="store.theme === 'dark'"
          :font-size="store.config.settings.fontSize"
          editable
          @update:value="onJsonInput"
          @cancel="cancelEdit"
          @commit="void commitEdit()"
          @blur="onDetailBlur"
        />
        <!-- 其他列的编辑态：和格子里那个 input 共用 editing.text，内容始终一份 -->
        <textarea
          v-else-if="detailEditing"
          ref="detailEditEl"
          class="detail-edit"
          :value="editing?.text ?? ''"
          placeholder="留空即写入 NULL"
          spellcheck="false"
          @input="onEditInput"
          @keydown.stop="onDetailKey"
          @mousedown="onDetailDown"
          @blur="onDetailBlur"
        />
        <!-- JSON 列查看态：CodeMirror 只读，词法级重排不丢数字精度 -->
        <JsonPreview
          v-else-if="detailJson"
          :value="detailJsonText"
          :dark="store.theme === 'dark'"
          :font-size="store.config.settings.fontSize"
        />
        <div
          v-else
          class="detail-value"
          :class="{ dim: detail.loading, wkt: detail.geom && !detail.loading }"
          data-ctx-text
        >
          <template v-if="wktChunks">
            <p v-for="(chunk, i) in wktChunks" :key="i" class="wkt-chunk">{{ chunk }}</p>
          </template>
          <template v-else>{{ detailValue }}</template>
        </div>
      </div>

      <div v-if="detailEditing" class="detail-foot" :class="{ bad: !!editing?.error }">
        {{
          editing?.error ||
          (detailDateKind || detailFk
            ? '选好之后点别处收进草稿 · Esc 取消'
            : 'Enter 换行 · Ctrl+Enter 或点别处收进草稿 · Esc 取消')
        }}
      </div>
      <div
        v-else-if="detailNote"
        class="detail-note"
        :class="{ bad: !!detail.error, info: !detail.error }"
      >
        {{ detailNote }}
      </div>
    </div>

    <!--
      数据操作条：+ 新增 / − 删除 / × 撤销 / ✓ 提交 / ↺ 刷新。
      位置和顺序都照 Navicat：紧贴数据下方、左起第一排，手的动线最短。
      只在能编辑的关系上出现 —— 手写 SQL 的结果集底下不该有"新增一行"这种按钮。
    -->
    <div v-if="canInlineEdit" class="tools">
      <button
        class="tbtn"
        title="新增一行（挂在末尾，填完点 ✓ 才写库）"
        :disabled="savingDrafts"
        @click="addRow"
      >
        <UiIcon name="plus" />
      </button>
      <button
        class="tbtn"
        title="删除选中的行（先在左侧点行号选中；标记后点 ✓ 才写库）"
        :disabled="!canDeleteRow || savingDrafts"
        @click="deleteSelected"
      >
        <UiIcon name="minus" />
      </button>

      <span class="tsep" />

      <button
        class="tbtn"
        title="撤销未提交的改动（正在编辑的格子、改的、删的、新增的一起丢）"
        :disabled="!canDiscard || savingDrafts"
        @click="discardAll"
      >
        <UiIcon name="undo" />
      </button>
      <button
        class="tbtn ok"
        :class="{ on: pendingCount > 0 || editDirty }"
        title="一个事务写进数据库（Ctrl+S）"
        :disabled="!canCommit || savingDrafts"
        @click="commitChanges"
      >
        <UiIcon name="check" />
      </button>
      <button
        class="tbtn"
        title="重新读取这一页"
        :disabled="savingDrafts"
        @click="reloadPage"
      >
        <UiIcon name="refresh" />
      </button>

      <span v-if="hasPending" class="tcount" :class="{ warn: pendingCount > 0 }">
        {{ savingDrafts ? '提交中…' : pendingText }}
      </span>
    </div>

    <!-- 页脚：行数 / 翻页 / 每页条数 -->
    <div class="pager">
      <span class="pinfo">
        <!-- 截断只放在悬停提示里，不在页脚多挂一个红标签 -->
        <span
          class="pnum"
          :title="result.truncated ? '这条命令返回的内容太长，只显示了一部分' : undefined"
        >{{ rangeText }}</span>
        <!--
          Navicat 把"选了多少行"放在状态栏上，这里就放在同一行位置：
          行号列上的选中没有别的读数，删了 11 行之前得先能确认"确实是 11 行"。
        -->
        <span v-if="pickedCount" class="ppick" title="右键可以对选中的行批量操作">
          已选 {{ pickedCount }} 行
        </span>
      </span>

      <!--
        页脚中间的空白区显示这条结果真正发给数据库的 SQL。
        过滤 / 排序 / 翻页都会重查，statement 跟着结果一起换，这里自然就更新了。
        单行放不下就省略号截断，title 给完整原文（native tooltip）；
        右键复制整条（复制的是带换行的原文，不是显示用的单行压缩版）。
      -->
      <div v-if="sqlText" class="psql" :title="sqlFull" @contextmenu="onSqlContextMenu">
        <span class="psql-tag">SQL</span>
        <code class="psql-text">{{ sqlText }}</code>
      </div>

      <div class="pctl">
        <button class="pbtn" :disabled="curPage <= 0" title="第一页" @click="goPage(0)">
          <UiIcon name="caret-first" :size="14" />
        </button>
        <button class="pbtn" :disabled="curPage <= 0" title="上一页" @click="goPage(curPage - 1)">
          <UiIcon name="caret-left" :size="14" />
        </button>
        <span class="pageinfo">{{ curPage + 1 }} / {{ pageCount }}</span>
        <button
          class="pbtn"
          :disabled="curPage >= pageCount - 1"
          title="下一页"
          @click="goPage(curPage + 1)"
        >
          <UiIcon name="caret-right" :size="14" />
        </button>
        <button
          class="pbtn"
          :disabled="curPage >= pageCount - 1"
          title="最后一页"
          @click="goPage(pageCount - 1)"
        >
          <UiIcon name="caret-last" :size="14" />
        </button>

        <SelectBox
          class="psel"
          variant="mini"
          :model-value="curSize"
          :options="sizeOptions.map((n) => ({ value: n, label: n ? String(n) : '全部' }))"
          :min-width="64"
          title="每页条数"
          @update:model-value="onSizeChange(Number($event))"
        />
        <span class="punit">条/页</span>
      </div>
    </div>

    <!-- 溢出提示。挂到 body 上：表格自己有 overflow，留在原地会被裁掉一条边 -->
    <Teleport to="body">
      <div
        v-if="tip"
        ref="tipBox"
        class="rg-tip"
        :class="{ ready: tip.ready, clipped: tip.hint, above: tip.above }"
        :style="{ left: tip.x + 'px', top: tip.y + 'px', '--tip-arrow': tip.arrow + 'px' }"
      >
        <div class="rg-tip-text">{{ tip.text }}</div>
        <div v-if="tip.hint" class="rg-tip-hint">列名太长，拖一下列宽分隔线能看全</div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.wrap {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.grid {
  /*
   * 单元格网格线。
   *
   * 不直接用 --border-soft：浅色下它是 #e6ebf2，白底上基本看不到，表格像只有
   * 一列列文字在飘；也不写死 --border，暗色下 #252c39 跟行底 #161a23 的对比
   * 同样偏弱。改用文字色稀释 —— 深浅两套主题各自动算出一条"刚好能看清"的线，
   * 不用为表格再维护一对颜色变量。
   */
  --grid-line: color-mix(in srgb, var(--text) 18%, transparent);
  flex: 1;
  min-height: 0;
  overflow: auto;
  outline: none;
  font-size: 12px;
  /* 表格里必须能选文字（复制值出去），但整块不放开，否则拖动滚动条会选中一片 */
  -webkit-user-select: none;
  user-select: none;
}
.inner {
  position: relative;
  min-width: 100%;
}

.hrow {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
}
.hcell {
  position: relative;
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 0 8px;
  line-height: 26px;
  border-right: 1px solid var(--grid-line);
  flex: 0 0 auto;
  overflow: hidden;
  white-space: nowrap;
}
/* 能排序的列头才给手型。空间字段 / json 这些点了也只会报错，干脆不给信号 */
.hcell.sortable {
  cursor: pointer;
}.hcell.sortable:hover {
  background: var(--bg-hover);
}
.hcell.sorted {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}
.hcell.resizing {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}
.hcell.sorted .hname {
  color: var(--accent);
}
.hsort {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: baseline;
  gap: 1px;
  color: var(--accent);
  font-size: 8px;
  line-height: 1;
  /* baseline 对齐会把小三角顶到字顶上去，往下压一点让它贴着列名中线 */
  transform: translateY(-1px);
}
/* 多列排序时的次序数字：比三角还小一号，别把 10px 的列头挤满 */
.hsort .hord {
  font-size: 8px;
  opacity: 0.75;
}

/**
 * 列宽把手。
 *
 * 只有 5px 宽、压在格子右边界内侧：放在外面（right: -3px）会给 .grid 多出
 * 几个像素的横向滚动条 —— 绝对定位的子元素也算进滚动区。
 */
.hgrip {
  position: absolute;
  top: 0;
  right: 0;
  width: 6px;
  height: 100%;
  cursor: col-resize;
  z-index: 4;
}
.hgrip::after {
  content: '';
  position: absolute;
  top: 4px;
  bottom: 4px;
  left: 2px;
  width: 1px;
  background: var(--text);
  opacity: 0;
  transition: opacity 0.1s;
}
.hcell:hover .hgrip::after {
  opacity: 0.22;
}
.hgrip:hover::after {
  opacity: 0.65;
  background: var(--accent);
}
.hname {
  color: var(--text);
  font-weight: 600;
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  /* flex 子项默认 min-width:auto，会拒绝缩到内容以下 —— 不写这行省略号根本不出现，
     列名太长时是硬切，右边一半字的笔画直接被削平 */
  min-width: 0;
}
.htype {
  margin-left: auto;
  color: var(--text-faint);
  font-size: 10px;
  font-family: var(--font-mono);
  flex: 0 0 auto;
}

.body {
  position: relative;
}
.row {
  position: absolute;
  top: 0;
  left: 0;
  display: flex;
  will-change: transform;
}
.row.odd {
  background: rgba(127, 127, 127, 0.035);
}
.row:hover {
  background: var(--bg-hover);
}

.cell {
  position: relative;
  padding: 0 8px;
  line-height: 26px;
  border-right: 1px solid var(--grid-line);
  border-bottom: 1px solid var(--grid-line);
  flex: 0 0 auto;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 11.5px;
  cursor: default;
}
/*
 * 数字格也左对齐。
 *
 * 原来是右对齐（Excel 的习惯），但结果表里一列通常混着数字、被转成字符串的
 * 编号、NULL —— 右对齐时同一列里每个值的起笔位置都不一样，竖着扫下来眼睛
 * 得来回跳。统一左对齐，列边界是唯一参照，扫读更稳。
 *
 * tabular-nums 留着：等宽数字在「1」和「8」混排时宽度才一致，左对齐下
 * 一行行数字的位数也对得齐。
 */
/* 按列类型着色：数字蓝、日期紫、JSON 绿、几何橙、二进制灰。
   放在 .cell.null 之前，NULL 的斜体灰才能盖住类型色 —— 没值和"值是这个类型"是两回事。 */
/* 查找命中：淡黄底，当前一处再加一圈描边，翻页后一眼能看见停在哪 */
.cell.match {
  background: color-mix(in srgb, #ffc233 16%, transparent);
}
.cell.match-on {
  background: color-mix(in srgb, #ff9f0a 32%, transparent);
  box-shadow: inset 0 0 0 1px #d99a00;
}
.cell.typ-num {
  color: #2f7fb5;
}
.cell.typ-date {
  color: #9062bd;
}
.cell.typ-json {
  color: #2e9c7a;
}
.cell.typ-geom {
  color: #b8792f;
}
.cell.typ-bin {
  color: var(--text-dim);
}
.cell.num {
  font-variant-numeric: tabular-nums;
}
/*
 * 几何值在格子里是 EWKB 十六进制 —— 一大串 0100…，跟相邻的编码、时间戳
 * 挤在一起很难分清哪一格是几何。压暗一档 + 悬停提亮，让它看着"是数据，但不是重点"。
 * 点开这一格的预览才是 WKT。
 */
.cell .hex {
  color: var(--text-dim);
}
.cell:hover .hex {
  color: var(--text);
}

.cell.null {
  color: var(--null);
  font-style: italic;
  font-family: var(--font-ui);
}
/* 编辑态：内描边比外框好，不会把相邻格子挤动 1px */
.cell.editing {
  padding: 0;
  background: var(--bg-elev);
  box-shadow: inset 0 0 0 1px var(--accent);
  overflow: visible;
}
.cell-edit {
  display: block;
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  padding: 0 7px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 24px;
}
.cell-edit::placeholder {
  color: var(--text-faint);
  font-style: italic;
}
/* 外键格右边要让出箭头的位置，否则长值会压在箭头上 */
.cell-edit.has-fk {
  padding-right: 18px;
}
/* 外键格的候选开关：用的是 SelectBox 收起态那枚 --chevron，两处看着是同一个控件 */
.fk-chev {
  position: absolute;
  top: 50%;
  right: 2px;
  width: 15px;
  height: 18px;
  margin-top: -9px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  cursor: pointer;
}
.fk-chev::before {
  content: '';
  position: absolute;
  inset: 0;
  margin: auto;
  width: 8px;
  height: 5px;
  background-image: var(--chevron);
  background-repeat: no-repeat;
  background-position: center;
  background-size: 8px 5px;
  opacity: 0.8;
}
.fk-chev:hover,
.fk-chev.open {
  background: var(--bg-hover);
}
.fk-chev:hover::before,
.fk-chev.open::before {
  opacity: 1;
}
/*
 * 候选浮层：视觉照抄 SelectBox 的 .sb-pop —— 同一套描边、圆角、底色、
 * 阴影和项高，两项并排出现时不会像两个不同的控件。
 */
.fk-pop {
  position: fixed;
  z-index: 3200;
  max-height: 288px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
}
.fk-item {
  display: block;
  width: 100%;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
  line-height: 24px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
/* 高亮 = "回车会选中这个"，和 SelectBox 里悬停/选中的两种底色分工一致 */
.fk-item:hover {
  background: var(--bg-hover);
}
.fk-item.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 500;
}
.fk-empty {
  padding: 6px 8px;
  color: var(--text-faint);
  font-size: 11.5px;
}
/* 改过但还没提交的格子：淡橙底 + 左边一道橙线 —— 和"选中"（蓝框）是两件事 */
.cell.dirty {
  background: color-mix(in srgb, var(--warn) 13%, transparent);
  box-shadow: inset 2px 0 0 var(--warn);
}
.cell.on {
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 1px var(--accent);
  color: var(--text);
}
/* ---------------------------------------------------------- 分页页脚 */
.pager {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 30px;
  padding: 0 8px 0 10px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
  font-size: 11.5px;
  color: var(--text-dim);
  -webkit-user-select: none;
  user-select: none;
}
.pinfo {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none; /* 空间不足时优先压缩中间的 SQL，左侧读数/提示不被截断 */
  min-width: 0;
  overflow: hidden;
}
.pnum {
  font-family: var(--font-mono);  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
}
/* Navicat 状态栏那句「11 rows selected」—— 批量删除之前得能确认选了几行 */
.ppick {
  color: var(--accent);
  font-family: var(--font-ui);
  white-space: nowrap;
}
/* 页脚中间那条 SQL：吃掉中间空白，超长省略号截断，完整原文在 title。
   无边框无底色，直接落在页脚背景上，不抢视线、不遮挡两侧内容。 */
.psql {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  padding: 0;
  color: var(--text-faint);
  overflow: hidden;
  cursor: text;
  /* 页脚整体禁选，这一块要能拖选 + 右键复制 */
  -webkit-user-select: text;
  user-select: text;
}
.psql-tag {
  flex: none;
  padding: 0 4px;
  border-radius: 3px;
  cursor: default;
  background: var(--accent);
  color: var(--bg-elev);
  font-family: var(--font-ui);
  font-size: 9px;
  font-weight: 600;
  line-height: 15px;
  letter-spacing: 0.5px;
}
.psql-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 15px;
  color: var(--text-dim);
}
.pctl {
  margin-left: 10px;
  display: flex;
  align-items: center;
  gap: 3px;
  flex: none;
}
.pbtn {
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text-dim);
  /* 以前四个箭头是「« ‹ › »」字符：字号 12 时笔画只剩一像素，
     抗锯齿摊成灰边，和左边工具栏里 1.5 描边的 svg 图标不是一个重量；
     « » 还会因为字宽不同把四个按钮的图标挤到不同位置。
     改用和资源树展开三角同源的 svg，四个键都是 14×14、居中 */
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
/* 图标按钮点完不留系统焦点框：20px 的按钮套一圈强调色像"坏了"，状态由 hover/禁用表达 */
.pbtn:focus,
.pbtn:focus-visible,
.tbtn:focus,
.tbtn:focus-visible {
  outline: none;
}
.pbtn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
  border-color: var(--accent);
}
.pbtn:disabled {
  opacity: 0.35;
  cursor: default;
}
.pageinfo {
  min-width: 42px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
}
/*
 * 页脚那个「每页条数」下拉是自绘的 SelectBox：
 * 原生 select 展开后选中项是系统蓝，和应用里的淡青选中态对不上。
 * 尺寸（20px / 11px）由 variant="mini" 给，这里只剩间距。
 */
.psel {
  margin-left: 4px;
}
.punit {
  font-size: 10.5px;
  color: var(--text-faint);
  white-space: nowrap;
}

/* ------------------------------------------------- 行选中的底色 */
/*
 * 只上底色、不加描边：选中三十行时每格各描一圈边会糊成一片网格，
 * 反而看不出"被选中"这件事。单格光标（.cell.on）才需要那圈边。
 */
.row.pick .cell {
  /*
   * 比 --accent-soft（10%）再重一档：单格选中靠一圈描边就够，一整片行选中
   * 只给 10% 的话在白底上几乎看不出来，Navicat 那种"明显的块"就丢了。
   */
  background: color-mix(in srgb, var(--accent) 17%, transparent);
}
/* 行号列再重一档：一眼能数清选了哪几行，也压住横向滚过来的数据 */
.row.pick .gutter {
  background: color-mix(in srgb, var(--accent) 26%, var(--bg-panel));
  color: var(--accent);
  font-weight: 600;
}

/* ------------------------------------------------- 单元格详情（单击看 / 双击改） */
.detail {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
}
.detail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-soft);
}
.detail-name {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.detail-type {
  font-size: 10.5px;
  font-family: var(--font-mono);
  color: var(--text-faint);
}
/*
 * 右上角那枚小标签三种状态：能改（双击编辑）/ 正在改（编辑中）/ 改完没提交。
 *
 * 三种颜色对应三种含义，别合成一句 —— 用户看着格子上的橙线，得能一眼在面板上
 * 找到"这格是改过的、还没写库"。
 */
.detail-hint {
  font-size: 10.5px;
  padding: 0 5px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent);
  white-space: nowrap;
}
.detail-hint.on {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
  font-weight: 600;
}
.detail-hint.dirty {
  background: color-mix(in srgb, var(--warn) 15%, transparent);
  color: var(--warn);
}
.detail-close {
  /* 关闭按钮贴着右上角：这一行现在没有别的右侧按钮，自己吃掉全部剩余空间 */
  margin-left: auto;
  width: 20px;
  height: 20px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
}
.detail-close:hover {
  background: var(--bg-hover);
  color: var(--text);
}
/*
 * 显示区和编辑区共用一个盒子：
 * 只读时按内容撑高（短值不该占掉半屏），进编辑态固定 132px 给长文本 / JSON 留地方。
 */
.detail-body {
  display: flex;
  min-height: 34px;
  max-height: 40vh;
  /* 窗口很矮时 40vh 会小于编辑框的 132px，裁掉而不是顶出去把页脚挤没 */
  overflow: hidden;
}
/* 双击没能进编辑时说明原因，别让人对着"没反应"瞎猜 */
.detail-note.bad {
  color: var(--danger);
}
/* 普通提示（"双击可编辑 / 正在读表结构"）用灰字，只有报错才用警告色 */
.detail-note.info {
  color: var(--text-faint);
}

.detail-note {
  flex: 0 0 auto;
  padding: 6px 10px;
  border-top: 1px solid var(--border-soft);
  color: var(--warn, #d9a441);
  font-family: var(--font-ui);
  font-size: 11px;
}
/* 编辑态的按键说明：比 note 轻，它只是提醒，不是警告 */
.detail-foot {
  flex: 0 0 auto;
  padding: 5px 10px;
  border-top: 1px solid var(--border-soft);
  color: var(--text-faint);
  font-family: var(--font-ui);
  font-size: 10.5px;
}
/* 类型不对（数值列填了字母之类）时这一行改说错误原文 —— 否则只是"保存不上"，
   用户不知道该改哪儿 */
.detail-foot.bad {
  color: var(--warn);
}
.detail-value.dim {
  color: var(--text-faint);
  font-family: var(--font-ui);
}
/* 取回来的是几万点的坐标：等宽 + 折行，别撑出横向滚动条 */
.detail-value.wkt {
  color: var(--text);
}
/*
 * 几何全文切成的块。
 *
 * `content-visibility:auto` = 屏幕外的块不排版（4.2 MB 全文从 1.7 s 降到 15 ms）；
 * `contain-intrinsic-size:auto 1160px` 是给滚动条用的估高 —— 1160px 约等于
 * 8192 字符在默认宽度下折出来的高度，`auto` 记下每块排版后的真实高度，
 * 滚动到哪儿就把哪儿的估高纠正过来，总高偏差只有几个百分点。
 */
.wkt-chunk {
  margin: 0;
  content-visibility: auto;
  contain-intrinsic-size: auto 1160px;
}

.detail-value {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 10px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-all;
  /* 详情区的意义就是让人选中复制，这里必须放开选择 */
  -webkit-user-select: text;
  user-select: text;
}
/*
 * 详情里的编辑框。
 *
 * 用 textarea 而不是 input：这块存在的理由就是长文本 / 带换行的 JSON，
 * 单行输入框在这儿等于没有。高度写死，进编辑态时面板不会因为内容长短跳来跳去。
 */
.detail-edit {
  flex: 1;
  min-height: 0;
  height: 132px;
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  padding: 8px 10px;
  border: none;
  border-radius: 0;
  outline: none;
  resize: none;
  /* 内描边不挤动布局：面板本身是贴边的，用外面板底色 + accent 边区分编辑态 */
  background: var(--bg-elev);
  box-shadow: inset 0 0 0 1px var(--accent-line);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  -webkit-user-select: text;
  user-select: text;
}
.detail-edit:focus {
  box-shadow: inset 0 0 0 1px var(--accent);
}
.detail-edit::placeholder {
  color: var(--text-faint);
  font-style: italic;
}

/* 日期 / 外键用的单行控件：和 textarea 同一块位置、同一套描边，只是高度不用撑满 */
.detail-input {
  flex: 1;
  height: 34px;
  box-sizing: border-box;
  margin: 0;
  padding: 0 10px;
  border: none;
  border-radius: 0;
  outline: none;
  background: var(--bg-elev);
  box-shadow: inset 0 0 0 1px var(--accent-line);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12px;
}
.detail-input:focus {
  box-shadow: inset 0 0 0 1px var(--accent);
}
.detail-input::placeholder {
  color: var(--text-faint);
  font-style: italic;
}

/*
 * 二进制列那一块：左边按钮竖着排（导入 / 导出），右边是"这一格现在是什么"。
 *
 * 按钮放左边是照用户的要求：眼睛先看到能做什么，再看内容摘要；
 * 而且换成了不同宽度的文件时，右边那行文字变长不会把按钮挤跑。
 */
.detail-bin {
  display: flex;
  flex: 1;
  gap: 10px;
  min-height: 0;
  padding: 8px 10px;
  background: var(--bg-elev);
  box-shadow: inset 0 0 0 1px var(--border-soft);
}
.bin-side {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 4px;
}
.bin-btn {
  padding: 3px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text-dim);
  font-family: var(--font-ui);
  font-size: 11px;
  cursor: pointer;
}
.bin-btn:hover:not(:disabled) {
  color: var(--accent);
  border-color: var(--accent);
}
.bin-btn:disabled {
  color: var(--text-faint);
  cursor: default;
}
.bin-info {
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
.bin-line {
  /* 十六进制摘要不进滚动区：一行展示，长了就截断，全文在导出后的文件里 */
  overflow: hidden;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.bin-sub {
  margin-top: 2px;
  color: var(--text-faint);
  font-family: var(--font-ui);
  font-size: 10.5px;
}

/* 单元格溢出提示。
   颜色全部走主题变量，暗色是「比面板亮一档的浮层」，亮色是「白底 + 细边 + 淡阴影」，
   两边都不是硬编码，切换主题不用动这里。 */
.rg-tip {
  position: fixed;
  z-index: 3000;
  /* 定宽上限 + 定高上限：极长的 JSON / 宽表整行不至于把气泡拉到窗外 */
  max-width: min(440px, 90vw);
  max-height: min(58vh, 400px);
  display: flex;
  flex-direction: column;
  /* 边框色单独提一个变量：暗色下这根线要比 --border 更亮（见文件末尾全局块），
     小三角得跟着一起亮，不然会出现"框有线、箭头没线"的断口 */
  --tip-edge: var(--border);
  padding: 7px 9px;
  border: 1px solid var(--tip-edge);
  border-radius: 6px;
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.55;
  /* 不许挡鼠标：一旦能 hover，指针扫过表格边缘时会戳进气泡导致来回闪 */
  pointer-events: none;
  opacity: 0;
  transition: opacity 90ms ease-out;
}
/*
 * 小三角：跟 Element Plus 的气泡一样，是个旋转 45° 的正方形，
 * 只画朝外的两条边，压在气泡边缘上，看起来就是指着一个方向。
 * 横向位置由 placeTip() 算出来（对准格子中心），贴在左角的箭头会指错地方。
 */
.rg-tip::before {
  content: '';
  position: absolute;
  left: var(--tip-arrow, 16px);
  top: -5px;
  width: 8px;
  height: 8px;
  margin-left: -4px;
  background: var(--bg-elev);
  border-left: 1px solid var(--tip-edge);
  border-top: 1px solid var(--tip-edge);
  transform: rotate(45deg);
}
/* 气泡被顶到格子上方时，箭头翻到下缘 */
.rg-tip.above::before {
  top: auto;
  bottom: -5px;
  border-left: none;
  border-top: none;
  border-right: 1px solid var(--tip-edge);
  border-bottom: 1px solid var(--tip-edge);
}
/* 暗色下 --border(#252c39) 和气泡底色 #232936 几乎同色，浮层边界全靠阴影撑着。
   提亮这一根线（见文件末尾的全局块），不改全局变量 —— 只有气泡需要这么强的边。 */
.rg-tip.ready {
  opacity: 1;
}
/* 文本区是唯一允许被压扁的部分：hint 行必须留在外面，否则撞上限时会被一起裁掉 */
.rg-tip-text {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  /* 换行保留（JSON / 带 \n 的文本原样看），但不许撑破 max-width */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
/* 被裁掉时最后一行渐隐，暗示下面还有内容 */
.rg-tip.clipped .rg-tip-text {
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
}
.rg-tip-hint {
  flex: 0 0 auto;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--border-soft);
  color: var(--text-faint);
  font-family: var(--font-ui);
  font-size: 11px;
}

/* ------------------------------------------------------------ 行号列（Navicat 那一列） */

/*
 * 行号列要 sticky 在左边：横向滚动时它不动，否则滚到第 8 列就不知道自己在第几行。
 *
 * 为什么必须带 z-index：行里的兄弟格子是后画的，同为 position:static 的它们
 * 会盖在 sticky 元素上面 —— 不抬 z-index，行号会被左边滚过来的数据压住。
 * 表头那格要再高一层，压在数据行的行号之上（.hrow 自己是 z-index:3）。
 */
.hcell.gutter,
.gutter {
  position: sticky;
  left: 0;
  z-index: 2;
  flex: 0 0 auto;
  padding: 0 6px;
  border-right: 1px solid var(--border);
  /* 行间横线要和数据格接上：行号列少一条线，整张表会像缺了一角 */
  border-bottom: 1px solid var(--grid-line);
  /* 和数据格同一条基线：.cell 是 26px 行高，这里不写的话数字会贴到格子顶上，
     看上去像是"行号整体比数据高半行" */
  line-height: 26px;
  text-align: right;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  color: var(--text-faint);
  /* 必须不透明：半透明的底色盖不住从下面滚过去的数据 */
  background: var(--bg-panel);
  cursor: pointer;
  -webkit-user-select: none;
  user-select: none;
}
.hcell.gutter {
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  border-bottom: none;
  background: var(--bg-elev);
  cursor: pointer;
}
.hcell.gutter:hover {
  background: var(--bg-hover);
  color: var(--text-dim);
}
.gutter:hover {
  color: var(--text);
  background: var(--bg-hover);
}
/* 整行选中 / 全选：行号格跟着亮，用户能看出"这一行是选中的那行" */
.gutter.on,
.hcell.gutter.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
/* 新增行的行号位置放一个 +：一眼看出这行是"还没写库的新行" */
.gutter.new {
  color: var(--ok, #3fa66a);
  font-size: 12px;
  font-weight: 600;
}
.gnum {
  font-size: 10px;
  letter-spacing: 0;
}
/* 标记待删除的行：整行褪色 + 删除线，跟"改过"（橙色）区分开 */
.row.del .cell {
  color: var(--text-faint);
  text-decoration: line-through;
  text-decoration-color: color-mix(in srgb, var(--danger) 60%, transparent);
}
.row.del .gutter {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, var(--bg-panel));
}
/* 新增行：左侧一道绿线，和"改过"的橙线、"待删"的红字互不干扰 */
.row.fresh {
  background: color-mix(in srgb, var(--ok, #3fa66a) 6%, transparent);
}
.row.fresh .gutter {
  box-shadow: inset 2px 0 0 var(--ok, #3fa66a);
}

/* ---------------------------------------------------------------- 数据操作条 */

/*
 * Navicat 的那一排按钮（+ − × ✓ ↺）放在数据正下方，而不是塞进页脚：
 * 它作用的对象是"上面那张表"，夹在行数和分页之间会读成"页面级操作"。
 */
.tools {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  /* 图标按钮挨太近（原来 2px）很容易一点就带上旁边那个 —— 删除 / 提交挨着
     尤其危险。拉开到 8px，按钮本身也放大 2px，误点成本高一点。 */
  gap: 8px;
  height: 30px;
  padding: 0 8px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
  -webkit-user-select: none;
  user-select: none;
}
.tbtn {
  width: 24px;
  height: 24px;
  padding: 0;
  display: grid;
  place-items: center;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--icon-muted);
  cursor: pointer;
}
.tbtn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}
.tbtn:disabled {
  opacity: 0.4;
  cursor: default;
}
/* ✓ 是唯一会写库的按钮：有改动时给一层淡青底，扫一眼就知道"现在可以提交了" */
.tbtn.ok.on {
  color: var(--accent);
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.tbtn.ok.on:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
.tsep {
  width: 1px;
  height: 14px;
  /* gap 已经给了 8px，分隔线两侧各再留 2px，视觉上才是一组而非一列 */
  margin: 0 2px;
  background: var(--border);
}
.tcount {
  margin-left: 6px;
  font-size: 11px;
  color: var(--text-faint);
  white-space: nowrap;
}
.tcount.warn {
  color: var(--warn);
}

/* ------------------------------------------------ 查找 */
/* 原先这里还有一条常驻的"表格 / 表单 / 查找 / 粘贴多行"视图条（.viewbar + .vb），
   连同它的表单视图一起删掉了：四件事都有快捷键，那条工具条只是把网格压矮一行。 */
.findbar {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 6px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
  flex: 0 0 auto;
}
.fi {
  width: 190px;
  height: 23px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
}
.fi.repl {
  width: 150px;
  margin-left: 10px;
}
.fb {
  min-width: 24px;
  height: 23px;
  padding: 0 5px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-elev);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.fb.wide {
  padding: 0 9px;
  font-size: 11.5px;
}
.fb:hover:not(:disabled) {
  border-color: var(--accent);
}
.fb:disabled {
  opacity: 0.45;
  cursor: default;
}
.fc {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-2);
  cursor: pointer;
}
.fmsg {
  flex: 1;
  font-size: 11px;
  color: var(--text-faint);
}
</style>

<style>
/*
 * 日期 / 时间选择器的两处摆位。
 *
 * 放在全局块里是因为 Element Plus 把选择器根节点套进了 el-tooltip（fragment），
 * `data-v-*` 传不进去 —— scoped 的选择器一条都匹配不上。
 * 内部压平（无边框、透明底、11.5px）由 DateField 自己那份 `.dtf` 样式管，
 * 这里只管"在格子里占多大、在详情栏里长什么样"。
 */
.cell-dtf {
  /* 和 `.cell-edit` 同一个内缩量，进出编辑态文字不会横跳 */
  padding: 0 7px;
  box-sizing: border-box;
}
/* 详情栏里照 `.detail-input` 的外观：34px 高、一像素描边、聚焦转强调色 */
.dtf.detail-dtf {
  --el-component-size: 34px;
  --el-input-inner-height: 34px;
  flex: 1;
}
/* 这里是"重新要回"一套外观，而 style.css 那份豁免带 !important，
   所以同样得是 !important —— 靠 `.dtf.detail-dtf` 多出来的那级特异性取胜。 */
.dtf.detail-dtf .el-input__wrapper,
.dtf.detail-dtf .el-input__wrapper.is-focus {
  padding: 0 10px;
  border-radius: 0;
  background-color: var(--bg-elev) !important;
  box-shadow: inset 0 0 0 1px var(--accent-line) !important;
}
.dtf.detail-dtf .el-input__wrapper.is-focus {
  box-shadow: inset 0 0 0 1px var(--accent) !important;
}
.dtf.detail-dtf .el-input__inner {
  font-size: 12px;
}

/* 气泡是 Teleport 到 body 的，scoped 里拼不出 "html[...] + 组件节点" 这种跨层选择器，
   所以单独放一个全局块。.rg-tip 这个前缀够独特，不会漏到别处去。
   暗色下 --border 和气泡底色几乎同色，需要一根更亮的边才看得出浮层。 */
html[data-theme='dark'] .rg-tip {
  --tip-edge: #333c4d;
  border-color: #333c4d;
}
</style>
