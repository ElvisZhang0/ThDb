<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import type {
  AddFileInput,
  AlterDatabaseInput,
  AlterTablespaceInput,
  AlterUserInput,
  ConnectionConfig,
  CreateDatabaseInput,
  CreateFilegroupInput,
  CreateTablespaceInput,
  CreateUserInput,
  DdlOp,
  EsApiKind
} from '../electron/types'
import { KIND_LABEL } from '../electron/types'
import { useAppStore } from './stores/app'
import { useIoStore } from './stores/io'
import { formatCount, formatDuration } from './utils/format'
import { connMetaText } from './utils/connLabel'
import { suggestIdentFix } from './utils/sqlHint'
import { canCloseTab } from './utils/closeGuard'
import ExplorerTree from './components/ExplorerTree.vue'
import WorkspaceTabs from './components/WorkspaceTabs.vue'
import SqlEditor from './components/SqlEditor.vue'
import ResultPanel from './components/ResultPanel.vue'
import MapView from './components/MapView.vue'
import RedisDataView from './components/RedisDataView.vue'
import TableDesigner from './components/TableDesigner.vue'
import MongoDocuments from './components/MongoDocuments.vue'
import MongoIndexes from './components/MongoIndexes.vue'
import MongoPipeline from './components/MongoPipeline.vue'
import MongoUserDialog from './components/MongoUserDialog.vue'
import EsWorkbench from './components/EsWorkbench.vue'
import EsIndexDesigner from './components/EsIndexDesigner.vue'
import ObjectEditor from './components/ObjectEditor.vue'
import ObjectDialog from './components/ObjectDialog.vue'
import DatabaseDialog from './components/DatabaseDialog.vue'
import ManagerList from './components/ManagerList.vue'
import RoleManager from './components/RoleManager.vue'
import UserDialog from './components/UserDialog.vue'
import TablespaceDialog from './components/TablespaceDialog.vue'
import FilegroupDialog from './components/FilegroupDialog.vue'
import ContextMenu from './components/ContextMenu.vue'
import IoPanel from './components/IoPanel.vue'
import TooltipLayer from './components/TooltipLayer.vue'
import QueryResultDialog from './components/QueryResultDialog.vue'
import ConnectionDialog from './components/ConnectionDialog.vue'
import ExtensionDialog from './components/ExtensionDialog.vue'
import DbBrand from './components/DbBrand.vue'
import DbIcon from './components/DbIcon.vue'
import UiIcon from './components/UiIcon.vue'
import UpdateDialog from './components/UpdateDialog.vue'
import { runCheck, updateState } from './utils/update-state'
import { sourceKindText } from './utils/sourceLabel'

const store = useAppStore()
const io = useIoStore()

/**
 * 进度事件是主进程单向推送的，订阅一次、全应用共用。
 *
 * 放在 App 而不是面板里：面板可能被用户关掉（任务跑着时不允许关，但收尾后
 * 一关就没了），订阅挂在面板上会导致"关了面板再开新任务收不到事件"。
 */
let offIo: (() => void) | undefined

const editorRef = ref<InstanceType<typeof SqlEditor> | null>(null)
const settingsOpen = ref(false)
const aboutOpen = ref(false)
const updateOpen = ref(false)

/**
 * 状态栏更新提示：下载中给进度、下完给安装入口、只是查出新版给一句提醒。
 * 一律可点开更新弹窗 —— 状态栏负责"看得见"，弹窗负责"做决定"。
 */
const updateChip = computed(() => {
  const s = updateState
  if (s.downloading) return { kind: 'busy', text: `下载更新 ${s.progress.percent}%` }
  if (s.filePath && !s.launched) return { kind: 'ready', text: '更新包已下载 · 点击安装' }
  if (s.result?.hasUpdate && !s.launched) {
    return { kind: 'new', text: `有新版本 ${s.result.latest}` }
  }
  return null
})

/** SQL 编辑区高度，可拖动分隔条调整。比没工具条时高 34 —— 那一条不能白吃代码行 */
const editorH = ref(294)

/**
 * 编辑区是否在场。
 *
 * 起始状态是"没有编辑器"：这个工具最常见的两个入口是「右键表 → 查看数据」
 * 和「点创建查询 → 写 SQL」。既然不写 SQL 就不该占着一块空白编辑区，
 * 默认收起来，把整块高度让给结果表格。
 */
/**
 * 编辑区在不在。
 *
 * 由标签种类决定，不再是一个手动开关：查询标签自带编辑器，表数据 / Redis
 * 标签不需要 —— 切到哪类标签，工作区自己就是那副样子。
 *
 * 视图 / 函数的定义标签也算：那本来就是一段要改的 SQL，它跟查询的区别只在于
 * 按下去是"保存"而不是"执行"，编辑器本身没什么不同。
 */
const showEditor = computed(
  () => store.activeTab?.kind === 'query' || store.activeTab?.kind === 'source'
)

/** 地图标签：结果区换成地图，不摆编辑器也不摆结果表格 */
const isMap = computed(() => store.activeTab?.kind === 'map')

/**
 * Redis 标签：整块结果区交给 RedisDataView。
 * 库概览（kind=redis）和单 key（kind=redisKey）共用一套上下两栏视图 —— 上半
 * key 树、下半详情表单，Navicat 就是这个布局。不走 ResultGrid：那张表是关系
 * 表的二维行列，塞进 key 树和整键覆盖写只会到处 if。
 */
const isRedisView = computed(
  () => store.activeTab?.kind === 'redis' || store.activeTab?.kind === 'redisKey'
)

/** 视图 / 函数定义标签：按钮从「执行」变成「保存」 */
const isSource = computed(() => store.activeTab?.kind === 'source')

/** 结构维护编辑器标签：整块内容区交给编辑器，不摆 SQL 编辑器和结果表格 */
const editorTab = computed(() =>
  store.activeTab?.kind === 'editor' ? store.activeTab : null
)
const isEditorTab = computed(() => !!editorTab.value)

/**
 * 编辑器组件的 key：标签 id + 重开代数。
 *
 * 这两个信息缺一不可：
 * - 标签 id：同一种表单（两个「新建数据库」标签）在同一个 v-else-if 分支里渲染，
 *   不给 key 的话 Vue 会拿老实例当新标签用，props 换了、表单内容还是上一份。
 * - 重开代数：store 对相同位置的标签是去重的，重复点「新建数据库」只激活旧标签，
 *   组件压根不重建。代数 +1 让 key 变化，Vue 拆掉重挂，表单回到默认值。
 *
 * 注：编辑器的渲染是 v-if（不是 v-show），切到别的标签本来就会卸载，
 * 所以这里不会额外制造"切走就丢草稿"——那是原有行为，改动只是让重开也回到干净状态。
 */
const editorKey = computed(() => `${editorTab.value?.id ?? ''}:${editorTab.value?.epoch ?? 0}`)

/** 定义被改过（跟读回来那份对不上）——标签上要点个小点，别让人关掉时才发现没存 */
const sourceDirty = computed(
  () => isSource.value && !!store.activeTab && store.activeTab.sql !== (store.activeTab.origin ?? '')
)

const sourceKindLabel = computed(() => sourceKindText(store.activeTab?.source?.objectKind))

/**
 * 抬头里那个全名：`库.模式.名字`，重复的段只留一次。
 *
 * MySQL 没有模式层，树节点的 schema 就是库名本身 —— 照抄会变成
 * `thupdisoe_cunzhen2.thupdisoe_cunzhen2.zz_view`，看着像两个同名的东西。
 */
const sourcePath = computed(() => {
  const s = store.activeTab?.source
  if (!s) return ''
  const segs: string[] = []
  for (const seg of [s.database, s.schema, s.name]) {
    if (seg && !segs.includes(seg)) segs.push(seg)
  }
  return segs.join('.')
})

const activeName = computed(
  () => store.activeTab?.connName || store.activeConfig?.name || ''
)
const activeKind = computed(
  () => store.activeTab?.dbKind ?? store.activeConfig?.kind ?? null
)
const connected = computed(() => !!store.tabConn)

/**
 * 库 / 模式下拉显示什么。
 *
 * 和状态栏那串位置读同一个来源（store.tabLocation = 当前标签在哪）：
 * 定义标签认「这个对象在哪」，查询标签认「会话落在哪」，表标签虽然不显示这条工具栏，
 * 但状态栏照样要用它的位置。两个地方各读一套的话，挨着的两个控件就会互相打脸。
 */
const pickDbValue = computed(() => store.tabLocation.database)
const pickSchemaValue = computed(() => store.tabLocation.schema)

/**
 * 只有"有模式这一层"的库才显示模式下拉。
 * MySQL 的库就是模式、Redis 只有库序号，这两家都没有 schema 这回事，
 * 与其给一个点了没反应（或永远禁用）的下拉，不如整块不渲染，省一行宽度。
 *
 * Oracle 有：schema 就是用户，驱动里 `useSchema()` 走
 * `ALTER SESSION SET CURRENT_SCHEMA = "SYSTEM"`。Navicat 的 Oracle 查询窗口顶上
 * 也是「连接 + 用户」两个下拉（连接 oracle-local / ANONYMOUS），没有「数据库」那一个 ——
 * 所以 Oracle 该收起来的是库下拉（见 canPickDatabase），不是模式下拉。
 */
const canPickSchema = computed(
  () =>
    activeKind.value === 'postgres' ||
    activeKind.value === 'kingbase' ||
    activeKind.value === 'dm' ||
    activeKind.value === 'oracle'
)

/**
 * 只有"一个连接能挂多个库"的库才显示库下拉。
 *
 * Oracle 是唯一一个点了必定失败的类型：它一个连接只对应一个库（服务名 / PDB），
 * 驱动里的 `useDatabase()` 诚实返回 false。给它留着下拉等于挖个坑 —— 选完只弹一句
 * 「切换数据库失败」，值还填不上去。切库在 Oracle 里是改连接配置的事，不是会话里点一下。
 */
const canPickDatabase = computed(
  () => activeKind.value !== 'oracle' && activeKind.value !== 'elasticsearch'
)

/* --------------------------------------------------- Elasticsearch 查询标签 */

