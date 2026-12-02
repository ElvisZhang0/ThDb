<script setup lang="ts">
/**
 * 「查看数据」上方的排序条。
 *
 * 和过滤条同一条逻辑：条件交给数据库，不是把当前这一页在内存里重排 ——
 * 一页只有 50 行，前端排等于在"这一页里找最大值"，跟整表无关。
 *
 * 为什么要一条独立的条件栏，而不是只靠点列头：
 *   · 多列。先按行政区、再按面积倒序，列头点不出来第二列；
 *   · 看得见。列头只有一个小三角，点过三列之后没人记得主序是谁；
 *   · 能一次配完再查。列头是"点一下就重查一次"，配两列要等两次查询。
 *
 * 列头点击仍然有效：store 里那份排序是同一个数，改完这里会跟着刷新。
 */
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import type { ColumnMeta } from '../../electron/types'
import { sortableType, type SortSpec } from '../utils/sql'
import { useAppStore } from '../stores/app'
import SelectBox from './SelectBox.vue'

const props = defineProps<{
  /** 当前结果的列。排序只能按结果里真实存在的列来 */
  columns: ColumnMeta[]
  /**
   * 已经生效的排序，从上面传下来而不是自己读 store。
   *
   * store 里的 TableTarget 是 markRaw 的（它只是"跟着标签走的参数包"，
   * 不需要逐字段追踪），所以组件内部 `store.activeTab.target.sorts` 拿不到更新通知 ——
   * 靠父组件重渲染时把新值传进来，这里才跟得上。
   */
  sorts?: SortSpec[]
}>()

const store = useAppStore()

/** 只列能 order by 的列：geometry / json 这类放进 order by 只会换来一句报错 */
const colOpts = computed(() =>
  props.columns
    .filter((c) => sortableType(c.dataType ?? ''))
    .map((c) => ({ value: c.name, label: c.name }))
)

function clone(list: SortSpec[]): SortSpec[] {
  return list.map((s) => ({ column: s.column, dir: s.dir }))
}

/** 已经生效的排序。列头点完、翻页、重查都是这一份 */
const applied = computed<SortSpec[]>(() => props.sorts ?? [])

const st = ref<SortSpec[]>(clone(applied.value))

/* 列头点击、翻页重查、切表都会动上面那份：这里跟着重读，
   否则条上显示的是上一轮的条件，点「应用」会把列头刚做的排序覆盖掉。 */
watch(
  () => props.sorts,
  (v) => {
    st.value = v ? clone(v) : []
  },
  { deep: true }
)

const busy = computed(() => store.activeTab?.running ?? false)

/* ------------------------------------------------------------------ 编辑 */

function addRow(): void {
  const used = new Set(st.value.map((s) => s.column))
  const free = colOpts.value.find((o) => !used.has(String(o.value)))
  const column = String(free?.value ?? colOpts.value[0]?.value ?? '')
  if (!column) return
  st.value.push({ column, dir: 'asc' })
}

function removeAt(i: number): void {
  st.value.splice(i, 1)
}

function toggleDir(i: number): void {
  const s = st.value[i]
  if (s) s.dir = s.dir === 'asc' ? 'desc' : 'asc'
}

/** 已经被前面几条用掉的列，在下拉里标灰 —— 同一列排两次是空操作，只会让人怀疑没生效 */
function usedElsewhere(i: number, name: string): boolean {
  return st.value.some((s, k) => k !== i && s.column === name)
}

/* ------------------------------------------------------------------ 应用 */

async function apply(): Promise<void> {
  // 草稿挂在行号上：换一批行之后会串到别人身上。列头排序早就拦了，这条路径同样要拦
  if (store.editPending > 0) {
    ElMessage.warning('还有改动没提交，先点页脚的 ✓ 写库（或撤销）再排序')
    return
  }
  await store.setTableSorts(clone(st.value))
}

async function clear(): Promise<void> {
  st.value = []
  await store.setTableSorts([])
}
</script>

<template>
  <div class="sbar">
    <span class="slabel">排序</span>

    <!-- 还没配条件时给一句虚位提示，免得整条栏只剩一个空行让人不知道能点什么 -->
    <span v-if="!st.length" class="snone">未设置排序（点列头也可以）</span>

    <div v-for="(s, i) in st" :key="i" class="sseg">
      <span class="snum" :title="`第 ${i + 1} 排序条件：排在前面的优先级更高`">{{ i + 1 }}</span>
      <SelectBox
        class="scol"
        :model-value="s.column"
        :options="colOpts"
        :min-width="110"
        :title="usedElsewhere(i, s.column) ? '这一列已经在前面排过了' : '按哪一列排序'"
        @update:model-value="(v) => (s.column = String(v))"
      />
      <button
        class="sdir"
        :class="{ desc: s.dir === 'desc' }"
        :title="s.dir === 'desc' ? '现在是倒序，点击改升序' : '现在是升序，点击改倒序'"
        @click="toggleDir(i)"
      >
        {{ s.dir === 'desc' ? '▼' : '▲' }}
      </button>
      <button class="sx" title="删掉这个排序条件" @click="removeAt(i)">✕</button>
    </div>

    <div class="sacts">
      <button class="sbtn" :disabled="!colOpts.length" title="再加一个排序条件" @click="addRow">
        + 排序
      </button>
      <button class="sbtn primary" :disabled="busy" @click="apply">
        {{ busy ? '查询中…' : '应用' }}
      </button>
      <button class="sbtn" title="清掉排序，回到表本来的顺序" @click="clear">清除</button>
    </div>
  </div>
</template>

<style scoped>
/*
 * 和 .fbar 同一副骨架（同高、同底色、同一条下边框），两条栏摞在一起时
 * 才像一组工具，而不是两个来源不同的控件。
 */
.sbar {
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
.slabel {
  color: var(--text-faint);
  letter-spacing: 0.06em;
  margin-right: 2px;
}
.snone {
  color: var(--text-faint);
  font-size: 11px;
}
.sseg {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
/* 次序：多列时它是唯一能一眼看出"谁先谁后"的东西 */
.snum {
  width: 13px;
  text-align: center;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10px;
  cursor: default;
}
.scol {
  max-width: 150px;
}
/*
 * 方向按钮：一个方块托着三角，点一下翻转。
 * 倒序时换强调色 —— 扫一眼就知道这列不是默认的升序。
 */
.sdir {
  width: 20px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text-dim);
  font-size: 8px;
  line-height: 1;
  cursor: pointer;
}
.sdir:hover {
  border-color: var(--accent-line);
  color: var(--accent);
}
.sdir.desc {
  color: var(--accent);
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.sx {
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
.sx:hover {
  background: var(--bg-hover);
  color: var(--danger);
}
.sacts {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}
.sbtn {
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
.sbtn:hover:not(:disabled) {
  color: var(--text);
  border-color: var(--accent-line);
}
.sbtn.primary {
  color: var(--accent);
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.sbtn.primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
.sbtn:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
