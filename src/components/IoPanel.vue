<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useIoStore, type IoLog } from '../stores/io'

/**
 * 导入 / 导出弹框。
 *
 * 版式照 pgAdmin 的 Dump / Execute 窗口排：标题是 `百分比 - 任务名`，
 * 上面一列「标签 / 值」（服务器、库、模式、目标文件），中间是统计（已处理 /
 * 错误 / 传输 / 耗时），下面是等宽字体的消息日志，底部一条贴边的进度条和
 * 一组按钮。这么排是因为它回答的问题顺序正好是用户心里的顺序 ——
 * 先确认对象对不对，再看跑到哪了，出问题再翻日志。之前那种"进度条在最上面、
 * 日志在中间"的排法把第一件事（导的是哪个库）藏进了标题里。
 *
 * 颜色不跟 pgAdmin 走：它那套是 Windows 经典浅灰，套进这个深色界面会像
 * 贴了张截图。只有版式是借的，配色仍用主题变量，明暗两套都成立。
 *
 * 跑着的时候不给关：关掉了任务还在后台跑，用户就再也找不到取消的入口了。
 */
const io = useIoStore()
const logBox = ref<HTMLElement | null>(null)
const logBox2 = ref<HTMLElement | null>(null)
const expanded = ref(new Set<string>())
const elapsed = ref(0)
/** 两个页面各有一份日志滚动区，翻页时要各自滚到底 */
const tab = ref<'general' | 'log'>('general')
let timer: number | undefined

/** el-dialog 要一个可写的 v-model；store 那侧由 close() 兜住"跑着不许关" */
const visible = computed({
  get: () => io.showing,
  set: (v: boolean) => {
    if (!v) io.close()
  }
})

const stick = ref(true)

/** 标题里的百分比，pgAdmin 就是这么写的；总量未知时干脆不写，别挂个 0% */
const pctLabel = computed(() => (io.percent === null ? '' : `${io.percent}%`))

/** 日志前缀：导出是 DMP（dump），导入是 SQL，和 pgAdmin 一致 */
const tag = computed(() => (io.kind === 'export' ? 'DMP' : 'SQL'))

const startedText = computed(() =>
  io.startedAt ? new Date(io.startedAt).toLocaleTimeString('zh-CN', { hour12: false }) : ''
)

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

/** pgAdmin 的 Time 写成 `00:02.34`：分:秒.百分秒，看小任务也能分出快慢 */
const timeText = computed(() => {
  const ms = io.active ? elapsed.value : io.endedMs
  const cs = Math.floor((ms % 1000) / 10)
  return `${clock(ms)}.${String(cs).padStart(2, '0')}`
})

