<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Loading } from '@element-plus/icons-vue'
import { useAppStore } from '../stores/app'
import { fmtDateTime } from '../utils/datetime'
import type { ColumnInfo, DocStats, TableStats } from '../../electron/types'

/**
 * 数据字典（Navicat 表右键的「数据字典…」）。
 *
 * 只读面板：行数 / 大小 / 索引数 / 注释 + 列清单。
 * 这些数全来自数据库自己的统计视图，所以"没 ANALYZE 过就是空"是正常状态 ——
 * 界面上直接留空，不写 0，免得让人以为表是空的。
 */
const props = defineProps<{
  modelValue: boolean
  connId?: string
  database?: string
  schema?: string
  name?: string
  /** 传 true = 这是一个 MongoDB 集合，走文档统计那一套 */
  mongo?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [v: boolean] }>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

const loading = ref(false)
const err = ref('')
const stats = ref<TableStats | null>(null)
const docStats = ref<DocStats | null>(null)
const columns = ref<ColumnInfo[]>([])
const store = useAppStore()

watch(
  () => [props.modelValue, props.connId, props.schema, props.name] as const,
  ([open]) => {
    if (!open) return
    void load()
  },
  { immediate: true }
)

async function load(): Promise<void> {
  const conn = props.connId
  if (!conn || !props.schema || !props.name) return
  loading.value = true
  err.value = ''
  stats.value = null
  docStats.value = null
  columns.value = []
  try {
    // 统计和列清单互不依赖，并行取；列清单失败不该让整块面板空白
    let colErr = ''
    if (props.mongo) {
      /*
       * 集合没有"统计视图"：collStats 给的是文档数 / 平均大小 / 存储 / 索引占用，
       * 字段清单靠采样文档推断（驱动里的 columns 就是干这个的）。
       * 采样失败也不该让面板空白，所以列清单单独兜。
       */
      const [st, cols] = await store.withSid(conn, async (sid) => {
        const d = await window.api.db.mongoStats(sid, props.database!, props.name!)
        let cs: ColumnInfo[] = []
        try {
          // MongoDB 没有模式层：schema 位给库名，驱动反正只认 table 那一段
          cs = await window.api.db.columns(sid, props.database, props.database ?? '', props.name!)
        } catch (e) {
          colErr = e instanceof Error ? e.message : String(e)
        }
        return [d, cs] as const
      })
      docStats.value = st
      columns.value = cols
      if (colErr) err.value = `字段抽样失败：${colErr}`
      return
    }
    const [s, cols] = await store.withSid(conn, async (sid) => {
      const st = await window.api.db.tableStats(sid, props.database, props.schema!, props.name!)
      let cs: ColumnInfo[] = []
      try {
        cs = await window.api.db.columns(sid, props.database, props.schema!, props.name!)
      } catch (e) {
        colErr = e instanceof Error ? e.message : String(e)
        cs = []
      }
      return [st, cs] as const
    })
    stats.value = s
    columns.value = cols
    if (colErr) err.value = `列清单读取失败：${colErr}`
  } catch (e) {
    err.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

/** 字节 → 人类可读。表小的时候显示 KB，别一律给 MB。 */
function sizeText(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`
  return `${(bytes / 1073741824).toFixed(2)} GB`
}

const rows = computed<{ label: string; value: string }[]>(() => {
  if (props.mongo) {
    const d = docStats.value
    if (!d) return []
    const out: { label: string; value: string }[] = [
      { label: '数据库', value: props.database ?? '' },
      { label: '集合', value: props.name ?? '' },
      { label: '类型', value: '集合' },
      { label: '文档数', value: d.count.toLocaleString() }
    ]
    if (d.avgSize) out.push({ label: '平均大小', value: sizeText(d.avgSize) })
    if (d.storageSize) out.push({ label: '占用存储', value: sizeText(d.storageSize) })
    if (d.indexSize) out.push({ label: '索引占用', value: sizeText(d.indexSize) })
    out.push({ label: '字段数（抽样）', value: String(columns.value.length) })
    return out
  }
  const s = stats.value
  if (!s) return []
  const out: { label: string; value: string }[] = [
    { label: '模式', value: s.schema },
    { label: '名称', value: s.name },
    { label: '类型', value: s.kind === 'view' ? '视图' : s.kind === 'matview' ? '实体化视图' : '表' }
  ]
  if (s.owner) out.push({ label: '所有者', value: s.owner })
  if (s.rows !== undefined) out.push({ label: '行数', value: s.rows.toLocaleString() })
  if (s.sizeBytes) out.push({ label: '大小', value: sizeText(s.sizeBytes) })
  if (s.columnCount !== undefined) out.push({ label: '列数', value: String(s.columnCount) })
  if (s.indexCount !== undefined) out.push({ label: '索引数', value: String(s.indexCount) })
  if (s.triggerCount !== undefined) out.push({ label: '触发器数', value: String(s.triggerCount) })
  if (s.engine) out.push({ label: '表空间 / 引擎', value: s.engine })
  if (s.createdAt) out.push({ label: '创建时间', value: fmtDateTime(s.createdAt) })
  if (s.updatedAt) out.push({ label: '最后修改', value: fmtDateTime(s.updatedAt) })
  if (s.analyzedAt) out.push({ label: '统计时间', value: fmtDateTime(s.analyzedAt) })
  return out
})
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="`${mongo ? '集合信息' : '数据字典'} - ${name || ''}`"
    width="760px"
    top="8vh"
    :close-on-click-modal="false"
    class="tdict"
  >
    <div v-if="loading" class="loading">
      <el-icon class="thbd-spin"><Loading /></el-icon>
      <span>正在读取表信息…</span>
    </div>
    <div v-else-if="err" class="err">{{ err }}</div>
    <template v-else>
      <div class="grid">
        <div v-for="r in rows" :key="r.label" class="cell">
          <span class="k">{{ r.label }}</span>
          <span class="v">{{ r.value }}</span>
        </div>
      </div>
      <div v-if="stats?.comment" class="comment">{{ stats.comment }}</div>

      <div class="sec">
        <span>{{ mongo ? '字段（抽样 100 条文档的并集）' : '列' }}</span>
        <span class="n">{{ columns.length }}</span>
      </div>
      <el-table :data="columns" size="small" height="260" border>
        <el-table-column prop="name" label="名称" width="180" />
        <el-table-column prop="dataType" label="类型" />
        <el-table-column label="可空" width="70">
          <template #default="{ row }">{{ row.primaryKey ? '否' : row.nullable === false ? '否' : '是' }}</template>
        </el-table-column>
        <el-table-column label="默认" width="160">
          <template #default="{ row }">{{ row.defaultValue || '' }}</template>
        </el-table-column>
        <el-table-column label="注释" width="180">
          <template #default="{ row }">{{ row.comment || '' }}</template>
        </el-table-column>
      </el-table>
    </template>
    <template #footer>
      <button class="tbtn" type="button" @click="visible = false">关闭</button>
      <button class="tbtn primary" type="button" @click="load">刷新</button>
    </template>
  </el-dialog>
</template>

<style scoped>
.loading {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 24px 4px;
  color: var(--text-faint);
  font-size: 13px;
}
.err {
  padding: 12px;
  margin-bottom: 10px;
  border: 1px solid var(--danger, #e5484d);
  border-radius: 6px;
  color: var(--danger, #e5484d);
  font-size: 12px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px 14px;
}
.cell {
  display: flex;
  gap: 8px;
  font-size: 12px;
  line-height: 20px;
  min-width: 0;
}
.cell .k {
  flex: 0 0 74px;
  color: var(--text-faint);
}
.cell .v {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}
.comment {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-sub, rgba(0, 0, 0, 0.03));
  font-size: 12px;
  line-height: 18px;
  color: var(--text-dim);
}
.sec {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 14px 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-faint);
  letter-spacing: 0.06em;
}
.sec .n {
  font-weight: 400;
  color: var(--text-faint);
}
.tbtn {
  height: 26px;
  padding: 0 12px;
  margin-left: 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-panel);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.tbtn.primary {
  border-color: var(--accent, #2563eb);
  background: var(--accent, #2563eb);
  color: #fff;
}
</style>
