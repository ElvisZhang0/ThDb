<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ExecuteResult, QueryResult } from '../../electron/types'
import type { ServerPaging } from '../utils/paging'
import { formatCount, formatDuration, shortStatement } from '../utils/format'
import type { IdentFix } from '../utils/sqlHint'
import { sortableType } from '../utils/sql'
import { useAppStore } from '../stores/app'
import ResultGrid from './ResultGrid.vue'
import FilterBar from './FilterBar.vue'
import SortBar from './SortBar.vue'

const props = defineProps<{
  result: ExecuteResult | null
  running: boolean
  error: string
  /** 编辑区是否展开 —— 决定空态该引导用户去写 SQL 还是去右键表 */
  editorOpen: boolean
  /** 非空表示当前结果来自「查看数据」，表格走 SQL 级分页 */
  paging: ServerPaging | null
  /**
   * 当前结果是不是 Redis 的 KEY 概览表。
   * 是的话表格多一套行右键（看完整内容 / 复制 / 删 key）——
   * 树里不再挂 key 节点，入口就落在这张表上。
   */
  kv?: boolean
  /**
   * 「那个表明明存在」的修正建议。
   *
   * 判定逻辑在 utils/sqlHint.ts，由 App 那边算好传进来 —— 这里只管画，
   * 不再去猜报错原文的方言差异。
   */
  hint?: IdentFix | null
  /**
   * 当前标签是「视图 / 函数定义」。
   *
   * 这一类标签不执行、只保存，所以空态不能写"执行一条 SQL 看结果" ——
   * 它引导的动作在这个标签上根本不存在。
   */
  source?: boolean
}>()

const emit = defineEmits<{
  openKey: [key: string]
  deleteKey: [key: string]
  renameKey: [key: string]
  setTtl: [key: string]
  addKey: []
  /** 采纳上面的修正建议：改语句并重跑 */
  applyFix: []
}>()

const tab = ref(0)

const store = useAppStore()
/** 换标签就换一批过滤条件，所以过滤条跟着标签 id 重建 */
const tabKey = computed(() => store.activeTab?.id ?? '')

/**
 * 结果里有没有能按 order by 排的列。
 *
 * 只有几何 / JSON / XML 的结果（比如只 select 了 the_geom）排不了 ——
 * 那种表上挂一条空的排序栏，比不挂更让人以为是坏了。
 */
function sortableCols(cols: QueryResult['columns']): boolean {
  return cols.some((c) => sortableType(c.dataType ?? ''))
}

/**
 * 提示条的措辞。
 *
 * 两种原因要分开说：说"含大写"但实际是模式对不上，用户会照着补引号再错一次。
 * 两个都占就都说 —— 但别攒成一句长到要折行的话：
 * 「改成什么」放在标题行，原因压在这一行里。
 */
const hintReason = computed(() => {
  const h = props.hint
  if (!h) return ''
  if (h.what === 'column') return '这个字段确实存在，只是名字大小写敏感。'
  if (h.caseDiff && h.schemaNeeded) {
    return `表在 ${h.schema} 模式里，名字又含大写 —— 写成「模式.表名」两样都解决，也不再受 search_path 影响。`
  }
  if (h.caseDiff) return '不加引号的表名会被数据库折成小写去找，大写名字必须用双引号括起来。'
  return `它不在当前搜索路径里（在 ${h.schema} 模式），裸表名找不到。`
})

/**
 * 当前在哪儿执行 —— 连接名 + 库（模式）。
 *
 * 只在"正在跑但还没有结果"的时候显示。没打开连接时这一行会先写"正在连接"，
 * 连上了再换成具体库名，等同于把后台那次自动连接说出来。
 */
const where = computed(() => {
  const t = store.activeTab
  if (!t || t.kind !== 'query') return ''
  if (!t.connName) return '这条标签还没有连接：点左上角的 + 新建一条'
  const loc = [t.database, t.schema].filter(Boolean).join('.')
  return `连接：${t.connName}${loc ? ' · ' + loc : ''}`
})

// 换了一批结果就回到第一个页签 —— 停在上一次的索引上很容易让人看错语句
watch(
  () => props.result,
  () => {
    tab.value = 0
  }
)

const results = computed<QueryResult[]>(() => props.result?.results ?? [])

/** 成败统计：批量 DDL 最需要的就是这一行 —— 成功几条、失败几条 */
const okCount = computed(() => results.value.filter((r) => !r.error).length)
const failedCount = computed(() => results.value.filter((r) => !!r.error).length)

