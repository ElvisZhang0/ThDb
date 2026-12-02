<script setup lang="ts">
/**
 * 日期 / 时间 / 日期时间的选择框。
 *
 * 之前这几列用的是原生 `<input type=date|time|datetime-local>`，那是浏览器自己
 * 画的一组分段控件：年、月、日各一块蓝底高亮，分隔符用 `/`，右端还挂一枚系统
 * 日历图标。表格里其它格子都是 `2023-02-28 16:03:00` 这样的纯文本，一进编辑态
 * 就换成"系统控件糊进来一块"，深色主题下尤其跳。
 *
 * 换成 Element Plus 的选择器，外观按应用现有的紧凑规格压平（25px 高、11.5px
 * 字、无边框无底色），和旁边的文本编辑框长得一样；值直接走 `value-format`，
 * 拿到的就是能写库的串，不用再 `T` 转空格那一套。
 */
import { computed, ref } from 'vue'
import type { DateKind } from '../utils/sql'

const props = withDefaults(
  defineProps<{
    kind: DateKind
    /** 库里那一串原值（`2023-01-28 16:00:36`），不保证格式整齐 */
    modelValue: string
    /** 面板挂到 body：格子只有两百来像素，面板塞不进去 */
    teleported?: boolean
  }>(),
  { teleported: true }
)

const emit = defineEmits<{
  /** 用户改了值：给回能直接写库的串 */
  (e: 'update:modelValue', v: string): void
  /** 面板开合 —— 外面靠它区分"焦点进了面板"和"这次编辑结束了" */
  (e: 'open', v: boolean): void
  /** 面板收起时按了回车：外面拿去提交（面板开着时回车归 Element 选日期） */
  (e: 'enter'): void
  (e: 'esc'): void
}>()

const picker = ref<{ focus: () => void } | null>(null)
const open = ref(false)
/** 这一轮关闭是不是用户按了 Esc —— 是的话算放弃，不能当成"改完了"去提交 */
let escHit = false

const pad = (n: string) => n.padStart(2, '0')

const mask = computed(() => {
  if (props.kind === 'date') return 'YYYY-MM-DD'
  if (props.kind === 'time') return 'HH:mm:ss'
  return 'YYYY-MM-DD HH:mm:ss'
})

/**
 * 库值 → 选择器认的串。
 *
 * 各家回来的形状不一样：PG / MySQL 是 `2024-05-01 12:00:00.123`，`date` 只有
 * 日期部分，`time` 只有时间。多出来的毫秒、时区尾巴一律丢掉 —— `value-format`
 * 里没有它们的位置，留着会让解析失败、框子空着。
 * 认不出来的返回空串：空框比一个假装有值的框诚实。
 */
const value = computed(() => {
  const s = (props.modelValue ?? '').trim()
  if (!s) return ''
  const d = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  const t = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s)
  const date = d ? `${d[1]}-${pad(d[2])}-${pad(d[3])}` : ''
  const time = t ? `${pad(t[1])}:${t[2]}:${t[3] ?? '00'}` : ''
  if (props.kind === 'date') return date
  if (props.kind === 'time') return time
  return date && time ? `${date} ${time}` : ''
})

function onPick(v: string | null): void {
  emit('update:modelValue', v ?? '')
}

function onVisible(v: boolean): void {
  open.value = v
  if (!v && escHit) {
    escHit = false
    emit('esc')
    return
  }
  emit('open', v)
}

/**
 * 键盘在输入框上就截住：编辑格的按键要冒到表格去按行跳格，这里不能放行。
 *
 * 回车：面板开着时归 Element（"选中高亮那一格"，抢了就用不了键盘挑日期），
 * 面板收起时才是"改完了，提交"。
 *
 * Esc：面板开着时先让 Element 关面板，但要记一笔 —— 关完之后是 `esc` 而不是
 * 正常收起，外面据此当作放弃，别把用户想撤销的动作提交上去。
 */
function onKey(e: KeyboardEvent): void {
  e.stopPropagation()
  if (e.key === 'Escape') {
    if (open.value) {
      escHit = true
      return
    }
    e.preventDefault()
    emit('esc')
    return
  }
  if (open.value) return
  if (e.key === 'Enter') {
    e.preventDefault()
    emit('enter')
  }
}

defineExpose({ focus: () => picker.value?.focus() })
</script>