/**
 * 当前查询标签是不是落在一个 ES 连接上。
 *
 * ES 没有 SQL：抬头那两个下拉（库 / 模式）在这儿是错的东西，
 * 编辑器里敲 SQL 也只会得到一句 ES 的解析错误。这类标签整块换成
 * 「索引 + 方法 + 请求体」，跟关系库查询标签共用同一副骨架（连接下拉 + 执行）。
 */
const isEsTab = computed(() => showEditor.value && activeKind.value === 'elasticsearch')

/** 嵌在标签里的工作台实例：执行按钮和 Ctrl+Enter 都要能驱动它 */
const esPaneRef = ref<InstanceType<typeof EsWorkbench> | null>(null)

/**
 * 每个标签自己的「索引 / 方法」选择。
 *
 * 存在这里而不是标签对象上：这是纯粹的界面状态，不该跟着标签一起存盘；
 * 但也不能用一个全局 ref —— 两个 ES 标签来回切，选中的索引会互相覆盖。
 */
const esSel = ref<Record<string, { index: string; api: EsApiKind; body: string }>>({})
/** 新标签的默认请求体：跟工作台里那份一样，match_all + 有意义的 size */
const ES_BODY_DEFAULT = '{\n  "query": { "match_all": {} },\n  "size": 50\n}'
const esSelNow = computed(() => {
  const id = store.activeTab?.id ?? ''
  return (
    esSel.value[id] ?? { index: '', api: 'search' as EsApiKind, body: ES_BODY_DEFAULT }
  )
})
function setEsSel(patch: Partial<{ index: string; api: EsApiKind; body: string }>): void {
  const id = store.activeTab?.id
  if (!id) return
  esSel.value = { ...esSel.value, [id]: { ...esSelNow.value, ...patch } }
}

/** 索引候选：只留名字（跟工作台同一个口径，上万索引时省内存也省 IPC） */
const esIndexNames = ref<string[]>([])
const esIndexConn = ref('')
const esIndexOptions = computed(() => esIndexNames.value.map((n) => ({ label: n, value: n })))

const ES_API_OPTIONS: Array<{ value: EsApiKind; label: string }> = [
  { value: 'search', label: '搜索 · _search' },
  { value: 'count', label: '计数 · _count' },
  { value: 'updateByQuery', label: '条件更新 · _update_by_query' },
  { value: 'deleteByQuery', label: '条件删除 · _delete_by_query' },
  { value: 'createDoc', label: '新增文档 · _doc' }
]

/** 切到 ES 标签时把索引列表拉一次；同一条连接只拉一次 */
watch(
  () => (isEsTab.value ? store.activeTab?.connId ?? '' : ''),
  async (connId) => {
    if (!connId || esIndexConn.value === connId) return
    try {
      const list = await store.withSid(connId, (sid) => window.api.db.esIndices(sid))
      esIndexNames.value = list.map((i) => i.name)
      esIndexConn.value = connId
    } catch {
      // 列表只是候选：拉不到就退化成手输（下拉开了 allow-create）
      esIndexNames.value = []
    }
  },
  { immediate: true }
)

onMounted(async () => {
  /*
   * 撤掉 index.html 画的启动骨架条。
   *
   * mount 已经完成，真实的 footer.status 就在同一个位置、同一个高度，
   * 这条临时分隔线再留着就成了压在状态栏上的一道重复细线。
   * 放在 init() 之前：骨架的使命到"界面挂上"为止，不用等配置读完。
   */
  document.getElementById('boot-bar')?.remove()
  try {
    await store.init()
  } catch (err) {
    ElMessage.error('读取配置失败：' + (err as Error).message)
  }
  window.addEventListener('keydown', onGlobalKey)
  offIo = window.api.io.onEvent((ev) => io.onEvent(ev))

  /*
   * 静默检查更新：只写状态，不弹窗打扰。
   * 有新版本时齿轮和状态栏会挂提示，用户想看再点开。纯内网机器可以在设置里关掉。
   */
  if (store.config.settings.updateAutoCheck !== false) {
    void runCheck(store.config.settings.updateFeed || '')
  }

  /*
   * 告诉主进程"首屏画好了，可以显示窗口了"。
   *
   * onMounted 只保证 DOM 挂上了，浏览器还没画 —— 连等两帧 rAF 才算这一帧真的
   * 交给合成器（配置读到之后侧栏是有内容的，不是空壳）。主进程等到这个信号
   * 才 show，窗口一露脸就是完整界面。
   *
   * 主进程那边有 800ms 兜底，这里不报也不会把窗口卡死；但真出异常时补一发，
   * 免得白等那 800ms。
   */
  const painted = (): void => {
    try {
      window.api?.app?.painted?.()
    } catch {
      // 老版本 preload 没有这个方法，忽略即可
    }
  }
  requestAnimationFrame(() => requestAnimationFrame(painted))
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKey)
  offIo?.()
})

/**
 * 标签级快捷键。
 *
 * Ctrl/⌘ + N 新建查询、Ctrl/⌘ + W 关当前标签 —— 这两个手势在编辑器类应用里
 * 已经长在手上，而 Electron 默认会把它们当成"新窗口 / 关窗口"。
 * 有关键行为要先挡默认：不挡的话按 W 直接把整个应用关了，标签一个都留不住。
 */
function onGlobalKey(e: KeyboardEvent): void {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return
  const k = e.key.toLowerCase()

  if (k === 'n') {
    e.preventDefault()
    createQuery()
    return
  }
  if (k === 's' && store.activeTab?.kind === 'source') {
    // 视图 / 函数定义：Ctrl+S 存定义。挡默认是因为 Electron 没有菜单里的"保存"，
    // 不挡的话浏览器会尝试把页面存成 html（本地桌面应用里表现为什么都不发生）
    e.preventDefault()
    void saveSource()
    return
  }
  if (k === 'w') {
    // 没有标签时放行，让 Ctrl+W 仍然是关窗口
    const tab = store.activeTab
    if (!tab) return
    e.preventDefault()
    // 改过没存的定义要问一句：Ctrl+W 是最容易误按的一个键
    void canCloseTab(tab).then((ok) => {
      if (ok) store.closeTab(tab.id)
    })
  }
}

/* ------------------------------------------------------------------ 连接 */

/**
 * 新建 / 编辑连接 —— 和库 / 表一样开在右侧标签里。
 *
 * 树上「新建连接」按钮传的是 `store.blankConnection()`：它的 id 在配置里查不到，
 * 所以这里靠"有没有这条连接"判断新旧，而不是看 cfg 有没有值。
 *
 * 标签里只放连接的 id（编辑）或什么都不放（新建）。配置本身由面板挂载时
 * 从 store 现取一份浅拷贝 —— 传 Proxy 过去会被深拷贝判成不可克隆（DataCloneError），
 * 现取的这份也保证"标签开着时别处改了配置"能反映出来。
 */
function openEditConnection(cfg?: ConnectionConfig): void {
  if (!cfg) return
  const exists = !!cfg.id && store.config.connections.some((c) => c.id === cfg.id)
  store.openEditorTab({
    connId: exists ? cfg.id : '',
    title: exists ? `编辑连接 · ${cfg.name}` : '新建连接',
    // 编辑时把 id 记在 name 上（标签去重 / 重开也靠它区分是哪条连接）
    editor: { form: 'connection', name: exists ? cfg.id : undefined }
  })
}

async function removeConnection(id: string): Promise<void> {
  const cfg = store.config.connections.find((c) => c.id === id)
  if (!cfg) return
  try {
    await ElMessageBox.confirm(`删除连接「${cfg.name}」？配置文件里的密码也会一起删掉。`, '确认', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  await store.removeConnection(id)
  ElMessage.success('已删除')
}

/* -------------------------------------------------------------------- 执行 */

/**
 * 创建查询：开一个新标签，把焦点丢进去。
 *
 * 不再要求"先双击左侧的连接"—— 标签会自己挑一条连接（树上选中的 → 最近用过的），
 * 并在后台连上；连不上也照样把编辑器给你，原因写在结果区，换个连接就能继续写。
 * 标签是同步建出来的，所以远程库超时也不会让按钮"点了一下没反应"。
 *
 * 每点一次都是一个新的空查询 —— 不会再清掉手上正在写的那个，
 * 想临时试一句 SQL 不用先牺牲掉已有内容。
 *
 * 树节点上右键「新建查询」会带一个位置（连接 / 库 / 模式）进来：那一刻用户已经
 * 用节点说出了"在哪儿写"，所以直接落到那儿，不用再自己从三个下拉里挑一遍。
 */
function createQuery(target?: { connId?: string; database?: string; schema?: string }): void {
  if (target?.connId) store.activate(target.connId)
  store.newQueryTab(target)
  if (!store.config.connections.length) {
    ElMessage.warning('还没有连接：点左上角的 + 新建一条，建好就能直接写 SQL')
  }
  nextTick(() => editorRef.value?.focus())
}

/**
 * 查看表数据：不经过编辑器，直接出结果。
 *
 * 这是"我只想看看这表里有什么"的路径，不该逼着人先看一眼自动生成的 SELECT，
 * 所以编辑区收起来、语句也不回填草稿 —— 用户自己写的那段 SQL 保持原样，
 * 待会儿点「创建查询」回来还在。
 *
 * 分页交给 store 走 SQL 级 limit/offset：表可能几百万行，一次性拉回来没意义。
 */
async function viewTableData(target: {
  connId: string
  database?: string
  schema?: string
  table: string
}): Promise<void> {
  await store.openTableView(target)
}

/**
 * 右键「地图查看」。
 *
 * 和数据表是两类标签：这张表可能有多个空间字段，选哪个由地图左侧决定，
 * 所以这里只把"看哪张表"递进去，字段在 store 里再定。
 */
async function viewTableMap(target: {
  connId: string
  database?: string
  schema?: string
  table: string
}): Promise<void> {
  await store.openMapView(target)
}

/**
 * 看单个 Redis key 的完整内容。
 *
 * 入口是结果区右键「查看完整内容」—— 树里只摆到"库"这一层，
 * 库下面几十万个 key 不往树上挂，要哪个就在概览表里点。
 * 每看一个 key 就是新开一个标签，关掉再回来看库概览，互不影响。
 */
async function openRedisKey(key: string): Promise<void> {
  const tab = store.activeTab
  const conn = tab ? store.tabConn : undefined
  if (!tab || !conn) return
  await store.openRedisValue({ connId: tab.connId, database: conn.database, key })
}

/**
 * 删一个 key。
 *
 * DEL 没有回收站 —— 这个库存的还是模型仿真结果，不是随便能重建的缓存，
 * 所以无论从哪个入口点进来都先过一道确认。删完重扫当前库，
 * 让那一行真的消失，而不是留一个"再点就报 key 不存在"的僵尸。
 */
/** 当前 Redis 标签所在的库序号；withSid 拿会话时用它 */
function redisDbOf(tab = store.activeTab): string | undefined {
  const conn = tab ? store.tabConn : undefined
  return conn?.database || '0'
}

/** 新建 key：先选类型，再填 key / 值；复杂类型按多行文本粘进来 */
async function addRedisKey(): Promise<void> {
  const tab = store.activeTab
  if (!tab) return
  const conn = tab ? store.tabConn : undefined
  if (!conn) return
  const typeAnswer = await ElMessageBox.confirm(
    '新建哪种类型？\n\n「字符串」按单行文本写入；「多行集合」每行一项，hash 用 field=value，zset 用 score,value。',
    '新建 Redis key',
    { confirmButtonText: '字符串', cancelButtonText: '多行集合', distinguishCancelAndClose: true }
  ).catch((a) => a)
  if (typeAnswer === 'close') return
  const isString = typeAnswer === true
  let key = ''
  let val = ''
  try {
    const a = await ElMessageBox.prompt('key 名', '新建 Redis key', {
      confirmButtonText: '下一步',
      cancelButtonText: '取消',
      inputPlaceholder: '例如 project:1001'
    })
    key = a.value?.trim() ?? ''
    if (!key) return
    const b = await ElMessageBox.prompt(isString ? '字符串内容' : '每行一项', '新建 Redis key', {
      confirmButtonText: '创建',
      cancelButtonText: '取消',
      inputType: 'textarea',
      inputPlaceholder: isString ? 'value' : 'field=value 或 score,value'
    })
    val = b.value ?? ''
  } catch {
    return
  }
  const rows = isString
    ? undefined
    : val
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => (isString ? [line] : line.includes('=') ? line.split(/=(.*)/s).slice(0, 2) : line.split(',')))
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.redis.put(sid, {
        db: redisDbOf(tab)!,
        key,
        type: isString ? 'string' : 'hash',
        value: isString ? val : undefined,
        rows: isString ? undefined : rows
      })
    )
    ElMessage.success(`已创建 key「${key}」`)
    await store.openRedisDb({ connId: tab.connId, database: redisDbOf(tab)! })
  } catch (err) {
    ElMessage.error((err as Error).message)
  }
}