const failures = computed(() =>
  results.value.map((r, i) => ({ i, r })).filter((x) => !!x.r.error)
)

/** 只有一条语句时，失败原因已经显示在它自己的页签里，不必再列一遍 */
const showFailureList = computed(() => failures.value.length > 0 && results.value.length > 1)

function label(r: QueryResult, i: number): string {
  const verb = (/^\s*(\w+)/.exec(r.statement)?.[1] ?? 'SQL').toUpperCase()
  return `${i + 1} · ${verb}`
}

function subLabel(r: QueryResult): string {
  if (r.error) return '失败'
  if (r.columns.length) return `${formatCount(r.rowCount)} 行`
  return r.affectedRows === undefined ? '完成' : `${formatCount(r.affectedRows)} 行受影响`
}
</script>

<template>
  <div class="panel">
    <!-- 没有结果的时候给个安静的占位，别摆空表格 -->
    <div v-if="!result" class="placeholder">
      <template v-if="running">
        <span class="spinner" />
        <!-- 定义标签上 running 有两种意思：还没读到原文（空）和正在保存（有原文） -->
        <p>
          {{
            source
              ? store.activeTab?.sql
                ? '正在保存…'
                : '正在读定义…'
              : store.tabConn
                ? '查询执行中…'
                : '正在连接数据库…'
          }}
        </p>
        <!--
          把"连的是哪条"写出来。
          没打开连接时执行会先去连，这一段可能是几百毫秒，也可能是十几秒的超时；
          只有"查询执行中…"一句话，用户分不清是在跑还是在等网络。
        -->
        <p v-if="where" class="tiny">{{ where }}</p>
      </template>
      <!-- 连会话都没建起来这类错误，result 是空的，必须在这儿兜住 -->
      <template v-else-if="error">
        <!-- 定义标签上没跑过任何语句，"执行失败"会让人以为自己按了什么 -->
        <p class="dim">{{ source ? '保存失败' : '执行失败' }}</p>
        <pre class="perr selectable">{{ error }}</pre>
      </template>
      <template v-else-if="source">
        <p class="dim">改完按 Ctrl / ⌘ + S 保存</p>
        <p class="tiny">保存之前不会动数据库 · 保存失败时数据库的原话会显示在这一块</p>
      </template>
      <template v-else-if="editorOpen">
        <p class="dim">执行一条 SQL 看结果</p>
        <p class="tiny">Ctrl / ⌘ + Enter 执行 · 选中一段则只执行选中的部分 · 右键也有「执行选中片段」</p>
      </template>
      <template v-else>
        <p class="dim">还没有数据</p>
        <p class="tiny">双击左侧的表名直接看数据；或者点上方「创建查询」自己写 SQL</p>
      </template>
    </div>

    <!--
      执行过、但一条语句都没跑：只有注释 / 空行 / 分号。
      以前这里会显示"0 条成功 0 条语句"，下面一片空白 —— 看起来就跟点了没反应一样。
    -->
    <div v-else-if="!results.length" class="placeholder">
      <p class="dim">这段内容里没有可执行的语句</p>
      <p class="tiny">只有注释、空行和分号时不会发给数据库 · 写上一条 <code>select 1</code> 再试</p>
    </div>

    <template v-else>
      <!-- 执行汇总：成功几条 / 失败几条。DDL 批量执行时这一行才是真正要看的东西 -->
      <div class="summary" :class="{ bad: failedCount > 0 }">
        <!--
          跑新一条的时候已经有旧结果了。
          以前这里纹丝不动，点执行看起来像没点到 —— 所以要有一个当场可见的"在跑"。
        -->
        <span v-if="running" class="sum run-now">
          <span class="spin" />执行中…
        </span>
        <span v-else class="sum ok">
          <span class="sicon">✓</span>{{ okCount }} 条成功
        </span>
        <span v-if="failedCount && !running" class="sum bad">
          <span class="sicon">✕</span>{{ failedCount }} 条失败
        </span>
        <!-- 执行中不摆上一次的条数 / 耗时：那两个数字属于上一批，摆在"执行中"旁边会被当成这次的 -->
        <span v-if="!running" class="sum dim">
          {{ results.length }} 条语句 · {{ formatDuration(result.durationMs) }}
        </span>
      </div>

      <!-- 失败清单：不翻译，直接摊数据库原文，点了跳到那条 -->
      <div v-if="showFailureList" class="failures">
        <div v-for="f in failures" :key="f.i" class="fail">
          <button class="fail-head" @click="tab = f.i">
            <span class="badge bad">第 {{ f.i + 1 }} 条</span>
            <span class="fail-sql">{{ shortStatement(f.r.statement, 160) }}</span>
          </button>
          <pre class="fail-msg selectable">{{ f.r.error }}</pre>
        </div>
      </div>

      <div v-if="results.length > 1" class="tabs">
        <button
          v-for="(r, i) in results"
          :key="i"
          class="tab"
          :class="{ on: tab === i, bad: !!r.error }"
          :title="shortStatement(r.statement, 120)"
          @click="tab = i"
        >
          <span class="tlabel">{{ label(r, i) }}</span>
          <span class="tsub">{{ subLabel(r) }}</span>
        </button>
      </div>

      <template v-for="(r, i) in results" :key="i">
        <div v-if="tab === i" class="pane">
          <!-- 过滤条只对表数据出现：手写 SQL 的结果该按什么过滤，得由用户自己在语句里写 -->
          <FilterBar
            v-if="paging && !r.error && r.columns.length && !kv"
            :key="tabKey"
            :columns="r.columns"
          />
          <!--
            排序条紧挨着过滤条：两者都是"交给数据库再查一遍"的条件，
            同一类东西放同一处。没有可排序的列（结果只有 geometry / json）就不出现。
          -->
          <SortBar
            v-if="paging && !r.error && r.columns.length && !kv && sortableCols(r.columns)"
            :key="tabKey + '-sort'"
            :columns="r.columns"
            :sorts="store.tableTarget?.sorts ?? []"
          />
          <!--
            「几行 / 几毫秒」不在这儿重复：窗口最底下的状态栏一直挂着
            `3 行 · 5.50 ms · 1 条语句`，上面那句摘要也有耗时，
            这一行再摆一遍只是白占 30px 网格高度。这里只留 Redis 的新建入口。
          -->
          <div v-if="kv && tab === i" class="bar">
            <button class="kv-add" @click="emit('addKey')">＋ 新建 key</button>
          </div>

          <div v-if="r.error" class="err selectable">{{ r.error }}</div>

          <!-- 「明明有这个表」：大小写 + 模式，两层原因一次说清 -->
          <div v-if="r.error && hint" class="hint">
            <span class="hint-badge">提示</span>
            <div class="hint-body">
              <p class="hint-title">
                <span class="hint-what">{{ hint.what === 'table' ? '表名' : '字段名' }}</span>
                <code>{{ hint.bad }}</code>
                <span class="hint-arrow">→</span>
                <code>{{ hint.qualified }}</code>
              </p>
              <p class="hint-sub">{{ hintReason }}</p>
            </div>
            <button class="hint-btn" @click="emit('applyFix')">改好并重跑</button>
          </div>
          <div v-else-if="r.columns.length" class="grid-wrap">
            <ResultGrid
              :result="r"
              :paging="results.length === 1 ? paging ?? undefined : undefined"
              :show-type="!!paging"
              :sort="results.length === 1 ? store.tableTarget?.sorts ?? null : null"
              :kv-mode="kv && results.length === 1"
              @sort="(col, dir, append) => store.applyTableSort(col, dir, append)"
              @open-key="emit('openKey', $event)"
              @delete-key="emit('deleteKey', $event)"
              @rename-key="emit('renameKey', $event)"
              @set-ttl="emit('setTtl', $event)"
            />
          </div>
          <div v-else-if="!r.error" class="done">
            <span class="ok">✓</span>
            <span>语句执行成功{{ r.affectedRows !== undefined ? `，影响 ${formatCount(r.affectedRows)} 行` : '' }}</span>
          </div>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  /*
   * 数据区用 --bg-data 而不是 --bg。
   *
   * 浅色下 --bg 是页面灰 #ebeff5：表头是白的、行区是灰的，整块看着发暗，
   * 单元格里的黑字也没有白底衬着舒服。这就是"数据列表应该是白的"那件事的根。
   * 深色下两者同值，观感不变。
   */
  background: var(--bg-data);
}

