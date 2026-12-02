import type { WebContents } from 'electron'
import type { IoEndResult, IoEvent, IoProgress, IoStmt } from '../types'

/*
 * 事件与语句的形状放在 types.ts：渲染进程也要用同一份定义。
 * 这个文件只管"怎么产生、怎么停、怎么播报"。
 */
export type { IoEndResult, IoEvent, IoProgress, IoStmt }

/**
 * 导入 / 导出的任务通道：进度、逐条语句回执、暂停 / 继续 / 取消。
 *
 * 为什么任务 id 由渲染进程生成而不是主进程返回：
 * 生成 id 和"开始执行"必须是同一件事。若由主进程在 handle 里生成再回传，
 * 回传的那一刻任务已经在跑了 —— 用户在这几百毫秒里点「取消」是打不到的
 * （主进程还不知道这个 id）。渲染进程先定 id、再带着 id 发请求，
 * 中间任何一个时刻的取消都能落到那条任务上。
 *
 * 取消是**协作式**的：执行一条 SQL 的往返期间没法打断它（驱动层没有
 * cancel request），所以每个能停的地方都插一个 `gate()`，
 * 语义是"当前这条语句跑完就停"。
 */

/** 用户点了取消。调用方据此回滚事务、收尾，不要当成错误报给用户 */
export class IoCancelled extends Error {
  constructor() {
    super('已取消')
    this.name = 'IoCancelled'
  }
}

/**
 * 这一趟是不是被取消了。
 *
 * 导出 / 导入里有大量 `try { 一张表 } catch { 记 warning 继续下一张 }`。
 * 取消抛出来的也是异常，不单独认一下就会被当成"这张表导出失败"记下来，
 * 然后乖乖去导下一张 —— 用户点了取消，进度条却继续往前爬。
 */
export function isCancelled(err: unknown): boolean {
  return err instanceof IoCancelled
}

export interface IoReporter {
  readonly cancelled: boolean
  readonly paused: boolean
  /** 检查点：暂停时在这里等，取消时抛 IoCancelled */
  gate(): Promise<void>
  progress(p: IoProgress): void
  stmt(s: IoStmt): void
}

/** 单条 SQL 最多带多少字符过 IPC：200 行的批量 insert 能到几十 KB，全发会把通道塞满 */
const MAX_SQL = 4000
/** 事件攒多久发一次：够快看不出延迟，又不至于一条语句一趟 IPC */
const FLUSH_MS = 80
/** 一次最多发多少行：极端情况下（几万条极快的语句）别让单帧 payload 失控 */
const MAX_BATCH = 200
/** 进度节流：进度条不需要每条语句都刷 */
const PROGRESS_MS = 150

interface TaskState {
  paused: boolean
  cancelled: boolean
  /** 暂停期间挂在这里，恢复 / 取消时一起放行 */
  waiters: Array<() => void>
}

const tasks = new Map<string, TaskState>()

class Reporter implements IoReporter {
  private pending = new Map<string, IoStmt>()
  private order: string[] = []
  private timer: NodeJS.Timeout | null = null
  private lastProgress = 0
  private lastPhase: IoProgress['phase']
  private lastTotal: number | undefined
  /** 最后一次进度：收尾时补发一遍，免得短任务被节流成"停在 0%" */
  private lastPayload: IoProgress | null = null
  private t0 = Date.now()

  constructor(
    private readonly id: string,
    private readonly send: (ev: IoEvent) => void
  ) {}

  private get st(): TaskState {
    let s = tasks.get(this.id)
    if (!s) {
      s = { paused: false, cancelled: false, waiters: [] }
      tasks.set(this.id, s)
    }
    return s
  }

  get cancelled(): boolean {
    return this.st.cancelled
  }

  get paused(): boolean {
    return this.st.paused
  }

  async gate(): Promise<void> {
    const s = this.st
    /*
     * 要停下来了，先把最新进度补发一次。
     *
     * 进度事件是节流的（150ms 一次），而停下这一瞬间已经过了好几批 ——
     * 面板会冻在"5400 行 / ✓ 34"这种自相矛盾的数字上（34 × 200 = 6800）。
     * 这里补一发，进度条和计数就都落在同一批的边界上。
     */
    if ((s.paused || s.cancelled) && this.lastPayload) {
      this.send({ taskId: this.id, kind: 'progress', ...this.lastPayload })
    }
    while (s.paused && !s.cancelled) {
      await new Promise<void>((r) => s.waiters.push(r))
    }
    if (s.cancelled) throw new IoCancelled()
  }