/** 重命名 key（目标已存在会被驱动挡下，不会覆盖） */
async function renameRedisKey(key: string): Promise<void> {
  const tab = store.activeTab
  if (!tab) return
  let to = ''
  try {
    const a = await ElMessageBox.prompt(`把「${key}」改成：`, '重命名 key', {
      confirmButtonText: '改名',
      cancelButtonText: '取消',
      inputValue: key
    })
    to = a.value?.trim() ?? ''
  } catch {
    return
  }
  if (!to || to === key) return
  try {
    await store.withSid(tab.connId, (sid) => window.api.redis.rename(sid, redisDbOf(tab)!, key, to))
    ElMessage.success(`已改名为「${to}」`)
    const old = store.tabs.find(
      (t) => t.kind === 'redisKey' && t.connId === tab.connId && t.key === key
    )
    if (old) store.closeTab(old.id)
    await store.openRedisDb({ connId: tab.connId, database: redisDbOf(tab)! })
  } catch (err) {
    ElMessage.error((err as Error).message)
  }
}

/** 改 TTL：-1 永久，秒数 > 0 到期 */
async function setRedisTtl(key: string): Promise<void> {
  const tab = store.activeTab
  if (!tab) return
  let answer = ''
  try {
    const a = await ElMessageBox.prompt(
      `给「${key}」设置过期时间。\n0 = 永久（PERSIST），正数 = 秒数。`,
      '设置过期时间',
      { confirmButtonText: '确定', cancelButtonText: '取消', inputPlaceholder: '秒数，0 = 永久' }
    )
    answer = a.value?.trim() ?? ''
  } catch {
    return
  }
  const seconds = Number(answer)
  if (!/^\d+$/.test(answer) || !Number.isFinite(seconds)) {
    ElMessage.warning('请输入非负整数秒数')
    return
  }
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.redis.expire(sid, redisDbOf(tab)!, key, seconds === 0 ? -1 : seconds)
    )
    ElMessage.success(seconds === 0 ? '已设为永不过期' : `已设置 ${seconds} 秒后过期`)
    await store.openRedisDb({ connId: tab.connId, database: redisDbOf(tab)! })
  } catch (err) {
    ElMessage.error((err as Error).message)
  }
}

async function deleteRedisKey(key: string): Promise<void> {
  const tab = store.activeTab
  const conn = tab ? store.tabConn : undefined
  if (!tab || !conn) return
  try {
    await ElMessageBox.confirm(`删除 key「${key}」？删除后无法恢复。`, '删除 Redis key', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      confirmButtonClass: 'el-button--danger'
    })
  } catch {
    return
  }
  const db = conn.database || '0'
  try {
    // 会话可能早就断了（Redis 空闲被服务端踢很常见），交给 withSid 现取
    const n = await store.withSid(tab.connId, (sid) => window.api.redis.del(sid, db, [key]))
    if (n) ElMessage.success('已删除')
    else ElMessage.info('这个 key 已经不在了（可能被别处删掉或过期）')
    // 这个 key 自己开着的标签已经没内容可看了，收掉再回库概览
    const keyTab = store.tabs.find(
      (t) =>
        t.kind === 'redisKey' &&
        t.connId === tab.connId &&
        t.key === key &&
        (t.database ?? '0') === db
    )
    if (keyTab) store.closeTab(keyTab.id)
    await store.openRedisDb({ connId: tab.connId, database: db })
  } catch (err) {
    ElMessage.error(
      (err as Error).message
        .replace(/^Error invoking remote method '[^']+': /, '')
        .replace(/^Error: /, '')
    )
  }
}

/* ---------------------------------------------------------------- 扩展管理 */

/** 数据库节点右键「管理扩展」：开右侧标签，读目录表由它自己负责 */
function openExtensions(target: {
  connId: string
  database?: string
  connName?: string
}): void {
  store.openEditorTab({
    connId: target.connId,
    database: target.database,
    title: '管理扩展',
    editor: { form: 'extension' }
  })
}

/**
 * 扩展装 / 卸完成。
 *
 * 扩展会带进来几百个函数（postgis 尤其明显），编辑器补全和结构快照都得重铺，
 * 否则用户敲 `st_` 什么也补不出来。database 从当前扩展标签取。
 */
function onExtensionsChanged(): void {
  store.invalidateMeta(store.activeTab?.database)
}

/**
 * 双击 Redis 的库：把整个库摊成 KEY / VALUE 列表。
 *
 * 这是 Redis 连接下最省事的入口 —— 库名就是叶子，双击出来"这个库里有什么"。
 */
async function viewRedisDb(target: { connId: string; database?: string }): Promise<void> {
  await store.openRedisDb(target)
}

/* -------------------------------------------------- 编辑器头上的三个下拉 */

/**
 * 换连接。
 *
 * 有查询标签时换的是"这个标签查哪儿"：SQL 留着、结果清掉 ——
 * 一条在 206 上跑出来的结果，挂到 155 的标签下面就是误读。
 * 没有标签时只把连接指针挪过去，等用户自己开查询。
 */
async function pickConnection(id: string): Promise<void> {
  if (!id) return
  // 选的就是当前这条、会话也还在：没什么可做的
  if (id === store.activeTab?.connId && store.tabConn) return
  const cfg = store.config.connections.find((c) => c.id === id)
  if (!cfg) return
  try {
    await store.connect(cfg)
    const tab = store.activeTab
    // 查询标签：换连接 = 换查询对象，旧结果丢掉
    if (tab?.kind === 'query') store.retargetTab(id)
    // 表数据标签：只是这条连接掉过、现在补上了 —— 把这一页重新查出来
    else if ((tab?.kind === 'table' || tab?.kind === 'map') && tab.connId === id) {
      await store.reloadTable(tab)
    }
  } catch (err) {
    ElMessage.error(
      '连接失败：' +
        (err as Error).message
          .replace(/^Error invoking remote method '[^']+': /, '')
          .replace(/^Error: /, '')
    )
  }
  // 下拉抢走了焦点，选完把光标还给编辑器 —— 否则接着敲字会敲到下拉里
  editorRef.value?.focus()
}

async function pickDatabase(database: string): Promise<void> {
  if (!database) return
  // 下拉已经按类型藏掉了，这里是二手防线：Oracle 没有"会话里换库"这回事
  if (!canPickDatabase.value) return
  /*
   * 不再在"点的就是会话当前库"时提前 return。
   *
   * 树右键新建查询不预设位置，标签上的下拉是空的；用户选的恰好是会话本来就在的库时，
   * 提前返回 = 点了没反应。switchDatabase 里认得出"库没变"，不发多余的 use，
   * 只把空着的标签补上。
   */
  const ok = await store.switchDatabase(database)
  // 带上库名，不然"切换数据库失败"这六个字等于什么也没说
  if (!ok) ElMessage.error(`切换数据库失败：${database}`)
  editorRef.value?.focus()
}

async function pickSchema(schema: string): Promise<void> {
  if (!schema) return
  // 同上：空标签补值优先于"省一次往返"，省不省由 switchSchema 自己判断
  const ok = await store.switchSchema(schema)
  if (!ok) ElMessage.info('这类数据库没有「模式」可以切')
  editorRef.value?.focus()
}

/** 编辑器里的格式化按钮 / 快捷键回执（编辑器本身不放 toast） */
function onEditorNotice(msg: string, ok: boolean): void {
  if (ok) ElMessage.success(msg)
  else ElMessage.warning(msg)
}