.placeholder {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--text-faint);
  font-size: 13px;
}
.placeholder p {
  margin: 0;
}
.perr {
  max-width: 78%;
  max-height: 60%;
  margin: 6px 0 0;
  padding: 8px 10px;
  overflow: auto;
  border-left: 2px solid var(--danger);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: var(--bg-panel);
  color: var(--danger);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  text-align: left;
  white-space: pre-wrap;
  word-break: break-word;
}
.placeholder .dim {
  color: var(--text-dim);
}
.placeholder .tiny {
  font-size: 11.5px;
  opacity: 0.75;
}
/* 占位引导里偶尔要提一句具体语句（`select 1`），等宽字更容易被当成"可以照抄的东西" */
.placeholder .tiny code {
  padding: 0 3px;
  border-radius: 3px;
  background: var(--bg-hover);
  font-family: var(--font-mono);
  font-size: 11px;
  opacity: 1;
  color: var(--text-dim);
}

/* 纯 CSS 转圈，省一个图标依赖 */
.spinner {
  width: 18px;
  height: 18px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.tabs {
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding: 4px 8px 0;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
  flex: 0 0 auto;
  overflow-x: auto;
}
.tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid transparent;
  border-bottom: none;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  background: transparent;
  color: var(--text-dim);
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.tab:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.tab.on {
  background: var(--bg);
  border-color: var(--border);
  color: var(--text);
}
.tab.bad .tlabel {
  color: var(--danger);
}
.tsub {
  color: var(--text-faint);
  font-size: 10.5px;
}
/* ------------------------------------------------- 执行汇总 / 失败清单 */
.summary {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 14px;
  height: 28px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border-soft);
  background: var(--bg-panel);
  font-size: 11.5px;
}
.sum {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.sum .sicon {
  font-size: 10px;
  line-height: 1;
}
.sum.ok {
  color: var(--accent);
}
.sum.bad {
  color: var(--danger);
}
.sum.dim {
  margin-left: auto;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11px;
}
/* 摘要行里的迷你转圈：12px，别把 28px 的高度撑起来 */
.sum.run-now {
  color: var(--accent);
}
.sum .spin {
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--accent);
  border-right-color: transparent;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

.failures {
  flex: 0 0 auto;
  max-height: 34%;
  overflow: auto;
  padding: 6px 10px 8px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.fail + .fail {
  margin-top: 8px;
}
.fail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
  font-family: inherit;
}
.fail-sql {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 11px;
}
.fail-head:hover .fail-sql {
  color: var(--text);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.fail-msg {
  margin: 4px 0 0 0;
  padding: 6px 9px;
  border-left: 2px solid var(--danger);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: var(--bg-panel);
  color: var(--danger);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 12px;
  height: 30px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border-soft);
  background: var(--bg-panel);
  font-size: 11.5px;
  color: var(--text-dim);
}
.kv-add {
  height: 22px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-elev);
  color: var(--accent);
  font-size: 11px;
  cursor: pointer;
}
.kv-add:hover {
  border-color: var(--accent);
}


