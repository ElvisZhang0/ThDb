<script setup lang="ts">
/**
 * 字段 / 表的选择弹层 —— 对着 Navicat 那几个「…」按钮做的。
 *
 * 为什么不用 el-select multiple：索引的列**有顺序**（`(a, b)` 和 `(b, a)` 是两个索引），
 * el-select 的 tag 顺序不好调；Navicat 给的是一张带勾选框的清单加一排 ↑↓。
 *
 * 弹层用 Teleport 挂到 body 上，按点击位置贴边出现（越界时往回收），
 * 点蒙层或 Esc 都算取消。
 */
import { computed, nextTick, ref, watch } from 'vue'

const props = defineProps<{
  modelValue: boolean
  title: string
  /** 候选：value 是写进语句的名字，label 是显示（默认同 value） */
  items: { value: string; label?: string; hint?: string }[]
  /** 已选中的，按顺序 */
  selected: string[]
  anchor: { x: number; y: number } | null
  /** 候选很多时给个过滤框（选参考表用） */
  filterable?: boolean
  /** 单选：点一下就替换掉原来的 */
  single?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [boolean]; ok: [string[]] }>()

const W = 320
const MAX_H = 300

const picked = ref<string[]>([])
const keyword = ref('')
const host = ref<HTMLDivElement | null>(null)

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return
    picked.value = [...props.selected]
    keyword.value = ''
    await nextTick()
    host.value?.focus()
  }
)

const shown = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return props.items.filter((it) => {
    if (!q) return true
    return (it.label ?? it.value).toLowerCase().includes(q) || it.value.toLowerCase().includes(q)
  })
})

const order = computed(() => new Map(picked.value.map((v, i) => [v, i + 1])))

function toggle(v: string): void {
  if (props.single) {
    picked.value = [v]
    return
  }
  const i = picked.value.indexOf(v)
  if (i >= 0) picked.value.splice(i, 1)
  else picked.value.push(v)
}

function move(delta: number): void {
  const sel = picked.value
  if (!sel.length) return
  /* 没单选光标，规则就取"最后一个"——点选顺序就是加入顺序，最后加的最可能想挪 */
  const i = sel.length - 1
  const j = i + delta
  if (j < 0 || j >= sel.length) return
  const [x] = sel.splice(i, 1)
  sel.splice(j, 0, x)
}

function openAt(): { left: string; top: string } | null {
  const a = props.anchor
  if (!a) return null
  const left = Math.max(8, Math.min(a.x, innerWidth - W - 12))
  const top = Math.max(8, Math.min(a.y, innerHeight - MAX_H - 60))
  return { left: `${left}px`, top: `${top}px` }
}

function cancel(): void {
  emit('update:modelValue', false)
}

function confirm(): void {
  emit('ok', [...picked.value])
  emit('update:modelValue', false)
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation()
    cancel()
  }
  if (e.key === 'Enter') {
    e.stopPropagation()
    confirm()
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" class="pk-mask" @mousedown.prevent="cancel">
      <div
        ref="host"
        class="pk"
        tabindex="-1"
        :style="openAt() ?? undefined"
        @mousedown.stop
        @keydown="onKey"
      >
        <div class="pk-head">
          <span class="pk-title">{{ title }}</span>
          <input
            v-if="filterable"
            v-model="keyword"
            class="pk-q"
            placeholder="筛选…"
            spellcheck="false"
          />
        </div>
        <div class="pk-list">
          <label v-for="it in shown" :key="it.value" class="pk-row" :class="{ on: order.has(it.value) }">
            <input
              type="checkbox"
              class="pk-box"
              :checked="order.has(it.value)"
              @change="toggle(it.value)"
            />
            <span class="pk-order">{{ order.get(it.value) ?? '' }}</span>
            <span class="pk-nm">{{ it.label ?? it.value }}</span>
            <span v-if="it.hint" class="pk-hint">{{ it.hint }}</span>
          </label>
          <p v-if="!shown.length" class="pk-empty">没有可选的项</p>
        </div>
        <div class="pk-foot">
          <button class="pk-ico" title="上移" :disabled="single || picked.length < 2" @click="move(-1)">
            ↑
          </button>
          <button class="pk-ico" title="下移" :disabled="single || picked.length < 2" @click="move(1)">
            ↓
          </button>
          <span class="pk-sp" />
          <button class="pk-btn" @click="cancel">取消</button>
          <button class="pk-btn on" @click="confirm">确定</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.pk-mask {
  position: fixed;
  inset: 0;
  z-index: 3000;
  background: transparent;
}
.pk {
  position: fixed;
  z-index: 3001;
  display: flex;
  flex-direction: column;
  width: 320px;
  max-height: 300px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  outline: none;
}
.pk-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-soft);
}
.pk-title {
  font-size: 11.5px;
  color: var(--text-dim);
  white-space: nowrap;
}
.pk-q {
  flex: 1;
  min-width: 0;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
  outline: none;
}
.pk-q:focus {
  border-color: var(--accent);
}
.pk-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 2px 0;
}
.pk-row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  padding: 0 8px;
  cursor: pointer;
  font-size: 11.5px;
  color: var(--text);
}
.pk-row:hover {
  background: var(--bg-hover);
}
.pk-row.on {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}
.pk-box {
  flex: none;
  width: 12px;
  height: 12px;
  margin: 0;
  accent-color: var(--accent);
}
.pk-order {
  flex: none;
  width: 12px;
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: 10.5px;
  text-align: right;
}
.pk-nm {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pk-hint {
  flex: none;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10.5px;
}
.pk-empty {
  margin: 12px 8px;
  color: var(--text-faint);
  font-size: 11.5px;
  text-align: center;
}
.pk-foot {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  border-top: 1px solid var(--border-soft);
  background: var(--bg-panel-2);
}
.pk-sp {
  flex: 1;
}
.pk-ico {
  width: 22px;
  height: 22px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text-dim);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.pk-ico:disabled {
  opacity: 0.35;
  cursor: default;
}
.pk-ico:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}
.pk-btn {
  height: 22px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.pk-btn:hover {
  background: var(--bg-hover);
}
.pk-btn.on {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