async function doRun(sqlOverride?: string): Promise<void> {
  /*
   * ES 标签：执行的是请求体，不是 SQL。交给嵌进来的工作台 ——
   * 请求体、索引、方法都在它那儿，这里只是个按钮。
   */
  if (isEsTab.value) {
    // search 而不是 run：它还会重置分页、顺手把当前索引的字段类型拉一遍
    void esPaneRef.value?.search()
    return
  }
  const tab = store.activeTab
  if (tab?.kind !== 'query') {
    ElMessage.warning('先点「创建查询」，在查询标签里执行 SQL')
    return
  }
  // 传了 override 就是"执行选中片段"：只跑这一段，绝不能回写整份草稿，
  // 否则编辑器里剩下的语句会被选中的那几行替换掉
  const text = sqlOverride ?? editorRef.value?.getText() ?? store.sql
  if (!text.trim()) {
    ElMessage.warning('编辑器里没有 SQL')
    return
  }
  const startedAt = Date.now()
  const cfg = store.config.connections.find((c) => c.id === tab.connId)
  let started = false
  // 连接交给 store：没连上就现连、掉过线就补上，不必先双击左侧那条连接
  try {
    started = await store.run(text)
    if (!started) ElMessage.warning('这次没有执行：当前标签已经不在了，重新建一个查询标签再试')
  } catch (err) {
    /*
     * store.run 正常路径已经把错误写进结果区了（tab.error），能走到这儿的是意料之外的
     * throw。错误照样落到**发起执行的那个标签**上 —— 结果区本来就会显示一块红字，
     * 所以不再同时弹一条 toast：同一个失败在右上方和结果区各出现一次，看着像失败了两次。
     * 只有那个标签已经不在眼前了（用户切走了），才用提示补一句，免得没人看见。
     */
    const msg = err instanceof Error ? err.message : String(err ?? '未知错误')
    tab.error = msg
    if (store.activeTab?.id !== tab.id) ElMessage.error(`执行失败：${msg}`)
  } finally {
    /*
     * 只在这个入口记历史：store.run 还被"建议修复"、建表提交这些内部动作调用，
     * 记在那一层会把真正由用户点「执行」的语句淹掉。
     *
     * 结果和错误都读发起执行的那个标签 —— 跑慢查询时用户可能已经切到别的标签了，
     * 读"当前标签"会把 A 的 SQL 记成 B 的结果。
     */
    if (started) {
      const results = tab.result?.results ?? []
      const first = results.find((r) => !r.error) ?? results[0]
      const failed = results.find((r) => r.error)
      store.recordHistory({
        sql: text.trim(),
        connId: tab.connId,
        connName: cfg?.name ?? '未命名连接',
        // 连接后来被删了也要看得出当时用的是哪种库，所以存快照而不是引用
        dbKind: cfg?.kind ?? 'postgres',
        database: tab.database,
        schema: tab.schema,
        startedAt,
        // 驱动给的净执行时间更准；会话没建起来时退回墙钟
        durationMs: tab.result?.durationMs ?? Date.now() - startedAt,
        success: !failed && !tab.error,
        rowCount: first && !first.error ? first.rowCount : undefined,
        affectedRows: first?.affectedRows,
        error: failed?.error || tab.error || undefined
      })
    }
  }
}

async function doCancel(): Promise<void> {
  const ok = await store.cancel()
  if (!ok) {
    ElMessage.info('当前数据库不支持取消正在执行的语句（PostgreSQL / 金仓支持）')
  }
}

/**
 * 保存视图 / 函数的定义。
 *
 * 失败不弹 toast：错误已经写在结果区（那段红的、能选中的原文），
 * 弹窗式的"保存失败"关掉之后什么线索都不剩，而这里用户正对着那段 SQL，
 * 报错就该在它旁边。
 */
async function saveSource(): Promise<void> {
  if (!isSource.value) return
  const ok = await store.saveSourceTab()
  if (ok) ElMessage.success('已保存')
}

/**
 * 编辑器里的执行手势（Ctrl / ⌘ + Enter）。
 *
 * 定义标签上"按一下就走"的含义是保存 —— 手在键盘上，按的是同一个键，
 * 跑到这儿再回一句"先点创建查询"没有任何意义。
 */
function onEditorRun(): void {
  if (isSource.value) void saveSource()
  else void doRun()
}

/* ------------------------------------------------------------ 分隔条拖拽 */

function startDrag(e: MouseEvent): void {
  e.preventDefault()
  const startY = e.clientY
  const startH = editorH.value
  const move = (ev: MouseEvent) => {
    const next = startH + (ev.clientY - startY)
    // 上下都留够：编辑区至少 3 行，结果区至少能看见表头 + 几行
    editorH.value = Math.max(110, Math.min(next, window.innerHeight - 260))
  }
  const up = () => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    document.body.style.cursor = ''
  }
  document.body.style.cursor = 'row-resize'
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

/* ------------------------------------------------------------------ 设置 */

/**
 * 主题用 watch 而不是靠 radio 的 @change。
 *
 * @change 只在用户点选时触发，而主题还有别的入口（导入配置、以后可能加的快捷键），
 * 盯住"配置里的 theme 到底变没变"才是唯一可靠的口径。
 */
watch(
  () => store.config.settings.theme,
  (next) => {
    if (next !== store.theme) void store.setTheme(next)
  }
)

async function onSettingChange(): Promise<void> {
  await store.save()
}

/**
 * 「这个表明明存在」的修正建议。
 *
 * 只在当前标签真的报错时算，而且要求库结构快照里能找到同名（忽略大小写）
 * 的对象 —— 否则宁可什么都不说，也不要给一句通用废话。
 */
const identHint = computed(() => {
  const tab = store.activeTab
  if (!tab || tab.running) return null
  // 定义标签里那句报错是"定义本身有问题"，不该弹一个"改好再跑"——
  // 那个动作走的是执行，在只改不跑的标签上没有意义
  if (tab.kind === 'source') return null
  const errs = [tab.error, ...(tab.result?.results ?? []).map((r) => r.error ?? '')]
  return suggestIdentFix(tab.dbKind, tab.sql, store.structure, errs.filter(Boolean))
})

/**
 * 采纳修正：先把改好的语句写回编辑器（看得见改了什么），再跑。
 * 直接偷偷跑一条改过的 SQL 才是真的吓人 —— 用户会以为自己写的本来就能跑。
 */
function applyIdentFix(): void {
  const fix = identHint.value
  if (!fix) return
  store.sql = fix.sql
  void store.run(fix.sql)
}

/* ------------------------------------------------ 结构维护编辑器（右侧标签） */

/** IPC 错误剥掉 Electron 的双层壳，界面只留数据库原文 */
function errText(err: unknown): string {
  return (err as Error).message
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
}

/** 关闭编辑器标签 */
function closeEditorTab(id: string | undefined): void {
  if (id) store.closeTab(id)
}

/** 新建 / 编辑模式、新建视图 / 函数：提交到主进程执行 */
async function onSubmitObject(
  tab: {
    id: string
    connId: string
    editor?: { mode?: string; database?: string; schema?: string; name?: string }
  },
  payload: {
    name: string
    query?: string
    owner?: string
    comment?: string
    /** 视图设计器「高级」页的选项，createView 时透传给主进程拼 DDL */
    viewOptions?: {
      algorithm?: string
      definer?: string
      security?: string
      checkOption?: string
      owner?: string
      securityBarrier?: boolean
    }
    /** 实体化视图设计器「高级」页的选项，createMatview 时透传 */
    matviewOptions?: {
      owner?: string
      tablespace?: string
      withData?: boolean
      refresh?: string
      refreshMode?: string
    }
  }
): Promise<void> {
  try {
    const srcMode = tab.editor?.mode
    // 定义就是一段 SQL 的对象（函数 / 过程 / 包 / 事件，以及 Oracle 的类型 / 触发器 /
    // 同义词）走同一条 saveObjectSource；主进程按 objectKind 拼方言 DDL，
    // 过程 / 包 / 事件整段发，不按分号切。
    if (
      srcMode === 'function' ||
      srcMode === 'procedure' ||
      srcMode === 'package' ||
      srcMode === 'event' ||
      srcMode === 'type' ||
      srcMode === 'trigger' ||
      srcMode === 'synonym'
    ) {
      await store.withSid(tab.connId, (sid) =>
        window.api.db.saveObjectSource(
          sid,
          {
            objectKind: srcMode,
            database: tab.editor?.database,
            schema: tab.editor?.schema ?? '',
            name: payload.name
          },
          payload.query!
        )
      )
    } else if (tab.editor?.mode === 'schema') {
      /*
       * 编辑已有模式：只把改过的项发下去（表单已经替我们算好哪几项变了）。
       * 改名走 ALTER SCHEMA … RENAME TO，和树上那个「重命名模式」是同一条语句，
       * 区别只是这里能和所有者 / 注释一起提交，一次点完。
       */
      const editing = tab.editor.name
      const database = tab.editor.database ?? ''
      await store.withSid(tab.connId, (sid) =>
        window.api.db.ddl(
          sid,
          editing
            ? {
                op: 'alterSchema',
                database,
                name: editing,
                newName: payload.name && payload.name !== editing ? payload.name : undefined,
                owner: payload.owner,
                comment: payload.comment
              }
            : {
                op: 'createSchema',
                database,
                name: payload.name,
                owner: payload.owner,
                comment: payload.comment
              }
        )
      )
    } else if (tab.editor?.mode === 'matview') {
      /*
       * 实体化视图：PG / Oracle / 达梦都不支持 OR REPLACE，编辑时由主进程先
       * DROP MATERIALIZED VIEW 再 CREATE —— 这里只把"是不是编辑"传下去。
       */
      await store.withSid(tab.connId, (sid) =>
        window.api.db.ddl(sid, {
          op: 'createMatview',
          database: tab.editor?.database,
          schema: tab.editor?.schema ?? '',
          name: payload.name,
          query: payload.query!,
          replace: !!tab.editor?.name,
          ...payload.matviewOptions,
          comment: payload.comment
        })
      )
    } else {
      await store.withSid(tab.connId, (sid) =>
        window.api.db.ddl(sid, {
          op: 'createView',
          database: tab.editor?.database,
          schema: tab.editor?.schema ?? '',
          name: payload.name,
          query: payload.query!,
          // 编辑已有视图要 CREATE OR REPLACE，否则撞「视图已存在」
          replace: !!tab.editor?.name,
          ...payload.viewOptions,
          // 视图注释是建完之后的一条独立语句，只对 PG 系 / Oracle / 达梦有意义
          comment: payload.comment
        })
      )
    }
    ElMessage.success(tab.editor?.name ? `已保存 ${payload.name}` : '已创建')
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 建库 */
async function onSubmitDatabase(
  tab: { id: string; connId: string },
  payload: CreateDatabaseInput
): Promise<void> {
  // extensions 不能进 CREATE DATABASE 那条语句：扩展要装在新库里，
  // 而当前会话还连在旧库上，所以建完库再单独连过去装
  const { extensions, ...opts } = payload
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.db.ddl(sid, { op: 'createDatabase', ...opts })
    )
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }

  const failed: string[] = []
  for (const ext of extensions ?? []) {
    try {
      await store.withSid(tab.connId, (sid) =>
        window.api.db.extensionInstall(sid, payload.name, ext)
      )
    } catch (err) {
      failed.push(`${ext}（${errText(err)}）`)
    }
  }

  if (failed.length) {
    // 库已经建好了，别让用户以为整件事失败 —— 只报扩展没装上的
    ElMessage.warning(`数据库 ${payload.name} 已创建，但这些扩展没装上：${failed.join('、')}`)
  } else {
    ElMessage.success(`已创建数据库 ${payload.name}`)
  }
  store.bumpTree()
  closeEditorTab(tab.id)
}

