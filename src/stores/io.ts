import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { IoEvent, IoProgress, IoStmt } from '../../electron/types'

/**
 * 导入 / 导出的进度面板状态。
 *
 * 一条任务同时在跑就够了：它们是串行独占连接的重活，
 * 真让两份导入并行，用户看到的只是两条进度条互相拖慢。
 * 所以这里只有"当前任务"，新任务开始前必须先收掉旧的。
 */

/** idle = 还没有任务（面板不渲染）。没有它的话初始 status 只能是 run，active 一开始就是真 */
export type IoStatus = 'idle' | 'run' | 'paused' | 'done' | 'error' | 'cancelled'

/** 日志留多少行。导入十万条语句时不可能全留在内存里，留最近的够看就行 */
const MAX_LOGS = 400

export interface IoLog extends IoStmt {
  /** 已计入成功 / 失败统计，防重复计数 */
  counted?: boolean
  /**
   * 这条日志是全局第几条。
   *
   * 日志只留最近 400 条，前面的会被扔掉 —— 序号必须在这里生成并随行走，
   * 否则滚到中间时用户数到的"第 3 条"其实是第 325 条。
   */
  seq?: number
}

/**
 * 面板上半部分那一列「标签 / 值」。
 *
 * 照搬的是 pgAdmin 那套版式：Server / Database / Schema / 目标文件各占一行，
 * 对齐成一列。这样用户不用读标题里那串拼起来的文字，一眼就能确认
 * "我导的到底是不是这个库、写的是不是这个文件" —— 导错库是最贵的失误。
 */
export interface IoField {
  label: string
  value: string
  /** 路径 / 主机名这类值得用等宽字体对齐的东西 */
  mono?: boolean
}

/** 开任务时随标题一起带进来的上下文 */
export interface IoMeta {
  fields?: IoField[]
  /** 导出的落盘路径：「打开所在文件夹」要用 */
  outPath?: string
}

