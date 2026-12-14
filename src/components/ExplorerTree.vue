<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElLoading, ElMessage, ElMessageBox } from 'element-plus'
import {
  Box,
  Brush,
  CopyDocument,
  Delete,
  Document,
  Download,
  Edit,
  EditPen,
  Grid,
  MapLocation,
  Plus,
  Refresh,
  Search,
  Setting,
  SwitchButton,
  Tickets,
  Files,
  Upload,
  View
} from '@element-plus/icons-vue'
import type {
  ConnectionConfig,
  DbKind,
  DdlOp,
  DumpArchiveMeta,
  DumpFormat,
  DumpMode,
  ExecuteResult,
  ObjectKind,
  SourceTarget,
  TableInfo
} from '../../electron/types'
import { isMysqlLike } from '../../electron/types'
import { useAppStore } from '../stores/app'
import { useIoStore, type IoField } from '../stores/io'
import { connMetaText } from '../utils/connLabel'
import DbBrand from './DbBrand.vue'
import DbIcon from './DbIcon.vue'
import UiIcon from './UiIcon.vue'
import ExportFormatDialog from './ExportFormatDialog.vue'
import TableInfoDialog from './TableInfoDialog.vue'
import QueryResultDialog from './QueryResultDialog.vue'
import MonitorDialog from './MonitorDialog.vue'
import SpatialDialog from './SpatialDialog.vue'

const emit = defineEmits<{
  /** 查看表 / 视图数据：右侧不进编辑器，按 SQL 级 limit/offset 分页 */
  viewData: [target: { connId: string; database?: string; schema?: string; table: string }]
  /** 把表里的矢量数据画到地图上（新标签，高德底图） */
  viewMap: [target: { connId: string; database?: string; schema?: string; table: string }]
  /** 双击 Redis 的库：右侧显示这个库的 KEY / VALUE 列表 */
  viewDb: [target: { connId: string; database?: string }]
  /** 数据库节点右键「管理扩展」：只有 PG 系有这个入口 */
  extensions: [target: { connId: string; database?: string; connName?: string }]
  /** 节点右键「新建查询」：连接 / 库 / 模式三个层级带的位置不同，见 ctxNewQuery */
  newQuery: [target: { connId: string; database?: string; schema?: string }]
  edit: [cfg: ConnectionConfig]
  remove: [id: string]
}>()

const store = useAppStore()

/* ---------------------------------------------------------------- 右键菜单 */

/**
 * 连接节点的右键菜单：连接开关 / 编辑 / 删除。
 * hover 出一排小按钮在窄侧栏里容易误点，右键是桌面工具的通用肌肉记忆。
 */
/** 右键菜单的目标：连接之外还要能对库 / 模式 / 表改名，所以记录完整节点信息 */
type CtxTarget = {
  x: number
  y: number
  type: TreeNode['type']
  nodeId: string
  label: string
  connId?: string
  database?: string
  schema?: string
  relKind?: string
  /** 分类节点（数据表 / 数据视图 / 函数）属于哪一类 */
  cat?: Cat
  /** 库级分组节点（模式 / 表空间 / 用户 / 角色）属于哪一类 */
  group?: LibGroup
  /** 保存的聚合管道节点：配置文件里那条收藏的 id（重命名 / 删除要用） */
  queryId?: string
}
const ctxMenu = ref<CtxTarget | null>(null)
/** 菜单根节点，「点别处就关」要靠它判断这一下点的是不是菜单自己 */
const ctxEl = ref<HTMLDivElement | null>(null)

/** 当前右键的这条连接是否已连着 —— 决定菜单显示"连接"还是"断开连接" */
const ctxOpen = computed(() => {
  const id = ctxMenu.value?.connId
  return id ? !!store.open[id] : false
})

/**
 * 右键的那条连接是什么库。
 *
 * 连接节点上的「新建」一项按库走两条路：Oracle 没有 CREATE DATABASE（实例由
 * DBCA 建，PDB 由 CDB 建），它能建的是「用户」，而 Oracle 的用户就是模式 ——
 * Navicat 在这一层也只叫「用户」，不单列「模式」，所以这里同样写「新建用户」，
 * 点开的是用户表单，不是建库表单。
 */
const ctxConnKind = computed<DbKind | undefined>(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind : undefined
})

/** 改名的对象名，菜单文案跟着变 */
const ctxRenameLabel = computed(() => {
  const t = ctxMenu.value
  if (!t) return '重命名'
  if (t.type === 'database') return '重命名数据库'
  if (t.type === 'schema') {
    // Oracle 的 schema 就是用户，Navicat 在这层也叫"用户"：DROP SCHEMA 实际发的是 DROP USER
    return ctxNodeKind.value === 'oracle' ? '重命名用户' : '重命名模式'
  }
  if (t.relKind === 'matview') return '重命名实体化视图'
  return t.relKind === 'view' ? '重命名视图' : '重命名表'
})

/**
 * 序列 / 类型 / 触发器共用同一套菜单，「编辑属性」用的就是它们各自在树上的那个图标。
 *
 * 菜单图标统一走 DbIcon 的**线条版**：形状跟树上一个样，颜色则回到菜单自己的
 * 灰阶（树上的分类节点是实心色块，照搬进菜单会把一行 12px 的小字压下去）。
 */
const ctxObjIcon = computed<'sequence' | 'type' | 'trigger'>(() => {
  const t = ctxMenu.value?.type
  return t === 'type' || t === 'trigger' ? t : 'sequence'
})

/**
 * 这几类在树上借用了 table 节点（同一层、同一套渲染），但库里不是表：
 * 同义词只是一个别名，包 / 存储过程 / 事件是源码对象。
 *
 * 「编辑表结构」「清空表」「导出表」「改名」「删除」对它们全都不成立 ——
 * 真发过去只会得到一句 `table xxx does not exist`，所以菜单里直接收起。
 */
function nonTableRel(k?: string): boolean {
  return k === 'synonym' || k === 'package' || k === 'procedure' || k === 'event'
}

/** 当前右键的是不是"只能看定义"的源码对象 */
const ctxSourceKind = computed<'package' | 'procedure' | 'event' | 'synonym' | null>(() => {
  const k = ctxMenu.value?.relKind
  return k === 'package' || k === 'procedure' || k === 'event' || k === 'synonym' ? k : null
})

/** 当前右键的对象不是表（同义词或源码对象） */
const ctxNonTable = computed(() => nonTableRel(ctxMenu.value?.relKind))

/** 达梦这几类对象只让读、不让改（后端 objectInfo 也是 editable:false），别摆一个点了必失败的删除 */
const ctxCanDropObj = computed(() => {
  const id = ctxMenu.value?.connId
  const kind = id ? cfgOf(id)?.kind : undefined
  return !!kind && kind !== 'dm' && kind !== 'redis' && kind !== 'mongodb'
})

/** MySQL 改不了库名、也没有独立的模式层；达梦改不了库名 —— 菜单据此隐藏 */
const ctxCanRename = computed(() => {
  const t = ctxMenu.value
  const kind = t?.connId ? cfgOf(t.connId)?.kind : undefined
  if (!t || !kind) return false
  if (t.type === 'database') return kind === 'postgres' || kind === 'kingbase'
  if (t.type === 'schema') return !isMysqlLike(kind)
  if (t.type === 'table') return !nonTableRel(t.relKind)
  return false
})

/**
 * 这张表有没有矢量数据 —— 决定要不要摆「地图查看」。
 *
 * 树上的表节点是叶子，右键时手里只有表名，所以"有没有 geometry 列"要问库。
 * 模式的空间字段索引在展开「数据表」时就已经顺手拉过一次（见 catChildrenOf），
 * 正常情况下这里是即答；真没拉到（刚打开就右键）就返回 true ——
 * 宁可多摆一项、点进去明说"这个对象没有空间字段"，也不要让人以为菜单坏了。
 */
const ctxHasSpatial = computed(() => {
  const t = ctxMenu.value
  if (!t || t.type !== 'table' || !t.connId || nonTableRel(t.relKind)) return false
  const known = store.spatialTables(t.connId, t.database, t.schema)
  if (!known) return true
  return known[(t.label ?? '').toLowerCase()] !== undefined
})

function onNodeContextMenu(e: MouseEvent, data: TreeNode): void {
  if (
    ![
      'conn',
      'database',
      'group',
      'schema',
      'tablespace',
      'file',
      'filegroup',
      'user',
      'role',
      'cat',
      'table',
      /** MongoDB 的集合：右键菜单（新建/重命名/复制/清空/删除）挂在这一类上 */
      'collection',
      'function',
      'sequence',
      'type',
      'trigger',
      /** MongoDB 保存的聚合管道 */
      'pipeline',
      /**
       * Elasticsearch 的索引节点。
       * 漏在这一列里 = 右键直接被 return 掉，菜单模板写得再全也不会弹 ——
       * 上一轮加「编辑索引 / 删除索引」时就踩了这个：模板加了，白名单没加。
       */
      'esindex'
    ].includes(data.type)
  ) {
    return
  }
  // 挡掉系统右键菜单；stopPropagation 避免自己开菜单的动作又把自己的关闭逻辑触发一遍
  e.preventDefault()
  e.stopPropagation()

  const at = { x: e.clientX, y: e.clientY }
  ctxMenu.value = {
    x: at.x,
    y: at.y,
    type: data.type,
    nodeId: data.id,
    label: data.label,
    connId: data.connId,
    database: data.database,
    schema: data.schema,
    relKind: data.relKind,
    cat: data.cat,
    group: data.group,
    queryId: data.queryId
  }

  /*
   * 二级菜单往哪边展开：菜单宽 172 打底、子菜单约 150，
   * 右边放不下就往左翻 —— 不然在贴着窗口右边缘的模式节点上右键，
   * 「只导出结构」那几项会直接跑到屏幕外面。
   */
  ctxSubFlip.value = at.x + 172 + 160 > window.innerWidth

  /*
   * 表节点：顺手确认一下这个模式的空间字段索引在不在。
   *
   * 正常路径上「数据表」展开时已经拉过了（见 catChildrenOf），这一步是空操作；
   * 冷启动直接右键时它会补一次，索引一落地 ctxHasSpatial 重新算，
   * 「地图查看」会在菜单里出现 / 消失 —— 比永远少一项要好。
   */
  if (data.type === 'table' && data.connId) {
    void store.ensureSpatialIndex(data.connId, data.database, data.schema)
  }

  /*
   * 先按鼠标点摆出来，下一帧量真实尺寸再决定往哪翻。
   * 以前是拿写死的 200 / 260 往回缩 —— 那是按"最多 5 项"估的，
   * 表节点的菜单有 9 项，估错就直接超出屏幕。
   */
  void nextTick(() => {
    const el = ctxEl.value
    if (!el || !ctxMenu.value) return
    const box = el.getBoundingClientRect()
    const pad = 6
    let { x, y } = at
    if (x + box.width > window.innerWidth - pad) x = Math.max(pad, at.x - box.width)
    if (y + box.height > window.innerHeight - pad) y = Math.max(pad, at.y - box.height)
    if (x !== ctxMenu.value.x || y !== ctxMenu.value.y) ctxMenu.value = { ...ctxMenu.value, x, y }
  })
}

function closeCtx(): void {
  ctxMenu.value = null
}

function ctxToggleConnect(): void {
  const id = ctxMenu.value?.connId
  closeCtx()
  if (id) void toggleConnect(id)
}

/**
 * 刷新右键的那个节点：丢掉它已加载的子树，重拉一遍。
 *
 * 表 / 函数是叶子，刷自己没东西可刷，所以实际重拉的是它所在的那个分类节点；
 * 分类节点刷的是它缓存下来的那一批条目（把 items 删掉，下次展开现查）。
 */
function ctxEditMongoFunction(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  void openMongoFunction({
    id: t.nodeId,
    label: t.label,
    type: 'function',
    relKind: 'mongoFunc',
    connId: t.connId,
    database: t.database
  })
}

/** 集合右键：打开文档视图（和双击同一条路径） */
function ctxOpenCollection(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  store.openEditorTab({
    connId: t.connId,
    database: t.database,
    title: `集合 ${t.label}`,
    editor: { form: 'mongo', table: t.label }
  })
}

