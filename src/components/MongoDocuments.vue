<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Delete, Plus, Refresh } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import JsonPreview from './JsonPreview.vue'
import { useAppStore } from '../stores/app'
import type { DocPage } from '../../electron/types'

/**
 * MongoDB 集合的文档视图。
 *
 * 和「表数据」标签页（DataGrid）分开写的原因：
 *   · 表数据是定列 + 可编辑单元格；文档是 schema-less，字段并集每页都可能不一样，
 *     改一条文档要走 `replaceOne` 而不是 `update 表 set 列=值`，两套模型揉不到一起。
 *   · 分页语义也不同：SQL 侧可以 count + offset，这里靠 skip/limit，
 *     翻页超过总数时 MongoDB 不报错、只返回空页，得自己收住。
 *
 * 视图形态照 Navicat 的两种：表格（每条一行，字段当列）和 JSON（每条的原文）。
 * 文档的嵌套值在表格里显示成 `(Document) 3 字段` / `(Array) 5`，点开看原文 ——
 * 矩阵里塞子行会把列宽和分页全带歪，弹一个只读 JSON 反而更快。
 */
const props = defineProps<{
  connId: string
  database?: string
  collection: string
}>()

const emit = defineEmits<{ close: [] }>()

const store = useAppStore()

const loading = ref(false)
const err = ref('')
const page = ref<DocPage | null>(null)
const view = ref<'table' | 'json'>('table')

/** 过滤器 / 排序都是 EJSON 文本，直接透传给主进程解析 */
const filter = ref('')
const sort = ref('')
const limit = ref(200)
const skip = ref(0)

/** 选中行（按 docs 下标） */
const picked = ref<Set<number>>(new Set())

/**
 * 文档编辑对话框：editing.id 为空表示新增。
 * 显式用 editOpen 控制显隐 —— el-dialog 的 v-model 会往里写 false，
 * 直接绑对象的话关闭后编辑内容就被覆盖了。
 */
const editing = ref<{ id: string; text: string; title: string } | null>(null)
const editOpen = ref(false)
const saving = ref(false)

/** 只读查看某条 / 某个字段的 JSON */
const peeking = ref<{ title: string; text: string } | null>(null)
const peekOpen = ref(false)

const db = computed(() => props.database ?? '')
const total = computed(() => page.value?.total ?? 0)
const fields = computed(() => page.value?.fields ?? [])
const docs = computed(() => page.value?.docs ?? [])
const ids = computed(() => page.value?.ids ?? [])
const shownTo = computed(() => skip.value + docs.value.length)
const hasPrev = computed(() => skip.value > 0)
const hasNext = computed(() => shownTo.value < total.value)

/**
 * 底部那条 find 语句 —— 照 Navicat 的做法，把当前视图对应的命令写出来，
 * 想搬去 mongo shell 或自己的脚本时直接复制。
 */
const findStmt = computed(() => {
  const f = filter.value.trim() || '{}'
  const s = sort.value.trim()
  return `db.getCollection("${props.collection}").find(${f})${s ? `.sort(${s})` : ''}.limit(${limit.value}).skip(${skip.value})`
})

async function load(): Promise<void> {
  if (!db.value) {
    err.value = '没有选中库：MongoDB 的集合必须挂在某个库下'
    return
  }
  loading.value = true
  err.value = ''
  try {
    page.value = await store.withSid(props.connId, (sid) =>
      window.api.db.mongoDocuments(sid, db.value, props.collection, {
        skip: skip.value,
        limit: limit.value,
        filter: filter.value || undefined,
        sort: sort.value || undefined
      })
    )
    picked.value = new Set()
  } catch (e) {
    // 过滤器写错是最常见的一种，原文回显比"加载失败"有用得多
    err.value = (e as Error).message
    page.value = null
  } finally {
    loading.value = false
  }
}

function search(): void {
  skip.value = 0
  void load()
}

function prev(): void {
  skip.value = Math.max(0, skip.value - limit.value)
  void load()
}

function next(): void {
  skip.value += limit.value
  void load()
}

function close(): void {
  emit('close')
}

/** 单元格里怎么显示：空值压暗，对象/数组走 JSON 单行 */
function cellText(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return `(Array) ${v.length} 项`
  if (typeof v === 'object') {
    const n = Object.keys(v as Record<string, unknown>).length
    return `(Document) ${n} 字段`
  }
  return String(v)
}