export const useIoStore = defineStore('io', () => {
  const taskId = ref('')
  const title = ref('')
  /** 导入还是导出：面板标题、图标、收尾文案都要分 */
  const kind = ref<'import' | 'export'>('export')
  const status = ref<IoStatus>('idle')
  const phase = ref<IoProgress['phase']>()
  const done = ref(0)
  const total = ref<number | undefined>()
  const text = ref('')
  const logs = ref<IoLog[]>([])
  const okCount = ref(0)
  const failCount = ref(0)
  const rowsWritten = ref(0)
  const fields = ref<IoField[]>([])
  const outPath = ref('')
  /** 落盘字节数：导出结束由调用方回填（主进程 stat 出来的实数） */
  const bytes = ref<number | undefined>()
  /** 日志行号，只增不减；close() 时才归零 */
  let seq = 0
  const startedAt = ref(0)
  const endedMs = ref(0)
  const message = ref('')

  const active = computed(() => status.value === 'run' || status.value === 'paused')
  /** 面板显示条件：有任务，且不是刚被关掉 */
  const showing = computed(() => !!taskId.value)

  /** 0~100；总量未知时给 null（面板画不确定进度条） */
  const percent = computed<number | null>(() => {
    if (status.value === 'done') return 100
    if (!total.value || total.value <= 0) return null
    return Math.min(100, Math.round((done.value / total.value) * 100))
  })

  const statusText = computed(() => {
    switch (status.value) {
      case 'idle':
        return ''
      case 'paused':
        return '已暂停'
      case 'done':
        return '已完成'
      case 'error':
        return '出错'
      case 'cancelled':
        return '已取消'
      default:
        return phase.value === 'prepare'
          ? '准备中'
          : phase.value === 'read'
            ? '读取中'
            : phase.value === 'write'
              ? '写入中'
              : '进行中'
    }
  })

  /**
   * 开一条新任务。
   *
   * id 在这里生成、随请求一起交给主进程 —— 见 io-task.ts 里对"为什么不是
   * 主进程返 id"的说明：只有这样，用户在头几百毫秒里点取消也打得到。
   */
  function begin(
    k: 'import' | 'export',
    t: string,
    meta?: IoMeta
  ): { id: string; ok: boolean } {
    if (active.value) return { id: taskId.value, ok: false }
    taskId.value =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `t${Date.now()}_${Math.random().toString(16).slice(2)}`
    kind.value = k
    title.value = t
    status.value = 'run'
    phase.value = undefined
    done.value = 0
    total.value = undefined
    text.value = ''
    logs.value = []
    okCount.value = 0
    failCount.value = 0
    rowsWritten.value = 0
    seq = 0
    fields.value = meta?.fields ?? []
    outPath.value = meta?.outPath ?? ''
    bytes.value = undefined
    startedAt.value = Date.now()
    endedMs.value = 0
    message.value = ''
    return { id: taskId.value, ok: true }
  }

  /** 主进程推来的一批事件 */
  function onEvent(ev: IoEvent): void {
    if (!taskId.value || ev.taskId !== taskId.value) return
    if (ev.kind === 'progress') {
      if (ev.phase) phase.value = ev.phase
      if (typeof ev.done === 'number') done.value = ev.done
      if (typeof ev.total === 'number') total.value = ev.total
      if (ev.text) text.value = ev.text
      // 暂停时主进程不会再有进展，状态别被进度事件改回去
      if (status.value === 'run') {
        if (phase.value === 'finish') text.value = ev.text || '收尾'
      }
      return
    }
    if (ev.kind === 'stmt') {
      for (const item of ev.items ?? []) merge(item)
      return
    }
    // end
    status.value =
      ev.result === 'cancelled' ? 'cancelled' : ev.result === 'error' ? 'error' : 'done'
    if (ev.message) message.value = ev.message
    if (ev.durationMs) endedMs.value = ev.durationMs
    if (status.value === 'done') {
      done.value = total.value ?? done.value
      text.value = ''
    }
  }

  /**
   * 同一 key 的两次更新合并成一行。
   *
   * 开始执行先来一条（ok 未定），跑完再来一条 —— 前端只看到一行从"运行中"
   * 变成 ✓ / ✗，不会刷出两条一样的 SQL。
   */
  function merge(item: IoStmt): void {
    const list = logs.value
    let at = -1
    // 从尾部找：正在更新的几乎总是最后几条
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].key === item.key) {
        at = i
        break
      }
    }
    if (at >= 0) {
      const prev = list[at]
      const next: IoLog = { ...prev, ...item, counted: prev.counted }
      list[at] = next
      count(next, prev)
      return
    }
    const row: IoLog = { ...item, seq: ++seq }
    list.push(row)
    count(row, undefined)
    if (list.length > MAX_LOGS) list.splice(0, list.length - MAX_LOGS)
  }

  /** 只在"刚出结果"那一次累加，避免同一行被算两遍 */
  function count(next: IoLog, prev: IoLog | undefined): void {
    if (next.ok === undefined || next.counted) return
    next.counted = true
    if (!prev || prev.ok === undefined) {
      if (next.ok) okCount.value++
      else failCount.value++
    }
    if (next.rows) rowsWritten.value += next.rows
  }

  /** 暂停 / 继续 / 取消：命令发给主进程，状态等它那边真停下来了再改 */
  async function control(action: 'pause' | 'resume' | 'cancel'): Promise<void> {
    if (!taskId.value) return
    try {
      const found = await window.api.io.control(taskId.value, action)
      if (!found) return
      if (action === 'pause') status.value = 'paused'
      else if (action === 'resume') status.value = 'run'
      // 取消不立刻改状态：可能还卡在当前这条语句上，等 end 事件来
      else text.value = '正在取消…'
    } catch {
      // 主进程已经收尾了，忽略
    }
  }

  function close(): void {
    if (active.value) return
    taskId.value = ''
    logs.value = []
    title.value = ''
    message.value = ''
    text.value = ''
    fields.value = []
    outPath.value = ''
    bytes.value = undefined
  }

  return {
    taskId,
    title,
    kind,
    status,
    phase,
    done,
    total,
    text,
    logs,
    okCount,
    failCount,
    rowsWritten,
    fields,
    outPath,
    bytes,
    startedAt,
    endedMs,
    message,
    active,
    showing,
    percent,
    statusText,
    begin,
    onEvent,
    control,
    close
  }
})
