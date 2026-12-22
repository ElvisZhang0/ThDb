import { computed, markRaw, reactive, ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import type {
  AppConfig,
  AppInfo,
  Cell,
  ColumnInfo,
  ConnectionConfig,
  CreateDatabaseInput,
  DbKind,
  DbSchema,
  DdlOp,
  ExecuteResult,
  QueryHistoryItem,
  SavedQuery,
  SessionInfo,
  SourceTarget,
  SqlSnippet
} from '../../electron/types'
import { DEFAULT_PORT } from '../../electron/types'
import { isMysqlLike } from '../../electron/types'
import { toPlain } from '../utils/ipc'
import { readPageSize, type ServerPaging } from '../utils/paging'
import { parseSpatialType } from '../utils/geo'
import {
  buildWhere,
  FILTER_OPS,
  isSpatialType,
  orderByOf,
  prettyType,
  qualifiedName,
  quoteIdent,
  type CondMarks,
  type FilterCond,
  type FilterState,
  type SortSpec
} from '../utils/sql'

/** 「查看数据」的目标表。带上 database / schema 才能拼出全名、才能查外键 */
interface TableTarget {
  connId: string
  database?: string
  schema: string
  table: string
  ident: string
  /** 过滤条件：翻页、重查、提交后刷新都要带上，不然一翻页过滤就没了 */
  filter?: FilterState
  /** 排序：同样是「查看数据」的一部分，翻页必须照抄，否则翻到第 2 页顺序就变了 */
  sorts?: SortSpec[]
  /** 表结构。翻页只要重拼 select，不必每次都再问一遍库 */
  cols?: ColumnInfo[]
}

/**
 * 「查看数据」的 select 清单。
 *
 * PG 系（含金仓）直接 `select *`：PostGIS 的 geometry 在文本协议上本来就是
 * hex EWKB，驱动按字符串原样返回 —— 既不用 `::text`，也不用把列名逐个列出来。
 * 库里存什么就取什么，页脚看到的也是最朴素的 `select * from ...`。
 * 完整几何在点开单元格预览时另按行取纯 WKT（`db:readGeom`），要整列走导出。
 *
 * MySQL 是唯一的例外：它的 GEOMETRY 列驱动装成二进制 Buffer，
 * 过 IPC 会变成 `{type:'Buffer',data:[…]}`，格子里根本没法看，
 * 只能枚举列、对空间列包一层 `ST_AsText`（全文）。
 */
function selectList(kind: DbKind, cols: ColumnInfo[]): string {
  if (!isMysqlLike(kind) || !cols.length) return '*'
  if (!cols.some((c) => isSpatialType(c.dataType, kind))) return '*'
  return cols
    .map((c) => {
      const q = quoteIdent(kind, c.name)
      return isSpatialType(c.dataType, kind) ? `ST_AsText(${q}) as ${q}` : q
    })
    .join(', ')
}

/**
 * 把表里的真实类型补回结果列头。
 *
 * 驱动对几何列给不出可用的类型名（pg 那边是 `unknown` / 自定义 oid，
 * MySQL 包一层 `ST_AsText` 之后是 `text`），不补的话列头写着一串没法认的字 ——
 * 而那正是用户要看的 `geometry(MULTIPOLYGON)`。
 */
function applyColumnTypes(page: ExecuteResult, cols: ColumnInfo[]): void {
  if (!cols.length) return
  const byName = new Map(cols.map((c) => [c.name, c.dataType]))
  for (const r of page.results) {
    for (const c of r.columns) {
      const t = byName.get(c.name)
      if (t) c.dataType = prettyType(t)
    }
  }
}

/** 过滤状态 → ` where …`。没有可用条件时返回空串，SQL 里就不出现 where */
function whereOf(kind: DbKind, f?: FilterState): string {
  if (!f) return ''
  const body = buildWhere(kind, f)
  return body ? ` where ${body}` : ''
}

/**
 * 清掉填不完整的条件，**保留用户点出来的括号**。
 *
 * 不能顺手拍平：括号表达的优先级就是用户特意点的，压平等于白点。
 * 返回 null = 一条可用条件都没有。
 */
function pruneFilter(st: FilterState): FilterState | null {
  const conds: FilterCond[] = []
  const joins: ('and' | 'or')[] = []
  const marks: CondMarks[] = []

  st.conds.forEach((c, i) => {
    const def = FILTER_OPS.find((o) => o.id === c.op)
    // 选好了列却没填值（又不是 is null 这类）的条件直接丢掉，否则 where 里会多一句空比较
    if (!c.column || !def) return
    if (def.needsValue && !c.value.trim()) return
    if (conds.length) joins.push(st.joins[i - 1] ?? 'and')
    conds.push({ column: c.column, op: c.op, value: c.value })
    const m = st.marks[i]
    marks.push({ l: !!m?.l, r: !!m?.r })
  })

  if (!conds.length) return null
  // 第一个条件前面的 `)` 永远找不到配对的 `(`，留着也只是在拼 SQL 时被丢掉，顺手清掉
  if (marks[0].r) marks[0].r = false
  return { conds, joins, marks }
}

/** IPC 抛回来的错误永远套着两层壳，剥到只剩真正的消息 */
function plainError(err: unknown): string {
  /*
   * 不能假设抛出来的是 Error。
   * IPC 那头偶尔会回字符串甚至 undefined，`(undefined).message` 会在 catch 里
   * 再抛一次 —— 那才是真正的"点了执行什么都没发生"：错误既没进结果区，
   * 也没进控制台日志里能看懂的位置。
   */
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return msg
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
}

/** 行内编辑需要的表元数据 */
export interface TableMeta {
  /**
   * 主键列，按定义顺序。
   * 空数组 = 没有主键：行内编辑退回"整行值定位"（表、视图一视同仁），
   * 服务端提交前会数一次匹配行数，0 行 / 多行都拒绝。
   */
  keyColumns: string[]
  /** 列名 → 外键指向。列名大小写按数据库返回的原样 */
  fk: Record<string, { schema: string; table: string; column: string }>
  /** table / view / matview …，界面用它挑选提示语 */
  kind: string
  /** 这个关系能不能直接 update（表 true；视图看是否可更新 / 有没有 INSTEAD OF 触发器） */
  writable: boolean
  /** 视图本身不可自动更新，靠 INSTEAD OF 触发器撑起来的可写 */
  viaTrigger: boolean
  loading: boolean
}

interface OpenConn {
  info: SessionInfo
  /** 当前活跃库，状态栏显示 */
  database: string
  /**
   * 当前模式（PG 的 search_path / 达梦的 set schema）。
   * 没切过就是空 —— 此时按各库自己的默认解析（PG 是 "$user", public）。
   */
  schema?: string
  /**
   * 本次会话里用户**自己**进过某个库没有（切库 / 点库节点 / 在某个库里开了表）。
   *
   * 只在内存里，不写配置。连接是带着上次用过的库打开的（`cfg.database`），
   * 那个库在树上一亮，看着就像"用户刚点了它" —— 实际是上一次的遗留。
   * 树上的当前库高亮读这个标志：会话刚建好时是空的，用户动了才亮。
   */
  dbPicked?: boolean
}

const EMPTY_CONFIG: AppConfig = {
    connections: [],
    settings: { theme: 'dark', fontSize: 13, runOnEnter: false, updateAutoCheck: true }
  }

/* ------------------------------------------------------------ 工作区标签 */

export type TabKind = 'query' | 'table' | 'map' | 'redis' | 'redisKey' | 'source' | 'editor'

/**
 * 编辑器标签承载的是哪一类结构维护表单。
 *
 * 以前这些都弹在浮层里：表结构、序列/类型/触发器属性、新建库/模式/视图/函数。
 * 现在统一落在右侧标签 —— 和「查看数据」并列，能多个同时摊开对着改，
 * 关掉标签就等于关掉表单，不需要再一套浮层的生命周期。
 */
export interface EditorTarget {
  /**
   * role = 连接的角色维护页。
   *
   * 角色是集群级对象，不属于某个库或模式 —— 双击连接节点打开，
   * 所以它只需要 connId，位置那几段留空。
   */
  form:
    | 'table'
    | 'object'
    | 'create'
    | 'database'
    | 'role'
    | 'user'
    | 'tablespace'
    | 'filegroup'
    | 'extension'
    /**
     * 新建 / 编辑连接。
     *
     * 连接是树根、不属于任何库，所以这个标签的 `connId` 只有编辑时才有值、
     * 新建时是空串 —— 它自己是"配置对象"，不是"连上去看什么"。
     */
    | 'connection'
    /**
     * 管理器列表页（Navicat 工具栏「用户」「其它 → 表空间」打开的那三张表）。
     *
     * 和上面单个对象的表单分开：这一个是列表（只读 + 转跳），
     * 上面那几个是单条记录的表单。混成一个 form 会让标签标题没法决定。
     */
    | 'userList'
    | 'roleList'
    | 'tablespaceList'
    /** MongoDB 的账号列表 + 单个账号的表单（账号是库级对象，和关系库那套分开） */
    | 'mongoUserList'
    | 'mongoUser'
    /**
     * MongoDB 的集合文档视图。
     *
     * 不复用 form=table：表数据视图是"二维行列 + 单元格编辑"，文档是"每条一个 JSON"，
     * 两者连滚动分页的语义都不一样，硬塞进一个组件只会到处 if。
     */
    | 'mongo'
    /** MongoDB 集合的索引管理（Navicat 的「设计集合」） */
    | 'mongoIndex'
    /** MongoDB 的聚合管道编辑器（树上的「管道」收藏） */
    | 'mongoPipeline'
    /**
     * Elasticsearch 的 DSL 工作台：查询体编辑 + hits 表格 + 聚合树 + 文档增删改。
     * 没有 SQL，新建查询直接落到这里，和 MongoDB 的管道编辑器一个待遇。
     */
    | 'esWorkbench'
    /** Elasticsearch 的索引设计器：settings / mappings，新建与编辑共用 */
    | 'esIndex'
  /** form=table：有值 = 编辑这张表，无值 = 新建 */
  table?: string
  /** form=object：序列 / 类型 / 触发器 */
  objectKind?: 'sequence' | 'type' | 'trigger'
  /**
   * form=object：有值 = 编辑这个对象，无值 = 新建。
   * form=create + mode=schema：有值 = 编辑这个已有模式，无值 = 新建模式。
   * form=database：有值 = 编辑这个库（名字锁死、属性回填、保存发 ALTER），无值 = 新建库。
   */
  name?: string
  /** form=create：新建模式 / 视图 / 实体化视图 / 函数 / 存储过程 / 包 / 事件；Oracle 另有类型 / 触发器 / 同义词 */
  mode?:
    | 'schema'
    | 'view'
    | 'matview'
    | 'function'
    | 'procedure'
    | 'package'
    | 'event'
    | 'type'
    | 'trigger'
    | 'synonym'
}

/* ---------------------------------------------------------------- 地图查看 */

/**
 * 一个空间字段。
 *
 * SRID 从列类型里解析（`geometry(MultiPolygon,4527)`），因为要不要
 * `ST_Transform(...,4326)` 全看它 —— 4527 这类高斯克吕格坐标是米制的东/北坐标，
 * 直接当经纬度画会跑到非洲西边的海里。
 */
export interface MapField {
  name: string
  /** 数据库里的原始类型串，悬停提示用 */
  type: string
  geomType: string
  base: 'geometry' | 'geography'
  srid?: number
  /** 有 SRID 但当前库转不了 WGS84（MySQL 的国内投影坐标系基本都是这种情况） */
  noTransform?: boolean
  /** SRID 存在几何对象自己身上、由库的 ST_Transform 自动识别（达梦 DMGEO2） */
  sridAuto?: boolean
}

/** 一个要素：几何（GeoJSON，WGS84）+ 属性。几何在渲染前一次性投到高德坐标 */
export interface MapFeatureItem {
  geometry: unknown
  props: Record<string, Cell>
}

/**
 * 地图标签自己的状态。
 *
 * 为什么不复用 result：结果集是二维数组（对齐列位置，为了同名列），
 * 而地图要的是"几何 + 属性字典"，两套形状硬塞在一起只会到处 if。
 * 分页、过滤、目标表仍然共用 TableTarget —— 过滤条因此不用改一行。
 */
export interface MapState {
  fields: MapField[]
  field: string
  features: MapFeatureItem[]
  /** 弹窗里按什么顺序列属性（跟着表的列顺序，不跟着 JSON key 走） */
  props: string[]
  /** 符合过滤条件的总行数 */
  total: number
  /** 其中几何非空的行数 —— 地图上真正能画几个 */
  withGeom: number
  loading: boolean
  error: string
  /**
   * 没有空间字段时的"为什么"，直接摊在遮罩上。
   *
   * 「这个对象没有空间字段」在两种完全不同的情况下都会出现：表里真的没有几何列，
   * 或者压根没读到这张表（库 / 模式对不上、没权限）。不写清楚，用户只能怀疑软件坏了
   * —— 这一步冤枉过一张明明有 geometry 的表。
   */
  note: string
}


/**
 * 一个工作区标签 = 一次「看什么」。
 *
 * 为什么状态全挂在标签上而不是全局：以前切连接（甚至切到别的库）就顺手 clearResult()，
 * 因为结果区只有一份，留着旧库的数据会被误读成新库的。多标签之后这条规矩变成
 * 「一份结果属于一个标签」—— 切走再切回来，数据、页码、编辑目标原样都在，
 * 也不必为了看一眼另一张表而丢掉手头的查询。
 */
export interface WorkspaceTab {
  id: string
  kind: TabKind
  /** 标签主标题：查询 2 / CYFX / 库 0 / 某个 key 名 */
  title: string
  /** 副标题：库名（查询、表）或 key 数（Redis） */
  subtitle?: string
  connId: string
  connName: string
  dbKind: DbKind
  database?: string
  schema?: string
  table?: string
  key?: string
  /**
   * 视图 / 函数定义标签：这段 SQL 属于哪个对象。
   *
   * 为什么要有这一类标签，而不是弹个对话框改：定义本身就是一段代码，
   * 塞进 820px 的浮层里只能看见二十几行，还得跟主编辑器抢焦点——
   * 同样是改 SQL，一个地方有补全、有高亮、有自己调过的高度和字号，
   * 另一个地方什么都没有。现在它就落在主编辑区，和其它查询一样能用。
   */
  source?: SourceTarget
  /** 编辑器标签（kind === 'editor'）承载的结构维护表单 */
  editor?: EditorTarget
  /**
   * 重开代数：同一个标签被「重新打开」一次就 +1。
   *
   * openEditorTab 对相同位置的标签是去重的（同连接同表再点一次只是激活，不新建），
   * 这对"看同一张表"是对的，但对「新建数据库」这种一次性表单就成了 bug ——
   * 上次填的半截内容会跟着标签一起留在那儿。视图侧拿它当 key 的一部分，
   * 代数一变就重挂组件，表单自然回到默认状态（详见 App.vue 里的 :key）。
   */
  epoch?: number
  /** 读回来时的原文快照：和 `sql` 一比就知道改没改过（标签上那个小点） */
  origin?: string
  /** 驱动给的解释，比如"这个版本读不到定义" */
  note?: string
  /** 查询标签自己的 SQL 草稿，切换标签不互相覆盖 */
  sql: string
  /* ---- 以下属于这个标签自己的执行状态 ---- */
  result: ExecuteResult | null
  error: string
  running: boolean
  paging: ServerPaging | null
  target: TableTarget | null
  meta: TableMeta | null
  /**
   * 地图标签的状态（kind === 'map' 时才有）。
   *
   * 表数据标签用的 result / paging 在这类标签上是空的 —— 地图不看分页，
   * 它一次取一批要素（见 limit），过滤条件仍然挂在 target 上。
   */
  map?: MapState
}

/**
 * Redis 的库名就是序号本身（`SELECT 3` 选的是 3 号库），统一成 `'3'` 这种纯数字。
 *
 * 老配置 / 用户手填可能写成 `db3`，要归一 —— 否则树上列出的是 `3`，
 * 顶部下拉却显示 `db3`，两边对不上，还会让下拉看起来"没选中任何一项"。
 * 空值按 0 号库算，和 Redis 默认行为一致。
 */
function redisDbName(name?: string): string {
  if (!name) return '0'
  const n = Number(String(name).replace(/^db/i, ''))
  return Number.isInteger(n) && n >= 0 ? String(n) : '0'
}

export const useAppStore = defineStore('app', () => {
  const config = ref<AppConfig>(structuredClone(EMPTY_CONFIG))
  const info = ref<AppInfo | null>(null)
  const theme = ref<'dark' | 'light'>('dark')

  /** connectionId → 会话。允许多条连接同时开着，一次只"激活"一条 */
  const open = ref<Record<string, OpenConn>>({})
  const activeId = ref('')

  /**
   * 最近一次连接失败的信号（带 id + 时间戳，重复失败同一条也会变）。
   *
   * 连接失败不同于断开：它从不进 open，树那边盯着 open 的 watch 收不到任何动静，
   * 于是展开态和上一次的旧快照留在原地 —— 看着像连着，其实是死的。
   * 树监听到这个信号就把对应连接收起来、丢掉旧子树。
   */
  const connFailed = ref<{ id: string; at: number } | null>(null)

  /**
   * 打开着的标签，数组顺序就是标签栏顺序。
   *
   * 标签是"一次看什么"的容器：查询、表数据、Redis 库各占一个，
   * 彼此的结果、页码、编辑目标互不干扰。
   */
  const tabs = ref<WorkspaceTab[]>([])
  const activeTabId = ref('')
  const activeTab = computed(
    () => tabs.value.find((t) => t.id === activeTabId.value) ?? null
  )

  /**
   * 当前标签所在的连接。
   *
   * 注意和 activeId 的分工：activeId 是"树上刚点的那条连接"，
   * 决定新标签建在哪个连接上；tabConn 是"这个标签自己的连接"，
   * 顶部下拉、状态栏、执行都认后者 —— 否则点一下树，正在跑的查询就会打到别的库上。
   */
  const tabConn = computed(() =>
    activeTab.value ? open.value[activeTab.value.connId] : undefined
  )

  /**
   * 当前标签「在哪儿」—— 状态栏左下角那一串 库 · 模式 读它。
   *
   * 为什么不直接用 tabConn.database / tabConn.schema：那两项是**会话**的位置，
   * 一条连接只有一个会话，所有标签共用。于是在 public 上双击了 business 里的一张表，
   * 标签副标题写着 `landrevive_qz.business`，状态栏却说 `public` —— 同一屏两个答案，
   * 而且切换标签它当然不会动（会话根本没变）。
   *
   * 每个标签自己记着 database / schema（表标签是"这个对象在哪"，查询标签由
   * syncQueryTabs 跟着会话同步），所以只认标签上的值，不再退回会话。
   *
   * 曾经退回过：那时树右键新建查询会把「会话默认」抄进标签，不兜底则连不上时显示空。
   * 现在语义改成"没选就是没选"——连接节点上开出来的查询，库 / 模式下拉就是空的，
   * 不假装已经选过（SQL 仍按会话默认位置执行）。这里一兜底就会把它填回去，等于白改。
   */
  const tabLocation = computed(() => {
    const t = activeTab.value
    if (!t) return { database: '', schema: '' }
    const database = t.database || ''
    const schema = t.schema || ''
    return {
      database,
      /*
       * MySQL / Redis 没有模式层，标签上那个 schema 是拿库名兜底的（见 openTableView /
       * openSourceTab）。两个一样时不必显示两遍 —— 状态栏就那么点宽，
       * `mydb · mydb` 还容易被当成"有两个同名对象"。
       */
      schema: schema === database ? '' : schema
    }
  })

  /** 当前标签的状态。读它 = 读标签，写它 = 写标签，切标签自然换成另一份 */
  const result = computed<ExecuteResult | null>({
    get: () => activeTab.value?.result ?? null,
    set: (v) => {
      if (activeTab.value) activeTab.value.result = v
    }
  })
  const running = computed<boolean>({
    get: () => activeTab.value?.running ?? false,
    set: (v) => {
      if (activeTab.value) activeTab.value.running = v
    }
  })
  const lastError = computed<string>({
    get: () => activeTab.value?.error ?? '',
    set: (v) => {
      if (activeTab.value) activeTab.value.error = v
    }
  })

  /** 「查看数据」的分页状态（属于当前标签） */
  const tablePaging = computed<ServerPaging | null>({
    get: () => activeTab.value?.paging ?? null,
    set: (v) => {
      if (activeTab.value) activeTab.value.paging = v
    }
  })

  /**
   * 翻页 / 行内编辑时要复用的查询目标（属于当前标签）。
   *
   * 存进标签前必须 markRaw：tabs 是深响应式的，不这么做的话取回来是 Proxy，
   * 和当初存进去的那个对象引用永远不相等，异步回来的元数据会被自己当成过期数据丢掉。
   */
  const tableTarget = computed<TableTarget | null>({
    get: () => activeTab.value?.target ?? null,
    set: (v) => {
      if (activeTab.value) activeTab.value.target = v ? markRaw(v) : null
    }
  })

  /** 主键与外键（属于当前标签） */
  const tableMeta = computed<TableMeta | null>({
    get: () => activeTab.value?.meta ?? null,
    set: (v) => {
      if (activeTab.value) activeTab.value.meta = v
    }
  })

  /**
   * 当前库能用的函数名 —— SQL 编辑器的补全数据源。
   *
   * 内容由主进程现查系统表得到（见 db-manager 的 listFunctions），这里只负责
   * 「什么时候去要」和「要过就别再要」。
   */
  const functions = ref<string[]>([])
  /** 会话级缓存，key = `sessionId::database`。切库换 key，A 库的函数不会补到 B 库 */
  const fnCache = new Map<string, string[]>()

  /**
   * 整库结构快照（schema → 表 → 列），给表名 / 列名补全用。
   *
   * 必须用 `shallowRef`：一个库几千张表、几万个字段，`ref` 会把每个嵌套对象
   * 都包成 Proxy，光建立响应式就要几百毫秒，而且这些数据永远不会被单独修改
   * （要么整个换掉，要么不动）。`shallowRef` 只追踪引用替换，够用。
   */
  const structure = shallowRef<DbSchema | null>(null)
  const structCache = new Map<string, DbSchema>()

  const activeConn = computed(() => (activeId.value ? open.value[activeId.value] : undefined))
  const activeConfig = computed(() =>
    config.value.connections.find((c) => c.id === activeId.value)
  )
  const sql = computed({
    get: () => activeTab.value?.sql ?? '',
    set: (v: string) => {
      if (activeTab.value) activeTab.value.sql = v
    }
  })

  /* ------------------------------------------------------------------ 初始化 */

  async function init(): Promise<void> {
    const [cfg, appInfo] = await Promise.all([window.api.config.load(), window.api.app.info()])
    // 老配置文件没有这个键：补成 true，开关才有确定的初值
    if (cfg.settings.updateAutoCheck === undefined) cfg.settings.updateAutoCheck = true
    config.value = cfg
    info.value = appInfo
    applyTheme(cfg.settings.theme)
  }

  function applyTheme(next: 'dark' | 'light'): void {
    theme.value = next
    document.documentElement.dataset.theme = next
    void window.api.theme.set(next)
  }

  async function setTheme(next: 'dark' | 'light'): Promise<void> {
    config.value.settings.theme = next
    applyTheme(next)
    await save()
  }

  /**
   * 存天地图 Key。
   *
   * 存在 settings 里（落 userData 的配置文件），所以**下次打开不用再输** ——
   * 这是用户要的效果，不是"每次都要授权"。空串表示清除，下次选天地图会重新问。
   */
  async function setTdtKey(key: string): Promise<void> {
    config.value.settings.tdtKey = key.trim()
    await save()
  }

  /* --------------------------------------------------- 保存的查询（「查询」分组） */

  /**
   * 配置文件里的查询列表。老配置没有这个键，统一兜成空数组 ——
   * 界面上"没有查询"和"从没存过"是同一种状态，不需要区分。
   */
  const savedQueries = computed<SavedQuery[]>(() => config.value.settings.savedQueries ?? [])

  /** 某个模式下的查询，按名字排序（Navicat 里也是按名字排，不按创建时间） */
  function queriesOf(connId: string, database?: string, schema?: string): SavedQuery[] {
    return savedQueries.value
      .filter(
        (q) =>
          q.connId === connId &&
          (q.database ?? '') === (database ?? '') &&
          (q.schema ?? '') === (schema ?? '')
      )
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  }

  /**
   * 存一条查询。id 为空就是新建。
   *
   * 重名不加后缀直接拒 —— Navicat 也允许重名（文件系统层面），
   * 但树上是按名字定位的，两条同名查询在树上会变成两个一模一样的节点，
   * 右键删的时候根本分不清删的是哪个。
   */
  async function saveQuery(input: {
    id?: string
    connId: string
    database?: string
    schema?: string
    name: string
    sql: string
  }): Promise<SavedQuery> {
    const name = input.name.trim()
    if (!name) throw new Error('查询名不能为空')
    const list = config.value.settings.savedQueries ?? (config.value.settings.savedQueries = [])
    const dup = list.find(
      (q) =>
        q.name === name &&
        q.id !== input.id &&
        q.connId === input.connId &&
        (q.database ?? '') === (input.database ?? '') &&
        (q.schema ?? '') === (input.schema ?? '')
    )
    if (dup) throw new Error(`这个模式下已经有叫「${name}」的查询了`)
    const hit = input.id ? list.find((q) => q.id === input.id) : undefined
    if (hit) {
      hit.name = name
      hit.sql = input.sql
      hit.updatedAt = Date.now()
      await save()
      return hit
    }
    const q: SavedQuery = {
      id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      connId: input.connId,
      database: input.database,
      schema: input.schema,
      name,
      sql: input.sql,
      updatedAt: Date.now()
    }
    list.push(q)
    bumpTree()
    await save()
    return q
  }

  async function renameQuery(id: string, name: string): Promise<void> {
    const hit = savedQueries.value.find((q) => q.id === id)
    if (!hit) return
    await saveQuery({ ...hit, id, name, sql: hit.sql })
  }

  async function removeQuery(id: string): Promise<void> {
    const list = config.value.settings.savedQueries
    if (!list) return
    const i = list.findIndex((q) => q.id === id)
    if (i < 0) return
    list.splice(i, 1)
    bumpTree()
    await save()
  }

  /* -------------------------------------------------------------- SQL 代码段 */

  /** 代码段列表。老配置没这个键，统一兜空 —— 面板不区分"没建过"和"没存过" */
  const snippets = computed<SqlSnippet[]>(() => config.value.settings.snippets ?? [])

  function snippetId(): string {
    return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  }

  /**
   * 新建 / 保存一条代码段。
   *
   * 重名允许（跟 SavedQuery 不一样）：代码段按分组 + 名称自由管理，不存在
   * "树上按名字定位"的问题，硬挡重名只会逼用户想些没意义的后缀。
   */
  async function saveSnippet(input: {
    id?: string
    name: string
    group: string
    sql: string
    shortcut?: string
  }): Promise<SqlSnippet> {
    const name = input.name.trim()
    if (!name) throw new Error('代码段名称不能为空')
    const group = input.group.trim() || '未分组'
    const shortcut = input.shortcut?.trim() || undefined
    const list = config.value.settings.snippets ?? (config.value.settings.snippets = [])
    const hit = input.id ? list.find((s) => s.id === input.id) : undefined
    if (hit) {
      hit.name = name
      hit.group = group
      hit.sql = input.sql
      hit.shortcut = shortcut
      hit.updatedAt = Date.now()
      await save()
      return hit
    }
    const s: SqlSnippet = {
      id: snippetId(),
      name,
      group,
      sql: input.sql,
      shortcut,
      updatedAt: Date.now()
    }
    list.push(s)
    await save()
    return s
  }

  async function removeSnippet(id: string): Promise<void> {
    const list = config.value.settings.snippets
    if (!list) return
    const i = list.findIndex((s) => s.id === id)
    if (i < 0) return
    list.splice(i, 1)
    await save()
  }

  /** 复制一份：名字加「副本」，SQL 原样带过去，方便在它上面改出另一个版本 */
  async function duplicateSnippet(id: string): Promise<SqlSnippet | undefined> {
    const hit = snippets.value.find((s) => s.id === id)
    if (!hit) return undefined
    return saveSnippet({
      name: `${hit.name} 副本`,
      group: hit.group,
      sql: hit.sql,
      shortcut: undefined
    })
  }

  /* ------------------------------------------------------------ SQL 执行历史 */

  const MAX_HISTORY = 200
  const queryHistory = computed<QueryHistoryItem[]>(() => config.value.settings.queryHistory ?? [])

  /**
   * 记一条用户主动执行的 SQL。
   *
   * 只在 App.vue 的「执行」入口调用 —— store.run 也会被"建议修复"、建表提交这些
   * 内部动作调用，记进去会把真正跑过的 SQL 淹掉。
   *
   * 落盘失败不该影响已经跑完的查询，所以这里 fire-and-forget；配置在内存里
   * 已经更新，界面立刻能看到，磁盘写不进去只留一条日志。
   */
  function recordHistory(input: Omit<QueryHistoryItem, 'id'>): void {
    const list = config.value.settings.queryHistory ?? (config.value.settings.queryHistory = [])
    list.unshift({
      ...input,
      id: `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    })
    if (list.length > MAX_HISTORY) list.length = MAX_HISTORY
    void save().catch((err) => console.error('[history] 保存执行历史失败', err))
  }

  async function clearHistory(): Promise<void> {
    config.value.settings.queryHistory = []
    await save()
  }

  /**
   * 把 reactive 的 config 脱壳成纯数据再过 IPC。
   *
   * Vue 3 的 reactive 是 Proxy 包裹，嵌套的 connections / settings / ssh /
   * http 各自还是 Proxy；结构化克隆（Electron IPC 与 structuredClone 共用同一套
   * V8 实现）遇到 Proxy 会抛 "An object could not be cloned."。
   * 早先这里是逐层 spread，只脱了两层，连接里的 ssh / http / dbList 依旧漏出去，
   * 编辑连接点“测试连接”时就会报这个错 —— 统一交给 toPlain 做深拷贝。
   *
   * AppConfig 全是 string/number/boolean/array/object，JSON-safe。
   */
  function toPlainConfig(c: AppConfig): AppConfig {
    return toPlain(c)
  }

  async function save(): Promise<void> {
    await window.api.config.save(toPlainConfig(config.value))
  }

  /* -------------------------------------------------------------------- 连接 */

  function newConnectionId(): string {
    return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  }

  function blankConnection(): ConnectionConfig {
    return {
      id: newConnectionId(),
      name: '新建连接',
      kind: 'postgres',
      host: '127.0.0.1',
      port: DEFAULT_PORT.postgres,
      user: 'postgres',
      password: '',
      database: '',
      ssl: false,
      // Navicat General / Advanced 页的默认项
      savePassword: true,
      configurationMethod: 'Default',
      autoConnect: false,
      limitSessions: false,
      sessionLimit: 10,
      connectionParams: '',
      initialQueries: '',
      settingsLocation: '',
      // Navicat Advanced / Database / SSL / HTTP 页的默认项
      clientCharset: '自动',
      keepAlive: false,
      keepAliveInterval: 240,
      customDbList: false,
      dbList: [],
      // SSL 模式跟 Navicat 截图一致：require。证书路径留空，不做客户端校验
      sslMode: 'require',
      sslVerify: false,
      sslClientKey: '',
      sslClientCert: '',
      sslRootCert: '',
      sslCRL: '',
      // MySQL / Redis SSL 页专属
      sslVerifyCa: false,
      sslPassword: '',
      sslServerNameIndication: '',
      // Oracle 常规 / 高级页
      oracleConnectionType: 'Basic',
      oracleServiceName: 'ORCL',
      oracleServiceMode: 'service',
      oracleRole: 'Default',
      oracleOsAuth: false,
      // SQL Server 常规 / 高级页
      mssqlAuth: 'SQL Server 验证',
      mssqlNativeDriver: '',
      mssqlConnectTimeout: 30,
      mssqlConnectTimeoutOn: false,
      mssqlExecTimeout: 30,
      mssqlExecTimeoutOn: false,
      mssqlTrustCert: false,
      mssqlEncrypt: true,
      // MySQL / MariaDB 高级页（Navicat 默认：三个超时 30、驱动「默认」）
      mysqlClientDriver: '',
      mysqlConnectTimeout: 30,
      mysqlConnectTimeoutOn: true,
      mysqlReadTimeout: 30,
      mysqlReadTimeoutOn: true,
      mysqlWriteTimeout: 30,
      mysqlWriteTimeoutOn: true,
      mysqlCompress: false,
      mysqlNamedPipe: false,
      mysqlSocketPath: '',
      // Redis 常规 / 高级页
      redisType: '单机',
      redisAuth: 'None',
      redisConnectTimeoutMs: 0,
      redisConnectTimeoutOn: false,
      // Elasticsearch 常规页
      esAuth: 'none',
      esApiKeyId: '',
      esApiKeySecret: '',
      http: {
        enabled: false,
        tunnelUrl: '',
        base64: false,
        auth: {
          usePassword: false,
          user: '',
          password: '',
          savePassword: true,
          useCert: false,
          clientKey: '',
          clientCert: '',
          caCert: '',
          passphrase: ''
        },
        proxy: {
          enabled: false,
          host: '',
          port: 8080,
          user: '',
          password: '',
          savePassword: true
        }
      },
      ssh: {
        enabled: false,
        host: '',
        port: 22,
        user: '',
        authMethod: 'password',
        password: '',
        savePassword: true
      },
      createdAt: Date.now()
    }
  }

  async function upsertConnection(cfg: ConnectionConfig): Promise<void> {
    // 先存盘，成功后再改内存：
    // 存盘失败时左侧栏不会冒出"幽灵连接"（点了连不上、重启后消失），
    // 弹窗保持打开，用户能重试或取消。
    const idx = config.value.connections.findIndex((c) => c.id === cfg.id)
    const plain = toPlainConfig(config.value)
    if (idx >= 0) plain.connections[idx] = cfg
    else plain.connections.push(cfg)
    await window.api.config.save(plain)   // 失败就抛，内存保持原样
    // 存盘成功，同步落内存
    if (idx >= 0) config.value.connections[idx] = cfg
    else config.value.connections.push(cfg)
  }

  async function removeConnection(id: string): Promise<void> {
    await disconnect(id)
    config.value.connections = config.value.connections.filter((c) => c.id !== id)
    await save()
  }

  /**
   * 打开中的连接。同一条连接被几处同时要（建查询 + 展开树 + 打开表）时排队等
   * 同一个握手 —— 否则会开两个会话，后一个把前一个的 sessionId 顶掉，前一个
   * 就永远关不掉了。
   */
  const opening = new Map<string, Promise<void>>()

  /** 连上一条连接（已经连过就直接激活，不重连） */
  async function connect(cfg: ConnectionConfig): Promise<void> {
    if (open.value[cfg.id]) {
      activeId.value = cfg.id
      // 已经连过的再切回来：库 / 模式下拉得跟着换成这条连接的
      loadDatabases()
      return
    }
    const pending = opening.get(cfg.id)
    if (pending) {
      await pending
      activeId.value = cfg.id
      loadDatabases()
      return
    }
    const task = (async () => {
      // cfg 可能来自 store.config.connections（reactive Proxy），直接过 IPC 会抛
      // "An object could not be cloned."，先做深拷贝成纯数据再发
      let session: OpenConn['info']
      try {
        session = await window.api.conn.open(toPlain(cfg))
      } catch (err) {
        // 只在「真的连不上」时发信号：存盘失败之类不该把好端端展开的树收掉
        connFailed.value = { id: cfg.id, at: Date.now() }
        throw err
      }
      open.value[cfg.id] = {
        info: session,
        // Redis 的库名统一成序号（db3 → 3），跟树里列出的名字保持一致
        database: cfg.kind === 'redis' ? redisDbName(cfg.database) : (cfg.database ?? '')
      }
      activeId.value = cfg.id
      cfg.lastUsedAt = Date.now()
      await save()
      /*
       * 连上就把函数清单和库结构取回来，等到用户开始写 SQL 才有候选就晚了。
       * 串起来发：一个会话只有一条 client，元数据这几条查询同时塞进去会互相打架
       * （pg 直接甩 "client is already executing a query"）。
       */
      void loadConnMeta()
    })()
    opening.set(cfg.id, task)
    try {
      await task
    } finally {
      opening.delete(cfg.id)
    }
  }

  async function disconnect(id: string): Promise<void> {
    const conn = open.value[id]
    if (!conn) return
    delete open.value[id]
    // 这个连接上的标签没有会话了，留着只会点了报错 —— 直接收掉
    tabs.value = tabs.value.filter((t) => t.connId !== id)
    if (!tabs.value.some((t) => t.id === activeTabId.value)) {
      activeTabId.value = tabs.value[tabs.value.length - 1]?.id ?? ''
    }
    if (activeId.value === id) {
      activeId.value = Object.keys(open.value)[0] ?? ''
      void loadConnMeta()
    }
    // 落在别的连接的标签上时，连接指针也要跟着过去，否则下拉和标签对不上
    const next = activeTab.value
    if (next && next.connId !== activeId.value && open.value[next.connId]) {
      activeId.value = next.connId
      void loadConnMeta()
    }
    await window.api.conn.close(conn.info.sessionId).catch(() => undefined)
  }

  /* ---------------------------------------------------------------- 自动连接 */

  /**
   * 「能自己连的，就别让人多点两下」。
   *
   * 以前"有没有 socket"被写成了操作步骤：创建查询、执行、看表数据之前都得先双击
   * 左侧那条连接，否则只弹一句「先双击左侧的连接」。可连接本来就是个内部状态 ——
   * 配置就在那儿，密码也存着，打开一个查询窗口顺手把它连上就行。现在这几个入口
   * 统一走 ensureConn：有会话直接用，没有就按配置连；会话掉过（服务端重启、
   * 空闲被掐、主进程换了新会话）也顺手补回来。
   */

  /** 同一条连接可能被几处同时要（展开树 + 打开表 + 执行）：合并成一次，绝不开两个会话 */
  const autoConnecting = new Map<string, Promise<OpenConn>>()

  /**
   * 主进程那边已经没有这个会话了。
   *
   * 只有这一种断法能安全重跑：错误是 `need(sessionId)` 抛的，说明语句根本没发到库上。
   * 跑到一半断网的另算 —— 见 withConn。
   */
  const SESSION_GONE_RE = /会话已断开/

  /** 底层链路断了（服务端重启 / 网络闪断 / 空闲超时被服务端掐）。判它是为了重连，不是为了偷偷重跑 */
  const LINK_LOST_RE =
    /会话已断开|Connection terminated|connection is closed|Connection is closed|Client has encountered a connection error|server closed the connection|Connection reset|ECONNRESET|EPIPE|broken pipe|I\/O error|连接已断开|连接被关闭/i

  /**
   * 挑一条"此刻想用的连接"。
   *
   * 顺序就是用户心里的顺序：显式点的 → 树上选中的 → 当前标签的 → 最后一个标签的 →
   * 配置里最近用过的那条。最后一项是给"刚启动、一个标签都没开"准备的 ——
   * 这时候点「创建查询」也该直接连上上次用的那条，而不是弹一句"先双击连接"。
   */
  function wantConnId(explicit?: string): string {
    const has = (id?: string) => !!id && config.value.connections.some((c) => c.id === id)
    if (has(explicit)) return explicit!
    if (has(activeId.value)) return activeId.value
    if (has(activeTab.value?.connId)) return activeTab.value!.connId
    for (let i = tabs.value.length - 1; i >= 0; i--) {
      if (has(tabs.value[i].connId)) return tabs.value[i].connId
    }
    return (
      [...config.value.connections].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))[0]
        ?.id ?? ''
    )
  }

  /**
   * 保证这条连接有会话，没有就连上。
   *
   * 连不上就抛 —— 调用方要么展示、要么兜底，但绝不能"静默返回 undefined"
   * 让上层以为连接还在，转头发一条注定失败的语句。
   */
  async function ensureConn(explicit?: string): Promise<OpenConn> {
    const id = wantConnId(explicit)
    if (!id) throw new Error('还没有可用的连接：点左上角的 + 新建一条连接')
    const live = open.value[id]
    if (live) return live
    const pending = autoConnecting.get(id)
    if (pending) return pending
    const cfg = config.value.connections.find((c) => c.id === id)
    if (!cfg) throw new Error('这条连接已经从配置里删掉了')
    const task = connect(cfg).then(() => {
      const c = open.value[id]
      if (!c) throw new Error('连接没有建立起来')
      return c
    })
    autoConnecting.set(id, task)
    try {
      return await task
    } finally {
      autoConnecting.delete(id)
    }
  }

  /**
   * 换一个新会话。
   *
   * 渲染层还留着 `open[id]`、主进程那边的会话却已经没了（服务端重启、ssh 断过、
   * 主进程重载）—— 这种时候光重发语句没用，得先把连接换掉。
   */
  async function reconnect(id: string): Promise<OpenConn> {
    const prev = activeId.value
    const old = open.value[id]
    if (old) {
      // 必须先摘掉：connect() 看到 open[id] 会当成"早就连过"，只激活不重连
      delete open.value[id]
      void window.api.conn.close(old.info.sessionId).catch(() => undefined)
    }
    const conn = await ensureConn(id)
    // 后台标签的连接被补回来了，不该把"现在在哪儿"一起挪走
    if (prev && prev !== id) {
      activeId.value = prev
      loadDatabases()
    }
    return conn
  }

  /** 让会话落到这张表所在的库。平时是空操作，只在会话刚被重连过时有意义 */
  async function useDbOf(conn: OpenConn, database?: string): Promise<void> {
    if (!database) return
    if (conn.database === database) {
      // 已经在这个库：用户打开了这儿的表，树上的高亮可以认了
      conn.dbPicked = true
      return
    }
    const ok = await window.api.db.use(conn.info.sessionId, database)
    if (ok) {
      conn.database = database
      conn.dbPicked = true
    }
  }

  /**
   * 把**这条连接**的会话挪到指定库 / 模式上（树节点右键「新建查询」用）。
   *
   * 和编辑器头上那两个下拉（switchDatabase / switchSchema）是同一件事，区别只在于
   * 这里拿得到明确的 OpenConn —— 用户可能在"连上"那几秒里切到别的标签去，
   * 那时 activeConn 已经不是它了，按 activeId 去切会切错连接。
   *
   * 库 / 模式是会话级的状态，不是标签级的：切了就要同步这条连接上所有查询标签，
   * 否则别的标签还显示库 A，实际执行的却是库 B —— 那种"位置看着对、结果不对"
   * 的错最难查。
   *
   * MySQL 没有模式层、Oracle 的用户即模式：useSchema 返回 false，静默跳过。
   */
  async function locateConn(
    conn: OpenConn,
    database?: string,
    schema?: string
  ): Promise<void> {
    const connId = conn.info.connectionId
    if (database && conn.database !== database) {
      const ok = await window.api.db.use(conn.info.sessionId, database).catch(() => false)
      if (ok) {
        conn.database = database
        conn.dbPicked = true
        // 换了库，原来那个模式大概率在这个库里不存在，先清掉
        conn.schema = undefined
        syncQueryTabs(connId, undefined, database)
      }
    }
    if (schema && conn.schema !== schema) {
      const ok = await window.api.db.useSchema(conn.info.sessionId, schema).catch(() => false)
      if (ok) {
        conn.schema = schema
        syncQueryTabs(connId, schema)
      }
    }
  }

  /**
   * 跑一段需要会话的活儿，掉线自动补连接。
   *
   * 两种断法区别对待，这一条很关键：
   * - 会话在不在（`会话已断开`）：语句压根没发出去，重连再跑一次绝对安全；
   * - 跑到一半链路断了：语句可能已经生效 —— insert 重跑就是两条、update 重跑会改两次。
   *   这种情况只把连接补上，把原错误如实抛给用户，让他自己决定要不要重跑。
   */
  async function withConn<T>(
    want: string | undefined,
    fn: (conn: OpenConn) => Promise<T>
  ): Promise<T> {
    const id = wantConnId(want)
    const conn = await ensureConn(id)
    try {
      return await fn(conn)
    } catch (err) {
      const msg = String((err as Error)?.message ?? err)
      if (!LINK_LOST_RE.test(msg)) throw err
      if (SESSION_GONE_RE.test(msg)) return fn(await reconnect(id))
      await reconnect(id).catch(() => undefined)
      throw err
    }
  }

  /**
   * 按连接 id 取一个「现在一定有效」的会话，交给回调去用。
   *
   * 这是树、各类对话框（建库 / 建表 / 序列类型触发器属性页 / 扩展）的公共入口。
   * 以前这些地方是同步读 `open[connId].info.sessionId`，读不到就弹一句
   * 「连接已断开，请先重连」—— 等于把内部状态变成了操作步骤。现在没会话就现连、
   * 掉过线就补一个，再让回调拿新会话去执行；只有"跑到一半链路断了"这种
   * 可能已经落库的情况才把错误交回去（见 withConn）。
   */
  async function withSid<T>(
    connId: string | undefined,
    fn: (sid: string, conn: OpenConn) => Promise<T>
  ): Promise<T> {
    return withConn(connId, (conn) => fn(conn.info.sessionId, conn))
  }

  /** 组件里要"先确保连上、再让用户填表"时用（比如建库对话框要先读服务端候选值） */
  async function ensureOpen(connId?: string): Promise<OpenConn> {
    return ensureConn(connId)
  }

  /**
   * 后台元数据（库清单 / 模式清单 / 补全快照）也要认"连接掉了"。
   *
   * 这类请求失败从来不弹错 —— 用户没点任何东西。但也正因为不弹，断了之后
   * 下拉会一直空着、补全一直没表名，看起来像"这个库读不出东西"。
   * 这里补一次会话再重试：只在链路断了时重试，其它错误照旧交给调用方吞掉
   * （权限不够、老版本没有字典视图，重连一百次也一样）。
   */
  async function metaCall<T>(conn: OpenConn, fn: (sid: string) => Promise<T>): Promise<T> {
    try {
      return await fn(conn.info.sessionId)
    } catch (err) {
      if (!LINK_LOST_RE.test(String((err as Error)?.message ?? err))) throw err
      return fn((await reconnect(conn.info.connectionId)).info.sessionId)
    }
  }

  /**
   * 树里选中一条连接。
   *
   * 只换"下一条标签建在哪儿"，**不动**已经开着的标签 —— 多标签的意义就是
   * 同时对着几个库干活，点一下树不该把别的标签的内容一起清掉。
   */
  function activate(id: string): void {
    if (activeId.value === id) return
    activeId.value = id
    void loadConnMeta()
  }

  /* -------------------------------------------------------------- 标签管理 */

  let tabSeq = 0

  /** 查询标签的标题：取最小的空号，关掉「查询 2」再新建还能补回去 */
  function nextQueryTitle(): string {
    const used = new Set(tabs.value.filter((t) => t.kind === 'query').map((t) => t.title))
    let i = 1
    while (used.has(`查询 ${i}`)) i++
    return `查询 ${i}`
  }

  function makeTab(init: {
    kind: TabKind
    connId: string
    title: string
    subtitle?: string
    database?: string
    schema?: string
    table?: string
    key?: string
    sql?: string
    source?: SourceTarget
    editor?: EditorTarget
    note?: string
  }): WorkspaceTab {
    const cfg = config.value.connections.find((c) => c.id === init.connId)
    /*
     * 建成 reactive 而不是裸对象。
     *
     * 数组是深响应的：push 裸对象进去之后，读出来的是另一层 proxy，
     * 而我们手里仍是那份裸对象 —— 之后 `tab.result = ...` 直接写在裸对象上，
     * 视图不会更新（数据看着"跑完了却不出来"）。先代理再入数组，
     * 拿到的引用和数组里的是同一个，赋值就能触发。
     */
    return reactive<WorkspaceTab>({
      id: `tab${++tabSeq}`,
      kind: init.kind,
      title: init.title,
      subtitle: init.subtitle,
      connId: init.connId,
      connName: cfg?.name ?? '',
      dbKind: cfg?.kind ?? 'postgres',
      database: init.database,
      schema: init.schema,
      table: init.table,
      key: init.key,
      // markRaw：source / editor 是"这个标签是什么"的静态描述，代理它只会让比较变得难写
      source: init.source ? markRaw(init.source) : undefined,
      editor: init.editor ? markRaw(init.editor) : undefined,
      note: init.note,
      sql: init.sql ?? '',
      result: null,
      error: '',
      running: false,
      paging: null,
      target: null,
      meta: null
    })
  }

  /** 激活标签：连带把连接指针挪过去，并把库 / 模式下拉换成它的 */
  function activateTab(id: string): void {
    const t = tabs.value.find((x) => x.id === id)
    if (!t) return
    const changed = activeTabId.value !== id
    activeTabId.value = id
    /*
     * 没有 connId 的标签（「新建连接」）不参与"切到哪条连接"：
     * 它本来就不属于任何已连的东西，把 activeId 置空会让右侧状态栏变"未连接"、
     * 关掉这个标签之后还得重新点一次树。保持原来的选中即可。
     */
    if (!t.connId) return
    if (activeId.value !== t.connId) {
      activeId.value = t.connId
      void loadConnMeta()
    } else if (changed) {
      loadDatabases()
    }
  }

  /**
   * 新建一个查询标签。
   *
   * 不再要求"先双击左侧的连接"：连接取树上刚点的那条（activeId），没有就取最近
   * 用过的配置，顺手在后台连上。**标签同步建出来**，不 await 连接 —— 远程库
   * 连不上时要等好几秒超时，没人愿意点一下「创建查询」看着界面卡住。
   * 连不上就把原因写在结果区，编辑器照常能写。
   *
   * `target` 是树节点右键「新建查询」递进来的位置：连接节点只给 connId，
   * 库节点再给 database，模式节点连 schema 一起给。传了位置就以它为准 ——
   * 会话早就开在别的库上时也要真的切过去，不能只在标签上写个名字；
   * 没带的那一层就留空（没选就是没选），不拿会话默认值顶上。
   */
  function newQueryTab(target?: {
    connId?: string
    database?: string
    schema?: string
  }): WorkspaceTab {
    const connId = wantConnId(target?.connId)
    const cfg = config.value.connections.find((c) => c.id === connId)
    const known = connId ? open.value[connId] : undefined
    /*
     * 位置：只认树节点明确带过来的那一层，没带就是没选。
     *
     * 「在哪个节点上右键，查询就落在哪儿」——连接节点只定连接（库 / 模式都空着），
     * 库节点再定库，模式节点连模式一起定。不再把「会话默认」抄进标签冒充"已经选过"：
     * 下拉空着就是没选，执行时按会话自己的位置跑，选了哪一个才显示哪一个。
     *
     * 工具栏那个「新建查询」不带 target，属于"随便开一个"，仍沿用会话当前位置 ——
     * 否则从工具栏开出来的查询永远是三个空下拉，反而像坏了。
     */
    const fromTree = !!target
    const database = fromTree ? (target.database ?? '') : (known?.database || cfg?.database || '')
    const schema = fromTree ? (target.schema ?? '') : (known?.schema ?? '')
    /*
     * MongoDB 没有 SQL：它的"查询"就是聚合管道。
     * 这里直接落到管道编辑器，而不是给一个敲什么都报"不支持 SQL"的空白页 ——
     * 同一个"新建查询"按钮，按连接类型给对应的东西。
     */
    if (cfg?.kind === 'mongodb') {
      return openEditorTab({
        connId,
        database,
        schema,
        title: `新建管道 · ${cfg.name ?? connId}`,
        editor: { form: 'mongoPipeline' }
      })
    }
    /*
     * Elasticsearch 没有 SQL：见下面分支（查询标签，抬头是 索引 / 方法）。
     * 从索引节点带过来的 database/schema 在这里不用 —— ES 没有库/模式两层，
     * 目标索引由标签自己的索引下拉选，避免把标签位置串当成索引名。
     */
    if (cfg?.kind === 'elasticsearch') {
      /*
       * ES 没有 SQL：新建查询给一个「索引 + 方法 + 请求体」的查询标签 ——
       * 跟关系库查询标签同一副骨架（连接下拉 + 执行），只是把库 / 模式换成了
       * 索引 / 方法。索引级的活（文档增删改查、聚合、映射）仍然从左侧索引节点
       * 双击进工作台：那是"在某张表上干活"，和"开一个查询"是两件事。
       *
       * 这里不再返回 openEditorTab 的工作台标签：用户点的是「新建查询」，
       * 期望看到的就是一个查询标签（也能像别的标签一样切换连接、关掉重开）。
       */
      const tab = makeTab({
        kind: 'query',
        connId,
        title: nextQueryTitle(),
        subtitle: ''
      })
      tabs.value.push(tab)
      activateTab(tab.id)
      if (connId) {
        void ensureConn(connId).catch((err) => {
          tab.error = plainError(err)
        })
      }
      return tab
    }
    const tab = makeTab({
      kind: 'query',
      // 连不上也记住这条连接是"想连的那条"：上方下拉切换、重试都从它出发
      connId,
      title: nextQueryTitle(),
      subtitle: database,
      database,
      schema
    })
    tabs.value.push(tab)
    activateTab(tab.id)
    if (connId) {
      void ensureConn(connId)
        .then(async (conn) => {
          /*
           * 目标位置落到会话上。带位置时一定要走这一步 —— 连接早就开着、
           * 会话停在别的库 / 别的前缀上时，光改标签等于"下拉显示 A、SQL 跑在 B"。
           *
           * 从树节点带位置过来、以及工具栏新建（沿用会话位置）这两种才回写标签；
           * 连接节点右键过来的不带位置，标签就保持空 —— 空着表示没选，
           * 不能连上之后又把会话默认值填回去，那就白改了。
           */
          if (target?.database || target?.schema) {
            await locateConn(conn, target.database, target.schema)
          }
          if (!fromTree || target?.database || target?.schema) {
            tab.database = conn.database ?? tab.database
            // 以会话实际落到的位置为准：切不过去（MySQL 没模式层）就退回会话自己的值
            tab.schema = conn.schema ?? tab.schema
            tab.subtitle = tab.database
          }
          // 下拉选项 / 补全跟着新位置刷新；用户已经切走就不必动界面了
          if (activeTab.value?.id === tab.id) {
            void loadDatabases()
            void loadSchemas()
            void loadMeta()
          }
        })
        .catch((err) => {
          tab.error = plainError(err)
        })
    }
    return tab
  }

  /**
   * 打开一条保存过的查询。
   *
   * 和 newQueryTab 的区别只有两个：标题用查询名而不是"查询 N"，
   * 草稿直接带上存下来的 SQL。连接没开时同样走 ensureConn 兜底 ——
   * 点开收藏却因为连接断了什么也做不了，是最烦人的一种"没反应"。
   */
  function openSavedQuery(q: SavedQuery): WorkspaceTab {
    const known = open.value[q.connId]
    const tab = makeTab({
      kind: 'query',
      connId: q.connId,
      title: q.name,
      subtitle: q.database,
      database: q.database ?? known?.database,
      schema: q.schema ?? known?.schema,
      sql: q.sql
    })
    tabs.value.push(tab)
    activateTab(tab.id)
    if (q.connId && !known) {
      void ensureConn(q.connId)
        .then((conn) => {
          tab.database = conn.database
          tab.schema = conn.schema
          tab.subtitle = conn.database
        })
        .catch((err) => {
          tab.error = plainError(err)
        })
    }
    return tab
  }

  function closeTab(id: string): void {
    const i = tabs.value.findIndex((t) => t.id === id)
    if (i < 0) return
    tabs.value.splice(i, 1)
    if (activeTabId.value !== id) return
    // 关掉的正是当前标签：优先接右边那个，没有就接左边
    const next = tabs.value[i] ?? tabs.value[i - 1]
    activeTabId.value = next?.id ?? ''
    if (next) activateTab(next.id)
  }

  function closeOtherTabs(id: string): void {
    tabs.value = tabs.value.filter((t) => t.id === id)
    activateTab(id)
  }

  function closeTabsToRight(id: string): void {
    const i = tabs.value.findIndex((t) => t.id === id)
    if (i < 0) return
    tabs.value = tabs.value.slice(0, i + 1)
    activateTab(id)
  }

  function closeAllTabs(): void {
    tabs.value = []
    activeTabId.value = ''
  }

  /**
   * 打开视图 / 函数的定义标签。
   *
   * 同一个对象只开一个：反复双击同一个视图，回到原来那个标签就行 ——
   * 开两个一模一样的定义，改完哪份才算数会变成一道选择题。
   * 定义是异步读回来的，所以标签先建出来（编辑器立刻可用、标题立刻可见），
   * 读的过程用 running 表示；读失败把原因留在结果区，而不是把人挡在门外。
   */
  async function openSourceTab(target: SourceTarget & { connId: string }): Promise<WorkspaceTab | null> {
    const cfg = config.value.connections.find((c) => c.id === target.connId)
    if (!cfg) return null

    // MySQL 树节点的 schema 可能就是库名，可能干脆没有 —— 统一成字符串再比
    const schema = target.schema ?? ''
    const sig = `${target.connId}|${target.database ?? ''}|${schema}|${target.objectKind}|${target.name}`
    const dup = tabs.value.find(
      (t) =>
        t.kind === 'source' &&
        t.source &&
        `${t.connId}|${t.source.database ?? ''}|${t.source.schema}|${t.source.objectKind}|${t.source.name}` ===
          sig
    )
    if (dup) {
      activateTab(dup.id)
      return dup
    }

    const src: SourceTarget = {
      objectKind: target.objectKind,
      database: target.database,
      schema,
      name: target.name
    }
    const tab = makeTab({
      kind: 'source',
      connId: target.connId,
      title: target.name,
      subtitle: target.database,
      database: target.database,
      // 标签上的"位置"读 schema；MySQL 没有模式层，用库名兜底
      schema: schema || target.database,
      source: src
    })
    tabs.value.push(tab)
    activateTab(tab.id)

    tab.running = true
    try {
      const body = await withSid(target.connId, (sid) =>
        window.api.db.objectSource(sid, { ...src })
      )
      tab.sql = body.sql
      // 快照跟着刷新：此刻起"和读回来的一样"才算没改过
      tab.origin = body.sql
      tab.note = body.note ?? ''
      tab.error = ''
    } catch (err) {
      tab.error = plainError(err)
    } finally {
      tab.running = false
    }
    return tab
  }

  /**
   * 打开结构维护编辑器标签（表结构 / 对象属性 / 新建模式视图函数 / 建库）。
   *
   * 同一个对象重复双击要复用同一个标签：编辑到一半切走树再双击，
   * 再开一个空表单把没保存的东西盖掉，是很恼人的事。签名带上 form 与对象名，
   * 新建（没有名字）的按 form + 位置去重，编辑的再带上名字。
   */
  function openEditorTab(init: {
    connId: string
    database?: string
    schema?: string
    title: string
    editor: EditorTarget
  }): WorkspaceTab {
    const e = init.editor
    const sig = `${init.connId}|${init.database ?? ''}|${init.schema ?? ''}|${e.form}|${e.objectKind ?? ''}|${e.table ?? ''}|${e.name ?? ''}|${e.mode ?? ''}`
    const dup = tabs.value.find((t) => t.kind === 'editor' && editorSig(t) === sig)
    if (dup) {
      /*
       * 「新建 ×」类表单是一次性的：再点一次菜单里的「新建数据库」，
       * 用户要的是一张干净的表单，不是回到上次填到一半的那张。
       * 递增代数让视图重新挂载组件，表单跟着回到默认值（见 App.vue 的 :key）。
       * 编辑已有对象（表结构、视图定义）不能这么干 —— 那是同一份文档，草稿得留着。
       */
      if (isFreshForm(e)) dup.epoch = (dup.epoch ?? 0) + 1
      activateTab(dup.id)
      return dup
    }
    const tab = makeTab({
      kind: 'editor',
      connId: init.connId,
      title: init.title,
      subtitle: init.database,
      database: init.database,
      schema: init.schema,
      editor: e
    })
    tabs.value.push(tab)
    activateTab(tab.id)
    return tab
  }

  function editorSig(t: WorkspaceTab): string {
    const e = t.editor!
    return `${t.connId}|${t.database ?? ''}|${t.schema ?? ''}|${e.form}|${e.objectKind ?? ''}|${e.table ?? ''}|${e.name ?? ''}|${e.mode ?? ''}`
  }

  /**
   * 这张表单是不是「新建」——一次性、每次打开都该从空白开始。
   *
   * 反例是编辑已有东西：同一张表的结构、同一个视图的定义、同一个序列的属性。
   * 它们再点一次菜单只是"回到那张正在改的表"，草稿必须留着。
   */
  function isFreshForm(e: EditorTarget): boolean {
    if (e.form === 'database') return true
    // 新建模式 / 视图 / 函数是一次性的；「编辑模式」带着名字，草稿要留着
    if (e.form === 'create') return !e.name
    if (e.form === 'table') return !e.table
    if (e.form === 'object') return !e.name
    // 新建角色是一次性的：再点一次「新建角色」要一张干净表单，不是上次填了一半的
    if (e.form === 'role') return !e.name
    // 用户 / 表空间 / 文件组：name 有值 = 编辑那一个，草稿要留着；无值 = 新建，每次给干净的
    if (e.form === 'user' || e.form === 'tablespace' || e.form === 'filegroup') return !e.name
    // 扩展管理：每次打开都从服务端重新读目录，本就没有草稿，一律当新表单
    if (e.form === 'extension') return true
    // ES 索引设计器：带 name = 编辑那个索引；不带 = 新建，每次干净
    if (e.form === 'esIndex') return !e.name
    // 连接：编辑某条 = 同一份草稿（re 点只回到那张）；新建 = 每次给一张空表
    if (e.form === 'connection') return !e.name
    return false
  }

  /**
   * 树刷新信号：编辑器保存完对象后 bump 一下，ExplorerTree 收到就重挂对应层。
   *
   * 保存发生在右侧标签（App.vue），刷新树却在左侧组件里 —— 两者平级，
   * 靠这个计数器解耦，不需要互相持有引用。
   */
  const treeRevision = ref(0)
  function bumpTree(): void {
    treeRevision.value++
  }

  /**
   * 保存当前标签的视图 / 函数定义。
   *
   * 成功返回 true，失败把错误写在标签的 error 上（结果区看得见），
   * 并且**不动 origin** —— 保存没成功就不是"已保存"，
   * 标签上那个未保存的小点得留着，否则用户以为写进去了。
   */
  async function saveSourceTab(tab: WorkspaceTab | null = activeTab.value): Promise<boolean> {
    const src = tab?.source
    if (!tab || !src) return false
    if (!tab.sql.trim()) {
      tab.error = '定义不能为空'
      return false
    }
    tab.running = true
    tab.error = ''
    try {
      await withSid(tab.connId, (sid) =>
        window.api.db.saveObjectSource(sid, { ...src }, tab.sql)
      )
      tab.origin = tab.sql
      return true
    } catch (err) {
      tab.error = plainError(err)
      return false
    } finally {
      tab.running = false
    }
  }

  /**
   * 当前标签换一条连接。
   *
   * 只对查询标签有意义：换连接 = 换查询对象，旧结果必须丢掉，
   * 不然一条 206 的查询结果会挂在 155 的标签下面。
   */
  function retargetTab(connId: string): void {
    const t = activeTab.value
    if (!t) return
    const cfg = config.value.connections.find((c) => c.id === connId)
    const conn = open.value[connId]
    if (!cfg || !conn) return
    t.connId = connId
    t.connName = cfg.name
    t.dbKind = cfg.kind
    t.database = conn.database
    t.schema = conn.schema
    t.subtitle = conn.database
    t.result = null
    t.error = ''
    t.paging = null
    t.target = null
    t.meta = null
    activeId.value = connId
    void loadConnMeta()
  }

  async function switchDatabase(database: string): Promise<boolean> {
    const conn = activeConn.value
    if (!conn) return false
    /*
     * 点的就是当前这个库：不发 use（多余的一次往返），只记下"用户确实进来了"。
     * 树上那个高亮认这个标志 —— 连上时自带的库不算，用户点过才算。
     */
    if (conn.database === database) {
      conn.dbPicked = true
      /*
       * 标签上可能还空着 —— 树右键新建查询不再预设位置，用户在这一刻才真正选了库。
       * 会话没变，所以只补空着的那几个标签，不动已经写着值的位置（它们本来就对，
       * 而且这里不该顺带把模式清掉，换库才需要清）。
       */
      for (const t of tabs.value) {
        if (t.kind !== 'query' || t.connId !== activeId.value || t.database) continue
        t.database = database
        t.subtitle = database
      }
      return true
    }
    const ok = await window.api.db.use(conn.info.sessionId, database)
    if (ok) {
      conn.database = database
      conn.dbPicked = true
      // 换了库，原来那个模式大概率在这个库里不存在，先清掉再重问
      conn.schema = undefined
      /*
       * 标签上也记一份：标签栏的副标题、状态栏的位置串、以及重跑时拼的库名都读它。
       * 只改查询标签 —— 表 / 定义标签的库是"这个对象在哪"，不是"会话在哪"，
       * 在一个表标签上换库把它的位置串改掉，标签就跟数据对不上了。
       * 同步所有该连接的查询标签，不只是当前这一个：它们共用同一个会话。
       */
      syncQueryTabs(activeId.value, undefined, database)
      /*
       * 模式清单立刻重问，不排在结构快照后面。
       *
       * 结构快照 / 函数清单只服务补全，跑完要几百毫秒；模式清单是下拉里的选项，
       * 晚到就是"换库之后下拉空着"，跟这次修的建标签那个毛病是同一件事。
       */
      metaLoading.value = true
      void loadSchemas().finally(() => {
        metaLoading.value = false
      })
      void loadMeta()
    }
    return ok
  }

  /**
   * 切当前模式。
   *
   * 只在会话里改解析顺序（PG 的 search_path / 达梦的 set schema），不动连接本身，
   * 所以切回来是瞬间的、也不会丢临时表。
   */
  /**
   * 查询标签没有「自己的模式」。
   *
   * 它跑在这条连接的会话里，会话的 search_path 落在哪个模式，它就在哪个模式 ——
   * 以前模式是建标签时抄一份快照存进 `tab.schema`，于是三种情况都会脱节：
   * 连上之后才兜底成 public（标签停在"没有模式"）、在同一连接上再开一个查询标签、
   * 以及手动切模式只改了当时那个标签。标签栏的位置串读的正是 `tab.schema`，
   * 表现出来就是「下拉里写着 public，标签上却没有」。
   *
   * 所以会话模式一变就同步过来。表标签 / 定义标签各有自己的对象位置，一律不动。
   *
   * 库同理：会话换库之后，同一条连接上的查询标签全都落在新库里，标签上那串位置
   * 和重跑时拼的库名都得跟着换 —— 不然切回一个旧标签，它显示的库和它实际会跑在
   * 哪个库上是两回事。
   */
  function syncQueryTabs(
    connId: string,
    schema: string | undefined,
    database?: string
  ): void {
    for (const t of tabs.value) {
      if (t.kind !== 'query' || t.connId !== connId) continue
      t.schema = schema
      if (database !== undefined) {
        t.database = database
        t.subtitle = database
      }
    }
  }

  async function switchSchema(schema: string): Promise<boolean> {
    const conn = activeConn.value
    if (!conn) return false
    /*
     * 点的就是会话当前那个模式：不发 use（多余的一次往返），只补标签。
     * 树右键新建查询不预设位置，标签上可能还空着 —— 用户这一下才算是真的选了。
     */
    if (conn.schema === schema) {
      syncQueryTabs(activeId.value, schema)
      return true
    }
    const ok = await window.api.db.useSchema(conn.info.sessionId, schema)
    if (ok) {
      conn.schema = schema
      syncQueryTabs(activeId.value, schema)
    }
    return ok
  }

  /* ------------------------------------------------ 编辑器头上的库 / 模式下拉 */

  /**
   * 编辑器顶部那两个下拉的选项。
   *
   * 和资源树各查各的不一样：树是懒加载（点一层查一层），这里是"当前连接能选什么"，
   * 连上就得有。都做成失败静默 —— 下拉空着也还能用树，不该弹红条。
   */
  const databases = ref<string[]>([])
  const schemas = ref<string[]>([])
  /**
   * 库 / 模式清单正在读。
   *
   * 有些库（远程金仓的 `pg_database` 要两三秒）读完之前下拉是空的；
   * 界面拿它把"无数据"换成"正在读取…"，别让人以为这个连接坏了。
   */
  const metaLoading = ref(false)

  /**
   * 当前表还有几处没写库的改动。
   *
   * 由 ResultGrid 上报：草稿和"待删除行"都挂在**行号**上，一排序 / 一过滤
   * 整页就换了一批行，草稿会串到别人身上。列头排序在表格内部，自己能拦；
   * 排序条长在面板上，拿不到组件内部状态，所以让表格把计数放到 store 上。
   */
  const editPending = ref(0)

  async function loadDatabases(): Promise<void> {
    const conn = activeConn.value
    if (!conn) {
      databases.value = []
      schemas.value = []
      return
    }
    try {
      databases.value = await metaCall(conn, (sid) => window.api.db.databases(sid))
    } catch {
      databases.value = []
    }
    // 等它一并结束：库清单之后的模式清单也要排在同一队列里，才不会和补全元数据撞车
    await loadSchemas()
  }

  async function loadSchemas(): Promise<void> {
    const conn = activeConn.value
    if (!conn) {
      schemas.value = []
      return
    }
    try {
      schemas.value = await metaCall(conn, (sid) =>
        window.api.db.schemas(sid, conn.database || undefined)
      )
    } catch {
      schemas.value = []
    }
    /*
     * 会话自己得有个模式：补全、切库后重算都读它。
     * PG 系优先 public（99% 的表都在那儿），找不到就取第一个。
     *
     * 只记在会话上，不写进查询标签 —— 「没选就是没选」：这里解析出来的模式是内部
     * 记录，标签上的下拉仍然空着，等用户真的点一次才显示。
     */
    if (conn.schema && !schemas.value.includes(conn.schema)) conn.schema = undefined
    if (!conn.schema && schemas.value.length) {
      conn.schema = schemas.value.includes('public') ? 'public' : schemas.value[0]
    }
  }

  /**
   * 拉当前库的函数清单喂给补全。
   *
   * 失败一律静默吞掉：上游是系统表，权限不够或版本没这张视图都可能查不到，
   * 但「补全候选里少了函数」不是用户需要处理的错误，弹个红条只会添乱。
   */
  async function refreshFunctions(): Promise<void> {
    const conn = activeConn.value
    if (!conn) {
      functions.value = []
      return
    }
    const key = `${conn.info.sessionId}::${conn.database}`
    const hit = fnCache.get(key)
    if (hit) {
      functions.value = hit
      return
    }
    try {
      const list = await metaCall(conn, (sid) => window.api.db.functions(sid))
      /*
       * 等待期间可能已经切到别的连接/库了，别把旧库的函数刷到新库头上。
       * 判"是不是同一条连接"而不是"同一个会话对象"：中途被重连过也算同一条，
       * 只是缓存 key 要跟着换成新会话的 —— 旧 key 永远命中不了。
       */
      const live = activeConn.value
      if (!live || live.info.connectionId !== conn.info.connectionId) return
      fnCache.set(`${live.info.sessionId}::${live.database}`, list)
      functions.value = list
    } catch {
      functions.value = []
    }
  }

  /**
   * 元数据被外部改过（装 / 卸扩展、执行 DDL）后清缓存并重铺。
   *
   * 必须按**库**清：右键管理扩展的可能不是当前活跃库，
   * 拿当前库去清会把另一份快照误删，而真正过期的那份还留着。
   */
  function invalidateMeta(database?: string): void {
    const conn = activeConn.value
    if (!conn) return
    const db = database ?? conn.database
    const key = `${conn.info.sessionId}::${db}`
    structCache.delete(key)
    fnCache.delete(key)
    // 只有当前库才需要重铺 —— 后台库里多出来的函数不该出现在当前库的补全里
    if (db === conn.database) void loadMeta()
  }

  /**
   * 拉整库结构，喂给表名 / 列名补全。失败同样静默 —— 没有结构补全，
   * 关键字和函数补全照旧能用，不影响写 SQL。
   */
  async function refreshStructure(): Promise<void> {
    const conn = activeConn.value
    if (!conn) {
      structure.value = null
      return
    }
    const key = `${conn.info.sessionId}::${conn.database}`
    const hit = structCache.get(key)
    if (hit) {
      structure.value = hit
      return
    }
    try {
      const snap = await metaCall(conn, (sid) => window.api.db.structure(sid))
      const live = activeConn.value
      if (!live || live.info.connectionId !== conn.info.connectionId) return
      structCache.set(`${live.info.sessionId}::${live.database}`, snap)
      structure.value = snap
    } catch {
      structure.value = null
    }
  }

  /**
   * 补全需要的两份元数据一起拉。
   *
   * 串行，不并行：PG / 金仓的一个会话只有一条 client，两条语句同时塞进去会报
   * "client is already executing a query"（pg 9 起还会先甩一句 deprecation 警告）。
   * 两份数据都只是补全候选，晚几十毫秒没人察觉，比偶发一条莫名其妙的报错强。
   */
  function loadMeta(): Promise<void> {
    return refreshStructure().then(() => refreshFunctions())
  }

  /**
   * 换连接之后把库清单 / 模式清单 / 补全元数据一起刷新。
   *
   * **顺序是刻意的：先填用户看得见的那两个下拉，再在后台补结构和函数。**
   * 之前是"先补全、后下拉"，于是从建标签到模式可选之间要等结构快照 + 函数清单
   * + 库清单全跑完 —— 远程金仓上 `select datname from pg_database` 单条就两三秒，
   * 中途点开「模式」下拉就是一片"无数据"，看着像这个连接坏了。
   *
   * 这里不用再自己串行：主进程那条会话已经有闸门，语句按发出的先后来排队。
   */
  async function loadConnMeta(): Promise<void> {
    metaLoading.value = true
    /*
     * 先把旧连接的两份清单清掉。
     *
     * 不清的话，切到海保发之后下拉里还列着 214 的模式名 —— 比"空"更糟：
     * 空只是没读到，旧值会让人以为这里真有这些模式，选中就是一个"模式不存在"。
     */
    databases.value = []
    schemas.value = []
    try {
      // 模式要认库名，但它比库清单快一个数量级（200ms 档 vs 秒档），先发它
      await loadSchemas()
      await loadDatabases()
    } finally {
      metaLoading.value = false
    }
    // 结构快照 + 函数清单只服务补全，晚一点没人察觉，别挡住下拉
    void loadMeta()
  }

  /**
   * 会改动"有哪些表 / 哪些字段"的语句。
   * `truncate` / `comment` 不在此列 —— 它们不改结构，重铺一次快照要 200 多毫秒，不值。
   */
  const DDL_RE = /^\s*(?:\/\*[\s\S]*?\*\/\s*)*(create|alter|drop|rename)\b/i

  /* -------------------------------------------------------------------- 执行 */

  async function run(text: string): Promise<boolean> {
    /*
     * 抓住发起执行的那个标签，而不是"当前标签"。
     *
     * 多标签之后这条很关键：跑一条慢查询的当口切到别的标签看数据，
     * 结果必须回到发起它的那个标签里，不能糊到眼前这一份上。
     */
    const tab = activeTab.value
    // 这两个 return 以前是静默的 —— 界面上什么都没发生，用户只能以为自己没点到。
    // 现在把"为什么没跑"交回给调用方，由它给一句提示。
    if (!tab) return false
    const body = text.trim()
    if (!body) return false

    // 自己写 SQL 了就不再是"查看某张表"，分页回到前端切片模式
    tab.paging = null
    tab.target = null

    tab.running = true
    tab.error = ''
    try {
      /*
       * 连接的事交给 withConn：没连上就现连，掉过线就补一个会话。
       * 以前这里先判 `open[connId]` 是否存在、不存在就写一句"双击左侧的连接重连"——
       * 用户刚写了一屏 SQL，卡在这种提示上等于白写。
       *
       * 不传行数上限：结果有多少行就取回多少行（设置里已经没有这一项了）。
       * 想少取就在 SQL 里自己写 LIMIT —— 那才是能精确控制的地方。
       */
      tab.result = await withConn(tab.connId, (conn) =>
        window.api.sql.execute(conn.info.sessionId, body)
      )
      const failed = tab.result.results.find((r) => r.error)
      if (failed?.error) tab.error = failed.error

      /*
       * 跑过 DDL 就把元数据缓存作废、重铺一遍。
       *
       * 不然会撞上很别扭的一幕：刚 `create table` 建完，切到新窗口想写查询，
       * 表名和字段在补全里一个都出不来 —— 因为快照还是建表之前那一份。
       * 只在真的改了结构时才重查，普通 select 不受影响。
       */
      if (tab.result.results.some((r) => !r.error && DDL_RE.test(r.statement))) {
        invalidateMeta(tab.database || undefined)
      }
    } catch (err) {
      // 连不上 / 会话断了 / 参数不合法这类"没进到语句执行"的错误
      tab.error = plainError(err)
      tab.result = null
    } finally {
      tab.running = false
    }
    return true
  }

  async function cancel(): Promise<boolean> {
    const tab = activeTab.value
    const conn = tab ? open.value[tab.connId] : activeConn.value
    if (!conn) return false
    return window.api.sql.cancel(conn.info.sessionId)
  }

  /** 清空结果区：新开一个查询时用，免得旧结果挂在那儿被误读 */
  function clearResult(): void {
    result.value = null
    lastError.value = ''
    tablePaging.value = null
    tableTarget.value = null
    tableMeta.value = null
  }

  /* ------------------------------------------------------ 查看表数据（服务端分页） */

  /**
   * 右键「查看数据」的入口。
   *
   * 和编辑器执行的区别就在分页：表可能几百万行，一次性 select 回来只为了显示 50 条
   * 既慢又占内存，所以这里先 ① count(*) 拿总数，② 只取第一页。
   * 翻页时由 ResultGrid 喊 `load(offset, limit)`，再真正发一条带 limit/offset 的查询。
   */
  async function openTableView(target: {
    connId: string
    database?: string
    schema?: string
    table: string
  }): Promise<void> {
    const cfg = config.value.connections.find((c) => c.id === target.connId)
    if (!cfg) return
    /*
     * 没有会话就直接连（连接动作在下面 withConn 里做）。
     * 这里只取一下"已知的库名"给标签副标题用 —— 连不上的话标签照样开，
     * 错误落在结果区，用户能看清是哪条连接出的问题。
     */
    const known = open.value[target.connId]

    // 同一张表已经开着就回到那个标签并重查一遍（数据可能已经变了），不另开一个
    const sig = `${target.connId}|${target.database ?? ''}|${target.schema ?? ''}|${target.table}`
    const dup = tabs.value.find(
      (t) =>
        t.kind === 'table' &&
        `${t.connId}|${t.database ?? ''}|${t.schema ?? ''}|${t.table}` === sig
    )

    const ident = qualifiedName(cfg.kind, target)
    // "全部"在服务端分页里没有意义，0 兜底成默认页大小
    const limit = readPageSize() || 50
    const wrap = (e: unknown) =>
      (e as Error).message
        .replace(/^Error invoking remote method '[^']+': /, '')
        .replace(/^Error: /, '')
    // MySQL 没有模式层，用库名兜底 —— 后面对外键、列的查询都按这个当命名空间
    const schema = target.schema ?? target.database ?? ''
    const t: TableTarget = {
      connId: target.connId,
      database: target.database,
      schema,
      table: target.table,
      ident
    }

    const tab =
      dup ??
      makeTab({
        kind: 'table',
        connId: target.connId,
        title: target.table,
        subtitle: target.database ?? known?.database,
        database: target.database,
        schema,
        table: target.table
      })
    if (dup) {
      tab.subtitle = target.database ?? known?.database
      tab.database = target.database
      tab.schema = schema
    }
    // markRaw：翻了页还要拿它跟异步回来的元数据做引用比较，被代理就永远不相等
    tab.target = markRaw(t)
    tab.result = null
    tab.error = ''
    tab.paging = null
    tab.meta = null
    tab.running = true
    if (!dup) tabs.value.push(tab)
    activateTab(tab.id)

    try {
      let sid = ''
      let total = 0
      /*
       * 连接和查询一起交给 withConn：会话掉了（比如这台库刚重启过）就自动补一个，
       * 而不是让用户看着"表就在树里、点开却说没连接"。
       */
      const page = await withConn(target.connId, async (conn) => {
        sid = conn.info.sessionId
        /*
         * PG 一个连接只绑一个库，跨库查询是做不到的。
         * 用户可能正停在 landrevive_qz 上，却右键了 rest 库里的表 ——
         * 不先切过去的话，`select * from "workspace"."big_numbers"` 会直接报
         * "relation does not exist"，而表明明就在眼前。
         *
         * 重连过之后新会话落在配置里的默认库上，所以这一步放在 withConn 里面做。
         */
        await useDbOf(conn, target.database)

        // 列清单先取：MySQL 要靠它决定哪些列包 ST_AsText，顺带把真实类型带回来给列头。
        // 取不到就退回 `select *` —— 少个格式化，总比打不开表强
        const cols = await window.api.db
          .columns(sid, t.database, t.schema, t.table)
          .catch(() => [] as ColumnInfo[])
        t.cols = cols
        const list = selectList(cfg.kind, cols)

        const where = whereOf(cfg.kind, t.filter)
        const counted = await window.api.sql.execute(sid, `select count(*) from ${ident}${where}`, 1)
        const first = counted.results[0]
        if (first?.error) throw new Error(first.error)
        total = Number(first?.rows?.[0]?.[0] ?? 0)

        return window.api.sql.execute(
          sid,
          `select ${list}\n  from ${ident}${where}${orderByOf(cfg.kind, t.sorts)}\n limit ${limit} offset 0`
        )
      })
      applyColumnTypes(page, t.cols ?? [])
      tab.result = page
      const failed = page.results.find((r) => r.error)
      if (failed?.error) tab.error = failed.error

      tab.paging = {
        total,
        offset: 0,
        limit,
        // 翻页要认准这个标签：翻页过程中切走，也不能把数据塞到别人身上
        load: (offset, size) => loadTablePage(tab, offset, size)
      }

      /*
       * 主键 / 外键放到数据出来之后异步补 —— 元数据要多打两次库，
       * 卡在数据前面会让"查看数据"多等一下，而它只影响能不能编辑。
       */
      void loadTableMeta(tab, t, sid)
    } catch (err) {
      tab.error = wrap(err)
      tab.result = null
      tab.paging = null
      tab.target = null
    } finally {
      tab.running = false
    }
  }

  /**
   * Redis：双击一个 key，把它的内容摊到结果区。
   *
   * 不分页 —— Redis 没有 limit/offset 这回事，每种类型取多少条由驱动定死
   * （hash 1000、list 1000、zset 1000、stream 200），超出部分只标一句"只显示了一部分"。
   * 也不挂 tableTarget：这里没有表，行内编辑自然不适用。
   */
  async function openRedisValue(target: {
    connId: string
    database?: string
    key: string
  }): Promise<void> {
    const conn = open.value[target.connId]
    if (!conn) return
    const db = redisDbName(target.database)

    // 同一个 key 已经开着就回到那个标签，不重复开
    const dup = tabs.value.find(
      (t) =>
        t.kind === 'redisKey' &&
        t.connId === target.connId &&
        t.key === target.key &&
        (t.database ?? '0') === db
    )
    const tab =
      dup ??
      makeTab({
        kind: 'redisKey',
        connId: target.connId,
        title: target.key,
        subtitle: `库 ${db}`,
        database: db,
        key: target.key
      })
    if (!dup) tabs.value.push(tab)
    tab.result = null
    tab.error = ''
    tab.paging = null
    tab.target = null
    tab.meta = null
    tab.running = true
    activateTab(tab.id)

    try {
      if (conn.database !== db) {
        const ok = await window.api.db.use(conn.info.sessionId, db)
        if (ok) {
          conn.database = db
          conn.dbPicked = true
        }
      } else {
        conn.dbPicked = true
      }
      const v = await window.api.redis.value(conn.info.sessionId, db, target.key)
      const ttl = v.ttl === -1 ? '永久' : v.ttl === -2 ? '已过期' : `${v.ttl}s`
      tab.result = {
        results: [
          {
            statement: `${v.type} ${v.key}\nTTL ${ttl}${v.truncated ? ' · 超过上限，只显示了一部分' : ''}`,
            columns: v.columns.map((name) => ({ name, dataType: '' })),
            rows: v.rows,
            rowCount: v.rows.length,
            durationMs: 0
          }
        ],
        durationMs: 0
      }
    } catch (err) {
      tab.error = (err as Error).message
        .replace(/^Error invoking remote method '[^']+': /, '')
        .replace(/^Error: /, '')
      tab.result = null
    } finally {
      tab.running = false
    }
  }

  /**
   * Redis：双击一个库，把整个库的 key 连同值摘要摊成一张表。
   *
   * 和 openRedisValue 的分工：那边是**单个 key 的完整内容**，这边是**整个库的概览**。
   * 之所以需要后者：一个库动辄几十万 key，指望用户在树上一个个展开、一个个双击不现实；
   * 双击库名直接出一张 KEY / VALUE 列表，"这库里到底放了什么"一眼就能扫过去。
   *
   * 一次最多 300 个（SCAN 攒够就停），值只给预览 —— 完整内容还是点树上的 key。
   */
  async function openRedisDb(target: { connId: string; database?: string }): Promise<void> {
    const conn = open.value[target.connId]
    if (!conn) return
    const db = redisDbName(target.database)

    const dup = tabs.value.find(
      (t) => t.kind === 'redis' && t.connId === target.connId && (t.database ?? '0') === db
    )
    const tab =
      dup ??
      makeTab({
        kind: 'redis',
        connId: target.connId,
        title: `库 ${db}`,
        subtitle: '扫描中…',
        database: db
      })
    if (!dup) tabs.value.push(tab)
    tab.result = null
    tab.error = ''
    tab.paging = null
    tab.target = null
    tab.meta = null
    tab.running = true
    activateTab(tab.id)

    try {
      if (conn.database !== db) {
        const ok = await window.api.db.use(conn.info.sessionId, db)
        if (ok) {
          conn.database = db
          conn.dbPicked = true
        }
      } else {
        conn.dbPicked = true
      }
      const page = await window.api.redis.kv(conn.info.sessionId, db)
      const hint = page.more ? ' · 库里还有更多 key 没扫到' : ''
      tab.subtitle = `${page.rows.length} keys${page.more ? '+' : ''}`
      tab.result = {
        results: [
          {
            statement: `${db} · ${page.rows.length} 个 key${hint}\n值列是预览：string 前 160 字符、集合前 4 个元素；右键某一行看完整内容、删 key`,
            columns: [
              { name: 'key', dataType: '' },
              { name: 'type', dataType: '' },
              { name: 'value', dataType: '' }
            ],
            rows: page.rows.map((r) => [r.key, r.type, r.value]),
            rowCount: page.rows.length,
            durationMs: 0
          }
        ],
        durationMs: 0
      }
    } catch (err) {
      tab.error = (err as Error).message
        .replace(/^Error invoking remote method '[^']+': /, '')
        .replace(/^Error: /, '')
      tab.result = null
    } finally {
      tab.running = false
    }
  }

  /** 翻页：真的发一条 limit/offset 查询，不是切内存数组 */
  async function loadTablePage(
    tab: WorkspaceTab,
    offset: number,
    limit: number
  ): Promise<void> {
    const t = tab.target
    if (!t) return
    // 过滤条件挂在 target 上，翻页时照抄 —— 否则第 2 页会突然把整表捞出来
    const cfg = config.value.connections.find((c) => c.id === t.connId)
    const where = cfg ? whereOf(cfg.kind, t.filter) : ''
    const order = cfg ? orderByOf(cfg.kind, t.sorts, tab.meta?.keyColumns) : ''

    tab.running = true
    try {
      // 翻页时的连接同样是"没有就连、掉了就补"：翻到第 3 页忽然说没连接最招人烦
      const page = await withConn(t.connId, async (conn) => {
        await useDbOf(conn, t.database)
        return window.api.sql.execute(
          conn.info.sessionId,
          `select ${cfg ? selectList(cfg.kind, t.cols ?? []) : '*'}\n  from ${t.ident}${where}${order}\n limit ${limit} offset ${offset}`
        )
      })
      applyColumnTypes(page, t.cols ?? [])
      tab.result = page
      const failed = page.results.find((r) => r.error)
      tab.error = failed?.error ?? ''
      if (tab.paging) tab.paging = { ...tab.paging, offset, limit }
    } catch (err) {
      // 翻页失败不该把已有的一页清掉，报个错让人留在原地
      tab.error = plainError(err)
    } finally {
      tab.running = false
    }
  }

  /**
   * 过滤栏「应用」：换掉条件，然后把这一页重新查一遍。
   *
   * 刻意不在前端筛已有行：一页只有 50 行，前端筛等于告诉用户"这 50 行里没有"，
   * 而他要问的是整张表里有没有。所以条件交给数据库，count 和分页跟着一起变。
   */
  async function applyTableFilter(filter: FilterState | null): Promise<void> {
    const tab = activeTab.value
    const t = tab?.target
    if (!tab || !t) return

    const kept = filter ? pruneFilter(filter) : null
    t.filter = kept ?? undefined
    await reloadTable(tab)
  }

  /**
   * 列头点排序：设置/清除排序后从第一页重查。
   *
   * 排序必须交给数据库。只把当前这一页在内存里重排，用户翻到第 2 页会看到
   * 完全对不上的顺序，还会以为排序坏了 —— 一页 50 行里根本没有"全表最大值"。
   *
   * `append` 是给 Shift + 点击用的：追加成第二、第三排序条件，
   * 不追加时整组替换 —— 平时的直觉仍然是"点哪列就按哪列排"。
   */
  async function applyTableSort(
    column: string,
    dir: 'asc' | 'desc' | null,
    append = false
  ): Promise<void> {
    const tab = activeTab.value
    const t = tab?.target
    if (!tab || !t) return
    const cur = t.sorts ?? []
    let next: SortSpec[]
    if (!dir) next = cur.filter((s) => s.column !== column)
    else if (append) {
      const i = cur.findIndex((s) => s.column === column)
      next = i >= 0 ? cur.map((s, k) => (k === i ? { column, dir } : s)) : [...cur, { column, dir }]
    } else next = [{ column, dir }]
    t.sorts = next.length ? next : undefined
    await reloadTable(tab)
  }

  /**
   * 排序条「应用」：整组条件换掉再重查。
   *
   * 和过滤条同一套路数 —— 条件写进 TableTarget，翻页、重连、提交改动都照抄，
   * 不是只改当前这一页的显示顺序。
   */
  async function setTableSorts(list: SortSpec[]): Promise<void> {
    const tab = activeTab.value
    const t = tab?.target
    if (!tab || !t) return
    const clean = list.filter((s) => !!s.column)
    t.sorts = clean.length ? clean : undefined
    await reloadTable(tab)
  }

  /**
   * 重查当前表的第一页（过滤变了、排序变了、批量提交完了都要走这里）。
   *
   * 和 openTableView 的区别：不切库、不建标签，只负责"用当前条件和当前页大小再查一次"，
   * 查询失败时把错误留在面板上，不清掉上一次的数据。
   */
  async function reloadTable(tab: WorkspaceTab): Promise<void> {
    // 地图标签没有"页"：过滤 / 排序 / 重连之后走的是重取一批要素那条路
    if (tab.kind === 'map') {
      await loadMapFeatures(tab)
      return
    }
    const t = tab.target
    if (!t) return
    const cfg = config.value.connections.find((c) => c.id === t.connId)
    if (!cfg) return

    const limit = tab.paging?.limit ?? (readPageSize() || 50)
    const where = whereOf(cfg.kind, t.filter)
    const order = orderByOf(cfg.kind, t.sorts, tab.meta?.keyColumns)

    tab.running = true
    try {
      let total = 0
      // 刷新、筛选、排序都是只读动作：连接没了直接补一个，查出来的才是用户想看的那一页
      const page = await withConn(t.connId, async (conn) => {
        const sid = conn.info.sessionId
        await useDbOf(conn, t.database)

        // 重查顺带刷新列清单：表刚加过列的话，刷新一下就该看得见
        const cols = await window.api.db
          .columns(sid, t.database, t.schema, t.table)
          .catch(() => t.cols ?? [])
        t.cols = cols

        const counted = await window.api.sql.execute(
          sid,
          `select count(*) from ${t.ident}${where}`,
          1
        )
        const first = counted.results[0]
        if (first?.error) throw new Error(first.error)
        total = Number(first?.rows?.[0]?.[0] ?? 0)

        return window.api.sql.execute(
          sid,
          `select ${selectList(cfg.kind, cols)}\n  from ${t.ident}${where}${order}\n limit ${limit} offset 0`
        )
      })
      applyColumnTypes(page, t.cols ?? [])
      tab.result = page
      const failed = page.results.find((r) => r.error)
      tab.error = failed?.error ?? ''
      tab.paging = {
        total,
        offset: 0,
        limit,
        load: (offset, size) => loadTablePage(tab, offset, size)
      }
    } catch (err) {
      tab.error = plainError(err)
    } finally {
      tab.running = false
    }
  }

  /* ---------------------------------------------------------------- 地图查看 */

  function emptyMapState(): MapState {
    return {
      fields: [],
      field: '',
      features: [],
      props: [],
      total: 0,
      withGeom: 0,
      loading: false,
      error: '',
      note: ''
    }
  }

  /** 列类型 → 空间字段描述。不是空间列返回 null */
  function mapFieldOf(col: ColumnInfo, kind: DbKind): MapField | null {
    if (!isSpatialType(col.dataType, kind)) return null
    const p = parseSpatialType(col.dataType)
    if (!p) return null
    /*
     * SRID 两个来源：PG 从类型串里带出来（`geometry(Point,4527)`），
     * MySQL 在单独一列 `srs_id` 里。两个都认，缺了就当没声明。
     */
    const srid = p.srid ?? col.srid
    return {
      name: col.name,
      type: col.dataType,
      geomType: p.geomType,
      base: p.base,
      srid,
      /*
       * MySQL 的 ST_Transform 要求 SRS 定义里带 TOWGS84，国内的 4527 / 4490
       * 大多没有 —— 实测直接报 `Transformation from SRID 4527 is not supported`。
       * 这种列只能原样把米制坐标吐出来，画出来是贴在 (0,0) 附近的垃圾，
       * 所以标一下，界面上明说"转不了"，而不是让人对着空画布猜。
       */
      noTransform: isMysqlLike(kind) && !!srid && srid !== 4326,
      // 达梦列类型里看不到 SRID，但几何自带，ST_Transform 会自己认（也别误报"未声明 SRID"）
      sridAuto: kind === 'dm' && !srid
    }
  }

  /**
   * 取几何用的表达式：统一出 WGS84 的 GeoJSON。
   *
   * PG 系：4527 / 4547 这类 CGCS2000 高斯克吕格坐标是米制东坐标，必须先
   * `ST_Transform(...,4326)`；4326 / 4490（CGCS2000 经纬度）就不用转 ——
   * 4490 和 4326 差的是基准（厘米级），落到地图上肉眼看不出来，
   * 不必为此多跑一次 proj 库（有些库还没装 4490 的转换参数，一转就报错）。
   *
   * MySQL 8：ST_AsGeoJSON 直接按 SRID 输出，轴序由它自己按规范摆成 lon,lat，
   * 所以这里不套 ST_Transform（5.7 没有这个函数，套了整条语句就废了）。
   */
  function geojsonExpr(kind: DbKind, field: MapField): string {
    const q = quoteIdent(kind, field.name)
    if (kind === 'postgres' || kind === 'kingbase') {
      const projected = field.srid !== undefined && field.srid !== 4326 && field.srid !== 4490
      // 7 位小数 ≈ 1cm，够规划图斑用；再多只是把几十 MB 的 JSON 往 IPC 里灌
      return projected ? `ST_AsGeoJSON(ST_Transform(${q}, 4326), 7)` : `ST_AsGeoJSON(${q}, 7)`
    }
    /*
     * 达梦 DMGEO2：SRID 存在几何对象自己身上（4527 这类米制坐标必须先转 4326），
     * `ST_Transform` 无需我们告诉它源坐标系；输出与 PostGIS 一样是经纬度的
     * GeoJSON（已实测 4527 → 118.57,24.91，且 4326 再转一次是恒等）。
     */
    if (kind === 'dm') {
      return `DMGEO2.ST_AsGeoJSON(DMGEO2.ST_Transform(${q}, 4326))`
    }
    return `ST_AsGeoJSON(${q})`
  }

  /**
   * 右键「地图查看」的入口。
   *
   * 和「查看数据」并排，但不共用一个标签：一边是两维表格、一边是地图，
   * 开着同一张表的两种看法是常态（改属性看表、核位置看地图）。
   * 同一张表再点一次就回到原来那个地图标签，并保留已选的空间字段。
   */
  async function openMapView(target: {
    connId: string
    database?: string
    schema?: string
    table: string
  }): Promise<void> {
    const cfg = config.value.connections.find((c) => c.id === target.connId)
    if (!cfg) return
    const known = open.value[target.connId]

    const sig = `${target.connId}|${target.database ?? ''}|${target.schema ?? ''}|${target.table}`
    const dup = tabs.value.find(
      (t) =>
        t.kind === 'map' &&
        `${t.connId}|${t.database ?? ''}|${t.schema ?? ''}|${t.table}` === sig
    )

    const schema = target.schema ?? target.database ?? ''
    const ident = qualifiedName(cfg.kind, target)
    const t: TableTarget = {
      connId: target.connId,
      database: target.database,
      schema,
      table: target.table,
      ident
    }
    const tab =
      dup ??
      makeTab({
        kind: 'map',
        connId: target.connId,
        title: target.table,
        subtitle: target.database ?? known?.database,
        database: target.database,
        schema,
        table: target.table
      })
    if (dup) {
      tab.subtitle = target.database ?? known?.database
      tab.database = target.database
      tab.schema = schema
    }
    const prevField = tab.map?.field ?? ''
    /*
     * 复用已有标签时把过滤条件接过来：用户可能刚在地图上筛出某个街道，
     * 切去别处再右键回来，条件不该莫名其妙消失。
     */
    if (dup?.target?.filter) t.filter = structuredClone(dup.target.filter)
    tab.target = markRaw(t)
    tab.result = null
    tab.error = ''
    tab.paging = null
    tab.meta = null
    if (!tab.map) tab.map = emptyMapState()
    tab.running = true
    if (!dup) tabs.value.push(tab)
    activateTab(tab.id)

    try {
      /*
       * 记下"实际是在哪个库上读的列"。切库失败时 useDbOf 只是静默不改 conn.database，
       * 于是这条查询跑到另一个库上、读回零列 —— 表现就是「明明有 geometry 却说没有」。
       */
      let liveDb = ''
      const cols = await withConn(target.connId, async (conn) => {
        await useDbOf(conn, target.database)
        liveDb = conn.database ?? ''
        return window.api.db.columns(conn.info.sessionId, target.database, schema, target.table)
      })
      /*
       * 列清单要换一个新对象挂回标签，不能只改 `t.cols`。
       *
       * tab.target 是 markRaw 的（几千个图斑的坐标进来会被代理拖慢），
       * 而地图左侧 / 顶部过滤条都是靠 target.cols 算出来的 —— 改一个非响应式
       * 对象上的字段，computed 不会重算。实测就是：地图已经画出来了，
       * 过滤条却整条消失（初始化那一刻 cols 还是空的，filterCols 被缓存成 []）。
       */
      tab.target = markRaw({ ...t, cols })
      const map = tab.map
      const fields = cols
        .map((c) => mapFieldOf(c, cfg.kind))
        .filter((f): f is MapField => !!f)
      map.fields = fields
      // 属性列只带一屏弹窗看得完的量：几十个字段的表全塞进来，光是 JSON 就几 MB
      map.props = cols
        .filter((c) => !isSpatialType(c.dataType, cfg.kind))
        .map((c) => c.name)
        .slice(0, 24)

      if (!fields.length) {
        map.field = ''
        map.features = markRaw([])
        map.total = 0
        map.withGeom = 0
        tab.error = ''
        /*
         * 空遮罩上说清"为什么"：一句话"没有空间字段"在两种完全不同的情况下都会出现，
         * 不区分就等于让用户去怀疑软件。库对不上是最常见的一种 —— 那时是一列都没读到。
         */
        map.note = !cols.length
          ? target.database && liveDb && liveDb !== target.database
            ? `会话没切到 ${target.database} 库（当前在 ${liveDb}），所以没读到 ${schema}.${target.table} 的列`
            : `没读到 ${schema}.${target.table} 的列 —— 这张表可能不在当前库 / 模式下，或者没有读权限`
          : `读到 ${cols.length} 列，没有 geometry / geography：` +
            cols
              .slice(0, 6)
              .map((c) => `${c.name} ${c.dataType}`)
              .join('、') +
            (cols.length > 6 ? '…' : '')
        return
      }
      map.note = ''
      // 复用时保留用户上次选的那个字段（表里可能有 地块面 / 中心点 两个）
      map.field = fields.some((f) => f.name === prevField) ? prevField : fields[0].name
      await loadMapFeatures(tab)
    } catch (err) {
      // 读列就失败（连不上 / 没权限）：错误要落到地图上，不能让人看到一句
      // "这个对象没有空间字段" —— 那是在冤枉这张表
      tab.error = plainError(err)
      if (tab.map) tab.map.error = tab.error
    } finally {
      tab.running = false
      if (tab.map) tab.map.loading = false
    }
  }

  /**
   * 按当前空间字段 + 当前过滤条件取一批要素。
   *
   * 不分页，也不设上限：地图要看的是整体分布，翻页翻出来的"前 50 个图斑"没有意义，
   * 只画一半同样是假象（那块地看着真的没图斑）。要少画就自己加过滤条件 ——
   * 多少行就画多少行，图上的"总 / 有几何 / 已绘"三个数字就是核对用的。
   */
  async function loadMapFeatures(tab: WorkspaceTab): Promise<void> {
    const m = tab.map
    const t = tab.target
    if (!m || !t || !m.field) return
    const cfg = config.value.connections.find((c) => c.id === t.connId)
    if (!cfg) return
    const field = m.fields.find((f) => f.name === m.field)
    if (!field) return

    m.loading = true
    m.error = ''
    tab.running = true
    try {
      // buildWhere 要的是一份完整状态；没有过滤条件就是空串（不传 undefined 进去）
      const body = t.filter ? buildWhere(cfg.kind, t.filter) : ''
      const filterWhere = body ? ` where ${body}` : ''
      const g = quoteIdent(cfg.kind, field.name)

      const page = await withConn(t.connId, async (conn) => {
        const sid = conn.info.sessionId
        await useDbOf(conn, t.database)

        // 一条语句拿两个数：总行数（跟数据表那边 count(*) 的口径一致）
        // 和几何非空的行数（地图上真正能画的量）。PG 一个会话只能串行执行，
        // 所以这里必须一次查完，不能 Promise.all 两条。
        const counted = await window.api.sql.execute(
          sid,
          `select count(*), count(${g}) from ${t.ident}${filterWhere}`,
          1
        )
        const c0 = counted.results[0]
        if (c0?.error) throw new Error(c0.error)
        m.total = Number(c0?.rows?.[0]?.[0] ?? 0)
        m.withGeom = Number(c0?.rows?.[0]?.[1] ?? 0)

        const cond = [`${g} is not null`]
        if (body) cond.push(`(${body})`)
        const attrs = m.props.map((n) => quoteIdent(cfg.kind, n)).join(', ')
        const sql =
          `select ${geojsonExpr(cfg.kind, field)} as "__geom"${attrs ? ', ' + attrs : ''}\n` +
          `  from ${t.ident}\n where ${cond.join(' and ')}`
        // 不传行数上限：这个字段有多少行几何就画多少行
        return window.api.sql.execute(sid, sql)
      })

      const r = page.results[0]
      if (!r) throw new Error('没有返回结果')
      if (r.error) throw new Error(r.error)

      const gi = r.columns.findIndex((c) => c.name === '__geom')
      if (gi < 0) throw new Error('几何列没有取回来')
      const names = r.columns.map((c) => c.name)
      const features: MapFeatureItem[] = []
      for (const row of r.rows) {
        const txt = row[gi]
        if (typeof txt !== 'string' || !txt) continue
        let geometry: unknown
        try {
          geometry = JSON.parse(txt)
        } catch {
          // 空几何 / 无效几何：ST_AsGeoJSON 会给 null 或坏串，跳过就好，不必整批失败
          continue
        }
        if (!geometry) continue
        const props: Record<string, Cell> = {}
        for (let i = 0; i < names.length; i++) {
          if (i !== gi) props[names[i]] = row[i]
        }
        features.push({ geometry, props })
      }

      /*
       * markRaw：一个要素集可能上百 MB（几千个图斑的顶点）。
       * 存进响应式标签前不拍平，Vue 会为每个坐标数组建立 Proxy ——
       * 那是几百毫秒的卡顿，而这批数据落地之后只会整批替换。
       */
      m.features = markRaw(features)
    } catch (err) {
      m.error = plainError(err)
      m.features = markRaw([])
    } finally {
      m.loading = false
      tab.running = false
    }
  }

  /** 左侧切空间字段：换字段重取，地图组件那边会自动缩放到新数据 */
  async function setMapField(name: string): Promise<void> {
    const tab = activeTab.value
    if (!tab?.map || tab.map.field === name) return
    tab.map.field = name
    await loadMapFeatures(tab)
  }

  /** 侧栏「重新取数」/ 过滤条件变了之后重查当前字段 */
  async function reloadMap(tab: WorkspaceTab = activeTab.value as WorkspaceTab): Promise<void> {
    if (!tab || tab.kind !== 'map') return
    await loadMapFeatures(tab)
  }

  /* ------------------------------- 空间字段索引（树上的图标 / 右键「地图查看」） */

  /**
   * 矢量表的几何类别。树上的图标按它分四种，右键菜单按"有没有"决定要不要摆
   * 「地图查看」。
   *
   * `point` / `line` / `polygon` 是确定的单类；`geom` 是"读出来是 GEOMETRY、
   * GEOMETRYCOLLECTION，或者一张表里好几列几何类型还不一样" —— 归到一类，
   * 因为这时候画什么图形都是猜。
   */
  type VecKind = 'point' | 'line' | 'polygon' | 'geom'

  /**
   * `连接|库|模式` → 表名（全小写）→ 几何类别。
   *
   * 为什么要这么一个缓存：树上的表节点是叶子，绘制图标时手里只有表名，
   * 而"这张表是点还是面"得问库。一条查询就能把这个模式全查出来，
   * 比每张表单查一次划算 —— 展开「数据表」时就顺手拉一次。
   * 键不存在表示还没查过（图标先按普通表画）；空对象表示查过了、一张矢量表都没有。
   */
  const spatialIdx = ref<Record<string, Record<string, VecKind>>>({})
  const spatialBusy = new Set<string>()

  function spatialKey(connId: string, database?: string, schema?: string): string {
    return `${connId}|${database ?? ''}|${schema ?? ''}`
  }

  /** GEOMETRY 类型名 → 树上的图标类别。MULTIPOLYGON 也归 polygon */
  function vecKindOf(geomType: string): VecKind {
    const g = geomType.toUpperCase()
    if (g.includes('POLYGON')) return 'polygon'
    if (g.includes('LINE')) return 'line'
    if (g.includes('POINT')) return 'point'
    return 'geom'
  }

  /**
   * PostgreSQL 的 `point` 是内置类型，information_schema 里只有 PostGIS 才叫 geometry。
   *
   * 这里要的是**每张表**（可能有多列几何）的几何类型，所以不能只看
   * information_schema.columns.udt_name —— 那只有 `geometry`，没有子类型。
   * 直接读 pg_attribute 的 format_type，和「地图查看」读列用的是同一个口径。
   */
  async function ensureSpatialIndex(
    connId: string,
    database?: string,
    schema?: string
  ): Promise<void> {
    const cfg = config.value.connections.find((c) => c.id === connId)
    if (!cfg) return
    const key = spatialKey(connId, database, schema)
    if (spatialIdx.value[key] || spatialBusy.has(key)) return
    if (cfg.kind !== 'postgres' && cfg.kind !== 'kingbase' && cfg.kind !== 'dm' && !isMysqlLike(cfg.kind)) return

    spatialBusy.add(key)
    try {
      const ns = (schema ?? database ?? '').replace(/'/g, "''")
      const sql =
        cfg.kind === 'dm'
          ? // 达梦新版本数据字典里空间列已经给出具体子类型（ST_POINT / ST_MULTIPOLYGON …），
            // 老版本可能还是笼统的 ST_GEOMETRY —— 用 like 一起兜住，统一交给 parseSpatialType
            `select table_name as t, data_type as dt
               from all_tab_columns
              where owner = '${ns}'
                and (data_type like 'ST_%' or data_type = 'SDO_GEOMETRY')`
          : isMysqlLike(cfg.kind)
          ? `select table_name as t, column_type as dt
               from information_schema.columns
              where table_schema = '${ns}'
                and data_type in ('geometry','point','linestring','polygon',
                                  'multipoint','multilinestring','multipolygon','geometrycollection')`
          : `select c.relname as t, format_type(a.atttypid, a.atttypmod) as dt
               from pg_attribute a
               join pg_class c on c.oid = a.attrelid
               join pg_namespace n on n.oid = c.relnamespace
               join pg_type ty on ty.oid = a.atttypid
              where n.nspname = '${ns}'
                and ty.typname in ('geometry','geography')
                and a.attnum > 0 and not a.attisdropped`
      const map = await withConn(connId, async (conn) => {
        await useDbOf(conn, database)
        const r = await window.api.sql.execute(conn.info.sessionId, sql, 20000)
        const res = r.results[0]
        // 查询失败（老版本没有这两列 / 没权限）就不写缓存，下次再试
        if (!res || res.error) return null
        const out: Record<string, VecKind> = {}
        for (const row of res.rows) {
          const name = String(row[0] ?? '').toLowerCase()
          if (!name) continue
          const p = parseSpatialType(String(row[1] ?? ''))
          const kind = vecKindOf(p?.geomType ?? 'GEOMETRY')
          /*
           * 一张表可能有多列几何（地块面 + 中心点）。类型一致就用那一类，
           * 不一致说明这表同时有点有面 —— 归 geom，图标别替用户下结论。
           */
          const prev = out[name]
          out[name] = prev && prev !== kind ? 'geom' : kind
        }
        return out
      })
      if (map) spatialIdx.value = { ...spatialIdx.value, [key]: map }
    } catch {
      // 索引只是图标和菜单的装饰，失败了大不了都按普通表画
    } finally {
      spatialBusy.delete(key)
    }
  }

  /** 给树用：undefined = 还不知道 */
  function spatialTables(
    connId: string,
    database?: string,
    schema?: string
  ): Record<string, VecKind> | undefined {
    return spatialIdx.value[spatialKey(connId, database, schema)]
  }

  /** 树上的图标用：undefined = 不是矢量表，或还没查过 */
  function spatialKindOf(
    connId: string,
    database: string | undefined,
    schema: string | undefined,
    table: string
  ): VecKind | undefined {
    return spatialIdx.value[spatialKey(connId, database, schema)]?.[table.toLowerCase()]
  }

  /**
   * 提交一次 ✓ 的全部改动：改格子 + 删行 + 加行。
   *
   * 界面那边只负责"哪一行哪一列改成什么、哪几行要删、新行填了什么"，
   * 定位方式（主键 / 整行）、库表限定名、可写性判断全在这里做 ——
   * 跟 commitCell 是同一套校验，只是把 N 条打包成一次事务。
   */
  async function applyChanges(input: {
    edits: {
      column: string
      value: Cell
      bin?: string
      /** 列类型：数组列要靠它决定字面量写法（`{1,2}` 而不是 `'[1,2]'`） */
      dataType?: string
      keyValues: Cell[]
      matchRow?: { column: string; value: Cell }[]
    }[]
    inserts: { column: string; value: Cell; bin?: string; dataType?: string }[][]
    deletes: {
      keyValues: Cell[]
      matchRow?: { column: string; value: Cell }[]
    }[]
  }): Promise<{ edited: number; inserted: number; deleted: number }> {
    const t = tableTarget.value
    const m = tableMeta.value
    if (!t || !m) throw new Error('当前结果不是某张表的数据，不能直接改')
    if (!m.writable) throw new Error('这个对象是只读的，不能行内编辑')
    if (!input.edits.length && !input.inserts.length && !input.deletes.length) {
      return { edited: 0, inserted: 0, deleted: 0 }
    }

    // 必须拷成普通数组：tableMeta 是响应式对象，直接传 proxy 过不了 structured clone
    const keys = [...m.keyColumns]
    const r = await withConn(t.connId, (conn) =>
      window.api.db.applyChanges(conn.info.sessionId, {
        edits: input.edits.map((e) => ({
          database: t.database,
          schema: t.schema,
          table: t.table,
          keyColumns: keys,
          keyValues: [...e.keyValues],
          matchRow: e.matchRow?.map((c) => ({ column: c.column, value: c.value })),
          column: e.column,
          value: e.value,
          // 二进制列的真实字节（base64）：主进程按各家语法写成十六进制字面量
          bin: e.bin,
          dataType: e.dataType
        })),
        inserts: input.inserts.map((values) => ({
          database: t.database,
          schema: t.schema,
          table: t.table,
          // 同样要拷：这些值是从响应式数组里挑出来的
          values: values.map((v) => ({
            column: v.column,
            value: v.value,
            bin: v.bin,
            dataType: v.dataType
          }))
        })),
        deletes: input.deletes.map((d) => ({
          database: t.database,
          schema: t.schema,
          table: t.table,
          keyColumns: keys,
          keyValues: [...d.keyValues],
          matchRow: d.matchRow?.map((c) => ({ column: c.column, value: c.value }))
        }))
      })
    )
    return r
  }

  /**
   * 只提交格子改动（老入口，内部走 applyChanges）。
   *
   * 留着是因为"改了几格"是最常见的一步，调用方不必每次都包三层空数组。
   */
  async function applyCellEdits(
    edits: {
      column: string
      value: Cell
      keyValues: Cell[]
      matchRow?: { column: string; value: Cell }[]
    }[]
  ): Promise<number> {
    const r = await applyChanges({ edits, inserts: [], deletes: [] })
    return r.edited
  }

  /**
   * 拉这张表的主键、外键，以及"能不能写"。
   *
   * 三个查询**串行**，不是 Promise.all：PG 的一个会话只有一条 client，
   * 同时打两条进去会报 "client is already executing a query" ——
   * 展开模式偶发失败就是这个原因，别再往这条连接上叠并发。
   */
  async function loadTableMeta(tab: WorkspaceTab, t: TableTarget, sid: string): Promise<void> {
    tab.meta = {
      keyColumns: [],
      fk: {},
      kind: 'table',
      writable: true,
      viaTrigger: false,
      loading: true
    }
    try {
      const cols = await window.api.db.columns(sid, t.database, t.schema, t.table)
      const fks = await window.api.db.foreignKeys(sid, t.database, t.schema, t.table)
      // 视图的可写性只能问驱动：PG 要看 pg_relation_is_updatable，
      // 带 INSTEAD OF 触发器的视图 information_schema 里照样是 "NO"
      const acc = await window.api.db.access(sid, t.database, t.schema, t.table)
      // 期间这个标签可能已经被切到别的表 / 关闭了，旧结果直接丢掉
      if (tab.target !== t) return
      const fk: TableMeta['fk'] = {}
      for (const f of fks) {
        fk[f.column] = { schema: f.refSchema, table: f.refTable, column: f.refColumn }
      }
      tab.meta = {
        keyColumns: cols.filter((c) => c.primaryKey).map((c) => c.name),
        fk,
        kind: acc.kind,
        writable: acc.updatable,
        viaTrigger: acc.viaTrigger,
        loading: false
      }
    } catch {
      if (tab.target === t) {
        tab.meta = {
          keyColumns: [],
          fk: {},
          kind: 'table',
          // 读不到元数据时按"表可写"兜底：误判只会让写操作报一次库的错误，
          // 反方向则是把能改的表也锁死
          writable: true,
          viaTrigger: false,
          loading: false
        }
      }
    }
  }

  /**
   * 提交一个格子的修改。
   *
   * 校验都在这儿做，界面上只负责"改什么值" —— 可写性、主键有没有、连接还在不在，
   * 这几件事同时决定能不能改，分散到组件里很容易只判断一半。
   */
  async function commitCell(args: {
    column: string
    value: Cell
    /** 列类型：数组列要靠它拼 `{1,2}`，否则会当普通字符串写进去 */
    dataType?: string
    keyValues: Cell[]
    /** 无主键（视图）时定位用的整行值 */
    matchRow?: { column: string; value: Cell }[]
  }): Promise<void> {
    const t = tableTarget.value
    const m = tableMeta.value
    if (!t || !m) throw new Error('当前结果不是某张表的数据，不能直接改')
    if (!m.writable) throw new Error('这个对象是只读的，不能行内编辑')
    if (!m.keyColumns.length && !args.matchRow?.length) {
      throw new Error('这张表没有主键，也没有整行数据，不能行内编辑')
    }

    await withConn(t.connId, (conn) =>
      window.api.db.updateCell(conn.info.sessionId, {
        database: t.database,
        schema: t.schema,
        table: t.table,
        // 必须拷成普通数组：tableMeta 是响应式对象，直接传 proxy 过不了 structured clone
        keyColumns: [...m.keyColumns],
        keyValues: [...args.keyValues],
        matchRow: args.matchRow?.map((c) => ({ column: c.column, value: c.value })),
        column: args.column,
        value: args.value,
        dataType: args.dataType
      })
    )
  }

  /** 本地改掉那一格。等服务端确认再改会有一帧的延迟，编辑时很别扭 */
  function patchCell(rowIndex: number, colIndex: number, value: Cell): void {
    const r = result.value?.results[0]
    const row = r?.rows[rowIndex]
    if (row) row[colIndex] = value
  }

  /**
   * 外键列的候选值：去被引用的表里取那一列。
   *
   * 上限 200 —— 下拉框里塞更多也没人翻，真要有几千个候选，
   * 用户应该先去那张表里查清楚再回来填。
   */
  async function fkOptions(t: TableTarget, column: string): Promise<Cell[]> {
    const ref = tableMeta.value?.fk[column]
    const conn = open.value[t.connId]
    if (!ref || !conn || !ref.table) return []
    const cfg = config.value.connections.find((c) => c.id === t.connId)
    if (!cfg) return []

    const ident = qualifiedName(
      cfg.kind,
      isMysqlLike(cfg.kind)
        ? { database: ref.schema || undefined, table: ref.table }
        : { schema: ref.schema, table: ref.table }
    )
    const col = quoteIdent(cfg.kind, ref.column)
    const sql = `select distinct ${col} as v\n  from ${ident}\n where ${col} is not null\n order by 1\n limit 200`
    const r = await window.api.sql.execute(conn.info.sessionId, sql, 200)
    const first = r.results[0]
    if (!first || first.error) return []
    return first.rows.map((row) => row[0])
  }

  return {
    config,
    info,
    theme,
    open,
    activeId,
    activeConn,
    activeConfig,
    tabs,
    activeTabId,
    activeTab,
    tabConn,
    tabLocation,
    sql,
    result,
    running,
    lastError,
    connFailed,
    init,
    setTheme,
    setTdtKey,
    savedQueries,
    queriesOf,
    saveQuery,
    renameQuery,
    removeQuery,
    openSavedQuery,
    snippets,
    saveSnippet,
    removeSnippet,
    duplicateSnippet,
    queryHistory,
    recordHistory,
    clearHistory,
    save,
    blankConnection,
    upsertConnection,
    removeConnection,
    connect,
    disconnect,
    activate,
    ensureOpen,
    withSid,
    activateTab,
    newQueryTab,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    closeAllTabs,
    openSourceTab,
    saveSourceTab,
    openEditorTab,
    bumpTree,
    treeRevision,
    retargetTab,
    switchDatabase,
    switchSchema,
    databases,
    schemas,
    metaLoading,
    editPending,
    loadDatabases,
    loadSchemas,
    run,
    cancel,
    clearResult,
    tablePaging,
    tableTarget,
    tableMeta,
    openTableView,
    openMapView,
    reloadMap,
    setMapField,
    ensureSpatialIndex,
    spatialTables,
    spatialKindOf,
    openRedisValue,
    openRedisDb,
    commitCell,
    applyCellEdits,
    applyChanges,
    applyTableFilter,
    applyTableSort,
    setTableSorts,
    reloadTable,
    fkOptions,
    patchCell,
    functions,
    refreshFunctions,
    structure,
    refreshStructure,
    invalidateMeta
  }
})
