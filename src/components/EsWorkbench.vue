<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { CaretRight, Plus, Refresh } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import JsonPreview from './JsonPreview.vue'
import { useAppStore } from '../stores/app'
import { copyText, openContextMenu, type MenuEntry } from '../utils/contextMenu'
import { prettyJson } from '../utils/json'
import type { EsApiKind, EsApiResult, EsSearchResult } from '../../electron/types'

/**
 * Elasticsearch 的查询工作台。
 *
 * 版面照关系库的查询窗口来：**上半是查询体，下半是结果网格**。
 * 之前是左右分栏 + 命中卡片（每条形如 `_id / _source 一行`），读起来像日志，
 * 不像在看数据：列对不齐、没法横向比较、也没法一眼看出某字段缺在哪几条上。
 * 现在改成表：列头是 `_source` 里出现过的字段并集，行就是文档，跟查表一个手感。
 *
 * ES 是 schema-less 的，"列"只能从当前这一页的命中去推：谁先出现谁排前面，
 * 某个文档没有这个字段就留空格。列数封顶 60 —— 字段特别宽的索引（GeoServer
 * 那种）几十列已经要横向滚了，再多就是噪音。
 *
 * 增删改查全都走这里：新增文档走工具栏，改是双击行（或右键 → 编辑文档），
 * 删是右键 → 删除文档。改的入口给整份 `_source`，不给单元格 —— 文档是整体写入的，
 * 单元格级编辑会让人误以为能像表那样只改一列。
 */
const props = defineProps<{
  connId: string
  /** 从索引节点打开时带来的默认索引名 */
  table?: string
  /**
   * 嵌进「查询标签」里用：不画自己的工具条和关闭按钮。
   *
   * 查询标签的抬头已经有一条工具条（连接 / 索引 / 方法 / 执行），
   * 里面再套一层 EditorFrame 就是两条工具条叠在一起，还多一个重复的关闭按钮。
   * 嵌进去之后，索引和方法由外层 v-model 驱动，这里只负责查询体 + 结果。
   */
  embedded?: boolean
}>()

const emit = defineEmits<{ close: [] }>()

/** 结构顶层字段数上限。GeoServer 那类索引字段能上百个，多了横向滚不完 */
const MAX_COLS = 60

const store = useAppStore()

const loading = ref(false)
const err = ref('')
const result = ref<EsSearchResult | null>(null)
/** 索引名列表。只留名字：9914 个索引的集群上，元数据字段没人看，留着白占内存 */
const indexNames = ref<string[]>([])
/**
 * 目标索引。做成 model：嵌在查询标签里时由外层工具条的下拉驱动，
 * 单独成页时（双击索引节点）就是组件自己的状态。
 */
const index = defineModel<string>('index', { default: '' })
/** 选中的 API。空/默认 = 搜索 */
const api = defineModel<EsApiKind>('api', { default: 'search' })
const version = ref('')

/**
 * 请求体。做成 model：嵌在查询标签里时由外层按标签保存草稿 ——
 * 标签切走再切回来，写到一半的 DSL 不能没（组件是按标签 id 重挂的）。
 */
const body = defineModel<string>('body', {
  default: '{\n  "query": { "match_all": {} },\n  "size": 50\n}'
})
const from = ref(0)
/** 非搜索 API 的响应原文（表格装不下的都走这里） */
const apiRes = ref<EsApiResult | null>(null)

/**
 * 各 API 的默认请求体。
 *
 * 只用来做"用户没改过就跟着切"：切到 _update_by_query 却还留着 match_all + size，
 * 一点执行就是一条看不懂的 parsing_exception。真正手改过的内容不覆盖 ——
 * 那可能是他正在写的东西。
 */
const API_DEFAULTS: Record<EsApiKind, string> = {
  search: '{\n  "query": { "match_all": {} },\n  "size": 50\n}',
  count: '{\n  "query": { "match_all": {} }\n}',
  updateByQuery:
    '{\n  "query": { "term": { "字段": "值" } },\n  "script": {\n    "source": "ctx._source.字段 = params.v",\n    "params": { "v": "新值" }\n  }\n}',
  deleteByQuery: '{\n  "query": { "term": { "字段": "值" } }\n}',
  createDoc: '{}'
}

