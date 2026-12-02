<script setup lang="ts">
/**
 * 会话 / 锁监控面板（Navicat「工具 → 服务器监控」）。
 *
 * 自己管着加载和刷新，不接 QueryResultDialog —— 那边是"跑一次看结果"，
 * 这里要反复刷新、切换会话/锁、还要杀会话，状态留在弹框里才顺手。
 */
import { onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import type { DbMonitorRequest, QueryResult } from '../../electron/types'
import { useAppStore } from '../stores/app'

const props = defineProps<{
  modelValue: boolean
  connId: string
  database?: string
  schema: string
  label: string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const store = useAppStore()
const view = ref<'sessions' | 'locks'>('sessions')
const result = ref<QueryResult | null>(null)
const loading = ref(false)
const error = ref('')
const auto = ref(false)
let timer: number | undefined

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

async function load(): Promise<void> {
  if (!props.connId) return
  loading.value = true
  error.value = ''
  try {
    const req: DbMonitorRequest = {
      database: props.database,
      schema: props.schema,
      view: view.value
    }
    result.value = await store.withSid(props.connId, (sid) => window.api.db.monitor(sid, req))
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
    result.value = null
  } finally {
    loading.value = false
  }
}

function switchView(v: 'sessions' | 'locks'): void {
  if (view.value === v) return
  view.value = v
  void load()
}

async function kill(sid: string): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `确定终止会话 ${sid} 吗？该会话正在执行的事务会被回滚。`,
      '终止会话',
      { type: 'warning', confirmButtonText: '终止', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  try {
    const req: DbMonitorRequest = {
      database: props.database,
      schema: props.schema,
      view: 'kill',
      sid
    }
    const res = await store.withSid(props.connId, (sid2) => window.api.db.monitor(sid2, req))
    const msg = res.rows?.[0]?.[0]
    ElMessage.success(cell(msg) || '已终止')
    await load()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err))
  }
}

function setAuto(on: boolean): void {
  auto.value = on
  if (timer !== undefined) {
    window.clearInterval(timer)
    timer = undefined
  }
  if (on) timer = window.setInterval(() => void load(), 5000)
}

function close(): void {
  setAuto(false)
  emit('update:modelValue', false)
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      view.value = 'sessions'
      void load()
    } else {
      setAuto(false)
    }
  }
)

onBeforeUnmount(() => setAuto(false))
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="`会话监控 · ${label}`"
    width="min(1000px, 94vw)"
    class="mon-dialog"
    append-to-body
    destroy-on-close
    @update:model-value="close"
  >
    <div class="mon-bar">
      <button class="mon-tab" :class="{ on: view === 'sessions' }" @click="switchView('sessions')">
        会话
      </button>
      <button class="mon-tab" :class="{ on: view === 'locks' }" @click="switchView('locks')">
        锁
      </button>
      <span class="mon-sep" />
      <label class="mon-auto"><input type="checkbox" :checked="auto" @change="setAuto(!auto)" /> 每 5 秒刷新</label>
      <button class="mon-btn" :disabled="loading" @click="load">{{ loading ? '刷新中…' : '刷新' }}</button>
      <span class="mon-count">{{ result?.rowCount ?? 0 }} 条</span>
    </div>

    <div v-if="error" class="mon-error selectable">{{ error }}</div>
    <div v-else class="mon-wrap">
      <table class="mon-table">
        <thead>
          <tr>
            <th v-for="(c, i) in result?.columns ?? []" :key="i" :title="c.dataType">{{ c.name }}</th>
            <th v-if="view === 'sessions'" class="mon-op">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(r, i) in result?.rows ?? []" :key="i">
            <td v-for="(v, j) in r" :key="j" class="selectable" :title="cell(v)">{{ cell(v) }}</td>
            <td v-if="view === 'sessions'" class="mon-op">
              <button class="mon-kill" @click="kill(cell(r[0]))">终止</button>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="!result?.rows?.length && !loading" class="mon-empty">没有匹配的{{ view === 'locks' ? '锁' : '会话' }}</div>
    </div>

    <template #footer>
      <button class="mon-btn" @click="close">关闭</button>
    </template>
  </el-dialog>
</template>

<style scoped>
.mon-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-bottom: 10px;
}
.mon-tab {
  height: 26px;
  padding: 0 14px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-elev);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.mon-tab.on {
  border-color: var(--accent);
  color: var(--accent);
}
.mon-sep {
  flex: 1;
}
.mon-auto {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
}
.mon-count {
  font-size: 11px;
  color: var(--text-faint);
  margin-left: 4px;
}
.mon-btn {
  height: 26px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.mon-btn:hover:not(:disabled) {
  border-color: var(--accent);
}
.mon-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.mon-wrap {
  max-height: 56vh;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.mon-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.mon-table th,
.mon-table td {
  padding: 5px 9px;
  text-align: left;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mon-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg-elev);
  color: var(--text-2);
  font-weight: 600;
}
.mon-op {
  width: 54px;
  text-align: center !important;
}
.mon-kill {
  height: 20px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: transparent;
  color: #d45656;
  font-size: 11px;
  cursor: pointer;
}
.mon-kill:hover {
  border-color: #d45656;
}
.mon-empty,
.mon-error {
  padding: 16px;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}
.mon-error {
  color: #d45656;
  border: 1px solid var(--border);
  border-radius: 6px;
}
</style>
