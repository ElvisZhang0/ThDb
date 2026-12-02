<script setup lang="ts">
/**
 * 空间工具面板：GeoJSON 导出、几何有效性、空间索引、坐标系转换脚本。
 * 挂在表节点右键，四项共用一份表目标；结果表格刻意不接 ResultGrid ——
 * 这里都是"跑一下看结果"，不需要分页、排序、编辑那一整套。
 */
import { ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import type { ExecuteResult, QueryResult, TableIoRequest } from '../../electron/types'
import { useAppStore } from '../stores/app'
import { copyText } from '../utils/contextMenu'

const props = defineProps<{
  modelValue: boolean
  connId: string
  database?: string
  schema: string
  table: string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const store = useAppStore()
const tab = ref<'geojson' | 'validity' | 'indexes' | 'transform'>('geojson')
const busy = ref(false)
const msg = ref('')
const result = ref<QueryResult | null>(null)
const sql = ref('')
const toSrid = ref(4326)
const viewOpen = ref(false)

function target(): TableIoRequest {
  return { database: props.database, schema: props.schema, table: props.table }
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v)
    } catch {
      return String(v)
    }
  }
  return String(v)
}

async function runGeojson(): Promise<void> {
  busy.value = true
  msg.value = ''
  try {
    const path = await window.api.dialog.pickSave(
      '导出 GeoJSON',
      `${props.table}.geojson`,
      'GeoJSON',
      'geojson'
    )
    if (!path) return
    const res = await store.withSid(props.connId, (sid) =>
      window.api.db.geojsonExport(sid, target(), path)
    )
    msg.value = `已导出 ${res.rows} 个要素到 ${path}`
    if (res.warnings.length) msg.value += `（${res.warnings.join('；')}）`
  } catch (e) {
    msg.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

async function runQuery(kind: 'validity' | 'indexes'): Promise<void> {
  busy.value = true
  msg.value = ''
  result.value = null
  try {
    result.value = await store.withSid(props.connId, (sid) =>
      kind === 'validity'
        ? window.api.db.geomCheck(sid, target())
        : window.api.db.geomIndexes(sid, target())
    )
  } catch (e) {
    msg.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

async function makeSql(): Promise<void> {
  busy.value = true
  msg.value = ''
  try {
    const res = await store.withSid(props.connId, (sid) =>
      window.api.db.geomTransformSql(sid, target(), toSrid.value)
    )
    sql.value = res.statement
  } catch (e) {
    msg.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

async function runSql(): Promise<void> {
  if (!sql.value.trim()) return
  try {
    await ElMessageBox.confirm(
      '这会真的更新整张表的几何列。请先确认 SQL 里的条件和目标 SRID 正确。',
      '执行坐标转换',
      { type: 'warning', confirmButtonText: '执行', cancelButtonText: '再看看' }
    )
  } catch {
    return
  }
  busy.value = true
  try {
    const res = await store.withSid(props.connId, (sid) =>
      window.api.sql.execute(sid, sql.value, 300)
    )
    const r: ExecuteResult | undefined = res
    const affected = r?.results?.[0]?.affectedRows
    msg.value = `执行完成${affected !== undefined ? `，影响 ${affected} 行` : ''}`
  } catch (e) {
    msg.value = `执行失败：${(e as Error).message}`
  } finally {
    busy.value = false
  }
}

function close(): void {
  emit('update:modelValue', false)
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="`空间工具 · ${table}`"
    width="min(920px, 94vw)"
    append-to-body
    destroy-on-close
    @update:model-value="close"
  >
    <div class="sp-tabs">
      <button :class="{ on: tab === 'geojson' }" @click="tab = 'geojson'">导出 GeoJSON</button>
      <button :class="{ on: tab === 'validity' }" @click="tab = 'validity'">几何有效性</button>
      <button :class="{ on: tab === 'indexes' }" @click="tab = 'indexes'">空间索引</button>
      <button :class="{ on: tab === 'transform' }" @click="tab = 'transform'">坐标转换</button>
    </div>

    <div class="sp-body">
      <div v-if="tab === 'geojson'" class="sp-pane">
        <p>把几何列按 <code>ST_AsGeoJSON</code> 导出成标准 FeatureCollection，属性列写进每个要素的 properties。</p>
        <button class="sp-btn" :disabled="busy" @click="runGeojson">导出 GeoJSON…</button>
      </div>

      <div v-else-if="tab === 'validity'" class="sp-pane">
        <p>逐行检查几何是否合法，并给出不合法的原因（自相交、环未闭合等）。</p>
        <button class="sp-btn" :disabled="busy" @click="runQuery('validity')">检查</button>
      </div>

      <div v-else-if="tab === 'indexes'" class="sp-pane">
        <p>列出这张表上的 GiST / SPGIST / BRIN（MySQL 为 SPATIAL）索引及使用次数。</p>
        <button class="sp-btn" :disabled="busy" @click="runQuery('indexes')">刷新</button>
      </div>

      <div v-else class="sp-pane">
        <p>生成全表 <code>ST_Transform</code> 脚本。只生成、不自动执行；确认无误后再点执行。</p>
        <div class="sp-row">
          <label>目标 SRID</label>
          <input v-model.number="toSrid" type="number" min="1" class="sp-srid" />
          <button class="sp-btn" :disabled="busy" @click="makeSql">生成 SQL</button>
        </div>
        <textarea v-model="sql" class="sp-sql" rows="8" spellcheck="false" />
        <div class="sp-row">
          <button class="sp-btn" :disabled="!sql" @click="copyText(sql)">复制 SQL</button>
          <button class="sp-btn danger" :disabled="!sql || busy" @click="runSql">执行</button>
        </div>
      </div>

      <div v-if="msg" class="sp-msg selectable">{{ msg }}</div>

      <div v-if="result" class="sp-table">
        <table>
          <thead>
            <tr><th v-for="(c, i) in result.columns" :key="i">{{ c.name }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in result.rows" :key="i">
              <td v-for="(v, j) in r" :key="j" class="selectable" :title="cell(v)">{{ cell(v) }}</td>
            </tr>
          </tbody>
        </table>
        <div v-if="!result.rows.length" class="sp-empty">没有返回行</div>
      </div>
    </div>

    <template #footer>
      <button class="sp-btn" @click="close">关闭</button>
    </template>
  </el-dialog>
</template>

<style scoped>
.sp-tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--border);
}
.sp-tabs button {
  height: 28px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-bottom: none;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.sp-tabs button.on {
  border-color: var(--border);
  border-radius: 5px 5px 0 0;
  color: var(--accent);
  background: var(--bg-elev);
}
.sp-body {
  min-height: 180px;
  padding-top: 12px;
}
.sp-pane p {
  margin: 0 0 10px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}
.sp-pane code {
  font-family: var(--font-mono);
  color: var(--accent);
}
.sp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 0;
  font-size: 12px;
  color: var(--text-2);
}
.sp-srid {
  width: 110px;
  height: 25px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--text);
}
.sp-btn {
  height: 26px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-elev);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.sp-btn:hover:not(:disabled) {
  border-color: var(--accent);
}
.sp-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.sp-btn.danger {
  color: #d45656;
}
.sp-sql {
  width: 100%;
  box-sizing: border-box;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12px;
  resize: vertical;
}
.sp-msg {
  margin-top: 10px;
  font-size: 12px;
  color: var(--text-2);
  white-space: pre-wrap;
}
.sp-table {
  max-height: 42vh;
  overflow: auto;
  margin-top: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.sp-table table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.sp-table th,
.sp-table td {
  padding: 5px 8px;
  text-align: left;
  border-bottom: 1px solid var(--border);
  max-width: 360px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sp-table th {
  position: sticky;
  top: 0;
  background: var(--bg-elev);
  color: var(--text-2);
}
.sp-empty {
  padding: 14px;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}
</style>
