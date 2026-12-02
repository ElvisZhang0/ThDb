<script setup lang="ts">
/**
 * 全应用的悬停提示：把 DOM 上原生的 `title` 一律接管成 Element Plus 的 tooltip。
 *
 * 为什么用事件委托，而不是把 40 多处 `title` 逐个改成 `<el-tooltip>` 包裹：
 * 包裹会多出一层 div，标签条、工具栏、页脚这些 flex 行全要重新调间距，
 * 而且以后新写的 `title` 还得记得再包一次。委托只认属性 —— 谁写了 title，
 * 谁就有提示，结构一个字节都不用动。
 *
 * 原生提示的两个毛病也顺手解决：浏览器那个灰框要等 1 秒才出、不能换行、
 * 没有任何指向性（看不出是哪个按钮的）。换成 EP 的之后有箭头、跟随主题。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'

/** 悬停多久才弹。原生要 1 秒太长，0 又太吵；跟结果表单元格气泡的 260ms 对齐 */
const SHOW_DELAY = 260
/** 收起的动画时长，等它放完再卸组件，否则气泡是"啪"地消失 */
const LEAVE_MS = 140

const anchor = shallowRef<HTMLElement | null>(null)
const text = ref('')
const open = ref(false)
/**
 * 每次换目标就 +1，用来给 tooltip 换 key。
 *
 * 为什么非要换 key：气泡是 `virtual-ref` 挂上去的，虽然 EP 会 watch 这个属性，
 * 但"已经打开的气泡被换锚点"它不一定立刻重新定位 —— 手快划过一排按钮时
 * 会出现气泡还停在上一颗按钮下面的情况。换 key 直接重建，位置绝不会串。
 */
const seq = ref(0)

let timer: number | undefined
let leaveTimer: number | undefined

/**
 * 被我们摘下来的 title 原文。
 *
 * 为什么必须摘：不摘的话浏览器会在 1 秒后再叠一个原生灰框，两个提示同屏。
 * 为什么必须存：摘了不还，同一个元素第二次悬停就读不到内容了。
 */
const stashed = new WeakMap<HTMLElement, string>()

/** 摘掉 title 时同时打这个标记 —— 标记还在就说明"这一轮是我们接管的"，可以再认出来 */
const HELD = 'tipHeld'

/**
 * 找当前鼠标下的提示目标。
 *
 * `[title]` 找不到时还得看 `[data-tip-held]`：title 已经被我们摘掉了，
 * 如果只认 title，鼠标在同一元素内部的子节点间挪一下就会误判成"没有提示了"。
 */
function pick(from: HTMLElement): HTMLElement | null {
  return from.closest(`[title], [data-${HELD}]`) as HTMLElement | null
}

function take(el: HTMLElement): string {
  const raw = el.getAttribute('title') ?? ''
  if (raw.trim()) {
    stashed.set(el, raw)
    el.removeAttribute('title')
  }
  el.dataset[HELD] = '1'
  return raw
}

function give(el: HTMLElement): void {
  const raw = stashed.get(el)
  stashed.delete(el)
  delete el.dataset[HELD]
  // 期间组件可能把 title 换成了新值（比如切换标签），那以新值为准，别把旧的塞回去
  if (raw !== undefined && !el.hasAttribute('title')) el.setAttribute('title', raw)
}

function clearTimer(): void {
  if (timer !== undefined) {
    window.clearTimeout(timer)
    timer = undefined
  }
}

function hide(): void {
  clearTimer()
  open.value = false
  const el = anchor.value
  if (el) give(el)
  window.clearTimeout(leaveTimer)
  leaveTimer = window.setTimeout(() => {
    if (!open.value && anchor.value === el) anchor.value = null
  }, LEAVE_MS)
}