<template>
  <el-time-picker
    v-if="kind === 'time'"
    ref="picker"
    class="dtf"
    :model-value="value"
    :format="mask"
    :value-format="mask"
    :clearable="false"
    :teleported="teleported"
    popper-class="dt-pop"
    @update:model-value="onPick"
    @visible-change="onVisible"
    @keydown="onKey"
  />
  <el-date-picker
    v-else
    ref="picker"
    class="dtf"
    :type="kind"
    :model-value="value"
    :format="mask"
    :value-format="mask"
    :clearable="false"
    :teleported="teleported"
    popper-class="dt-pop"
    @update:model-value="onPick"
    @visible-change="onVisible"
    @keydown="onKey"
  />
</template>

<!--
  这几条只能写成全局的。

  Element Plus 的日期选择器把根节点套在 `el-tooltip` 里，而 el-tooltip 是个
  fragment —— scoped 样式赖以生效的 `data-v-*` 属性传不进去（实测根元素和
  `.el-input__wrapper` 上一个都没有）。用 `.dtf` 当命名空间圈住，漏不到别处。
-->
<style>
/*
 * 选择器自带的输入框有一整套 Element 规格（1px 描边、11px 内边距、32px 高、
 * 聚焦时一圈强调色描边）。这里全压平，让它跟 `.cell-edit` 那枚裸 input 一样 ——
 * 单元格只有 26px 高，多一像素的东西都会把行撑开。
 *
 * 宽度和高度交给 Element 自己的变量（`--el-date-editor-width` 是写死的 220px，
 * `--el-component-size` 定高），比硬拼特异性稳。
 */
/*
 * 注意别在这里写 `display: block`：`.el-input` 本来是 inline-flex，
 * `.el-input__wrapper` 靠 `flex-grow: 1` 吃掉整行宽度。改成 block 之后
 * wrapper 不再是 flex item，宽度就塌回内容宽（详情栏里会缩成一小截）。
 * 宽度交给 `--el-date-editor-width` 那个变量即可。
 */
.dtf {
  --el-date-editor-width: 100%;
  --el-component-size: 25px;
  --el-input-inner-height: 25px;
  width: 100%;
  font-family: var(--font-mono);
}
.dtf.el-date-editor,
.dtf.el-time-editor {
  width: 100%;
}
/* 底色和描边的豁免写在 style.css 里（那边是 !important 的，只能同级去压），
   这里只负责内边距和圆角 —— 选择器默认那 11px 横向留白会把文字挤到中间。 */
.dtf .el-input__wrapper {
  padding: 0;
  border-radius: 0;
}
.dtf .el-input__inner {
  padding: 0;
  line-height: inherit;
  font-family: inherit;
  font-size: 11.5px;
  color: var(--text);
}
/* 前置的日历 / 时钟图标：缩到和字号同高、染成弱色，不抢文本 */
.dtf .el-input__prefix {
  order: 2;
  margin-left: 2px;
}
.dtf .el-input__prefix-inner {
  display: flex;
  align-items: center;
}
.dtf .el-input__prefix .el-input__icon {
  width: 12px;
  height: 12px;
  margin: 0;
  font-size: 12px;
  color: var(--text-faint);
}
.dtf .el-input__suffix {
  order: 3;
}

/* ------------------------------------------------------------------ 面板 */
/*
 * 面板是一颗 Teleport 到 body 的 popper，`.dt-pop` 是在 `popper-class` 里指定的。
 * 规格对齐应用里另外两处浮层（`.sb-pop` / `.fk-pop`）：1px 边、8px 圆角、
 * `--bg-elev` 底、`--shadow-pop` 投影 —— 三处弹出来得像同一个东西。
 */
/* 面板里所有"边界"共用一个色：深色下 --border(#252c39) 和 --bg-elev(#232936)
   只差几个色阶，边框、按钮描边全糊成一片，得整体提亮一档 */
.dt-pop {
  --dt-edge: var(--border);
}
:root[data-theme='dark'] .dt-pop {
  --dt-edge: #333c4d;
}
.dt-pop.el-popper {
  padding: 0;
  border: 1px solid var(--dt-edge) !important;
  border-radius: var(--radius) !important;
  background: var(--bg-elev) !important;
  box-shadow: var(--shadow-pop) !important;
}
.dt-pop .el-picker-panel {
  color: var(--text-dim);
  background: transparent;
  border: none;
  border-radius: 0;
}

/*
 * datetime 面板顶部那两个"日期 / 时间"输入框。
 *
 * style.css 给所有 `.el-input__wrapper` 上了 `--field-bg`（深色是 #0f1218，
 * 比面板底还要暗一大截），在浮起来的面上看就是两个黑洞。这里改回
 * `--bg-panel-2`：仍然是"凹一格"的意思，但没有掉进井里那么深。
 */