function cellClass(v: unknown): string {
  if (v === null || v === undefined) return 'nul'
  if (typeof v === 'number' || typeof v === 'boolean') return 'num'
  if (typeof v === 'object') return 'obj'
  return ''
}

/* ------------------------------------------------------------- 选中与增删改 */

function togglePick(i: number): void {
  const s = new Set(picked.value)
  if (s.has(i)) s.delete(i)
  else s.add(i)
  picked.value = s
}

function toggleAll(): void {
  if (picked.value.size === docs.value.length) picked.value = new Set()
  else picked.value = new Set(docs.value.map((_, i) => i))
}

/** 新增：给一个空模板，用户填字段名和值 */
function startInsert(): void {
  editing.value = { id: '', text: '{\n  \n}', title: `在 ${props.collection} 中新建文档` }
  editOpen.value = true
}

/** 编辑：把整条文档原文塞进编辑器 */
function startEdit(i: number): void {
  const doc = docs.value[i]
  if (!doc) return
  editing.value = {
    id: ids.value[i] ?? '',
    text: JSON.stringify(doc, null, 2),
    title: `编辑文档 ${i + 1}`
  }
  editOpen.value = true
}

/** 双击单元格：对象/数组看原文，标量直接进整条编辑 */
function onCellDbl(i: number, f: string): void {
  const v = docs.value[i]?.[f]
  if (v !== null && typeof v === 'object') {
    peeking.value = { title: f, text: JSON.stringify(v, null, 2) }
    peekOpen.value = true
    return
  }
  startEdit(i)
}

async function saveDoc(): Promise<void> {
  const ed = editing.value
  if (!ed) return
  saving.value = true
  try {
    if (ed.id) {
      await store.withSid(props.connId, (sid) =>
        window.api.db.mongoReplace(sid, {
          database: db.value,
          collection: props.collection,
          id: ed.id,
          doc: ed.text
        })
      )
      ElMessage.success('文档已保存')
    } else {
      await store.withSid(props.connId, (sid) =>
        window.api.db.mongoInsert(sid, {
          database: db.value,
          collection: props.collection,
          doc: ed.text
        })
      )
      ElMessage.success('文档已插入')
    }
    editOpen.value = false
    editing.value = null
    await load()
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    saving.value = false
  }
}