function onOver(e: PointerEvent): void {
  const from = e.target as HTMLElement | null
  if (!from || typeof from.closest !== 'function') return
  // 鼠标滑到气泡自己身上不算换目标
  if (from.closest('.el-popper')) return

  const el = pick(from)
  if (!el) {
    if (anchor.value && !anchor.value.contains(from)) hide()
    return
  }
  // 已经在同一颗元素上（正在显示 / 正在等它弹出来）就不用重来一遍。
  // 注意不能只看 el === anchor：hide() 之后 anchor 还会留 140ms 让动画放完，
  // 这期间鼠标挪出去又挪回来必须能重新弹 —— 否则快速划过再回位就永远不弹了。
  if (el === anchor.value && (open.value || timer !== undefined)) return

  // 上一个还没收（少数情况没有配对的事件）就顺手还回去
  if (anchor.value) give(anchor.value)

  const value = take(el)
  if (!value.trim()) {
    anchor.value = null
    open.value = false
    return
  }

  anchor.value = el
  text.value = value.trim()
  seq.value += 1
  // 换了目标就重新计时：跟着鼠标划过一排按钮时不该瞬间连弹
  open.value = false
  clearTimer()
  window.clearTimeout(leaveTimer)
  timer = window.setTimeout(() => {
    open.value = true
  }, SHOW_DELAY)
}

function onOut(e: PointerEvent): void {
  const el = anchor.value
  if (!el) return
  const to = e.relatedTarget as HTMLElement | null
  // 在同一元素内部的子节点之间挪动不算离开
  if (to && el.contains(to)) return
  hide()
}

/** 滚动 / 点下去 / 按 Esc：锚点位置已经不可信，直接收 */
function onAny(e: Event): void {
  if (!anchor.value) return
  if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
  hide()
}

onMounted(() => {
  document.addEventListener('pointerover', onOver)
  document.addEventListener('pointerout', onOut)
  document.addEventListener('pointerdown', onAny, true)
  document.addEventListener('keydown', onAny, true)
  window.addEventListener('scroll', onAny, true)
  window.addEventListener('blur', onAny)
  window.addEventListener('resize', onAny)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerover', onOver)
  document.removeEventListener('pointerout', onOut)
  document.removeEventListener('pointerdown', onAny, true)
  document.removeEventListener('keydown', onAny, true)
  window.removeEventListener('scroll', onAny, true)
  window.removeEventListener('blur', onAny)
  window.removeEventListener('resize', onAny)
  clearTimer()
  window.clearTimeout(leaveTimer)
})

/** 数字进内容会被 EP 当字符串处理，这里统一转一次，免得 0 / false 直接消失 */
const content = computed(() => String(text.value))
</script>

<template>
  <!--
    virtual-triggering + 受控 visible：气泡挂在"鼠标下那个真实元素"上，
    自己不带任何 DOM 包裹，所以不会影响原有布局。
    effect 用 light 而不是默认的 dark：style.css 里已经把 --el-bg-color-overlay
    映射到 --bg-elev、--el-border-color-light 映射到 --border，
    light 主题的气泡和箭头自动就是这个界面的浮层色，深浅主题都跟着变。
  -->
  <el-tooltip
    v-if="anchor"
    :key="seq"
    :visible="open"
    :virtual-ref="anchor"
    virtual-triggering
    :content="content"
    placement="top"
    effect="light"
    :show-arrow="true"
    :offset="8"
    popper-class="app-tip"
  />
</template>

<style>
/*
 * 只调排版，不碰颜色 —— 颜色全部来自上面说的那套 EP 变量映射。
 * 不加 scoped：气泡是 Teleport 到 body 的，scoped 的选择器根本盖不到。
 */
.el-popper.app-tip {
  max-width: 380px;
  padding: 6px 9px;
  font-size: 11.5px;
  line-height: 1.55;
  /* 少数 title 里带换行（SQL 片段预览），保留换行但不撑破宽度 */
  white-space: pre-line;
  overflow-wrap: anywhere;
}
</style>
