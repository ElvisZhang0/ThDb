<script setup lang="ts">
/**
 * 「查看数据」上方的过滤条。
 *
 * 只对**表数据**出现（编辑器里手写的 SQL 由用户自己写 where）。
 * 条件交给数据库执行而不是在前端筛已有行：一页只有 50 行，
 * 前端筛等于告诉用户"这 50 行里没有"，而他要问的是整张表里有没有。
 *
 * 括号是打在条件两侧的小字符，点一下就亮 —— 和用户在 SQL 里读到的一样：
 * `a = 1 or ( b = 2 and c = 3 )`，想包哪几行就在那几行首尾各点一个。
 * 连接词夹在两个括号点之间，点它就是改这一段的 AND / OR。
 */
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import type { ColumnMeta } from '../../electron/types'
import {
  FILTER_OPS,
  type CondMarks,
  type FilterCond,
  type FilterOp,
  type FilterState
} from '../utils/sql'
import { useAppStore } from '../stores/app'
import SelectBox from './SelectBox.vue'

const props = defineProps<{
  /** 当前结果的列。过滤只能按结果里真实存在的列来 */
  columns: ColumnMeta[]
}>()

const store = useAppStore()

/* 两个下拉的选项。原生 select 吃的是 <option>，自绘下拉收 {value,label} ——
   value 必须和原值同类型，否则回填时找不到当前项、下拉会显示成空白 */
const colOpts = computed(() => props.columns.map((c) => ({ value: c.name, label: c.name })))
const opOpts = computed(() => FILTER_OPS.map((o) => ({ value: o.id as string, label: o.label })))

const blankCond = (): FilterCond => ({
  column: props.columns[0]?.name ?? '',
  op: 'contains',
  value: ''
})
const blankMark = (): CondMarks => ({ l: false, r: false })

/**
 * 深拷贝。store 里存的就是这份对象的引用，不拷的话用户在这边改一个字符，
 * 已经生效的过滤条件（翻页还在用它）也跟着变。
 */
function clone(s: FilterState): FilterState {
  return JSON.parse(JSON.stringify(s)) as FilterState
}

/**
 * 条件、连接词、括号点是三个平行数组，缺一条就整条错位，进来先把长度对齐。
 *
 * 注意这里**不补空条件**：没有过滤就是没有，条上只留一句"未设置过滤条件"。
 * 以前空着也塞一行 `id 包含 [空]`，让人以为表带着条件打开 —— 而且那一行
 * 长得就像"已经生效的过滤"，跟旁边排序条的"未设置排序"完全两种表达。
 */
function normalize(s: FilterState): FilterState {
  s.conds = s.conds ?? []
  s.joins = (s.joins ?? []).slice(0, Math.max(0, s.conds.length - 1))
  while (s.joins.length < s.conds.length - 1) s.joins.push('and')
  s.marks = (s.marks ?? []).slice(0, s.conds.length)
  while (s.marks.length < s.conds.length) s.marks.push(blankMark())
  return s
}

/** 打开时把已经生效的条件读回来，否则重新进这张表会显示成"没过滤"却只出来几行 */
const saved = store.activeTab?.target?.filter
const st = ref<FilterState>(normalize(saved ? clone(saved) : { conds: [], joins: [], marks: [] }))

function needsValue(op: FilterOp): boolean {
  return FILTER_OPS.find((o) => o.id === op)?.needsValue ?? true
}

const joinOf = (i: number): 'and' | 'or' => st.value.joins[i] ?? 'and'
/** 下标可能落在数组尾巴外面（刚删完一条），模板里一律走这里，别直接 marks[i] */
const markOf = (i: number): CondMarks => st.value.marks[i] ?? { l: false, r: false }

/* ------------------------------------------------------------------ 编辑 */

function toggleMark(i: number, side: 'l' | 'r'): void {
  const m = st.value.marks[i]
  if (!m) return
  // 收括号得先有开着的。没配对的 `)` 拼进 SQL 也只能被丢掉，
  // 那就别在界面上点亮 —— 亮了却没生效，比不让点更让人糊涂
  if (side === 'r' && !m.r && openDepthBefore(i) === 0) {
    ElMessage.info('先在某个条件前面点一个「(」，再来收这个「)」')
    return
  }
  m[side] = !m[side]
}

/** 走到第 i 个条件（含）时，还开着几个括号 */
function openDepthBefore(i: number): number {
  let d = 0
  const s = st.value
  for (let k = 0; k <= i; k++) {
    if (s.marks[k]?.l) d++
    if (s.marks[k]?.r && d) d--
  }
  return d
}

/**
 * 删掉条件后重新配对一遍，把落单的 `)` 熄掉。
 *
 * 括号挂在被删的那一行上时，剩下那个 `)` 就没人接了 —— 让它继续亮着，
 * 界面上看着像有括号、SQL 里却没有。
 */