/**
 * 连接保存完：刷新树的根节点，然后把这个标签关掉。
 *
 * 不自动连上去 —— 新建的连接密码可能还没验过，连不上会冒一串红字，
 * 而用户此刻只想"先存下来"。要连双击树上的那条就行。
 */
function onConnectionSaved(tabId: string): void {
  store.bumpTree()
  closeEditorTab(tabId)
}

/**
 * 改库（编辑数据库）。
 *
 * 载荷里只有"和原值不一样"的项（比较在对话框里做），主进程给一项拼一句 ALTER，
 * 所以这里不做任何合并 —— 直接摊进 op。
 */
async function onSubmitAlterDatabase(
  tab: { id: string; connId: string },
  payload: AlterDatabaseInput
): Promise<void> {
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.db.ddl(sid, { op: 'alterDatabase', ...payload })
    )
    ElMessage.success(`数据库 ${payload.name} 已更新`)
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/**
 * 新建用户。
 *
 * 表单只负责收字段，语句由主进程按数据库种类拼（MySQL 是 'u'@'h'，
 * 达梦 / Oracle 是双引号口令 + 默认表空间，SQL Server 是 登录名 + 库用户 两条）。
 */
async function onSubmitUser(
  tab: { id: string; connId: string },
  payload: CreateUserInput
): Promise<void> {
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.db.ddl(sid, { op: 'createUser', ...payload })
    )
    ElMessage.success(`已创建用户 ${payload.name}`)
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 新建表空间：PG 是 LOCATION 目录，达梦 / Oracle 是 DATAFILE 文件 */
async function onSubmitTablespace(
  tab: { id: string; connId: string },
  payload: CreateTablespaceInput
): Promise<void> {
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.db.ddl(sid, { op: 'createTablespace', ...payload })
    )
    ElMessage.success(`已创建表空间 ${payload.name}`)
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 编辑用户：改密码 / 默认表空间 / 权限位 / 角色，改完刷新树（分组里的清单可能变了） */
async function onAlterUser(
  tab: { id: string; connId: string },
  payload: AlterUserInput
): Promise<void> {
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.db.ddl(sid, { op: 'alterUser', ...payload })
    )
    ElMessage.success(`已更新用户 ${payload.name}`)
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 编辑表空间：改名 / 换所有者 / 扩数据文件 */
async function onAlterTablespace(
  tab: { id: string; connId: string },
  payload: AlterTablespaceInput
): Promise<void> {
  try {
    await store.withSid(tab.connId, (sid) =>
      window.api.db.ddl(sid, { op: 'alterTablespace', ...payload })
    )
    ElMessage.success(`已更新表空间 ${payload.newName || payload.name}`)
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 文件组：新建文件组（可带首个文件）或给已有文件组加文件 */
async function onSubmitFilegroup(
  tab: { id: string; connId: string },
  payload:
    | (CreateFilegroupInput & { op: 'createFilegroup' })
    | (AddFileInput & { op: 'addFile' })
): Promise<void> {
  try {
    await store.withSid(tab.connId, (sid) => window.api.db.ddl(sid, payload))
    ElMessage.success(
      payload.op === 'addFile'
        ? `已给文件组 ${payload.filegroup} 添加数据文件`
        : `已创建文件组 ${payload.name}`
    )
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 表结构：按顺序执行差异语句，一条失败就停 */
async function onSubmitTable(
  tab: { id: string; connId: string },
  p: { ops: DdlOp[]; name: string; isEdit: boolean }
): Promise<void> {
  try {
    await store.withSid(tab.connId, async (sid) => {
      for (const op of p.ops) await window.api.db.ddl(sid, op)
    })
    ElMessage.success(p.isEdit ? '表结构已更新' : `已创建表 ${p.name}`)
    store.bumpTree()
    closeEditorTab(tab.id)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 序列 / 类型 / 触发器保存成功：组件内部已落库，这里只刷新树 */
function onObjectSaved(): void {
  store.bumpTree()
}

/** 达梦不能建库：把当前标签换成「新建模式」表单 */
function onDbToSchema(tab: { id: string; connId: string; database?: string }): void {
  const cfg = store.config.connections.find((c) => c.id === tab.connId)
  store.closeTab(tab.id)
  store.openEditorTab({
    connId: tab.connId,
    database: tab.database ?? cfg?.database,
    title: '新建模式',
    editor: { form: 'create', mode: 'schema' }
  })
}

async function doExport(): Promise<void> {
  const p = await window.api.config.exportConfig()
  if (p) ElMessage.success('已导出到 ' + p)
}

async function doImport(): Promise<void> {
  try {
    const next = await window.api.config.importConfig()
    if (!next) return
    store.config.connections = next.connections
    ElMessage.success(`已导入 ${next.connections.length} 条连接`)
  } catch (err) {
    ElMessage.error('导入失败：' + (err as Error).message)
  }
}
</script>

<template>
  <div class="app">
    <div class="body">
      <aside class="side">
        <ExplorerTree
          @view-data="viewTableData"
          @view-map="viewTableMap"
          @view-db="viewRedisDb"
          @extensions="openExtensions"
          @new-query="createQuery"
          @edit="openEditConnection"
          @remove="removeConnection"
        />
      </aside>

      <main class="main">
        <!--
          操作栏。
          左侧 .acts 是"动作区"，以后加按钮就往里塞 —— 统一 图标 + 文字、
          高度 26px、间距 6px，动作之间用 .sep 分组。按钮多了会自然往右排，
          中间的连接信息用 spacer 顶到右侧，不会跟着挤。
        -->
        <!--
          标签栏：每个标签是一次「看什么」——查询 / 表数据 / Redis 库各占一个。
          「创建查询」放在这里而不是工具条里：它产出的就是一个新标签，
          和标签理应在同一个位置，点完立刻看到它多出来一个。
        -->
        <WorkspaceTabs
          :tabs="store.tabs"
          :active-id="store.activeTabId"
          @activate="store.activateTab"
          @close="store.closeTab"
          @close-others="store.closeOtherTabs"
          @close-right="store.closeTabsToRight"
          @close-all="store.closeAllTabs"
          @new-query="createQuery"
          @settings="settingsOpen = true"
          @about="aboutOpen = true"
          @update="updateOpen = true"
        />

        <!--
          结构维护编辑器：整块内容区交给它。
          modelValue 恒为 true —— 组件随标签挂载，靠 watch immediate 加载；
          关闭走组件的 close 事件，保存后的关标签由下面各 submit 处理决定。
        -->
        <template v-if="isEditorTab && editorTab">
          <ConnectionDialog
            v-if="editorTab.editor?.form === 'connection'"
            :key="editorKey"
            :conn-id="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
            @saved="onConnectionSaved(editorTab.id)"
          />
          <MongoIndexes
            v-else-if="editorTab.editor?.form === 'mongoIndex'"
            :key="editorKey"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :collection="editorTab.editor.table ?? ''"
            @close="closeEditorTab(editorTab.id)"
          />
          <MongoPipeline
            v-else-if="editorTab.editor?.form === 'mongoPipeline'"
            :key="editorKey"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :name="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
          />
          <MongoUserDialog
            v-else-if="editorTab.editor?.form === 'mongoUser'"
            :key="editorKey"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :editing="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
          />
          <MongoDocuments
            v-else-if="editorTab.editor?.form === 'mongo'"
            :key="editorKey"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :collection="editorTab.editor.table ?? ''"
            @close="closeEditorTab(editorTab.id)"
          />
          <EsWorkbench
            v-else-if="editorTab.editor?.form === 'esWorkbench'"
            :key="editorKey"
            :conn-id="editorTab.connId"
            :table="editorTab.editor.table ?? ''"
            @close="closeEditorTab(editorTab.id)"
          />
          <EsIndexDesigner
            v-else-if="editorTab.editor?.form === 'esIndex'"
            :key="editorKey"
            :conn-id="editorTab.connId"
            :name="editorTab.editor.name ?? ''"
            @close="closeEditorTab(editorTab.id)"
          />
          <TableDesigner
            v-else-if="editorTab.editor?.form === 'table'"
            pnp:key="editorKey"
            :model-value="true"
            :kind="editorTab.dbKind"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :schema="editorTab.schema ?? ''"
            :table="editorTab.editor.table"
            @close="closeEditorTab(editorTab.id)"
            :submit="(p) => onSubmitTable(editorTab!, p)"
          />
          <ObjectEditor
            v-else-if="editorTab.editor?.form === 'object'"
            :key="editorKey"
            :model-value="true"
            :kind="editorTab.dbKind"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :schema="editorTab.schema ?? ''"
            :object-kind="editorTab.editor.objectKind ?? 'sequence'"
            :name="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
            @saved="onObjectSaved"
          />
          <ObjectDialog
            v-else-if="editorTab.editor?.form === 'create'"
            :key="editorKey"
            :model-value="true"
            :mode="editorTab.editor.mode ?? 'schema'"
            :kind="editorTab.dbKind"
            :schema="editorTab.schema ?? editorTab.database"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :editing-name="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
            :submit="(p) => onSubmitObject(editorTab!, p)"
          />
          <DatabaseDialog
            v-else-if="editorTab.editor?.form === 'database'"
            :key="editorKey"
            :model-value="true"
            :kind="editorTab.dbKind"
            :conn-id="editorTab.connId"
            :editing-name="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
            :submit="(p) => onSubmitDatabase(editorTab!, p)"
            :edit-submit="(p) => onSubmitAlterDatabase(editorTab!, p)"
            @switch-to-schema="onDbToSchema(editorTab)"
          />
          <!--
            角色维护：角色是集群级对象，不属于某个库或模式，
            所以只把连接带进去，位置那两段不传。
            name 有值 = 编辑那个角色；无值 = 从「角色」分组新建。
          -->
          <RoleManager
            v-else-if="editorTab.editor?.form === 'role'"
            :key="editorKey"
            :kind="editorTab.dbKind"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :pick="editorTab.editor.name"
            :create="!editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
          />
          <!--
            用户 / 表空间 / 文件组：同一个表单管"新建"和"编辑"。
            editor.name 有值 = 编辑那一条（表单会去库里读回属性），空 = 新建。
            位置（database）由发起那个节点带过来 —— SQL Server 的用户是库级的，
            PG 的表空间是集群级的，这个字段在那一侧本来就为空。
          -->
          <UserDialog
            v-else-if="editorTab.editor?.form === 'user'"
            :key="editorKey"
            :model-value="true"
            :kind="editorTab.dbKind"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :editing="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
            :submit="(p) => onSubmitUser(editorTab!, p)"
            :alter="(p) => onAlterUser(editorTab!, p)"
          />
          <TablespaceDialog
            v-else-if="editorTab.editor?.form === 'tablespace'"
            :key="editorKey"
            :model-value="true"
            :kind="editorTab.dbKind"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :editing="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
            :submit="(p) => onSubmitTablespace(editorTab!, p)"
            :alter="(p) => onAlterTablespace(editorTab!, p)"
          />
          <FilegroupDialog
            v-else-if="editorTab.editor?.form === 'filegroup'"
            :key="editorKey"
            :model-value="true"
            :conn-id="editorTab.connId"
            :database="editorTab.database || ''"
            :filegroup="editorTab.editor.name"
            @close="closeEditorTab(editorTab.id)"
            :submit="(p) => onSubmitFilegroup(editorTab!, p)"
          />
          <!-- 扩展管理：connId / database 由发起节点带过来，标签内从服务端重读目录 -->
          <ExtensionDialog
            v-else-if="editorTab.editor?.form === 'extension'"
            :key="editorKey"
            :model-value="true"
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :conn-name="editorTab.connName"
            @close="closeEditorTab(editorTab.id)"
            @changed="onExtensionsChanged"
          />
          <!--
            用户 / 角色 / 表空间列表页：Navicat 工具栏那三个按钮打开的就是这张表。
            工具条只做「设计 / 新建 / 删除」，双击一行进同一个表单 —— 表单本身没变。
          -->
          <ManagerList
            v-else-if="
              editorTab.editor?.form === 'userList' ||
              editorTab.editor?.form === 'roleList' ||
              editorTab.editor?.form === 'tablespaceList' ||
              editorTab.editor?.form === 'mongoUserList'
            "
            :key="editorKey"
            :mode="
              editorTab.editor.form === 'mongoUserList'
                ? 'mongoUser'
                : editorTab.editor.form === 'userList'
                  ? 'user'
                  : editorTab.editor.form === 'roleList'
                    ? 'role'
                    : 'tablespace'
            "
            :conn-id="editorTab.connId"
            :database="editorTab.database"
            :conn-name="editorTab.connName"
            :db-kind="editorTab.dbKind"
          />
        </template>

        <!-- SQL 编辑区：只有点过「创建查询」才出现 -->
        <div
          v-else-if="showEditor"
          class="editor-area"
          :class="{ 'es-mode': isEsTab }"
          :style="isEsTab ? undefined : { height: editorH + 'px' }"
        >
          <!--
            编辑器头：连接 / 库 / 模式 + 美化 / 执行 / 停止。
            这三个下拉是"我现在在哪儿写 SQL"的唯一答案，所以贴着代码放，
            不跟右上角的设置、关于混在一条栏里（那是应用级动作，这是查询级状态）。
          -->
          <div class="ed-bar">
            <el-select
              :model-value="store.activeTab?.connId ?? store.activeId"
              class="pick conn"
              size="small"
              placeholder="未连接"
              popper-class="conn-popper"
              :fit-input-width="false"
              :disabled="isSource"
              @update:model-value="pickConnection"
            >
              <template #prefix>
                <DbBrand v-if="activeKind" :kind="activeKind" :size="14" />
              </template>
              <!--
                选项做成和左侧连接树同一副样子：品牌图标 + 名称 + user@host:port/db。
                只写名字的话，两台都叫「206」的连接（PG 一台、Redis 一台）在列表里
                完全分不出来，选错了才发现打开的是另一个库。
              -->
              <el-option
                v-for="c in store.config.connections"
                :key="c.id"
                :label="c.name"
                :value="c.id"
                class="conn-item"
              >
                <DbBrand
                  :kind="c.kind"
                  :size="18"
                  class="ci-ico"
                  :class="{ off: !store.open[c.id] }"
                />
                <span class="ci-text">
                  <span class="ci-name">{{ c.name }}</span>
                  <span class="ci-meta">{{ connMetaText(c) }}</span>
                </span>
              </el-option>
            </el-select>

            <!--
              Elasticsearch：没有库 / 模式这两层，换成「索引 + 方法」。
              两个都不必填 —— 索引留空 = 跨索引查（_search / _count），
              方法留空/默认 = 搜索。方法决定发出去的端点，路径会写在下面提示行上。
            -->
            <template v-if="isEsTab">
              <span class="pick-lb">索引</span>
              <!-- 虚拟列表：ES 集群上万个索引，普通 el-select 每个 option 都是实例，会卡死 -->
              <el-select-v2
                :model-value="esSelNow.index"
                class="pick es-idx"
                size="small"
                :options="esIndexOptions"
                filterable
                allow-create
                clearable
                placeholder="全部索引"
                @update:model-value="setEsSel({ index: $event ?? '' })"
              />
              <el-select
                :model-value="esSelNow.api"
                class="pick es-api"
                size="small"
                @update:model-value="setEsSel({ api: $event as EsApiKind })"
              >
                <el-option v-for="o in ES_API_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
              </el-select>
            </template>

            <el-select
              v-if="!isEsTab && canPickDatabase"
              :model-value="pickDbValue"
              class="pick"
              size="small"
              placeholder="数据库"
              :disabled="isSource || !connected"
              @update:model-value="pickDatabase"
            >
              <template #prefix>
                <DbIcon kind="database" :size="16" />
              </template>
              <el-option v-for="d in store.databases" :key="d" :label="d" :value="d" />
              <template #empty>
                <div class="dd-empty">
                  {{ store.metaLoading ? '正在读取…' : '这个连接没有可选库' }}
                </div>
              </template>
            </el-select>

            <!--
              MySQL / Redis 没有「模式」这一层，整个下拉直接不渲染。
              留着禁用状态也不好：它会占宽度、还让人以为哪里没点对。
            -->
            <el-select
              v-if="!isEsTab && canPickSchema"
              :model-value="pickSchemaValue"
              class="pick sch"
              size="small"
              placeholder="模式"
              :disabled="isSource || !connected"
              @update:model-value="pickSchema"
            >
              <template #prefix>
                <DbIcon kind="schema" :size="16" />
              </template>
              <el-option v-for="s in store.schemas" :key="s" :label="s" :value="s" />
              <!--
                空列表分两种：还在读 / 真没有。以前一律是「无数据」，
                远程金仓读 pg_database 要两三秒，那几秒里看着就像这个连接坏了。
              -->
              <template #empty>
                <div class="dd-empty">
                  {{ store.metaLoading ? '正在读取…' : '这个库没有可选模式' }}
                </div>
              </template>
            </el-select>

            <!--
              美化：改的只是编辑器里的草稿文本，落地动作还是后面的「执行 / 保存」，
              所以紧贴在它前面 —— 先修饰、再提交，顺序和手上的动作一致。
              只给图标：工具条上每多两个字，连接 / 库 / 模式三个下拉就要被挤掉一截。
              Redis 命令没有方言可排版，直接不渲染。
            -->
            <button
              v-if="!isEsTab && activeKind !== 'redis'"
              class="act fmt"
              :disabled="store.running"
              title="格式化 SQL（Alt + Shift + F）；选中一段则只格式化选中的部分"
              @mousedown.prevent
              @click="editorRef?.format()"
            >
              <UiIcon name="wand" />
            </button>
            <button
              v-if="isSource"
              class="act primary"
              :disabled="store.running"
              title="保存定义（Ctrl / ⌘ + S）"
              @click="saveSource()"
            >
              <UiIcon name="check" />
              <span>{{ store.running ? '保存中' : '保存' }}</span>
            </button>
            <template v-else>
            <button
              class="act primary"
              :disabled="store.running"
              :title="
                isEsTab
                  ? '执行（Ctrl + Enter）'
                  : activeKind === 'redis'
                    ? '发送命令（Ctrl / ⌘ + Enter）'
                    : '执行（Ctrl / ⌘ + Enter）；选中一段则只执行选中的部分'
              "
              @click="doRun()"
            >
              <UiIcon name="play" />
              <span>{{ store.running ? '执行中' : activeKind === 'redis' ? '发送' : '执行' }}</span>
            </button>
            <button
              v-if="!isEsTab"
              class="act"
              :disabled="!store.running"
              title="停止正在执行的语句"
              @click="doCancel"
            >
              <UiIcon name="stop" />
              <span>停止</span>
            </button>
            </template>
          </div>

          <!--
            Redis 连接同样可以用这个编辑器，但敲的不是 SQL —— 不点破的话
            用户会在这里试 `select * from xxx` 然后看到一句奇怪的语法错误。
          -->
          <div v-if="activeKind === 'redis'" class="kv-hint">
            Redis 连接：这里写的是 <b>Redis 命令</b>，不是 SQL —— 例如
            <code>SCAN 0 COUNT 20</code>、<code>GET user:1</code>、
            <code>HGETALL session:9f</code>。浏览 key 请双击左侧的库。
          </div>

          <!--
            定义标签的抬头：这是谁的定义、改完怎么落地。
            标题栏已经写了名字，这里补的是"哪个库哪个模式"和保存手势 ——
            浮层里原来这两件事是分开写在标题和页脚上的，现在合成一行，
            不白吃编辑器的高度。
          -->
          <div v-if="isSource" class="src-hint">
            <!-- 美化已经挪到工具条上（执行 / 保存 的前一格）：那里是"对文本做什么"的
                 地方，抬头只负责说"这是谁的定义、怎么落库" -->
            <span class="sh-tag">{{ sourceKindLabel }}</span>
            <span class="sh-path">{{ sourcePath }}</span>
            <span class="sh-note" v-if="store.activeTab?.note">{{ store.activeTab.note }}</span>
            <span class="spacer" />
            <span class="sh-save" :class="{ dirty: sourceDirty }">
              {{ sourceDirty ? '有改动 · Ctrl / ⌘ + S 保存' : 'Ctrl / ⌘ + S 保存' }}
            </span>
          </div>

          <!--
            ES：整块换成工作台（请求体 + 结果网格），不再摆 SQL 编辑器和关系表结果区。
            用 embedded 而不是 EditorFrame：工具条就在上面这一条，索引 / 方法 / 执行都在那里。
          -->
          <EsWorkbench
            v-if="isEsTab"
            ref="esPaneRef"
            embedded
            :key="store.activeTab?.id ?? ''"
            :conn-id="store.activeTab!.connId"
            :index="esSelNow.index"
            :api="esSelNow.api"
            :body="esSelNow.body"
            @update:index="setEsSel({ index: $event })"
            @update:api="setEsSel({ api: $event })"
            @update:body="setEsSel({ body: $event })"
          />
          <SqlEditor
            v-else
            ref="editorRef"
            class="ed-sql"
            :model-value="store.sql"
            :kind="activeKind ?? 'postgres'"
            :dark="store.theme === 'dark'"
            :font-size="store.config.settings.fontSize"
            :run-on-enter="isSource ? false : store.config.settings.runOnEnter"
            :functions="store.functions"
            :structure="store.structure"
            @update:model-value="store.sql = $event"
            @run="onEditorRun"
            @notice="onEditorNotice"
          />
        </div>

        <div v-if="showEditor && !isEsTab" class="splitter" @mousedown="startDrag" />

        <!-- 结果区：执行过才有内容；编辑器标签时整块让位给编辑器 -->
        <div v-if="!isEditorTab && !isEsTab" class="results">
          <!-- 地图标签：整块交给 MapView（自带过滤条 / 左侧字段切换 / 画布） -->
          <MapView v-if="isMap" />
          <!-- Redis：上下两栏的 key 树 + 详情表单，不复用关系表的 ResultPanel -->
          <RedisDataView
            v-else-if="isRedisView"
            :conn-id="store.activeTab!.connId"
            :db="store.activeTab!.database || '0'"
            :key="store.activeTab!.key || ''"
          />
          <ResultPanel
            v-else
            :result="store.result"
            :running="store.running"
            :error="store.lastError"
            :editor-open="showEditor"
            :paging="store.tablePaging"
            :kv="store.activeTab?.kind === 'redis'"
            :source="isSource"
            :hint="identHint"
            @open-key="openRedisKey"
            @delete-key="deleteRedisKey"
            @rename-key="renameRedisKey"
            @set-ttl="setRedisTtl"
            @add-key="addRedisKey"
            @apply-fix="applyIdentFix"
          />
        </div>
      </main>
    </div>

    <!-- 状态栏 -->
    <footer class="status">
      <!-- 位置串读「这个标签在哪」，不是「会话在哪」：在 public 上打开了一张
           business 的表，标签副标题写 business、状态栏却说 public，等于同一屏两个答案 -->
      <!-- 没有连接时这一格空着：不写"未连接"，有连接才出现具体位置 -->
      <span v-if="connected" class="s-item">
        <span class="dot" />
        {{ activeName }}
        <template v-if="store.tabLocation.database"> · {{ store.tabLocation.database }}</template>
        <template v-if="store.tabLocation.schema"> · {{ store.tabLocation.schema }}</template>
      </span>

      <span v-if="store.tabConn" class="s-item dim ellipsis" :title="store.tabConn.info.serverVersion">
        {{ store.tabConn.info.serverVersion }}
      </span>

      <div class="spacer" />

      <!--
        执行状态在状态栏也留一份。
        结果区可能被拖得很矮、被滚动盖住，用户点了执行却只盯着编辑器 ——
        窗口最底下这一行是"确实动了"的最后一道可见凭证。
      -->
      <span v-if="store.running" class="s-item run">
        <span class="spin" />
        {{ store.tabConn ? '执行中' : '连接中' }}
      </span>

      <template v-if="store.result && !store.running">
        <span class="s-item dim">
          {{ formatCount(store.result.results.reduce((a, r) => a + r.rowCount, 0)) }} 行
        </span>
        <span class="s-item dim">{{ formatDuration(store.result.durationMs) }}</span>
        <span class="s-item dim">{{ store.result.results.length }} 条语句</span>
      </template>
      <!-- 更新提示做成可点的小条：下载进度 / 已下载待安装 / 有新版本 -->
      <button
        v-if="updateChip"
        class="s-item upd-chip"
        :class="updateChip.kind"
        :title="'点击查看更新详情'"
        @click="updateOpen = true"
      >
        {{ updateChip.text }}
      </button>

      <span class="s-item dim">v{{ store.info?.version ?? '0.1.1' }}</span>
    </footer>

    <!-- ------------------------------------------------ 设置 -->
    <el-dialog v-model="settingsOpen" title="设置" width="460px">
      <el-form label-width="128px">
        <el-form-item label="主题">
          <el-radio-group v-model="store.config.settings.theme">
            <el-radio-button value="dark">深色</el-radio-button>
            <el-radio-button value="light">浅色</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="编辑器字号">
          <el-input-number
            v-model="store.config.settings.fontSize"
            :min="10"
            :max="22"
            @change="onSettingChange"
          />
          <span class="hint">px</span>
        </el-form-item>
        <el-form-item label="回车执行">
          <el-switch v-model="store.config.settings.runOnEnter" @change="onSettingChange" />
          <span class="hint">开启后换行用 Shift + 回车</span>
        </el-form-item>
        <el-form-item label="启动时检查更新">
          <el-switch v-model="store.config.settings.updateAutoCheck" @change="onSettingChange" />
          <span class="hint">关掉后只在齿轮菜单里手动查</span>
        </el-form-item>
        <el-form-item label="配置文件">
          <div class="cfg-actions">
            <el-button size="small" @click="doExport">导出（不含密码）</el-button>
            <el-button size="small" @click="doImport">导入</el-button>
          </div>
        </el-form-item>
      </el-form>
    </el-dialog>

    <!-- ------------------------------------------------ 关于 -->
    <el-dialog v-model="aboutOpen" title="关于 ThBD" width="480px">
      <div class="about">
        <div class="logo">ThBD</div>
        <p class="ver">版本 {{ store.info?.version ?? '0.1.1' }}</p>
        <p class="desc">数据库管理工具：连接树、SQL 编辑器、结果表格。<br />支持 PostgreSQL / MySQL / 人大金仓 KingBase / 达梦 DM。</p>
        <div class="drivers">
          <div v-for="d in store.info?.drivers ?? []" :key="d.kind" class="drv">
            <DbBrand :kind="d.kind" />
            <span class="dname">{{ KIND_LABEL[d.kind] }}</span>
            <span class="dstate" :class="{ bad: !d.available }">
              {{ d.available ? (d.version ? 'v' + d.version : '可用') : '未安装' }}
            </span>
            <span v-if="!d.available" class="dwhy">{{ d.reason }}</span>
          </div>
        </div>
        <p class="meta">
          Electron {{ store.info?.electron }} · Node {{ store.info?.node }} · Chromium
          {{ store.info?.chrome }}
        </p>
        <div class="about-actions">
          <el-button
            size="small"
            type="primary"
            @click="
              () => {
                aboutOpen = false
                updateOpen = true
              }
            "
          >
            检查更新<span v-if="updateState.result?.hasUpdate" class="upd-badge" />
          </el-button>
        </div>
      </div>
    </el-dialog>

    <!-- 检查更新：检查 / 下载 / 安装都在同一个弹窗里走完 -->
    <UpdateDialog v-model="updateOpen" />

    <!-- 全局右键菜单：一份渲染器管整个应用（含弹窗里的输入框） -->
    <ContextMenu />

    <!-- 导入 / 导出进度：居中弹框，跑着的时候不许关，只能取消 -->
    <IoPanel />

    <!-- 全局悬停提示：把各处原生的 title 接管成 Element Plus 的 tooltip -->
    <TooltipLayer />

  </div>
</template>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.side {
  width: var(--sidebar-w);
  flex: 0 0 auto;
  min-height: 0;
}
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}

/* --------------------------------------------------------- 操作栏按钮组 */
.acts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
/*
 * 动作按钮的统一规格：图标 14 + 文字 12、高 26、横向内边距 10。
 * 以后加"导出结果""格式化 SQL"这类按钮直接复用 .act，不用再定尺寸。
 */
.act {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.act .ui-icon {
  color: var(--text-dim);
}
/* 点完不留系统焦点框：按钮自己的边框已经表达状态，外面再套一圈强调色很脏 */
.act:focus,
.act:focus-visible {
  outline: none;
}
.act:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--accent);
}
.act:hover:not(:disabled) .ui-icon {
  color: var(--accent);
}
.act:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
/* 每个区域只有一个主按钮，多了就互相抢注意力 */
.act.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #06231f;
  font-weight: 600;
}
.act.primary .ui-icon {
  color: #06231f;
}
.act.primary:hover:not(:disabled) {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
}
.act.danger {
  border-color: var(--danger);
  background: transparent;
  color: var(--danger);
}
.act.danger .ui-icon {
  color: var(--danger);
}
.act.danger:hover:not(:disabled) {
  background: rgba(224, 85, 95, 0.12);
  border-color: var(--danger);
}
.sep {
  width: 1px;
  height: 18px;
  background: var(--border);
}
.spacer {
  flex: 1;
}

/* -------------------------------------------------------- 编辑区与结果 */
.editor-area {
  flex: 0 0 auto;
  min-height: 0;
  overflow: hidden;
  background: var(--bg);
  display: flex;
  flex-direction: column;
}
/*
  ES 查询标签：不跟关系库那样"编辑器固定高度 + 下面单独一块结果区"。
  它自己的面板里就是「请求体 + 结果网格」，所以这一块要吃掉剩下的全部高度，
  下面那条 splitter 和 results 都不渲染（见模板）。
*/
.editor-area.es-mode {
  flex: 1 1 auto;
}

/*
 * 编辑器头。
 * 高度压到 34（按钮 26 + 上下 4）：这一条只是"定位上下文 + 起停"，不是主工具栏，
 * 抢走的每一像素都是从代码行里扣的。
 */
.ed-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
}
.ed-bar .pick {
  width: 152px;
}
.ed-bar .pick.conn {
  width: 168px;
}
.ed-bar .pick.sch {
  width: 128px;
}
/* ES：索引下拉要放得下长索引名（geometry_5364 这种），方法下拉按最长的那项定宽 */
.ed-bar .pick.es-idx {
  width: 208px;
}
.ed-bar .pick.es-api {
  width: 190px;
}
/* 「索引 / 方法」两个小标签：跟下拉同一行，字号压到 12px 不抢戏 */
.ed-bar .pick-lb {
  font-size: 12px;
  color: var(--text-dim);
  margin-left: 2px;
}
/* el-select 默认 32px 高，跟旁边 26px 的按钮对不齐 —— 压到同一基线 */
.ed-bar .pick :deep(.el-select__wrapper) {
  min-height: 26px;
  padding: 0 8px;
  font-size: 12px;
  box-shadow: 0 0 0 1px var(--border) inset;
  background: var(--bg-elev);
}
.ed-bar .pick :deep(.el-select__wrapper:hover) {
  box-shadow: 0 0 0 1px var(--accent) inset;
}
.ed-bar .pick :deep(.el-select__placeholder) {
  font-size: 12px;
}
/* 图标别贴着文字，el-select 默认的 prefix 间距太挤。
   库 / 模式的前缀改用 DbIcon（16 单位 viewBox、1:1 渲染），
   不再用 el-select 自带图标，所以这里只需要管间距和对齐 */
.ed-bar .pick :deep(.el-select__prefix) {
  margin-right: 5px;
  display: flex;
  align-items: center;
}
.ed-bar .act {
  height: 26px;
}
/* 执行和停止挨着放，中间不留缝，视觉上是一对 */
.ed-bar .act.primary {
  margin-left: 4px;
}
/*
 * 美化：只有图标，用 26 的方框托住 16 的图标，跟旁边带字的按钮同高同宽节奏。
 * 「美化 + 执行 / 保存」是一组动作：和左边的下拉拉开 4px，两者之间只留常规缝。
 */
.ed-bar .act.fmt {
  justify-content: center;
  width: 26px;
  padding: 0;
  margin-left: 4px;
}
.ed-bar .act.fmt + .act.primary {
  margin-left: 0;
}
.ed-sql {
  flex: 1;
  min-height: 0;
}
/* Redis 连接下的方言提示条：只在需要的时候占一行，不挤编辑区 */
.kv-hint {
  flex: 0 0 auto;
  padding: 5px 10px;
  font-family: var(--font-ui);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-dim);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  border-bottom: 1px solid var(--border);
}
.kv-hint b {
  color: var(--text);
  font-weight: 600;
}
.kv-hint code {
  padding: 0 3px;
  border-radius: 3px;
  background: var(--bg-hover);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text);
}

