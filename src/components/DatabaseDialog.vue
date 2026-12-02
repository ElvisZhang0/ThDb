<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument, DocumentChecked, FolderAdd, Loading } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import {
  type AlterDatabaseInput,
  type CreateDatabaseInput,
  type DatabaseInfo,
  type DatabaseOptions,
  type DbKind,
  type ExtensionItem,
  type ExtensionList
} from '../../electron/types'
import { isMysqlLike } from '../../electron/types'

/**
 * 新建数据库。
 *
 * 为什么不复用 ObjectDialog：建库是唯一一个"字段随数据库种类整体换一套"的对话框 ——
 * PG 系要所有者 / 模板 / 编码 / 排序规则 / 字符分类 / 表空间 / 连接上限，
 * MySQL 只要字符集 / 排序规则，SQL Server 还要文件组 / 文件 / 恢复模式，
 * 达梦压根不能建库。塞进同一个组件的后果是里面全是 v-if，两边都不好读。
 *
 * 三个库的页签集合按 Navicat 17 逐页实拍对齐，不是套模板：
 *   PostgreSQL / 金仓：常规 / 扩展 / 注释 / SQL 预览（更改·DDL 两页）
 *   MySQL：常规 / SQL 预览（更改·DDL 两页）—— 没有注释、没有加密项
 *   SQL Server：常规 / 文件组 / 文件 / 高级 / 注释 / SQL 预览（整页，不分更改/DDL）
 *   Oracle / Redis / 达梦：Navicat 里也没有"新建数据库"，只有一句原因和替代入口
 *
 * 候选值（有哪些角色、哪些模板库、默认数据目录）来自服务端，拿不到就退化成可手填 ——
 * 权限受限的账号查不到字典，不该因此连库都建不了。
 */
const props = defineProps<{
  modelValue: boolean
  kind: DbKind
  /** 连接 id：候选值（角色 / 模板 / 字符集）现取现用，会话过期了会自己重连 */
  connId: string
  /**
   * 有值 = 编辑这个库：名字锁死、表单回填当前属性、保存发 ALTER 而不是 CREATE。
   * 空 = 新建（原来的行为，一个字都不变）。
   */
  editingName?: string
  /** 异步提交回调：await 它让 loading 覆盖真正的执行时长 */
  submit: (payload: CreateDatabaseInput) => Promise<void>
  /** 编辑模式的提交（只有编辑时才传）：只带改过的项 */
  editSubmit?: (payload: AlterDatabaseInput) => Promise<void>
}>()

const store = useAppStore()

/** 提交出去的字段名跟 DdlOp.createDatabase 对齐，父组件直接摊进去 */
const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  /** 请求关闭标签（× / 取消 / 提交成功） */
  close: []
  /** 达梦不能建库，引导去建模式 */
  'switch-to-schema': []
}>()

const loading = ref(false)
const saving = ref(false)
const opts = ref<DatabaseOptions | null>(null)

/**
 * 外层页，与 Navicat 一一对应；可见集合按库种类过滤（见 tabs）。
 * 顺序也照 Navicat：常规在前，SQL 预览恒在最后。
 */
type Tab = 'general' | 'filegroups' | 'files' | 'advanced' | 'extensions' | 'comment' | 'sql'
const tab = ref<Tab>('general')
/** SQL 预览里的内层两页：更改（人读的摘要）/ DDL（原样语句）；SQL Server 没有这两页 */
type SqlTab = 'changes' | 'ddl'
const sqlTab = ref<SqlTab>('changes')

/** SQL Server 高级页左侧的分类列表（实拍顺序） */
type AdvGroup = 'state' | 'sql' | 'cursor' | 'auto' | 'recovery' | 'broker' | 'tracking' | 'other'
const advGroup = ref<AdvGroup>('state')
const advGroups: Array<{ key: AdvGroup; label: string }> = [
  { key: 'state', label: '状态' },
  { key: 'sql', label: 'SQL' },
  { key: 'cursor', label: '游标' },
  { key: 'auto', label: '自动' },
  { key: 'recovery', label: '恢复' },
  { key: 'broker', label: '服务代理' },
  { key: 'tracking', label: '更改跟踪' },
  { key: 'other', label: '其他' }
]

const preview = ref<{ sql: string[]; error?: string }>({ sql: [] })
let previewTimer: number | undefined

/** SQL Server 文件页的一行（逻辑名 + 物理文件名分开，Navicat 也是两栏） */
interface FileRow {
  type: 'ROWS' | 'LOG'
  /** 逻辑名 = CREATE DATABASE 里的 NAME */
  name: string
  /** 物理文件名，只写文件名，目录单独一栏 */
  fileName: string
  filegroup: string
  dir: string
  sizeMB: number
  growthMB: number
  maxMB: number
  unlimited: boolean
}

interface GroupRow {
  name: string
  readOnly: boolean
  isDefault: boolean
}

const form = reactive({
  name: '',
  owner: '',
  template: 'template1',
  encoding: '',
  collate: '',
  ctype: '',
  tablespace: '',
  connectionLimit: -1,
  allowConnections: true,
  isTemplate: false,
  charset: 'utf8mb4',
  /** 空串 = 不写 DEFAULT ENCRYPTION，兼容 5.7 */
  encryption: '' as '' | 'Y' | 'N',
  /** Navicat Comment 页：PG 系走 COMMENT ON DATABASE，SQL Server 走 MS_Description */
  comment: '',
  /* ------------------------------------------------------ SQL Server 专属 */
  recovery: '',
  compatLevel: 0,
  readOnly: false,
  /** 数据库状态，实拍只有 ONLINE 可选（其余状态是故障态，建库时不该出现） */
  dbState: 'ONLINE',
  access: 'MULTI_USER',
  encrypt: false,
  /** 文件组：PRIMARY 恒在第一行，删不掉 */
  groups: [] as GroupRow[],
  /** 文件流文件组（另一张表） */
  fsGroups: [] as GroupRow[],
  files: [] as FileRow[],
  /** 文件页里当前选中的行；下方属性栏作用于它 */
  fileSel: 0,
  /** 两张文件组表各自的选中行 */
  groupSel: 0,
  fsGroupSel: 0
})

/** 编辑模式：库名由外部给定，页面上的格子和提交的语句都跟着换一套 */
const isEdit = computed(() => !!props.editingName)

/** 读回来的原值：编辑模式只提交"和它不一样"的项，这是差异比较的基准 */
const orig = ref<DatabaseInfo | null>(null)
/** 读不到属性时的说明（没权限 / 库刚被删），显示在页头 */
const infoNote = ref('')

const isMysql = computed(() => isMysqlLike(props.kind))
const isPg = computed(() => props.kind === 'postgres' || props.kind === 'kingbase')
const isMssql = computed(() => props.kind === 'mssql')
const supported = computed(() => opts.value?.supported === true)
/** 注释页：PG 系有 COMMENT ON DATABASE，SQL Server 有 MS_Description；MySQL 没有 */
const canComment = computed(() => isPg.value || isMssql.value)