function sanitizeMarks(): void {
  let d = 0
  for (const m of st.value.marks) {
    if (m.l) d++
    if (m.r) {
      if (d) d--
      else m.r = false
    }
  }
}

function toggleJoin(i: number): void {
  st.value.joins[i] = joinOf(i) === 'and' ? 'or' : 'and'
}

function addCond(): void {
  const s = st.value
  s.conds.push(blankCond())
  s.joins.push('and')
  s.marks.push(blankMark())
}

function removeCond(i: number): void {
  const s = st.value
  s.conds.splice(i, 1)
  s.marks.splice(i, 1)
  // joins[i] 连的是 conds[i] 和 conds[i+1]：删中间删它，删末尾删前一个
  if (i < s.joins.length) s.joins.splice(i, 1)
  else s.joins.splice(i - 1, 1)
  // 删光就是"没有条件"，不要再补一行空的 —— 空行会让人以为还有过滤没设完
  sanitizeMarks()
}

/**
 * 还开着的括号有几个。
 *
 * 提示要和拼出来的 SQL 说同一件事：只有真正能配上的 `(` 才算"未收"，
 * 落单的 `)` 已经被 sanitizeMarks / toggleMark 挡在门外了。
 */
const unclosed = computed<number>(() => openDepthBefore(st.value.conds.length - 1))

/**
 * 给「最后一个条件的右括号」加呼吸提示。
 *
 * 用户点了 `(` 之后最容易漏的就是收尾，把唯一还缺的那个点标出来，
 * 比在角落写一句"有 1 个括号未闭合"更省一次寻找。
 */
function hintClose(i: number): boolean {
  return unclosed.value > 0 && i === st.value.conds.length - 1 && !markOf(i).r
}

/* ------------------------------------------------------------------ 应用 */

function usableCount(): number {
  return st.value.conds.filter(
    (c) => c.column && (needsValue(c.op) ? c.value.trim() !== '' : true)
  ).length
}

const busy = computed(() => store.activeTab?.running ?? false)

async function apply(): Promise<void> {
  await store.applyTableFilter(usableCount() ? clone(st.value) : null)
}

async function clear(): Promise<void> {
  // 走一遍 normalize：三个平行数组少补一个，模板下标就会越界，整条过滤栏会渲染不出来
  st.value = normalize({ conds: [], joins: [], marks: [] })
  await store.applyTableFilter(null)
}
</script>

<template>
  <div class="fbar">
    <span class="flabel">过滤</span>

    <!-- 空态和排序条保持一致：没有条件就说没有，不摆一行空壳 -->
    <span v-if="!st.conds.length" class="fempty">未设置过滤条件（点「+ 条件」添加）</span>

    <template v-for="(c, i) in st.conds" :key="i">
      <!--
        一段 = 连接词 + `(` + 条件 + `)`。
        必须整体不拆行：条件换行时括号留在上一行，下一行那几个字就看不出属于谁了。
      -->
      <div class="fseg">
        <!-- 连接词待在两个括号点中间，也就是括号外面 -->
        <button
          v-if="i"
          class="fjoin"
          :title="`点击切换 AND / OR（现在是 ${joinOf(i - 1).toUpperCase()}）`"
          @click="toggleJoin(i - 1)"
        >{{ joinOf(i - 1) === 'or' ? 'OR' : 'AND' }}</button>

        <!-- 条件前的开括号：点亮就是 `( 这一行 …` -->
        <button
          class="pbtn"
          :class="{ on: markOf(i).l }"
          :title="markOf(i).l ? '取消这个（' : '从这里开始一个括号'"
          @click="toggleMark(i, 'l')"
        >(</button>

        <span class="fcond">
          <SelectBox
            class="fcol"
            :model-value="c.column"
            :options="colOpts"
            :min-width="110"
            title="按哪一列过滤"
            @update:model-value="(v) => (c.column = String(v))"
          />
          <SelectBox
            class="fop"
            :model-value="c.op"
            :options="opOpts"
            :min-width="72"
            title="比较方式"
            @update:model-value="(v) => (c.op = v as FilterOp)"
          />
          <input
            v-if="needsValue(c.op)"
            v-model="c.value"
            class="finput"
            placeholder="值"
            spellcheck="false"
            @keydown.enter.prevent="apply"
          />
          <span v-else class="fnone">—</span>
          <button class="fx" title="删掉这个条件" @click="removeCond(i)">✕</button>
        </span>

        <!-- 条件后的闭括号：点亮就是 `… 这一行 )` -->
        <button
          class="pbtn"
          :class="{ on: markOf(i).r, hint: hintClose(i) }"
          :title="markOf(i).r ? '取消这个）' : '在这里收括号'"
          @click="toggleMark(i, 'r')"
        >)</button>
      </div>
    </template>

    <div class="facts">
      <span
        v-if="unclosed"
        class="fwarn"
        :title="`有 ${unclosed} 个 ( 还没收尾，会一直包到最后一个条件`"
      >
        {{ unclosed }} 个 ( 未收
      </span>
      <button class="fbtn" title="再加一个条件" @click="addCond">+ 条件</button>
      <button class="fbtn primary" :disabled="busy" @click="apply">
        {{ busy ? '查询中…' : '应用' }}
      </button>
      <button class="fbtn" title="清掉所有条件，看全表" @click="clear">清除</button>
    </div>
  </div>
</template>

<style scoped>
.fbar {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--border-soft);
  background: var(--bg-panel);
  font-size: 11.5px;
}
.flabel {
  color: var(--text-faint);
  letter-spacing: 0.06em;
  margin-right: 2px;
}
/* 没设条件时的占位：同排序条的 .snone，一行淡字，不占位也不空着 */
.fempty {
  color: var(--text-faint);
  font-size: 11px;
}
/*
 * 一段 = AND/OR + `(` + 条件 + `)`。
 *
 * flex 0 0 auto 让它整个不收缩、不被拆到两行：括号是给"这一行条件"打的，
 * 括号留在上一行、条件翻到下一行，就等于没说清包的是谁。
 */
