/**
 * 约束 / 规则 / 触发器的「结构 ↔ 语句」双向翻译。
 *
 * 数据模型里这三样都只存一段文本（`TableConstraintDef.body` 是
 * `ADD CONSTRAINT 名 <体>` 里那个体，`TableSqlDef.sql` 是整条 CREATE 语句）——
 * 这是对的：数据库返回的就是这段文本，原样存、原样发，最不容易出错。
 *
 * 但**界面上不能也让人手打这段文本**。Navicat 的四个约束页、规则页、触发器页
 * 都是一格一格的：字段、参考表、ON DELETE、事件……所以这里把那段文本拆成
 * 结构化的几项，界面改完后由 `build*` 再拼回去：
 *
 *   · 拼出来的形状就是库里读回来的规范写法（`pg_get_constraintdef` 的样式），
 *     所以"打开 → 保存"不会因为格式不同凭空生成一条变更；
 *   · 认不出来的写法（别人手写的怪语法）解析返回 null，界面退回"直接改语句"，
 *     永远不会把人挡在门外。
 *
 * 标识符只在必要时加引号 —— 全加会让人看着手生，全不加会在大小写 / 关键字列名上
 * 拼出废语句。
 */
import type { DbKind, TableConstraintDef } from '../../electron/types'

import { isMysqlLike } from '../../electron/types'
export type ConsKind = TableConstraintDef['kind']

/* --------------------------------------------------------------- 标识符 */

const PLAIN_IDENT = /^[a-z_][a-z0-9_$]*$/

/** 只在这几个词上才真需要引号；列一堆保留字没必要，PG 对普通词是宽容的 */
const RESERVED = new Set([
  'all',
  'analyse',
  'analyze',
  'and',
  'any',
  'array',
  'as',
  'asc',
  'between',
  'both',
  'case',
  'cast',
  'check',
  'collate',
  'column',
  'constraint',
  'create',
  'current_date',
  'current_time',
  'current_timestamp',
  'current_user',
  'default',
  'desc',
  'distinct',
  'do',
  'else',
  'end',
  'except',
  'false',
  'for',
  'foreign',
  'from',
  'grant',
  'group',
  'having',
  'in',
  'initially',
  'intersect',
  'into',
  'is',
  'join',
  'leading',
  'limit',
  'not',
  'null',
  'offset',
  'on',
  'only',
  'or',
  'order',
  'primary',
  'references',
  'returning',
  'select',
  'session_user',
  'some',
  'table',
  'then',
  'to',
  'trailing',
  'true',
  'union',
  'unique',
  'user',
  'using',
  'when',
  'where',
  'window',
  'with'
])

