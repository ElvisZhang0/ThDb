<script setup lang="ts">
/**
 * 自绘下拉。
 *
 * ── 为什么不直接用原生 <select> ───────────────────────────────────────
 * 展开后的那串选项是浏览器的浮层窗口，不受页面 CSS 管：选中项永远是系统强调色
 * （Windows 上是一抹亮蓝），`option:checked` 只能改字色和普通项底色，选中行
 * 仍会被它自己的高亮盖掉（实测见 scripts/select-color-probe.cjs）。
 *
 * 而这个应用里"选中"只有一种说法：淡青底（--accent-soft）+ 强调色字 ——
 * 左侧树、全部标签、右键菜单全是这一支。原生下拉在同一个屏幕上呈现成另一种
 * 蓝，看着像别人的控件。既然改不动它的高亮，就把这一层自己画。
 *
 * 收起态的观感和原来的 `.fsel` / `.psel` 完全一致：同样的 1px 描边、同样的
 * --chevron 箭头、同样的 22 / 20px 高度，所以换掉之后界面上看不出"换过控件"，
 * 只有展开的那一层变了。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

export interface SelectOption {
  value: string | number
  label: string
}

const props = withDefaults(
  defineProps<{
    modelValue: string | number
    options: SelectOption[]
    /** 尺寸档：field = 过滤条那种 22px，mini = 页脚那种 20px */
    variant?: 'field' | 'mini'
    placeholder?: string
    emptyText?: string
    title?: string
    disabled?: boolean
    /** 弹层最小宽度，默认跟按钮一样宽 */
    minWidth?: number
  }>(),
  {
    variant: 'field',
    placeholder: '',
    emptyText: '没有可选项',
    title: '',
    disabled: false,
    minWidth: 0
  }
)

const emit = defineEmits<{ 'update:modelValue': [v: string | number] }>()

const root = ref<HTMLDivElement | null>(null)
const btn = ref<HTMLButtonElement | null>(null)
const pop = ref<HTMLDivElement | null>(null)

const open = ref(false)
/** 键盘落点。鼠标移上去也跟着变，保证"回车选中的"和"鼠标指着的"是同一项 */
const cursor = ref(-1)
const popStyle = ref<Record<string, string>>({})

const current = computed(() => props.options.find((o) => o.value === props.modelValue))
const label = computed(() => current.value?.label ?? props.placeholder)

/* ------------------------------------------------------------------ 开合 */

/**
 * 按按钮当前的位置把浮层挂上去：下面放得下就朝下，放不下且上面更宽裕就翻上去。
 *
 * 抽出来是因为滚动时也要重算。浮层是 fixed 的，不跟着重算就会跟按钮脱开。
 */
function place(r: DOMRect): void {
  const w = Math.max(r.width, props.minWidth)
  const h = pop.value?.offsetHeight ?? 0
  const below = window.innerHeight - r.bottom - 8
  if (h > below && r.top - 8 > below) {
    popStyle.value = {
      left: `${r.left}px`,
      bottom: `${window.innerHeight - r.top + 4}px`,
      minWidth: `${w}px`
    }
  } else {
    popStyle.value = { left: `${r.left}px`, top: `${r.bottom + 4}px`, minWidth: `${w}px` }
  }
}

async function openList(): Promise<void> {
  if (props.disabled || open.value) return
  const r = btn.value?.getBoundingClientRect()
  if (!r) return
  // 先按"朝下"挂上去，量完真实高度再决定要不要翻到上面
  popStyle.value = {
    left: `${r.left}px`,
    top: `${r.bottom + 4}px`,
    minWidth: `${Math.max(r.width, props.minWidth)}px`
  }
  cursor.value = Math.max(
    0,
    props.options.findIndex((o) => o.value === props.modelValue)
  )
  open.value = true
  await nextTick()
  place(r)
  pop.value?.querySelector('.sb-item.hot')?.scrollIntoView({ block: 'nearest' })
}

function closeList(): void {
  open.value = false
  cursor.value = -1
}

function toggle(): void {
  if (open.value) closeList()
  else void openList()
}

function pick(o: SelectOption): void {
  emit('update:modelValue', o.value)
  closeList()
  btn.value?.focus()
}

/* ---------------------------------------------------------------- 键盘 */

function moveCursor(step: number): void {
  const n = props.options.length
  if (!n) return
  const from = cursor.value < 0 ? (step > 0 ? -1 : n) : cursor.value
  cursor.value = (from + step + n) % n
  pop.value?.querySelector('.sb-item.hot')?.scrollIntoView({ block: 'nearest' })
}