.dt-pop .el-date-picker__time-header {
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-soft);
  box-sizing: border-box;
}
.dt-pop .el-date-picker__time-header .el-input__wrapper {
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  background-color: var(--bg-panel-2) !important;
  box-shadow: 0 0 0 1px var(--dt-edge) inset !important;
}
.dt-pop .el-date-picker__time-header .el-input__wrapper.is-focus {
  box-shadow: 0 0 0 1px var(--accent-line) inset !important;
}
.dt-pop .el-date-picker__time-header .el-input__inner {
  font-size: 11.5px;
  color: var(--text);
}

/* 表头：年月和左右翻页箭头 */
.dt-pop .el-date-picker__header {
  margin: 0;
  padding: 6px 10px 2px;
}
.dt-pop .el-date-picker__header-label {
  color: var(--text);
  font-size: 12px;
  font-weight: 500;
}
.dt-pop .el-date-picker__header-label:hover,
.dt-pop .el-picker-panel__icon-btn:hover {
  color: var(--accent);
}
.dt-pop .el-picker-panel__icon-btn {
  margin-top: 0;
  color: var(--text-dim);
}
.dt-pop .el-picker-panel__content {
  margin: 0 8px 6px;
}
.dt-pop .el-date-table th {
  padding: 4px 0;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 400;
  border-bottom: 1px solid var(--border-soft);
}
.dt-pop .el-date-table td {
  padding: 1px 0;
}
.dt-pop .el-date-table-cell {
  height: 26px;
  padding: 1px 0;
}
.dt-pop .el-date-table-cell__text {
  width: 24px;
  height: 24px;
  line-height: 24px;
  font-size: 11.5px;
  border-radius: var(--radius-sm);
}
.dt-pop .el-date-table td.available:hover .el-date-table-cell__text {
  color: var(--text);
  background: var(--bg-hover);
}
.dt-pop .el-date-table td.today .el-date-table-cell__text {
  color: var(--accent);
  font-weight: 600;
}
/* 选中是青底 + 深字：原来那个白字在 `--accent(#2dd4bf)` 上对比度不够 */
.dt-pop .el-date-table td.current:not(.disabled) .el-date-table-cell__text {
  color: #0b1015;
  background: var(--accent);
}
.dt-pop .el-date-table td.disabled .el-date-table-cell__text {
  color: var(--text-faint);
  background: transparent;
}

/* 时间列（el-time-picker 与 datetime 面板的时间列表共用一套） */
.dt-pop .el-time-panel {
  background: var(--bg-elev);
  border: none;
}
.dt-pop .el-time-panel__content::before,
.dt-pop .el-time-panel__content::after {
  border-color: var(--border-soft);
}
.dt-pop .el-time-spinner__item {
  color: var(--text-dim);
  font-size: 11.5px;
}
.dt-pop .el-time-spinner__item:hover:not(.disabled):not(.active) {
  background: var(--bg-hover);
}
.dt-pop .el-time-spinner__item.active:not(.disabled) {
  color: var(--text);
  font-weight: 600;
}
.dt-pop .el-time-panel__footer {
  padding: 6px 8px;
  border-top: 1px solid var(--border-soft);
  background: transparent;
}

/*
 * 底部按钮。
 *
 * 日期面板走 `.el-picker-panel__footer .el-button`（此刻 / 确定），时间面板
 * 走 `.el-time-panel__btn`（取消 / 确定）—— 两套结构，但得长得一样，
 * 不然一个是描边按钮、一个是白字加粗，切过去就像换了个软件。
 */
.dt-pop .el-picker-panel__footer,
.dt-pop .el-time-panel__footer {
  padding: 6px 8px;
  border-top: 1px solid var(--border-soft);
  background: transparent;
}
.dt-pop .el-picker-panel__footer .el-button,
.dt-pop .el-time-panel__btn {
  height: 24px;
  padding: 0 10px;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--text-dim);
  background: transparent;
  border: 1px solid var(--dt-edge);
  border-radius: var(--radius-sm);
}
.dt-pop .el-picker-panel__footer .el-button:hover,
.dt-pop .el-time-panel__btn:hover {
  color: var(--accent);
  background: var(--accent-soft);
  border-color: var(--accent-line);
}
/* 「确定」是主操作，浅一档的强调色边；「此刻 / 取消」保持中性 */
.dt-pop .el-time-panel__btn.confirm {
  color: var(--accent);
  border-color: var(--accent-line);
}
</style>