/** 给标识符加引号（只在必要的时候）。MySQL / 达梦用反引号，PG 系用双引号 */
export function qi(name: string, kind: DbKind = 'postgres'): string {
  const s = name.trim()
  if (!s) return ''
  if (PLAIN_IDENT.test(s) && !RESERVED.has(s)) return s
  if (isMysqlLike(kind)) return '`' + s.replace(/`/g, '``') + '`'
  if (kind === 'dm') return '"' + s.replace(/"/g, '""') + '"'
  return '"' + s.replace(/"/g, '""') + '"'
}

/** 去掉引号：`"My Col"` → `My Col`，`"public"."t"` → `public.t` */
export function unquoteIdent(s: string): string {
  const t = s.trim()
  if (!t) return ''
  if (t.startsWith('"') || t.startsWith('`')) {
    const q = t[0]
    return t
      .slice(1, t.endsWith(q) ? -1 : undefined)
      .split(q + '.' + q)
      .join('.')
      .replace(new RegExp(q + q, 'g'), q)
  }
  return t
}

/** `a, b, c` / `lower(x, 1), c` → ['a','b','c']：按顶层逗号切，括号和引号里的不算 */
export function splitList(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let cur = ''
  for (const ch of s ?? '') {
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '(' || ch === '[') depth++
    if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) {
      out.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out.filter((x) => !!x)
}

/** 单元表里的那一格：只认"纯列名"，带表达式的不归选择器管 */
function plainName(s: string): string {
  const t = s.trim()
  if (!t) return ''
  if (/[()\s]/.test(t)) return ''
  return unquoteIdent(t)
}

/* --------------------------------------------------------------- 约束 */

export interface UniqueParts {
  cols: string[]
}

export interface CheckParts {
  expr: string
  /** 建的时候没校验已有行（`NOT VALID`）；重建时得原样带上，否则等于偷偷把全表扫一遍 */
  notValid?: boolean
  /**
   * MySQL 8.0.16 的 `NOT ENFORCED`：约束只写进字典、新增行也不真的校验。
   * 跟 PG 的 NOT VALID 不是一回事 —— 那个只管历史行，之后的插入照样校验。
   * 界面上 Navicat 把它画成「不强制」那一列的勾。
   */
  notEnforced?: boolean
}

export interface FkParts {
  /** 本表的列 */
  cols: string[]
  refSchema: string
  refTable: string
  refCols: string[]
  /** NO ACTION / RESTRICT / CASCADE / SET NULL / SET DEFAULT */
  onDelete: string
  onUpdate: string
  /** MATCH SIMPLE / FULL / PARTIAL，空 = 不写（默认 SIMPLE） */
  match: string
  deferrable: string
}

export interface ExcludeParts {
  method: string
  /** `col WITH =, during WITH &&` 这一整段 —— 运算符是自由的，不做结构化 */
  elements: string
  where: string
}

export type ConsParts =
  | { kind: 'unique'; u: UniqueParts }
  | { kind: 'check'; c: CheckParts }
  | { kind: 'foreignKey'; f: FkParts }
  | { kind: 'exclude'; x: ExcludeParts }

export const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']

const REF_RE =
  /^FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+((?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*))*)\s*\(([^)]*)\)([\s\S]*)$/i

/** 解析约束体；认不出来的返回 null（界面据此退回"直接改语句"） */
export function parseConstraint(kind: ConsKind, body: string): ConsParts | null {
  const t = (body ?? '').trim()
  if (!t) return null

  if (kind === 'unique') {
    // UNIQUE (a, b) / UNIQUE NULLS NOT DISTINCT (a, b)
    const m = /^UNIQUE\s+(?:NULLS\s+NOT\s+DISTINCT\s+)?\(([^)]*)\)/i.exec(t)
    if (!m) return null
    return { kind, u: { cols: splitList(m[1]) } }
  }

  if (kind === 'check') {
    // CHECK ((a > 0)) [NO INHERIT] [NOT VALID] | [NOT ENFORCED]
    const m = /^CHECK\s*\(([\s\S]*)\)(?:\s+(?:NO\s+INHERIT))?(\s+NOT\s+VALID)?(\s+NOT\s+ENFORCED)?\s*$/i.exec(t)
    if (!m) return null
    return {
      kind,
      c: {
        expr: stripOuterParen(m[1].trim()),
        notValid: !!m[2],
        notEnforced: !!m[3]
      }
    }
  }

  if (kind === 'exclude') {
    const m = /^EXCLUDE\s+(?:USING\s+([A-Za-z_][\w]*)\s*)?\(([\s\S]*)\)(?:\s+WHERE\s*\(([\s\S]*)\))?/i.exec(t)
    if (!m) return null
    return {
      kind,
      x: { method: (m[1] ?? 'gist').toLowerCase(), elements: m[2].trim(), where: (m[3] ?? '').trim() }
    }
  }

  const m = REF_RE.exec(t)
  if (!m) return null
  const tail = m[4] ?? ''
  const refParts = unquoteIdent(m[2].replace(/\s+/g, '')).split('.')
  const refTable = refParts.pop() ?? ''
  const refSchema = refParts.pop() ?? ''
  /*
   * 动作词必须限定在这五个里。用 `([A-Za-z]+(?:\s+[A-Za-z]+)?)` 会吃出
   * `CASCADE ON`（ON DELETE CASCADE ON UPDATE CASCADE 里后面那个 ON 也是单词），
   * 拼回去就成了一句语法错。
   */
  const ACTIONS = 'NO\\s+ACTION|RESTRICT|CASCADE|SET\\s+NULL|SET\\s+DEFAULT'
  const pick = (re: RegExp): string => {
    const hit = re.exec(tail)
    return hit ? hit[1].replace(/\s+/g, ' ').toUpperCase() : 'NO ACTION'
  }
  return {
    kind: 'foreignKey',
    f: {
      cols: splitList(m[1]),
      refSchema,
      refTable,
      refCols: splitList(m[3]),
      onDelete: pick(new RegExp(`ON\\s+DELETE\\s+(${ACTIONS})`, 'i')),
      onUpdate: pick(new RegExp(`ON\\s+UPDATE\\s+(${ACTIONS})`, 'i')),
      match: ((): string => {
        const hit = /MATCH\s+(FULL|PARTIAL|SIMPLE)/i.exec(tail)
        return hit ? hit[1].toUpperCase() : ''
      })(),
      deferrable: ((): string => {
        if (/NOT\s+DEFERRABLE/i.test(tail))
          return /INITIALLY\s+IMMEDIATE/i.test(tail) ? 'NOT DEFERRABLE INITIALLY IMMEDIATE' : 'NOT DEFERRABLE'
        if (/DEFERRABLE/i.test(tail))
          return /INITIALLY\s+IMMEDIATE/i.test(tail)
            ? 'DEFERRABLE INITIALLY IMMEDIATE'
            : 'DEFERRABLE INITIALLY DEFERRED'
        return ''
      })()
    }
  }
}