  progress(p: IoProgress): void {
    // 记住最新值（哪怕这一发被节流掉了）：收尾时要用它把进度条补到真实位置
    this.lastPayload = p
    const now = Date.now()
    /*
     * 节流只挡"同一个阶段里数字在涨"的那种高频进度。
     * 阶段变了、或者总量从无到有（解析完知道一共多少行了），必须立刻发 ——
     * 否则进度条会停在 0% 或者一直转圈，直到下一次数字变化。
     */
    const newPhase = p.phase !== this.lastPhase
    const newTotal = p.total !== undefined && p.total !== this.lastTotal
    if (!newPhase && !newTotal && p.phase !== 'finish' && now - this.lastProgress < PROGRESS_MS) {
      return
    }
    this.lastPhase = p.phase
    if (p.total !== undefined) this.lastTotal = p.total
    this.lastProgress = now
    this.send({ taskId: this.id, kind: 'progress', ...p })
  }

  stmt(s: IoStmt): void {
    const ev: IoStmt = { ...s }
    // performance.now() 是浮点，18.099999994277954ms 这种数字没法看
    if (ev.ms !== undefined) ev.ms = Math.round(ev.ms)
    if (ev.sql && ev.sql.length > MAX_SQL) {
      ev.sql = `${ev.sql.slice(0, MAX_SQL)}\n… （这条语句太长，只显示前 ${MAX_SQL} 个字符）`
      ev.cut = true
    }
    // 同一 key 覆盖：一条语句的"开始"还没发出去就完成了，最终只会发完成态
    if (!this.pending.has(ev.key)) this.order.push(ev.key)
    this.pending.set(ev.key, ev)
    this.schedule()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, FLUSH_MS)
  }

  flush(): void {
    while (this.order.length) {
      const keys = this.order.splice(0, MAX_BATCH)
      const items = keys.map((k) => this.pending.get(k)).filter((x): x is IoStmt => !!x)
      for (const k of keys) this.pending.delete(k)
      if (items.length) this.send({ taskId: this.id, kind: 'stmt', items })
    }
  }

  end(result: IoEndResult, message?: string): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.flush()
    // 最后一次进度重发一次（phase 用 finish 绕过节流），让进度条 / 计数落在真实值上
    if (this.lastPayload) {
      this.send({ taskId: this.id, kind: 'progress', ...this.lastPayload, phase: 'finish' })
    }
    this.send({
      taskId: this.id,
      kind: 'end',
      result,
      message,
      durationMs: Date.now() - this.t0
    })
    tasks.delete(this.id)
  }
}

/** 渲染进程点暂停 / 继续 / 取消。找不到这条任务（已收尾）返回 false */
export function controlIoTask(id: string, action: 'pause' | 'resume' | 'cancel'): boolean {
  const s = tasks.get(id)
  if (!s) return false
  if (action === 'pause') {
    s.paused = true
  } else if (action === 'resume') {
    s.paused = false
    drain(s)
  } else {
    s.cancelled = true
    s.paused = false
    drain(s)
  }
  return true
}

function drain(s: TaskState): void {
  const list = s.waiters.splice(0)
  for (const r of list) r()
}

/**
 * 跑一个 IO 任务，并把结果 / 取消如实播报出去。
 *
 * 没有 taskId（老调用、探针脚本）就退化成"没有进度"，功能照旧 ——
 * 进度面板是增强，不是前置条件。
 */
export async function runIoTask<T>(
  sender: WebContents | undefined,
  taskId: string | undefined,
  fn: (r: IoReporter) => Promise<T>,
  /**
   * 结果里带的失败。
   *
   * 导入 SQL / CSV 撞到坏行时**不抛异常**，而是返回一份带 `error` 的结果
   * （界面要拿 executed / failedAt 说清停在哪一条）。不在地里认一下的话，
   * 面板会在"第 4 条失败"的同一秒显示「已完成」。
   */
  judge?: (out: T) => string | undefined
): Promise<T> {
  if (!taskId || !sender) {
    const r = new Reporter(taskId ?? 'noop', () => undefined)
    return fn(r)
  }
  if (tasks.has(taskId)) throw new Error('这条任务已经在跑了')

  const reporter = new Reporter(taskId, (ev) => {
    if (!sender.isDestroyed()) sender.send('io:event', ev)
  })
  // 先落一条初始态，渲染进程的面板不必等到第一次进度才有内容
  tasks.set(taskId, { paused: false, cancelled: false, waiters: [] })

  try {
    const out = await fn(reporter)
    const bad = judge?.(out)
    if (bad) reporter.end('error', bad)
    else reporter.end('ok')
    return out
  } catch (err) {
    if (err instanceof IoCancelled) {
      reporter.end('cancelled')
      throw err
    }
    reporter.end('error', (err as Error)?.message ?? String(err))
    throw err
  }
}
