<script setup lang="ts">
/**
 * 列类型输入框：能敲，也能选。
 *
 * 候选**不在这里写死**，由调用方从数据库现读（`pg_type` / 静态语法表）后传进来。
 * 所以这个组件只管三件事：铺开列表、按输入过滤、把选中的原文回传。
 * 不分组、不排序、不翻译 —— 数据库里叫 `character varying` 就显示
 * `character varying`，看到的就是将来写进 DDL 的那一串。
 *
 * 用 autocomplete 而不是 el-select + filterable/allow-create，是因为后者的
 * "自由输入"只在回车时才落地 —— 敲完 `numeric(10,3)` 直接去点保存，
 * 浮层一关，值会退回上一次选中的那项，等于白敲。autocomplete 的 v-model
 * 本身就是文本框内容，边敲边写，不存在这个坑。
 *
 * 过滤不到任何东西时补一条「按 Enter 用这个」—— 带参数的类型
 * （`geometry(Point,4326)`、`enum('a','b')`）不在候选里，得留个出口。
 */
import { ref } from 'vue'
import { defaultColumnType } from '../utils/columnTypes'
import type { DbKind } from '../../electron/types'

const props = defineProps<{
  modelValue: string
  /** 数据库给的类型名清单（不含长度参数） */
  options: string[]
  /**
   * 个别候选的右侧说明（`varchar` → 「同 character varying」）。
   * 库里的规范名和语法别名指向同一个类型，不加一句就看着像两种不同的东西。
   */
  notes?: Record<string, string>
  /** 只用于空值时的占位符，不影响候选 */
  kind: DbKind
}>()

const emit = defineEmits<{
  'update:modelValue': [v: string]
}>()

const placeholder = () => defaultColumnType(props.kind)

const rootEl = ref<HTMLElement | null>(null)

interface Row {
  value: string
  /** 右侧那行灰字：别名说明 / 自增限制 */
  note?: string
  /** 用户自己敲出来的那个（候选里没有） */
  custom?: boolean
}

/** 一条候选：名字 + 说明 */
function row(v: string): Row {
  const note = props.notes?.[v]
  return note ? { value: v, note } : { value: v }
}

/**
 * 刚聚焦时输入框里已经有值（比如 `integer`），EP 会拿这个值去过滤，
 * 于是点开只看见 "integer" 一条 —— 看着像坏了。记下聚焦那一刻的值，
 * 这一次取建议直接给全表；之后就按输入正常过滤。
 */
let focusSeed: string | null = null
/** 刚从列表里选过一项：此时再点输入框，EP 不会再取建议，得手动补一次 */
let picked = false

function onFocus(): void {
  focusSeed = props.modelValue ?? ''
  picked = false
}

function all(): Row[] {
  return props.options.map(row)
}

function fetch(q: string, cb: (rows: Row[]) => void): void {
  if (focusSeed !== null && q === focusSeed) {
    focusSeed = null
    cb(all())
    revealCurrent()
    return
  }
  focusSeed = null

  const key = q.trim().toLowerCase()
  const hit = key ? props.options.filter((v) => v.toLowerCase().includes(key)) : props.options
  if (hit.length) {
    cb(hit.map(row))
    return
  }
  // 候选里没有：把敲的内容原样作为一条，选中即写回
  const raw = q.trim()
  cb(raw ? [{ value: raw, custom: true }] : [])
}

function pick(item: Row): void {
  picked = true
  // 点"自定义"那一条等于什么也没改，值保持原样即可
  if (!item.custom) emit('update:modelValue', item.value)
}

/**
 * 把当前值那一行滚进视野。
 *
 * 候选从几十到上百条都有，不滚的话点开看到的是从第一条开始的一屏，
 * 用户得自己往下找"我现在是哪个类型"。
 *
 * 两处讲究：
 * · 浮层刚挂上去时还在过渡里（`offsetHeight` 是 0）。`querySelector` 照样
 *   能找到节点，但这时 `scrollIntoView` 等于什么都没做 —— 所以要先等到它
 *   真有高度再滚，而不是"找到节点就滚"。
 * · 直接改滚动容器的 `scrollTop`（EP 的列表外层是 `el-scrollbar__wrap`），
 *   并把目标行放到可视区中间，比 `scrollIntoView({block:'nearest'})` 稳。
 */
