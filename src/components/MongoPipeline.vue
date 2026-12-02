<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { CaretRight, DocumentAdd, Refresh } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import type { DocPage } from '../../electron/types'

/**
 * MongoDB 聚合管道编辑器 —— 树上「管道」那一栏的正文。
 *
 * 为什么单独一个组件：
 *   · 管道不是 SQL，"执行"走的是 aggregate 而不是 sql:execute；
 *   · 它有一套自己的收藏结构（集合名 + 管道数组），跟 SQL 查询不是同一个东西；
 *   · 结果只是一张只读文档表，不需要关系库那套分页 / 行内编辑。
 *
 * 收藏落在 SavedQuery 里（schema 位固定标记 `#pipeline`），
 * 内容是一段 `{"collection":"…","pipeline":[…]}` 的 JSON —— 这样改名 / 删除
 * 都能复用查询那套逻辑，不用为管道再造一份配置结构。
 */
const props = defineProps<{
  connId: string
  database?: string
  /** 有值 = 打开已保存的那条管道 */
  name?: string
}>()

const emit = defineEmits<{ close: [] }>()

const store = useAppStore()

const PIPELINE_SCHEMA = '#pipeline'

const db = computed(() => props.database ?? '')
const collections = ref<string[]>([])
const collection = ref('')
const limit = ref(200)
const text = ref('[\n  { "$match": {} },\n  { "$limit": 20 }\n]')
const loading = ref(false)
const err = ref('')
const page = ref<DocPage | null>(null)
/** 保存过的那条收藏 id；为空 = 还没保存过 */
const savedId = ref('')
const saving = ref(false)

const docs = computed(() => page.value?.docs ?? [])
const fields = computed(() => page.value?.fields ?? [])

/** 底部那条等价命令，照 Navicat 的习惯写出来，方便搬去 shell */
const stmt = computed(() => {
  const body = text.value.trim() || '[]'
  return `db.getCollection("${collection.value || '…'}").aggregate(${body})`
})

async function loadCollections(): Promise<void> {
  if (!db.value) return
  try {
    collections.value = await store.withSid(props.connId, async (sid) => {
      const list = await window.api.db.tables(sid, db.value, db.value)
      return list.filter((t) => t.kind !== 'view').map((t) => t.name)
    })
  } catch {
    // 读不到集合清单不影响编辑已有的管道：输入框还能手填
    collections.value = []
  }
}

async function load(): Promise<void> {
  loading.value = true
  err.value = ''
  try {
    if (!collection.value) throw new Error('先选一个集合')
    if (!text.value.trim()) throw new Error('管道不能为空')
    page.value = await store.withSid(props.connId, (sid) =>
      window.api.db.mongoAggregate(sid, db.value, collection.value, text.value, limit.value)
    )
  } catch (e) {
    err.value = (e as Error).message
    page.value = null
  } finally {
    loading.value = false
  }
}

/**
 * 保存收藏。
 *
 * 有名字就按名字找到原来那条（覆盖），没有就弹框问名字 ——
 * 和「查询 → 保存」同一个交互，不另造一套。
 */
async function save(): Promise<void> {
  if (!collection.value) {
    ElMessage.warning('先选一个集合再保存')
    return
  }
  let name = props.name ?? ''
  if (!savedId.value) {
    try {
      const r = await ElMessageBox.prompt('给这条管道起个名字', '保存管道', {
        inputValue: name || `${collection.value} 聚合`,
        confirmButtonText: '保存',
        cancelButtonText: '取消',
        inputPattern: /^[^\s]{1,60}$/,
        inputErrorMessage: '名字不能为空，也不能带空格'
      })
      name = r.value.trim()
    } catch {
      return
    }
  }
  saving.value = true
  try {
    const sql = JSON.stringify({ collection: collection.value, pipeline: parseArray() })
    const q = await store.saveQuery({
      id: savedId.value || undefined,
      connId: props.connId,
      database: db.value,
      schema: PIPELINE_SCHEMA,
      name,
      sql
    })
    savedId.value = q.id
    ElMessage.success(`管道「${q.name}」已保存`)
    store.bumpTree()
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    saving.value = false
  }
}

/** 校验管道是不是数组（保存前先卡一道，比存进去之后打不开好） */
function parseArray(): unknown[] {
  const raw = text.value.trim()
  if (!raw) return []
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch (e) {
    throw new Error(`管道不是合法 JSON：${(e as Error).message}`)
  }
  if (!Array.isArray(v)) throw new Error('管道必须是一个 JSON 数组')
  return v
}