/** 可见页签，按 Navicat 各库的实际页签集合（实拍） */
const tabs = computed<Array<{ key: Tab; label: string }>>(() => {
  /*
   * 编辑模式下页签集合是"新建的子集"：扩展是装在新库里的（编辑时没有新库），
   * SQL Server 的文件组 / 文件描述的是建库时的物理布局，建成之后改不了
   * （改文件要 ALTER DATABASE ... MODIFY FILE，风险完全不是一档），摆出来只会让人以为改得动。
   *
   * 高级页留着 —— 里面的「只读」「限制访问」本来就是建成后用 ALTER DATABASE SET 改的；
   * 其余几组（自动关闭 / 自动收缩 / 统计 …）这一页里本来就只是说明文字，不参与提交。
   */
  if (isEdit.value) {
    if (isMssql.value) {
      return [
        { key: 'general', label: '常规' },
        { key: 'advanced', label: '高级' },
        { key: 'comment', label: '注释' },
        { key: 'sql', label: 'SQL 预览' }
      ]
    }
    return isPg.value || isMysql.value
      ? [
          { key: 'general', label: '常规' },
          ...(canComment.value ? [{ key: 'comment' as Tab, label: '注释' }] : []),
          { key: 'sql', label: 'SQL 预览' }
        ]
      : [{ key: 'general', label: '常规' }, { key: 'sql', label: 'SQL 预览' }]
  }
  if (isMssql.value) {
    return [
      { key: 'general', label: '常规' },
      { key: 'filegroups', label: '文件组' },
      { key: 'files', label: '文件' },
      { key: 'advanced', label: '高级' },
      { key: 'comment', label: '注释' },
      { key: 'sql', label: 'SQL 预览' }
    ]
  }
  if (isMysql.value) {
    return [
      { key: 'general', label: '常规' },
      { key: 'sql', label: 'SQL 预览' }
    ]
  }
  return [
    { key: 'general', label: '常规' },
    { key: 'extensions', label: '扩展' },
    { key: 'comment', label: '注释' },
    { key: 'sql', label: 'SQL 预览' }
  ]
})

/** SQL 预览里要不要「更改 / DDL」两个子页：SQL Server 实拍是一整页 */
const hasSqlSubtabs = computed(() => !isMssql.value)

/** 选中的文件行（可能还没选） */
const curFile = computed<FileRow | undefined>(() => form.files[form.fileSel])

/** 文件组页的「默认」列是单选：一个库只能有一个默认文件组 */
const selDefaultGroup = computed<string>({
  get: () => form.groups.find((g) => g.isDefault)?.name ?? '',
  set: (v: string) => {
    for (const g of form.groups) g.isDefault = g.name === v
  }
})

/**
 * 「允许自动增量」是 Navicat 文件页的勾选框，对应语句里的 FILEGROWTH。
 * 不勾 = 不写 FILEGROWTH（SQL Server 不接受 FILEGROWTH = 0，写了直接报错）。
 */
const allowGrow = computed<boolean>({
  get: () => (curFile.value?.growthMB ?? 0) > 0,
  set: (v: boolean) => {
    if (curFile.value) curFile.value.growthMB = v ? 64 : 0
  }
})

/**
 * PG 的编码 / 排序规则只能在 template0 上改。
 * 基于 template1 建库时服务端会直接拒绝 "new encoding is incompatible with template"，
 * 与其让用户填完再报错，不如把输入框锁上并说明原因。
 */
const encodingLocked = computed(() => isPg.value && form.template !== 'template0')

/** MySQL 的排序规则按字符集前缀过滤（utf8mb4_xxx），选完字符集才不会看到三百条无关项 */
const collationChoices = computed(() => {
  const all = opts.value?.collations ?? []
  if (!isMysql.value || !form.charset) return all
  const hit = all.filter((c) => c.startsWith(form.charset + '_'))
  return hit.length ? hit : all
})

/* ---------------------------------------------------------------- 扩展页 */

const extLoading = ref(false)
const extError = ref('')
/** 左边：可装但还没选中的 */
const extAvailable = ref<ExtensionItem[]>([])
/** 右边：这次建库要装上的 */
const extPicked = ref<ExtensionItem[]>([])
/** 两栏各自的行选中状态（Navicat 也是多选后按 > / < 搬） */
const leftSel = ref<string[]>([])
const rightSel = ref<string[]>([])

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    reset()
    void load()
  },
  // 标签模式下组件随标签挂载，modelValue 一直是 true，没有 false→true 的跳变
  { immediate: true }
)

function reset(): void {
  tab.value = 'general'
  sqlTab.value = 'changes'
  advGroup.value = 'state'
  preview.value = { sql: [] }
  form.name = props.editingName ?? ''
  orig.value = null
  infoNote.value = ''
  form.owner = ''
  form.template = 'template1'
  form.encoding = ''
  form.collate = ''
  form.ctype = ''
  form.tablespace = ''
  form.connectionLimit = -1
  form.allowConnections = true
  form.isTemplate = false
  form.charset = 'utf8mb4'
  form.encryption = ''
  form.comment = ''
  form.recovery = ''
  form.compatLevel = 0
  form.readOnly = false
  form.dbState = 'ONLINE'
  form.access = 'MULTI_USER'
  form.encrypt = false
  form.groups = [{ name: 'PRIMARY', readOnly: false, isDefault: true }]
  form.fsGroups = []
  form.files = []
  form.fileSel = 0
  form.groupSel = 0
  form.fsGroupSel = 0
  extAvailable.value = []
  extPicked.value = []
  leftSel.value = []
  rightSel.value = []
  extError.value = ''
}

/** 拼路径：目录可能带或不带尾部分隔符，分隔符按目录自身风格（Windows 反斜杠 / Linux 正斜杠） */
function joinPath(dir: string, file: string): string {
  const d = (dir || '').replace(/[\\/]+$/, '')
  if (!d) return file
  const sep = /^[A-Za-z]:/.test(d) || d.includes('\\') ? '\\' : '/'
  return `${d}${sep}${file}`
}

async function load(): Promise<void> {
  opts.value = null
  loading.value = true
  try {
    // 建库对话框要服务端给候选值：会话没了就现连，连不上才退化成手填
    const r = await store.withSid(props.connId, (sid) => window.api.db.databaseOptions(sid))
    opts.value = r
    // 编辑模式不套"默认值"：那份默认值是"照当前连着的库来一份"，
    // 和正在编辑的这个库不是一回事，套上去就全填错了
    if (isEdit.value) await loadInfo()
    else applyDefaults(r)
  } catch (err) {
    opts.value = { supported: false, reason: stripShell(err) }
  } finally {
    loading.value = false
  }
  // 扩展目录是实例级的，和建库候选值分两次取：一个失败了不该拖垮另一个
  if (isPg.value && !isEdit.value) void loadExtensions()
}

/**
 * 编辑模式：把目标库的当前属性读回来填进表单。
 *
 * 读失败（没权限 / 库刚被删）不挡页面：`infoNote` 里留一句说明，
 * 用户至少还能看到候选值、知道为什么是空的。
 */
async function loadInfo(): Promise<void> {
  const name = props.editingName ?? ''
  try {
    const info = await store.withSid(props.connId, (sid) =>
      window.api.db.databaseInfo(sid, name)
    )
    orig.value = info
    infoNote.value = info.note ?? ''
    if (info.charset) form.charset = info.charset
    if (info.collate) form.collate = info.collate
    if (info.owner) form.owner = info.owner
    if (info.tablespace) form.tablespace = info.tablespace
    if (typeof info.connectionLimit === 'number') form.connectionLimit = info.connectionLimit
    if (typeof info.allowConnections === 'boolean') form.allowConnections = info.allowConnections
    if (typeof info.isTemplate === 'boolean') form.isTemplate = info.isTemplate
    form.comment = info.comment ?? ''
    if (info.recovery) form.recovery = info.recovery
    if (typeof info.compatLevel === 'number') form.compatLevel = info.compatLevel
    if (info.access) form.access = info.access
    if (typeof info.readOnly === 'boolean') form.readOnly = info.readOnly
  } catch (err) {
    infoNote.value = stripShell(err)
  }
}

/**
 * 扩展目录。
 *
 * 新库是空的，所以「已安装」这一栏一开始必须是空 —— 而 driver.extensions()
 * 返回的 installed 是**当前**这个库装了什么。把两边并起来全放进「可用」，
 * 否则用户会看到一堆"已安装"却一条都没法搬过去。
 */