/*
 * 视图 / 函数定义的抬头。
 *
 * 和 Redis 那条提示同一档视觉（8% accent 底 + 下边框），但排成一行：
 * 左边是"这是谁的定义"，右边是"怎么保存"。高度锁死在 26px ——
 * 编辑区本来就矮，抬头多占一行，代码就少一行。
 */
.src-hint {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 26px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--accent) 7%, transparent);
  font-family: var(--font-ui);
  font-size: 11.5px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
}
/* 类型标签：视图 / 函数。用一个描边小方块托住，和后面的全名分开 */
.sh-tag {
  flex: none;
  padding: 0 5px;
  height: 16px;
  line-height: 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: 3px;
  color: var(--accent);
  font-size: 10.5px;
}
.sh-path {
  flex: none;
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text);
}
/* 驱动的解释（比如"这个版本读不到定义"）：跟在全名后面，压暗一档 */
.sh-note {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-faint);
}
.sh-save {
  flex: none;
  color: var(--text-faint);
}
/* 改过但没存：换成 accent，别让人关标签时才发现丢了一段 SQL */
.sh-save.dirty {
  color: var(--accent);
  font-weight: 500;
}

.splitter {
  flex: 0 0 auto;
  height: 5px;
  cursor: row-resize;
  background: var(--bg-panel);
  /* 只留一条线：上下各一条会在 5px 的抓手带上画出"两道横杠"，
     看着像编辑器被框了一层、结果区又被框了一层 */
  border-top: 1px solid var(--border);
  position: relative;
}
.splitter::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  width: 34px;
  height: 1px;
  background: var(--border);
}
.splitter:hover::after {
  background: var(--accent);
}
.results {
  flex: 1;
  min-height: 0;
}