.fseg {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.fcond {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.finput {
  height: 22px;
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
  outline: none;
}
/*
 * 两个下拉交给自绘的 SelectBox：原生 select 展开后的选中项是系统蓝，
 * 跟应用里"选中 = 淡青底"对不上（原因见 SelectBox.vue 顶部注释）。
 * 这里只管宽度 —— 长的列名要截在 150px 内，比较方式那列更窄。
 */
.fcol {
  max-width: 150px;
}
.fop {
  max-width: 84px;
}
.finput {
  width: 130px;
}
.finput:focus {
  border-color: var(--accent-line);
}
.fnone {
  width: 130px;
  color: var(--text-faint);
  text-align: center;
}
/*
 * 括号点。
 *
 * 没点的时候也占位置（7px）但不画出来 —— 一直亮着两排括号会把这栏变成一片噪点，
 * 鼠标扫过这一行才显形。占位不能用 padding 缩，否则点亮时整行会左右跳。
 */
.pbtn {
  flex: 0 0 auto;
  width: 8px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
  line-height: 22px;
  text-align: center;
  opacity: 0.3;
  cursor: pointer;
  transition: opacity 0.1s, color 0.1s;
}
.fbar:hover .pbtn {
  opacity: 0.62;
}
.pbtn:hover {
  opacity: 1;
  background: var(--bg-hover);
  color: var(--accent);
}
/* 点亮：颜色抬起来，底上再垫一层极淡的同色，一眼能看出这个括号是"生效中" */
.pbtn.on {
  opacity: 1;
  color: var(--accent);
  background: var(--accent-soft);
}
.pbtn.on:hover {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 14%, transparent);
}
/* 漏了收尾时唯一还缺的那个点：轻微呼吸，不做动画也能看见它是橙的 */
.pbtn.hint {
  opacity: 1;
  color: #e08a3c;
  background: color-mix(in srgb, #e08a3c 14%, transparent);
  animation: pbtn-breathe 1.6s ease-in-out infinite;
}
@keyframes pbtn-breathe {
  0%,
  100% {
    opacity: 0.55;
  }
  50% {
    opacity: 1;
  }
}
.fjoin {
  height: 20px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 10.5px;
  letter-spacing: 0.04em;
  cursor: pointer;
}
/* 平时只是个安静的小标签，鼠标扫过才现出"可以点"的样子 */
.fjoin:hover {
  border-color: var(--border);
  background: var(--bg-hover);
  color: var(--text);
}
.fwarn {
  padding: 0 5px;
  height: 18px;
  line-height: 18px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, #e08a3c 12%, transparent);
  color: #e08a3c;
  font-size: 10.5px;
  white-space: nowrap;
  cursor: default;
}
.fx {
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-faint);
  font-size: 10px;
  cursor: pointer;
}
.fx:hover {
  background: var(--bg-hover);
  color: var(--danger);
}
.facts {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}
.fbtn {
  height: 22px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-dim);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.fbtn:hover {
  color: var(--text);
  border-color: var(--accent-line);
}
.fbtn.primary {
  color: var(--accent);
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.fbtn.primary:hover {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
.fbtn:disabled {
  opacity: 0.45;
  cursor: default;
}
.fbtn:disabled:hover {
  color: var(--text-dim);
  border-color: var(--border);
}
</style>
