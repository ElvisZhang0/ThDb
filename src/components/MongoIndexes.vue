<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Delete, Plus, Refresh } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import type { MongoIndexInfo } from '../../electron/types'

/**
 * MongoDB 集合的索引管理 —— Navicat 里「设计集合」那一页的开头。
 *
 * 只做索引这一块：MongoDB 的"设计"没有列定义可改（schema-less），
 * 能设计的实际就是索引与校验规则。校验规则用的人少，先不铺；
 * 索引是日常必看的东西（唯一约束到底建没建，直接决定写入会不会失败）。
 */
const props = defineProps<{
  connId: string
  database?: string
  collection: string
}>()

const emit = defineEmits<{ close: [] }>()

const store = useAppStore()

const list = ref<MongoIndexInfo[]>([])
const loading = ref(false)
const err = ref('')

/** 新建索引的输入 */
const keys = ref('{\n  "field": 1\n}')
const name = ref('')
const unique = ref(false)
const sparse = ref(false)
const creating = ref(false)

const db = ref(props.database ?? '')

async function load(): Promise<void> {
  loading.value = true
  err.value = ''
  try {
    list.value = await store.withSid(props.connId, (sid) =>
      window.api.db.mongoIndexes(sid, db.value, props.collection)
    )
  } catch (e) {
    err.value = (e as Error).message
    list.value = []
  } finally {
    loading.value = false
  }
}

async function create(): Promise<void> {
  creating.value = true
  try {
    const n = await store.withSid(props.connId, (sid) =>
      window.api.db.mongoCreateIndex(sid, {
        database: db.value,
        collection: props.collection,
        keys: keys.value,
        name: name.value || undefined,
        unique: unique.value,
        sparse: sparse.value
      })
    )
    ElMessage.success(`索引 ${n} 已创建`)
    name.value = ''
    await load()
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    creating.value = false
  }
}

async function drop(idx: MongoIndexInfo): Promise<void> {
  try {
    await ElMessageBox.confirm(`删除索引「${idx.name}」？`, '删除索引', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  try {
    await store.withSid(props.connId, (sid) =>
      window.api.db.mongoDropIndex(sid, db.value, props.collection, idx.name)
    )
    ElMessage.success('索引已删除')
    await load()
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}

/** 索引键的展示：`{a:1, b:-1}` 比一长串 JSON 好读 */
function keyText(i: MongoIndexInfo): string {
  return i.keys.map((k) => `${k.field}: ${k.dir}`).join(', ')
}

onMounted(() => {
  void load()
})
</script>

<template>
  <EditorFrame flush @close="emit('close')">
    <template #bar>
      <span class="title">{{ collection }} · 索引</span>
      <span class="sep" />
      <button class="tb" :disabled="loading" @mousedown.prevent="load">
        <el-icon><Refresh /></el-icon>
        刷新
      </button>
    </template>

    <div class="wrap">
      <div v-if="err" class="err">{{ err }}</div>

      <div class="grid-wrap">
        <table class="grid">
          <thead>
            <tr>
              <th>名称</th>
              <th>键</th>
              <th class="flag">唯一</th>
              <th class="flag">稀疏</th>
              <th class="ops"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="i in list" :key="i.name">
              <td>
                {{ i.name }}
                <span v-if="i.primary" class="tag">主键</span>
              </td>
              <td class="mono">{{ keyText(i) }}</td>
              <td class="flag">{{ i.unique ? '是' : '' }}</td>
              <td class="flag">{{ i.sparse ? '是' : '' }}</td>
              <td class="ops">
                <button v-if="!i.primary" class="mini" @mousedown.prevent="drop(i)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!list.length && !loading" class="empty">这个集合还没有自定义索引</div>
      </div>

      <div class="create">
        <div class="row">
          <label>
            键定义
            <textarea v-model="keys" class="ta" spellcheck="false" />
          </label>
          <div class="side">
            <label class="line">
              名称
              <input v-model="name" class="inp" placeholder="留空则自动命名" />
            </label>
            <label class="line chk">
              <input v-model="unique" type="checkbox" />
              唯一索引
            </label>
            <label class="line chk">
              <input v-model="sparse" type="checkbox" />
              稀疏索引
            </label>
            <button class="tb primary" :disabled="creating" @mousedown.prevent="create">
              <el-icon><Plus /></el-icon>
              新建索引
            </button>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <span class="foot">共 {{ list.length }} 个索引</span>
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

.tb.primary {
  border-color: var(--border);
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
  color: #d9534f;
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

.err {
  margin: 12px;
  padding: 10px 12px;
  border: 1px solid #d9534f;
  border-radius: 4px;
  color: #d9534f;
  font-size: 12.5px;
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
  width: 100%;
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
}

.grid td {
  border-bottom: 1px solid var(--border);
  border-right: 1px solid var(--border);
  padding: 5px 10px;
}

.grid .mono {
  font-family: var(--mono, ui-monospace, Consolas, monospace);
}

.flag {
  width: 60px;
  text-align: center;
}

.ops {
  width: 70px;
}

.tag {
  margin-left: 6px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--hover, rgba(127, 127, 127, 0.14));
  font-size: 11px;
  color: var(--fg-3, #888);
}

.create {
  flex: 0 0 auto;
  border-top: 1px solid var(--border);
  padding: 10px 12px;
}

.row {
  display: flex;
  gap: 16px;
}

.ta {
  display: block;
  width: 460px;
  height: 92px;
  margin-top: 6px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-2, transparent);
  color: var(--fg);
  font-family: var(--mono, ui-monospace, Consolas, monospace);
  font-size: 12px;
  resize: vertical;
}

.side {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 20px;
}

.line {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--fg-2, var(--fg));
}

.line.chk {
  gap: 6px;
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

.empty {
  padding: 40px;
  text-align: center;
  color: var(--fg-3, #888);
  font-size: 12.5px;
}

.foot {
  font-size: 12.5px;
  color: var(--fg-2, var(--fg));
}
</style>