/** `((a > 0))` → `(a > 0)`：PG 的约束定义外面那层是它自己加的，界面上不必显示两层 */
function stripOuterParen(s: string): string {
  let t = s
  while (t.startsWith('(') && t.endsWith(')')) {
    let depth = 0
    let ok = true
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '(') depth++
      else if (t[i] === ')') {
        depth--
        if (depth === 0 && i < t.length - 1) {
          ok = false
          break
        }
      }
    }
    if (!ok) break
    t = t.slice(1, -1).trim()
  }
  return t
}

/** 结构化几项 → 约束体文本（就是 `ADD CONSTRAINT 名 <体>` 里那一段） */
export function buildConstraint(parts: ConsParts, kind: DbKind = 'postgres'): string {
  if (parts.kind === 'unique') return `UNIQUE (${parts.u.cols.join(', ')})`

  if (parts.kind === 'check') {
    // MySQL 只认 NOT ENFORCED，PG 系只认 NOT VALID —— 拼错了数据库直接报语法错
    const tail =
      isMysqlLike(kind)
        ? parts.c.notEnforced
          ? ' NOT ENFORCED'
          : ''
        : parts.c.notValid
          ? ' NOT VALID'
          : ''
    return `CHECK (${parts.c.expr.trim()})${tail}`
  }

  if (parts.kind === 'exclude') {
    const using = parts.x.method ? `USING ${parts.x.method} ` : ''
    const where = parts.x.where.trim() ? ` WHERE (${parts.x.where.trim()})` : ''
    return `EXCLUDE ${using}(${parts.x.elements.trim()})${where}`
  }

  const f = parts.f
  const ref = f.refSchema
    ? `${qi(f.refSchema, kind)}.${qi(f.refTable, kind)}`
    : qi(f.refTable, kind)
  const bits = [`FOREIGN KEY (${f.cols.join(', ')}) REFERENCES ${ref} (${f.refCols.join(', ')})`]
  if (f.match) bits.push(`MATCH ${f.match}`)
  if (f.onUpdate && f.onUpdate !== 'NO ACTION') bits.push(`ON UPDATE ${f.onUpdate}`)
  if (f.onDelete && f.onDelete !== 'NO ACTION') bits.push(`ON DELETE ${f.onDelete}`)
  if (f.deferrable) bits.push(f.deferrable)
  return bits.join(' ')
}

/** 新加一行时的空壳：字段列给空，界面上按占位符提示 */
export function emptyParts(kind: ConsKind): ConsParts {
  if (kind === 'unique') return { kind, u: { cols: [] } }
  if (kind === 'check') return { kind, c: { expr: '' } }
  if (kind === 'exclude') return { kind, x: { method: 'gist', elements: '', where: '' } }
  return {
    kind: 'foreignKey',
    f: {
      cols: [],
      refSchema: '',
      refTable: '',
      refCols: [],
      onDelete: 'NO ACTION',
      onUpdate: 'NO ACTION',
      match: '',
      deferrable: ''
    }
  }
}

/* --------------------------------------------------------------- 规则 */

export interface RuleParts {
  event: string
  instead: boolean
  /** DO 后面那一段（`NOTHING` 或一条语句） */
  action: string
}