/* ------------------------------------------------------------- 状态栏 */
.status {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 14px;
  height: 26px;
  padding: 0 12px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
  font-size: 11px;
  color: var(--text-dim);
}
.s-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.s-item.dim {
  color: var(--text-faint);
}
.s-item.ellipsis {
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 状态栏里的执行指示：比正文小一号，别让 26px 的高度被顶起来 */
.s-item.run {
  color: var(--accent);
}
.s-item.run .spin {
  width: 9px;
  height: 9px;
  border: 1.5px solid var(--accent);
  border-right-color: transparent;
  border-radius: 50%;
  animation: sspin 0.8s linear infinite;
}
@keyframes sspin {
  to {
    transform: rotate(360deg);
  }
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}

/* -------------------------------------------------------------- 对话框 */
.hint {
  margin-left: 10px;
  color: var(--text-faint);
  font-size: 11.5px;
}
.cfg-actions {
  display: flex;
  gap: 8px;
}
.tip {
  margin: 0;
  color: var(--text-faint);
  font-size: 11.5px;
  line-height: 1.6;
}

.about {
  text-align: center;
}
.logo {
  font-size: 26px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--accent);
}
.ver {
  margin: 2px 0 12px;
  color: var(--text-faint);
  font-size: 12px;
}
.desc {
  margin: 0 0 14px;
  color: var(--text-dim);
  font-size: 12.5px;
  line-height: 1.7;
}
.drivers {
  text-align: left;
  border-top: 1px solid var(--border-soft);
  padding-top: 8px;
}
.drv {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
  font-size: 12px;
}
.dname {
  color: var(--text);
}
.dstate {
  margin-left: auto;
  color: var(--accent);
  font-size: 11px;
}
.dstate.bad {
  color: var(--warn);
}
.dwhy {
  width: 100%;
  color: var(--text-faint);
  font-size: 10.5px;
  padding-left: 22px;
  word-break: break-all;
}
.meta {
  margin: 14px 0 0;
  color: var(--text-faint);
  font-size: 10.5px;
}
.about-actions {
  margin-top: 14px;
}
.upd-badge {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 6px;
  border-radius: 50%;
  background: currentColor;
  vertical-align: middle;
}

