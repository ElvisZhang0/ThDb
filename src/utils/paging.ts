/**
 * 结果表格的两种分页模式。
 *
 * - `client`（默认）：编辑器里执行的 SQL，结果已经全在内存里，前端切片翻页。
 *   不能套 LIMIT —— 用户写的是任意语句（多句、DML、CTE），包一层语法位置不可靠。
 * - `server`：「查看数据」走这条。表可能几百万行，一次性拉回来只为了显示 50 行
 *   是浪费，所以翻页时真的带 `limit / offset` 去查下一页，总数由 count(*) 给出。
 *
 * 两种模式共用同一套页脚 UI，由 ResultGrid 内部切换数据来源。
 */
export interface ServerPaging {
  /** count(*) 得到的总行数 */
  total: number
  /** 当前页起始行（0 基） */
  offset: number
  /** 当前页大小 */
  limit: number
  /** 翻页：ResultGrid 只管喊"给我第 offset 行起的 limit 条"，怎么查是上层的事 */
  load: (offset: number, limit: number) => Promise<void>
}

/**
 * 每页条数选项。0 = 全部，只在 client 模式下提供。
 *
 * 「查看数据」走服务端分页，档位固定 50 / 100 / 150 / 200，默认 50：
 * 表可能上千万行，页大小再往上抬就是一次拉几万行回主进程，翻页反而更慢。
 */
export const PAGE_SIZES = [50, 100, 150, 200, 0]

const PAGE_KEY = 'thbd.pageSize'

/** 服务端分页时不允许"全部" —— 那正好是这套机制要避免的事 */
export function readPageSize(): number {
  try {
    const raw = localStorage.getItem(PAGE_KEY)
    if (raw === null) return 50
    const n = Number(raw)
    return PAGE_SIZES.includes(n) ? n : 50
  } catch {
    return 50
  }
}

export function writePageSize(n: number): void {
  try {
    localStorage.setItem(PAGE_KEY, String(n))
  } catch {
    /* 存不上不影响本次会话 */
  }
}