.badge {
  padding: 0 6px;
  border-radius: 3px;
  font-size: 10.5px;
  line-height: 16px;
}
.badge.bad {
  background: rgba(224, 85, 95, 0.14);
  color: var(--danger);
}

.grid-wrap {
  flex: 1;
  min-height: 0;
}

.err {
  margin: 10px;
  padding: 10px 12px;
  border-radius: var(--radius);
  background: rgba(224, 85, 95, 0.1);
  border: 1px solid rgba(224, 85, 95, 0.28);
  color: var(--danger);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  max-height: 60%;
}

/* -------------------------------------------------- 「明明有这个表」的提示条 */
/*
 * 用 warn 而不是 danger：这是可修的提示，不是又一条错误。
 * 报错块已经把红铺满了，这里再红一片，人只会更慌。
 */
.hint {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0 10px 10px;
  padding: 9px 12px;
  border-radius: var(--radius);
  border: 1px solid rgba(251, 191, 36, 0.28);
  background: rgba(251, 191, 36, 0.08);
}
.hint-badge {
  flex: none;
  margin-top: 1px;
  padding: 0 6px;
  border-radius: 3px;
  background: rgba(251, 191, 36, 0.18);
  color: var(--warn);
  font-size: 10.5px;
  line-height: 16px;
}
.hint-body {
  flex: 1;
  min-width: 0;
}
.hint-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--text);
  font-size: 12.5px;
  line-height: 1.6;
}
.hint-what {
  color: var(--text-dim);
}
.hint-arrow {
  color: var(--text-faint);
}
.hint-sub {
  margin: 3px 0 0;
  color: var(--text-dim);
  font-size: 11.5px;
  line-height: 1.6;
}
.hint code {
  padding: 1px 5px;
  border-radius: 3px;
  background: var(--bg-active);
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: 11.5px;
  /* 名字里的下划线 / 引号不能从中间断开，断一次就看不出是什么了 */
  white-space: nowrap;
}
.hint-btn {
  flex: none;
  padding: 5px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.hint-btn:hover {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}

.done {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-dim);
  font-size: 12.5px;
}
.done .ok {
  color: var(--accent);
  font-size: 15px;
}
</style>