async function removePicked(): Promise<void> {
  const list = [...picked.value].map((i) => ids.value[i]).filter(Boolean)
  if (!list.length) return
  try {
    await ElMessageBox.confirm(
      `删除选中的 ${list.length} 条文档？删除后不能恢复。`,
      '删除文档',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  try {
    const n = await store.withSid(props.connId, (sid) =>
      window.api.db.mongoDelete(sid, db.value, props.collection, list)
    )
    ElMessage.success(`已删除 ${n} 条`)
    await load()
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}

onMounted(() => {
  // load() 自己把失败写进 err.value（面板里那块红字），这里不必再弹一条
  void load()
})
</script>

<template>
  <EditorFrame flush @close="close">
    <template #bar>
      <span class="title">{{ collection }}</span>
      <span class="sep" />
      <button class="tb" :disabled="loading" title="刷新" @mousedown.prevent @click="load">
        <el-icon><Refresh /></el-icon>
        刷新
      </button>
      <button class="tb" title="新建文档" @mousedown.prevent @click="startInsert">
        <el-icon><Plus /></el-icon>
        新建文档
      </button>
      <button
        class="tb danger"
        :disabled="!picked.size"
        :title="picked.size ? `删除选中的 ${picked.size} 条` : '先勾选要删的文档'"
        @mousedown.prevent="removePicked"
      >
        <el-icon><Delete /></el-icon>
        删除
      </button>
      <span class="sep" />
      <button class="tb" :class="{ on: view === 'table' }" @mousedown.prevent="view = 'table'">
        表格
      </button>
      <button class="tb" :class="{ on: view === 'json' }" @mousedown.prevent="view = 'json'">
        JSON
      </button>
    </template>

    <div class="wrap">
      <!-- 过滤条：照着 MongoDB 的 shell 写法，用户不用学新语法 -->
      <div class="filter">
        <label>
          过滤
          <input
            v-model="filter"
            class="inp grow"
            spellcheck="false"
            placeholder='{"status":"在用"} 或 {"createTime":{"$gte":{"$date":"2026-01-01T00:00:00Z"}}}'
            @keydown.enter.prevent="search"
          />
        </label>
        <label>
          排序
          <input
            v-model="sort"
            class="inp"
            spellcheck="false"
            placeholder='{"_id":-1}'
            @keydown.enter.prevent="search"
          />
        </label>
        <label>
          每页
          <input v-model.number="limit" class="inp tiny" type="number" min="1" max="1000" />
        </label>
        <button class="tb primary" :disabled="loading" @mousedown.prevent="search">查询</button>
        <span class="sp" />
        <button class="tb" :disabled="!hasPrev || loading" @mousedown.prevent="prev">上一页</button>
        <button class="tb" :disabled="!hasNext || loading" @mousedown.prevent="next">下一页</button>
      </div>

      <div v-if="err" class="err">{{ err }}</div>

      <!-- 表格视图：字段并集当表头。文档是 schema-less，同一个集合里字段可能不一样，
           没有的字段留空格，不做补默认值 —— 补了就看不出"这条没有这个字段" -->
      <div v-else-if="view === 'table'" class="grid-wrap">
        <table class="grid">
          <thead>
            <tr>
              <th class="pick">
                <input
                  type="checkbox"
                  :checked="picked.size > 0 && picked.size === docs.length"
                  @change="toggleAll"
                />
              </th>
              <th class="idx">#</th>
              <th v-for="f in fields" :key="f">{{ f }}</th>
              <th class="ops"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(d, i) in docs" :key="i" :class="{ sel: picked.has(i) }">
              <td class="pick">
                <input type="checkbox" :checked="picked.has(i)" @change="togglePick(i)" />
              </td>
              <td class="idx">{{ skip + i + 1 }}</td>
              <td
                v-for="f in fields"
                :key="f"
                :class="cellClass(d[f])"
                :title="cellText(d[f])"
                @dblclick="onCellDbl(i, f)"
              >
                <span class="clip">{{ cellText(d[f]) }}</span>
              </td>
              <td class="ops">
                <button class="mini" @mousedown.prevent="startEdit(i)">编辑</button>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!docs.length && !loading" class="empty">这个条件下没有文档</div>
      </div>

      <!-- JSON 视图：每条一个块，方便整段复制 / 对照结构 -->
      <div v-else class="json-wrap">
        <div v-for="(d, i) in docs" :key="i" class="docbox">
          <div class="docbar">
            <span class="no">#{{ skip + i + 1 }}</span>
            <span class="sp" />
            <button class="mini" @mousedown.prevent="startEdit(i)">编辑</button>
          </div>
          <div class="doc-json">
            <JsonPreview
              :value="JSON.stringify(d, null, 2)"
              :dark="store.theme === 'dark'"
              :font-size="store.config.settings.fontSize"
            />
          </div>
        </div>
        <div v-if="!docs.length && !loading" class="empty">这个条件下没有文档</div>
      </div>
    </div>

    <template #footer>
      <span class="foot">
        <template v-if="loading">正在读取…</template>
        <template v-else>
          共 {{ total }} 条<template v-if="total"> · 当前 {{ skip + 1 }}–{{ shownTo }}</template>
        </template>
        <span class="stmt" :title="findStmt">{{ findStmt }}</span>
      </span>
    </template>
  </EditorFrame>

  <!-- 文档编辑：直接编辑 EJSON 原文，比一堆动态表单输入框更贴近 MongoDB 的用法 -->
  <el-dialog
    v-model="editOpen"
    :title="editing?.title"
    width="720px"
    append-to-body
    destroy-on-close
  >
    <textarea v-if="editing" v-model="editing.text" class="jsonedit" spellcheck="false" />
    <template #footer>
      <button class="tb" @mousedown.prevent="editOpen = false">取消</button>
      <button class="tb primary" :disabled="saving" @mousedown.prevent="saveDoc">
        {{ saving ? '保存中…' : '保存' }}
      </button>
    </template>
  </el-dialog>

  <!-- 只读查看嵌套值 -->
  <el-dialog v-model="peekOpen" :title="peeking?.title" width="640px" append-to-body>
    <div v-if="peeking" class="peek-json">
      <JsonPreview
        :value="peeking.text"
        :dark="store.theme === 'dark'"
        :font-size="store.config.settings.fontSize"
      />
    </div>
  </el-dialog>
</template>

<style scoped>
.title {
  font-weight: 600;
  color: var(--fg);
  padding: 0 4px;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  margin: 0 6px;
}

.tb {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-2, var(--fg));
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}

.tb:hover:not(:disabled) {
  background: var(--hover, rgba(127, 127, 127, 0.12));
}

.tb.on {
  background: var(--sel, rgba(64, 128, 255, 0.16));
  color: var(--accent, #2f6fed);
}

.tb.primary {
  border-color: var(--border);
}

.tb.danger:hover:not(:disabled) {
  color: #d9534f;
}

.tb:disabled {
  opacity: 0.45;
  cursor: default;
}

.mini {
  padding: 1px 6px;
  border: 1px solid transparent;
  border-radius: 3px;
  background: transparent;
  color: var(--accent, #2f6fed);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.mini:hover {
  background: var(--hover, rgba(127, 127, 127, 0.12));
}

.wrap {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.filter {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
}

.filter label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--fg-2, var(--fg));
}

.inp {
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-2, transparent);
  color: var(--fg);
  font: inherit;
  font-size: 12.5px;
  width: 200px;
}

.inp.grow {
  width: 460px;
}

.inp.tiny {
  width: 76px;
}

.sp {
  flex: 1;
}

.err {
  margin: 12px;
  padding: 10px 12px;
  border: 1px solid #d9534f;
  border-radius: 4px;
  color: #d9534f;
  font-size: 12.5px;
  white-space: pre-wrap;
  word-break: break-word;
}

.grid-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.grid {
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12.5px;
  width: max-content;
  min-width: 100%;
}

.grid th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg-2, var(--bg));
  border-bottom: 1px solid var(--border);
  border-right: 1px solid var(--border);
  padding: 6px 10px;
  text-align: left;
  font-weight: 600;
  white-space: nowrap;
}