function revealCurrent(tries = 12): void {
  setTimeout(() => {
    const pop = document.querySelector<HTMLElement>('.type-pop')
    const wrap = pop?.querySelector<HTMLElement>('.el-scrollbar__wrap')
    const el = pop?.querySelector<HTMLElement>('.tp-row.on')
    if (!pop || !wrap || !el || !pop.offsetHeight) {
      if (tries > 0) revealCurrent(tries - 1)
      return
    }
    const r = el.getBoundingClientRect()
    const w = wrap.getBoundingClientRect()
    const delta = r.top - w.top - wrap.clientHeight / 2 + r.height / 2
    /*
     * 滚到位才算完，不滚一次就撒手。
     *
     * 浮层是从 transform 缩放里长出来的，动画中途量到的行位置和最终位置差一截，
     * 按它算出来的偏移量不够（实测只滚了 139px，目标行还在视口外 500px）。
     * 再量再滚，直到偏差小于 4px 或次数用完。
     */
    if (Math.abs(delta) > 4) {
      wrap.scrollTop += delta
      if (tries > 0) revealCurrent(tries - 1)
    }
  }, 40)
}

/**
 * 已经在这一栏里、又点了一下：把建议重新叫出来。
 *
 * 不重新 focus 一次是不行的 —— EP 的浮层由"有建议 + activated"两个条件决定，
 * 选完一项后建议列表被清空，浮层收起，而 focus 事件不会因为再点一次而重发。
 * 直接派发一个 focus 事件（而不是 blur + focus）能绕开它内部那个
 * `ignoreFocusEvent` 状态机，不会有"下一次点开反而没反应"的后遗症。
 */
function onClick(): void {
  if (!picked) return
  const inp = rootEl.value?.querySelector('input')
  if (!inp || document.activeElement !== inp) return
  picked = false
  inp.dispatchEvent(new FocusEvent('focus'))
}

/**
 * 点收起态右侧那枚全局下拉箭头（--chevron）时展开候选。
 *
 * el-autocomplete 本身不带下拉图标，也不响应"点图标展开"——展开全靠输入框的
 * focus。所以这里手动补一步：箭头用 @mousedown.prevent 挡住默认行为，避免点击
 * 把输入框的焦点抢走；然后按焦点状态决定是 focus() 还是补派一次 focus 事件。
 * 已经聚焦时 focus() 不会再触发事件，只能手动派发（和 onClick 同一套理由）。
 */
function openByChevron(): void {
  const inp = rootEl.value?.querySelector('input')
  if (!inp) return
  picked = false
  if (document.activeElement === inp) inp.dispatchEvent(new FocusEvent('focus'))
  else inp.focus()
}
</script>

<template>
  <div ref="rootEl" class="tp-wrap" @click="onClick">
    <el-autocomplete
      :model-value="modelValue"
      :fetch-suggestions="fetch"
      :placeholder="placeholder()"
      :debounce="60"
      :trigger-on-focus="true"
      :select-when-unmatched="true"
      :fit-input-width="false"
      value-key="value"
      size="small"
      popper-class="type-pop"
      @update:model-value="emit('update:modelValue', $event)"
      @focus="onFocus"
      @select="pick"
    >
      <!--
        收起态右侧那枚箭头：用全局 --chevron，跟过滤条下拉（SelectBox）、原生
        select 自绘箭头是同一枚。el-autocomplete 默认不渲染后缀，不补这一格，
        类型栏就是个光秃秃的输入框 —— 和旁边那些带箭头的下拉摆在一起很出戏。
      -->
      <template #suffix>
        <span
          class="tp-chev"
          role="button"
          title="展开类型列表"
          @mousedown.prevent="openByChevron"
        />
      </template>
      <template #default="{ item }">
        <span class="tp-row" :class="{ on: item.value === modelValue, custom: item.custom }">
          <span class="tp-val">{{ item.value }}</span>
          <span v-if="item.note" class="tp-lbl">{{ item.note }}</span>
          <span v-if="item.custom" class="tp-hint">按 Enter 用这个</span>
        </span>
      </template>
    </el-autocomplete>
  </div>
</template>

<style scoped>
/* 只是给点击一个落脚点，不参与布局 */
.tp-wrap {
  min-width: 0;
}
.tp-wrap :deep(.el-autocomplete) {
  width: 100%;
}

/* 下拉箭头：全局同一枚 --chevron（SelectBox / 原生 select 自绘箭头都用它）。
   包一层 span 只为把点击区和图标对齐，颜色 / 尺寸都跟别处的下拉一致。 */
.tp-chev {
  display: block;
  width: 8px;
  height: 5px;
  background: var(--chevron) no-repeat center / 8px 5px;
  cursor: pointer;
  opacity: 0.85;
}
.tp-chev:hover {
  opacity: 1;
}
/* EP 把 suffix 塞进 .el-input__suffix，默认垂直居中但对小号输入框会偏。
   autocomplete 是 size=small，这里把内边距收紧，别让箭头把文字挤没了。 */
.tp-wrap :deep(.el-input__suffix) {
  display: flex;
  align-items: center;
  right: 6px;
}
</style>