/** 集合右键：清空（只删文档，集合与索引留着） */
async function ctxClearCollection(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  const ok = await askConfirm(
    `清空集合「${t.label}」里的全部文档？集合本身和索引会保留，删除不可恢复。`,
    '清空集合'
  )
  if (!ok) return
  try {
    const n = await store.withSid(t.connId, (sid) =>
      window.api.db.mongoClearCollection(sid, t.database!, t.label)
    )
    ElMessage.success(`已删除 ${n} 条文档`)
    void ctxRefreshNode(t.nodeId)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 集合右键：删除集合 */
async function ctxDropCollection(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  const ok = await askConfirm(`删除集合「${t.label}」？集合里的文档与索引会一起消失。`, '删除集合')
  if (!ok) return
  try {
    await store.withSid(t.connId, (sid) =>
      window.api.db.mongoDropCollection(sid, t.database!, t.label)
    )
    ElMessage.success('集合已删除')
    void ctxRefreshNode(t.nodeId)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 集合的新建 / 重命名 / 复制都只是要一个名字，统一走输入框 */
async function askName(title: string, tip: string, value = ''): Promise<string | null> {
  try {
    const r = await ElMessageBox.prompt(tip, title, {
      inputValue: value,
      confirmButtonText: '确定',
      cancelButtonText: '取消',
      inputPattern: /^[^\s$]{1,120}$/,
      inputErrorMessage: '名字不能为空，也不能包含空格和 $'
    })
    return r.value.trim()
  } catch {
    return null
  }
}

/** 新建集合：挂在这个集合所在的库下 */
async function ctxNewCollection(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  const name = await askName('新建集合', '集合名')
  if (!name) return
  try {
    await store.withSid(t.connId, (sid) =>
      window.api.db.mongoCreateCollection(sid, t.database!, name)
    )
    ElMessage.success(`集合 ${name} 已创建`)
    void ctxRefreshNode(t.nodeId)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

async function ctxRenameCollection(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  const name = await askName('重命名集合', '新的集合名', t.label)
  if (!name || name === t.label) return
  try {
    await store.withSid(t.connId, (sid) =>
      window.api.db.mongoRenameCollection(sid, t.database!, t.label, name)
    )
    ElMessage.success('集合已重命名')
    void ctxRefreshNode(t.nodeId)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

async function ctxCopyCollection(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  const name = await askName('复制集合', '目标集合名', `${t.label}_copy`)
  if (!name) return
  try {
    await store.withSid(t.connId, (sid) =>
      window.api.db.mongoCopyCollection(sid, t.database!, t.label, name)
    )
    ElMessage.success(`已复制为 ${name}`)
    void ctxRefreshNode(t.nodeId)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 设计集合：先落到索引页（Navicat 的「设计集合」也是这本账） */
function ctxDesignCollection(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  store.openEditorTab({
    connId: t.connId,
    database: t.database,
    title: `索引 ${t.label}`,
    editor: { form: 'mongoIndex', table: t.label }
  })
}

/* ------------------------------------------------ MongoDB 函数源码 */

/** 只读的 system.js 函数正文 */
const mfn = ref<{ name: string; code: string } | null>(null)
const mfnOpen = ref(false)
const mfnLoading = ref(false)

async function openMongoFunction(d: TreeNode): Promise<void> {
  if (!d.connId || !d.database) return
  mfn.value = { name: d.label, code: '' }
  mfnOpen.value = true
  mfnLoading.value = true
  try {
    const code = await store.withSid(d.connId, (sid) =>
      window.api.db.mongoFunction(sid, d.database!, d.label)
    )
    mfn.value = { name: d.label, code }
  } catch (err) {
    mfn.value = { name: d.label, code: `读取失败：${errText(err)}` }
  } finally {
    mfnLoading.value = false
  }
}

/** 只重载一个节点的子项（集合被删/清之后刷新它所在的库） */
function ctxRefreshNode(nodeId: string): void {
  const node = findNode(nodeId)
  const parent = node ? findParent(node.id) : null
  if (parent) {
    delete parent.items
    void reloadNode(parent, expanded.value.has(parent.id))
  }
}

/* ------------------------------------------ MongoDB：导出 / 导入 / 信息 */

/**
 * 导出文件名里的时间戳：`20261120_2315`。
 *
 * 只到分钟，不写秒 —— 同一分钟里连点两次导出时由系统自己加 (1)，
 * 比名字里塞一串秒更好认。
 */
function stampName(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`
}

/** 文件名里不能出现的字符换掉（集合名可能带点、空格） */
function safeFileName(s: string): string {
  return s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'mongo'
}

/**
 * 集合 / 整库导出。
 *
 * 走"先选落点、再让主进程写"的老路（和关系库的导出向导一致）：
 * 内容不进渲染进程，几十 MB 的 JSON 不会把界面卡住。
 */
async function ctxMongoExport(format: 'json' | 'csv'): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  // 集合节点带 label；库节点上"整库导出"用的是库名
  const isCollection = !!t.label && t.type === 'collection'
  const scope = isCollection ? t.label : t.database
  const connId = t.connId
  const database = t.database
  try {
    const path = await window.api.dialog.pickSave(
      isCollection ? `导出集合 ${scope}` : `导出数据库 ${scope}`,
      `${safeFileName(scope)}_${stampName()}.${format}`,
      format === 'csv' ? 'CSV' : 'JSON',
      format
    )
    if (!path) return
    const loading = ElLoading.service({
      text: `正在导出 ${scope}…`,
      background: 'rgba(0, 0, 0, 0.35)'
    })
    try {
      const r = await store.withSid(connId, (sid) =>
        window.api.db.mongoExport(sid, {
          database,
          collection: isCollection ? scope : undefined,
          format,
          path
        })
      )
      const bits = [`${r.docs.toLocaleString()} 条文档`]
      if (r.collections && r.collections > 1) bits.push(`${r.collections} 个集合`)
      ElMessage.success(`已导出 ${bits.join(' · ')}`)
      if (r.warnings?.length) {
        void ElMessageBox.alert(r.warnings.join('\n'), '导出完成，但有几处需要注意', {
          confirmButtonText: '知道了'
        })
      }
    } finally {
      loading.close()
    }
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/**
 * 集合 / 整库导入。
 *
 * 默认**追加**：MongoDB 没有"整体回滚"，一上来就清空等于把用户原有的数据
 * 先删了再试 —— 文件有问题时连退路都没有。要覆盖就先在右键里「清空集合」。
 */
async function ctxMongoImport(format: 'json' | 'csv'): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  const isCollection = !!t.label && t.type === 'collection'
  const scope = isCollection ? t.label : t.database
  const connId = t.connId
  const database = t.database
  try {
    const path = await window.api.dialog.pickFile(
      isCollection ? `导入到集合 ${scope}` : `导入到数据库 ${scope}`,
      format === 'csv' ? 'CSV' : 'JSON',
      format
    )
    if (!path) return
    const loading = ElLoading.service({
      text: `正在导入 ${scope}…`,
      background: 'rgba(0, 0, 0, 0.35)'
    })
    try {
      const r = await store.withSid(connId, (sid) =>
        window.api.db.mongoImport(sid, {
          database,
          collection: isCollection ? scope : undefined,
          format,
          path
        })
      )
      ElMessage.success(`已导入 ${r.docs.toLocaleString()} 条文档（追加）`)
      if (r.warnings?.length) ElMessage.warning(r.warnings.join('；'))
      void ctxRefreshNode(t.nodeId)
    } finally {
      loading.close()
    }
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 集合信息（Navicat 的「数据字典」）：文档数 / 平均大小 / 存储 / 索引 */
function ctxCollectionInfo(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  infoTarget.value = {
    connId: t.connId,
    database: t.database,
    schema: t.database,
    name: t.label
  }
  infoOpen.value = true
}

/** 打开 MongoDB 的用户列表（账号是库级对象，默认看 admin） */
async function ctxOpenMongoUsers(): Promise<void> {
  const t = ctxMenu.value
  const cfg = t?.connId ? cfgOf(t.connId) : undefined
  closeCtx()
  if (!t?.connId || !cfg) return
  try {
    await ensureOpen(t.connId)
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }
  const database = t.database || 'admin'
  store.openEditorTab({
    connId: t.connId,
    database,
    title: `用户列表 · ${cfg.name ?? t.connId}`,
    editor: { form: 'mongoUserList' }
  })
}

/* ------------------------------------------------------ 聚合管道 */

/** 保存的管道跟着连接走，schema 位打一个固定标记，和普通查询分开 */
const PIPELINE_SCHEMA = '#pipeline'

/** 打开一条管道（新建 / 双击收藏都走这里） */
function openPipeline(connId: string, database: string, name?: string): void {
  const cfg = cfgOf(connId)
  if (!cfg) return
  store.openEditorTab({
    connId,
    database,
    title: name ? `管道 ${name} · ${cfg.name ?? connId}` : `新建管道 · ${cfg.name ?? connId}`,
    editor: { form: 'mongoPipeline', name }
  })
}

function ctxNewPipeline(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  openPipeline(t.connId, t.database)
}

function ctxOpenPipeline(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  openPipeline(t.connId, t.database, t.label)
}

/**
 * 右键「新建查询」：查询落在哪个位置，由用户右键的那个节点决定。
 *
 * 三个层级各差一档：
 *   · 连接节点 —— 只定连接，库 / 模式跟会话的默认值走；
 *   · 库节点   —— 连接 + 库；
 *   · 模式节点 —— 连接 + 库 + 模式（PG 系的 search_path 跟着落过去，裸表名才对得上）。
 *
 * 桌面工具里这一项是"从当前位置开始干活"的入口：用户已经用右键说出了位置，
 * 再让他回工具栏从三个下拉里挑一遍，等于把同一件事问了两遍。
 */
function ctxNewQuery(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  emit('newQuery', {
    connId: t.connId,
    database: t.type === 'database' || t.type === 'schema' ? t.database ?? t.label : undefined,
    schema: t.type === 'schema' ? t.schema ?? t.label : undefined
  })
}

function ctxRefresh(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t) return
  const node = findNode(t.nodeId)
  // 函数是叶子，只能刷它所在的分类；表自己有字段层，刷自己就是把字段重查一遍
  if (t.type === 'function') {
    const parent = findParent(t.nodeId)
    // 父分类节点上存着上一批结果，不清掉就刷了个寂寞
    if (parent) delete parent.items
    void reloadNode(parent, !!parent && expanded.value.has(parent.id))
    return
  }
  if (t.type === 'cat') {
    if (node) delete node.items
    void reloadNode(node, true)
    return
  }
  void reloadNode(node, !!node && expanded.value.has(node.id))
}

/**
 * 丢掉这个节点已经拉下来的子节点，重拉一遍。
 *
 * 现在的子节点就是我们自己挂在 `data.children` 上的普通数组，没有 el-tree 那套
 * loaded / childNodes 的内部约定 —— 清掉再拉即可，收起态就只清不拉。
 */
async function reloadNode(d: TreeNode | null, keepOpen: boolean): Promise<void> {
  if (!d) {
    refresh()
    return
  }
  /*
   * 子树的展开记录必须在抹掉 children 之前收好：孩子没了，就再也列不出它们是谁。
   * 这些子节点下一趟会被整批重建（新对象、新 children），旧记录留着只会变成幽灵 ——
   * 具体见 subtreeIds 的注释。
   */
  const stale = subtreeIds(d).slice(1)
  d.loaded = false
  d.children = undefined
  for (const id of stale) expanded.value.delete(id)
  if (!keepOpen) {
    collapseNode(d)
    bump()
    return
  }
  expanded.value.add(d.id)
  /*
   * 上一趟还在路上：这会儿再发一次，两趟结果会互相覆盖（后发的先回来就留下旧快照）。
   * 记一笔，等那一趟收尾时再重拉。
   */
  if (d.loading) {
    pendingReload.add(d.id)
    return
  }
  await loadInto(d)
}

function ctxEdit(): void {
  const id = ctxMenu.value?.connId
  closeCtx()
  // 用守卫而不是 cfgOf(id)!：树上的连接可能刚被别处删掉，断言会把 undefined 塞给对话框
  const cfg = id ? cfgOf(id) : undefined
  if (cfg) emit('edit', cfg)
}

function ctxRemove(): void {
  const id = ctxMenu.value?.connId
  closeCtx()
  if (id) emit('remove', id)
}

/* ---------------------------------------------------------------- 行内改名 */

/** 正在改名的节点：nodeId + 草稿值。树上同一时刻只允许一个输入框 */
const editing = ref<{ id: string; value: string } | null>(null)

/** 局部指令：输入框挂上去就聚焦并全选，省得用户再点一下 */
const vFocus = {
  mounted(el: HTMLInputElement): void {
    el.focus()
    el.select()
  }
}

function ctxRename(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t) return
  editing.value = { id: t.nodeId, value: t.label }
}

/** Enter / 失焦都提交；空值或没改动直接放弃 */
async function commitRename(node: TreeNode): Promise<void> {
  const ed = editing.value
  if (!ed || ed.id !== node.id) return
  const next = ed.value.trim()
  editing.value = null
  if (!next || next === node.label) return

  /*
   * 聚合管道不是数据库对象，改的是配置文件里的那条记录 —— 不能走 db.rename（那边是 DDL）。
   */
  if (node.type === 'pipeline') {
    if (!node.queryId) return
    try {
      await store.renameQuery(node.queryId, next)
      refresh()
    } catch (err) {
      ElMessage.error(errText(err))
    }
    return
  }

  try {
    // 重命名是 DDL：会话没了就现连，别让人先手动重连再来一遍
    await store.withSid(node.connId, (sid) =>
      window.api.db.rename(sid, {
        kind: node.type as 'database' | 'schema' | 'table',
        database: node.database,
        schema: node.schema,
        relKind: node.relKind,
        oldName: node.label,
        newName: next
      })
    )
    ElMessage.success(`已重命名为 ${next}`)
    // 懒加载树没有"只改一个节点"的接口，整棵重建最稳
    refresh()
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/* ---------------------------------------------------------------- 结构维护 */

// 新建 / 编辑表、序列、类型、触发器、库、模式、视图、函数都走右侧编辑器标签，
// 由 store.openEditorTab 统一打开；提交逻辑在 App.vue。这里只留树的右键 / 双击入口。

/**
 * 「新建模式」只对真有独立模式命名空间的库开放。
 *
 * Oracle 的 schema 由 CREATE USER 决定（官方原句：schema 由某个 database user
 * 拥有且与其同名），没有"建一个空模式"这回事；MySQL 连模式层都不存在。
 */
const ctxCanNewSchema = computed(() => {
  const id = ctxMenu.value?.connId
  const k = id ? cfgOf(id)?.kind : undefined
  return !!k && !isMysqlLike(k) && k !== 'oracle' && k !== 'redis'
})

/**
 * 「编辑数据库」只对库本身是 SQL 对象、且有可改属性的库开放。
 *
 * 达梦 / Oracle 的库是实例级对象（改不了）；Redis 的"库"是个数字下标；
 * MongoDB 的库是"有集合才存在"，没有属性页。PG 系 / MySQL 系 / SQL Server
 * 才有 Navicat 那个「编辑数据库」。
 */
const ctxCanEditDb = computed(() => {
  const id = ctxMenu.value?.connId
  const k = id ? cfgOf(id)?.kind : undefined
  if (!k) return false
  return (
    k === 'postgres' || k === 'kingbase' || k === 'mysql' || k === 'mariadb' || k === 'mssql'
  )
})

/** Redis 的「库」是一组 key，没有任何 DDL 可做，右键菜单要单独一套 */
const ctxIsMongo = computed(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind === 'mongodb' : false
})

const ctxIsRedis = computed(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind === 'redis' : false
})

/**
 * 角色维护页支持哪些库。
 *
 * 见 roles.ts 的 listRoles：PG / 金仓 / MySQL / 达梦四家能列出角色，
 * SQL Server 和 Oracle 的角色页没做（会直接抛"这个连接类型没有角色"），
 * 所以这两家的角色节点不给「编辑属性」。
 */
/*
 * 有角色维护页的库。
 *
 * Oracle 单独一套版面（OracleRoleEditor）：CREATE ROLE / ALTER ROLE IDENTIFIED BY /
 * GRANT 角色与系统权限 / 对象权限，主进程的 ddl 分支（oracleRole）早就写好了，
 * 之前只是这两个集合没把 oracle 列进来 —— 树上「角色」分组因此既不能新建也不能编辑。
 */
const ROLE_KINDS: ReadonlySet<DbKind> = new Set<DbKind>([
  'postgres',
  'kingbase',
  'mysql',
  'mariadb',
  'dm',
  'oracle'
])
/** 达梦那页是只读的（saveRole 明确拒绝），所以不给「新建角色」入口 */
const ROLE_WRITABLE: ReadonlySet<DbKind> = new Set<DbKind>([
  'postgres',
  'kingbase',
  'mysql',
  'mariadb',
  'oracle'
])

const ctxRoleKind = computed<DbKind | undefined>(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind : undefined
})
const ctxCanNewRole = computed(
  () => !!ctxRoleKind.value && ROLE_WRITABLE.has(ctxRoleKind.value)
)
const ctxCanEditRole = computed(
  () => !!ctxRoleKind.value && ROLE_KINDS.has(ctxRoleKind.value)
)

/**
 * 「新建用户」支持哪些库。
 *
 * 只按"树上真有用户分组"来给：达梦（库 → 用户）、SQL Server（库 → 用户）、
 * MySQL（连接 → 用户）。Oracle 的用户和 schema 是一回事，树里 schema 又平铺在
 * 库下没有分组可挂，所以它的入口单独落在库 / 连接节点的「新建用户 / 模式」上，
 * 不走这里。PG / 金仓没有独立的用户层（CREATE USER 就是带 LOGIN 的角色），
 * 入口在角色那边。
 */
const ctxCanNewUser = computed(() => {
  const t = ctxMenu.value
  const k = t?.connId ? cfgOf(t.connId)?.kind : undefined
  if (!k) return false
  if (t?.type === 'group' && t.group === 'user') return k === 'dm' || k === 'mssql' || isMysqlLike(k)
  return false
})

/**
 * 「新建表空间」支持哪些库。
 *
 * 挂在有表空间分组的那几家：PG / 金仓（PG 是集群级分组）、达梦、Oracle、MySQL。
 * SQL Server 的对应物是文件组，走单独那套入口。
 */
const ctxCanNewTablespace = computed(() => {
  const t = ctxMenu.value
  const k = t?.connId ? cfgOf(t.connId)?.kind : undefined
  return !!k && t?.type === 'group' && t.group === 'tablespace'
    ? k === 'postgres' || k === 'kingbase' || k === 'dm' || k === 'oracle' || isMysqlLike(k)
    : false
})

/**
 * 用户 / 表空间的编辑与删除，按"这个节点是不是那类对象 + 这家库有没有实现"给。
 *
 * PG / 金仓没有独立的用户层（用户就是可登录角色），所以用户节点只会出现在
 * 达梦 / Oracle / MySQL / SQL Server 上，这里也就只认这四家。
 * 表空间的编辑能力各家不同（PG 只能改名换主、达梦/Oracle 还能改容量），
 * 差异由主进程拼语句时判断，入口先统一给出来。
 */
const USER_KINDS: ReadonlySet<DbKind> = new Set<DbKind>(['dm', 'oracle', 'mysql', 'mariadb', 'mssql'])
const TABLESPACE_KINDS: ReadonlySet<DbKind> = new Set<DbKind>([
  'postgres',
  'kingbase',
  'dm',
  'oracle',
  'mysql',
  'mariadb'
])

const ctxNodeKind = computed<DbKind | undefined>(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind : undefined
})
const ctxCanEditUser = computed(() => {
  const t = ctxMenu.value
  if (!t || !t.connId) return false
  const kind = ctxNodeKind.value
  if (!kind || !USER_KINDS.has(kind)) return false
  if (t.type === 'user') return true
  /*
   * Oracle 的 schema 和 user 是同一个东西，树上只有一个平铺的 schema 节点
   * （type = schema，Navicat 也这么摆）。不在这里放行的话，Oracle 的用户只剩
   * "编辑模式"那个空表单可点，配额 / 服务器权限 / 默认角色全都没入口 ——
   * 用户功能归到用户表单去（openUser），而不是模式表单。
   */
  return kind === 'oracle' && t.type === 'schema'
})
const ctxCanEditTablespace = computed(
  () =>
    ctxMenu.value?.type === 'tablespace' &&
    !!ctxNodeKind.value &&
    TABLESPACE_KINDS.has(ctxNodeKind.value)
)
/** 文件组：新建挂在分组上，加文件 / 删除挂在具体的文件组节点上 */
const ctxCanNewFilegroup = computed(
  () =>
    ctxMenu.value?.type === 'group' &&
    ctxMenu.value.group === 'filegroup' &&
    ctxNodeKind.value === 'mssql'
)
const ctxCanAddFile = computed(
  () => ctxMenu.value?.type === 'filegroup' && ctxNodeKind.value === 'mssql'
)

/**
 * 能不能管扩展。
 *
 * 只有 PG 系（PostgreSQL / 人大金仓）有 `create extension` 这套机制；
 * MySQL 的 plugin 是服务端级的（要重启、要写 my.cnf），达梦走包，都不是
 * "跟着库走"的东西，放个入口进去只会点到报错。
 */
const ctxSupportsExt = computed(() => {
  const id = ctxMenu.value?.connId
  const kind = id ? cfgOf(id)?.kind : undefined
  return kind === 'postgres' || kind === 'kingbase'
})

/**
 * 右键「分类节点」时，这一类对象能不能在界面上新建。
 *
 * - 表 / 视图：各家都能建（MySQL / 达梦也在 CATS_BY_KIND 里有这两个节点）。
 * - 函数：PG / 金仓 / MySQL 能建；达梦的源码编辑被明确挡掉了（见 objectSource）。
 * - 序列：MySQL 8 没有（CATS_BY_KIND 里就不生成），达梦的 saveSequence 只有 ALTER、
 *   没有 CREATE 分支，所以达梦也不给新建入口；Oracle / MSSQL 只有只读属性页，
 *   MariaDB 的 SEQUENCE 引擎能 CREATE，和 PG / 金仓一样给新建入口。
 * - 类型：只有 PG / 金仓能建；达梦的对象类型只读。
 * - 触发器：PG / 金仓 / MySQL 能建；达梦只读。
 */
const ctxCatCanCreate = computed(() => {
  const t = ctxMenu.value
  if (t?.type !== 'cat' || !t.cat || !t.connId) return false
  const kind = cfgOf(t.connId)?.kind
  const pg = kind === 'postgres' || kind === 'kingbase'
  const ora = kind === 'oracle'
  switch (t.cat) {
    case 'table':
    case 'view':
      return true
    // 有这层分类的四家（PG / 金仓 / 达梦 / Oracle）都支持 CREATE MATERIALIZED VIEW
    case 'matview':
      return true
    /*
     * Oracle 的函数分类里同时装着函数和过程（oracle.ts 的 routines 查的是
     * FUNCTION + PROCEDURE），建的时候走同一套源码设计器 —— 骨架给的是
     * CREATE OR REPLACE FUNCTION，想建过程把 FUNCTION 改成 PROCEDURE 即可。
     */
    case 'function':
      return pg || isMysqlLike(kind) || ora
    /*
     * Oracle 的触发器 / 类型也是"整段 DDL"的对象（定义存在 DBA_SOURCE），
     * 所以入口给的是源码设计器，不是下面那套属性表单。
     */
    case 'trigger':
      return pg || isMysqlLike(kind) || ora
    case 'sequence':
      // MariaDB 的 SEQUENCE 引擎能 CREATE；Oracle 有 CREATE SEQUENCE（方言见 objects.ts）
      return pg || kind === 'mariadb' || ora
    case 'type':
      // PG 系走属性表单（枚举 / 复合 / 域）；Oracle 的类型是对象类型，走源码设计器
      return pg || ora
    // 定义就是一段 SQL 的对象：后端 saveObjectSource 能建，前端开 ObjectDialog 填 DDL
    case 'package':
      return ora
    // 同义词就是一个指向：Oracle 里 `CREATE [OR REPLACE] SYNONYM a FOR b.c`
    case 'synonym':
      return ora
    case 'procedure':
      return kind === 'mssql' || isMysqlLike(kind)
    case 'event':
      return isMysqlLike(kind)
    default:
      return false
  }
})

function errText(err: unknown): string {
  // 数据库报什么就显示什么；只剥掉 Electron IPC 的壳，不做任何翻译
  return (err as Error).message
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
}

/**
 * 复制完整对象名到剪贴板。
 * 表/视图按"点号全名"复制（PG 是 库.模式.表 里去掉库，实际 SQL 用 模式.表；
 * MySQL 用 库.表），直接粘进 SQL 编辑器就能用，比手敲省事。
 */
async function ctxCopyName(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t) return
  const kind = t.connId ? cfgOf(t.connId)?.kind : undefined
  // MySQL 用 库.表；PG 系用 模式.表（库名不能出现在语句里，跨库要另开连接）
  const full =
    t.type === 'table'
      ? (isMysqlLike(kind) ? [t.database, t.label] : [t.schema, t.label]).filter(Boolean).join('.')
      : t.label
  try {
    await navigator.clipboard.writeText(full)
    ElMessage.success(`已复制 ${full}`)
  } catch {
    ElMessage.error('复制失败，请手动选择')
  }
}

async function askConfirm(text: string, title: string): Promise<boolean> {
  try {
    await ElMessageBox.confirm(text, title, {
      type: 'warning',
      confirmButtonText: '确认',
      cancelButtonText: '取消'
    })
    return true
  } catch {
    return false
  }
}

async function runDdlSafe(connId: string, op: DdlOp, okText: string): Promise<void> {
  try {
    await store.withSid(connId, (sid) => window.api.db.ddl(sid, op))
    ElMessage.success(okText)
    refresh()
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/* ---- 各节点的"新建"入口 ---- */

/**
 * 打开角色标签。
 *
 * 角色是集群级对象，不属于某个库，所以这里不带 database / schema ——
 * 同一连接上不管当前在哪个库，角色清单都是同一份。
 *
 * 入口跟着树走，不再挂在连接节点上：
 *   「角色」分组右键 → 新建角色（name 为空）
 *   「角色」节点右键 / 双击 → 编辑这个角色（name 有值）
 * Redis 没有角色这一层，那个菜单项也不出现。
 */
async function openRole(connId: string, name?: string): Promise<void> {
  const cfg = cfgOf(connId)
  if (!cfg) return
  /*
   * SQL Server / Oracle 还没有角色维护页（roles.ts 的 listRoles 只认 PG / 金仓 /
   * MySQL / 达梦）。这里直接说清楚，别开一个一进来就红条的标签。
   */
  if (!ROLE_KINDS.has(cfg.kind)) {
    ElMessage.info(`${cfg.name}：这个连接类型还没有角色维护页，改角色请直接用 SQL`)
    return
  }
  try {
    await ensureOpen(connId)
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }
  const who = cfg.name ?? connId
  store.openEditorTab({
    connId,
    // 表空间 / 角色都是连接级，标题里带上角色名才分得清开了哪几个
    title: name ? `角色 ${name} · ${who}` : `新建角色 · ${who}`,
    editor: { form: 'role', name }
  })
}

/** 「角色」分组右键：新建 */
function ctxNewRole(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) void openRole(t.connId)
}

/** 角色节点右键：编辑这一个 */
function ctxEditRole(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId && t.label) void openRole(t.connId, t.label)
}

/**
 * 打开「用户」标签。
 *
 * 入口跟着容器走：用户分组右键 → 新建用户；用户节点右键 / 双击 → 编辑这一个。
 * database 只在 SQL Server 上有意义（它的用户是库级主体），其余家会忽略。
 */
async function openUser(connId: string, database?: string, name?: string): Promise<void> {
  const cfg = cfgOf(connId)
  if (!cfg) return
  try {
    await ensureOpen(connId)
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }
  store.openEditorTab({
    connId,
    database: database || undefined,
    title: name ? `用户 ${name} · ${cfg.name ?? connId}` : `新建用户 · ${cfg.name ?? connId}`,
    editor: { form: 'user', name }
  })
}

function ctxNewUser(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) void openUser(t.connId, t.database)
}

/** 连接节点是否 MongoDB（MongoDB 不用 CREATE DATABASE，藏掉「新建数据库」） */
const ctxIsMongoConn = computed(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind === 'mongodb' : false
})

/**
 * ES 连接右键：没有「新建数据库」这回事（索引直接挂在连接下），藏掉那个入口。
 * 「新建查询」照常保留 —— store 里已按类型把它导到 DSL 工作台。
 */
const ctxIsEsConn = computed(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind === 'elasticsearch' : false
})

/**
 * Redis 连接右键不摆 SQL 类入口：
 * - 「新建查询」开的是 SQL 编辑器，而 Redis 的标签走 RedisDataView（key 树 + 详情表单），
 *   在这条连接上点它只会得到一个写不了命令的空编辑器；
 * - 「运行 SQL 文件」把 .sql 脚本灌进 Redis 会话，服务端根本不认；
 * - 「新建数据库」也不成立 —— Redis 的 0~15 号库是实例自带的，不能 CREATE。
 * 看数据从 db 节点双击进入即可。
 */
const ctxIsRedisConn = computed(() => {
  const id = ctxMenu.value?.connId
  return id ? cfgOf(id)?.kind === 'redis' : false
})

/** 用户节点右键 / 双击：编辑的是这一条 */
function ctxEditUser(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId && t.label) void openUser(t.connId, t.database, t.label)
}

async function ctxDropUser(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.label) return
  const kind = cfgOf(t.connId)?.kind
  const name = t.label
  /*
   * 各家删用户带走的对象不一样，提示必须分开写：
   * Oracle 是 CASCADE（模式下的表全没），达梦同理；PG 是"有对象就删不掉"；
   * SQL Server 只掉库用户 + 登录名，库里的对象留在原地（会变成没有属主的孤儿）。
   */
  const risk =
    kind === 'oracle' || kind === 'dm'
      ? `这个用户同名模式下的所有对象（表、视图、序列…）会一起删除，且不可恢复。`
      : kind === 'mssql'
        ? `会删掉 ${t.database || '当前库'} 里的用户和服务器上的登录名；库内该用户建的对象不会被删，会变成无属主对象。`
        : isMysqlLike(kind)
          ? `账号 ${name} 会被删除；它已有的授权一并消失（不影响库里已有的数据）。`
          : `角色会被删除；注意 PG 在它拥有对象时会直接拒绝（这是保护，不是失败）。`
  if (!(await askConfirm(`删除用户「${name}」？${risk}`, '删除用户'))) return
  const at = name.lastIndexOf('@')
  await runDdlSafe(
    t.connId,
    {
      op: 'dropUser',
      database: t.database,
      name: isMysqlLike(kind) && at > 0 ? name.slice(0, at) : name,
      host: isMysqlLike(kind) && at > 0 ? name.slice(at + 1) : undefined
    },
    `已删除用户 ${name}`
  )
}

/**
 * 打开「表空间」标签。
 *
 * PG 的表空间是集群级（连接下的分组），达梦 / Oracle 是库级（库下的分组）——
 * 两种位置都从节点的 database 字段带过来，PG 那边它本来就是空的。
 */
async function openTablespace(
  connId: string,
  database?: string,
  name?: string
): Promise<void> {
  const cfg = cfgOf(connId)
  if (!cfg) return
  try {
    await ensureOpen(connId)
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }
  store.openEditorTab({
    connId,
    database: database || undefined,
    title: name
      ? `表空间 ${name} · ${cfg.name ?? connId}`
      : `新建表空间 · ${cfg.name ?? connId}`,
    editor: { form: 'tablespace', name }
  })
}

function ctxNewTablespace(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) void openTablespace(t.connId, t.database)
}

function ctxEditTablespace(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId && t.label) void openTablespace(t.connId, t.database, t.label)
}

async function ctxDropTablespace(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.label) return
  const kind = cfgOf(t.connId)?.kind
  const name = t.label
  /*
   * Oracle 默认不删内容：库里还有表时服务端会拒。这反而是好的默认，
   * 所以确认框里明确写"不带 INCLUDING CONTENTS" —— 要连内容一起删，
   * 用户得自己勾（这里没有勾选框，避免手滑把数据带走）。
   */
  const risk =
    kind === 'oracle'
      ? 'Oracle 只有表空间为空时才删得掉（不带 INCLUDING CONTENTS AND DATAFILES），里面还有对象会被服务端拒绝。'
      : '数据文件会留在磁盘上（服务端不删文件），需要的话手动清理。'
  if (!(await askConfirm(`删除表空间「${name}」？${risk}`, '删除表空间'))) return
  await runDdlSafe(
    t.connId,
    { op: 'dropTablespace', database: t.database, name },
    `已删除表空间 ${name}`
  )
}

/* -------------------------------------------------- SQL Server 文件组 */

/** 新建文件组 / 往文件组里加数据文件，共用一张表单（mode 决定发哪条 DDL） */
async function openFilegroup(
  connId: string,
  database?: string,
  filegroup?: string
): Promise<void> {
  const cfg = cfgOf(connId)
  if (!cfg) return
  try {
    await ensureOpen(connId)
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }
  store.openEditorTab({
    connId,
    database: database || undefined,
    title: filegroup
      ? `添加数据文件 · ${filegroup}`
      : `新建文件组 · ${cfg.name ?? connId}`,
    editor: { form: 'filegroup', name: filegroup }
  })
}

function ctxNewFilegroup(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) void openFilegroup(t.connId, t.database)
}

function ctxAddFile(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId && t.label) void openFilegroup(t.connId, t.database, t.label)
}

async function ctxDropFilegroup(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.label) return
  const name = t.label
  if (
    !(await askConfirm(
      `删除文件组「${name}」？文件组里还有数据文件时 SQL Server 会拒绝（要先 REMOVE FILE），这正是防止误删数据的保护。`,
      '删除文件组'
    ))
  ) {
    return
  }
  await runDdlSafe(
    t.connId,
    { op: 'dropFilegroup', database: t.database || '', name },
    `已删除文件组 ${name}`
  )
}

/* ------------------------------------------------ Elasticsearch 右键动作 */

/** 新建索引：连上后开索引设计器（name 空 = 新建） */
function ctxEsNewIndex(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  void ensureOpen(t.connId)
    .then(() => {
      store.openEditorTab({
        connId: t.connId!,
        title: '新建索引 · ES',
        editor: { form: 'esIndex' }
      })
    })
    .catch((err) => ElMessage.error(errText(err)))
}

/** 编辑索引：settings + mapping 一起改（删除索引在同级菜单里，破坏性操作不放窗口内） */
function ctxEsDesignIndex(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.label) return
  store.openEditorTab({
    connId: t.connId,
    title: `编辑索引 ${t.label}`,
    editor: { form: 'esIndex', name: t.label }
  })
}

/** 打开索引的 DSL 工作台（预置索引名） */
function ctxEsOpenWorkbench(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.label) return
  store.openEditorTab({
    connId: t.connId,
    title: `索引 ${t.label}`,
    editor: { form: 'esWorkbench', table: t.label }
  })
}

/** 刷新索引（让刚 bulk 写进去的文档立即可查） */
async function ctxEsRefresh(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.label) return
  try {
    await store.withSid(t.connId, (sid) => window.api.db.esRefresh(sid, t.label!))
    ElMessage.success(`已刷新索引 ${t.label}`)
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/** 删除索引：不可撤销，secondary confirm 必给 */
async function ctxEsDeleteIndex(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.label) return
  if (
    !(await askConfirm(
      `删除索引「${t.label}」？索引里所有文档会一并消失，且不可恢复。`,
      '删除索引'
    ))
  ) {
    return
  }
  try {
    await store.withSid(t.connId, (sid) => window.api.db.esDeleteIndex(sid, t.label!))
    ElMessage.success(`已删除索引 ${t.label}`)
    refresh()
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

function ctxNewDatabase(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  // 建库的字段要靠服务端给候选值（角色 / 模板 / 字符集），先把连接兜上再开标签；
  // 万一这一步失败，表单自己也会再试一次（见 DatabaseDialog 的 withSid）
  void ensureOpen(t.connId)
    .then(() => {
      store.openEditorTab({
        connId: t.connId!,
        title: '新建数据库',
        editor: { form: 'database' }
      })
    })
    .catch((err) => ElMessage.error(errText(err)))
}

/**
 * 编辑库：和新建共用同一个对话框（DatabaseDialog），靠 `editor.name` 区分模式。
 * 有 name = 编辑（名字锁死、属性回填、保存发 ALTER），没 name = 新建。
 */
function ctxEditDatabase(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  const db = t.database ?? t.label
  store.openEditorTab({
    connId: t.connId,
    database: db,
    title: `编辑数据库 ${db}`,
    editor: { form: 'database', name: db }
  })
}

function ctxNewSchema(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) {
    store.openEditorTab({
      connId: t.connId,
      database: t.database ?? t.label,
      title: '新建模式',
      editor: { form: 'create', mode: 'schema' }
    })
  }
}

/**
 * 编辑已有模式：所有者 / 注释 / 改名，三样在同一个表单里改完。
 *
 * 为什么还要一个"编辑"：树上那个「重命名模式」只改名字，改不了所有者和注释；
 * 而所有者改错在 PG 里是权限事故，得能看见当前值再改。
 */
function ctxEditSchema(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || t.type !== 'schema') return
  store.openEditorTab({
    connId: t.connId,
    database: t.database ?? t.label,
    schema: t.schema ?? t.label,
    // 标题不带模式名：副标题已经写着「库 · 模式」，带上就重了
    title: '编辑模式',
    // name 有值 = 编辑已有模式（store 据此不把这张表单当成"一次性新建"）
    editor: { form: 'create', mode: 'schema', name: t.label }
  })
}

function ctxNewView(): void {  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) {
    store.openEditorTab({
      connId: t.connId,
      database: t.database,
      schema: t.schema ?? t.label,
      title: '新建视图',
      editor: { form: 'create', mode: 'view' }
    })
  }
}

/**
 * 分类节点「新建实体化视图」。
 *
 * 和新建视图共用一套版面（定义 / 高级 / 注释 / SQL 预览），区别在 mode：
 * ObjectDialog 据此换成 MATERIALIZED VIEW 的字段与 DDL —— 实体化视图没有
 * 检查选项 / 安全屏障，PG 多了表空间和 WITH DATA，Oracle / 达梦换成刷新策略。
 */
function ctxNewMatview(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  store.openEditorTab({
    connId: t.connId,
    database: t.database,
    schema: t.schema ?? t.label,
    title: '新建实体化视图',
    editor: { form: 'create', mode: 'matview' }
  })
}

/** 分类节点「新建函数」：和新建视图一样用编辑器标签，定义区是带补全的 SQL 编辑器 */
function ctxNewFunction(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) {
    store.openEditorTab({
      connId: t.connId,
      database: t.database,
      schema: t.schema ?? t.label,
      title: '新建函数',
      editor: { form: 'create', mode: 'function' }
    })
  }
}

/**
 * 分类节点「新建存储过程 / 包 / 事件」：和新建函数一样开 ObjectDialog，
 * 定义区是带补全的 SQL 编辑器（这类对象的定义拆不成表单）。
 */
function ctxNewSource(
  mode: 'procedure' | 'package' | 'event' | 'type' | 'trigger' | 'synonym'
): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  const cn =
    mode === 'procedure'
      ? '存储过程'
      : mode === 'package'
        ? '包'
        : mode === 'event'
          ? '事件'
          : mode === 'type'
            ? '类型'
            : mode === 'trigger'
              ? '触发器'
              : '同义词'
  store.openEditorTab({
    connId: t.connId,
    database: t.database,
    schema: t.schema ?? t.label,
    title: `新建${cn}`,
    editor: { form: 'create', mode }
  })
}

/**
 * 分类节点「新建序列 / 类型 / 触发器」：复用属性编辑器。
 *
 * ObjectEditor 以「有没有传 name」区分新建和编辑：不传 name 就是空白表单，
 * 保存时主进程据此生成 CREATE 而不是 ALTER。分类节点没有具体对象名，
 * 正好走这条路 —— 不用为新建再写三套表单。
 */
function ctxNewObject(kind: 'sequence' | 'type' | 'trigger'): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  void ensureOpen(t.connId)
    .then(() => {
      const cn = kind === 'sequence' ? '序列' : kind === 'type' ? '类型' : '触发器'
      store.openEditorTab({
        connId: t.connId!,
        database: t.database,
        schema: t.schema!,
        title: `新建${cn}`,
        // 不带 name —— ObjectEditor 据此进入新建模式
        editor: { form: 'object', objectKind: kind }
      })
    })
    .catch((err) => ElMessage.error(errText(err)))
}

/* ------------------------------------------------------ 本机收藏的聚合管道 */

async function ctxDropQuery(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.queryId) return
  const what = t.type === 'pipeline' ? '管道' : '查询'
  try {
    await ElMessageBox.confirm(`确定删除${what}「${t.label}」？`, `删除${what}`, {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  await store.removeQuery(t.queryId)
  refresh()
}

const OBJECT_LABEL: Record<ObjectKind | 'function', string> = {
  sequence: '序列',
  type: '类型',
  trigger: '触发器',
  synonym: '同义词',
  package: '包',
  procedure: '存储过程',
  event: '事件',
  function: '函数'
}

/**
 * 删除非表对象。Navicat 的这些节点右键都有「删除」——
 * 之前只有"编辑定义 / 编辑属性"，要删只能自己手写 DROP，功能上是不齐的。
 */
async function ctxDropObject(kind: ObjectKind | 'function'): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  const what = OBJECT_LABEL[kind]
  try {
    await ElMessageBox.confirm(
      `确定删除${what}「${t.label}」？对象的定义会一并从库里移除，不能撤销。`,
      `删除${what}`,
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  try {
    await store.withSid(t.connId, (sid) =>
      window.api.db.dropObject(sid, {
        database: t.database,
        schema: t.schema || t.database || '',
        name: t.label,
        objectKind: kind
      })
    )
    ElMessage.success(`已删除${what}「${t.label}」`)
    refresh()
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/**
 * 打开扩展管理。
 *
 * 不在这里先连一遍再开：对话框自己会读目录表，读不到会把原因摊在面板里
 * （"连接断了" / "没权限"），比右键后先转两秒圈更直接。
 */
function ctxManageExt(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  emit('extensions', {
    connId: t.connId,
    database: t.database ?? t.label,
    connName: cfgOf(t.connId)?.name
  })
}

function ctxNewTable(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) {
    store.openEditorTab({
      connId: t.connId,
      database: t.database,
      schema: t.schema ?? t.database ?? t.label,
      title: '新建表',
      editor: { form: 'table' }
    })
  }
}

function ctxEditTable(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId && t.schema) {
    store.openEditorTab({
      connId: t.connId,
      database: t.database,
      schema: t.schema,
      title: `设计表 · ${t.label}`,
      editor: { form: 'table', table: t.label }
    })
  }
}

/* ---- 删除 / 清空 ---- */

async function ctxDropDatabase(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  const name = t.label
  if (!(await askConfirm(`删除数据库「${name}」？库内所有表和数据会一起消失，不可恢复。`, '删除数据库'))) {
    return
  }
  await runDdlSafe(t.connId, { op: 'dropDatabase', name }, `已删除数据库 ${name}`)
}

async function ctxDropSchema(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.database) return
  const name = t.label
  // Oracle 这一层是用户：DROP USER … CASCADE 会把该用户的所有对象一起删掉
  const isOra = cfgOf(t.connId)?.kind === 'oracle'
  const what = isOra ? '用户' : '模式'
  if (!(await askConfirm(`删除${what}「${name}」？${what}下的所有表、视图会跟着一起删除。`, `删除${what}`))) {
    return
  }
  await runDdlSafe(
    t.connId,
    { op: 'dropSchema', database: t.database, name, cascade: true },
    `已删除${what} ${name}`
  )
}

async function ctxDropTable(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  const name = t.label
  const label =
    t.relKind === 'matview' ? '实体化视图' : t.relKind === 'view' ? '视图' : '表'
  if (!(await askConfirm(`删除${label}「${name}」？此操作不可恢复。`, `删除${label}`))) return
  await runDdlSafe(
    t.connId,
    { op: 'dropTable', database: t.database, schema: t.schema, name, relKind: t.relKind },
    `已删除 ${name}`
  )
}

/**
 * 清空表 = DELETE FROM。
 *
 * 和「截断表」分开：Navicat 的右键菜单里就是两项，语义也确实不一样 ——
 * DELETE 能回滚、会触发触发器；TRUNCATE 不可回滚、重置高水位。
 * 以前只有一条 TRUNCATE 顶着「清空表」这个名字，删错了没得救。
 */
async function ctxClearTable(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  const name = t.label
  if (
    !(await askConfirm(
      `清空表「${name}」的所有数据？表结构保留，数据只能靠回滚恢复。`,
      '清空表'
    ))
  ) {
    return
  }
  await runDdlSafe(
    t.connId,
    { op: 'clearTable', database: t.database, schema: t.schema, name },
    `已清空 ${name}`
  )
}

async function ctxTruncate(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  const name = t.label
  if (
    !(await askConfirm(
      `截断表「${name}」？TRUNCATE 不可回滚，高水位会重置，不能带条件的删除。`,
      '截断表'
    ))
  ) {
    return
  }
  await runDdlSafe(
    t.connId,
    { op: 'truncateTable', database: t.database, schema: t.schema, name },
    `已截断 ${name}`
  )
}

/**
 * 复制表（Navicat「复制表 ▸ 结构和数据 / 仅结构」）。
 *
 * 默认名字按 Navicat 的习惯给「原名_copy」，让用户改。
 * 只校验"新名字没被占用"这一件事 —— 重名会让服务端直接报 ORA-00955，
 * 与其等它报错不如提前挡一下。
 */
async function ctxCopyTable(withData: boolean): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  const src = t.label
  let target = ''
  try {
    const r = await ElMessageBox.prompt(
      withData ? '新表名（结构和数据一起复制）' : '新表名（只复制结构）',
      `复制表 ${src}`,
      {
        confirmButtonText: '复制',
        cancelButtonText: '取消',
        inputValue: `${src}_copy`,
        inputValidator: (v: string) => {
          const s = (v || '').trim()
          if (!s) return '请输入新表名'
          if (!/^[A-Za-z_][A-Za-z0-9_$#]*$/.test(s)) return '只能用字母、数字、下划线'
          if (s.toLowerCase() === src.toLowerCase()) return '新表名不能和原表相同'
          return true
        }
      }
    )
    target = String(r.value || '').trim()
  } catch {
    return
  }
  if (!target) return
  await runDdlSafe(
    t.connId,
    { op: 'copyTable', database: t.database, schema: t.schema, name: src, target, withData },
    `已复制为 ${target}`
  )
}

const qrOpen = ref(false)
const qrTitle = ref('')
const qrResult = ref<ExecuteResult | null>(null)

/**
 * MongoDB 的维护走 runCommand，不是 SQL。
 * 命令按 Navicat 的同名菜单项来：compact / validate / reIndex / repairDatabase。
 */
type MongoMaintainAction = 'compact' | 'validate' | 'reindex' | 'repair'
const MONGO_MAINTAIN_LABEL: Record<MongoMaintainAction, string> = {
  compact: '压缩集合',
  validate: '验证集合',
  reindex: '重建索引',
  repair: '修复数据库'
}
async function ctxMongoMaintain(action: MongoMaintainAction): Promise<void> {
  const t = ctxMenu.value
  const name = t?.label ?? ''
  closeCtx()
  if (!t?.connId || !t.database) return
  const cmd =
    action === 'repair' ? { repairDatabase: 1 } : { [action === 'reindex' ? 'reIndex' : action]: name }
  try {
    const res = await store.withSid(t.connId, (sid) =>
      window.api.db.mongoCommand(sid, t.database!, JSON.stringify(cmd))
    )
    qrTitle.value = `${MONGO_MAINTAIN_LABEL[action]} · ${name}`
    qrResult.value = { results: [res], durationMs: res.durationMs }
    qrOpen.value = true
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/*
 * 集合信息（MongoDB 用）。表 / 视图右键的「数据字典…」已经拿掉：
 * 行数、大小这些在树上看不到，点开一张表就能在状态栏读到行数，
 * 列清单进「设计表」也有；为它单开一个弹窗，收益抵不上菜单里多一项。
 */
const infoOpen = ref(false)
const infoTarget = ref<{ connId: string; database?: string; schema: string; name: string } | null>(null)

/* ---- 导出 / 导入 ---- */

/**
 * 导出 / 导入的作用对象。
 *
 * 各家"库"的边界不一样：MySQL 的库就是模式，所以入口摆在库节点上；
 * PG 系 / 达梦有独立的模式层，"导出一个库"实际是"导出这个模式下的东西"，
 * 入口就落在模式节点上。Redis 没有 SQL 对象，两个入口都不出现。
 */
const ctxIo = computed<{ database?: string; schema: string; label: string } | null>(() => {
  const t = ctxMenu.value
  if (!t?.connId) return null
  const kind = cfgOf(t.connId)?.kind
  if (!kind || kind === 'redis') return null
  if (isMysqlLike(kind)) {
    if (t.type !== 'database') return null
    return { database: t.label, schema: t.label, label: t.label }
  }
  if (t.type !== 'schema') return null
  return { database: t.database, schema: t.schema ?? t.label, label: t.label }
})

/** 空间工具的表目标同样要在菜单关闭前快照 */
const spatialOpen = ref(false)
const spatialTarget = ref<{ connId: string; database?: string; schema: string; table: string } | null>(null)
function openSpatial(): void {
  const t = ctxTable.value
  const connId = ctxMenu.value?.connId
  if (!t || !connId) return
  spatialTarget.value = {
    connId,
    database: t.database,
    schema: t.schema || '',
    table: t.table
  }
  spatialOpen.value = true
}

/** 监控面板的落点要在菜单关闭前快照下来，否则弹框打开时 ctxMenu 已经空了 */
const monOpen = ref(false)
const monTarget = ref<{ connId: string; database?: string; schema: string; label: string } | null>(null)
function openMonitor(): void {
  const io = ctxIo.value
  const connId = ctxMenu.value?.connId
  if (!io || !connId) return
  monTarget.value = { connId, database: io.database, schema: io.schema, label: io.label }
  monOpen.value = true
}

/**
 * 连接级会话监控。
 *
 * Oracle 没有「库」节点，原本挂在库右键的「会话与锁监控」会跟着一起消失，
 * 所以改从连接节点进 —— 会话与锁本来就是整个实例的东西，挂连接上也不算错。
 * schema 传空：Oracle 的监控语句按实例列举会话，不看模式。
 */
function openMonitorConn(): void {
  const t = ctxMenu.value
  if (!t?.connId) return
  monTarget.value = { connId: t.connId, database: t.database, schema: '', label: t.label }
  monOpen.value = true
}

/** 二级菜单向左展开：菜单本身就贴着窗口右边时，再往右就出屏了 */
const ctxSubFlip = ref(false)

/**
 * 「编辑模式」只在读得到、也改得了属性的库上出现。
 *
 * 达梦的模式名就是用户名，改名 / 换属主都没有对应语句（见 buildDdl 的 alterSchema），
 * 摆一个点进去必然报错的入口不如不摆。
 */
const ctxCanEditSchema = computed(() => {
  const t = ctxMenu.value
  if (!t?.connId || t.type !== 'schema') return false
  const kind = cfgOf(t.connId)?.kind
  if (kind === 'dm') return false
  // Oracle 的 schema 就是用户：编辑入口统一走「编辑用户」，两边都开只会让人选错
  return kind !== 'oracle'
})

/**
 * 导出格式选择。
 *
 * 做成 promise：调用处要等用户选完才知道默认扩展名是 .sql 还是 .dump，
 * 「先弹框、回调里再继续」的写法会把导出流程拆成两段，读起来更费劲。
 */
const fmtOpen = ref(false)
const fmtTarget = ref('')
const fmtMode = ref<DumpMode>('both')
let fmtResolve: ((v: DumpFormat | null) => void) | null = null

function askFormat(target: string, mode: DumpMode): Promise<DumpFormat | null> {
  fmtTarget.value = target
  fmtMode.value = mode
  fmtOpen.value = true
  return new Promise((resolve) => {
    fmtResolve = resolve
  })
}

/** 只兑现一次：submit 之后对话框还会走一遍 closed，别让它把结果覆盖成 null */
function settleFormat(v: DumpFormat | null): void {
  const r = fmtResolve
  fmtResolve = null
  if (r) r(v)
}

/** dump 头里的元信息，确认框里用一句话说清"这份是什么" */
function dumpMetaText(m: DumpArchiveMeta): string {
  const bits: string[] = []
  if (m.database) bits.push(`库 ${m.database}`)
  if (m.schema) bits.push(`模式 ${m.schema}`)
  if (m.tables) bits.push(`${m.tables} 张表`)
  if (m.rows) bits.push(`${m.rows.toLocaleString()} 行`)
  if (m.exportedAt) bits.push(m.exportedAt)
  return bits.join(' · ')
}

function dumpModeText(m: DumpMode): string {
  return m === 'structure' ? '结构' : m === 'data' ? '数据' : '结构和数据'
}

/**
 * 进度面板的句柄。
 *
 * 任务 id 在这一侧生成、随请求交给主进程 —— 只有这样，用户在第一秒内点
 * 「取消」也打得到那条任务（理由见 electron/modules/io-task.ts 顶部）。
 */
const ioStore = useIoStore()

/** 开一条任务；已经有一条在跑就不许再开（独占连接，两条只会互相拖慢） */
function beginIo(
  kind: 'import' | 'export',
  title: string,
  meta?: { fields?: IoField[]; outPath?: string }
): string | null {
  const r = ioStore.begin(kind, title, meta)
  if (!r.ok) {
    ElMessage.warning('已有一个导入 / 导出在进行，等它结束，或先在进度弹框里取消它')
    return null
  }
  return r.id
}

/**
 * 面板上的「服务器」一行。
 *
 * 只写 host:port 不写用户名：这些操作都可能写库，用户需要确认的是
 * "连的是不是这台机器"，账号在同一套连接配置里，不写也不会认错。
 */
function serverText(connId: string): string {
  const c = cfgOf(connId)
  if (!c) return ''
  return c.port ? `${c.host}:${c.port}` : c.host
}

/**
 * 已经有任务在跑就别再弹「另存为」了。
 *
 * 原来「先导再问」时这条判断在窗口后面，用户点完保存框才被告知"正在导另一个"，
 * 白白点了两个窗口。现在先问路径，所以得先在这儿拦一下。
 */
function ioBusy(): boolean {
  if (!ioStore.active) return false
  ElMessage.warning('已有一个导入 / 导出在进行，等它结束，或先在进度弹框里取消它')
  return true
}

/**
 * 这次失败是不是"进度面板已经说过了"。
 *
 * 导入 / 导出有两种"不该再弹红条"的结束：
 *  · 用户自己点了取消 —— 面板上写着「已取消 / 本次导入已整体回滚」；
 *  · 任务出错 —— 主进程 io-task.ts 在 throw 之前先 `reporter.end('error', 原文)`，
 *    面板末尾那一行就是「中断：<原文>」。
 * 两种都已经把原因摆在用户眼前了，再补一条 toast 等于同一件事说两遍，
 * 还得多点一次关提示（右上角那条还会压住标签栏）。
 */
function ioSettled(err: unknown): boolean {
  if (/已取消/.test((err as Error)?.message ?? '')) return true
  return ioStore.status === 'error'
}

/**
 * 导出之前先问落点。
 *
 * 以前是"先导出、再问存哪儿"：大表导几分钟，跑完才弹框，人早走开了；
 * 更糟的是随手点了取消，前面几分钟白跑。现在顺序倒过来 —— 先定文件，
 * 再导数据，中途不想导了直接点面板上的取消，文件不会被建出来。
 *
 * 默认文件名和主进程 dump.ts / table-io.ts 的规则保持一致（`名字_年月日_时分秒.ext`），
 * 那边只在没给 savePath 的时候才用它。
 */
async function pickExportPath(
  title: string,
  base: string,
  ext: string,
  filterName: string
): Promise<string | null> {
  try {
    return await window.api.dialog.pickSave(
      title,
      `${safeFileBase(base)}_${fileStamp()}.${ext}`,
      filterName,
      ext
    )
  } catch (err) {
    ElMessage.error(errText(err))
    return null
  }
}

function fileStamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(
    d.getMinutes()
  )}${p(d.getSeconds())}`
}

/** 文件名里不能出现的字符换成下划线（和 dump.ts 的 safeName 同一条规则） */
function safeFileBase(s: string): string {
  return s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'database'
}

async function ctxDump(mode: DumpMode): Promise<void> {
  const t = ctxMenu.value
  const io = ctxIo.value
  closeCtx()
  if (!t?.connId || !io) return

  if (ioBusy()) return

  // 先定格式、再定落点、最后才导：顺序反了就得让用户回头改文件名
  const fmt = await askFormat(io.label, mode)
  if (!fmt) return

  const target = await pickExportPath(
    '导出数据库',
    io.schema,
    fmt === 'dump' ? 'dump' : 'sql',
    fmt === 'dump' ? 'dump 归档' : 'SQL 脚本'
  )
  if (!target) return

  const taskId = beginIo('export', `导出数据库 · ${io.label}`, {
    fields: [
      { label: '服务器', value: serverText(t.connId), mono: true },
      { label: '数据库', value: io.database || '—' },
      { label: '模式', value: io.schema },
      { label: '导出到', value: target, mono: true },
      { label: '格式', value: fmt === 'dump' ? 'DUMP 归档' : 'SQL 脚本' },
      { label: '范围', value: dumpModeText(mode) }
    ],
    outPath: target
  })
  if (!taskId) return
  try {
    // savePath 交给主进程：导出完直接落盘，内容不再回传给这边
    const res = await store.withSid(t.connId, (sid) =>
      window.api.db.dump(sid, {
        database: io.database,
        schema: io.schema,
        mode,
        taskId,
        savePath: target,
        format: fmt
      })
    )

    ioStore.bytes = res.bytes
    const bits: string[] = []
    if (res.tables) bits.push(`${res.tables} 张表`)
    if (res.views) bits.push(`${res.views} 个视图`)
    if (res.rows) bits.push(`${res.rows} 行数据`)
    await reportExport(bits.length ? bits.join(' · ') : '没有可导出的内容', res.warnings)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

async function ctxImport(): Promise<void> {
  const t = ctxMenu.value
  const io = ctxIo.value
  closeCtx()
  if (!t?.connId || !io) return

  let file: Awaited<ReturnType<typeof window.api.dialog.openScript>> = null
  try {
    // 库级导入连 .dump 一起收：主进程按文件头认，解出来就是同一份 SQL
    file = await window.api.dialog.openScript(true)
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }
  if (!file) return

  const name = file.path.split(/[\\/]/).pop() ?? file.path
  const head =
    file.format === 'dump'
      ? `把 dump 归档「${name}」${
          file.meta ? `（${dumpMetaText(file.meta)}）` : ''
        }解出来的语句导入到「${io.label}」？`
      : `把「${name}」里的语句导入到「${io.label}」？`
  const ok = await askConfirm(
    head + '脚本里的建表、插入会立刻执行，中途出错就停在出错的那一条，导入过的部分不会自动回滚。',
    '导入数据库'
  )
  if (!ok) return

  const content = file.content
  const taskId = beginIo('import', `导入数据库 · ${io.label}`, {
    fields: [
      { label: '服务器', value: serverText(t.connId), mono: true },
      { label: '数据库', value: io.database || '—' },
      { label: '模式', value: io.schema },
      { label: '文件', value: file.path, mono: true },
      {
        label: '类型',
        value:
          file.format === 'dump'
            ? `DUMP 归档${file.meta ? `（${dumpMetaText(file.meta)}）` : ''}`
            : 'SQL 脚本'
      }
    ]
  })
  if (!taskId) return
  try {
    const res = await store.withSid(t.connId, (sid) =>
      window.api.db.importSql(sid, { database: io.database, schema: io.schema, sql: content, taskId })
    )
    refresh()
    await reportImport(res, `已执行 ${res.executed} 条语句`)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

/**
 * 运行 SQL 文件（Navicat 连接 / 库右键的同名入口）。
 *
 * 和「导入数据库」共用后端那条 importSql 链路（分句、遇错即停、进度面板），
 * 区别只在这条不收 .dump 归档、标题说"运行"而不是"导入" —— Navicat 也是
 * 两个独立入口，用户找的是菜单上那个词，不是底层实现。
 */
async function ctxRunSqlFile(): Promise<void> {
  const t = ctxMenu.value
  const io = ctxIo.value
  closeCtx()
  if (!t?.connId) return

  let file: Awaited<ReturnType<typeof window.api.dialog.openScript>> = null
  try {
    file = await window.api.dialog.openScript(false)
  } catch (err) {
    ElMessage.error(errText(err))
    return
  }
  if (!file) return

  const name = file.path.split(/[\\/]/).pop() ?? file.path
  const target = io?.label || '当前连接'
  const ok = await askConfirm(
    `把「${name}」里的语句运行到「${target}」？\n\n` +
      '脚本里的建表、插入会立刻执行，中途出错就停在出错的那一条，已执行的部分不会自动回滚。',
    '运行 SQL 文件'
  )
  if (!ok) return

  const taskId = beginIo('import', `运行 SQL 文件 · ${name}`, {
    fields: [
      { label: '服务器', value: serverText(t.connId), mono: true },
      { label: '数据库', value: io?.database || '—' },
      { label: '模式', value: io?.schema || '—' },
      { label: '文件', value: file.path, mono: true },
      { label: '类型', value: 'SQL 脚本' }
    ]
  })
  if (!taskId) return
  try {
    const res = await store.withSid(t.connId, (sid) =>
      window.api.db.importSql(sid, {
        database: io?.database,
        schema: io?.schema || io?.database || '',
        sql: file!.content,
        taskId
      })
    )
    refresh()
    await reportImport(res, `已执行 ${res.executed} 条语句`)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/* ---- 单表的导出 / 导入 ---- */

/**
 * 右键落点是不是一张能导出的表。
 *
 * 和库级那条（ctxIo）分开算：库级看的是"模式 / 库"节点，
 * 这里看的是叶子表节点。视图能导出（读得出来就能写出去），但不能导入 ——
 * 往视图里逐行 insert 是另一回事，而且多数视图根本不可写。
 */
const ctxTable = computed<{
  database?: string
  schema: string
  table: string
  view: boolean
} | null>(() => {
  const t = ctxMenu.value
  if (!t?.connId || t.type !== 'table') return null
  // 同义词 / 包 / 存储过程 / 事件不是表，导出导入对它们没有意义
  if (nonTableRel(t.relKind)) return null
  const kind = cfgOf(t.connId)?.kind
  if (!kind || kind === 'redis') return null
  return {
    database: t.database,
    // MySQL 没有独立的模式层，导出逻辑里用库名当模式名
    schema: (isMysqlLike(kind) ? t.database : t.schema) ?? '',
    table: t.label ?? '',
    view: t.relKind === 'view' || t.relKind === 'matview'
  }
})

/** Shapefile 只对矢量表出现：没有几何列的表点进去只能得到一句"没有几何列" */
const ctxVector = computed(() => !!ctxTable.value && ctxHasSpatial.value)

/** 是不是视图 / 实体化视图：决定「打开」「设计」「删除」的措辞和能力 */
const ctxIsView = computed(
  () => ctxMenu.value?.relKind === 'view' || ctxMenu.value?.relKind === 'matview'
)
/** 实体化视图：不能清空 / 截断（它是只读的落盘结果，要刷新走 REFRESH） */
const ctxIsMatview = computed(() => ctxMenu.value?.relKind === 'matview')

/**
 * 「刷新实体化视图」入口：PG / 金仓 / 达梦都能直接发 REFRESH MATERIALIZED VIEW；
 * Oracle 要调 DBMS_MVIEW.REFRESH，这一版不给入口（点进去只会报一句不会执行的语法）。
 */
const ctxCanRefreshMv = computed(() => {
  const t = ctxMenu.value
  if (t?.relKind !== 'matview' || !t.connId) return false
  const k = cfgOf(t.connId)?.kind
  return k === 'postgres' || k === 'kingbase' || k === 'dm'
})

async function ctxRefreshMatview(): Promise<void> {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  await runDdlSafe(
    t.connId,
    { op: 'refreshMatview', database: t.database, schema: t.schema, name: t.label },
    `已刷新 ${t.label}`
  )
}

/** 复制表只对普通表出现（视图没有"结构和数据"这一说） */
const ctxCanCopyTable = computed(() => !!ctxTable.value && !ctxIsView.value && !ctxNonTable.value)

async function ctxExportTable(fmt: 'sql' | 'csv' | 'xlsx' | 'shp', mode: DumpMode = 'both'): Promise<void> {
  const t = ctxMenu.value
  const tab = ctxTable.value
  closeCtx()
  if (!t?.connId || !tab) return

  // 先定落点再导：理由见 pickExportPath
  if (ioBusy()) return
  const target =
    fmt === 'shp'
      ? await pickExportPath('导出表', tab.table, 'zip', 'Shapefile 压缩包')
      : fmt === 'xlsx'
        ? await pickExportPath('导出表', tab.table, 'xlsx', 'Excel 工作簿')
        : await pickExportPath('导出表', tab.table, fmt, fmt === 'csv' ? 'CSV' : 'SQL 脚本')
  if (!target) return

  const what =
    fmt === 'sql'
      ? `SQL（${dumpModeText(mode)}）`
      : fmt === 'csv'
        ? 'CSV'
        : fmt === 'xlsx'
          ? 'Excel 工作簿'
          : 'Shapefile'
  const taskId = beginIo('export', `导出表 · ${tab.table}`, {
    fields: [
      { label: '服务器', value: serverText(t.connId), mono: true },
      { label: '数据库', value: tab.database || '—' },
      { label: '模式', value: tab.schema },
      { label: '表', value: tab.table },
      { label: '导出到', value: target, mono: true },
      { label: '格式', value: what }
    ],
    outPath: target
  })
  if (!taskId) return
  try {
    if (fmt === 'sql') {
      const res = await store.withSid(t.connId, (sid) =>
        window.api.db.dumpTable(sid, { ...tab, mode, taskId, savePath: target })
      )
      ioStore.bytes = res.bytes
      await reportExport(`已导出 ${tab.table}${res.rows ? ` · ${res.rows} 行` : ''}`, res.warnings)
    } else if (fmt === 'csv') {
      const res = await store.withSid(t.connId, (sid) =>
        window.api.db.exportTableCsv(sid, { ...tab, taskId, savePath: target })
      )
      ioStore.bytes = res.bytes
      await reportExport(`已导出 ${res.rows} 行 · ${res.columns} 列`, res.warnings)
    } else if (fmt === 'xlsx') {
      const res = await store.withSid(t.connId, (sid) =>
        window.api.db.exportTableXlsx(sid, { ...tab, taskId, savePath: target })
      )
      ioStore.bytes = res.bytes
      await reportExport(`已导出 ${res.rows} 行 · ${res.columns} 列`, res.warnings)
    } else {
      const res = await store.withSid(t.connId, (sid) =>
        window.api.db.exportTableShp(sid, { ...tab, taskId, savePath: target })
      )
      ioStore.bytes = res.bytes
      await reportExport(`${res.features} 个${res.shapeType}要素`, res.warnings)
    }
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

/**
 * 导出收尾：有跳过项就列出来，别只报一句"成功"把问题盖掉。
 *
 * 没有跳过项时什么都不弹 —— 进度弹框上已经写着「已完成」和行数，
 * 再弹一个绿条是重复信息。
 */
async function reportExport(summary: string, warnings: string[]): Promise<void> {
  if (!warnings.length) return
  await ElMessageBox.alert(
    `<div style="max-height:280px;overflow:auto;font-size:12.5px;line-height:1.7">` +
      `<p style="margin:0 0 6px">${esc(summary)}，以下几点需要注意：</p>` +
      warnings.map((w) => `<p style="margin:0;color:#c98a00">· ${esc(w)}</p>`).join('') +
      `</div>`,
    '导出完成',
    { dangerouslyUseHTMLString: true, confirmButtonText: '知道了' }
  )
}

async function ctxImportTable(fmt: 'sql' | 'csv' | 'xlsx' | 'shp'): Promise<void> {
  const t = ctxMenu.value
  const tab = ctxTable.value
  closeCtx()
  if (!t?.connId || !tab) return

  try {
    if (fmt === 'sql') return await importTableSql(t.connId, tab)
    if (fmt === 'csv') return await importTableCsv(t.connId, tab)
    if (fmt === 'xlsx') return await importTableXlsxFile(t.connId, tab)
    return await importTableShpFile(t.connId, tab)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

type TableIo = { database?: string; schema: string; table: string; view: boolean }

async function importTableSql(connId: string, tab: TableIo): Promise<void> {
  // 单表导入不收 dump：一份整库归档塞进一张表没有意义
  const file = await window.api.dialog.openScript(false)
  if (!file) return
  const name = file.path.split(/[\\/]/).pop() ?? file.path
  const ok = await askConfirm(
    `把「${name}」里的语句执行到「${tab.schema}」？脚本里的建表 / 插入会立刻生效，` +
      '中途出错就停在出错的那一条。',
    '导入到表'
  )
  if (!ok) return

  const taskId = beginIo('import', `导入表 · ${tab.table}`, {
    fields: [
      { label: '服务器', value: serverText(connId), mono: true },
      { label: '数据库', value: tab.database || '—' },
      { label: '模式', value: tab.schema },
      { label: '表', value: tab.table },
      { label: '文件', value: file.path, mono: true },
      { label: '类型', value: 'SQL 脚本' }
    ]
  })
  if (!taskId) return
  try {
    const res = await store.withSid(connId, (sid) =>
      window.api.db.importSql(sid, {
        database: tab.database,
        schema: tab.schema,
        sql: file.content,
        taskId
      })
    )
    refresh()
    await reportImport(res, `已执行 ${res.executed} 条语句`)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

async function importTableCsv(connId: string, tab: TableIo): Promise<void> {
  const file = await window.api.dialog.openCsv()
  if (!file) return
  const name = file.path.split(/[\\/]/).pop() ?? file.path
  const ok = await askConfirm(
    `把「${name}」的数据追加到表「${tab.table}」？\n\n` +
      '首行按表头对列（列名要能对上）；某一行出错就整体回滚，不会只进去一半。',
    '导入 CSV'
  )
  if (!ok) return

  const taskId = beginIo('import', `导入表 · ${tab.table}`, {
    fields: [
      { label: '服务器', value: serverText(connId), mono: true },
      { label: '数据库', value: tab.database || '—' },
      { label: '模式', value: tab.schema },
      { label: '表', value: tab.table },
      { label: '文件', value: file.path, mono: true },
      { label: '类型', value: 'CSV' }
    ]
  })
  if (!taskId) return
  try {
    const res = await store.withSid(connId, (sid) =>
      window.api.db.importTableCsv(sid, { ...tab, taskId }, file.content)
    )
    refresh()
    await reportImport(res, `已导入 ${res.inserted} 行`)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

async function importTableXlsxFile(connId: string, tab: TableIo): Promise<void> {
  const file = await window.api.dialog.openXlsx()
  if (!file) return
  const name = file.path.split(/[\\/]/).pop() ?? file.path
  const ok = await askConfirm(
    `把「${name}」的数据追加到表「${tab.table}」？\n\n` +
      '只读第一张工作表；首行按表头对列名（列名要能对上），整份文件一个事务，出错就整体回滚。',
    '导入 Excel'
  )
  if (!ok) return

  const taskId = beginIo('import', `导入 Excel · ${tab.table}`, {
    fields: [
      { label: '服务器', value: serverText(connId), mono: true },
      { label: '数据库', value: tab.database || '—' },
      { label: '模式', value: tab.schema },
      { label: '表', value: tab.table },
      { label: '文件', value: file.path, mono: true },
      { label: '类型', value: 'Excel 工作簿' }
    ]
  })
  if (!taskId) return
  try {
    const res = await store.withSid(connId, (sid) =>
      window.api.db.importTableXlsx(sid, { ...tab, taskId }, file.base64)
    )
    refresh()
    await reportImport(res, `已导入 ${res.inserted} 行`)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

async function importTableShpFile(connId: string, tab: TableIo): Promise<void> {
  const file = await window.api.dialog.openShp()
  if (!file) return
  const name = file.path.split(/[\\/]/).pop() ?? file.path
  const ok = await askConfirm(
    `把「${name}」里的图元和属性追加到表「${tab.table}」？\n\n` +
      '属性字段按 DBF 字段名对上表的列；某一行出错就整体回滚。',
    '导入 Shapefile'
  )
  if (!ok) return

  const taskId = beginIo('import', `导入表 · ${tab.table}`, {
    fields: [
      { label: '服务器', value: serverText(connId), mono: true },
      { label: '数据库', value: tab.database || '—' },
      { label: '模式', value: tab.schema },
      { label: '表', value: tab.table },
      { label: '文件', value: file.path, mono: true },
      { label: '类型', value: 'Shapefile 压缩包' }
    ]
  })
  if (!taskId) return
  try {
    const res = await store.withSid(connId, (sid) =>
      window.api.db.importTableShp(sid, { ...tab, taskId }, file.path)
    )
    refresh()
    await reportImport(res, `已导入 ${res.inserted} 个要素`)
  } catch (err) {
    if (!ioSettled(err)) ElMessage.error(errText(err))
  }
}

/**
 * 导入收尾：失败要把"停在第几行 + 原文"说清楚，成功但有跳过字段也要列出来。
 *
 * 成功且干净时不弹提示 —— 面板上有「已完成」和行数统计；这份日志本来就
 * 留在那儿给人回看，弹一个绿条反而是噪音。
 */
async function reportImport(
  res: { total: number; failedAt?: number; error?: string; warnings?: string[] },
  okText: string
): Promise<void> {
  if (res.error) {
    await ElMessageBox.alert(
      `<div style="max-height:280px;overflow:auto;font-size:12.5px;line-height:1.7">` +
        `<p style="margin:0 0 6px">第 ${res.failedAt ?? '?'} 条记录失败，整份文件已回滚（一行都没写进库）：</p>` +
        `<p style="margin:0;color:#c0392b;white-space:pre-wrap">${esc(res.error)}</p>` +
        `</div>`,
      '导入失败',
      { dangerouslyUseHTMLString: true, confirmButtonText: '知道了' }
    )
    return
  }
  const warn = res.warnings ?? []
  if (warn.length) {
    await ElMessageBox.alert(
      `<div style="max-height:280px;overflow:auto;font-size:12.5px;line-height:1.7">` +
        `<p style="margin:0 0 6px">${esc(okText)}，以下几点需要注意：</p>` +
        warn.map((w) => `<p style="margin:0;color:#c98a00">· ${esc(w)}</p>`).join('') +
        `</div>`,
      '导入完成',
      { dangerouslyUseHTMLString: true, confirmButtonText: '知道了' }
    )
  }
}

/**
 * 展开状态是我们自己的一个集合（节点 id）。
 *
 * 虚拟树没有懒加载这回事 —— 数据得一次性给全，展开只是把它已有的 children
 * 摆出来；所以"谁展开、什么时候去查库"必须由我们自己记账。
 * 好处是以前那套「意图记账 + reconcile」的补丁全都不需要了：这个 set 就是唯一事实。
 */
const expanded = ref(new Set<string>())
/** 喂给 :default-expanded-keys —— Set 一变就给一个新数组，虚拟树据此对齐 */
const expandedKeys = computed(() => [...expanded.value])

/**
 * 收起一个节点：**连同子孙的展开记录一起删掉**。
 *
 * 只删自己的 id 是不够的：虚拟树的 setExpandedKeys 会顺着 parent 链把祖先
 * 补进展开集合，子节点还留在集合里的话，父节点下一帧就被自己孩子撑开了 ——
 * 表现是"点了收起，闪一下又打开"。
 */
function collapseNode(d: TreeNode): void {
  expanded.value.delete(d.id)
  d.children?.forEach(collapseNode)
}

/**
 * 先收集整棵子树的 id，**再**动 children。
 *
 * reloadNode / 断连都是"先把 children 抹掉再重来"，抹完就再也走不到子节点了 ——
 * 于是子节点（库 / 模式 / 分类）的 id 留在展开集合里。等下次展开连接、重新建出
 * 同一批 id 的节点时，虚拟树按 key 一命中，就把它们画成"展开着"的样子：
 * 图标朝下、底下一片空。这正是「断开连接再展开，库节点还是展开图标」的成因。
 */
function subtreeIds(d: TreeNode, out: string[] = []): string[] {
  out.push(d.id)
  d.children?.forEach((c) => subtreeIds(c, out))
  return out
}

/**
 * 这个节点下面还能不能展开 —— 决定行首那个三角画不画。
 * 表 / 视图 / 函数 / 序列 / 类型 / 触发器都是叶子（字段层不往树上挂）。
 */
function canExpand(d: TreeNode): boolean {
  if (d.type === 'conn' || d.type === 'schema' || d.type === 'cat') return true
  // 库级分组（模式 / 表空间 / 用户 / 角色）都能展开
  if (d.type === 'group') return true
  // 数据文件是叶子；表空间有没有文件在 childrenOfGroup 里已定（没文件的标了 isLeaf）
  if (d.type === 'tablespace') return !d.isLeaf
  // Redis 的库是叶子（见 childrenOfConn）
  if (d.type === 'database') return cfgOf(d.connId ?? '')?.kind !== 'redis'
  return false
}

/**
 * 双击节点展开 / 收起（表节点除外，见 onNodeDblClick）。
 * 单击只选中，展开交给双击和行首那个三角 —— 资源管理器那类工具的手感，
 * 也比对准小三角宽容得多。
 */
async function toggleExpand(data: TreeNode): Promise<void> {
  if (!canExpand(data)) return
  if (expanded.value.has(data.id)) {
    collapseNode(data)
    // 收起也要显式推：不能干等 prop watch，那一路在快速连点时会被下一轮覆盖
    syncTreeExpansion()
    return
  }

  /*
   * 这里**不**提前 ensureOpen。
   *
   * 以前是先 await 连接（几百毫秒，SSH 隧道上能到几秒），成功了才展开。
   * 那段时间一点反馈都没有 —— 用户看到的就是"双击了，没反应"。现在直接展开：
   * 圆环立刻转起来，loadInto 里的 withSid 自己会把连接兜上。
   * 连不上就把异常交给弹窗（showLoadError）：异常长短不一，塞进 28px 的树行里
   * 既看不清、还把后面的连接顶走。
   */
  expanded.value.add(data.id)
  // 断连时树上留的是断连前的快照，直接展开只会把死数据摆出来
  if (data.connId && !store.open[data.connId] && data.loaded) {
    data.loaded = false
    data.children = undefined
  }
  // 已加载的节点不会走 loadInto，没有那一路的同步；这里立刻把展开态补上
  if (data.loaded) syncTreeExpansion()
  else await loadInto(data) // loadInto 的 finally 里会在 children 换壳后再同步一次
}

/**
 * 双击的分发口。
 *
 * 表节点 —— 直接看数据，跟右键「查看数据」完全同一件事。
 *   树上几十张表首尾相接，"点开看看里面是什么"是这里最高频的动作；
 *   它值得占用最省事的手势。
 * 视图 / 函数 —— 进源码编辑器。这两样"点开看看"要看的就是它的定义（一段 SQL），
 *   而改定义又是最常做的事；数据仍然可以右键「查看数据」翻。
 * 序列 / 类型 / 触发器 —— 进属性页。
 * 其它节点（连接、库、模式、分类）—— 展开 / 收起。
 *
 * 连接节点只负责展开 / 收起：新增与编辑一律挂在**对应那一层**的节点上
 * （角色在「角色」分组里新建、在角色节点上编辑），连接节点不越级代办。
 */
async function onNodeDblClick(data: TreeNode): Promise<void> {
  /*
   * Redis 的库：双击直接看整个库的 KEY / VALUE。
   *
   * 只有 Redis 这么走 —— PG / MySQL 的库下面是模式 / 表，那一层值得展开，
   * 所以这里必须按连接类型分流，不能一刀切。
   */
  if (data.type === 'database' && cfgOf(data.connId!)?.kind === 'redis') {
    if (data.connId && !store.open[data.connId]) {
      try {
        await ensureOpen(data.connId)
      } catch (err) {
        ElMessage.error(errText(err))
        return
      }
    }
    emit('viewDb', { connId: data.connId!, database: data.database })
    return
  }
  // 角色：双击 = 编辑这个角色的属性 / 权限
  if (data.type === 'role' && data.connId) {
    void openRole(data.connId, data.label)
    return
  }
  /*
   * 用户是叶子节点，双击没有"展开"这层意思，打开属性页才是预期。
   * 表空间 / 文件组不这样处理：它们有数据文件子节点，双击要留给展开。
   */
  if (data.type === 'user' && data.connId) {
    void openUser(data.connId, data.database, data.label)
    return
  }
  // 聚合管道：双击打开它（正文从收藏里读，节点上只带 id）
  if (data.type === 'pipeline' && data.connId) {
    if (!data.queryId) {
      ElMessage.warning('这条管道已经不在配置里了，点「刷新」重读一次')
      return
    }
    openPipeline(data.connId, data.database ?? '', data.label)
    return
  }
  // 序列 / 类型 / 触发器：双击是"改定义"，开属性页
  if (data.type === 'sequence' || data.type === 'type' || data.type === 'trigger') {
    /*
     * Oracle 的类型 / 触发器没有属性表单可填：typeInfo / triggerInfo 在 Oracle 上
     * 本来就没有字典读法（会直接抛"这个数据库没有自定义类型"）。它们的定义是
     * DBA_SOURCE 里的一段源码，双击就开源码设计器 —— 和包 / 过程同一个版面。
     */
    if (
      data.connId &&
      cfgOf(data.connId)?.kind === 'oracle' &&
      (data.type === 'type' || data.type === 'trigger')
    ) {
      openSourceDesigner({ ...data, label: data.label }, data.type)
      return
    }
    await openObjectEditor(data)
    return
  }
  // MongoDB 的函数：只读弹框（system.js 已经不被服务端执行）
  if (data.type === 'function' && data.relKind === 'mongoFunc') {
    void openMongoFunction(data)
    return
  }
  // 函数 / 存储过程：打开 Navicat 式设计器（对象 / SQL 预览），不是源码页
  if (data.type === 'function') {
    openSourceDesigner({ ...data, label: data.label }, data.relKind === 'procedure' ? 'procedure' : 'function')
    return
  }
  /*
   * MongoDB 集合：双击 = 打开文档视图。
   * 和表一样先兜一次连接 —— 断连之后树里还挂着上次的集合名。
   */
  if (data.type === 'collection' && data.connId) {
    if (!store.open[data.connId]) {
      try {
        await ensureOpen(data.connId)
      } catch (err) {
        ElMessage.error(errText(err))
        return
      }
    }
    store.openEditorTab({
      connId: data.connId,
      database: data.database,
      title: `集合 ${data.label}`,
      editor: { form: 'mongo', table: data.label }
    })
    return
  }
  /*
   * Elasticsearch 索引：双击 = 打开 DSL 工作台并预置这条索引名。
   * ES 没有库/模式，位置信息放在 editor.table（作为默认索引）即可。
   */
  if (data.type === 'esindex' && data.connId) {
    if (!store.open[data.connId]) {
      try {
        await ensureOpen(data.connId)
      } catch (err) {
        ElMessage.error(errText(err))
        return
      }
    }
    store.openEditorTab({
      connId: data.connId,
      title: `索引 ${data.label}`,
      editor: { form: 'esWorkbench', table: data.label }
    })
    return
  }
  if (data.type !== 'table') {
    await toggleExpand(data)
    return
  }
  /*
   * 连接断掉之后树里还挂着断连前的快照（表名都还在）。
   * 这时候直接 emit 只会弹一句"这条连接还没连上：先双击左侧连接建立会话" ——
   * 而用户双击这张表，要的就是数据。所以先按展开那套逻辑把连接兜上。
   */
  if (data.connId && !store.open[data.connId]) {
    try {
      await ensureOpen(data.connId)
    } catch (err) {
      ElMessage.error(errText(err))
      return
    }
  }
  /*
   * 视图双击进编辑器，不是看数据。
   *
   * 表和视图在树上长得像，但"打开看一眼"对它们的含义不同：表看的是里面存了什么，
   * 视图看的是它怎么算出来的 —— 后者是 SQL，改起来也最频繁。
   * 想翻视图的数据还有右键「查看数据」，那条路没变。
   */
  /*
   * 达梦的物化视图双击看数据，不进源码编辑器。
   *
   * 达梦把物化视图登记在 ALL_MVIEWS，ALL_VIEWS 里没有它 —— 按"视图"走会打开
   * 一个空编辑器。它本身就是一份落了盘的数据，双击看数据才是预期动作；
   * 想看定义仍可右键进源码页。
   */
  if (data.relKind === 'matview' && data.connId && cfgOf(data.connId)?.kind === 'dm') {
    viewData(data)
    return
  }
  /*
   * 同义词就是"另一个对象的别名"，双击查它的数据 = 查它指向的那张表，
   * 这条 SQL 由 viewData 按 schema.name 拼出来，天然可用。
   */
  if (data.relKind === 'synonym') {
    viewData(data)
    return
  }
  /*
   * 包 / 存储过程 / 事件：进设计器（对象 / SQL 预览；事件还有 计划 / 注释）。
   * 它们没有"数据"可看，双击只能是"打开定义"。
   */
  if (
    data.relKind === 'package' ||
    data.relKind === 'procedure' ||
    data.relKind === 'event'
  ) {
    openSourceDesigner({ ...data, label: data.label }, data.relKind)
    return
  }
  if (data.relKind === 'matview') {
    // 实体化视图走自己的设计器（不能套视图的 CREATE OR REPLACE）
    openMatviewDesigner({ ...data, label: data.label })
    return
  }
  if (isViewKind(data.relKind)) {
    // 视图双击进 Navicat 式设计器（对象 / SQL 预览、定义 / 高级），不是源码编辑器
    openViewDesigner({ ...data, label: data.label })
    return
  }
  viewData(data)
}

/**
 * 点别处 / 右键别处 / 滚轮 / 改窗口大小都关掉，避免菜单"粘"在屏幕上。
 *
 * 用 document + 捕获阶段 + 判断是否点在自己菜单里，原因见 SqlEditor 里同名注释：
 * ① 各处的 contextmenu 处理都 stopPropagation，冒泡到 window 的监听收不到，
 *    所以「编辑器菜单开着 → 来这里右键 → 这边菜单开了，那边还挂着」；
 * ② 右键只有 mousedown 没有 click；
 * ③ 捕获阶段会抢在自己菜单项的 click 之前跑，所以必须先判断 target 在不在菜单内，
 *    否则点自己的菜单项会落空。
 */
function onDocMouseDown(e: MouseEvent): void {
  if (!ctxMenu.value) return
  const el = e.target as Node | null
  if (el && ctxEl.value?.contains(el)) return
  closeCtx()
}

/** contextmenu 捕获兜底：键盘 Shift+F10 / 触摸板手势不发 mousedown，上面那层接不住 */
function onDocContextMenu(e: MouseEvent): void {
  if (!ctxMenu.value) return
  const el = e.target as Node | null
  if (el && ctxEl.value?.contains(el)) return
  closeCtx()
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMouseDown, true)
  document.addEventListener('contextmenu', onDocContextMenu, true)
  window.addEventListener('resize', closeCtx)
  window.addEventListener('scroll', closeCtx, true)
  observeTreeHeight()
})
onUnmounted(() => {
  document.removeEventListener('mousedown', onDocMouseDown, true)
  document.removeEventListener('contextmenu', onDocContextMenu, true)
  window.removeEventListener('resize', closeCtx)
  window.removeEventListener('scroll', closeCtx, true)
  heightObserver?.disconnect()
  heightObserver = null
})

/*
 * 虚拟滚动必须知道视口多高（它只渲染可视区那十几行），而侧栏宽度可拖、
 * 窗口高度可改 —— 所以量一下，并且跟着容器变。
 */
const treeWrap = ref<HTMLDivElement | null>(null)
const treeH = ref(320)
let heightObserver: ResizeObserver | null = null

function observeTreeHeight(): void {
  const el = treeWrap.value
  if (!el) return
  const read = (): void => {
    // clientHeight 含内边距，虚拟列表要的是能放行的那块，所以减掉上下留白
    const cs = getComputedStyle(el)
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
    treeH.value = Math.max(120, Math.round(el.clientHeight - pad))
  }
  read()
  heightObserver = new ResizeObserver(read)
  heightObserver.observe(el)
}

/**
 * 模式下面能列的对象。
 *
 * 表 / 视图 / 函数之外，序列、自定义类型、触发器也挂在这里 —— 它们都是
 * "一个模式里的独立对象"，双击进去改属性，和 DBeaver 的树是一个意思。
 */
type Cat =
  | 'table'
  | 'view'
  | 'matview'
  | 'function'
  | 'procedure'
  | 'package'
  | 'sequence'
  | 'type'
  | 'trigger'
  | 'synonym'
  | 'event'
  /*
   * MongoDB 的四个分类。Navicat 的 MongoDB 库下面是 集合 / 视图 / 函数 / 管道 / 查询，
   * 和关系库的 表/视图/函数 是两套东西（集合没有列定义、视图是只读视图、函数是 system.js 里的 JS），
   * 所以单开几个键，不去复用 table/view 那套语义。
   */
  | 'mcollection'
  | 'mview'
  | 'mfunc'
  | 'mpipeline'
  /*
   * Elasticsearch 的分类。ES 没有"库"这一层，连接下面直接列索引 / 别名 / 数据流，
   * 和 MongoDB 的"库 → 集合"是两套层级，所以单开三个键。
   */
  | 'esindex'
  | 'esalias'
  | 'esstream'

/**
 * 库级对象的分组。
 *
 * 达梦官方管理工具的左树里，「表空间 / 用户 / 角色 / 模式」是库下面的四块并列内容
 * （《创建表空间》一篇讲的就是右键"表空间模块"→ 新建表空间），表空间不是模式的
 * 子节点 —— 建表时 `TABLESPACE x` 决定数据落到哪个数据文件，这层归属写在库上。
 */
type LibGroup = 'schema' | 'tablespace' | 'filegroup' | 'user' | 'role'

/** 分类节点里装的条目：表/视图带 kind，函数只有名字 */
type CatItem = { name: string; kind: string }

interface TreeNode {
  id: string
  label: string
  type:
    | 'conn'
    | 'database'
    /** 库级分组：达梦的 模式 / 表空间 / 用户 / 角色 */
    | 'group'
    | 'schema'
    | 'tablespace'
    /** 表空间里的数据文件 */
    | 'file'
    /** SQL Server 的文件组（它的"表空间"） */
    | 'filegroup'
    | 'user'
    | 'role'
    /** 空分组的占位行（"（没有角色）"这类），只用来解释为什么展开是空的 */
    | 'hint'
    | 'cat'
    | 'table'
    /** MongoDB 的集合：库下面直接一层，双击打开文档视图 */
    | 'collection'
    | 'function'
    | 'sequence'
    | 'type'
    | 'trigger'
    | 'column'
    /** 保存的聚合管道（本机收藏，只对 MongoDB 有意义） */
    | 'pipeline'
    /** ES 的索引节点：双击打开 DSL 工作台并选中该索引 */
    | 'esindex'
    /** ES 的别名 / 数据流名（叶子，只是列出） */
    | 'esalias'
  connId?: string
  database?: string
  schema?: string
  table?: string
  /** 库级分组节点属于哪一类 */
  group?: LibGroup
  /** 行尾的辅助信息（表空间 / 数据文件的容量），不参与过滤和改名 */
  meta?: string
  /** 数据文件的完整路径（行上只显示文件名） */
  path?: string
  /** 表节点的具体种类：table / view / matview … */
  relKind?: string
  /** cat 节点属于哪一类 */
  cat?: Cat
  /**
   * cat 节点缓存下来的条目。
   * 模式一展开就把表和函数都查了（要显示数量），分类节点再展开时直接用这份，
   * 不再打一次库；右键"刷新"把这份删掉，下次展开就重查。
   */
  items?: CatItem[]
  dataType?: string
  /** 字段的原始类型名（不缩写），鼠标悬停时给全称用 */
  fullType?: string
  primaryKey?: boolean
  isLeaf?: boolean
  /**
   * 子节点（虚拟树只认数据上现成的 children，没有懒加载回调）。
   * undefined = 还没拉过；[] = 拉过但确实是空的。
   */
  children?: TreeNode[]
  /** 保存的聚合管道的 id：重命名 / 删除时要按它定位配置文件里的那一条 */
  queryId?: string
  /** 保存的聚合管道的正文（保留字段，供双击等入口直接取用） */
  querySql?: string
  /** 已经拉过子节点了，再展开不用重查 */
  loaded?: boolean
  /** 正在拉：图标位转圈 */
  loading?: boolean
}

/*
 * 树的数据由我们自己养（见 loadInto）：
 * 虚拟树只渲染可见的那十几行，节点的 children 是数据的一部分而不是 DOM 的一部分，
 * 所以"几百张表"不再是几百个 div，只有查库那一下是真正的耗时。
 */
const treeData = ref<TreeNode[]>([])
/** 还在路上的那座节点的重拉请求：等当前这趟收尾后再发 */
const pendingReload = new Set<string>()

/*
 * 行高。虚拟树按固定 itemSize 算每一行的位置，所以全树只能有一个高度 ——
 * 连接行原来那种"两行（名称 / 连接串）"的排法在这个高度里塞不下，
 * 因此改成单行（名称 + 压暗的连接串），见 .conn-name / .conn-meta。
 *
 * 28 → 32（2026-11-24）：连接行是"名称 + 连接串"两段并排，12.5px 的名字跟
 * 10.5px 的等宽串挨在一起，28 的行高让上下两行只隔 2–3px，一屏十几条连接看着
 * 是一整块。放到 32 之后相邻文字的净空翻了一倍，又没松到"每条之间空一行"的散。
 * 虚拟树只认这一个数值，调行距就调这里，别在 CSS 里给节点加 margin（会跟
 * itemSize 算出来的位置打架，滚动时行会歪）。
 */
const ROW_H = 32

const treeRef = ref<any>(null)
const keyword = ref('')

/**
 * 连接列表变了要重建根节点，否则新旧节点混在一棵树里。
 *
 * 按 id 复用老对象（展开状态、children 都还在），所以新建一条连接不会把
 * 别的连接上已经展开的那一大片收起来。
 */
function syncRoots(): void {
  const prev = new Map(treeData.value.map((n) => [n.id, n]))
  treeData.value = store.config.connections.map((cfg) => {
    const old = prev.get(`conn:${cfg.id}`)
    if (old) {
      old.label = cfg.name
      return old
    }
    return connNode(cfg)
  })
  // 被删掉的连接，它在展开集合里的 id 也一并清掉
  const alive = new Set(treeData.value.map((n) => n.id))
  for (const id of [...expanded.value]) {
    if (id.startsWith('conn:') && !alive.has(id)) expanded.value.delete(id)
  }
}

/*
 * 根节点跟着连接列表走。
 * 监听拼出来的签名而不是数组本身：store 里增删改连接都是替换数组，
 * 但改别名时数组里元素的属性会原地变，签名能一并接住。
 */
watch(
  () => store.config.connections.map((c) => `${c.id}\u0000${c.name}`).join('\u0001'),
  () => syncRoots(),
  { immediate: true }
)

/** 按 id 找节点：虚拟树的 getNode 只认它自己那张表，我们这份数据是权威的 */
function findNode(id: string): TreeNode | null {
  const walk = (nodes: TreeNode[]): TreeNode | null => {
    for (const n of nodes) {
      if (n.id === id) return n
      const hit = n.children ? walk(n.children) : null
      if (hit) return hit
    }
    return null
  }
  return walk(treeData.value)
}

function findParent(id: string): TreeNode | null {
  const walk = (nodes: TreeNode[]): TreeNode | null => {
    for (const n of nodes) {
      if (n.children?.some((c) => c.id === id)) return n
      const hit = n.children ? walk(n.children) : null
      if (hit) return hit
    }
    return null
  }
  return walk(treeData.value)
}

/**
 * 子节点变了要让虚拟树重建它内部那张「key → node」的表。
 *
 * 它只在 `data` 这整个数组换了身份时才重建，而我们是往 children 上原地挂 ——
 * 所以这里换一个壳子。代价只是复制一层指针，元素还是原来那些响应式对象。
 */
function bump(): void {
  treeData.value = treeData.value.slice()
}

/**
 * 把我们自己记的展开集合**显式**推给虚拟树。
 *
 * 不能只靠 :default-expanded-keys：el-tree-v2 内部另有一套 expandedKeySet，
 * 它的 watch(props.data) 会在 data 换壳（bump）时用**当时的** defaultExpandedKeys
 * 重置一遍。而 bump 往往紧跟在 expanded.add 之后 —— 父组件还没 render，传下去的
 * 还是上一轮的数组，于是刚双击展开的节点被这一下重置收掉。加载快的节点尤其容易
 * 踩中，表现就是"双击了，没展开"，且时好时坏。
 *
 * nextTick 排在虚拟树 watch(props.data) 之后执行，用它自己的 setExpandedKeys
 * 把最新的集合补回去，和 onFilter 里清空关键字后的做法同源。
 */
function syncTreeExpansion(): void {
  void nextTick(() => treeRef.value?.setExpandedKeys?.([...expanded.value]))
}

/* ---------------------------------------------------------------- 数据装配 */

function cfgOf(connId: string): ConnectionConfig | undefined {
  return store.config.connections.find((c) => c.id === connId)
}

/** 连接行第二行的副标题：user@host:port[/db] —— 和 ThShell 侧栏同一套信息密度 */
function connMeta(connId: string): string {
  return connMetaText(cfgOf(connId))
}

/*
 * 这里原来有 `sessionOf` / `needSession` 两个同步取会话的辅助函数：取不到就
 * `ElMessage.warning('连接已断开，展开该节点会自动重连')` 然后 return，一次操作
 * 就这么白点了。现在全部走 `store.withSid(connId, sid => ...)` —— 没有会话就现连、
 * 会话失效就补一个再执行，并且那些"先确保连上再开对话框"的入口统一用
 * `store.ensureOpen`（内部按连接去重，不会开出两个会话）。
 */

/** 展开树之前确保连接在：连不上就把错误抛给调用方（弹窗提示，见 showLoadError） */
async function ensureOpen(connId?: string): Promise<void> {
  if (!connId) return
  if (store.open[connId]) return
  await store.ensureOpen(connId).then(() => undefined)
}

function connNode(cfg: ConnectionConfig): TreeNode {
  return {
    id: `conn:${cfg.id}`,
    label: cfg.name,
    type: 'conn',
    connId: cfg.id
  }
}

/**
 * 加载失败的提示。
 *
 * 以前把错误当成一个红色子节点塞进树里，问题很明显：异常长短不一 ——
 * `connect ECONNREFUSED 127.0.0.1:8001` 折三四行，换个错还能更长 ——
 * 一行只有 28px 的树根本放不下，挤得满屏红字，还把下面几条连接顶走。
 *
 * 现在改成右上角的轻提示（ElMessage）：第一行点明哪一层失败，第二行起是原文，
 * 等宽、保留换行、可选中复制；太长就在提示里滚，且能手动关掉。
 * 同一条错误 4 秒内只弹一次 —— 连点重试时不至于叠成一摞。
 */
let lastLoadErr = { msg: '', at: 0 }
function showLoadError(d: TreeNode, err: unknown): void {
  const msg = errText(err)
  if (msg === lastLoadErr.msg && Date.now() - lastLoadErr.at < 4000) return
  lastLoadErr = { msg, at: Date.now() }
  const where = d.type === 'conn' ? `连接「${d.label}」` : `「${d.label}」`
  ElMessage({
    type: 'error',
    // 纯文本，不走 HTML —— 数据库的报错里什么都可能带
    dangerouslyUseHTMLString: false,
    message: `${where}加载失败\n${msg}`,
    customClass: 'load-err-msg',
    duration: 6000,
    showClose: true
  })
}

/**
 * 树形层级因库而异，全部按各家官方文档的归属关系摆：
 *
 *   PostgreSQL：连接 → [库 → 模式 → 对象] ＋ 集群级[表空间 / 角色]
 *               （`pg_tablespace` 是 "within this database cluster"，角色同理；
 *                挂到某个库下面会给出错误的归属）
 *   MySQL     ：连接 → [库 → 对象] ＋ 服务端级[用户 / 角色]
 *               （官方 `CREATE {DATABASE | SCHEMA}`，schema 就是 database 的同义词，
 *                所以不摆一个恒等于库名的空模式层；账号 user@host 与角色
 *                都属于服务端，不属于某个库）
 *   人大金仓   ：连接 → [库 → [模式 / 表空间] → 对象] ＋ 集群级[角色]
 *               （官方："一个表空间只隶属于一个数据库" —— 这一点和 PG 相反；
 *                角色则和 PG 一样是 cluster 全局的）
 *   达梦       ：连接 → 库 → [模式 / 表空间 / 用户 / 角色] → 对象
 *               （官方管理工具的分法；表空间属于库，不属于模式）
 *   Oracle    ：连接 → [schema 平铺 … / 表空间 / 角色] → 对象
 *               （照 Navicat 实拍：Oracle 一个连接就是一个实例，**没有「库」这一层**，
 *                用户即 schema，直接挂在连接下；表空间 / 角色是非 schema 对象，
 *                和用户排在同一层；schema 也不套"用户 / 模式"这层折叠）
 *   SQL Server：连接 → 库 → [架构 / 用户 / 角色] → 对象
 *               （用户和角色都是库级主体 `sys.database_principals`，跟着库走）
 *   Redis     ：连接 → 库（叶子，key 不往树上挂）
 */
async function childrenOfConn(d: TreeNode): Promise<TreeNode[]> {
  const cfg = cfgOf(d.connId!)
  if (!cfg) return []
  /*
   * Oracle 不摆「库」这一层。
   *
   * 一个连接就是一个实例（服务名/PDB），schema 与 user 同名同体 —— 再套一层「库」
   * 只是多一次点击，新建查询的位置还会变成 `FREE.模式`。Navicat 的 Oracle 树就是
   * 连接 → 用户（按字母平铺）→ 对象，表空间 / 角色与用户同层（实拍核对过）。
   *
   * 节点上的 database 保留连接配置里的服务名：驱动里 Oracle 不认这个参数
   * （`schemas()` / `tables()` 都忽略它），但标签副标题、状态栏要有个可读的名字。
   */
  if (cfg.kind === 'oracle') {
    const db = cfg.database ?? ''
    return store.withSid(cfg.id, async (sid) => {
      const schemas = await window.api.db.schemas(sid, db)
      return [
        ...schemas.map((s) => schemaNode(cfg.id, db, s)),
        ...(LIB_GROUPS.oracle ?? []).map((g) => groupNode(cfg.id, db, g.key, g.label))
      ]
    })
  }
  /*
   * Elasticsearch 也不摆「库」这一层：连接下面直接是 索引 / 别名 / 数据流 三个分类。
   * 和 MongoDB 一样走 withSid（展开即连接），但没有库/模式，database 一律留空。
   */
  if (cfg.kind === 'elasticsearch') return esCatNodes(cfg.id)
  /*
   * 展开就等于连接：让"点开看一眼"这个动作一步到位，不用先右键连上。
   * 会话交给 withSid —— 树可能是上次留着展开状态重建出来的，也可能中途被服务端
   * 掐过，这里没有"取不到 sessionId 就报错"这条路，只有"补一个再往上查"。
   */
  return store.withSid(cfg.id, async (sid) => {
    const dbs = await window.api.db.databases(sid)
    /*
     * Redis 的库是叶子：库下面那些 key 不往树上挂。
     *
     * 一个库动辄几十万 key，树里列 300 个只是"看着像全量"的假象，
     * 而且双击库名右侧已经有一张 KEY / TYPE / VALUE 的表 ——
     * 同一份东西摆两遍没有意义，树只负责"有哪些库"。
     */
    const leaf = cfg.kind === 'redis'
    /*
     * MongoDB 自带三个系统库（admin / config / local），Navicat 默认不列出来。
     * 它们不是"看不到"，只是平时不碰 —— 和隐藏系统模式一个道理。
     */
    const shown =
      cfg.kind === 'mongodb'
        ? dbs.filter((n) => !['admin', 'config', 'local'].includes(n))
        : dbs
    const nodes: TreeNode[] = shown.map((name) => ({
      id: `db:${cfg.id}:${name}`,
      label: name,
      type: 'database' as const,
      connId: cfg.id,
      database: name,
      isLeaf: leaf || undefined
    }))
    /*
     * 集群级对象挂在连接下，不挂在库下。
     *
     * PG 的官方目录文档写得很清楚：`pg_tablespace` 是 "tablespaces within this
     * database cluster"，`pg_authid` 同样是共享目录；表空间章节还补了一句
     * "a tablespace can be used from any database"。把这两个塞进某个库下面，
     * 会让人以为换个库就换一批表空间 —— 事实不是这样。
     */
    const groups = CLUSTER_GROUPS[cfg.kind] ?? []
    return [
      ...nodes,
      ...groups.map((g) => groupNode(cfg.id, '', g.key, g.label))
    ]
  })
}

async function childrenOfDatabase(d: TreeNode): Promise<TreeNode[]> {
  const cfg = cfgOf(d.connId!)
  if (!cfg) return []
  // Redis 的库是叶子（见 childrenOfConn），这里只是兜底
  if (cfg.kind === 'redis') return []
  /*
   * MongoDB：库下面直接就是集合，没有模式这一层，也没有表/视图/函数这些分类。
   * 集合数量通常几十个，一次列全比"分类 → 再展开"少点一次，和 Navicat 一致。
   */
  if (cfg.kind === 'mongodb') return mongoCatNodes(cfg.id, d.database!)
  if (isMysqlLike(cfg.kind)) {
    // MySQL 的库就是模式，没有中间那层 —— 三个分类直接挂在库下面
    return catNodesOf(cfg.id, d.database!, d.database!)
  }
  /*
   * 库级对象分组。
   *
   * 达梦：官方管理工具的左树就是"库 → 表空间模块 / 用户 / 角色 / 模式"，
   * 《创建表空间》整篇讲的就是右键表空间模块建表空间 —— 表空间属于库，不属于模式。
   *
   * 金仓：官方原文"一个表空间只隶属于一个数据库，只有在创建了数据库之后才能
   * 创建属于它的表空间"，所以表空间要挂在库下（这一点和 PG 相反）。
   *
   * Oracle 不在这里：它没有「库」这一层，用户 / 表空间 / 角色全挂在连接下，
   * 见 childrenOfConn 里的 oracle 分支。
   */
  const groups = LIB_GROUPS[cfg.kind]
  if (groups) {
    return groups.map((g) => groupNode(cfg.id, d.database ?? '', g.key, g.label))
  }
  return store.withSid(cfg.id, async (sid) => {
    const schemas = await window.api.db.schemas(sid, d.database)
    return schemas.map((s) => schemaNode(cfg.id, d.database!, s))
  })
}

type GroupDef = { key: LibGroup; label: string }

/**
 * 库级对象分组 —— 挂在"库"节点下面。
 *
 * 顺序照各家官方管理工具：最常用的那类排头（达梦/金仓是模式，Oracle 是用户）。
 */
const LIB_GROUPS: Partial<Record<DbKind, GroupDef[]>> = {
  dm: [
    { key: 'schema', label: '模式' },
    { key: 'tablespace', label: '表空间' },
    { key: 'user', label: '用户' },
    { key: 'role', label: '角色' }
  ],
  oracle: [
    /*
     * schema（= 用户）不在这里：Oracle 没有「库」这一层，用户平铺在连接下，
     * 中间也没有"用户 / 模式"这层折叠节点。平铺逻辑在 childrenOfConn 的
     * oracle 分支里，这里只剩表空间 / 角色两个入口分组，与用户同层。
     */
    { key: 'tablespace', label: '表空间' },
    { key: 'role', label: '角色' }
  ],
  kingbase: [
    { key: 'schema', label: '模式' },
    { key: 'tablespace', label: '表空间' }
  ],
  /*
   * SQL Server：用户和角色都是"库级主体"（sys.database_principals），跟着库走；
   * 架构（schema）也是库级的 —— 三者平级挂在库下面。
   * 这里必须列"架构"分组：MSSQL 的库下面原本直接摆架构，加了分组之后
   * 少这一项就等于把模式层弄丢了。
   */
  mssql: [
    { key: 'schema', label: '架构' },
    { key: 'user', label: '用户' },
    { key: 'role', label: '角色' },
    // 文件组是 SQL Server 的存储层，对应别家的"表空间"，排最后
    { key: 'filegroup', label: '文件组' }
  ]
}

/**
 * 集群级对象分组 —— 挂在"连接"节点下面，和库并列。
 *
 * PG / 金仓：表空间与角色是整个 cluster 共享的（`pg_tablespace` / `pg_roles` 都是
 * 共享目录），不能挂到某个库下面。
 *
 * 金仓只给"角色"不给"用户"：它沿用 PG 的语义 —— `CREATE USER` 等价于
 * `CREATE ROLE ... LOGIN`，用户只是可登录的角色，两边列一遍是同一批名字。
 *
 * MySQL：库就是模式，库下面直接是对象分类，没有中间的"库级分组"；而账号
 * （user@host）和角色都是服务端级的，所以挂在连接下。MySQL 的账号不是角色
 * 的子集（角色是权限集合），两组都要。
 */
const CLUSTER_GROUPS: Partial<Record<DbKind, GroupDef[]>> = {
  postgres: [
    { key: 'tablespace', label: '表空间' },
    { key: 'role', label: '角色' }
  ],
  kingbase: [{ key: 'role', label: '角色' }],
  mysql: [
    { key: 'user', label: '用户' },
    { key: 'role', label: '角色' }
  ],
  // MariaDB 的账号（user@host）与角色同样是服务端级的，跟 MySQL 一样挂连接下
  mariadb: [
    { key: 'user', label: '用户' },
    { key: 'role', label: '角色' }
  ]
}

function groupNode(connId: string, database: string, group: LibGroup, label: string): TreeNode {
  return {
    id: `grp:${connId}:${database}:${group}`,
    label,
    type: 'group',
    group,
    connId,
    database
  }
}

/** 容量文字：MB 到 1024 就换算成 GB，树上一行放得下 */
function sizeText(mb?: number): string | undefined {
  if (mb == null || !isFinite(mb)) return undefined
  if (mb >= 1024) return `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB`
  return `${Math.round(mb)} MB`
}

/** 数据文件在树上只写文件名，完整路径放 tooltip */
function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/**
 * 库级分组展开：四类各查各的。
 *
 * 表空间把数据文件一次带回来（V$ 视图里本来就是一对多，再拆一次请求没有意义），
 * 所以表空间节点展开不打库 —— 和"分类节点缓存 items"是同一套考虑。
 */
async function childrenOfGroup(d: TreeNode): Promise<TreeNode[]> {
  const connId = d.connId!
  const database = d.database ?? ''

  if (d.group === 'schema') {
    const schemas = await store.withSid(connId, (sid) => window.api.db.schemas(sid, database))
    return schemas.map((s) => schemaNode(connId, database, s))
  }

  if (d.group === 'tablespace') {
    // 金仓的表空间是库级，必须把库名带过去；PG 会忽略它（集群级）
    const list = await store.withSid(connId, (sid) =>
      window.api.db.tablespaces(sid, database || undefined)
    )
    return list.map((t) => ({
      id: `tsp:${connId}:${database}:${t.name}`,
      label: t.name,
      type: 'tablespace' as const,
      connId,
      database,
      meta: sizeText(t.sizeMB),
      // 没有数据文件的表空间不给三角：展开一个空节点只会让人以为没加载出来
      isLeaf: t.files.length === 0 || undefined,
      loaded: true,
      children: t.files.map((f) => ({
        id: `tspf:${connId}:${database}:${t.name}:${f.path}`,
        label: fileNameOf(f.path),
        type: 'file' as const,
        connId,
        database,
        path: f.path,
        meta: sizeText(f.sizeMB),
        isLeaf: true
      }))
    }))
  }

  /*
   * SQL Server 的文件组。
   *
   * 文件组下挂的是数据文件（和表空间下的 file 节点同一种形状），
   * 所以 file 节点带 group='filegroup' —— 右键菜单要靠它区分"这是文件组的文件"
   * 还是"这是表空间的数据文件"，两者的可做动作不一样。
   */
  if (d.group === 'filegroup') {
    const list = await store.withSid(connId, (sid) =>
      window.api.db.filegroups(sid, database || undefined)
    )
    if (!list.length) {
      return [
        {
          id: `hint:${connId}:${database}:filegroup`,
          label: '（读不到文件组）',
          type: 'hint' as const,
          connId,
          database,
          isLeaf: true
        }
      ]
    }
    return list.map((g) => ({
      id: `fg:${connId}:${database}:${g.name}`,
      label: g.name,
      type: 'filegroup' as const,
      connId,
      database,
      group: 'filegroup' as const,
      // 行尾放一句类型提示；PRIMARY 就是名字本身，再写一遍是噪音，只标"默认"
      meta: g.isDefault ? '默认' : g.type === 'ROWS_FILEGROUP' ? undefined : g.type,
      isLeaf: g.files.length === 0 || undefined,
      loaded: true,
      children: g.files.map((f) => ({
        id: `fgf:${connId}:${database}:${g.name}:${f.name}`,
        label: f.name,
        type: 'file' as const,
        connId,
        database,
        group: 'filegroup' as const,
        table: g.name,
        path: f.path,
        meta: sizeText(f.sizeMB),
        isLeaf: true
      }))
    }))
  }

  const names = await store.withSid(connId, (sid) =>
    d.group === 'user'
      ? window.api.db.users(sid, database || undefined)
      : window.api.db.roleNames(sid, database || undefined)
  )
  /*
   * 空分组要给一句话，不能什么都不显示。
   *
   * MySQL 8 之前根本没有角色（`mysql.role_edges` 不存在），非 root 账号也常读不到
   * `mysql.user` —— 这两种情况下如果返回空数组，节点展开后"三角转一下又变空"，
   * 看着就像功能坏了。占位行让"没有"和"没查出来"至少在界面上是同一句话。
   */
  if (!names.length) {
    return [
      {
        id: `hint:${connId}:${database}:${d.group}`,
        label: d.group === 'user' ? '（读不到用户列表）' : '（没有角色）',
        type: 'hint' as const,
        connId,
        database,
        isLeaf: true
      }
    ]
  }
  const type = d.group === 'user' ? ('user' as const) : ('role' as const)
  return names.map((n) => ({
    id: `${type}:${connId}:${database}:${n}`,
    label: n,
    type,
    connId,
    database,
    isLeaf: true
  }))
}

function schemaNode(connId: string, database: string, schema: string): TreeNode {
  return {
    id: `sch:${connId}:${database}:${schema}`,
    label: schema,
    type: 'schema',
    connId,
    database,
    schema
  }
}

/** MongoDB 的集合节点：叶子，双击进文档视图 */
function collectionNode(
  connId: string,
  database: string,
  name: string,
  relKind?: string
): TreeNode {
  return {
    id: `col:${connId}:${database}:${name}`,
    label: name,
    type: 'collection',
    connId,
    database,
    table: name,
    relKind,
    isLeaf: true
  }
}

/** matview / foreign / partitioned 都归到"表"那边，只有 view 算视图 */
function isViewKind(kind?: string): boolean {
  return kind === 'view' || kind === 'matview'
}

/*
 * 分组名跟着 Navicat 的叫法走（实拍：PG 的 public 与 Oracle 的 schema 展开后
 * 都是 表 / 视图 / 实体化视图 / 函数 / 查询 / 备份 这六项）。
 *
 * 早先这里写的是「数据表 / 数据视图 / 物化视图」——词义没错，但跟 Navicat
 * 并排放会一眼看出不是同一套东西；「实体化视图」是 Oracle 中文文档的正式译名，
 * Navicat 用的也是它，所以跟着改。
 */
const CAT_LABEL: Record<Cat, string> = {
  table: '表',
  view: '视图',
  matview: '实体化视图',
  function: '函数',
  procedure: '存储过程',
  package: '包',
  sequence: '序列',
  type: '类型',
  trigger: '触发器',
  synonym: '同义词',
  event: '事件',
  mcollection: '集合',
  mview: '视图',
  mfunc: '函数',
  mpipeline: '管道',
  // Elasticsearch：连接下面直接列索引 / 别名 / 数据流（没有"库"这一层）
  esindex: '索引',
  esalias: '别名',
  esstream: '数据流'
}

/**
 * 各家支持哪几类对象。
 *
 * MySQL 8 没有序列，也没有 `CREATE TYPE`（它只有列上内联的 enum / set），所以这两类
 * 节点不生成；达梦没有 `CREATE TYPE … AS ENUM`，但**有**对象类型
 * （`CREATE TYPE t AS OBJECT (…)`，字典在 DBA_TYPES），所以它保留类型节点；
 * Redis 连表都没有，这条路根本不进。多列一个恒为 0 的分类节点只会让人
 * 以为是权限不够，所以按库类型直接不生成。
 */
const CATS_BY_KIND: Record<DbKind, Cat[]> = {
  /*
   * PG 系（含金仓）：物化视图独立成类 —— `CREATE MATERIALIZED VIEW` 是正式对象类型，
   * 归到"数据视图"里会让人以为它是一段查询，而它其实是落了盘的数据。
   */
  postgres: ['table', 'view', 'matview', 'function', 'sequence', 'type', 'trigger'],
  // 金仓兼容 Oracle，有 CREATE SYNONYM（字典表 SYS_SYNONYM），比 PG 多这一类
  kingbase: [
    'table',
    'view',
    'matview',
    'function',
    'sequence',
    'type',
    'trigger',
    'synonym'
  ],
  // 达梦按 Navicat 的顺序：表 / 视图 / 物化视图 / 函数，后面接 APP 额外支持的序列/类型/触发器
  dm: ['table', 'view', 'matview', 'function', 'sequence', 'type', 'trigger'],
  /*
   * MySQL / MariaDB 按 Navicat 的层级：表 / 视图 / 函数 / 事件。
   *
   * Navicat 现场核对过（MariaDB 11.8）：模式节点下就这四项 ——
   * 存储过程和函数一起放在「函数」里（右侧列表用 f/p 图标区分），
   * 触发器不进树（在表设计器的「触发器」页签里管），备份是客户端记录，暂不建节点。
   * 「查询」是本机 SQL 收藏、不是库对象，入口在右侧标签栏的「新建查询」，树上不再单列。
   */
  mysql: ['table', 'view', 'function', 'event'],
  /*
   * MariaDB 从 10.3 起有 SEQUENCE 存储引擎（`CREATE SEQUENCE`），MySQL 8 没有。
   * 所以只有 MariaDB 多这一层，不能按 MYSQL_LIKE 一起给 —— 给 MySQL 摆一个
   * 永远点不开的空节点比不给更糟。
   */
  mariadb: ['table', 'view', 'function', 'event', 'sequence'],
  /*
   * MongoDB 照 Navicat 的层级：库下面 集合 / 视图 / 函数 / 管道。
   *
   * 集合与视图分开（视图是 readOnly 的，Navicat 也单列）；函数是 system.js；
   * 管道是客户端存的聚合管道收藏。**没有「查询」**：MongoDB 里没有 SQL，
   * 一个双击开 SQL 编辑器、敲什么都报"不支持 SQL"的分组比没有更糟 ——
   * 要存"怎么查这个集合"，用管道（等同 Navicat  Mongo 的查询收藏）。
   */
  mongodb: ['mcollection', 'mview', 'mfunc', 'mpipeline'],
  /*
   * SQL Server：`CREATE TYPE` 是正式语句（别名类型 / CLR UDT / 用户定义表类型），
   * 之前注释说"没有独立分类"是错的；同义词（sys.synonyms）和存储过程（sys.procedures）
   * 也是 SSMS 里"可编程性"下的固定几栏。
   */
  mssql: ['table', 'view', 'function', 'procedure', 'sequence', 'type', 'trigger', 'synonym'],
  /*
   * Oracle：按官方 schema 对象层级平铺，不再有「其它对象」容器。
   * 顺序：表 / 视图 / 物化视图 / 函数（含过程）/ 包 / 序列 / 类型 / 触发器 / 同义词。
   * 存储过程并进「函数」（见 oracle.ts 的 routines，FUNCTION + PROCEDURE）。
   */
  oracle: [
    'table',
    'view',
    'matview',
    'function',
    'package',
    'sequence',
    'type',
    'trigger',
    'synonym'
  ],
  redis: [],
  // ES：没有库/模式，连接下面直接列索引；别名与数据流各占一类
  elasticsearch: ['esindex', 'esalias', 'esstream']
}

/**
 * 一个模式下面的三个分类节点：数据表 / 数据视图 / 函数。
 *
 * 为什么一次把表和函数都查了：节点上要显示条数 —— 不查就得先展开才知道有没有东西，
 * 而这两个查询本来都是毫秒级，比多一次点击便宜。结果挂在节点的 `items` 上，
 * 分类展开时不再打库（右键"刷新"把 items 删掉就重查）。
 *
 * 函数查失败不让整个模式打不开：表和视图照常给，函数节点空着就行 ——
 * 某些库的账号确实没有读函数字典的权限。
 */
async function catNodesOf(connId: string, database: string, schema: string): Promise<TreeNode[]> {
  const kind = cfgOf(connId)?.kind ?? 'postgres'
  const cats = CATS_BY_KIND[kind] ?? []
  if (kind === 'mongodb') return mongoCatNodes(connId, database)
  /*
   * Elasticsearch 走自己那套（索引 / 别名 / 数据流三分类）。
   * 漏了这行会出真问题：分类节点右键「刷新」会先 delete node.items 再让
   * catChildrenOf 回来重建，而 catChildrenOf 在 items 缺失时正是回落到
   * catNodesOf 找"同类节点"—— 没有 ES 分支就只能找到关系库那几类，
   * 找不到 esindex，items 被写成 []，刷新完索引就"全没了"。
   */
  if (kind === 'elasticsearch') return esCatNodes(connId)

  const db = database || undefined
  const wantTables = cats.includes('table') || cats.includes('view')
  // 每类都各自兜错：读不到某一类（权限 / 老版本没有字典视图）就让它空着，
  // 不能因为"读不到序列"把整层表也一起打掉
  const [tables, routines, seqs, types, trigs, syns, pkgs, procs, events] =
    await store.withSid(connId, (sid) =>
      Promise.all([
        wantTables ? window.api.db.tables(sid, db, schema) : Promise.resolve([] as TableInfo[]),
        cats.includes('function')
          ? window.api.db.routines(sid, db, schema).catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        cats.includes('sequence')
          ? window.api.db.objects(sid, db, schema, 'sequence').catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        cats.includes('type')
          ? window.api.db.objects(sid, db, schema, 'type').catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        cats.includes('trigger')
          ? window.api.db.objects(sid, db, schema, 'trigger').catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        cats.includes('synonym')
          ? window.api.db.objects(sid, db, schema, 'synonym').catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        cats.includes('package')
          ? window.api.db.objects(sid, db, schema, 'package').catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        // 分类里没有「存储过程」这一栏时（MySQL / MariaDB），它要并进「函数」显示
        cats.includes('procedure') || (cats.includes('function') && !cats.includes('procedure'))
          ? window.api.db.objects(sid, db, schema, 'procedure').catch(() => [] as string[])
          : Promise.resolve([] as string[]),
        cats.includes('event')
          ? window.api.db.objects(sid, db, schema, 'event').catch(() => [] as string[])
          : Promise.resolve([] as string[])
      ])
    )

  const toItem = (t: TableInfo): CatItem => ({ name: t.name, kind: t.kind })
  const nameItems = (list: string[], k: string): CatItem[] => list.map((n) => ({ name: n, kind: k }))

  const out: TreeNode[] = []
  /*
   * 物化视图归类：
   *   达梦有独立的"物化视图"分类 —— 从视图里分出来（对齐 Navicat 的 Materialized Views）；
   *   PG / 金仓没有这个分类 —— 维持原口径，物化视图归到"数据视图"里。
   */
  const splitMv = cats.includes('matview')
  const isViewOf = (k: string) => k === 'view' || (!splitMv && k === 'matview')

  if (cats.includes('table'))
    out.push(
      catNode(
        connId,
        database,
        schema,
        'table',
        tables.filter((t) => !isViewOf(t.kind) && t.kind !== 'matview').map(toItem)
      )
    )
  if (cats.includes('view'))
    out.push(
      catNode(
        connId,
        database,
        schema,
        'view',
        tables.filter((t) => isViewOf(t.kind)).map(toItem)
      )
    )
  if (cats.includes('matview'))
    out.push(
      catNode(
        connId,
        database,
        schema,
        'matview',
        tables.filter((t) => t.kind === 'matview').map(toItem)
      )
    )
  if (cats.includes('function'))
    out.push(
      catNode(connId, database, schema, 'function', [
        ...nameItems(routines, 'function'),
        // 没有独立的「存储过程」栏时，过程并到函数下面，靠 kind 区分图标与双击行为
        ...(cats.includes('procedure') ? [] : nameItems(procs, 'procedure'))
      ])
    )
  // 官方 schema 对象层级：包 → 序列。原先这两类（连同类型/触发器/同义词）收在
  // 「其它对象」容器里，现在全部平铺到模式节点下，构造与双击行为完全复用。
  if (cats.includes('package'))
    out.push(catNode(connId, database, schema, 'package', nameItems(pkgs, 'package')))
  if (cats.includes('sequence'))
    out.push(catNode(connId, database, schema, 'sequence', nameItems(seqs, 'sequence')))
  if (cats.includes('procedure'))
    out.push(catNode(connId, database, schema, 'procedure', nameItems(procs, 'procedure')))
  if (cats.includes('type'))
    out.push(catNode(connId, database, schema, 'type', nameItems(types, 'type')))
  if (cats.includes('trigger'))
    out.push(catNode(connId, database, schema, 'trigger', nameItems(trigs, 'trigger')))
  if (cats.includes('synonym'))
    out.push(catNode(connId, database, schema, 'synonym', nameItems(syns, 'synonym')))
  if (cats.includes('event'))
    out.push(catNode(connId, database, schema, 'event', nameItems(events, 'event')))
  return out
}

/**
 * MongoDB 的库内分类：集合 / 视图 / 函数 / 管道。
 *
 * 和关系库那份 catNodesOf 分开写：这边没有 schema、没有 information_schema，
 * 一次 listCollections 就够（`tables()` 已经把集合和视图一起取回来了，
 * 靠 kind 区分）。函数读 system.js，管道是本机收藏，都不打库。
 */
async function mongoCatNodes(connId: string, database: string): Promise<TreeNode[]> {
  const cats = CATS_BY_KIND.mongodb ?? []
  const list = await store.withSid(connId, (sid) =>
    window.api.db.tables(sid, database, database).catch(() => [] as TableInfo[])
  )
  const cols = list.filter((t) => t.kind !== 'view')
  const views = list.filter((t) => t.kind === 'view')
  const toItem = (t: TableInfo): CatItem => ({ name: t.name, kind: t.kind })

  const out: TreeNode[] = []
  if (cats.includes('mcollection'))
    out.push(catNode(connId, database, '', 'mcollection', cols.map(toItem)))
  if (cats.includes('mview')) out.push(catNode(connId, database, '', 'mview', views.map(toItem)))
  if (cats.includes('mfunc')) {
    const fns = await store.withSid(connId, (sid) =>
      window.api.db.mongoFunctions(sid, database).catch(() => [] as string[])
    )
    out.push(catNode(connId, database, '', 'mfunc', fns.map((n) => ({ name: n, kind: 'function' }))))
  }
  if (cats.includes('mpipeline')) {
    /*
     * 管道是**本机收藏**，不在库里 —— 跟「查询」一样存在配置文件里。
     * schema 位写一个固定标记，查询与管道各占一个命名空间，互不串味。
     */
    const items: CatItem[] = store
      .queriesOf(connId, database, PIPELINE_SCHEMA)
      .map((q) => ({ name: q.name, kind: 'pipeline' }))
    out.push(catNode(connId, database, '', 'mpipeline', items))
  }
  return out
}

/**
 * Elasticsearch 连接下的三个分类节点：索引 / 别名 / 数据流。
 *
 * 索引一次列全（通常几十个），分类展开时直接用缓存的 items，不再打一次库；
 * 别名和数据流从同一个接口拿，失败就各自空着 —— 老集群没有 data stream 端点。
 */
async function esCatNodes(connId: string): Promise<TreeNode[]> {
  const cats = CATS_BY_KIND.elasticsearch ?? []
  const [idx, extra] = await store.withSid(connId, async (sid) => {
    const indices = await window.api.db.esIndices(sid)
    const aliases = await window.api.db.esAliases(sid).catch(() => ({
      aliases: [] as string[],
      dataStreams: [] as string[]
    }))
    return [indices, aliases] as const
  })
  const out: TreeNode[] = []
  if (cats.includes('esindex')) {
    out.push(
      catNode(
        connId,
        '',
        '',
        'esindex',
        idx.map((i) => ({ name: i.name, kind: 'index' }))
      )
    )
  }
  if (cats.includes('esalias')) {
    out.push(
      catNode(
        connId,
        '',
        '',
        'esalias',
        extra.aliases.map((name) => ({ name, kind: 'alias' }))
      )
    )
  }
  if (cats.includes('esstream')) {
    out.push(
      catNode(
        connId,
        '',
        '',
        'esstream',
        extra.dataStreams.map((name) => ({ name, kind: 'stream' }))
      )
    )
  }
  return out
}

function catNode(
  connId: string,
  database: string,
  schema: string,
  cat: Cat,
  items: CatItem[]
): TreeNode {
  return {
    id: `cat:${connId}:${database}:${schema}:${cat}`,
    label: CAT_LABEL[cat],
    type: 'cat',
    cat,
    connId,
    database,
    schema,
    items
  }
}

/**
 * 分类节点下挂具体对象。
 *
 * 表按叶子处理 —— 不在树上再挂一层字段：字段的用处已经挪到编辑器里了
 * （`表.` 和裸敲字段名都能联想，见 SqlEditor 的 structureSource），
 * 树里再钻一层只是把滚动条拉长。要把字段层要回来：去掉 isLeaf，
 * 让 canExpand 认 table、childrenFor 的 table 分支去
 * `window.api.db.columns(...)`（逻辑在 git 历史里）。
 */
async function catChildrenOf(d: TreeNode): Promise<TreeNode[]> {
  if (!d.items) {
    // 没带缓存（比如节点是从旧树里捞出来的），现查一次补上
    const twin = (await catNodesOf(d.connId!, d.database ?? '', d.schema!)).find(
      (n) => n.cat === d.cat
    )
    d.items = twin?.items ?? []
  }
  /*
   * 列到表节点这一层了：顺手把这个模式"哪些表有空间字段"拉一次。
   * 一条 information_schema 查询覆盖整个模式，换来右键菜单能准确决定
   * 要不要摆「地图查看」—— 放在这里是因为它必须发生在用户右键之前，
   * 而展开分类节点是必经动作。失败无所谓，索引只是菜单的装饰。
   */
  if ((d.cat === 'table' || d.cat === 'view') && d.connId) {
    void store.ensureSpatialIndex(d.connId, d.database, d.schema)
  }
  // MongoDB 的集合 / 视图：子项是集合节点（双击进文档视图）
  if (d.cat === 'mcollection' || d.cat === 'mview') {
    return (d.items ?? []).map((it) => collectionNode(d.connId!, d.database!, it.name, it.kind))
  }
  /*
   * Elasticsearch：索引 / 别名 / 数据流三类。
   * 索引双击进 DSL 工作台（带上索引名）；别名 / 数据流是叶子，只是列出来。
   */
  if (d.cat === 'esindex' || d.cat === 'esalias' || d.cat === 'esstream') {
    return (d.items ?? []).map((it) => ({
      id: `es:${d.cat}:${d.connId}:${it.name}`,
      label: it.name,
      type: (d.cat === 'esindex' ? 'esindex' : 'esalias') as 'esindex' | 'esalias',
      connId: d.connId,
      // 数据流本身也是可搜索的索引名，让双击同样能查
      relKind: it.kind,
      // 索引没有下级（字段在设置页看），三类都是叶子；给 undefined 会让虚拟树
      // 把节点当成"还没加载过的可展开节点"，看着像能点开
      isLeaf: true
    }))
  }
  /*
   * MongoDB 的函数（system.js）：只读展示源码。
   * 复用 type=function，靠 relKind 区分 —— 双击时不进 SQL 编辑器，
   * 而是弹一个只读的代码框（服务端从 5.0 起已不再执行这些函数）。
   */
  if (d.cat === 'mfunc') {
    return (d.items ?? []).map((it) => ({
      connId: d.connId,
      database: d.database,
      schema: d.schema,
      id: `mfn:${d.connId}:${d.database}:${it.name}`,
      label: it.name,
      type: 'function' as const,
      relKind: 'mongoFunc',
      isLeaf: true
    }))
  }
  // 聚合管道：节点带收藏 id，双击时按 id 读正文
  if (d.cat === 'mpipeline') {
    const list = store.queriesOf(d.connId!, d.database, PIPELINE_SCHEMA)
    return (d.items ?? []).map((it) => {
      const q = list.find((x) => x.name === it.name)
      return {
        id: `pipe:${d.connId}:${d.database}:${it.name}`,
        label: it.name,
        type: 'pipeline' as const,
        connId: d.connId,
        database: d.database,
        schema: PIPELINE_SCHEMA,
        queryId: q?.id,
        querySql: q?.sql ?? '',
        isLeaf: true
      }
    })
  }
  const base = {
    connId: d.connId,
    database: d.database,
    schema: d.schema,
    isLeaf: true
  }
  return (d.items ?? []).map((it) => {
    if (d.cat === 'function' || d.cat === 'procedure') {
      // MariaDB/MySQL 里过程和函数共用一个分类，靠 item 的 kind 决定双击进哪个编辑器
      const isProc = it.kind === 'procedure'
      return {
        ...base,
        id: `${isProc ? 'proc' : 'fn'}:${d.connId}:${d.database}:${d.schema}:${it.name}`,
        label: it.name,
        type: 'function' as const,
        relKind: it.kind
      }
    }
    // 序列 / 类型 / 触发器：自己一类，双击进属性页而不是看数据
    if (d.cat === 'sequence' || d.cat === 'type' || d.cat === 'trigger') {
      return {
        ...base,
        id: `${d.cat}:${d.connId}:${d.database}:${d.schema}:${it.name}`,
        label: it.name,
        type: d.cat
      }
    }
    // 表和视图都是叶子：字段不往树上挂（理由见 catChildrenOf 上面的注释）
    return {
      ...base,
      id: `tbl:${d.connId}:${d.database}:${d.schema}:${it.name}`,
      label: it.name,
      type: 'table' as const,
      table: it.name,
      relKind: it.kind,
      isLeaf: true
    }
  })
}

/**
 * 字段类型在树上只留一个能扫读的短名。
 *
 * PG 的 `character varying(255)` / `timestamp(6) with time zone` 在 260px 的
 * 侧栏里必然被裁成半截，缩成 varchar / timestamptz 才看得全。
 * 只影响树上这一处显示，库里和属性页还是完整类型名。
 */
const TYPE_SHORT: Array<[RegExp, string]> = [
  [/^character varying/i, 'varchar'],
  [/^character$/i, 'char'],
  [/^timestamp\((.*)\) with time zone/i, 'timestamptz($1)'],
  [/^timestamp\((.*)\) without time zone/i, 'timestamp($1)'],
  [/^timestamp with time zone/i, 'timestamptz'],
  [/^timestamp without time zone/i, 'timestamp'],
  [/^time\((.*)\) with time zone/i, 'timetz($1)'],
  [/^time\((.*)\) without time zone/i, 'time($1)'],
  [/^double precision$/i, 'float8'],
  [/^real$/i, 'float4'],
  [/^integer$/i, 'int4'],
  [/^bigint$/i, 'int8'],
  [/^smallint$/i, 'int2'],
  [/^boolean$/i, 'bool']
]

function shortType(t: string): string {
  for (const [re, to] of TYPE_SHORT) if (re.test(t)) return t.replace(re, to)
  return t
}

/**
 * 表节点下的字段层。
 *
 * 库里有什么列就列什么列，不再按类型/名字筛 —— 主键只是换个图标，不隐藏。
 *
 * 现在**没有调用点**：表已经是叶子（见 catChildrenOf），字段不往树上挂。
 * 留着这段是为了把字段层要回来时不用从头写。
 */
async function columnNodesOf(d: TreeNode): Promise<TreeNode[]> {
  const table = d.table ?? d.label
  const cols = await store.withSid(d.connId, (sid) =>
    window.api.db.columns(sid, d.database, d.schema ?? '', table)
  )
  return cols.map((c) => ({
    id: `col:${d.connId}:${d.database}:${d.schema}:${table}:${c.name}`,
    label: c.name,
    type: 'column' as const,
    connId: d.connId,
    database: d.database,
    schema: d.schema,
    table,
    dataType: shortType(c.dataType),
    fullType: c.dataType,
    primaryKey: c.primaryKey,
    isLeaf: true
  }))
}

async function childrenOfSchema(d: TreeNode): Promise<TreeNode[]> {
  return catNodesOf(d.connId!, d.database ?? '', d.schema!)
}

/**
 * 拉一个节点的子节点，挂到它的 children 上。
 *
 * 以前这里有段 rAF 补丁（等两帧再 resolve，好让 loading 圆环先上屏）——
 * 那是给非虚拟树打的：几百行慢在**建 DOM**，而 el-tree 的 loading 从开始到结束
 * 全在同一个微任务里，中间一帧都没有，圆环永远上不了屏。
 * 换成虚拟树之后建节点不碰 DOM，快的那一下直接出结果，
 * 圆环只挂在真正耗时的查库期间，这套补丁也就不需要了。
 */
async function loadInto(d: TreeNode): Promise<void> {
  if (d.loading) return
  d.loading = true
  try {
    d.children = await childrenFor(d)
    d.loaded = true
  } catch (err) {
    /*
     * 加载失败要让人看得见 —— 但不是在树里塞一行红字：异常长短不一，
     * 一行 28px 放不下，还把后面的连接顶走（见 showLoadError）。
     * 这次失败不算"已经加载好了"：连接断了、权限没开，用户处理完再点一次
     * 天经地义 —— loaded 留 false，下次展开重走这一趟（圆环照样转）。
     */
    showLoadError(d, err)
    d.children = undefined
    d.loaded = false
  } finally {
    d.loading = false
    bump()
    // children 换壳后虚拟树会用旧 defaultExpandedKeys 重置一遍展开态，
    // 这里把最新的集合补回去，否则双击刚展开的节点会被收掉（见 syncTreeExpansion）
    syncTreeExpansion()
  }
  // 这一趟在路上时又被要求重拉（右键刷新）：现在补上
  if (pendingReload.delete(d.id)) void loadInto(d)
}

/** 各层级分别去哪儿要子节点 —— 这一层只做分发 */
function childrenFor(d: TreeNode): Promise<TreeNode[]> {
  switch (d.type) {
    case 'conn':
      return childrenOfConn(d)
    case 'database':
      return childrenOfDatabase(d)
    case 'group':
      return childrenOfGroup(d)
    case 'schema':
      return childrenOfSchema(d)
    case 'cat':
      return catChildrenOf(d)
    /*
     * 表和视图已经是叶子（见 catChildrenOf），这几行只是兜底：
     * 万一哪天 isLeaf 被改回去，字段层再挂上就是。
     */
    default:
      return Promise.resolve([])
  }
}

/* ---------------------------------------------------------------- 交互 */

/** 「查看数据」用的 SQL —— 现在只负责把目标节点转成结构化请求，翻页由 store 接管 */
function viewTarget(): { connId: string; database?: string; schema?: string; table: string } | null {
  const t = ctxMenu.value
  if (!t?.connId) return null
  return { connId: t.connId, database: t.database, schema: t.schema, table: t.label }
}

/* ------------------------------------------- 序列 / 类型 / 触发器 属性页 */

/**
 * 双击这三类节点 → 属性页。
 *
 * 和表不一样：表双击是"看数据"，它们是"改定义"，所以断线时必须先把连接兜上，
 * 否则属性页拿到的是空表单，用户以为对象没属性。
 */
async function openObjectEditor(d: TreeNode): Promise<void> {
  if (!d.connId || !d.schema) return
  if (!store.open[d.connId]) {
    try {
      await ensureOpen(d.connId)
    } catch (err) {
      ElMessage.error(errText(err))
      return
    }
  }
  const cn =
    d.type === 'sequence' ? '序列' : d.type === 'type' ? '类型' : '触发器'
  store.openEditorTab({
    connId: d.connId,
    database: d.database,
    schema: d.schema,
    title: `编辑${cn} · ${d.label}`,
    editor: { form: 'object', objectKind: d.type as 'sequence' | 'type' | 'trigger', name: d.label }
  })
}

/** 右键「编辑属性」：和双击同一个入口 */
function ctxEditObject(): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId || !t.schema) return
  void openObjectEditor({
    id: t.nodeId ?? '',
    label: t.label,
    type: t.type as TreeNode['type'],
    connId: t.connId,
    database: t.database,
    schema: t.schema
  } as TreeNode)
}

/* ------------------------------------------- 视图 / 函数 源码编辑器 */

/**
 * 双击视图 / 函数 → 在主编辑区打开它的定义。
 *
 * 以前这里弹一个 820px 的浮层：定义是几十行的代码，浮层里能看见的不到一半，
 * 还得跟主编辑器抢焦点 —— 同样是写 SQL，主编辑器有补全、有高亮、有拖过的高度、
 * 有调过的字号，浮层里什么都没有。定义本来就该待在写代码的地方。
 *
 * 标签归 store 管（同一对象只开一个），连接掉了 store 自己会补，这里不再兜。
 */
async function openSqlObject(
  d: { connId?: string; database?: string; schema?: string; label: string },
  objectKind: SourceTarget['objectKind']
): Promise<void> {
  const connId = d.connId
  if (!connId) return
  await store.openSourceTab({
    connId,
    database: d.database,
    schema: d.schema ?? '',
    objectKind,
    name: d.label
  })
}

/**
 * 编辑已有视图：打开 Navicat 式的视图设计器（ObjectDialog 的 view 模式），
 * 而不是整段 DDL 的源码编辑器。传 name 让 ObjectDialog 进编辑模式，
 * 它会读回 SHOW CREATE VIEW 并回填「定义 + 高级四项」。
 *
 * 只给关系库；MongoDB / Redis 没有 SQL 视图，不走这里。
 */
function openViewDesigner(d: {
  connId?: string
  database?: string
  schema?: string
  label: string
}): void {
  if (!d.connId) return
  store.openEditorTab({
    connId: d.connId,
    database: d.database,
    schema: d.schema ?? d.database,
    title: `设计视图 · ${d.label}`,
    editor: { form: 'create', mode: 'view', name: d.label }
  })
}

/**
 * 编辑已有实体化视图：进同一套设计器版面，但 mode 用 matview。
 *
 * 不能借「设计视图」那条路：普通视图保存发的是 CREATE OR REPLACE VIEW，
 * 而 PG / Oracle / 达梦都不支持替换实体化视图，语句会直接报语法错。
 */
function openMatviewDesigner(d: {
  connId?: string
  database?: string
  schema?: string
  label: string
}): void {
  if (!d.connId) return
  store.openEditorTab({
    connId: d.connId,
    database: d.database,
    schema: d.schema ?? d.database,
    title: `设计实体化视图 · ${d.label}`,
    editor: { form: 'create', mode: 'matview', name: d.label }
  })
}

/**
 * 编辑已有的函数 / 过程 / 包 / 事件：同样进设计器（Navicat 双击就是设计器）。
 *
 * 以前这里开的是「整段 DDL 的源码编辑器」—— 能改但只有一个大文本框；
 * 换成 ObjectDialog 的 source 模式后，页面结构和 Navicat 一样：
 * 对象（定义 / 计划 / 注释）+ SQL 预览，事件还多一条「定义者 / 状态 / ON COMPLETION」。
 * 传 name 让 ObjectDialog 进编辑模式，它会读回 SHOW CREATE … 回填。
 */
function openSourceDesigner(
  d: { connId?: string; database?: string; schema?: string; label: string },
  mode: 'function' | 'procedure' | 'package' | 'event' | 'type' | 'trigger' | 'synonym'
): void {
  if (!d.connId) return
  const cn =
    mode === 'function'
      ? '函数'
      : mode === 'procedure'
        ? '存储过程'
        : mode === 'package'
          ? '包'
          : mode === 'event'
            ? '事件'
            : mode === 'type'
              ? '类型'
              : mode === 'trigger'
                ? '触发器'
                : '同义词'
  store.openEditorTab({
    connId: d.connId,
    database: d.database,
    schema: d.schema ?? d.database,
    title: `设计${cn} · ${d.label}`,
    editor: { form: 'create', mode, name: d.label }
  })
}

/** 右键菜单那几项：和双击同一个入口 */
function ctxEditSource(objectKind: SourceTarget['objectKind']): void {
  const t = ctxMenu.value
  closeCtx()
  if (!t?.connId) return
  // 视图 / 函数 / 过程 / 包 / 事件都走设计器；触发器没有独立设计器，仍开源码页
  if (objectKind === 'view') {
    // 实体化视图不是视图：保存语句完全不同（先 DROP 再 CREATE）
    if (t.relKind === 'matview') openMatviewDesigner({ ...t, label: t.label })
    else openViewDesigner({ ...t, label: t.label })
    return
  }
  if (
    objectKind === 'function' ||
    objectKind === 'procedure' ||
    objectKind === 'package' ||
    objectKind === 'event' ||
    objectKind === 'type' ||
    objectKind === 'trigger' ||
    objectKind === 'synonym'
  ) {
    openSourceDesigner({ ...t, label: t.label }, objectKind)
    return
  }
  void openSqlObject({ ...t, label: t.label }, objectKind)
}

/** 行内 ▶ / 双击表节点 / 右键「查看数据」，三个入口是同一件事 */
function viewData(d: TreeNode): void {
  if (!d.connId || !d.table) return
  emit('viewData', {
    connId: d.connId,
    database: d.database,
    schema: d.schema,
    table: d.table
  })
}

function ctxViewData(): void {
  const meta = viewTarget()
  closeCtx()
  if (meta) emit('viewData', meta)
}

/** 右键「地图查看」：和「查看数据」同一个目标，进的是另一类标签 */
function ctxViewMap(): void {
  const meta = viewTarget()
  closeCtx()
  if (meta) emit('viewMap', meta)
}

/** Redis 库：把整个库的 key + 值预览拉到右侧 */
/** 库右键「打开数据库」= 展开它（MongoDB 里没有别的"打开"含义） */
function ctxOpenDatabase(): void {
  const t = ctxMenu.value
  closeCtx()
  const node = t ? findNode(t.nodeId) : null
  if (node && !expanded.value.has(node.id)) void toggleExpand(node)
}

function ctxViewDb(): void {
  const t = ctxMenu.value
  closeCtx()
  if (t?.connId) emit('viewDb', { connId: t.connId, database: t.database ?? t.label })
}

function onNodeClick(d: TreeNode): void {
  if (d.type === 'conn') {
    store.activate(d.connId!)
    return
  }
  // 点任何子节点都顺手把对应连接激活 —— 用户点它就是想在这儿操作
  if (d.connId) store.activate(d.connId)
  /*
   * 库 / 模式 / 表 / 字段都带着 database，点它们就把"当前库"切过去。
   * 不切的话，点表后面那个 ▶ 生成的 `select * from 模式.表` 会在**旧的**活跃库上执行，
   * PG 直接报"表不存在"—— 用户明明看着这张表在那儿。
   * 切库本身是幂等的（连接已缓存，只是换 active 指针），不用担心频繁点击。
   *
   * 点的是当前这个库时也要走一趟：switchDatabase 对"已经是这个库"只记标志、
   * 不发语句，树上的当前库高亮靠的就是这个标志（连接自带的库不算）。
   */
  if (d.database) void store.switchDatabase(d.database)
}

async function toggleConnect(connId: string): Promise<void> {
  const cfg = cfgOf(connId)
  if (!cfg) return
  if (store.open[cfg.id]) {
    await store.disconnect(cfg.id)
    collapseConn(cfg.id)
    return
  }
  try {
    await store.connect(cfg)
  } catch (err) {
    ElMessage.error(
      (err as Error).message
        .replace(/^Error invoking remote method '[^']+': /, '')
        .replace(/^Error: /, '')
    )
  }
}

/**
 * 断开之后把这条连接收起来，并丢掉已经抓下来的库 / 模式 / 表。
 *
 * 只收起不丢子树是不够的：树收起来的时候看不出，一展开底下还是断开前
 * 那一刻的快照 —— 库点不动、表点了报「没有会话」，看着像连着，其实是死的。
 * 清掉 children + loaded=false，下次展开重新连、重新列库。
 */
function collapseConn(connId: string): void {
  /*
   * 先摘掉 current 高亮。
   * 虚拟树的 current 也记在 key 上，节点被移出树并不会撤销它；
   * 下次展开重新建出同 key 的节点时会按 key 再命中一遍，
   * 看上去就像"断开了还选着那一行"。
   */
  treeRef.value?.setCurrentKey?.(null)
  /*
   * 兜底：子树里每个节点 id 都带 `:connId:` 这一段（库 / 模式 / 分类 / 表 / 字段），
   * 按段清一遍。节点对象还在时 reloadNode 也会清，但那条路要求 findNode 命中 ——
   * 连接刚被删、树还没重挂的空档里就不一定命中，别让脏记录留下来。
   */
  for (const id of [...expanded.value]) {
    if (id.includes(`:${connId}:`)) expanded.value.delete(id)
  }
  const d = findNode(`conn:${connId}`)
  if (!d) {
    expanded.value.delete(`conn:${connId}`)
    return
  }
  // 复用刷新那条路：它已经把「收起 + 清子节点」做全了
  void reloadNode(d, false)
}

/**
 * 别处断开也要走同一套收尾。
 *
 * 右键菜单那条路自己会叫 collapseConn，可断开还有别的入口：连接对话框里断开、
 * 驱动自己掉线（服务端重启 / SSH 断过）、会话被回收。它们只动 store.open，
 * 树这边毫不知情 —— 快照和展开记录都留在原地，重新连上后同样会看到
 * 「三角朝下、底下空着」。所以这里盯着 open 的 key 集合，掉了谁就收谁。
 */
const openedIds = new Set(Object.keys(store.open))
watch(
  () => Object.keys(store.open),
  (now) => {
    const alive = new Set(now)
    for (const id of openedIds) {
      if (!alive.has(id)) collapseConn(id)
    }
    openedIds.clear()
    for (const id of now) openedIds.add(id)
  }
)

/**
 * 连不上和断开是两回事，但树的收尾一样：都要收起 + 丢旧快照。
 *
 * 连接失败时 open 里从来没有这条 id，上面那个 watch 看不见任何变化 ——
 * 展开态就留在原地，底下还挂着上次成功时的旧数据（角色、库……），
 * 看着像连着，点下去才报「没有会话」。所以 store 在 conn.open 抛错时
 * 发一个信号，这里接住并收掉对应连接。
 */
watch(
  () => store.connFailed,
  (f) => {
    if (f?.id) collapseConn(f.id)
  }
)

/**
 * 手动刷新 / DDL 之后的刷新。
 *
 * 以前是给 el-tree 换个 key 整棵树重挂 —— 那会把所有展开状态一起收掉，
 * 建完一张表就被弹回根部。现在数据在我们手里：清掉子节点、按原来的展开路径
 * 重新拉一遍，位置和展开状态都留着。
 */
function refresh(): void {
  const keep = new Set(expanded.value)
  const walk = (nodes: TreeNode[]): void => {
    for (const n of nodes) {
      n.loaded = false
      n.loading = false
      n.children = undefined
    }
  }
  walk(treeData.value)
  syncRoots()
  bump()
  void restoreExpanded(keep)
}

// 右侧编辑器保存完对象后 bump 一下 treeRevision，这里重挂树让新对象出现。
// 首帧 watch 不立即触发（树本来就是干净的），只在真正 bump 时刷。
watch(
  () => store.treeRevision,
  () => {
    if (store.treeRevision > 0) refresh()
  }
)

/** 按之前展开过的路径逐层重拉；从根往下走，所以父节点天然排在子节点前面 */
async function restoreExpanded(keep: Set<string>): Promise<void> {
  const step = async (nodes: TreeNode[]): Promise<void> => {
    for (const n of nodes) {
      if (!keep.has(n.id) || !canExpand(n)) continue
      expanded.value.add(n.id)
      if (!n.loaded) await loadInto(n)
      if (n.children) await step(n.children)
    }
  }
  await step(treeData.value)
}

function filterNode(value: string, data: TreeNode): boolean {
  if (!value) return true
  return data.label.toLowerCase().includes(value.toLowerCase())
}

/**
 * 过滤：虚拟树会把命中节点的祖先全部展开，所以清空关键字之后要把展开状态
 * 还原成用户自己那一套 —— 否则"搜一下再清掉"会把整棵已加载的树撑开。
 */
function onFilter(): void {
  treeRef.value?.filter(keyword.value)
  if (!keyword.value) treeRef.value?.setExpandedKeys([...expanded.value])
}

/** 分类节点用实心彩色图标：不给颜色就只能靠读字分辨 */
function catIcon(
  cat?: Cat
):
  | 'cat-table'
  | 'cat-view'
  | 'cat-matview'
  | 'cat-function'
  | 'cat-procedure'
  | 'cat-package'
  | 'cat-sequence'
  | 'cat-type'
  | 'cat-trigger'
  | 'cat-synonym'
  | 'cat-event' {
  if (cat === 'view') return 'cat-view'
  if (cat === 'matview') return 'cat-matview'
  if (cat === 'function') return 'cat-function'
  if (cat === 'procedure') return 'cat-procedure'
  if (cat === 'package') return 'cat-package'
  if (cat === 'sequence') return 'cat-sequence'
  if (cat === 'type') return 'cat-type'
  if (cat === 'trigger') return 'cat-trigger'
  if (cat === 'synonym') return 'cat-synonym'
  if (cat === 'event') return 'cat-event'
  return 'cat-table'
}

/** 非连接节点的字形图标（连接节点走 DbBrand 的品牌图，见 brandKind） */
/** 几何类别 → 树上的图标 */
const VEC_ICON = {
  point: 'vec-point',
  line: 'vec-line',
  polygon: 'vec-polygon',
  geom: 'vec-geom'
} as const

function iconKind(
  d: TreeNode
):
  | 'database'
  | 'schema'
  | 'tablespace'
  | 'file'
  | 'user'
  | 'role'
  | 'table'
  | 'view'
  | 'column'
  | 'key'
  | 'sequence'
  | 'type'
  | 'trigger'
  | 'synonym'
  | 'package'
  | 'procedure'
  | 'event'
  | 'vec-point'
  | 'vec-line'
  | 'vec-polygon'
  | 'vec-geom' {
  if (d.type === 'database') return 'database'
  if (d.type === 'group') {
    if (d.group === 'tablespace') return 'tablespace'
    // 文件组和表空间是同一个"存储容器"概念，图标复用以免又多一个形状
    if (d.group === 'filegroup') return 'tablespace'
    if (d.group === 'user') return 'user'
    if (d.group === 'role') return 'role'
    return 'schema'
  }
  if (d.type === 'tablespace') return 'tablespace'
  if (d.type === 'filegroup') return 'tablespace'
  if (d.type === 'file') return 'file'
  if (d.type === 'user') return 'user'
  if (d.type === 'role') return 'role'
  if (d.type === 'schema') return 'schema'
  if (d.type === 'table') {
    if (d.relKind === 'view' || d.relKind === 'matview') return 'view'
    /*
     * 这四类是"按名字列出来"的非表对象（见 ObjectKind）：它们在树上和表同层，
     * 但双击不是看数据（同义词除外），图标要能一眼分开。
     */
    if (d.relKind === 'synonym') return 'synonym'
    if (d.relKind === 'package') return 'package'
    if (d.relKind === 'procedure') return 'procedure'
    if (d.relKind === 'event') return 'event'
    /*
     * 矢量表换成几何图形图标（点 / 线 / 面 / 混合）。
     * 索引还没拉回来时一律当普通表 —— 先画一个"不确定"的图标比画错更糟。
     */
    const vec = store.spatialKindOf(d.connId!, d.database, d.schema, d.label)
    return vec ? VEC_ICON[vec] : 'table'
  }
  /*
   * 函数与存储过程共用一个分类（见 CATS_BY_KIND.mysql），图标靠 relKind 分开：
   * Navicat 右侧列表里也是 f 与 p 两种图标。
   */
  if (d.type === 'function') return d.relKind === 'procedure' ? 'procedure' : 'schema'
  if (d.type === 'collection') return d.relKind === 'view' ? 'view' : 'table'
  // ES 索引 / 别名：索引按表画（可查数据），别名按视图画（只读的指向）
  if (d.type === 'esindex') return 'table'
  if (d.type === 'esalias') return 'view'
  if (d.type === 'column') return d.primaryKey ? 'key' : 'column'
  if (d.type === 'sequence') return 'sequence'
  if (d.type === 'type') return 'type'
  if (d.type === 'trigger') return 'trigger'
  return 'schema'
}

/** 图标的悬停说明：矢量表要说清是哪一类，图标画得再准也不如一句话 */
const VEC_TEXT = { point: '点', line: '线', polygon: '面', geom: '混合几何' } as const

function nodeTitle(d: TreeNode): string {
  if (d.type === 'file') return `${d.path ?? d.label}${d.meta ? ' · ' + d.meta : ''}`
  if (d.type === 'tablespace') return `${d.label}${d.meta ? ' · ' + d.meta : ''}`
  if (d.type === 'column') return `${d.label} · ${d.fullType ?? ''}`
  if (d.type === 'table') {
    // 视图仍然用眼睛图标（是不是视图更要紧），几何类别放在悬停说明里
    const vec = store.spatialKindOf(d.connId!, d.database, d.schema, d.label)
    if (vec) return `${d.label} · 矢量（${VEC_TEXT[vec]}）`
  }
  return d.label
}

/** 连接节点用哪个数据库的品牌图标 */
function brandKind(d: TreeNode): DbKind {
  return cfgOf(d.connId!)?.kind ?? 'postgres'
}

defineExpose({ refresh })
</script>

<template>
  <div class="explorer">
    <div class="head">
      <span class="title">连接</span>
      <div class="acts">
        <button class="ico" title="新建连接" @click="emit('edit', store.blankConnection())">
          <UiIcon name="plus" />
        </button>
      </div>
    </div>

    <div class="search" title="在树上按名字过滤表 / 视图 / 函数，不改变实际列出的范围">
      <el-input
        v-model="keyword"
        size="small"
        placeholder="过滤表名 / 函数…"
        clearable
        @input="onFilter"
      >
        <template #prefix>
          <el-icon><Search /></el-icon>
        </template>
      </el-input>
    </div>

    <div ref="treeWrap" class="tree-wrap">
      <!-- 没连接时整棵树不渲染：el-tree-v2 自带一个"暂无数据"占位，
           会和下面自己写的引导块叠在一起显示两遍。
           虚拟树只渲染可视区那十几行，几百张表也不会一次建出几百个 div -->
      <el-tree-v2
        v-if="store.config.connections.length"
        ref="treeRef"
        :data="treeData"
        :props="{ value: 'id', label: 'label', children: 'children' }"
        :height="treeH"
        :item-size="ROW_H"
        :expand-on-click-node="false"
        :highlight-current="true"
        :filter-method="filterNode"
        :default-expanded-keys="expandedKeys"
        :indent="14"
        @node-click="onNodeClick"
        @node-contextmenu="onNodeContextMenu"
      >
        <template #default="{ data }">
          <div
            class="node"
            @dblclick.stop="onNodeDblClick(data)"
            @contextmenu.prevent.stop="onNodeContextMenu($event, data)"
          >
            <!-- 展开三角：虚拟树自带的那个藏在缩进格里、位置飘，这里自己画一个，
                 跟图标列对齐；叶子节点留一格透明占位，同一层的图标才不会左右错开 -->
            <button
              class="caret"
              :class="{ open: expanded.has(data.id), leaf: !canExpand(data) }"
              tabindex="-1"
              :aria-hidden="!canExpand(data)"
              @mousedown.prevent
              @click.stop="toggleExpand(data)"
              @dblclick.stop
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path
                  d="M6.3 3.7 10.7 8l-4.4 4.3"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </button>

            <!-- 空分组的说明行：不报错、不点开，只告诉用户"这里确实没有" -->
            <template v-if="data.type === 'hint'">
              <span class="label hint-text">{{ data.label }}</span>
            </template>

            <!-- 连接行：品牌图标 + 名称，后面跟一段压暗的连接串。
                 原来是双行（名称 / 连接串）—— 虚拟树整棵只能用同一个行高，
                 两行字塞进 28px 会顶到行边、跟下一行的名字黏在一起；
                 改成单行、连接串自动出省略号，鼠标悬停还能看全 -->
            <template v-else-if="data.type === 'conn'">
              <span v-if="data.loading" class="spin conn-ico" title="正在加载…" />
              <DbBrand
                v-else
                :kind="brandKind(data)"
                :size="16"
                class="conn-ico"
                :class="{ off: !store.open[data.connId!] }"
                :title="store.open[data.connId!] ? '已连接' : '未连接'"
              />
              <span class="conn-name">{{ data.label }}</span>
              <span class="conn-meta" :title="connMeta(data.connId!)">{{ connMeta(data.connId!) }}</span>
            </template>

            <!-- 分类节点：数据表 / 数据视图 / 函数，靠配色区分，右侧带条数 -->
            <template v-else-if="data.type === 'cat'">
              <span v-if="data.loading" class="spin" title="正在加载…" />
              <DbIcon v-else :kind="catIcon(data.cat)" />
              <span class="label cat">{{ data.label }}</span>
              <span class="count" :class="{ zero: !data.items?.length }">{{ data.items?.length ?? 0 }}</span>
            </template>

            <!-- 函数：线条版 ƒ，跟分类的实心块区分"容器 vs 内容" -->
            <template v-else-if="data.type === 'function'">
              <span v-if="data.loading" class="spin" title="正在加载…" />
              <DbIcon v-else kind="function" />
              <span class="label mono">{{ data.label }}</span>
            </template>

            <template v-else>
              <span v-if="data.loading" class="spin" title="正在加载…" />
              <DbIcon v-else :kind="iconKind(data)" />
              <input
                v-if="editing && editing.id === data.id"
                v-focus
                v-model="editing.value"
                class="rename-input"
                spellcheck="false"
                @keydown.enter.prevent="commitRename(data)"
                @keydown.esc.prevent="editing = null"
                @blur="commitRename(data)"
                @click.stop
                @dblclick.stop
              />
              <span
                v-else
                class="label"
                :class="{ mono: data.type === 'column' }"
                :title="nodeTitle(data)"
                >{{ data.label }}</span
              >
              <span
                v-if="data.type === 'column' && data.dataType"
                class="type"
                :title="data.fullType"
                >{{ data.dataType }}</span
              >
              <span v-if="data.type === 'table' && data.relKind === 'view'" class="tag">视图</span>
              <!-- 表空间 / 数据文件的容量：靠右，跟分类节点的条数同一个位置 -->
              <span v-if="data.meta" class="count" :title="data.meta">{{ data.meta }}</span>
            </template>
          </div>
        </template>
      </el-tree-v2>

      <div v-if="!store.config.connections.length" class="empty">
        <p>还没有连接</p>
        <el-button size="small" @click="emit('edit', store.blankConnection())">新建第一条连接</el-button>
        <p class="hint">支持 PostgreSQL / MySQL / 人大金仓 / 达梦 / Redis / MongoDB / Elasticsearch</p>
      </div>
    </div>

    <!-- 连接节点右键菜单：连接开关 / 编辑 / 删除 -->
    <teleport to="body">
      <div
        v-if="ctxMenu"
        ref="ctxEl"
        class="ctx"
        :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
        @click.stop
        @contextmenu.prevent.stop
      >
        <template v-if="ctxMenu.type === 'conn'">
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <!-- 展开任意一层都会自动连上，所以"连接"这一项没有存在意义了；
               断开仍然留着 —— 那是唯一一个"我要主动松手"的动作 -->
          <button v-if="ctxOpen" class="ctx-item" @click="ctxToggleConnect">
            <el-icon><SwitchButton /></el-icon>
            <span>断开连接</span>
          </button>
          <div class="ctx-sep" />
          <!--
            新建查询：连接节点只定连接，库 / 模式跟会话自己的默认值走。
            这条菜单以前刻意不放 —— 右侧工具栏已有入口，两处重复。但两处的意思不一样：
            工具栏那个是"随便开一个查询"，树上是"在这个节点上开一个查询"，
            后者把位置一起定了，不用再回工具栏从三个下拉里挑一遍。
          -->
          <button v-if="!ctxIsRedisConn" class="ctx-item" @click="ctxNewQuery">
            <el-icon><Plus /></el-icon>
            <span>新建查询</span>
          </button>
          <!-- 「运行 SQL 文件」工具栏没有，保留。Redis / ES 不认 SQL，藏掉 -->
          <button v-if="!ctxIsRedisConn && !ctxIsEsConn" class="ctx-item" @click="ctxRunSqlFile">
            <el-icon><Upload /></el-icon>
            <span>运行 SQL 文件…</span>
          </button>
          <button v-if="ctxConnKind === 'oracle'" class="ctx-item" @click="openMonitorConn">
            <el-icon><Tickets /></el-icon>
            <span>会话与锁监控…</span>
          </button>
          <button v-if="ctxConnKind === 'oracle'" class="ctx-item" @click="ctxNewUser">
            <DbIcon kind="user" />
            <span>新建用户</span>
          </button>
          <!--
            MongoDB 不用 CREATE DATABASE 建库：库是"有集合才存在"的，
            走 SQL 建库的表单在这儿只会报错。要新库就在下面「新建集合」时写库名，
            或者先用 mongosh 建好 —— 这里不摆一个点了必失败的入口。
          -->
          <button v-else-if="!ctxIsMongoConn && !ctxIsRedisConn && !ctxIsEsConn" class="ctx-item" @click="ctxNewDatabase">
            <DbIcon kind="database" />
            <span>新建数据库</span>
          </button>
          <!-- ES：索引直接挂在连接下，新建从这里进 -->
          <button v-if="ctxIsEsConn" class="ctx-item" @click="ctxEsNewIndex">
            <DbIcon kind="table" />
            <span>新建索引</span>
          </button>
          <!--
            用户 / 角色 / 表空间列表不入连接右键：左树上已有这三个层级节点
            （各库的分组定义见 LIB_GROUPS），点开即是列表；MongoDB 的用户列表
            仍可从库节点右键进入（见下方 collection / db 的 ctxOpenMongoUsers）。
            这里再挂一遍纯属重复，故整组移除，只留连接本身的操作。
          -->
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxEdit">
            <el-icon><Edit /></el-icon>
            <span>编辑连接</span>
          </button>
          <button class="ctx-item danger" @click="ctxRemove">
            <el-icon><Delete /></el-icon>
            <span>删除连接</span>
          </button>
        </template>

        <!-- 数据库：MySQL 库即模式，表和视图直接从库里建 -->
        <!-- MongoDB 集合：只有"看 / 清 / 删 / 刷"四件事，SQL 那一套在这里没有意义 -->
        <template v-else-if="ctxMenu.type === 'collection'">
          <button class="ctx-item" @click="ctxOpenCollection">
            <el-icon><Grid /></el-icon>
            <span>打开集合</span>
          </button>
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxRenameCollection">
            <el-icon><EditPen /></el-icon>
            <span>重命名</span>
          </button>
          <button class="ctx-item" @click="ctxCopyCollection">
            <el-icon><CopyDocument /></el-icon>
            <span>复制集合</span>
          </button>
          <button class="ctx-item" @click="ctxDesignCollection">
            <el-icon><Grid /></el-icon>
            <span>设计集合（索引）</span>
          </button>

          <!-- 导出 / 导入向导：和关系库表右键那两项同一个排法，作用对象换成集合 -->
          <div class="ctx-sep" />
          <div class="ctx-item sub" :class="{ flip: ctxSubFlip }">
            <el-icon><Download /></el-icon>
            <span>导出集合</span>
            <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
            <div class="ctx ctx-sub">
              <button class="ctx-item" @click="ctxMongoExport('json')">
                <el-icon><Document /></el-icon>
                <span>导出为 JSON</span>
              </button>
              <button class="ctx-item" @click="ctxMongoExport('csv')">
                <el-icon><Grid /></el-icon>
                <span>导出为 CSV</span>
              </button>
            </div>
          </div>
          <div class="ctx-item sub" :class="{ flip: ctxSubFlip }">
            <el-icon><Upload /></el-icon>
            <span>导入集合</span>
            <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
            <div class="ctx ctx-sub">
              <button class="ctx-item" @click="ctxMongoImport('json')">
                <el-icon><Document /></el-icon>
                <span>从 JSON 文件…</span>
              </button>
              <button class="ctx-item" @click="ctxMongoImport('csv')">
                <el-icon><Grid /></el-icon>
                <span>从 CSV 文件…</span>
              </button>
            </div>
          </div>
          <button class="ctx-item" @click="ctxCollectionInfo">
            <el-icon><Tickets /></el-icon>
            <span>集合信息…</span>
          </button>
          <div class="ctx-item sub" :class="{ flip: ctxSubFlip }">
            <el-icon><Setting /></el-icon>
            <span>维护</span>
            <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
            <div class="ctx ctx-sub">
              <button class="ctx-item" @click="ctxMongoMaintain('compact')">
                <span>压缩集合</span>
              </button>
              <button class="ctx-item" @click="ctxMongoMaintain('validate')">
                <span>验证集合</span>
              </button>
              <button class="ctx-item" @click="ctxMongoMaintain('reindex')">
                <span>重建索引</span>
              </button>
            </div>
          </div>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxClearCollection">
            <el-icon><Delete /></el-icon>
            <span>清空集合</span>
          </button>
          <button class="ctx-item danger" @click="ctxDropCollection">
            <el-icon><Delete /></el-icon>
            <span>删除集合</span>
          </button>
        </template>

        <!-- Elasticsearch 索引节点：查 / 设计 / 刷 / 删 -->
        <template v-else-if="ctxMenu.type === 'esindex'">
          <button class="ctx-item" @click="ctxEsOpenWorkbench">
            <el-icon><Search /></el-icon>
            <span>查询文档（DSL）</span>
          </button>
          <button class="ctx-item" @click="ctxEsRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新索引</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxEsDesignIndex">
            <el-icon><Setting /></el-icon>
            <span>编辑索引</span>
          </button>
          <button class="ctx-item danger" @click="ctxEsDeleteIndex">
            <el-icon><Delete /></el-icon>
            <span>删除索引</span>
          </button>
        </template>

        <template v-else-if="ctxMenu.type === 'database'">
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <!-- 新建查询：库节点 = 连接 + 库，落在这个库上写 SQL -->
          <button class="ctx-item" @click="ctxNewQuery">
            <el-icon><Plus /></el-icon>
            <span>新建查询</span>
          </button>

          <!--
            Redis 的库下面只有 key：建模式、建表、改库名、删库这些动作一概不存在，
            所以整块换成 Redis 说得通的两项，而不是留一堆点了报错的按钮。
          -->
          <!--
            MongoDB 的库：能做的只有"看看有哪些集合 / 建一个 / 删库"，
            SQL 那套建表建视图在这里没有对应物，所以整块换掉。
          -->
          <template v-if="ctxIsMongo">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxOpenDatabase">
              <el-icon><Grid /></el-icon>
              <span>打开数据库</span>
            </button>
            <!-- 新建集合只在「集合」分类节点的右键里，库/集合节点这一层不重复 -->
            <!-- 整库导出 / 导入：JSON 一个文件装下所有集合 -->
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxMongoExport('json')">
              <el-icon><Download /></el-icon>
              <span>导出数据库…</span>
            </button>
            <button class="ctx-item" @click="ctxMongoImport('json')">
              <el-icon><Upload /></el-icon>
              <span>导入数据库…</span>
            </button>
            <button class="ctx-item" @click="ctxMongoMaintain('repair')">
              <el-icon><Setting /></el-icon>
              <span>修复数据库</span>
            </button>
            <button class="ctx-item" @click="ctxOpenMongoUsers">
              <DbIcon kind="user" />
              <span>用户列表</span>
            </button>
            <!-- 刷新放在上面那个公共位置，这里不再重复一遍 -->
          </template>

          <template v-else-if="ctxIsRedis">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxViewDb">
              <el-icon><Grid /></el-icon>
              <span>查看键值列表</span>
            </button>
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxCopyName">
              <el-icon><CopyDocument /></el-icon>
              <span>复制名称</span>
            </button>
          </template>

          <template v-else>
            <div class="ctx-sep" />
            <button v-if="ctxCanEditDb" class="ctx-item" @click="ctxEditDatabase">
              <el-icon><Edit /></el-icon>
              <span>编辑数据库…</span>
            </button>
            <!-- MongoDB / Redis 没有 SQL 脚本这一说，其余库与 Navicat 的库右键一致 -->
            <button v-if="ctxIo" class="ctx-item" @click="ctxRunSqlFile">
              <el-icon><Upload /></el-icon>
              <span>运行 SQL 文件…</span>
            </button>
            <button v-if="ctxIo" class="ctx-item" @click="openMonitor">
              <el-icon><Tickets /></el-icon>
              <span>会话与锁监控…</span>
            </button>
            <button v-if="ctxCanNewSchema" class="ctx-item" @click="ctxNewSchema">
              <DbIcon kind="schema" />
              <span>新建模式</span>
            </button>
            <!--
              Oracle 的 schema 是平铺的，没有"用户 / 模式"分组可以挂新建入口；
              建用户就是建模式，所以这一项落在库节点上（Navicat 在工具栏）。
            -->
            <button v-if="ctxNodeKind === 'oracle'" class="ctx-item" @click="ctxNewUser">
              <DbIcon kind="user" />
              <span>新建用户</span>
            </button>
            <!--
              新建表 / 新建视图不放在库节点：它俩已经挂在「表」「视图」分类节点的
              右键菜单里（见 ctxMenu.type === 'cat' 分支），按"在哪个层级建就找哪个
              层级的右键"来，避免同一个动作在库和分类两处各有一份。
            -->

            <!-- 只有 PG 系有扩展机制；MySQL 的 plugin / 达梦的包都不是库级概念 -->
            <button v-if="ctxSupportsExt" class="ctx-item" @click="ctxManageExt">
              <el-icon><Box /></el-icon>
              <span>管理扩展</span>
            </button>

            <!--
              MySQL 的库就是它的模式，所以导出 / 导入落在库节点上（PG 系在模式节点上）。

              「导出数据库」只给两项：只导出结构 / 结构和数据。
              没有「只导出数据」：库级导出的产物是一份 .sql，里面只有 insert 没有建表，
              拿去的库里表不存在时一条都插不进去，留着只是让人导出一份注定失败的文件。
              要单独搬数据，走单表导出的 CSV / 结构和数据。
            -->
            <template v-if="ctxIo">
              <div class="ctx-sep" />
              <div class="ctx-item sub" :class="{ flip: ctxSubFlip }">
                <el-icon><Download /></el-icon>
                <span>导出数据库</span>
                <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
                <div class="ctx ctx-sub">
                  <button class="ctx-item" @click="ctxDump('structure')">
                    <el-icon><Document /></el-icon>
                    <span>只导出结构</span>
                  </button>
                  <button class="ctx-item" @click="ctxDump('both')">
                    <el-icon><Files /></el-icon>
                    <span>结构和数据</span>
                  </button>
                </div>
              </div>
              <button class="ctx-item" @click="ctxImport">
                <el-icon><Upload /></el-icon>
                <span>导入数据库…</span>
              </button>
            </template>

            <div class="ctx-sep" />
            <button v-if="ctxCanRename" class="ctx-item" @click="ctxRename">
              <el-icon><EditPen /></el-icon>
              <span>{{ ctxRenameLabel }}</span>
            </button>
            <div v-else class="ctx-note">该数据库不支持重命名库名</div>
            <button class="ctx-item danger" @click="ctxDropDatabase">
              <el-icon><Delete /></el-icon>
              <span>删除数据库</span>
            </button>
          </template>
        </template>

        <!--
          库级对象：分组 / 表空间 / 数据文件 / 用户 / 角色。
          新增一律挂在各自的分组上（用户分组建用户、表空间分组建表空间、
          角色分组建角色），编辑挂在具体对象节点上 —— 不集中到连接节点去，
          省得"在哪儿建"和"建在哪儿"对不上。
          表空间节点 / 数据文件节点本身仍然只做刷新和复制：挪数据文件、改大小
          各家语法差得远，没有真机验证过的 DDL 不往界面上摆。
        -->
        <template
          v-else-if="
            ctxMenu.type === 'group' ||
            ctxMenu.type === 'tablespace' ||
            ctxMenu.type === 'file' ||
            ctxMenu.type === 'filegroup' ||
            ctxMenu.type === 'user' ||
            ctxMenu.type === 'role'
          "
        >
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <button
            v-if="ctxMenu.type === 'group' && ctxMenu.group === 'schema' && ctxCanNewSchema"
            class="ctx-item"
            @click="ctxNewSchema"
          >
            <DbIcon kind="schema" />
            <span>新建模式</span>
          </button>
          <!-- 新增跟着容器走：用户分组下面建用户，不用先去连接节点绕一圈 -->
          <button v-if="ctxCanNewUser" class="ctx-item" @click="ctxNewUser">
            <DbIcon kind="user" />
            <span>新建用户</span>
          </button>
          <button v-if="ctxCanNewTablespace" class="ctx-item" @click="ctxNewTablespace">
            <DbIcon kind="tablespace" />
            <span>新建表空间</span>
          </button>
          <button v-if="ctxCanNewFilegroup" class="ctx-item" @click="ctxNewFilegroup">
            <DbIcon kind="tablespace" />
            <span>新建文件组</span>
          </button>
          <!-- 新增跟着容器走：角色分组下面建角色，不用先去连接节点绕一圈 -->
          <button
            v-if="ctxMenu.type === 'group' && ctxMenu.group === 'role' && ctxCanNewRole"
            class="ctx-item"
            @click="ctxNewRole"
          >
            <DbIcon kind="role" />
            <span>新建角色</span>
          </button>
          <button v-if="ctxMenu.type === 'role' && ctxCanEditRole" class="ctx-item" @click="ctxEditRole">
            <el-icon><Edit /></el-icon>
            <span>编辑属性</span>
          </button>
          <!-- 编辑挂在具体对象上：改的是"这一个"用户 / 表空间 / 文件组 -->
          <button v-if="ctxCanEditUser" class="ctx-item" @click="ctxEditUser">
            <el-icon><Edit /></el-icon>
            <span>编辑用户…</span>
          </button>
          <button v-if="ctxCanEditTablespace" class="ctx-item" @click="ctxEditTablespace">
            <el-icon><Edit /></el-icon>
            <span>编辑表空间</span>
          </button>
          <button v-if="ctxCanAddFile" class="ctx-item" @click="ctxAddFile">
            <el-icon><Plus /></el-icon>
            <span>添加数据文件</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxCopyName">
            <el-icon><CopyDocument /></el-icon>
            <span>复制名称</span>
          </button>
          <template v-if="ctxCanEditUser || ctxCanEditTablespace || ctxCanAddFile">
            <div class="ctx-sep" />
            <button v-if="ctxCanEditUser" class="ctx-item danger" @click="ctxDropUser">
              <el-icon><Delete /></el-icon>
              <span>删除用户</span>
            </button>
            <button
              v-if="ctxCanEditTablespace"
              class="ctx-item danger"
              @click="ctxDropTablespace"
            >
              <el-icon><Delete /></el-icon>
              <span>删除表空间</span>
            </button>
            <button v-if="ctxCanAddFile" class="ctx-item danger" @click="ctxDropFilegroup">
              <el-icon><Delete /></el-icon>
              <span>删除文件组</span>
            </button>
          </template>
        </template>

        <!-- 模式 -->
        <template v-else-if="ctxMenu.type === 'schema'">
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <!-- 新建查询：模式节点三个都给上，SQL 里的裸表名按这个模式解析 -->
          <button class="ctx-item" @click="ctxNewQuery">
            <el-icon><Plus /></el-icon>
            <span>新建查询</span>
          </button>
          <!--
            新建表 / 新建视图都不放在模式节点：入口在「数据表」「数据视图」分类节点，
            那一层本来就带着当前模式，建出来的对象归属不会含糊；模式上再放一份只是重复。
          -->

          <!-- 导出 / 导入：PG 系和达梦都有独立的模式层，"一个库"就是这里的这个模式 -->
          <template v-if="ctxIo">
            <div class="ctx-sep" />
            <div class="ctx-item sub" :class="{ flip: ctxSubFlip }">
              <el-icon><Download /></el-icon>
              <span>导出数据库</span>
              <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
              <div class="ctx ctx-sub">
                <button class="ctx-item" @click="ctxDump('structure')">
                  <el-icon><Document /></el-icon>
                  <span>只导出结构</span>
                </button>
                <button class="ctx-item" @click="ctxDump('both')">
                  <el-icon><Files /></el-icon>
                  <span>结构和数据</span>
                </button>
              </div>
            </div>
            <button class="ctx-item" @click="ctxImport">
              <el-icon><Upload /></el-icon>
              <span>导入数据库…</span>
            </button>
          </template>

          <div class="ctx-sep" />
          <!--
            Oracle 的 schema 就是 user：这一项才是有内容的编辑（配额 / 服务器权限 /
            默认角色 / 对象权限），「编辑模式」在 Oracle 上只剩个名字。
          -->
          <button v-if="ctxCanEditUser" class="ctx-item" @click="ctxEditUser">
            <el-icon><Edit /></el-icon>
            <span>编辑用户…</span>
          </button>
          <button v-if="ctxCanEditSchema" class="ctx-item" @click="ctxEditSchema">
            <el-icon><Edit /></el-icon>
            <span>编辑模式…</span>
          </button>
          <button class="ctx-item" @click="ctxRename">
            <el-icon><EditPen /></el-icon>
            <span>{{ ctxRenameLabel }}</span>
          </button>
          <button class="ctx-item" @click="ctxCopyName">
            <el-icon><CopyDocument /></el-icon>
            <span>复制名称</span>
          </button>
          <button class="ctx-item danger" @click="ctxDropSchema">
            <el-icon><Delete /></el-icon>
            <span>删除{{ ctxNodeKind === 'oracle' ? '用户' : '模式' }}</span>
          </button>
        </template>

        <!-- 分类节点：数据表 / 数据视图 / 函数 -->
        <template v-else-if="ctxMenu.type === 'cat'">
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <template v-if="ctxMenu.cat === 'table' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewTable">
              <DbIcon kind="table" />
              <span>新建表</span>
            </button>
          </template>
          <!-- MongoDB 的「集合」分类：新建集合就挂在这个库下 -->
          <template v-else-if="ctxMenu.cat === 'mcollection'">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewCollection">
              <DbIcon kind="table" />
              <span>新建集合</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'mpipeline'">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewPipeline">
              <el-icon><Plus /></el-icon>
              <span>新建管道</span>
            </button>
          </template>
          <!-- ES 的「索引」分类：新建索引从这里进 -->
          <template v-else-if="ctxMenu.cat === 'esindex'">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxEsNewIndex">
              <DbIcon kind="table" />
              <span>新建索引</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'view' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewView">
              <DbIcon kind="view" />
              <span>新建视图</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'matview' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewMatview">
              <DbIcon kind="view" />
              <span>新建实体化视图</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'function' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewFunction">
              <DbIcon kind="function" />
              <span>新建函数</span>
            </button>
            <!--
              MySQL / MariaDB 的「函数」分类里同时装着函数和存储过程（Navicat 也是这样，
              它的「新建函数」向导第一步就是选「过程 / 函数」）。这里拆成两个入口，
              省掉那一步向导。
            -->
            <button
              v-if="ctxConnKind === 'mysql' || ctxConnKind === 'mariadb'"
              class="ctx-item"
              @click="ctxNewSource('procedure')"
            >
              <DbIcon kind="procedure" />
              <span>新建存储过程</span>
            </button>
          </template>
          <!-- 定义即 DDL 的三类：后端 saveObjectSource 支持新建，前端开 SQL 定义表单 -->
          <template v-else-if="ctxMenu.cat === 'package' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewSource('package')">
              <DbIcon kind="package" />
              <span>新建包</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'procedure' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewSource('procedure')">
              <DbIcon kind="procedure" />
              <span>新建存储过程</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'event' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewSource('event')">
              <DbIcon kind="event" />
              <span>新建事件</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'sequence' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewObject('sequence')">
              <DbIcon kind="sequence" />
              <span>新建序列</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'type' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <!-- Oracle 的类型是对象类型，属性表单（枚举 / 复合 / 域）对不上，走整段 DDL -->
            <button
              class="ctx-item"
              @click="ctxConnKind === 'oracle' ? ctxNewSource('type') : ctxNewObject('type')"
            >
              <DbIcon kind="type" />
              <span>新建类型</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'trigger' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <!-- Oracle 的触发器体是 PL/SQL 块，DDL 里写比表单拼更准（WHEN 子句、DECLARE 段） -->
            <button
              class="ctx-item"
              @click="ctxConnKind === 'oracle' ? ctxNewSource('trigger') : ctxNewObject('trigger')"
            >
              <DbIcon kind="trigger" />
              <span>新建触发器</span>
            </button>
          </template>
          <template v-else-if="ctxMenu.cat === 'synonym' && ctxCatCanCreate">
            <div class="ctx-sep" />
            <button class="ctx-item" @click="ctxNewSource('synonym')">
              <DbIcon kind="synonym" />
              <span>新建同义词</span>
            </button>
          </template>
        </template>

        <!-- 聚合管道：打开 / 改名 / 删掉，本机收藏不连库 -->
        <template v-else-if="ctxMenu.type === 'pipeline'">
          <button class="ctx-item" @click="ctxOpenPipeline">
            <el-icon><Grid /></el-icon>
            <span>打开管道</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxRename">
            <el-icon><EditPen /></el-icon>
            <span>重命名</span>
          </button>
          <button class="ctx-item" @click="ctxCopyName">
            <el-icon><CopyDocument /></el-icon>
            <span>复制名称</span>
          </button>
          <button class="ctx-item danger" @click="ctxDropQuery">
            <el-icon><Delete /></el-icon>
            <span>删除管道</span>
          </button>
        </template>

        <!-- 函数 -->
        <!-- 序列 / 类型 / 触发器：右键也能进属性页（双击是主入口，右键是备用） -->
        <template
          v-else-if="
            ctxMenu.type === 'sequence' || ctxMenu.type === 'type' || ctxMenu.type === 'trigger'
          "
        >
          <!--
            Oracle 的类型 / 触发器没有属性表单可填：类型读 DBA_TYPES，触发器要挂在表上、
            体是 PL/SQL 块，直接给整段 DDL 更准。序列仍走属性页（Oracle 序列是纯参数）。
          -->
          <button
            v-if="ctxConnKind === 'oracle' && ctxMenu.type !== 'sequence'"
            class="ctx-item"
            @click="ctxEditSource(ctxMenu.type === 'trigger' ? 'trigger' : 'type')"
          >
            <DbIcon :kind="ctxObjIcon" />
            <span>编辑定义</span>
          </button>
          <button v-else class="ctx-item" @click="ctxEditObject">
            <DbIcon :kind="ctxObjIcon" />
            <span>编辑属性</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <button class="ctx-item" @click="ctxCopyName">
            <el-icon><CopyDocument /></el-icon>
            <span>复制名称</span>
          </button>
          <button
            v-if="ctxCanDropObj && ctxMenu.type"
            class="ctx-item danger"
            @click="ctxDropObject(ctxMenu.type as ObjectKind)"
          >
            <el-icon><Delete /></el-icon>
            <span>删除{{ OBJECT_LABEL[ctxMenu.type as ObjectKind] }}</span>
          </button>
        </template>

        <template v-else-if="ctxMenu.type === 'function'">
          <button
            v-if="ctxMenu.relKind === 'mongoFunc'"
            class="ctx-item"
            @click="ctxEditMongoFunction"
          >
            <DbIcon kind="function" />
            <span>查看函数源码</span>
          </button>
          <button v-else class="ctx-item" @click="ctxEditSource('function')">
            <DbIcon kind="function" />
            <span>编辑函数定义</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <button class="ctx-item" @click="ctxCopyName">
            <el-icon><CopyDocument /></el-icon>
            <span>复制名称</span>
          </button>
          <button
            v-if="ctxCanDropObj && ctxMenu.relKind !== 'mongoFunc'"
            class="ctx-item danger"
            @click="ctxDropObject('function')"
          >
            <el-icon><Delete /></el-icon>
            <span>删除函数</span>
          </button>
        </template>

        <!-- 包 / 存储过程 / 事件：定义就是整段 SQL，还有删除入口（Navicat 同样有） -->
        <template v-else-if="ctxSourceKind">
          <button class="ctx-item" @click="ctxEditSource(ctxSourceKind)">
            <DbIcon :kind="ctxSourceKind || 'procedure'" />
            <span>编辑定义</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
          <button class="ctx-item" @click="ctxCopyName">
            <el-icon><CopyDocument /></el-icon>
            <span>复制名称</span>
          </button>
          <button
            v-if="ctxCanDropObj"
            class="ctx-item danger"
            @click="ctxDropObject(ctxSourceKind)"
          >
            <el-icon><Delete /></el-icon>
            <span>删除{{ OBJECT_LABEL[ctxSourceKind] }}</span>
          </button>
        </template>

        <!-- 表 / 视图：菜单顺序照 Navicat 的排法（打开 → 设计 → 新建/复制 → 清空/截断 → 删除
             → 导入导出向导 → 转储 SQL → 重命名 → 刷新）。Navicat 那两项没跟：
             · 「数据字典」—— 行数 / 大小 / 列清单在状态栏和「设计表」里都有；
             · 「维护」—— VACUUM / ANALYZE / OPTIMIZE 这类一次性运维语句，按需在查询标签里跑，
               常驻在每张表的右键里只会让人误点（而且各家语法还不一样）。 -->
        <template v-else>
          <button class="ctx-item" @click="ctxViewData">
            <el-icon><View /></el-icon>
            <span>{{ ctxIsView ? (ctxIsMatview ? '打开实体化视图' : '打开视图') : '打开表' }}</span>
          </button>
          <!-- 有矢量数据才给这一项：没有 geometry 列的表点进去只能看到一句"没有空间字段" -->
          <button v-if="ctxHasSpatial" class="ctx-item" @click="ctxViewMap">
            <el-icon><MapLocation /></el-icon>
            <span>地图查看</span>
          </button>
          <button v-if="ctxHasSpatial" class="ctx-item" @click="openSpatial">
            <el-icon><MapLocation /></el-icon>
            <span>空间工具…</span>
          </button>
          <button v-if="ctxIsView" class="ctx-item" @click="ctxEditSource('view')">
            <DbIcon kind="view" />
            <span>{{ ctxMenu.relKind === 'matview' ? '设计实体化视图' : '设计视图' }}</span>
          </button>
          <button v-if="ctxCanRefreshMv" class="ctx-item" @click="ctxRefreshMatview">
            <el-icon><Refresh /></el-icon>
            <span>刷新实体化视图</span>
          </button>
          <!-- 这里不能用 v-else-if 挂在上面那个「刷新」上：中间隔着实体化视图的项，
               v-if / v-else-if 的链会断，视图节点就会跟着冒出「设计表」。 -->
          <button v-if="!ctxIsView && !ctxNonTable" class="ctx-item" @click="ctxEditTable">
            <DbIcon kind="table" />
            <span>设计表</span>
          </button>

          <!-- 新建表在「数据表」分类节点的右键里，具体表节点不再重复挂一份 -->
          <div v-if="ctxCanCopyTable" class="ctx-item sub" :class="{ flip: ctxSubFlip }">
            <el-icon><CopyDocument /></el-icon>
            <span>复制表</span>
            <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
            <div class="ctx ctx-sub">
              <button class="ctx-item" @click="ctxCopyTable(true)">
                <el-icon><Files /></el-icon>
                <span>结构和数据</span>
              </button>
              <button class="ctx-item" @click="ctxCopyTable(false)">
                <el-icon><Document /></el-icon>
                <span>仅结构</span>
              </button>
            </div>
          </div>
          <!-- 视图 / 实体化视图没有「清空」「截断」—— 它们的内容由定义决定，
               要改数据就改定义再刷新，给个清空按钮只会把人引到错误的方向。 -->
          <button v-if="!ctxNonTable && !ctxIsView" class="ctx-item" @click="ctxClearTable">
            <el-icon><Brush /></el-icon>
            <span>清空表</span>
          </button>
          <button v-if="!ctxNonTable && !ctxIsView" class="ctx-item" @click="ctxTruncate">
            <el-icon><Brush /></el-icon>
            <span>截断表</span>
          </button>
          <button v-if="!ctxNonTable" class="ctx-item danger" @click="ctxDropTable">
            <el-icon><Delete /></el-icon>
            <span>{{ ctxIsMatview ? '删除实体化视图' : ctxIsView ? '删除视图' : '删除表' }}</span>
          </button>

          <!-- 单表导入 / 导出向导：和库级那两套并列，作用对象换成眼前这张表 -->
          <template v-if="ctxTable">
            <div class="ctx-sep" />
            <div v-if="!ctxTable.view" class="ctx-item sub" :class="{ flip: ctxSubFlip }">
              <el-icon><Upload /></el-icon>
              <span>导入向导</span>
              <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
              <div class="ctx ctx-sub">
                <button class="ctx-item" @click="ctxImportTable('sql')">
                  <el-icon><Document /></el-icon>
                  <span>从 SQL 文件…</span>
                </button>
                <button class="ctx-item" @click="ctxImportTable('csv')">
                  <el-icon><Grid /></el-icon>
                  <span>从 CSV 文件…</span>
                </button>
                <button class="ctx-item" @click="ctxImportTable('xlsx')">
                  <el-icon><Tickets /></el-icon>
                  <span>从 Excel 文件…</span>
                </button>
                <button v-if="ctxVector" class="ctx-item" @click="ctxImportTable('shp')">
                  <el-icon><MapLocation /></el-icon>
                  <span>从 Shapefile…</span>
                </button>
              </div>
            </div>
            <div class="ctx-item sub" :class="{ flip: ctxSubFlip }">
              <el-icon><Download /></el-icon>
              <span>导出向导</span>
              <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
              <div class="ctx ctx-sub">
                <button class="ctx-item" @click="ctxExportTable('csv')">
                  <el-icon><Grid /></el-icon>
                  <span>导出为 CSV</span>
                </button>
                <button class="ctx-item" @click="ctxExportTable('xlsx')">
                  <el-icon><Tickets /></el-icon>
                  <span>导出为 Excel</span>
                </button>
                <!-- 没有几何列的表不给这一项：点进去只会得到一句"没有几何列" -->
                <button v-if="ctxVector" class="ctx-item" @click="ctxExportTable('shp')">
                  <el-icon><MapLocation /></el-icon>
                  <span>导出为 Shapefile</span>
                </button>
              </div>
            </div>
            <div class="ctx-sep" />
            <!-- 转储 SQL 文件：Navicat 就是这三档，落到 .sql 文件 -->
            <div class="ctx-item sub" :class="{ flip: ctxSubFlip }">
              <el-icon><Document /></el-icon>
              <span>转储 SQL 文件</span>
              <UiIcon class="ctx-arrow" name="caret-right" :size="14" />
              <div class="ctx ctx-sub">
                <button class="ctx-item" @click="ctxExportTable('sql', 'both')">
                  <el-icon><Files /></el-icon>
                  <span>结构和数据…</span>
                </button>
                <button class="ctx-item" @click="ctxExportTable('sql', 'structure')">
                  <el-icon><Document /></el-icon>
                  <span>仅结构…</span>
                </button>
                <button class="ctx-item" @click="ctxExportTable('sql', 'data')">
                  <el-icon><Tickets /></el-icon>
                  <span>仅数据…</span>
                </button>
              </div>
            </div>
          </template>

          <div class="ctx-sep" />
          <button v-if="ctxCanRename" class="ctx-item" @click="ctxRename">
            <el-icon><EditPen /></el-icon>
            <span>{{ ctxRenameLabel }}</span>
          </button>
          <button class="ctx-item" @click="ctxCopyName">
            <el-icon><CopyDocument /></el-icon>
            <span>复制名称</span>
          </button>
          <div class="ctx-sep" />
          <button class="ctx-item" @click="ctxRefresh">
            <el-icon><Refresh /></el-icon>
            <span>刷新</span>
          </button>
        </template>
      </div>
    </teleport>

    <!-- MongoDB 的函数：只读源码 -->
    <el-dialog v-model="mfnOpen" :title="`函数 ${mfn?.name ?? ''}`" width="720px" top="8vh">
      <div v-if="mfnLoading" class="mfn-loading">正在读取源码…</div>
      <pre v-else class="mfn-code">{{ mfn?.code }}</pre>
      <p class="mfn-note">
        MongoDB 5.0 起服务端不再执行 system.js 里的函数，这里只作查看 —— 调用这些函数会报错
      </p>
    </el-dialog>

    <!-- 集合信息：文档数 / 平均大小 / 存储 / 索引（表 / 视图的「数据字典…」已撤掉） -->
    <TableInfoDialog
      v-model="infoOpen"
      :conn-id="infoTarget?.connId"
      :database="infoTarget?.database"
      :schema="infoTarget?.schema"
      :name="infoTarget?.name"
      mongo
    />

    <!-- 导出格式：SQL 还是 dump 归档（只在库 / 模式级导出时弹） -->
    <ExportFormatDialog
      v-model="fmtOpen"
      :target="fmtTarget"
      :mode="fmtMode"
      @submit="settleFormat($event)"
      @closed="settleFormat(null)"
    />

    <!-- 表维护 / 库内查找这类"跑一条语句出一张表"的结果 -->
    <QueryResultDialog v-model="qrOpen" :title="qrTitle" :result="qrResult" />
    <MonitorDialog
      v-model="monOpen"
      :conn-id="monTarget?.connId ?? ''"
      :database="monTarget?.database"
      :schema="monTarget?.schema ?? ''"
      :label="monTarget?.label ?? ''"
    />
    <SpatialDialog
      v-model="spatialOpen"
      :conn-id="spatialTarget?.connId ?? ''"
      :database="spatialTarget?.database"
      :schema="spatialTarget?.schema ?? ''"
      :table="spatialTarget?.table ?? ''"
    />
  </div>
</template>

<style scoped>
.mfn-loading {
  padding: 16px 4px;
  color: var(--text-faint);
  font-size: 12px;
}
.mfn-code {
  max-height: 52vh;
  overflow: auto;
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-sub, rgba(0, 0, 0, 0.03));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
}
.mfn-note {
  margin: 10px 0 0;
  font-size: 11.5px;
  color: var(--text-faint);
}
.explorer {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-panel);
  border-right: 1px solid var(--border);
}

.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 10px 8px 14px;
}
.title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--text-faint);
  text-transform: uppercase;
}
.acts {
  display: flex;
  gap: 2px;
}
/* 图标按钮：22×22 的方框里放一个 16 单位的图标。
   之前这里直接写全角「＋」和「⟳」两个字 —— 字形自带左右边距不一样宽，
   用 line-height 居中永远是歪的；而且它们是字体渲染，小字号下笔画带灰边。
   改成 grid 居中 + SVG，横向纵向都是严格的 (22-16)/2 = 3px。 */
.ico {
  width: 22px;
  height: 22px;
  padding: 0;
  display: grid;
  place-items: center;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
}
.ico:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.search {
  padding: 0 10px 8px;
}
.search :deep(.el-input) {
  width: 100%;
}

.tree-wrap {
  flex: 1;
  min-height: 0;
  padding: 4px 0 6px;
  /* 滚动交给虚拟列表自己（它得知道视口高度才能算渲染哪几行），
     外层再出一个滚动条就是两条 */
  overflow: hidden;
}

/*
 * 展开三角：自己画。
 * 虚拟树自带的那个和缩进挤在同一格里，宽度和对齐都跟着它的实现走；
 * 自己画的话，跟图标列是同一条竖线，叶子留一格透明占位，同层图标不会错位。
 */
.caret {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  transition: transform 0.12s ease, color 0.12s;
}
.caret.open {
  transform: rotate(90deg);
}
.caret.leaf {
  /* 占位不占眼：叶子节点这一格看不见，但空间还在 */
  visibility: hidden;
  pointer-events: none;
}
.caret:hover {
  color: var(--text);
}
/*
 * 行内按钮（展开三角、右上角新建连接）点完会留下系统强调色的焦点框：
 * 14px 的三角外面套一圈绿框，里面的细箭头被压在框里，看着像"图标变成一个方块、
 * 向下的箭头没了"。这两个按钮都不走键盘焦点（三角 tabindex=-1，新建连接是鼠标动作），
 * 直接关掉焦点框；三角另外在 mousedown 上阻止了默认聚焦，双保险。
 */
.caret:focus,
.caret:focus-visible,
.ico:focus,
.ico:focus-visible {
  outline: none;
}

.node {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  min-height: 30px;
  font-size: 12.5px;
  color: var(--text);
}

/*
 * 节点正在拉子节点（展开慢的时候）：把图标换成转圈。
 * Element Plus 自己会在内容前面塞一个 loading 图标，但那儿是缩进格，脱离图标列看着
 * 像飘在文字左边；这里统一放到图标那一格，位置和停下来的图标完全对齐。
 * 占位 16px = 13px 环 + 左右各 1.5px，跟 DbIcon 的 16px 网格一致，切换时不跳动。
 */
.spin {
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  margin: 0 1.5px;
  border-radius: 50%;
  border: 1.5px solid color-mix(in srgb, var(--text) 22%, transparent);
  border-top-color: var(--accent);
  animation: node-spin 0.7s linear infinite;
}
@keyframes node-spin {
  to {
    transform: rotate(360deg);
  }
}
/* 上面那个自己画的转圈已经顶替了它的位置，别再并排多一个 */
:deep(.el-tree-node__loading-icon) {
  display: none;
}
/* 连接图标本身就是状态：已连接是品牌色，未连接是灰底白图形 */
.conn-ico {
  flex: 0 0 auto;
  transition: opacity 0.15s, filter 0.15s;
}
/* 未连接不再靠 opacity 压暗 —— 灰 ⇄ 彩的切换已经收在 DbBrand 的 .off 里：
   这儿再压一层会把灰底板和白图形一起推向侧栏底色，又回到"灰底浅灰图形"。 */
/* 连接行：名称 + 连接串挤在同一行（行高被虚拟树钉死，见 ROW_H）。
   两段都能缩，窄侧栏下先牺牲连接串 —— 名字才是用来认它的 */
.conn-name {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 12.5px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conn-meta {
  /* 基准宽度给 0：先让连接串吃剩下的地方，名字保持自己的宽度。
     两者都按 auto 分配的话，长连接串会把名字挤成一个字 —— 而名字才是用来认它的 */
  flex: 1 1 0;
  min-width: 0;
  font-size: 10.5px;
  color: var(--text-faint);
  font-family: var(--font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.label {
  /* flex 子项的 min-width 默认是 auto：不显式压成 0，长名字会撑破侧栏，
     省略号永远不会出现（表格表头踩过同一个坑） */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.label.mono {
  font-family: var(--font-mono);
  font-size: 12px;
}
/* 分类节点（数据表 / 数据视图 / 函数）：图标淡一点，标题加粗一点，
   跟下面真正的表名拉开层级，不然三类混在一起看不出谁是容器 */
.label.cat {
  color: var(--text);
  font-weight: 600;
}
/* 条数靠右贴边，0 的时候压暗 —— 一眼看出"这个模式里没有视图" */
.count {
  margin-left: auto;
  padding-left: 6px;
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.count.zero {
  opacity: 0.45;
}
/* 行内改名输入框：占住 label 的位置，高度跟节点行对齐 */
.rename-input {
  flex: 1;
  min-width: 0;
  height: 22px;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--accent);
  background: var(--bg);
  color: var(--text);
  font-family: inherit;
  font-size: 12.5px;
  outline: none;
}
.type {
  /* 类型名可以被压缩：宁可自己出省略号，也别被容器裁成半个字母 */
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-faint);
  font-size: 11px;
  font-family: var(--font-mono);
  opacity: 0.8;
}
.tag {
  flex: 0 0 auto;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--bg-active);
  color: var(--text-dim);
  font-size: 10px;
  line-height: 14px;
}

/* ------------------------------------------------------------ 右键菜单 */
.ctx {
  position: fixed;
  z-index: 4000;
  min-width: 172px;
  padding: 5px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
}
.ctx-sep {
  height: 1px;
  margin: 4px 6px;
  /* 不能用 --border：深色下它和 --bg-elev 只差两三阶，分隔线等于看不见 */
  background: color-mix(in srgb, var(--text) 14%, transparent);
}
.ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}
.ctx-item .el-icon {
  font-size: var(--icon-sm);
  flex: none;
  color: var(--icon-muted);
}
/*
 * 跟树上是同一个字形（DbIcon 的线条版），但颜色必须回到菜单这一档灰。
 *
 * DbIcon 自己的 scoped 默认色是 --text-dim，进菜单后一律抬到 --icon-muted，
 * hover 再点成强调色 —— 不这么做的话，同一份菜单里 Element 图标和 DbIcon
 * 会是两个深度不同的灰，看着像两套图标硬拼在一起。
 */
.ctx-item .db-icon {
  flex: none;
  color: var(--icon-muted);
}
.ctx-item:hover {
  background: var(--bg-active);
}
/*
 * 只用直接子元素（>）匹配图标：.ctx-item.sub 里面还套着一整份子菜单，
 * 写成后代选择器的话，鼠标停在「导出数据库」上会让子菜单三项的图标
 * 跟着一起变成强调色 —— 看起来像三项都被悬停选中了。
 */
.ctx-item:hover > .el-icon,
.ctx-item:hover > .db-icon {
  color: var(--accent);
}
.ctx-item.danger {
  color: var(--danger);
}
.ctx-item.danger:hover {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
}
.ctx-item.danger > .el-icon,
.ctx-item.danger > .db-icon {
  color: var(--danger);
}
/* 不支持重命名时的说明行（MySQL 改不了库名这类） */
.ctx-note {
  padding: 7px 10px;
  max-width: 210px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-faint);
  white-space: normal;
}

/*
 * 二级菜单（导出数据库 → 只导出结构 / 结构和数据；导出表 → 三项 + CSV / Shapefile）。
 *
 * 不用 hover 才渲染的方式，而是常驻 DOM、靠 CSS 显隐：挂上去的瞬间就要能量到高度，
 * 否则鼠标移到父项、子菜单刚出现的那一帧会闪一下。
 */
.ctx-item.sub {
  position: relative;
}
.ctx-arrow {
  margin-left: auto;
  /* 以前是字符「›」：11px 字号下笔画粗细跟着字体走，和旁边 1.5 描边的
     el-icon 拼在一起像两种东西；而且字符的视觉中心比几何中心高一点，
     四个菜单项里箭头会各自轻微跳一下。换成和树上展开三角同源的 svg。 */
  /* 别用 padding 拉开与文字的间距：全局 box-sizing:border-box，
     给 14px 宽的 svg 加 padding 会把内容盒挤成 4px，整个箭头缩成一个小点。
     父级 .ctx-item 本来就是 flex + gap:8，间距交给 gap */
  flex: 0 0 auto;
  /* 用 dim 而不是 faint：1.6 细描边的小箭头在 --text-faint（#5d697c）
     下几乎沉进菜单底色，字符「›」因为笔画更粗反而看得见 —— 换图形就得
     补一档亮度，菜单里其它 el-icon 也是这个色阶 */
  color: var(--text-dim);
}
.ctx-sub {
  position: absolute;
  top: -6px;
  left: 100%;
  margin-left: 2px;
  min-width: 148px;
  display: none;
  z-index: 4001;
}
.ctx-item.sub:hover > .ctx-sub {
  display: block;
}
/* 贴着窗口右边：往左翻，别把三项甩到屏幕外 */
.ctx-item.sub.flip > .ctx-sub {
  left: auto;
  right: 100%;
  margin-left: 0;
  margin-right: 2px;
}

.hint-text {
  color: var(--text-faint);
  font-size: 11.5px;
  font-style: italic;
}

.empty {
  padding: 26px 18px;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}
.empty p {
  margin: 0 0 10px;
}
.empty .hint {
  margin-top: 12px;
  font-size: 11px;
  opacity: 0.7;
}

/* el-tree 默认节点的行高和 hover 背景跟这套主题不搭，覆盖掉 */
:deep(.el-tree) {
  background: transparent;
  --el-tree-node-hover-bg-color: var(--bg-hover);
  --el-tree-text-color: var(--text);
  color: var(--text);
}
:deep(.el-tree-node__content) {
  /* 高度由虚拟树的 item-size 以内联样式给（固定值），这里只管横向留白 */
  border-radius: var(--radius-sm);
  margin: 0 6px;
  padding-right: 6px;
}
/* 选中态对齐 ThShell：淡青底 + 左侧 2px 竖条 */
:deep(.el-tree-node.is-current > .el-tree-node__content) {
  background: var(--accent-soft);
  position: relative;
}
:deep(.el-tree-node.is-current > .el-tree-node__content)::before {
  content: '';
  position: absolute;
  left: 0;
  top: 6px;
  bottom: 6px;
  width: 2px;
  border-radius: 2px;
  background: var(--accent);
}
/* 虚拟树自带的那个三角不用：位置在缩进格里，和图标列差一截，而且它的
   展开态由内部 Set 管、跟我们自己的展开集合不对应。行内的 .caret 顶替它 */
:deep(.el-tree-node__expand-icon) {
  display: none;
}
/* 节点行本身也不要焦点框：选中态由 is-current 的背景 + 左侧竖条表达 */
:deep(.el-tree-node__content:focus),
:deep(.el-tree-node__content:focus-visible) {
  outline: none;
}
</style>