function onKey(e: KeyboardEvent): void {
  if (props.disabled) return
  if (!open.value) {
    // 空格/回车/上下箭头都当成"打开"，和原生 select 的手感对齐
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
      e.preventDefault()
      void openList()
    }
    return
  }
  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault()
      moveCursor(1)
      break
    case 'ArrowUp':
      e.preventDefault()
      moveCursor(-1)
      break
    case 'Home':
      e.preventDefault()
      cursor.value = 0
      break
    case 'End':
      e.preventDefault()
      cursor.value = props.options.length - 1
      break
    case 'Enter':
    case ' ':
      e.preventDefault()
      if (props.options[cursor.value]) pick(props.options[cursor.value])
      break
    case 'Escape':
      e.preventDefault()
      closeList()
      break
    case 'Tab':
      closeList()
      break
  }
}

/* ------------------------------------------------------------ 点外面关 */

function onDocDown(e: MouseEvent): void {
  if (!open.value) return
  const t = e.target as Node
  if (root.value?.contains(t) || pop.value?.contains(t)) return
  closeList()
}

/**
 * 页面滚动 / 窗口缩放时把浮层重新对齐到按钮上。
 *
 * 这里**不能**见到 scroll 就关：浮层自己带 overflow-y，选项一多就得滚，
 * 而 scroll 事件在捕获阶段能被 window 收到 —— 用户在列表里滚一格，菜单当场消失。
 * 所以先认出"这刀是浮层自己滚的"，放过去；真正该收的是按钮被滚出可视区。
 */
function onViewportChange(e: Event): void {
  if (!open.value) return
  const t = e.target
  if (t instanceof Node && (pop.value?.contains(t) || root.value?.contains(t))) return
  const r = btn.value?.getBoundingClientRect()
  if (!r) return
  if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) {
    closeList()
    return
  }
  place(r)
}

onMounted(() => {
  document.addEventListener('mousedown', onDocDown, true)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('scroll', onViewportChange, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocDown, true)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
})
</script>

<template>
  <div ref="root" class="sb" :class="[variant, { open, disabled }]">
    <button
      ref="btn"
      type="button"
      class="sb-btn"
      :title="title || label"
      :disabled="disabled"
      @click="toggle"
      @keydown="onKey"
    >
      <span class="sb-label" :class="{ ph: !current }">{{ label }}</span>
      <span class="sb-chev" />
    </button>

    <!-- 挂到 body：过滤条会换行、表格自己有 overflow，留在原地会被裁掉一截 -->
    <Teleport to="body">
      <div v-if="open" ref="pop" class="sb-pop" :class="variant" :style="popStyle">
        <button
          v-for="(o, i) in options"
          :key="String(o.value)"
          type="button"
          class="sb-item"
          :class="{ on: o.value === modelValue, hot: i === cursor }"
          :title="o.label"
          @mouseenter="cursor = i"
          @click="pick(o)"
        >
          {{ o.label }}
        </button>
        <div v-if="!options.length" class="sb-empty">{{ emptyText }}</div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.sb {
  position: relative;
  display: inline-flex;
  min-width: 0;
}

.sb-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  height: 22px;
  padding: 0 5px 0 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  outline: none;
}
.sb.mini .sb-btn {
  height: 20px;
  padding: 0 4px 0 5px;
  font-size: 11px;
}
.sb-btn:hover {
  border-color: var(--accent-line);
}
/* 展开时按钮也保持"被点亮"的样子 —— 浮层离按钮有 4px，中间没有这条线牵着，
   眼睛容易找不到它是从哪儿弹出来的 */
.sb-btn:focus-visible,
.sb.open .sb-btn {
  border-color: var(--accent-line);
}
.sb.disabled .sb-btn {
  opacity: 0.45;
  cursor: default;
}
.sb.disabled .sb-btn:hover {
  border-color: var(--border);
}

.sb-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-label.ph {
  color: var(--text-faint);
}

/* 和 .fsel / .psel 收起态用的是同一枚箭头（--chevron），展开前后不换脸 */
.sb-chev {
  flex: 0 0 auto;
  width: 8px;
  height: 5px;
  background-image: var(--chevron);
  background-repeat: no-repeat;
  background-position: center;
  background-size: 8px 5px;
  opacity: 0.85;
}
.sb.mini .sb-chev {
  width: 7px;
  height: 4.5px;
  background-size: 7px 4.5px;
}

/* ---------------------------------------------------------------- 浮层 */
.sb-pop {
  position: fixed;
  z-index: 3200;
  max-height: 288px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
}
.sb-item {
  display: block;
  width: 100%;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
  line-height: 24px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.sb-pop.mini .sb-item {
  height: 22px;
  font-size: 11px;
  line-height: 22px;
}
/* 鼠标扫过的那一项：只抬一层底色，不染色 —— 颜色留给"当前选中"那一项 */
.sb-item.hot {
  background: var(--bg-hover);
}
/*
 * 当前选中项：和左侧树的选中态同一支（淡青底 + 强调色字）。
 * 故意不给"悬停时再重一档"的规则 —— 展开那一刻光标就落在当前项上，
 * 一重一淡会让用户看到的第一个颜色不是选中色，和树里的淡青对不上。
 */
.sb-item.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 500;
}
.sb-empty {
  padding: 6px 8px;
  color: var(--text-faint);
  font-size: 11.5px;
}
</style>