/* 状态栏更新提示：可点，但别做成大按钮顶高 26px 的状态栏 */
.upd-chip {
  border: none;
  border-radius: 3px;
  padding: 1px 6px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: inherit;
  font-family: inherit;
  cursor: pointer;
}
.upd-chip:hover {
  background: var(--bg-hover);
}
.upd-chip.ready {
  color: var(--success);
}
</style>

<style>
/* ============================================================================
 * 连接下拉（编辑器头部）的选项
 *
 * 这段必须**非 scoped**：下拉弹层 teleport 到 body 上，scoped 的 data-v 属性
 * 虽然也在 slot 内容上，但 el-select-dropdown__item 是 Element Plus 自己渲染的
 * 元素，一写 :deep 就得一路往上找根，不如直接用 popper-class 圈住这块地。
 *
 * 视觉对齐左侧连接树：品牌图标做状态（未连接灰掉）、名称一行、地址一行。
 * ========================================================================== */
.conn-popper .el-select-dropdown {
  min-width: 268px;
}
/* 默认 item 是 34px 单行、左右内边距 20/32，双行放不下，全部重来 */
.conn-popper .el-select-dropdown__item.conn-item {
  height: auto;
  min-height: 42px;
  padding: 5px 10px;
  line-height: normal;
  display: flex;
  align-items: center;
  gap: 8px;
}
.conn-popper .ci-ico {
  flex: 0 0 auto;
}
/* 未连接 = 灰底白图形的徽标，和树上一致（灰⇄彩由 DbBrand 的 .off 规则负责，
   这里不再压 opacity） */
.conn-popper .ci-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.conn-popper .ci-name {
  font-size: 12.5px;
  color: var(--text);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conn-popper .ci-meta {
  font-size: 10.5px;
  color: var(--text-faint);
  font-family: var(--font-mono);
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* EP 默认给选中项加粗 + primary 色；名称是自定义 span，得单独接过来 */
.conn-popper .el-select-dropdown__item.is-selected .ci-name {
  color: var(--accent);
  font-weight: 500;
}
/* 未连接的那条整体压暗，和图标灰掉是同一件事 */
.conn-popper .el-select-dropdown__item.conn-item:has(.ci-ico.off) .ci-name {
  color: var(--text-dim);
}

/*
 * 库 / 模式下拉的空态文案。
 *
 * 同上面一样必须写在非 scoped 块里：这条文案在 teleport 到 body 的弹层里，
 * scoped 的 data-v 选择器到不了那儿，写了也不会生效。
 */
.dd-empty {
  padding: 6px 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-faint);
  text-align: center;
}
</style>