const size = computed(() => {
  try {
    const b = JSON.parse(body.value) as { size?: number }
    return Number(b.size ?? 50)
  } catch {
    return 50
  }
})
const total = computed(() => result.value?.total ?? 0)
const shownTo = computed(() => from.value + (result.value?.hits.length ?? 0))
const hasPrev = computed(() => from.value > 0)
const hasNext = computed(() => shownTo.value < total.value)
const aggs = computed(() => result.value?.aggregations ?? '')
/** 下拉候选。做成 computed：索引可能上万个，模板里每次 render 都 map 一遍太浪费 */
const indexOptions = computed(() => indexNames.value.map((n) => ({ label: n, value: n })))

/**
 * 拼出来的请求路径。写在工具条和提示行上 —— 用户选的是"搜索 / 计数"这种语义，
 * 但真发出去的是哪条 URL 必须可见，否则改 / 删类的后果就成了黑箱。
 */
const endpoint = computed(() => {
  const base = index.value ? `/${index.value}` : ''
  switch (api.value) {
    case 'count':
      return `POST ${base}/_count`
    case 'updateByQuery':
      return `POST ${base}/_update_by_query`
    case 'deleteByQuery':
      return `POST ${base}/_delete_by_query`
    case 'createDoc':
      return `POST ${base}/_doc`
    default:
      return `POST ${base}/_search`
  }
})

const isSearch = computed(() => api.value === 'search')

/**
 * 方法下拉的选项。
 *
 * 显示的是「语义 + 真实后缀」：只写「搜索」看不出它发的是 `_search`，
 * 只写 `_search` 又不像给人看的。两项都摆出来，选完路径还会在提示行再写一遍。
 */
const API_OPTIONS: Array<{ value: EsApiKind; label: string }> = [
  { value: 'search', label: '搜索 · _search' },
  { value: 'count', label: '计数 · _count' },
  { value: 'updateByQuery', label: '条件更新 · _update_by_query' },
  { value: 'deleteByQuery', label: '条件删除 · _delete_by_query' },
  { value: 'createDoc', label: '新增文档 · _doc' }
]

const bodyEl = ref<HTMLDivElement | null>(null)
/** 查询体高度（px）。上下拖动分隔条调整，默认给到结果区更宽敞的那一档 */
const editorH = ref(230)

onMounted(() => {
  // 从索引节点进来时带上索引名；嵌在查询标签里时外层已经给过值，不覆盖
  if (!index.value && props.table) index.value = props.table
  // 嵌在查询标签里时，索引候选由外层下拉自己拉过一份 —— 这里再拉一次
  // 等于每切一次标签就多跑一遍 _cat/indices（上万索引的集群上很贵）
  if (!props.embedded) void loadMeta()
  /*
   * 只有"从索引节点点进来"那种才自动跑一次（用户想看的就是这个索引的数据）。
   * 嵌在查询标签里时绝不自动执行：标签是按 id 重挂的，切走再切回来就等于重跑 ——
   * 而方法可能是 _delete_by_query，重跑一次就是又删一批。
   */
  if (index.value && !props.embedded) {
    void loadTypes()
    void run()
  }
})

/** 换 API：请求体还是上一档的默认值就跟着换，改过的保持不动 */
watch(api, (next, prev) => {
  if (body.value.trim() === API_DEFAULTS[prev].trim()) body.value = API_DEFAULTS[next]
  apiRes.value = null
  result.value = null
  err.value = ''
  from.value = 0
})

async function loadMeta(): Promise<void> {
  try {
    const [list, ver] = await store.withSid(props.connId, async (sid) => [
      await window.api.db.esIndices(sid),
      await window.api.db.esVersion(sid)
    ])
    indexNames.value = list.map((i) => i.name)
    version.value = `${ver.number}${ver.distribution === 'opensearch' ? ' · OpenSearch' : ''}`
  } catch (e) {
    err.value = (e as Error).message
  }
}