async function loadExtensions(): Promise<void> {
  extLoading.value = true
  extError.value = ''
  try {
    const list: ExtensionList = await store.withSid(props.connId, (sid) =>
      window.api.db.extensions(sid, undefined)
    )
    if (!list.supported) {
      extError.value = list.reason || '读不到扩展目录'
      return
    }
    const all = [...list.available, ...list.installed].sort((a, b) => a.name.localeCompare(b.name))
    extAvailable.value = all
  } catch (err) {
    extError.value = stripShell(err)
  } finally {
    extLoading.value = false
  }
}

function toggle(side: 'left' | 'right', name: string): void {
  const sel = side === 'left' ? leftSel : rightSel
  sel.value = sel.value.includes(name)
    ? sel.value.filter((n) => n !== name)
    : [...sel.value, name]
}

function moveRight(): void {
  const move = extAvailable.value.filter((e) => leftSel.value.includes(e.name))
  if (!move.length) return
  extPicked.value = [...extPicked.value, ...move].sort((a, b) => a.name.localeCompare(b.name))
  extAvailable.value = extAvailable.value.filter((e) => !leftSel.value.includes(e.name))
  leftSel.value = []
}

function moveLeft(): void {
  const move = extPicked.value.filter((e) => rightSel.value.includes(e.name))
  if (!move.length) return
  extAvailable.value = [...extAvailable.value, ...move].sort((a, b) => a.name.localeCompare(b.name))
  extPicked.value = extPicked.value.filter((e) => !rightSel.value.includes(e.name))
  rightSel.value = []
}

/* ------------------------------------------------------------ SQL Server 表格 */

/** 加一行数据 / 日志文件（Navicat 文件页底部的 + 号） */
function addFile(type: 'ROWS' | 'LOG'): void {
  const base = form.name.trim()
  form.files.push({
    type,
    name: type === 'LOG' ? `${base}_log${form.files.filter((f) => f.type === 'LOG').length || ''}` : base,
    fileName:
      type === 'LOG'
        ? `${base}_log${form.files.filter((f) => f.type === 'LOG').length || ''}.ldf`
        : `${base}.ndf`,
    filegroup: type === 'LOG' ? '' : 'PRIMARY',
    dir: type === 'LOG' ? opts.value?.defaults?.logPath || opts.value?.defaults?.dataPath || '' : opts.value?.defaults?.dataPath || '',
    sizeMB: 8,
    growthMB: 64,
    maxMB: -1,
    unlimited: true
  })
  form.fileSel = form.files.length - 1
}

function removeFile(): void {
  if (!form.files.length) return
  form.files.splice(form.fileSel, 1)
  form.fileSel = Math.max(0, Math.min(form.fileSel, form.files.length - 1))
}

function selectFile(i: number): void {
  form.fileSel = i
}

/** 加一个文件组；名字重了就不加（SQL Server 不接受重名） */
function addGroup(kind: 'data' | 'fs'): void {
  const list = kind === 'data' ? form.groups : form.fsGroups
  let n = 1
  while (list.some((g) => g.name === `FG${n}`)) n += 1
  list.push({ name: `FG${n}`, readOnly: false, isDefault: false })
  if (kind === 'data') form.groupSel = list.length - 1
  else form.fsGroupSel = list.length - 1
}

function removeGroup(kind: 'data' | 'fs'): void {
  const list = kind === 'data' ? form.groups : form.fsGroups
  const i = kind === 'data' ? form.groupSel : form.fsGroupSel
  // PRIMARY 是必需文件组，删掉会让 CREATE DATABASE 直接报错
  if (kind === 'data' && list[i]?.name === 'PRIMARY') return
  if (!list[i]) return
  list.splice(i, 1)
  if (kind === 'data') form.groupSel = Math.max(0, Math.min(i, list.length - 1))
  else form.fsGroupSel = Math.max(0, Math.min(i, list.length - 1))
}


/** 默认值取当前库的真实配置：用户点开就是"照现在这个库来一份" */
function applyDefaults(o: DatabaseOptions): void {
  if (!o.supported) return
  const d = o.defaults ?? {}
  if (isMysql.value) {
    form.charset = d.charset || o.charsets?.[0] || 'utf8mb4'
    form.collate = d.collation || firstOf(o.collations, form.charset)
    return
  }
  form.owner = d.owner || o.owners?.[0] || ''
  if (isMssql.value) {
    form.collate = d.collation || ''
    // 恢复模式 / 兼容级别取 model 库的值 —— 这就是"不填时的实际结果"
    form.recovery = d.recovery || 'FULL'
    form.compatLevel = d.compatLevel || 0
    /*
     * 文件页预置两行（数据 + 日志），目录取实例默认目录。
     * 名字留空，等用户填库名时再同步 —— 否则默认名里会带上一个空库名。
     */
    const dataDir = d.dataPath || ''
    const logDir = d.logPath || dataDir
    form.files = [
      { type: 'ROWS', name: '', fileName: '', filegroup: 'PRIMARY', dir: dataDir,
        sizeMB: 8, growthMB: 64, maxMB: -1, unlimited: true },
      { type: 'LOG', name: '', fileName: '', filegroup: '', dir: logDir,
        sizeMB: 8, growthMB: 64, maxMB: -1, unlimited: true }
    ]
    form.fileSel = 0
    return
  }
  form.template = d.template || (o.templates?.includes('template1') ? 'template1' : o.templates?.[0] || '')
  form.encoding = d.encoding || o.encodings?.find((e) => e === 'UTF8') || o.encodings?.[0] || 'UTF8'
  form.collate = d.collation || ''
  form.ctype = d.ctype || ''
  form.tablespace = d.tablespace || firstOf(o.tablespaces, 'pg_default') || ''
}

/**
 * 库名填进来之后，把还没被手动改过的文件名补上。
 *
 * Navicat 的文件页也是这个行为：文件名跟着库名走，改过就不再覆盖。
 * 空字符串当"还没改过"，比给每行挂一个 touched 标记简单，也不会漏掉新增行。
 */
watch(
  () => form.name,
  (n) => {
    if (!isMssql.value) return
    const base = n.trim()
    for (const f of form.files) {
      if (!f.name) f.name = f.type === 'LOG' ? `${base}_log` : base
      if (!f.fileName) f.fileName = f.type === 'LOG' ? `${base}_log.ldf` : `${base}.ndf`
    }
  }
)

/**
 * 模板候选分成两拨。
 *
 * PG 允许「以任意库为模板复制」，所以列表里必然混着 template0/template1 和业务库。
 * 摊平了排一列，用户一眼看不出哪个是"建个空库"、哪个是"整库克隆一份" ——
 * 分成两组，顺带把 Navicat 那种全量列表的风险摆到明面上。
 */
const templateGroups = computed(() => {
  const all = opts.value?.templates ?? []
  const builtin = opts.value?.builtinTemplates ?? []
  // 拿不到 builtinTemplates（老会话 / 金仓个别版本）时不分组，按名字猜
  if (!builtin.length) return [{ label: '', items: all }]
  return [
    { label: '模板库', items: all.filter((t) => builtin.includes(t)) },
    { label: '其它库（整库复制）', items: all.filter((t) => !builtin.includes(t)) }
  ].filter((g) => g.items.length)
})

/**
 * 选中的不是真模板 → 这是一次"拿业务库整套复制"的操作，得先说明代价。
 * 如果选的正好是当前连着的那个库，那就更确定了：这条连接自己占着会话，
 * 服务端一定拒（source database is being accessed by other users），
 * 与其让用户点完看英文报错，不如现在就说清楚要先断开。
 */
const templateIsPlain = computed(() => {
  const t = form.template
  if (!t) return false
  const builtin = opts.value?.builtinTemplates ?? []
  if (builtin.length) return !builtin.includes(t)
  return !/^template/i.test(t)
})