.grid td {
  border-bottom: 1px solid var(--border);
  border-right: 1px solid var(--border);
  padding: 5px 10px;
  max-width: 380px;
  vertical-align: top;
}

.grid tr.sel td {
  background: var(--sel, rgba(64, 128, 255, 0.1));
}

.grid td .clip {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.grid td.nul {
  color: var(--fg-3, #888);
  font-style: italic;
}

.grid td.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.grid td.obj {
  color: var(--accent, #2f6fed);
}

.pick {
  width: 28px;
  text-align: center;
}

.idx {
  width: 56px;
  color: var(--fg-3, #888);
  text-align: right;
  white-space: nowrap;
}

.ops {
  width: 56px;
  white-space: nowrap;
}

.json-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px;
}

.docbox {
  margin-bottom: 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-2, transparent);
}

.docbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  color: var(--fg-3, #888);
}

.doc {
  margin: 0;
  padding: 10px 12px;
  font-family: var(--mono, ui-monospace, Consolas, monospace);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

/* JSON 视图里每条文档用一个有界的预览框：CodeMirror 需要确定的高度才能滚动，
   深层嵌套配合 gutter 折叠/展开。底色交给 docbox，跟原来的 <pre> 视觉一致。 */
.doc-json {
  height: min(50vh, 320px);
}
.doc-json :deep(.json-preview) {
  height: 100%;
  background: transparent;
}

/* peek 弹框同理，给一个比详情区更高的框，方便看嵌套结构 */
.peek-json {
  height: min(60vh, 480px);
}
.peek-json :deep(.json-preview) {
  height: 100%;
}

.jsonedit {
  width: 100%;
  height: 380px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-2, transparent);
  color: var(--fg);
  font-family: var(--mono, ui-monospace, Consolas, monospace);
  font-size: 12.5px;
  line-height: 1.55;
  resize: vertical;
}

.empty {
  padding: 40px;
  text-align: center;
  color: var(--fg-3, #888);
  font-size: 12.5px;
}

.foot {
  display: inline-flex;
  align-items: center;
  gap: 16px;
  font-size: 12.5px;
  color: var(--fg-2, var(--fg));
  min-width: 0;
}

.stmt {
  font-family: var(--mono, ui-monospace, Consolas, monospace);
  font-size: 11.5px;
  color: var(--fg-3, #888);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 780px;
}
</style>
