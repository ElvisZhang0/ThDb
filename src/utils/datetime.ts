/**
 * 时间字段的统一显示格式（`2026-11-20 11:19:51`）。
 *
 * 为什么要有这个：驱动把 Oracle 的 DATE / TIMESTAMP 交给 oracledb 之后拿到的是
 * JS Date，直接塞进表格就成了 `Sun Oct 18 2026 04:42:47 GMT+0800 (中国标准时间)`
 * —— 一行占满整列，还看不出是哪个字段。Navicat 显示的就是 `YYYY-MM-DD HH:mm:ss`。
 *
 * 只做本地时区格式化，不做时区换算：Oracle DATE 本身不带时区，
 * oracledb 构造 Date 时用的就是会话本地时间，来回换一次反而会错。
 */
export function fmtDateTime(v: unknown): string {
  if (v === null || v === undefined || v === '') return ''
  if (typeof v === 'string') {
    // 已经是 'YYYY-MM-DD HH:mm:ss' 这种能直接看的格式，原样返回
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/.test(v) && !/GMT|Z$/.test(v)) return v
  }
  const d = v instanceof Date ? v : new Date(String(v))
  if (Number.isNaN(d.getTime())) return String(v)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`
}