/** 选中的模板就是当前连着的库 */
const templateIsSelf = computed(
  () => !!form.template && form.template === (store.open[props.connId]?.database ?? '')
)

function firstOf(list: string[] | undefined, prefer: string): string {
  if (!list?.length) return ''
  return list.includes(prefer) ? prefer : list[0]
}

/** 换了字符集就把排序规则带到这个字符集的默认项上，避免留着上一个字符集的 collation */
watch(
  () => form.charset,
  () => {
    if (!isMysql.value) return
    const list = opts.value?.collations ?? []
    if (list.length && !list.includes(form.collate)) {
      form.collate = collationChoices.value[0] ?? ''
    }
  }
)

function stripShell(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  // IPC 的错误是双层壳：Error invoking remote method 'x': Error: 真正的原因
  return raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
}

/** 表单 → 提交 / 预览共用的载荷。名字不合法时返回 null，由调用方决定怎么提示 */
function buildPayload(): CreateDatabaseInput | null {
  const name = form.name.trim()
  if (!name) return null
  if (/["'`;\\\s]/.test(name)) return null

  if (isMysql.value) {
    return { name, charset: form.charset, collate: form.collate, encryption: form.encryption || undefined }
  }
  if (isMssql.value) {
    /*
     * SQL Server 的页签几乎都落在语句里：文件 → ON / LOG ON，其余 → 建库后的 ALTER。
     * 文件行只提交真正填了名字的那些，否则会生成 FILENAME = N'' 这种必失败的子句。
     */
    const files = form.files
      .filter((f) => f.name.trim() || f.fileName.trim())
      .map((f) => ({
        type: f.type,
        name: f.name.trim(),
        filegroup: f.type === 'LOG' ? undefined : f.filegroup || 'PRIMARY',
        path: f.fileName.trim() ? joinPath(f.dir, f.fileName.trim()) : '',
        sizeMB: f.sizeMB,
        growthMB: f.growthMB,
        // unlimited 与具体值互斥，别把 -1 当"无限"送去拼 MAXSIZE = -1MB
        maxMB: f.unlimited ? undefined : f.maxMB,
        unlimited: f.unlimited
      }))
    return {
      name,
      owner: form.owner.trim() || undefined,
      collate: form.collate.trim() || undefined,
      recovery: form.recovery || undefined,
      compatLevel: form.compatLevel || undefined,
      readOnly: form.readOnly || undefined,
      access: form.access || undefined,
      files: files.length ? files : undefined,
      filegroups: form.groups
        .filter((g) => g.name.trim())
        .map((g) => ({ name: g.name.trim(), readOnly: g.readOnly, isDefault: g.isDefault })),
      comment: form.comment.trim() || undefined
    }
  }
  return {
    name,
    owner: form.owner.trim() || undefined,
    template: form.template || undefined,
    // 锁着的项不提交，让服务端完全按模板走 —— 手填的空值反而可能被当成 "UTF8" 之外的东西
    encoding: encodingLocked.value ? undefined : form.encoding.trim() || undefined,
    collate: encodingLocked.value ? undefined : form.collate.trim() || undefined,
    ctype: encodingLocked.value ? undefined : form.ctype.trim() || undefined,
    tablespace: form.tablespace.trim() || undefined,
    connectionLimit: Number.isFinite(form.connectionLimit) ? form.connectionLimit : -1,
    allowConnections: form.allowConnections,
    isTemplate: form.isTemplate,
    comment: form.comment.trim() || undefined,
    extensions: extPicked.value.map((e) => e.name)
  }
}

/** 混着比：字符串 / 数字 / 布尔先转成字符串，省得 0 和 '' 永远"不相等" */
function differs(a: unknown, b: unknown): boolean {
  return String(a ?? '') !== String(b ?? '')
}

/**
 * 编辑模式的提交载荷：**只放和原值不一样的项**。
 *
 * 主进程那边是"给什么改什么"，所以这里漏掉一项 = 这一项不会被 ALTER、
 * 也不会出现在 SQL 预览里 —— 预览和保存看到的永远是同一串语句。
 */
function buildAlterPayload(): AlterDatabaseInput | null {
  const o = orig.value
  const name = form.name.trim()
  if (!o || !name) return null
  const p: AlterDatabaseInput = { name }

  if (isMysql.value) {
    if (differs(form.charset, o.charset)) p.charset = form.charset
    if (differs(form.collate, o.collate)) p.collate = form.collate
  } else if (isMssql.value) {
    if (differs(form.collate.trim(), o.collate)) p.collate = form.collate.trim()
    if (differs(form.owner.trim(), o.owner)) p.owner = form.owner.trim()
    if (differs(form.recovery, o.recovery)) p.recovery = form.recovery
    if (differs(form.compatLevel, o.compatLevel)) p.compatLevel = form.compatLevel
    if (differs(form.access, o.access)) p.access = form.access
    if (form.readOnly !== (o.readOnly ?? false)) p.readOnly = form.readOnly
    if (differs(form.comment.trim(), (o.comment ?? '').trim())) p.comment = form.comment.trim()
  } else {
    if (differs(form.owner.trim(), o.owner)) p.owner = form.owner.trim()
    // 表空间清空 = 不提交：PG 没有"搬回默认表空间"这种说法，得写具体表空间名
    if (form.tablespace.trim() && differs(form.tablespace.trim(), o.tablespace)) {
      p.tablespace = form.tablespace.trim()
    }
    if (form.connectionLimit !== (o.connectionLimit ?? -1)) p.connectionLimit = form.connectionLimit
    if (form.allowConnections !== (o.allowConnections ?? true)) {
      p.allowConnections = form.allowConnections
    }
    if (form.isTemplate !== (o.isTemplate ?? false)) p.isTemplate = form.isTemplate
    if (differs(form.comment.trim(), (o.comment ?? '').trim())) p.comment = form.comment.trim()
  }

  return Object.keys(p).length > 1 ? p : null
}

/** 编辑模式下"有没有真的改了什么"：保存按钮和预览空态都看它 */
const alterPayload = computed(() => (isEdit.value ? buildAlterPayload() : null))

/** 编辑模式「更改」页的字段名 */
const ALTER_LABEL: Record<string, string> = {
  charset: '字符集',
  collate: '排序规则',
  owner: '所有者',
  tablespace: '表空间',
  connectionLimit: '连接限制',
  allowConnections: '允许连接',
  isTemplate: '是否模板',
  comment: '注释',
  recovery: '恢复模式',
  compatLevel: '兼容级别',
  access: '限制访问',
  readOnly: '只读'
}

/** SQL 预览「更改」页：把将要发生的事排成人能扫的清单 */
const changeLines = computed(() => {
  const name = form.name.trim()
  if (!name) return []
  // 编辑：只列真正改了的项（"没改什么"比"现在是什么"更值得看）
  if (isEdit.value) {
    const p = alterPayload.value
    if (!p) return []
    return Object.entries(p)
      .filter(([k]) => k !== 'name')
      .map(([k, v]) => ({
        k: ALTER_LABEL[k] ?? k,
        v: typeof v === 'boolean' ? (v ? '是' : '否') : String(v)
      }))
  }
  const lines: Array<{ k: string; v: string }> = [{ k: '数据库', v: name }]
  if (form.owner.trim()) lines.push({ k: '所有者', v: form.owner.trim() })
  if (isMysql.value) {
    if (form.charset) lines.push({ k: '字符集', v: form.charset })
    if (form.collate) lines.push({ k: '排序规则', v: form.collate })
    if (form.encryption) lines.push({ k: '加密', v: form.encryption })
    return lines
  }
  if (isMssql.value) {
    if (form.owner.trim()) lines.push({ k: '所有者', v: form.owner.trim() })
    if (form.collate.trim()) lines.push({ k: '排序规则', v: form.collate.trim() })
    if (form.recovery) lines.push({ k: '恢复模式', v: form.recovery })
    if (form.compatLevel) lines.push({ k: '兼容级别', v: String(form.compatLevel) })
    if (form.access !== 'MULTI_USER') lines.push({ k: '限制访问', v: form.access })
    if (form.readOnly) lines.push({ k: '只读', v: '是' })
    for (const f of form.files) {
      const n = f.name.trim() || f.fileName.trim()
      if (!n) continue
      lines.push({
        k: f.type === 'LOG' ? '日志文件' : '数据文件',
        v: `${f.fileName.trim() || n} · ${f.dir || '默认目录'} · ${f.sizeMB} MB`
      })
    }
    if (form.comment.trim()) lines.push({ k: '注释', v: form.comment.trim() })
    return lines
  }
  if (form.template) lines.push({ k: '模板', v: form.template })
  if (!encodingLocked.value && form.encoding.trim()) lines.push({ k: '编码', v: form.encoding.trim() })
  if (!encodingLocked.value && form.collate.trim()) lines.push({ k: '排序规则', v: form.collate.trim() })
  if (!encodingLocked.value && form.ctype.trim()) lines.push({ k: '字符分类', v: form.ctype.trim() })
  if (form.tablespace.trim()) lines.push({ k: '表空间', v: form.tablespace.trim() })
  lines.push({ k: '连接限制', v: String(form.connectionLimit) })
  lines.push({ k: '允许连接', v: form.allowConnections ? '是' : '否' })
  lines.push({ k: '是否模板', v: form.isTemplate ? '是' : '否' })
  for (const e of extPicked.value) lines.push({ k: '安装扩展', v: e.name })
  if (form.comment.trim()) lines.push({ k: '注释', v: form.comment.trim() })
  return lines
})

function schedulePreview(): void {
  if (tab.value !== 'sql' || !supported.value || loading.value) return
  window.clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => void refreshPreview(), 180)
}

async function refreshPreview(): Promise<void> {
  if (!supported.value) return
  // 编辑：把差异原样交给主进程，改的项和生成的 ALTER 用的是同一份数据
  if (isEdit.value) {
    const alter = alterPayload.value
    if (!alter) {
      preview.value = { sql: [] }
      return
    }
    try {
      preview.value = await store.withSid(props.connId, (sid) =>
        window.api.db.ddlPreview(sid, { op: 'alterDatabase', ...alter })
      )
    } catch (err) {
      preview.value = { sql: [], error: stripShell(err) }
    }
    return
  }
  const payload = buildPayload()
  if (!payload) {
    preview.value = { sql: [] }
    return
  }
  // 预览只看建库那条语句；扩展是建完库另连一次装的，走 installExtension，不混进来
  const { extensions: _ext, ...op } = payload
  try {
    preview.value = await store.withSid(props.connId, (sid) =>
      window.api.db.ddlPreview(sid, { op: 'createDatabase', ...op })
    )
  } catch (err) {
    preview.value = { sql: [], error: stripShell(err) }
  }
}

watch(tab, (t) => {
  if (t === 'sql') void refreshPreview()
})
watch(
  () => [
    form.name, form.owner, form.template, form.encoding, form.collate, form.ctype, form.tablespace,
    form.connectionLimit, form.allowConnections, form.isTemplate, form.charset, form.encryption, form.comment,
    form.recovery, form.compatLevel, form.readOnly, form.access,
    // 文件 / 文件组是对象数组，浅监听拿不到行内改动，序列化一份当指纹
    JSON.stringify(form.files), JSON.stringify(form.groups)
  ],
  schedulePreview
)
onBeforeUnmount(() => window.clearTimeout(previewTimer))

async function copySql(): Promise<void> {
  const text = preview.value.sql.join(';\n\n') + (preview.value.sql.length ? ';' : '')
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success('SQL 已复制')
  } catch {
    ElMessage.warning('复制失败，请手动选择')
  }
}