/** 格式化：手写的一行管道展开成缩进版 */
function prettify(): void {
  try {
    text.value = JSON.stringify(parseArray(), null, 2)
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return `(Array) ${v.length} 项`
  if (typeof v === 'object') {
    return `(Document) ${Object.keys(v as Record<string, unknown>).length} 字段`
  }
  return String(v)
}

function cellClass(v: unknown): string {
  if (v === null || v === undefined) return 'nul'
  if (typeof v === 'number' || typeof v === 'boolean') return 'num'
  if (typeof v === 'object') return 'obj'
  return ''
}

onMounted(async () => {
  await loadCollections()
  if (props.name) {
    const q = store.queriesOf(props.connId, db.value, PIPELINE_SCHEMA).find((x) => x.name === props.name)
    if (q) {
      savedId.value = q.id
      try {
        const env = JSON.parse(q.sql) as { collection?: string; pipeline?: unknown[] }
        collection.value = env.collection ?? ''
        text.value = JSON.stringify(env.pipeline ?? [], null, 2)
      } catch {
        // 老格式 / 手改坏了：正文原样放进去，用户自己看得见哪里不对
        text.value = q.sql
      }
    }
  }
  if (collection.value) void load()
})
</script>

<template>
  <EditorFrame flush @close="emit('close')">
    <template #bar>
      <span class="title">聚合管道</span>
      <span class="sep" />
      <label class="lab">
        集合
        <select v-model="collection" class="inp">
          <option value="">（选择集合）</option>
          <option v-for="c in collections" :key="c" :value="c">{{ c }}</option>
        </select>
      </label>
      <label class="lab">
        限行
        <input v-model.number="limit" class="inp tiny" type="number" min="1" max="1000" />
      </label>
      <button class="tb primary" :disabled="loading" @mousedown.prevent="load">
        <el-icon><CaretRight /></el-icon>
        运行
      </button>
      <button class="tb" :disabled="saving" @mousedown.prevent="save">
        <el-icon><DocumentAdd /></el-icon>
        {{ savedId ? '保存' : '保存为收藏' }}
      </button>
      <span class="sp" />
      <button class="tb" title="格式化管道" @mousedown.prevent="prettify">格式化</button>
    </template>

    <div class="wrap">
      <textarea v-model="text" class="jsonedit" spellcheck="false" />

      <div v-if="err" class="err">{{ err }}</div>

      <div v-else class="grid-wrap">
        <table class="grid">
          <thead>
            <tr>
              <th class="idx">#</th>
              <th v-for="f in fields" :key="f">{{ f }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(d, i) in docs" :key="i">
              <td class="idx">{{ i + 1 }}</td>
              <td v-for="f in fields" :key="f" :class="cellClass(d[f])" :title="cellText(d[f])">
                <span class="clip">{{ cellText(d[f]) }}</span>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!docs.length && !loading" class="empty">
          没有结果：管道可能过滤掉了全部文档，或者集合是空的
        </div>
      </div>
    </div>

    <template #footer>
      <span class="foot">
        <template v-if="loading">正在执行…</template>
        <template v-else>返回 {{ docs.length }} 条</template>
        <span class="stmt" :title="stmt">{{ stmt }}</span>
      </span>
    </template>
  </EditorFrame>
</template>

<style scoped>
.title {
  font-weight: 600;
  color: var(--fg);
  padding: 0 4px;
}
.sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  margin: 0 6px;
}
.lab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-faint);
}
.inp {
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-panel);
  color: var(--fg);
  font: inherit;
  font-size: 12px;
}
.inp.tiny {
  width: 62px;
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
  background: var(--bg-hover, rgba(0, 0, 0, 0.05));
}
.tb:disabled {
  opacity: 0.45;
  cursor: default;
}
.tb.primary {
  border-color: var(--accent, #2563eb);
  background: var(--accent, #2563eb);
  color: #fff;
}
.sp {
  flex: 1;
}
.wrap {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.jsonedit {
  flex: 0 0 38%;
  min-height: 120px;
  margin: 8px 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-input, var(--bg-panel));
  color: var(--fg);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.55;
  resize: none;
  outline: none;
}
.err {
  margin: 0 10px 8px;
  padding: 10px 12px;
  border: 1px solid var(--danger, #e5484d);
  border-radius: 6px;
  color: var(--danger, #e5484d);
  font-size: 12px;
  white-space: pre-wrap;
}
.grid-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
  border-top: 1px solid var(--border);
}
.grid {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.grid th,
.grid td {
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
  border-right: 1px solid var(--border);
  text-align: left;
  white-space: nowrap;
  max-width: 320px;
}
.grid th {
  position: sticky;
  top: 0;
  background: var(--bg-head, var(--bg-panel));
  color: var(--text-faint);
  font-weight: 500;
  z-index: 1;
}
.grid td .clip {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}
.grid .idx {
  width: 48px;
  color: var(--text-faint);
  text-align: right;
}
.grid .nul {
  color: var(--text-faint);
}
.grid .num {
  color: var(--accent, #2563eb);
}
.grid .obj {
  color: var(--text-dim, var(--text-faint));
}
.empty {
  padding: 24px 12px;
  color: var(--text-faint);
  font-size: 12px;
}
.foot {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11.5px;
  color: var(--text-faint);
  min-width: 0;
}
.stmt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
</style>