async function run(): Promise<void> {
  loading.value = true
  err.value = ''
  // 换了结果，旧选中行就指向别的文档了 —— 不回零的话「删除」会删错人
  selRow.value = -1
  try {
    if (isSearch.value) {
      apiRes.value = null
      result.value = await store.withSid(props.connId, (sid) =>
        window.api.db.esSearch(sid, {
          index: index.value || undefined,
          body: body.value,
          from: from.value
        })
      )
      return
    }
    /*
     * 改 / 删类：先确认再发。这两个 API 影响的是成批文档，
     * 手滑点一下执行就是几百条没了，而 ES 没有回滚。
     */
    if (api.value === 'deleteByQuery') {
      const scope = index.value ? `索引 ${index.value}` : '全集群'
      try {
        await ElMessageBox.confirm(
          `将在 ${scope} 上执行 _delete_by_query，命中的文档会被永久删除。确定继续？`,
          '删除文档',
          { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
        )
      } catch {
        loading.value = false
        return
      }
    }
    result.value = null
    apiRes.value = await store.withSid(props.connId, (sid) =>
      window.api.db.esApi(sid, { index: index.value || undefined, api: api.value, body: body.value })
    )
  } catch (e) {
    err.value = (e as Error).message
    result.value = null
    apiRes.value = null
  } finally {
    loading.value = false
  }
}

/**
 * 拉当前索引的字段类型。没选索引（"全部索引"，可能跨多个 mapping）就清空，
 * 表头退回按数据推断。失败不报错 —— 类型只是表头的辅助信息，不能因为它挡住查询。
 */
async function loadTypes(): Promise<void> {
  const idx = index.value
  if (!idx) {
    fieldTypes.value = {}
    return
  }
  try {
    const list = await store.withSid(props.connId, (sid) => window.api.db.esMapping(sid, idx))
    const m: Record<string, string> = {}
    for (const f of list) m[f.name] = f.type
    fieldTypes.value = m
  } catch {
    fieldTypes.value = {}
  }
}

function search(): void {
  from.value = 0
  if (isSearch.value) void loadTypes()
  void run()
}

function prev(): void {
  from.value = Math.max(0, from.value - size.value)
  void run()
}

function next(): void {
  from.value += size.value
  void run()
}

/* -------------------------------------------------------- 结果网格 */

/** 一页命中的 `_source` 解析结果。只解析一次，渲染和取列都复用它 */
const docs = computed(() =>
  (result.value?.hits ?? []).map((h) => {
    let obj: Record<string, unknown> | null = null
    try {
      const p = JSON.parse(h.source) as unknown
      if (p && typeof p === 'object' && !Array.isArray(p)) obj = p as Record<string, unknown>
    } catch {
      obj = null
    }
    return { hit: h, obj }
  })
)

/** 本页所有文档顶层字段的并集（去重、按出现顺序） */
const allFields = computed<string[]>(() => {
  const keys: string[] = []
  const seen = new Set<string>()
  for (const d of docs.value) {
    if (!d.obj) continue
    for (const k of Object.keys(d.obj)) {
      if (seen.has(k)) continue
      seen.add(k)
      keys.push(k)
    }
  }
  return keys
})

/** 实际铺成列的字段：封顶 MAX_COLS，其余只报数 */
const fieldKeys = computed(() => allFields.value.slice(0, MAX_COLS))

/**
 * 字段名 → 类型。来源优先 mapping（权威），取不到再从本页数据反推。
 *
 * 为什么要有类型：没选具体索引（"全部索引"）时拿不到 mapping，但用户仍然需要
 * 知道这一列是什么东西 —— 尤其 ES 里 `keyword` 和 `text` 看着一模一样，
 * 排序和聚合能不能用却完全不同。没有 mapping 就按第一条非空值猜个大概。
 */
const fieldTypes = ref<Record<string, string>>({})

function guessType(k: string): string {
  for (const d of docs.value) {
    const v = d.obj?.[k]
    if (v === undefined || v === null) continue
    if (Array.isArray(v)) return 'array'
    if (typeof v === 'object') return 'object'
    if (typeof v === 'boolean') return 'boolean'
    if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'float'
    return 'text'
  }
  return ''
}

/** 表头两行：字段名 + 类型（拿不到映射且推断不出时只有字段名） */
const headers = computed(() => fieldKeys.value.map((name) => ({ name, type: fieldTypes.value[name] || guessType(name) })))

/** 单元格文本：对象 / 数组压成一行 JSON，其余照原样；空值留空 */
function cellText(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** 选中的行（0 基，基于本页）。右键菜单和删除都认它 */
const selRow = ref(-1)

function rowMenu(e: MouseEvent, i: number): void {
  const d = docs.value[i]
  if (!d) return
  selRow.value = i
  const h = d.hit
  const items: MenuEntry[] = [
    { label: '查看原文', action: () => peek(`文档 ${h.id}`, h.source) },
    { label: '编辑文档', action: () => openEdit(h.id, h.source) },
    { separator: true },
    { label: '复制 _id', action: () => copyText(h.id) },
    { label: '复制 _source', action: () => copyText(prettyJson(h.source)) },
    { separator: true },
    { label: '删除文档', danger: true, action: () => void dropDoc(h.id) }
  ]
  openContextMenu(e, items)
}

/* ------------------------------------------------------------ 文档 CRUD */

/** 编辑框：id 空 = 新增；text 是 _source 原文 */
const editing = ref<{ id: string; text: string } | null>(null)
const editOpen = ref(false)
const saving = ref(false)
const peeking = ref<{ title: string; text: string } | null>(null)
const peekOpen = ref(false)
const aggOpen = ref(false)

/**
 * 按索引 mapping 拼一份新增文档的骨架。
 *
 * 为什么不是写死一个 `{"title": "…"}`：那跟当前索引半点关系没有，用户还得自己去
 * 别的地方查字段名。mapping 里已经有全部的字段路径（`flattenProps` 拍平成点号），
 * 直接拿来就能拼出层级结构 —— 值一律给 null，因为 null 对任何 ES 类型都合法
 * （写进去会被当成"该字段缺省"），而空字符串塞进 date / 数值字段会直接报 mapping 错。
 *
 * 不做截断：字段多的索引骨架就长一点，那是这个索引本来的样子；截一半再让用户
 * 自己去补，等于把机器该干的活推给人。CodeMirror 是视口渲染，几千行也不卡。
 */
function skeletonOf(fields: { name: string }[]): string {
  const root: Record<string, unknown> = {}
  for (const f of fields) {
    const parts = f.name.split('.').filter(Boolean)
    if (!parts.length) continue
    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      const next = cur[seg]
      if (!next || typeof next !== 'object') cur[seg] = {}
      cur = cur[seg] as Record<string, unknown>
    }
    const leaf = parts[parts.length - 1]
    if (cur[leaf] === undefined) cur[leaf] = null
  }
  return JSON.stringify(root, null, 2)
}

async function openNew(): Promise<void> {
  const idx = index.value
  if (!idx) {
    ElMessage.warning('先选一个索引，再新增文档')
    return
  }
  let text = '{}'
  try {
    const fields = await store.withSid(props.connId, (sid) => window.api.db.esMapping(sid, idx))
    const sk = skeletonOf(fields)
    if (sk !== '{}') text = sk
  } catch {
    // 拿不到 mapping（权限 / 索引刚建还没刷出来）不算错，退化成空文档
  }
  editing.value = { id: '', text }
  editOpen.value = true
}

function openEdit(id: string, source: string): void {
  editing.value = { id, text: source }
  editOpen.value = true
}

/** 工具栏「编辑」：作用在选中的那一行上（工具栏够不着行上的双击，给个不靠鼠标的入口） */
function editSelected(): void {
  const d = docs.value[selRow.value]
  if (!d) return
  openEdit(d.hit.id, d.hit.source)
}

function deleteSelected(): void {
  const d = docs.value[selRow.value]
  if (!d) return
  void dropDoc(d.hit.id)
}

function peek(title: string, text: string): void {
  peeking.value = { title, text }
  peekOpen.value = true
}

async function saveDoc(): Promise<void> {
  if (!editing.value || !index.value) return
  saving.value = true
  try {
    await store.withSid(props.connId, (sid) =>
      window.api.db.esPutDoc(sid, {
        index: index.value,
        id: editing.value!.id || undefined,
        doc: editing.value!.text
      })
    )
    ElMessage.success(editing.value.id ? '文档已更新' : '文档已新增')
    editOpen.value = false
    // 刚写进去的文档默认搜不到（ES 是近实时），必须显式 refresh 一次再重查
    await store.withSid(props.connId, (sid) => window.api.db.esRefresh(sid, index.value))
    await run()
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    saving.value = false
  }
}

async function dropDoc(id: string): Promise<void> {
  if (!index.value) return
  try {
    await ElMessageBox.confirm(`删除文档 ${id || '（空 id）'}？此操作不可撤销。`, '删除文档', {
      type: 'warning'
    })
  } catch {
    return
  }
  try {
    await store.withSid(props.connId, (sid) => window.api.db.esDeleteDoc(sid, index.value, id))
    ElMessage.success('文档已删除')
    // DELETE 同样是近实时：不 refresh 的话刚删的文档还会出现在下一条查询里
    await store.withSid(props.connId, (sid) => window.api.db.esRefresh(sid, index.value))
    await run()
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}

/* ------------------------------------------------------------ 分栏拖拽 */

function startDrag(e: PointerEvent): void {
  const startY = e.clientY
  const startH = editorH.value
  const maxH = Math.max(160, (bodyEl.value?.clientHeight ?? 600) - 150)
  const move = (ev: PointerEvent): void => {
    editorH.value = Math.min(maxH, Math.max(110, startH + ev.clientY - startY))
  }
  const up = (): void => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

function close(): void {
  emit('close')
}

/**
 * 嵌在查询标签里时，外层工具条的「执行」按钮和 Ctrl+Enter 都得能驱动它 ——
 * 请求体在组件内部，外层没有别的入口。
 */
defineExpose({ run, search })

/**
 * 打开当前索引的「设置 / 映射」设计器。
 *
 * 这个入口原来只有树上的右键菜单（设计映射），在工作台里查着数据想改副本数或
 * 加个字段，得切回左侧树再右键 —— 顺手的路径太绕。这里直接带着当前索引开标签页，
 * 和树上的入口指向同一个组件、同一个编辑器标签（同连接同索引会被去重激活）。
 */
function openSettings(): void {
  const idx = index.value
  if (!idx) {
    ElMessage.warning('先选一个索引')
    return
  }
  store.openEditorTab({
    connId: props.connId,
    title: `编辑索引 ${idx}`,
    editor: { form: 'esIndex', name: idx }
  })
}
</script>

<template>
  <!--
    嵌在查询标签里时不用 EditorFrame：外层抬头已经有一条工具条，
    再套一层就是两条叠在一起、外加一个重复的关闭按钮。
    用动态组件而不是复制一份 body 模板 —— 查询体 + 结果网格是同一套逻辑，
    复制出去改一处漏一处。
  -->
  <component
    :is="embedded ? 'div' : EditorFrame"
    v-bind="embedded ? { class: 'embed' } : { flush: true }"
    @close="close"
  >
    <template v-if="!embedded" #bar>
      <button class="wbtn primary" :disabled="loading" title="执行（Ctrl+Enter）" @click="search">
        <el-icon><CaretRight /></el-icon><span>执行</span>
      </button>
      <button class="wbtn" title="重跑一次" @click="run">
        <el-icon><Refresh /></el-icon><span>刷新</span>
      </button>
      <template v-if="isSearch">
        <button class="wbtn" title="在当前索引新增文档" @click="openNew">
          <el-icon><Plus /></el-icon><span>新增文档</span>
        </button>
        <button class="wbtn" :disabled="selRow < 0" title="编辑选中的文档（也可以双击行）" @click="editSelected">
          编辑
        </button>
        <button class="wbtn danger" :disabled="selRow < 0" title="删除选中的文档" @click="deleteSelected">
          删除
        </button>
        <button v-if="aggs" class="wbtn" title="查看聚合结果" @click="aggOpen = true">聚合</button>
      </template>
      <span class="wsep" />
      <span class="meta">索引</span>
      <!--
        这里必须是 el-select-v2（虚拟列表）。之前是普通 el-select + 9914 个
        el-option：每个 option 都是一个组件实例，一次性挂上去直接把主线程堵死，
        界面表现为整窗口卡住。v2 只渲染可视区那十几项，上万索引也不卡。
      -->
      <el-select-v2
        v-model="index"
        size="small"
        class="idx"
        :options="indexOptions"
        filterable
        allow-create
        clearable
        placeholder="全部索引"
        @change="search"
      />
      <span class="meta">方法</span>
      <el-select v-model="api" size="small" class="api" @change="search">
        <el-option v-for="o in API_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <button
        class="wbtn"
        :disabled="!index"
        title="修改这个索引的 settings / mapping"
        @click="openSettings"
      >
        设置
      </button>
      <span v-if="version" class="ver">{{ version }}</span>
    </template>
    <div ref="bodyEl" class="body">
      <!-- 上半：查询体 -->
      <div class="editor" :style="{ height: editorH + 'px' }">
        <div class="pane-title">
          请求体（JSON）
          <span class="ep">{{ endpoint }}</span>
        </div>
        <div class="cm">
          <JsonPreview
            :value="body"
            :dark="store.theme === 'dark'"
            :font-size="store.config.settings.fontSize"
            editable
            @update:value="body = $event"
            @commit="search"
          />
        </div>
        <div class="hintbar">
          Ctrl+Enter 执行 · {{ endpoint }}
          <template v-if="!isSearch"> · 改 / 删类操作没有回滚，先在小范围上试</template>
        </div>
      </div>

      <div class="split" title="拖动调整高度" @pointerdown.prevent="startDrag" />

      <!-- 下半：结果网格 -->
      <div class="result">
        <div class="pane-title">
          结果
          <span v-if="result" class="stat">
            命中 {{ result.total }}{{ result.totalRelation === 'gte' ? '+' : '' }} · 用时
            {{ result.tookMs }} ms
          </span>
          <span v-if="apiRes" class="stat">完成 · 用时 {{ apiRes.tookMs }} ms</span>
          <span v-if="loading" class="stat dim">执行中…</span>
          <span class="sp" />
          <span v-if="result && fieldKeys.length" class="stat dim">
            {{ result.hits.length }} 行 × {{ allFields.length }} 列<template v-if="allFields.length > fieldKeys.length">（只显示前 {{ fieldKeys.length }} 列）</template>
          </span>
        </div>

        <div v-if="err" class="err">{{ err }}</div>
        <!-- 非搜索类 API：响应是各种形状的 JSON（updated / deleted / _id …），
             硬塞进二维表只会每列一个特判，直接给原文 -->
        <div v-else-if="apiRes" class="raw">
          <JsonPreview
            :value="apiRes.raw"
            :dark="store.theme === 'dark'"
            :font-size="store.config.settings.fontSize"
          />
        </div>
        <div v-else-if="!result" class="empty">点「执行」运行 {{ endpoint }}</div>
        <div v-else-if="!result.hits.length" class="empty">没有命中</div>
        <div v-else class="gwrap">
          <table class="gtable">
            <thead>
              <tr>
                <th class="gutter">#</th>
                <th>_id</th>
                <th
                  v-for="h in headers"
                  :key="h.name"
                  class="fth"
                  :title="h.type ? `${h.name} · ${h.type}` : h.name"
                >
                  <span class="hname">{{ h.name }}</span>
                  <span v-if="h.type" class="htype">{{ h.type }}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(d, i) in docs"
                :key="d.hit.id || i"
                :class="{ on: selRow === i }"
                @click="selRow = i"
                @dblclick="openEdit(d.hit.id, d.hit.source)"
                @contextmenu.prevent="rowMenu($event, i)"
              >
                <td class="gutter">{{ from + i + 1 }}</td>
                <td class="mono" :title="`${d.hit.id} · ${d.hit.index}${d.hit.score !== null ? ' · score ' + d.hit.score : ''}`">
                  <span class="cv">{{ d.hit.id }}</span>
                </td>
                <td
                  v-for="k in fieldKeys"
                  :key="k"
                  :class="{ mono: typeof d.obj?.[k] === 'object' }"
                  :title="cellText(d.obj?.[k])"
                >
                  <span class="cv" :class="{ nullv: d.obj?.[k] === null || d.obj?.[k] === undefined }">
                    {{ cellText(d.obj?.[k]) }}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 分页只对 _search 有意义：_count 是一条数，改删类是一条汇总 -->
        <div v-if="isSearch && result" class="pager">
          <button class="wbtn" :disabled="!hasPrev" @click="prev">上一页</button>
          <button class="wbtn" :disabled="!hasNext" @click="next">下一页</button>
          <span class="hint">
            from {{ from }} · 本页 {{ result?.hits.length ?? 0 }} 条
            <template v-if="result"> · 共 {{ result.total }}{{ result.totalRelation === 'gte' ? '+' : '' }}</template>
          </span>
        </div>
      </div>
    </div>

    <!-- 文档编辑弹窗 -->
    <el-dialog v-model="editOpen" :title="editing?.id ? '编辑文档' : '新增文档'" width="760px" destroy-on-close>
      <div v-if="editing" class="dlg-cm tall">
        <JsonPreview
          :value="editing.text"
          :dark="store.theme === 'dark'"
          :font-size="store.config.settings.fontSize"
          editable
          @update:value="editing.text = $event"
        />
      </div>
      <div v-if="editing && !editing.id" class="dlg-tip">
        字段来自索引 mapping 的完整清单，值都是 null（null = 这个字段不写入）；填好值再保存。
      </div>
      <template #footer>
        <el-button @click="editOpen = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveDoc">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="peekOpen" :title="peeking?.title ?? '文档'" width="760px" destroy-on-close>
      <div v-if="peeking" class="dlg-cm tall">
        <JsonPreview :value="peeking.text" :dark="store.theme === 'dark'" :font-size="store.config.settings.fontSize" />
      </div>
    </el-dialog>

    <el-dialog v-model="aggOpen" title="聚合结果" width="640px" destroy-on-close>
      <div class="dlg-cm">
        <JsonPreview :value="aggs" :dark="store.theme === 'dark'" :font-size="store.config.settings.fontSize" />
      </div>
    </el-dialog>
  </component>
</template>

<style scoped>
.body {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-panel);
}
.editor {
  flex: 0 0 auto;
  min-height: 110px;
  display: flex;
  flex-direction: column;
}
.split {
  flex: 0 0 auto;
  height: 5px;
  cursor: row-resize;
  background: var(--bg-panel-2);
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
}
.split:hover {
  background: var(--accent-soft);
}
.result {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.pane-title {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 26px;
  padding: 0 10px;
  font-size: 12px;
  color: var(--text-dim);
  background: var(--bg-panel-2);
  border-bottom: 1px solid var(--border);
}
.sp {
  flex: 1;
}
.stat {
  font-size: 11px;
  color: var(--accent);
}
/* 拼出来的请求路径：等宽、弱色，跟状态数字区分开 */
.ep {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
}
.stat.dim {
  color: var(--text-faint);
}
.cm {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
.hintbar {
  flex: none;
  height: 26px;
  display: flex;
  align-items: center;
  padding: 0 10px;
  font-size: 11px;
  color: var(--text-faint);
  border-top: 1px solid var(--border);
}

/* ---- 结果网格 ---- */
.gwrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}
.gtable {
  border-collapse: separate;
  border-spacing: 0;
  width: max-content;
  min-width: 100%;
  font-size: 12px;
  color: var(--text);
}
.gtable th,
.gtable td {
  height: 26px;
  padding: 0 8px;
  border-right: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 320px;
}
/* 单元格内容自己承担省略：td 上的 text-overflow 对面里这个 display:block 的
   span 不生效，长文本会把整列撑开（`user.name` 这种对象压成 JSON 时尤其明显） */
.cv {
  display: block;
  max-width: 304px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gtable th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-panel-2);
  font-weight: 500;
  font-size: 11px;
  color: var(--text-dim);
}
/* 字段列表头：字段名一行、类型一行。th 的 26px 固定高装不下两行，
   这里放开高度并压紧上下 padding，整体表头高度只比原来多一点。 */
.gtable th.fth {
  height: auto;
  padding-top: 4px;
  padding-bottom: 4px;
  vertical-align: bottom;
}
.hname {
  display: block;
}
.htype {
  display: block;
  margin-top: 1px;
  font-size: 10px;
  font-weight: 400;
  line-height: 1.2;
  color: var(--text-faint);
  font-family: var(--font-mono);
}
.gtable .gutter {
  position: sticky;
  left: 0;
  z-index: 1;
  width: 46px;
  min-width: 46px;
  text-align: right;
  color: var(--text-faint);
  background: var(--bg-panel);
}
.gtable th.gutter {
  z-index: 3;
  background: var(--bg-panel-2);
  text-align: center;
}
.gtable tbody tr:hover td {
  background: var(--bg-hover);
}
.gtable tbody tr.on td {
  background: var(--accent-soft);
}
.gtable tbody tr.on td.gutter {
  color: var(--accent);
}
.mono {
  font-family: var(--font-mono);
  font-size: 11px;
}
.nullv {
  color: var(--text-faint);
}
.empty,
.err {
  flex: 1 1 auto;
  padding: 16px;
  font-size: 12px;
  color: var(--text-faint);
}
.err {
  color: var(--danger);
  white-space: pre-wrap;
  word-break: break-all;
}
/* 非搜索 API 的响应原文：占满结果区，内部自己滚（JsonPreview 是 CodeMirror 视口） */
.raw {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
.raw :deep(.json-preview) {
  height: 100%;
}
.pager {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  border-top: 1px solid var(--border);
}
.hint {
  font-size: 11px;
  color: var(--text-faint);
}
.wbtn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}
.wbtn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.wbtn:disabled {
  opacity: 0.4;
  cursor: default;
}
.wbtn.primary {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
}
.wbtn.danger:hover:not(:disabled) {
  border-color: var(--danger);
  color: var(--danger);
}
.wsep {
  width: 1px;
  height: 16px;
  background: var(--border);
  margin: 0 2px;
}
.meta {
  font-size: 12px;
  color: var(--text-dim);
}
.idx {
  width: 200px;
}
.api {
  width: 186px;
}
/* 嵌在查询标签里：外层 .editor-area 已经是 flex 列，这里只要吃掉剩下的高度 */
.embed {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.ver {
  font-size: 11px;
  color: var(--text-faint);
  margin-left: auto;
}
/* 弹窗里的 JSON 编辑区。
   高度必须跟视口走（min(vh, 上限)），写死 px 在 1080p 上太小、在小屏上又会顶出窗口。
   `:deep(.json-preview)` 这行是关键：JsonPreview 的根节点自带 height:132px
   （那是给结果网格行内编辑用的固定高度），父级不覆盖的话编辑器只长到 132px，
   下面留一大片空白 —— 之前弹窗"不铺满"就是这个原因。 */
.dlg-cm {
  height: min(58vh, 460px);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}
.dlg-cm.tall {
  height: min(66vh, 560px);
}
.dlg-cm :deep(.json-preview) {
  height: 100%;
}
.dlg-tip {
  margin-top: 8px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-faint);
}
</style>