async function submit(): Promise<void> {
  // 编辑：名字不可改，校验只剩"有没有改动"
  if (isEdit.value) {
    const alter = alterPayload.value
    if (!alter) {
      ElMessage.warning('还没有任何改动')
      return
    }
    saving.value = true
    try {
      await props.editSubmit?.(alter)
    } finally {
      saving.value = false
    }
    return
  }
  const name = form.name.trim()
  if (!name) {
    ElMessage.warning('数据库名不能为空')
    return
  }
  if (/["'`;\\\s]/.test(name)) {
    ElMessage.warning('数据库名不要包含引号、分号、反斜杠或空格')
    return
  }
  // SQL Server 的 FILENAME 是必填项：空着会生成 FILENAME = N''，服务端直接拒
  if (isMssql.value) {
    const missing = form.files.find((f) => (f.name.trim() || f.fileName.trim()) && !f.fileName.trim())
    if (missing) {
      ElMessage.warning('每个数据库文件都要填文件名（例如 xxx.ndf / xxx_log.ldf）')
      return
    }
  }
  const payload = buildPayload()
  if (!payload) return

  saving.value = true
  try {
    await props.submit(payload)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <EditorFrame @close="emit('close')">
    <template #bar>
      <div class="tb">
        <button
          v-if="supported"
          class="tbtn save"
          :disabled="loading || saving || (isEdit && !alterPayload)"
          :title="isEdit ? '执行修改语句' : '执行建库语句'"
          @click="submit"
        >
          <el-icon :class="{ 'thbd-spin': saving }"><Loading v-if="saving" /><DocumentChecked v-else /></el-icon>
          <span>{{ saving ? (isEdit ? '保存中…' : '创建中…') : isEdit ? '保存' : '创建' }}</span>
        </button>
        <template v-if="kind === 'dm'">
          <span class="tsep" />
          <button class="tbtn" title="达梦不能建库，改为建模式" @click="emit('switch-to-schema')">
            <el-icon><FolderAdd /></el-icon><span>新建模式</span>
          </button>
        </template>
      </div>
    </template>

    <div v-if="loading" class="db-loading">正在读取服务端选项…</div>

    <div v-else-if="!supported" class="db-void">
      <p class="vt">{{ isEdit ? '这里不能编辑数据库' : '这里不能新建数据库' }}</p>
      <p class="vd">{{ opts?.reason || '当前数据库不支持用 SQL 建库' }}</p>
    </div>

    <template v-else>
      <div class="nv-tabs">
        <button
          v-for="t in tabs"
          :key="t.key"
          class="nv-tab"
          :class="{ on: tab === t.key }"
          @click="tab = t.key"
        >
          {{ t.label }}
        </button>
      </div>

      <!-- 库属性读不回来（没权限 / 库刚被删）：页面照常打开，只在这里说一句 -->
      <p v-if="infoNote" class="hint warn edit-note">{{ infoNote }}</p>

      <!-- ------------------------------------------------------------ 常规 -->
      <el-form v-show="tab === 'general'" label-width="96px" label-position="right" class="db-form">
        <el-form-item label="数据库名称" required>
          <el-input
            v-model="form.name"
            :disabled="isEdit"
            :placeholder="isEdit ? '' : '例如 landrevive_qz'"
            maxlength="63"
            autofocus
            @keyup.enter="submit"
          />
          <!-- 库名单独走「重命名」：各家的改名语句差异太大，塞进这个表单会变成一页特判 -->
          <p v-if="isEdit" class="hint">库名不能在这里改，需要改请用右键菜单里的「重命名」</p>
        </el-form-item>

        <!-- MySQL：库即模式，只有字符集和排序规则 -->
        <template v-if="isMysql">
          <el-form-item label="字符集">
            <el-select v-model="form.charset" filterable allow-create default-first-option>
              <el-option v-for="c in opts?.charsets ?? []" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item label="排序规则">
            <el-select v-model="form.collate" filterable allow-create default-first-option>
              <el-option v-for="c in collationChoices" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
        </template>

        <!-- SQL Server：与 Navicat「新建数据库（SQL Server）」常规页逐项对齐 -->
        <template v-else-if="isMssql">
          <el-form-item label="所有者">
            <el-select v-model="form.owner" filterable allow-create clearable placeholder="默认当前登录名">
              <el-option v-for="o in opts?.owners ?? []" :key="o" :label="o" :value="o" />
            </el-select>
          </el-form-item>
          <el-form-item label="排序规则">
            <el-select v-model="form.collate" filterable allow-create clearable placeholder="跟随实例默认">
              <el-option v-for="c in opts?.collations ?? []" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item label="恢复模式">
            <el-select v-model="form.recovery" placeholder="跟随 model 库">
              <el-option v-for="r in opts?.recoveries ?? []" :key="r" :label="r" :value="r" />
            </el-select>
          </el-form-item>
          <el-form-item label="兼容级别">
            <el-select v-model="form.compatLevel" placeholder="跟随 model 库">
              <el-option label="跟随 model 库" :value="0" />
              <el-option v-for="c in opts?.compatLevels ?? []" :key="c" :label="String(c)" :value="c" />
            </el-select>
          </el-form-item>
        </template>

        <!-- PG 系：与 Navicat「新建数据库」常规页逐项对齐 -->
        <template v-else>
          <el-form-item label="所有者">
            <el-select v-model="form.owner" filterable allow-create clearable placeholder="默认当前用户">
              <el-option v-for="o in opts?.owners ?? []" :key="o" :label="o" :value="o" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="!isEdit" label="模板">
            <el-select v-model="form.template" filterable popper-class="db-tpl-pop">
              <template v-if="templateGroups.length > 1">
                <el-option-group v-for="g in templateGroups" :key="g.label" :label="g.label">
                  <el-option v-for="t in g.items" :key="t" :label="t" :value="t" />
                </el-option-group>
              </template>
              <template v-else>
                <el-option v-for="t in templateGroups[0]?.items ?? []" :key="t" :label="t" :value="t" />
              </template>
            </el-select>
            <!--
              两条提示对应两种完全不同的操作：基于 template0 是"建空库 + 可自定编码"，
              勾一个业务库是"把它整套对象复制一份"。后者最容易踩的是源库还连着 ——
              服务端会直接拒（source database is being accessed by other users）。
            -->
            <p v-if="templateIsPlain" class="hint warn">
              <template v-if="templateIsSelf">
                这正好是你当前连着的库：建库前要先断开这条连接，否则服务端会拒绝（source database is being accessed by other users）
              </template>
              <template v-else>
                会连同该库的表 / 函数 / 权限一起复制；源库此刻不能有其它连接，否则建库会被服务端拒绝
              </template>
            </p>
          </el-form-item>
          <el-form-item v-if="!isEdit" label="编码">
            <el-select
              v-model="form.encoding"
              filterable
              allow-create
              :disabled="encodingLocked"
              placeholder="跟随模板"
            >
              <el-option v-for="e in opts?.encodings ?? []" :key="e" :label="e" :value="e" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="!isEdit" label="排序规则">
            <el-select
              v-model="form.collate"
              filterable
              allow-create
              clearable
              :disabled="encodingLocked"
              placeholder="留空则继承模板"
            >
              <el-option v-for="c in opts?.collations ?? []" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="!isEdit" label="字符分类">
            <el-select
              v-model="form.ctype"
              filterable
              allow-create
              clearable
              :disabled="encodingLocked"
              placeholder="留空则继承模板"
            >
              <el-option v-for="c in opts?.collations ?? []" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item label="表空间">
            <el-select v-model="form.tablespace" filterable allow-create clearable placeholder="默认表空间">
              <el-option v-for="t in opts?.tablespaces ?? []" :key="t" :label="t" :value="t" />
            </el-select>
          </el-form-item>
          <el-form-item label="连接限制">
            <el-input-number v-model="form.connectionLimit" :min="-1" :step="10" controls-position="right" />
            <p class="hint">-1 表示不限制</p>
          </el-form-item>
          <!-- Navicat 里这两项没有独立标签，勾选框自带文字 -->
          <el-form-item>
            <el-checkbox v-model="form.allowConnections">允许连接</el-checkbox>
          </el-form-item>
          <el-form-item>
            <el-checkbox v-model="form.isTemplate">是否模板</el-checkbox>
          </el-form-item>
        </template>
      </el-form>

      <!-- ---------------------------------------------------------- 文件组 -->
      <div v-if="isMssql" v-show="tab === 'filegroups'" class="pane fg-pane">
        <p class="grp-title">文件组：</p>
        <div class="grid-tbl">
          <div class="grid-head">
            <span class="gc-name">名称</span><span class="gc-flag">只读</span><span class="gc-flag">默认</span>
          </div>
          <div class="grid-body short">
            <div
              v-for="(g, i) in form.groups"
              :key="'g' + i"
              class="grid-row"
              :class="{ on: form.groupSel === i }"
              @click="form.groupSel = i"
            >
              <span class="gc-name">
                <el-input v-model="g.name" size="small" :disabled="g.name === 'PRIMARY'" />
              </span>
              <span class="gc-flag"><el-checkbox v-model="g.readOnly" /></span>
              <span class="gc-flag">
                <el-radio v-model="selDefaultGroup" :value="g.name"><span /></el-radio>
              </span>
            </div>
          </div>
        </div>
        <div class="row-btns">
          <button class="mini-btn" title="添加文件组" @click="addGroup('data')">+</button>
          <button
            class="mini-btn"
            title="删除选中的文件组"
            :disabled="form.groups[form.groupSel]?.name === 'PRIMARY'"
            @click="removeGroup('data')"
          >
            －
          </button>
        </div>

        <p class="grp-title">文件流文件组：</p>
        <div class="grid-tbl">
          <div class="grid-head">
            <span class="gc-name">名称</span><span class="gc-flag">只读</span><span class="gc-flag">默认</span>
          </div>
          <div class="grid-body short">
            <div
              v-for="(g, i) in form.fsGroups"
              :key="'fs' + i"
              class="grid-row"
              :class="{ on: form.fsGroupSel === i }"
              @click="form.fsGroupSel = i"
            >
              <span class="gc-name"><el-input v-model="g.name" size="small" /></span>
              <span class="gc-flag"><el-checkbox v-model="g.readOnly" /></span>
              <span class="gc-flag"><el-checkbox v-model="g.isDefault" /></span>
            </div>
            <div v-if="!form.fsGroups.length" class="grid-empty">&nbsp;</div>
          </div>
        </div>
        <div class="row-btns">
          <button class="mini-btn" title="添加文件流文件组" @click="addGroup('fs')">+</button>
          <button
            class="mini-btn"
            title="删除选中的文件流文件组"
            :disabled="!form.fsGroups.length"
            @click="removeGroup('fs')"
          >
            －
          </button>
        </div>
      </div>

      <!-- ------------------------------------------------------------ 文件 -->
      <div v-if="isMssql" v-show="tab === 'files'" class="pane file-pane">
        <p class="grp-title">数据库文件：</p>
        <div class="grid-tbl">
          <div class="grid-head">
            <span class="gc-name">名称</span><span class="gc-type">类型</span><span class="gc-fg">文件组</span>
          </div>
          <div class="grid-body">
            <div
              v-for="(f, i) in form.files"
              :key="'f' + i"
              class="grid-row"
              :class="{ on: form.fileSel === i }"
              @click="selectFile(i)"
            >
              <span class="gc-name">{{ f.name || '（未命名）' }}</span>
              <span class="gc-type">{{ f.type }}</span>
              <span class="gc-fg">{{ f.filegroup || '' }}</span>
            </div>
            <div v-if="!form.files.length" class="grid-empty">还没有文件，用下面的 + 添加</div>
          </div>
        </div>
        <div class="row-btns">
          <button class="mini-btn" title="添加数据文件" @click="addFile('ROWS')">+</button>
          <button class="mini-btn" title="删除选中文件" :disabled="!form.files.length" @click="removeFile">－</button>
        </div>

        <template v-if="curFile">
          <el-form label-width="96px" label-position="right" class="db-form file-prop">
            <el-form-item label="文件目录">
              <div class="path-row">
                <el-input v-model="curFile.dir" placeholder="实例默认目录" />
                <button class="mini-btn" title="填入实例默认目录" @click="curFile.dir = opts?.defaults?.dataPath || ''">…</button>
              </div>
            </el-form-item>
            <el-form-item label="文件名称">
              <el-input v-model="curFile.fileName" :placeholder="curFile.type === 'LOG' ? 'name_log.ldf' : 'name.ndf'" />
            </el-form-item>
            <el-form-item label="大小">
              <div class="num-row">
                <el-input-number v-model="curFile.sizeMB" :min="1" :step="8" controls-position="right" />
                <span class="unit">MB</span>
              </div>
            </el-form-item>
            <el-form-item>
              <el-checkbox v-model="allowGrow">允许自动增量</el-checkbox>
            </el-form-item>
            <el-form-item label="增量">
              <div class="num-row">
                <el-input-number v-model="curFile.growthMB" :min="1" :step="8" :disabled="!allowGrow" controls-position="right" />
                <span class="unit">MB</span>
              </div>
            </el-form-item>
            <el-form-item label="最大大小">
              <div class="num-row">
                <el-input-number
                  v-model="curFile.maxMB"
                  :min="-1"
                  :step="64"
                  :disabled="curFile.unlimited"
                  controls-position="right"
                />
                <span class="unit">MB</span>
                <el-checkbox v-model="curFile.unlimited" class="inline">无限制</el-checkbox>
              </div>
            </el-form-item>
          </el-form>
        </template>
      </div>

      <!-- ------------------------------------------------------------ 高级 -->
      <div v-if="isMssql" v-show="tab === 'advanced'" class="pane adv-pane">
        <div class="adv-list">
          <button
            v-for="g in advGroups"
            :key="g.key"
            class="adv-item"
            :class="{ on: advGroup === g.key }"
            @click="advGroup = g.key"
          >
            {{ g.label }}
          </button>
        </div>
        <div class="adv-body">
          <template v-if="advGroup === 'state'">
            <p class="grp-title">状态</p>
            <el-form label-width="96px" label-position="right" class="db-form">
              <el-form-item>
                <el-checkbox v-model="form.readOnly">数据库只读</el-checkbox>
              </el-form-item>
              <el-form-item label="数据库状态">
                <el-select v-model="form.dbState">
                  <el-option label="ONLINE" value="ONLINE" />
                </el-select>
              </el-form-item>
              <el-form-item label="限制访问">
                <el-select v-model="form.access">
                  <el-option v-for="a in opts?.accesses ?? ['MULTI_USER']" :key="a" :label="a" :value="a" />
                </el-select>
              </el-form-item>
              <el-form-item>
                <el-checkbox v-model="form.encrypt" disabled>加密已启用</el-checkbox>
                <p class="hint">透明数据加密要先有服务端证书，建库时给不了，建完在「编辑数据库」里开</p>
              </el-form-item>
            </el-form>
          </template>
          <p v-else class="adv-note">
            <template v-if="isEdit">
              「{{ advGroups.find((g) => g.key === advGroup)?.label }}」这组属性这里不维护 ——
              每一项都对应一条 ALTER DATABASE SET，风险差别很大，暂不开放在界面上。
            </template>
            <template v-else>
              「{{ advGroups.find((g) => g.key === advGroup)?.label }}」这组属性在建库时不可设置，
              建完库后到「编辑数据库」里调整。
            </template>
          </p>
        </div>
      </div>

      <!-- ------------------------------------------------------------ 扩展 -->
      <div v-if="isPg" v-show="tab === 'extensions'" class="pane ext-pane">
        <div v-if="extError" class="ext-tip">{{ extError }}</div>
        <div v-else-if="extLoading" class="ext-tip">正在读取扩展目录…</div>
        <div class="ext-wrap">
          <div class="ext-col">
            <div class="ext-title">可用</div>
            <div class="ext-table">
              <div class="ext-head">
                <span class="ec-name">名称</span><span class="ec-ver">版本</span>
              </div>
              <div class="ext-body">
                <div
                  v-for="e in extAvailable"
                  :key="e.name"
                  class="ext-row"
                  :class="{ on: leftSel.includes(e.name) }"
                  :title="e.comment || e.name"
                  @click="toggle('left', e.name)"
                >
                  <span class="ec-name">{{ e.name }}</span><span class="ec-ver">{{ e.version }}</span>
                </div>
                <div v-if="!extAvailable.length" class="ext-empty">没有可装的扩展</div>
              </div>
            </div>
          </div>

          <div class="ext-mid">
            <button class="ext-mv" :disabled="!leftSel.length" title="装到新库" @click="moveRight">&gt;</button>
            <button class="ext-mv" :disabled="!rightSel.length" title="移回左侧" @click="moveLeft">&lt;</button>
          </div>

          <div class="ext-col">
            <div class="ext-title">已安装</div>
            <div class="ext-table">
              <div class="ext-head">
                <span class="ec-name">名称</span><span class="ec-ver">版本</span>
              </div>
              <div class="ext-body">
                <div
                  v-for="e in extPicked"
                  :key="e.name"
                  class="ext-row"
                  :class="{ on: rightSel.includes(e.name) }"
                  :title="e.comment || e.name"
                  @click="toggle('right', e.name)"
                >
                  <span class="ec-name">{{ e.name }}</span><span class="ec-ver">{{ e.version }}</span>
                </div>
                <div v-if="!extPicked.length" class="ext-empty">新库还没有扩展</div>
              </div>
            </div>
          </div>
        </div>
        <p class="hint">扩展装在新库里，所以在建库成功之后才执行；某一条失败不影响库本身</p>
      </div>

      <!-- ------------------------------------------------------------ 注释 -->
      <div v-if="canComment" v-show="tab === 'comment'" class="pane note-pane">
        <el-input
          v-model="form.comment"
          type="textarea"
          :rows="16"
          maxlength="2000"
          :placeholder="isMssql ? '对应扩展属性 MS_Description' : '对应 COMMENT ON DATABASE'"
        />
      </div>

      <!-- --------------------------------------------------------- SQL 预览 -->
      <div v-show="tab === 'sql'" class="pane">
        <!-- SQL Server 实拍没有「更改 / DDL」子页，就是一整页语句 -->
        <div v-if="hasSqlSubtabs" class="nv-tabs inline">
          <button class="nv-tab" :class="{ on: sqlTab === 'changes' }" @click="sqlTab = 'changes'">更改</button>
          <button class="nv-tab" :class="{ on: sqlTab === 'ddl' }" @click="sqlTab = 'ddl'">DDL</button>
          <button
            v-if="sqlTab === 'ddl'"
            class="tbtn mini"
            :disabled="!preview.sql.length"
            title="复制全部"
            @click="copySql"
          >
            <el-icon><CopyDocument /></el-icon><span>复制</span>
          </button>
        </div>
        <div v-else class="nv-tabs inline">
          <button class="tbtn mini" :disabled="!preview.sql.length" title="复制全部" @click="copySql">
            <el-icon><CopyDocument /></el-icon><span>复制</span>
          </button>
        </div>

        <div v-if="hasSqlSubtabs && sqlTab === 'changes'" class="chg">
          <template v-if="changeLines.length">
            <div v-for="l in changeLines" :key="l.k + l.v" class="chg-row">
              <span class="chg-k">{{ l.k }}</span>
              <span class="chg-v selectable">{{ l.v }}</span>
            </div>
          </template>
          <p v-else class="sqlp empty">无更改</p>
        </div>

        <template v-else>
          <pre v-if="preview.sql.length" class="sqlp selectable">{{ preview.sql.join(';\n\n') }};</pre>
          <p v-else-if="preview.error" class="sqlp err selectable">{{ preview.error }}</p>
          <p v-else class="sqlp empty">
            {{
              isEdit
                ? alterPayload
                  ? '还没有可执行的语句'
                  : '还没有改动，这里不会出现 ALTER 语句'
                : form.name.trim()
                  ? '还没有可执行的语句'
                  : '先填数据库名，这里就会出现建库语句'
            }}
          </p>
          <p class="hint">
            预览与{{ isEdit ? '修改' : '创建' }}走同一条生成路径，这里少一句，执行时也会少一句
          </p>
        </template>
      </div>
    </template>
  </EditorFrame>
</template>

<style scoped>
.db-loading {
  padding: 28px 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-dim);
}

/* 编辑模式页头那句"读不到库属性"：一条淡黄底的说明，不挡表单 */
.edit-note {
  margin: 0 0 10px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  border: 1px solid var(--border);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--warn);
}

.db-void {
  padding: 8px 0 16px;
}

.db-void .vt {
  margin: 0 0 6px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

.db-void .vd {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-dim);
}

.db-form :deep(.el-select),
.db-form :deep(.el-input) {
  width: 100%;
}

.db-form .hint {
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-dim);
}
/* 整库复制的提示要和"常规说明"区分开：这一条是在说"你可能会做错事" */
.db-form .hint.warn {
  color: var(--warn);
}