/*
 * pg_get_ruledef 的输出长这样（换行与缩进都是它自己加的）：
 *   CREATE RULE r_zz AS\n    ON UPDATE TO public.t DO\n NOTIFY c;
 * 注意 **没有 ALSO** —— ALSO 是默认动作，服务端只在 INSTEAD 时才写出来。
 * 所以这两个词都是可省的；`TO` 子句反倒是必填的。
 */
const RULE_RE =
  /^CREATE\s+(?:OR\s+REPLACE\s+)?RULE\s+((?:"[^"]+"|`[^`]+`|[\w$]+))\s+AS\s+ON\s+(SELECT|INSERT|UPDATE|DELETE)\s+TO\s+([\s\S]+?)\s+DO\s+(?:(ALSO|INSTEAD)\s+)?([\s\S]+)$/i

export function parseRule(sql: string): { name: string; parts: RuleParts; on: string } | null {
  const m = RULE_RE.exec((sql ?? '').trim().replace(/;\s*$/, ''))
  if (!m) return null
  // 带 WHERE 的规则拆不干净（那个条件属于规则本身，不是动作），宁可退回改语句
  if (/\bWHERE\b/i.test(m[3])) return null
  return {
    name: unquoteIdent(m[1]),
    on: m[3].trim(),
    parts: {
      event: m[2].toUpperCase(),
      instead: (m[4] ?? '').toUpperCase() === 'INSTEAD',
      action: m[5].trim()
    }
  }
}

/** 规则语句：TO <表> 是必填子句，表名由调用方给（表改名了也不会拼错） */
export function buildRule(name: string, p: RuleParts, on: string, kind: DbKind = 'postgres'): string {
  const verb = p.instead ? 'INSTEAD' : 'ALSO'
  return `CREATE RULE ${qi(name, kind)} AS ON ${p.event} TO ${on} DO ${verb} ${p.action.trim()}`
}

/* --------------------------------------------------------------- 触发器 */

export interface TriggerParts {
  timing: 'BEFORE' | 'AFTER' | 'INSTEAD OF'
  events: string[]
  /** UPDATE OF 后面那几列，空 = 不限列 */
  updateOf: string
  level: 'ROW' | 'STATEMENT'
  when: string
  /** EXECUTE FUNCTION 后面那一整段，含括号与参数 */
  fn: string
}

const TRIGGER_RE =
  /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+((?:"[^"]+"|`[^`]+`|[\w$]+))\s+(BEFORE|AFTER|INSTEAD\s+OF)\s+([\s\S]+?)\s+ON\s+[\s\S]+?\s+(?:FOR\s+EACH\s+(ROW|STATEMENT)\s+)?(?:WHEN\s*\(([\s\S]*)\)\s*)?EXECUTE\s+(?:FUNCTION|PROCEDURE)\s+([\s\S]+)$/i

export function parseTrigger(sql: string): { name: string; parts: TriggerParts } | null {
  const m = TRIGGER_RE.exec((sql ?? '').trim().replace(/;\s*$/, ''))
  if (!m) return null
  const rawEvents = m[3].replace(/\s+/g, ' ').trim()
  // `INSERT OR UPDATE` / `UPDATE OF a, b` / `DELETE`
  const events: string[] = []
  const updateOf = /UPDATE\s+OF\s+([\s\S]+)$/i.exec(rawEvents)
  for (const w of ['INSERT', 'DELETE', 'TRUNCATE', 'UPDATE']) {
    if (new RegExp(`\\b${w}\\b`, 'i').test(rawEvents)) events.push(w)
  }
  return {
    name: unquoteIdent(m[1]),
    parts: {
      timing: m[2].replace(/\s+/g, ' ').toUpperCase() as TriggerParts['timing'],
      events,
      updateOf: updateOf ? updateOf[1].replace(/\s+/g, ' ').trim() : '',
      level: (m[4] ?? 'STATEMENT').toUpperCase() as TriggerParts['level'],
      when: (m[5] ?? '').trim(),
      fn: m[6].trim()
    }
  }
}

/** 触发器语句；`on` 是 `模式.表` 的全名（触发器必须挂在表上） */
export function buildTrigger(
  name: string,
  p: TriggerParts,
  on: string,
  kind: DbKind = 'postgres'
): string {
  const events = p.events.length ? p.events : ['INSERT']
  const list = events
    .map((e) => (e === 'UPDATE' && p.updateOf.trim() ? `UPDATE OF ${p.updateOf.trim()}` : e))
    .join(' OR ')
  const when = p.when.trim() ? ` WHEN (${p.when.trim()})` : ''
  return `CREATE TRIGGER ${qi(name, kind)} ${p.timing} ${list} ON ${on} FOR EACH ${p.level}${when} EXECUTE FUNCTION ${p.fn.trim()}`
}

/* ------------------------------------------------ MySQL 触发器（另一套语法） */

/**
 * MySQL 的触发器跟 PG 不是一套东西，所以单独一份结构。
 *
 * 差别在根上：MySQL 一条触发器**只能挂一个事件**（INSERT / UPDATE / DELETE），
 * 没有 FOR EACH STATEMENT、没有 TRUNCATE、没有 INSTEAD OF，也不调用函数 ——
 * 函数体直接写在 FOR EACH ROW 后面，多句时用 BEGIN … END 包起来。
 * 把两套塞进一个 TriggerParts，字段一半永远是空的，改的时候还得处处判方言。
 */
export interface MyTriggerParts {
  timing: 'BEFORE' | 'AFTER'
  event: 'INSERT' | 'UPDATE' | 'DELETE'
  /** FOR EACH ROW 后面那一段：单句，或 `BEGIN … END` */
  body: string
}

export const MY_TRIGGER_EVENTS = ['INSERT', 'UPDATE', 'DELETE'] as const
export const MY_TRIGGER_TIMINGS = ['BEFORE', 'AFTER'] as const

/*
 * 数据字典读回来的整句可能带 DEFINER：
 *   CREATE DEFINER=`root`@`%` TRIGGER `t` BEFORE INSERT ON `db`.`tbl` FOR EACH ROW BEGIN …
 * DEFINER 的取值有三种写法（用户@主机 / CURRENT_USER / 裸名字），
 * 都可能带反引号，`\S+` 吃不下带空格的形式，单独展开一段。
 */
const MY_TRIGGER_RE =
  /^CREATE\s+(?:DEFINER\s*=\s*(?:`[^`]*`|[\w$]+)(?:\s*@\s*(?:`[^`]*`|[\w$%]+))?\s+)?(?:OR\s+REPLACE\s+)?TRIGGER\s+((?:`[^`]+`|"[^"]+"|[\w$]+))\s+(BEFORE|AFTER)\s+(INSERT|UPDATE|DELETE)\s+ON\s+[\s\S]+?\s+FOR\s+EACH\s+ROW\s+([\s\S]+)$/i

export function parseMyTrigger(
  sql: string
): { name: string; parts: MyTriggerParts; on: string } | null {
  const t = (sql ?? '').trim().replace(/;\s*$/, '')
  const m = MY_TRIGGER_RE.exec(t)
  if (!m) return null
  // ON 后面到 FOR EACH ROW 之间是表名，带库前缀时取后半段给「挂在谁身上」用
  const on = /\bON\s+([\s\S]+?)\s+FOR\s+EACH\s+ROW/i.exec(t)?.[1]?.trim() ?? ''
  return {
    name: unquoteIdent(m[1]),
    on,
    parts: {
      timing: m[2].toUpperCase() as MyTriggerParts['timing'],
      event: m[3].toUpperCase() as MyTriggerParts['event'],
      body: m[4].trim()
    }
  }
}

/**
 * 拼回整句。
 *
 * `on` 由调用方给全名（`库.表`）—— 触发器挂在表上，表改名了定义里的旧名字
 * 就会指向一张不存在的表，所以这个名字不能从用户编辑的那段文字里取。
 *
 * 名字与表名**一律**加反引号，不用 `qi` 那种"能不引就不引"的规则：
 * 驱动侧拼读回来的定义时用的是 `quoteIdent`（无条件加），两边文本必须逐字
 * 相同，否则 diffSqlDefs 会认定触发器被改过一次 —— 什么都不动，
 * SQL 预览里也永远挂着一对 DROP + CREATE。
 */
export function buildMyTrigger(
  name: string,
  p: MyTriggerParts,
  on: string,
  kind: DbKind = 'mysql'
): string {
  const bq = (s: string) => '`' + s.replace(/`/g, '``') + '`'
  void kind
  return `CREATE TRIGGER ${bq(name)} ${p.timing} ${p.event} ON ${on} FOR EACH ROW ${p.body.trim()}`
}