function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`
  return `${(n / 1073741824).toFixed(2)} GB`
}

/** 「传输」一栏：导出给真实字节数，导入给写进去的行数 */
const transferText = computed(() => {
  if (io.kind === 'export' && io.bytes != null) return bytes(io.bytes)
  if (io.rowsWritten) return `${io.rowsWritten.toLocaleString()} 行`
  return '—'
})

/** 「已处理」：有总量就写成 53 / 53，没有就只报一个数 */
const doneText = computed(() => {
  if (!io.done && !io.total) return '0'
  return io.total ? `${io.done} / ${io.total}` : String(io.done)
})

function oneLine(s: string | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim()
}

function mark(l: IoLog): string {
  if (l.ok === true) return '✓'
  if (l.ok === false) return '✕'
  return '·'
}

function toggle(key: string): void {
  const s = expanded.value
  if (s.has(key)) s.delete(key)
  else s.add(key)
  expanded.value = new Set(s)
}

function scroller(): HTMLElement | null {
  return tab.value === 'log' ? logBox2.value : logBox.value
}

function onScroll(): void {
  const el = scroller()
  if (!el) return
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight < 40
}

async function toBottom(): Promise<void> {
  if (!stick.value) return
  await nextTick()
  for (const el of [logBox.value, logBox2.value]) {
    if (el) el.scrollTop = el.scrollHeight
  }
}

watch(() => io.logs.length, toBottom)
watch(() => io.status, toBottom)
watch(tab, toBottom)

/** 结束语：成功 / 出错 / 取消 / 暂停各一句，日志里也得留下这一行 */
const endLine = computed(() => {
  switch (io.status) {
    case 'done':
      return io.kind === 'export' ? '导出完成' : '全部语句执行完毕'
    case 'error':
      return `中断：${io.message || '未知错误'}`
    case 'cancelled':
      return io.kind === 'import' ? '已取消，本次导入已整体回滚' : '已取消'
    case 'paused':
      return '已暂停，点「继续」接着走'
    default:
      return ''
  }
})

function reveal(): void {
  if (io.outPath) void window.api.dialog.reveal(io.outPath)
}

onMounted(() => {
  timer = window.setInterval(() => {
    if (io.active) elapsed.value = Date.now() - io.startedAt
  }, 200)
})
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<template>
  <el-dialog
    v-model="visible"
    width="720px"
    top="10vh"
    :close-on-click-modal="false"
    :close-on-press-escape="!io.active"
    :show-close="!io.active"
    class="io-dlg"
    :class="'st-' + io.status"
  >
    <template #header>
      <div class="io-title">
        <b v-if="pctLabel" class="pct">{{ pctLabel }}</b>
        <span v-if="pctLabel" class="dash">-</span>
        <span class="name" :title="io.title">{{ io.title }}</span>
      </div>
    </template>

    <div class="io-body">
      <!-- 两页只在导入时出现：导出就那么几步，一页看得完，多一个标签纯是空点 -->
      <div v-if="io.kind === 'import'" class="io-tabs">
        <button class="tb" :class="{ on: tab === 'general' }" @click="tab = 'general'">
          常规
        </button>
        <button class="tb" :class="{ on: tab === 'log' }" @click="tab = 'log'">
          消息日志
        </button>
      </div>

      <div v-show="tab === 'general'" class="io-pane">
        <dl class="io-kv">
          <template v-for="f in io.fields" :key="f.label">
            <dt>{{ f.label }}:</dt>
            <dd :class="{ mono: f.mono }" :title="f.value">{{ f.value }}</dd>
          </template>
          <dt>已处理:</dt>
          <dd>{{ doneText }}</dd>
          <dt>成功:</dt>
          <dd class="ok">{{ io.okCount }}</dd>
          <dt>错误:</dt>
          <dd :class="{ bad: io.failCount > 0 }">{{ io.failCount }}</dd>
          <dt>传输:</dt>
          <dd>{{ transferText }}</dd>
          <dt>耗时:</dt>
          <dd class="mono">{{ timeText }}</dd>
        </dl>

        <div ref="logBox" class="io-logs" @scroll="onScroll">
          <div class="ln head">
            <span class="tag">[{{ tag }}]</span>
            <span class="tx">开始 · {{ startedText }}</span>
          </div>
          <div v-if="!io.logs.length" class="ln dim">
            <span class="tag">[{{ tag }}]</span>
            <span class="tx">{{ io.kind === 'import' ? '正在准备语句…' : '正在读取数据…' }}</span>
          </div>
          <div
            v-for="l in io.logs"
            :key="l.key"
            class="ln row"
            :class="{ bad: l.ok === false }"
            @click="toggle(l.key)"
          >
            <span class="tag">[{{ tag }}]</span>
            <span class="idx">{{ l.index ?? l.seq }}&gt;</span>
            <span class="mk" :class="{ ok: l.ok === true, bad: l.ok === false }">{{ mark(l) }}</span>
            <span class="tx">
              <template v-if="expanded.has(l.key)">
                <pre>{{ l.sql || l.label }}</pre>
              </template>
              <template v-else>{{ oneLine(l.sql || l.label) }}</template>
            </span>
            <span class="ms">{{ l.ms != null ? l.ms + ' ms' : '' }}</span>
          </div>
          <div v-if="endLine" class="ln end" :class="{ bad: io.status === 'error' }">
            <span class="tag">[{{ tag }}]</span>
            <span class="tx">{{ endLine }}</span>
          </div>
          <div v-if="io.status === 'done'" class="dashline" />
        </div>
      </div>

      <!-- 消息日志页：同一份日志铺满，语句换行显示、不截断，出问题时好整段复制 -->
      <div v-show="tab === 'log'" class="io-pane">
        <div ref="logBox2" class="io-logs full" @scroll="onScroll">
          <div
            v-for="l in io.logs"
            :key="'m' + l.key"
            class="ln row wrap"
            :class="{ bad: l.ok === false }"
          >
            <span class="tag">[{{ tag }}]</span>
            <span class="idx">{{ l.index ?? l.seq }}&gt;</span>
            <span class="mk" :class="{ ok: l.ok === true, bad: l.ok === false }">{{ mark(l) }}</span>
            <span class="tx wrap">{{ l.sql || l.label }}</span>
          </div>
          <div v-if="!io.logs.length" class="ln dim">
            <span class="tag">[{{ tag }}]</span>
            <span class="tx">还没有消息</span>
          </div>
          <div v-if="endLine" class="ln end" :class="{ bad: io.status === 'error' }">
            <span class="tag">[{{ tag }}]</span>
            <span class="tx">{{ endLine }} · {{ timeText }}</span>
          </div>
        </div>
      </div>

      <!-- 贴边的一条：pgAdmin 就是这么画的，宽度即进度，百分比在标题里 -->
      <div class="io-bar" :class="{ indet: io.percent === null && io.active }">
        <i :style="io.percent === null ? {} : { width: io.percent + '%' }" />
      </div>
    </div>

    <template #footer>
      <div class="io-foot">
        <button
          v-if="io.outPath"
          class="io-btn"
          :disabled="io.active"
          title="在资源管理器里定位到刚导出的文件"
          @click="reveal"
        >
          打开所在文件夹
        </button>

        <span class="gap" />

        <button
          v-if="io.status === 'run'"
          class="io-btn"
          title="暂停：当前这条语句跑完就停"
          @click="io.control('pause')"
        >
          暂停
        </button>
        <button
          v-else-if="io.status === 'paused'"
          class="io-btn"
          title="继续"
          @click="io.control('resume')"
        >
          继续
        </button>
        <button
          v-if="io.active"
          class="io-btn danger"
          title="取消：导入会整体回滚，已写入的数据不会留下"
          @click="io.control('cancel')"
        >
          取消
        </button>
        <button v-else class="io-btn primary" @click="io.close()">关闭</button>
      </div>
    </template>
  </el-dialog>
</template>

<style>
/*
 * el-dialog 会把自己 teleport 到 body 下，scoped 的 data-v 落不到 .el-dialog 上，
 * 所以 `:deep()` 那套在这一层是空转（表现为 body 还留着 16px 内边距、
 * 进度条没法贴到弹框边上）。这里退成一段不带 scoped 的样式，
 * 但每条都挂着 .io-dlg 前缀，不会溢到别的对话框上。
 */
.io-dlg {
  --el-dialog-padding-primary: 0px;
  padding: 0;
}
.io-dlg .el-dialog__header {
  margin: 0;
  padding: 10px 14px 8px;
  border-bottom: 1px solid var(--border-soft);
}
.io-dlg .el-dialog__body {
  padding: 0;
}
.io-dlg .el-dialog__footer {
  padding: 8px 14px 10px;
  border-top: 1px solid var(--border-soft);
}
</style>

<style scoped>
.io-title {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  padding-right: 18px;
  font-size: 13px;
  color: var(--text-dim);
}
.io-title .pct {
  flex: 0 0 auto;
  color: var(--text);
  font-weight: 700;
  font-family: var(--font-mono);
}
.io-title .dash {
  color: var(--text-faint);
}
.io-title .name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.io-body {
  display: flex;
  flex-direction: column;
  height: 430px;
}

/* 标签页：只有一条下划线，和 pgAdmin 那种贴在内容上的标签一个意思 */
.io-tabs {
  display: flex;
  gap: 2px;
  padding: 6px 12px 0;
  border-bottom: 1px solid var(--border-soft);
}
.tb {
  height: 26px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-bottom: none;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  background: none;
  color: var(--text-dim);
  font-size: 12px;
  cursor: pointer;
}
.tb:hover {
  color: var(--text);
}
.tb.on {
  border-color: var(--border-soft);
  background: var(--bg-data);
  color: var(--text);
  /* 盖掉下面那条分隔线，让"页"和"内容"连成一块 */
  margin-bottom: -1px;
}

.io-pane {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  padding: 10px 14px 0;
}

/* 上半部分：标签右对齐、值左对齐，一列看下来不用读句子 */
.io-kv {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: 62px 1fr;
  gap: 1px 8px;
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.5;
}
.io-kv dt {
  color: var(--text-faint);
}
.io-kv dd {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}
.io-kv dd.mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
}
.io-kv dd.bad {
  color: var(--danger);
}
.io-kv .ok {
  color: var(--success);
}

/* 日志：等宽、贴边、可滚 */
.io-logs {
  flex: 1 1 auto;
  min-height: 120px;
  overflow: auto;
  scrollbar-width: thin;
  padding: 6px 8px;
  border: 1px solid var(--border-soft);
  border-radius: var(--radius-sm);
  background: var(--bg-data);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
}
.io-logs.full {
  margin-bottom: 0;
}

.ln {
  display: flex;
  align-items: baseline;
  gap: 5px;
  white-space: nowrap;
}
.ln.row {
  cursor: pointer;
}
.ln.row:hover {
  background: var(--bg-hover);
}
.ln.dim,
.ln.head .tx {
  color: var(--text-faint);
}
.ln.bad .tx {
  color: var(--danger);
}
.ln.end {
  margin-top: 2px;
  color: var(--text-dim);
}
.ln.end.bad {
  color: var(--danger);
}
.tag {
  flex: 0 0 auto;
  color: var(--text-faint);
}
.idx {
  flex: 0 0 auto;
  color: var(--text-faint);
}
.mk {
  flex: 0 0 10px;
  text-align: center;
  color: var(--text-faint);
}
.mk.ok {
  color: var(--success);
}
.mk.bad {
  color: var(--danger);
}
.tx {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-dim);
}
.tx.wrap {
  white-space: pre-wrap;
  word-break: break-all;
  overflow: visible;
  text-overflow: clip;
}
.tx pre {
  margin: 2px 0 4px;
  padding: 5px 7px;
  max-height: 200px;
  overflow: auto;
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  color: var(--text);
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}
.ms {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 10.5px;
}
.dashline {
  height: 0;
  margin: 5px 0 3px;
  border-top: 1px dashed var(--border);
  opacity: 0.55;
}

/* 进度条：满宽、贴底、无圆角，宽度即进度 */
.io-bar {
  flex: 0 0 auto;
  position: relative;
  height: 12px;
  margin-top: 10px;
  overflow: hidden;
  background: var(--bg-panel-2);
  box-shadow: inset 0 0 0 1px var(--border-soft), inset 0 1px 2px rgba(0, 0, 0, 0.25);
}
.io-bar i {
  display: block;
  height: 100%;
  width: 0;
  background: var(--success);
  transition: width 0.25s ease;
}
.st-error .io-bar i {
  background: var(--danger);
}
/* 总量未知：来回扫的亮条，别假装 0% */
.io-bar.indet i {
  width: 30% !important;
  animation: io-sweep 1.2s ease-in-out infinite;
}
@keyframes io-sweep {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(340%);
  }
}

.io-foot {
  display: flex;
  align-items: center;
  gap: 8px;
}
.gap {
  flex: 1 1 auto;
}
.io-btn {
  height: 28px;
  padding: 0 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text-dim);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}
.io-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}
.io-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.io-btn.danger {
  color: var(--danger);
}
.io-btn.danger:hover {
  border-color: var(--danger);
  background: rgba(248, 113, 113, 0.1);
}
.io-btn.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.io-btn.primary:hover {
  filter: brightness(1.08);
  color: #fff;
}
</style>