.db-form :deep(.el-form-item) {
  margin-bottom: 10px;
}

/* 和 Navicat 对齐的内页签：常规 / 扩展 / 注释 / SQL 预览 */

/* 扩展页：两栏 + 中间两个搬运按钮 */
.ext-pane { display: flex; flex-direction: column; }
.ext-wrap { display: flex; gap: 8px; min-height: 300px; }
.ext-col { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.ext-title { margin-bottom: 4px; font-size: 12px; color: var(--text-dim); }
.ext-table {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  overflow: hidden;
}
.ext-head {
  display: flex;
  height: 26px;
  align-items: center;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-hover);
  font-size: 11.5px;
  color: var(--text-dim);
}
.ext-body { flex: 1; overflow: auto; max-height: 320px; }
.ext-row {
  display: flex;
  height: 24px;
  align-items: center;
  padding: 0 8px;
  font-size: 12px;
  cursor: default;
  user-select: none;
}
.ext-row:hover { background: var(--bg-hover); }
.ext-row.on { background: var(--accent-soft, var(--bg-hover)); color: var(--text); }
.ec-name { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ec-ver { width: 56px; text-align: right; color: var(--text-dim); }
.ext-empty { padding: 10px 8px; font-size: 11.5px; color: var(--text-faint); }
.ext-mid { display: flex; flex-direction: column; justify-content: center; gap: 8px; }
.ext-mv {
  width: 26px;
  height: 24px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.ext-mv:disabled { color: var(--text-faint); cursor: default; }
.ext-tip { margin-bottom: 6px; font-size: 11.5px; color: var(--text-dim); }

/* 注释页：整页一个文本框，跟 Navicat 一样没有多余说明 */
.note-pane :deep(.el-textarea__inner) { height: 100%; min-height: 320px; }

/* ------------------------------------- SQL Server：文件组 / 文件 / 高级 */
.grp-title { margin: 0 0 6px; font-size: 12px; color: var(--text-dim); }
.grid-tbl {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  overflow: hidden;
}
.grid-head {
  display: flex;
  height: 26px;
  align-items: center;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-hover);
  font-size: 11.5px;
  color: var(--text-dim);
}
.grid-body { overflow: auto; max-height: 190px; }
.grid-body.short { max-height: 110px; }
.grid-row {
  display: flex;
  height: 28px;
  align-items: center;
  padding: 0 8px;
  font-size: 12px;
}
.grid-row:hover { background: var(--bg-hover); }
.grid-row.on { background: var(--accent-soft, var(--bg-hover)); }
.gc-name { flex: 1; min-width: 0; padding-right: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gc-type { width: 64px; }
.gc-fg { width: 110px; }
.gc-flag { width: 56px; text-align: center; }
.grid-empty { padding: 8px; font-size: 11.5px; color: var(--text-faint); }
.grid-row :deep(.el-input__wrapper) { padding: 0 4px; background: transparent; box-shadow: none; }
.grid-row :deep(.el-input__inner) { height: 22px; }
.row-btns { display: flex; gap: 6px; margin: 4px 0 12px; }
.mini-btn {
  width: 24px;
  height: 22px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.mini-btn:hover:not(:disabled) { background: var(--bg-hover); }
.mini-btn:disabled { color: var(--text-faint); cursor: default; }
.file-prop { margin-top: 4px; }
.path-row,
.num-row { display: flex; align-items: center; gap: 6px; width: 100%; }
.unit { font-size: 12px; color: var(--text-dim); }
.file-prop :deep(.el-input-number) { width: 150px; }
.inline { margin-left: 4px; }
.adv-pane { display: flex; gap: 8px; min-height: 300px; }
.adv-list {
  flex: none;
  display: flex;
  flex-direction: column;
  width: 126px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  overflow: auto;
}
.adv-item {
  height: 26px;
  padding: 0 10px;
  border: 0;
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.adv-item:hover { background: var(--bg-hover); }
.adv-item.on { background: var(--accent-soft, var(--bg-hover)); }
.adv-body { flex: 1; min-width: 0; padding: 2px 0; }
.adv-note { margin: 8px 0 0; font-size: 12px; line-height: 1.7; color: var(--text-dim); }

/* SQL 预览的内层页签：更改 / DDL */.subtabs {
  display: flex;
  align-items: center;
  height: 28px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--border-soft);
}
.tbtn.mini { height: 22px; padding: 0 8px; font-size: 11.5px; }

.chg {
  min-height: 200px;
  padding: 8px 0;
}
.chg-row {
  display: flex;
  gap: 10px;
  padding: 3px 2px;
  font-size: 12px;
  line-height: 1.6;
}
.chg-k {
  flex: none;
  width: 76px;
  text-align: right;
  color: var(--text-dim);
}
.chg-v { flex: 1; color: var(--text); word-break: break-all; }

.sqlp {
  margin: 0 0 6px;
  min-height: 160px;
  max-height: 340px;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
}
.sqlp.err { color: var(--danger); }
.sqlp.empty { color: var(--text-faint); font-family: inherit; white-space: normal; }
</style>

<!--
  模板下拉的 popper 是 Teleport 到 body 的，上面那把 scoped 的 data-v 打不到它，
  所以这里另起一个不带 scoped 的块，靠 popper-class 圈地（同 DateField 的 .dt-pop）。
-->
<style>
/*
 * 分组标题默认和选项长得一模一样，两组之间就只剩一层小空隙 ——
 * 看着像 template1 和 landrevive 是同一类东西。压小、压暗、加一条分隔线，
 * 让"基于模板"和"整库复制"分开读。
 */
.db-tpl-pop .el-select-group__title {
  padding: 6px 12px 3px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-dim);
}
.db-tpl-pop .el-select-group + .el-select-group {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--border);
}
</style>
