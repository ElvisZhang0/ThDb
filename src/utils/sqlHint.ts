import type { DbKind, DbSchema } from '../../electron/types'
import { isMysqlLike } from '../../electron/types'
import { quoteIdent } from './sql'

/**
 * 「这个表明明存在」的补救。
 *
 * 左边树上明明有，右边却说 `relation "bdczrz_703" does not exist`，
 * 常见的是两层原因叠在一起：
 *
 *  ① **大小写**：PG / 金仓 / 达梦 会把不加引号的标识符折成小写。
 *     库里是 `"BDCZRZ_703"`（建表时带了引号），写成 `BDCZRZ_703` 就变成
 *     去查 `bdczrz_703`。
 *  ② **模式**：裸表名按会话的 `search_path` 找，默认只有
 *     `"$user", public` —— 表放在 `gis` 里就找不到。
 *
 * 所以修正方式不是"补个引号"，而是直接写成全限定名 `"gis"."BDCZRZ_703"`：
 * 一次把两个原因都绕过去，也不依赖会话当前的 search_path 是什么。
 */
export interface IdentFix {
  /** 报错里的名字（已被折成小写，可能带模式前缀） */
  bad: string
  /** 库里真实的名字 */
  real: string
  /** 表所在的模式（字段为 undefined） */
  schema?: string
  /** 建议写法，带引号带模式 */
  qualified: string
  /** 改好的整条语句 */
  sql: string
  what: 'table' | 'column'
  /** 名字大小写对不上 —— 需要引号 */
  caseDiff: boolean
  /** 不在默认模式里 —— 需要模式前缀 */
  schemaNeeded: boolean
}

/** 各家「对象不存在」的原文。按顺序认第一个 */
const PATTERNS: { what: 'table' | 'column'; re: RegExp }[] = [
  // PG / 金仓：relation "bdczrz_703" does not exist（带模式时是 "gis.xxx"）
  { what: 'table', re: /relation "([^"]+)" does not exist/i },
  { what: 'column', re: /column "([^"]+)" does not exist/i },
  // MySQL
  { what: 'table', re: /Table '([^']+)' doesn't exist/i },
  { what: 'column', re: /Unknown column '([^']+)' in/i },
  // 达梦
  { what: 'table', re: /无效的表或视图名\s*\[([^\]]+)\]/ }
]

/**
 * 在结构快照里按「忽略大小写」找真名。
 *
 * `bad` 可能带限定前缀（`gis.bdczrz_703` / `landrevive.bdczrz_703`），
 * 带前缀时只在该前缀下找；不带就全库找 —— 找到了正好告诉用户它在哪个模式。
 */
function findReal(
  structure: DbSchema,
  bad: string,
  what: 'table' | 'column'
): { real: string; schema: string } | null {
  const parts = bad.split('.')
  const base = parts[parts.length - 1]
  const prefix = parts.length > 1 ? parts[parts.length - 2].toLowerCase() : ''
  const low = base.toLowerCase()

  for (const [sch, tables] of Object.entries(structure)) {
    if (prefix && sch.toLowerCase() !== prefix) continue
    for (const [tbl, cols] of Object.entries(tables)) {
      if (what === 'table') {
        if (tbl.toLowerCase() === low) return { real: tbl, schema: sch }
        continue
      }
      const hit = cols.find((c) => c.toLowerCase() === low)
      if (hit) return { real: hit, schema: sch }
    }
  }
  return null
}

/**
 * 把语句里**裸着写**的那个名字换成带引号的全限定名。
 *
 * 三条约束：
 * - 只换第一处。同一个词在一句里出现多次多半指同一张表；
 * - 已经带引号的不碰 —— 那是用户自己选的大小写；
 * - 前后紧挨字母数字的算别的词（`x_bdczrz_703`），不碰。
 */
function rewrite(sql: string, bad: string, replacement: string): string {
  const token = bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<!["'\`\\w$])${token}(?!["'\`\\w$])`, 'i')
  return sql.replace(re, replacement)
}

/** 认不出来就返回 null —— 别把不相干的报错硬掰成"引号问题" */
export function suggestIdentFix(
  kind: DbKind,
  sql: string,
  structure: DbSchema | null | undefined,
  errors: string[]
): IdentFix | null {
  if (!structure || !sql.trim()) return null

  for (const err of errors) {
    if (!err) continue
    for (const p of PATTERNS) {
      const m = p.re.exec(err)
      if (!m) continue

      const hit = findReal(structure, m[1], p.what)
      if (!hit) continue

      const base = m[1].split('.').pop() ?? m[1]
      const caseDiff = hit.real !== base
      // 表在 public 里、名字大小写也一致，说明它真的不存在 —— 别乱改
      const schemaNeeded = p.what === 'table' && !isMysqlLike(kind) && hit.schema !== 'public'
      if (p.what === 'column' && !caseDiff) continue
      if (!caseDiff && !schemaNeeded) continue

      const qualified =
        p.what === 'table'
          ? `${quoteIdent(kind, hit.schema)}.${quoteIdent(kind, hit.real)}`
          : quoteIdent(kind, hit.real)
      const fixed = rewrite(sql, m[1], qualified)
      if (fixed === sql) continue

      return {
        bad: m[1],
        real: hit.real,
        schema: p.what === 'table' ? hit.schema : undefined,
        qualified,
        sql: fixed,
        what: p.what,
        caseDiff,
        schemaNeeded
      }
    }
  }
  return null
}
