import { gunzipSync, gzipSync } from 'node:zlib'
import type { DumpArchiveMeta } from '../types'

/**
 * dump 归档：把库级导出包成一个压缩文件。
 *
 * 为什么不是 pg_dump 的 custom format：那是外部程序（pg_dump）的产物，格式规范
 * 只存在于它的源码里，纯 JS 重写一份既跑不通也验不了 —— 本机连 pg_dump 都没装。
 * 所以这里的 dump 是**自己的容器**：头里写明"谁、哪个库、什么模式、导了多少行"，
 * 正文是 gzip 压过的 SQL 文本。
 *
 * 和 .sql 的差别只有三点，但都是实打实的：
 *   1. 体积小一个量级。insert 语句前缀高度重复，gzip 在这上面能压到 1/8～1/15；
 *   2. 完整性能验。gzip 尾部自带 CRC32 与原长，读到半个文件 / 传输截断会直接报错，
 *      而不是执行到第 3 万条才发现少了半张表；
 *   3. 头里有元信息，导入前就能告诉用户"这份是 gis 的 public 模式，2026-11-17 导的，
 *      3 张表 12000 行"，不必先跑一遍才知道导的是什么。
 *
 * 语义上和 SQL 完全一致：解出来还是同一份文本，走同一条逐条执行链路。
 * 不做"二进制 AST"那套 —— 那是换一种只有自己认得的格式，收益为零、坑一堆。
 */

const MAGIC = Buffer.from('THDB', 'ascii')
/** 容器版本。以后真改结构了靠它判断，老文件仍然认 */
const VERSION = 1
/** 头固定 12 字节：magic(4) + version(1) + 保留(3) + metaLen(4) */
const HEAD = 12

/**
 * 解压后的上限。
 *
 * gzip 的压缩比没有上限：几百 KB 的恶意文件能解出几十 GB，直接把主进程的内存吃光。
 * 库级导出本身也有 200 MB 的文本上限（dump.ts 的 MAX_BYTES），这里给到 512 MB 兜底。
 */
const MAX_UNZIP = 512 * 1024 * 1024

export interface UnpackedDump {
  /** 解压出来的 SQL 文本 */
  sql: string
  meta: DumpArchiveMeta
}

/** 这个 Buffer 开头是不是我们的归档 */
export function isDumpArchive(buf: Buffer): boolean {
  return buf.length >= HEAD && buf.subarray(0, 4).equals(MAGIC)
}

export function packDump(
  sql: string,
  meta: Omit<DumpArchiveMeta, 'v' | 'app' | 'sqlBytes'>
): Buffer {
  const head: DumpArchiveMeta = {
    v: VERSION,
    app: 'ThDb',
    sqlBytes: Buffer.byteLength(sql, 'utf-8'),
    ...meta
  }
  const json = Buffer.from(JSON.stringify(head), 'utf-8')

  const pre = Buffer.alloc(HEAD)
  MAGIC.copy(pre, 0)
  pre.writeUInt8(VERSION, 4)
  // 5..7 保留（对齐用），保持 0
  pre.writeUInt32BE(json.length, 8)

  // level 6 是 zlib 的默认档：再往上（9）体积只小 1~2%，时间翻倍
  const body = gzipSync(Buffer.from(sql, 'utf-8'), { level: 6 })

  return Buffer.concat([pre, json, body])
}

export function unpackDump(buf: Buffer): UnpackedDump {
  if (!isDumpArchive(buf)) {
    throw new Error('这不是 ThDb 的 dump 归档文件（文件头不是 THDB）')
  }
  const v = buf.readUInt8(4)
  if (v > VERSION) {
    throw new Error(`这份 dump 是更新版本的客户端导出的（格式 v${v}），先升级再导入`)
  }
  const metaLen = buf.readUInt32BE(8)
  if (metaLen <= 0 || HEAD + metaLen > buf.length) {
    throw new Error('dump 文件头已损坏：元信息长度不合法')
  }

  let meta: DumpArchiveMeta
  try {
    meta = JSON.parse(buf.subarray(HEAD, HEAD + metaLen).toString('utf-8')) as DumpArchiveMeta
  } catch {
    throw new Error('dump 文件头已损坏：元信息读不出来')
  }

  let raw: Buffer
  try {
    raw = gunzipSync(buf.subarray(HEAD + metaLen), { maxOutputLength: MAX_UNZIP })
  } catch (err) {
    /*
     * gzip 尾部有 CRC32 和原长，截断 / 传坏 / 解压超限都在这里被拦下。
     * 这一步比"解开之后解析 SQL"更早也更有把握 —— 到解析阶段才报错的话，
     * 用户看到的是"第 30000 条语句语法错"，真正的原因（文件坏了）被盖住了。
     */
    const msg = (err as Error)?.message ?? ''
    if (/maxOutputLength|buffer/i.test(msg)) {
      throw new Error('dump 解压后超过 512 MB，这个文件不对（或该用数据库自带的工具导）')
    }
    throw new Error(`dump 正文已损坏（压缩块校验失败）：${msg}`)
  }

  const sql = raw.toString('utf-8')
  if (meta.sqlBytes && meta.sqlBytes !== raw.length) {
    /*
     * 长度对不上 = 头被人动过，或正文被替换过。
     * gzip 自己那层校验只保证"压缩块没坏"，管不了"头里记的元信息和正文是不是一套"。
     */
    throw new Error(
      `dump 内容对不上：头里记的是 ${meta.sqlBytes} 字节，实际解出 ${raw.length} 字节`
    )
  }
  return { sql, meta }
}

/** 归档里那点东西用一两句话说清楚，界面上的确认框直接用 */
export function describeDump(meta: DumpArchiveMeta): string {
  const bits: string[] = []
  if (meta.database) bits.push(`库 ${meta.database}`)
  if (meta.schema) bits.push(`模式 ${meta.schema}`)
  if (meta.tables) bits.push(`${meta.tables} 张表`)
  if (meta.rows) bits.push(`${meta.rows} 行`)
  if (meta.exportedAt) bits.push(meta.exportedAt)
  return bits.join(' · ')
}
