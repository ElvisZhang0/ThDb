<script setup lang="ts">
/**
 * 一次性 SQL 结果弹框（表维护、库内查找这类"点一下出一张表"的操作）。
 *
 * 不复用 ResultGrid：那是一整套带分页 / 筛选 / 编辑 / 行选择的数据视图，
 * 这里只是把一条语句的结果摊开给人看，套上去反而要处理一堆跟场景无关的
 * tableTarget / 可写性判断。列头和数据都按二维数组的位置对齐 —— 同名列
 * 不能被对象键覆盖掉，这一点跟主结果表保持一致。
 */
import { computed } from 'vue'
import type { ExecuteResult } from '../../electron/types'

const props = defineProps<{
  modelValue: boolean
  title: string
  result: ExecuteResult | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
}>()

const first = computed(() => props.result?.results?.find((r) => !r.error) ?? props.result?.results?.[0] ?? null)
const columns = computed(() => first.value?.columns ?? [])
const rows = computed(() => first.value?.rows ?? [])
const message = computed(() => {
  if (!props.result) return ''
  if (first.value?.error) return first.value.error
  if (props.result.results?.length && !columns.value.length) {
    return first.value?.affectedRows !== undefined
      ? `执行成功，影响 ${first.value.affectedRows} 行`
      : '执行成功'
  }
  return ''
})

function cell(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v)
    } catch {
      return String(v)
    }
  }
  return String(v)
}

function close(): void {
  emit('update:modelValue', false)
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="title"
    width="min(860px, 92vw)"
    class="qr-dialog"
    append-to-body
    destroy-on-close
    @update:model-value="close"
  >
    <div v-if="message" class="qr-msg selectable">{{ message }}</div>
    <div v-else class="qr-wrap">
      <table class="qr-table">
        <thead>
          <tr>
            <th v-for="(c, i) in columns" :key="i" :title="c.dataType">{{ c.name }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(r, i) in rows" :key="i">
            <td v-for="(v, j) in r" :key="j" class="selectable" :title="cell(v)">{{ cell(v) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="!rows.length" class="qr-empty">没有返回行</div>
    </div>
    <template #footer>
      <button class="qr-btn" @click="close">关闭</button>
    </template>
  </el-dialog>
</template>

<style scoped>
.qr-msg {
  padding: 18px 4px;
  font-size: 13px;
  color: var(--text-2);
}
.qr-wrap {
  max-height: 52vh;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.qr-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.qr-table th,
.qr-table td {
  padding: 6px 10px;
  text-align: left;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qr-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg-elev);
  color: var(--text-2);
  font-weight: 600;
}
.qr-empty {
  padding: 16px;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}
.qr-btn {
  height: 28px;
  padding: 0 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.qr-btn:hover {
  border-color: var(--accent);
}
</style>
