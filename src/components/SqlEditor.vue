<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Compartment, EditorState } from '@codemirror/state'
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as placeholderExt,
  rectangularSelection
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { MySQL, PostgreSQL, StandardSQL, keywordCompletionSource, sql } from '@codemirror/lang-sql'
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting
} from '@codemirror/language'
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  closeCompletion,
  completionKeymap,
  completionStatus,
  type Completion,
  type CompletionSource
} from '@codemirror/autocomplete'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { oneDark } from '@codemirror/theme-one-dark'
import { formatDialect, mysql, postgresql, sql as standardSql, plsql } from 'sql-formatter'
import { copyText, openContextMenu, readClipboard } from '../utils/contextMenu'
import { quoteIdent } from '../utils/sql'

import type { DbKind, DbSchema } from '../../electron/types'
import { isMysqlLike } from '../../electron/types'

const props = defineProps<{
  modelValue: string
  kind: DbKind
  dark: boolean
  fontSize: number
  runOnEnter: boolean
  /**
   * 当前库能用的函数名，由主进程查系统表得来（pg_proc / mysql.help_topic / all_objects）。
   * 传空数组是合法状态 —— 连接还没打开、或这家的系统表查不到，此时只有方言词可补。
   */
  functions?: string[]
  /**
   * 整库结构快照：`schema → 表 → 列`。用于表名 / 列名补全。
   * 没连库时是 null，此时只补关键字和函数。
   */
  structure?: DbSchema | null
}>()

const emit = defineEmits<{
  'update:modelValue': [v: string]
  run: [text: string]
  /** 格式化完成 / 失败：让宿主弹一条提示，编辑器本身不放 toast */
  notice: [msg: string, ok: boolean]
}>()

const host = ref<HTMLDivElement | null>(null)
let view: EditorView | null = null

// 四处需要热更新的配置，各留一个 Compartment 门位。
// 直接销毁重建编辑器会丢掉光标位置和撤销历史，改一行字号就全清空，体验很差。
const themeSlot = new Compartment()
const fontSlot = new Compartment()
const dialectSlot = new Compartment()
const keySlot = new Compartment()
/**
 * 补全源单独一个门位。
 *
 * 一开始试的是 `EditorState.languageData.of()` 往里加一份源，指望和 lang-sql
 * 自带的那份合并 —— 实测没生效（date_trunc 一条候选都不出）。改成显式
 * `autocompletion({ override: [...] })`：源列表写死在这里，谁生效一目了然。
 */
const acSlot = new Compartment()

/**
 * 核心关键字加权。
 *
 * 不加权的话，敲 `sel` 第一个是 `SELF`（也是方言词里的合法标识符），
 * `SELECT` 排第二 —— 每天打几百遍的词排在冷门词后面，联想反而碍事。
 */
const CORE_WORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS',
  'ON', 'GROUP', 'ORDER', 'BY', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT', 'INTO', 'VALUES',
  'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'VIEW', 'INDEX', 'SCHEMA', 'ALTER', 'DROP',
  'WITH', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'EXISTS', 'DISTINCT', 'UNION', 'ALL',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'BEGIN', 'COMMIT', 'ROLLBACK',
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CAST', 'COALESCE'
])

/**
 * 补全源本体——**不含**门位。
 *
 * 这里必须和 `acSlot.of(...)` 分开写。`Compartment.reconfigure(x)` 的语义是
 * "把这个门位里的内容换成 x"，如果 x 又是 `acSlot.of(...)` 包出来的，
 * 就等于把一个门位塞进它自己：CodeMirror 直接抛
 * `RangeError: Duplicate use of compartment in extensions`。
 * 这个异常发生在 Vue 的更新队列里，会把整轮刷新打断 —— 表现出来就是
 * "点了执行，数据库那边跑完了，界面纹丝不动"。
 */
function acContent(kind: DbKind, fns: string[], dbSchema?: DbSchema | null) {
  /*
   * Redis 这里敲的是 Redis 命令，不是 SQL —— 继续挂 SQL 补全等于每次按键
   * 都弹一堆 SELECT / COUNT，纯粹是干扰。所以干脆不给补全。
   */
  if (kind === 'redis') return []
  return autocompletion({
    override: [
      keywordCompletionSource(dialectOf(kind), true, (label, type) => ({
        label,
        type,
        boost: CORE_WORDS.has(label) ? 2 : 0
      })),
      functionSource(kind, fns),
      structureSource(kind, dbSchema)
    ],
    // 函数名后面直接跟括号时不该再弹（参数提示是另一回事）
    activateOnTyping: true
  })
}

/** 首次建 state 用：把补全源放进补全门位，之后靠 reconfigure 换 */
function acSupport(kind: DbKind, fns: string[], dbSchema?: DbSchema | null) {
  return acSlot.of(acContent(kind, fns, dbSchema))
}

/** 各家用 CodeMirror 自带的哪套方言词法。达梦没有对应的，用标准 SQL */
function dialectOf(kind: DbKind) {
  if (isMysqlLike(kind)) return MySQL
  if (kind === 'postgres' || kind === 'kingbase') return PostgreSQL
  return StandardSQL
}

/**
 * 方言词表的已知集合。用来把系统表查出来的函数跟方言词去重 ——
 * 同一个词以 keyword 和 function 两个身份出现两条候选，看着像 bug。
 */
function knownWords(kind: DbKind): Set<string> {
  const spec = dialectOf(kind).spec as { keywords?: string; types?: string }
  const raw = `${spec.keywords ?? ''} ${spec.types ?? ''}`.toLowerCase()
  return new Set(raw.split(/\s+/).filter(Boolean))
}

/** 生成一条函数候选：接受后插入 `NAME()`，光标落在括号里 */
function fnCompletion(label: string, boost: number): Completion {
  return {
    label,
    type: 'function',
    boost,
    apply: (view, _completion, from, to) => {
      view.dispatch({
        changes: { from, to, insert: `${label}()` },
        selection: { anchor: from + label.length + 1 }
      })
    }
  }
}

/**
 * 接受候选时怎么把名字写进编辑器。
 *
 * 除了用 `insert` 覆盖掉已经敲的那半截，还要处理一种手快的情况：
 * 用户自己先敲了起始引号（`"BDC` 或 `` `BDC ``）再让补全补完。
 * 这时候如果还按 `insert` 整段写入，就会变成 `""BDCZRZ_703"`——
 * 多一层引号，还是一个看不出来的语法错。所以起始引号已经存在时，
 * 把它一起吞掉，收尾处如果已有闭合引号也一并吞掉。
 */
function identApply(
  kind: DbKind,
  name: string,
  insert: string
): NonNullable<Completion['apply']> {
  return (view, _completion, from, to) => {
    const doc = view.state.doc
    const q = isMysqlLike(kind) ? '`' : '"'
    let start = from
    let end = to
    let opened = false
    if (start > 0 && doc.sliceString(start - 1, start) === q) {
      opened = true
      start -= 1
    }
    // 已经开了引号就必须整套引号进出，哪怕这个名字本来裸着也安全
    const text = opened ? quoteIdent(kind, name) : insert
    if (opened && doc.sliceString(end, end + 1) === q) end += 1
    view.dispatch({
      changes: { from: start, to: end, insert: text },
      selection: { anchor: start + text.length }
    })
  }
}

/** 裸着写不危险的标识符：全小写、字母下划线开头 */
const BARE_IDENT = /^[a-z_][a-z0-9_]*$/

/**
 * 表名 / 字段名补全时，到底该往编辑器里插什么。
 *
 * **不能原样插 `label`。** PG 系（postgres / kingbase / 达梦）会把没加引号的
 * 标识符统一折成小写：库里明明是 `BDCZRZ_703`（建表时带了双引号），
 * 写成 `from BDCZRZ_703` 会被折成 `bdczrz_703` 去查，
 * 报 `relation "bdczrz_703" does not exist` —— 树上有、查询说没有，
 * 这是最容易让人怀疑人生的那种错。补全里选出来还得用户自己补引号，
 * 那补全就等于没补。
 *
 * 只在必要时加：`user_id` 这种全小写普通名字裸着更好读，也更好手改。
 * 保留字（`order` / `group` 当字段名）裸着直接语法错，同样要加。
 */
function identOf(kind: DbKind, name: string, known: Set<string>): string {
  if (isMysqlLike(kind)) {
    // MySQL 表名大小写看 lower_case_table_names，一般不敏感；但保留字仍要反引号
    const bare = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) && !known.has(name.toLowerCase())
    return bare ? name : quoteIdent(kind, name)
  }
  return BARE_IDENT.test(name) && !known.has(name) ? name : quoteIdent(kind, name)
}

/**
 * 函数补全源 —— 数据来自 `props.functions`，也就是主进程从系统表里现查出来的
 * 「这个库能用的函数」。
 *
 * 为什么不写死一张高频函数表：写死的表会过期，而且只能覆盖"作者想到的那几个"。
 * 现在直接吃系统表的全量真相 —— PG 15 的 `pg_catalog` 三万六千条记录去重后
 * 3632 个函数名，MySQL 的内置函数翻 `mysql.help_topic`，库里有什么就补什么。
 *
 * 为什么不用 `completeFromList`：它是模糊匹配，三千多个函数下敲 `date_tr`
 * 会把 `PG_DATABASE_COLLATION_ACTUAL_VERSION` 这种凑出来的东西也列进来。
 * 这里自己算匹配，并按"前缀命中 > 出现在名字中间"分两档 boost ——
 * 敲 `date_tr` 时前缀命中的排在最前，凑数的沉到底。
 */
function functionSource(kind: DbKind, names: string[]): CompletionSource {
  if (!names.length) return () => null

  const known = knownWords(kind)
  const seen = new Set<string>()
  const pool: string[] = []
  for (const raw of names) {
    const label = raw.toUpperCase()
    if (!label || seen.has(label)) continue
    seen.add(label)
    // 方言词表里已有的（count / len / substr…）交给关键字源，别出两条一样的
    if (known.has(raw.toLowerCase())) continue
    pool.push(label)
  }
  if (!pool.length) return () => null
  pool.sort()

  return (context) => {
    const word = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/)
    if (!word || (word.from === word.to && !context.explicit)) return null
    const q = word.text.toUpperCase()

    const options: Completion[] = []
    for (const label of pool) {
      const at = label.indexOf(q)
      if (at < 0) continue
      // at === 0 是前缀命中（用户真在敲这个函数），其余只是碰巧包含
      options.push(fnCompletion(label, at === 0 ? 0 : -2))
    }
    return { from: word.from, options, validFor: /^[A-Za-z0-9_]*$/ }
  }
}

/**
 * 表名 / 列名补全。
 *
 * 数据来自 `props.structure`（整库快照 `schema → 表 → 列`）。三种上下文分开给，
 * 而不是把所有名字混成一个池子 —— 否则 `select * from |` 会同时列出表名和
 * 五千个字段，等于没补：
 *
 *   ① 光标前是 `xxx.`          → 只出那张表的字段（`user.` → name / email）
 *   ② FROM / JOIN 之后          → 只出表名
 *   ③ 其他位置（select / where）→ 只出字段名
 *
 * 三种都用「前缀命中优先」排序：3000 个字段里敲 `na`，`name` 必须排第一，
 * 不能让 `bank_account`（含 na 但不在开头）抢在前面。
 */
function structureSource(kind: DbKind, dbSchema: DbSchema | null | undefined): CompletionSource {
  if (!dbSchema) return () => null

  /** 方言保留字 —— 拿它判断「这个名字裸着写会不会撞关键字」 */
  const known = knownWords(kind)

  /** 表名 → 该表字段（键统一小写，PG 里 `User` 和 `user` 是两个对象，这里不区分） */
  const byTable = new Map<string, string[]>()
  const tableOptions: Completion[] = []
  const seenTable = new Set<string>()

  for (const [sch, tbls] of Object.entries(dbSchema)) {
    for (const [tbl, cols] of Object.entries(tbls)) {
      // 不同 schema 下可能有同名表（`data.user` / `public.user`），
      // 用裸表名做键时把两边字段并起来 —— 近似，但比丢掉一半强
      const key = tbl.toLowerCase()
      const prev = byTable.get(key)
      byTable.set(key, prev ? [...new Set([...prev, ...cols])] : cols)
      const tKey = `${sch}.${tbl}`
      if (seenTable.has(tKey)) continue
      seenTable.add(tKey)
      // label 只负责显示（树上什么样就什么样），真正插进编辑器的是下面算的文本
      const insert = identOf(kind, tbl, known)
      /*
       * 非 public 模式一律补上模式前缀。
       *
       * 裸表名按会话的 search_path 找，而 search_path 默认只有
       * `"$user", public` —— 补全里选个 `gis` 里的表，选完照样
       * `relation "xxx" does not exist`。带上 `"gis"."xxx"` 就与
       * search_path 无关了，切模式也不会突然查不到。
       * MySQL 不加：库名写死在表名前反而碍事（同库名可能不止一个连接）。
       */
      const full =
        !isMysqlLike(kind) && sch !== 'public' ? `${quoteIdent(kind, sch)}.${insert}` : insert
      tableOptions.push({
        label: tbl,
        type: 'type',
        detail: sch,
        ...(full === tbl ? {} : { apply: identApply(kind, tbl, full) })
      })
    }
  }

  /** 字段名 → 出现在哪几张表（detail 里显示，避免"这个 name 是谁的"） */
  const columnOptions: Completion[] = []
  const owners = new Map<string, string[]>()
  for (const [tbl, cols] of byTable) {
    for (const c of cols) {
      const list = owners.get(c)
      if (list) {
        if (!list.includes(tbl)) list.push(tbl)
      } else {
        owners.set(c, [tbl])
      }
    }
  }
  for (const [col, tbls] of owners) {
    const insert = identOf(kind, col, known)
    columnOptions.push({
      label: col,
      type: 'property',
      detail: tbls.length <= 2 ? tbls.join(', ') : `${tbls[0]} 等 ${tbls.length} 张表`,
      ...(insert === col ? {} : { apply: identApply(kind, col, insert) })
    })
  }

  if (!tableOptions.length && !columnOptions.length) return () => null

  /**
   * 前缀命中排前，只是"名字中间包含"的沉到后面。
   *
   * `limit` 是必须的：这个库有 1.3 万个字段，敲一个字母可能命中上千条，
   * 全都丢给 CodeMirror 排序会明显卡（它自己反正只显示前 100 条）。
   */
  const pick = (pool: Completion[], q: string, limit = 200): Completion[] => {
    const low = q.toLowerCase()
    const head: Completion[] = []
    const rest: Completion[] = []
    for (const o of pool) {
      const label = o.label.toLowerCase()
      if (label.startsWith(low)) {
        head.push(o)
        if (head.length >= limit) break
      } else if (label.includes(low)) {
        rest.push({ ...o, boost: -2 })
      }
    }
    return head.length >= limit ? head : [...head, ...rest].slice(0, limit)
  }

  return (context) => {
    const word = context.matchBefore(/[\w$]*/)
    if (!word) return null

    // 往回看 120 个字符足够了：再远就不是"紧挨着"的限定符
    const before = context.state.sliceDoc(Math.max(0, word.from - 120), word.from)

    // ① `user.` / `"user".` / `workspace.user.` —— 已经指明对象了。
    //    这里允许光标前一个字符都没有：刚敲完点就该弹，不用再补个字母
    const dot = /(["`]?)([\w$]+)\1\.\s*$/.exec(before)
    if (dot) {
      const name = dot[2]
      const cols = byTable.get(name.toLowerCase())
      if (cols) {
        const opts = cols.map((c) => {
          const ins = identOf(kind, c, known)
          return {
            label: c,
            type: 'property' as const,
            ...(ins === c ? {} : { apply: identApply(kind, c, ins) })
          }
        })
        return { from: word.from, options: pick(opts, word.text), validFor: /^[\w$]*$/ }
      }
      // `schema.` —— 列出这个 schema 下的表（名字大小写可能对不上，忽略大小写找）
      const sub = dbSchema[name] ?? dbSchema[Object.keys(dbSchema).find((s) => s.toLowerCase() === name.toLowerCase()) ?? '']
      if (sub) {
        const opts = Object.keys(sub).map((t) => {
          const ins = identOf(kind, t, known)
          return {
            label: t,
            type: 'type' as const,
            detail: name,
            ...(ins === t ? {} : { apply: identApply(kind, t, ins) })
          }
        })
        return { from: word.from, options: pick(opts, word.text), validFor: /^[\w$]*$/ }
      }
      return null
    }

    // ② FROM / JOIN / INTO / UPDATE / TABLE 之后只可能是表名。
    //    打完 `from ` 一个空格就弹表名列表 —— 和主流客户端一致，省一次按键
    if (/(?:^|[^\w$])(from|join|into|update|table)\s*$/i.test(before)) {
      return { from: word.from, options: pick(tableOptions, word.text), validFor: /^[\w$]*$/ }
    }

    // ③ 其余位置当成字段：select 后面、where 里都是它。
    //    这个要求至少敲了一个字符 —— 否则每打一个空格就弹出上万个字段
    if (word.from === word.to && !context.explicit) return null
    return { from: word.from, options: pick(columnOptions, word.text), validFor: /^[\w$]*$/ }
  }
}

/**
 * 补全与高亮的语言支持。
 *
 * 关键字 / 方言词不用另找库：`@codemirror/lang-sql` 的 `sql()` 内部就挂了一份
 * `keywordCompletionSource(dialect)` 到 language data 上，`dialect.words` 含关键字
 * 和一部分内置函数。换连接种类，候选词自动跟着换，不需要我们维护整张词表。
 *
 * 没传 schema，因此**不会**联想表名和列名 —— 按需求只出方言词。
 * 函数缺口由上面的 EXTRA_WORDS 作为第二个 override 源并进去。
 * upperCaseKeywords：SQL 习惯写大写，补出来的 SELECT 比 select 顺眼。
 */
function sqlSupport(kind: DbKind) {
  return sql({ dialect: dialectOf(kind), upperCaseKeywords: true })
}

function themeOf(dark: boolean) {
  return dark ? [oneDark, neutralTheme] : [neutralTheme]
}

/** 两种主题共用的中性部分：底色透明、字体统一、去掉焦点外框 */
const neutralTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', height: '100%' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.65' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    border: 'none',
    color: 'var(--text-faint)',
    paddingRight: '4px'
  },
  '.cm-activeLine': { backgroundColor: 'rgba(127,127,127,0.07)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-dim)' },
  '.cm-content': { padding: '8px 0' },
  '.cm-line': { padding: '0 12px' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'rgba(63,185,160,0.22) !important'
  },

  /**
   * 补全下拉的样式。
   *
   * CodeMirror 自带的 `.cm-tooltip` 是"白底 + 1px 灰边 + 直角"，在深色界面上
   * 像贴了一张纸；`oneDark` 又只覆盖了深色一半，切到浅色时下拉仍是深色底。
   * 这里全部改用界面自己的 CSS 变量（--bg-elev / --border / --accent-soft…），
   * 两套主题自动跟着走，不用再写第二份。
   */
  '.cm-tooltip': {
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius)',
    backgroundColor: 'var(--bg-elev)',
    boxShadow: 'var(--shadow-pop)',
    color: 'var(--text)',
    // 圆角要靠裁切才管用（ul 自己有滚动条，超出的部分会被切掉）
    overflow: 'hidden'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    maxHeight: '17em',
    padding: '4px'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    padding: '3px 10px 3px 5px',
    borderRadius: 'var(--radius-sm)',
    color: 'var(--text)',
    lineHeight: '1.55'
  },
  // 选中项用主题的 accent 淡底 —— 和树、页脚的选中态同一个颜色语言
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent)'
  },
  '.cm-completionIcon': {
    width: '1.1em',
    opacity: '0.5',
    color: 'var(--text-dim)'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionIcon': {
    opacity: '1',
    color: 'var(--accent)'
  },
  '.cm-completionLabel': { fontFamily: 'var(--font-mono)' },
  '.cm-completionDetail': {
    marginLeft: '0.7em',
    color: 'var(--text-faint)',
    fontStyle: 'normal',
    fontSize: '10.5px'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail': {
    color: 'var(--text-dim)'
  },
  /** 滚动条也顺手统一，不然深色下是浏览器默认的灰白条 */
  '.cm-tooltip.cm-tooltip-autocomplete > ul::-webkit-scrollbar': { width: '8px' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul::-webkit-scrollbar-thumb': {
    backgroundColor: 'var(--scroll-thumb)',
    borderRadius: '4px'
  }
})

const fontTheme = (px: number) => EditorView.theme({ '&': { fontSize: `${px}px` } })

function runKeymap(onEnter: boolean) {
  const fire = () => {
    emit('run', currentText())
    return true
  }
  const bindings = [{ key: 'Mod-Enter', run: fire }]
  if (onEnter) {
    // 回车直接执行时，换行得让给 Shift-Enter，否则没法写多行 SQL
    bindings.push({ key: 'Enter', run: fire }, { key: 'Shift-Enter', run: () => false })
  }
  return keymap.of(bindings)
}

/**
 * 执行的是"选中的部分；没选中就是全文"。
 * 鼠标框一段再按 Ctrl+Enter 是最常用的用法之一，没必要再点一次"执行选中"。
 */
function currentText(): string {
  if (!view) return ''
  const sel = view.state.selection.main
  if (!sel.empty) return view.state.sliceDoc(sel.from, sel.to)
  return view.state.doc.toString()
}

function buildState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter({ openText: '▾', closedText: '▸' }),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      bracketMatching(),
      closeBrackets(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      placeholderExt('在这里写 SQL。Ctrl / ⌘ + Enter 执行；选中一段则只执行选中的部分。'),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        { key: 'Alt-Shift-f', run: () => (formatSql(), true) },
        indentWithTab
      ]),
      themeSlot.of(themeOf(props.dark)),
      fontSlot.of(fontTheme(props.fontSize)),
      dialectSlot.of(sqlSupport(props.kind)),
      acSupport(props.kind, props.functions ?? [], props.structure),
      keySlot.of(runKeymap(props.runOnEnter)),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) emit('update:modelValue', u.state.doc.toString())
      })
    ]
  })
}

/* ------------------------------------------------------------ 补全弹层 */

/**
 * 在编辑器里点了别处，补全弹层要收掉。
 *
 * CodeMirror 自己只在编辑器**失焦**时收弹层（closeOnBlur），而在编辑器内部
 * 挪光标不算失焦 —— 于是点掉候选框右边那一大片空白，候选还挂在那儿，
 * 看着像界面卡死了。这里补上"按下鼠标就收"：点的是候选列表本身则放行，
 * 那一下是要选它。
 */
function onEditorMouseDown(e: MouseEvent): void {
  if (!view) return
  const el = e.target as HTMLElement | null
  // 候选列表是 .cm-editor 的子节点，mousedown 照样会冒到 host 上，得先放行
  if (el?.closest('.cm-tooltip-autocomplete')) return
  if (completionStatus(view.state) !== null) closeCompletion(view)
}

/* ------------------------------------------------------------ 右键菜单 */

/**
 * 选中一段再右键，直接跑那一段。
 *
 * 为什么要有它：Ctrl+Enter 本来就是"有选中就跑选中"，但那个约定只有熟手知道，
 * 而且框完一段之后手已经在鼠标上了。菜单里明确写一句"执行选中片段"，
 * 比藏在快捷键里可靠。
 *
 * 菜单本体用全应用共用的那一个（utils/contextMenu）：这是**全应用唯一**
 * 处需要"复制 / 粘贴 / 全选"的地方，自己再画一套的话，这几个通用项
 * 跟输入框里的同名项会长得不一样。
 */
function openMenu(e: MouseEvent): void {
  if (!view) return
  const sel = view.state.selection.main
  const selText = sel.empty ? '' : view.state.sliceDoc(sel.from, sel.to)
  const hasSel = selText.trim().length > 0

  openContextMenu(e, [
    {
      label: '执行选中片段',
      hint: hasSel ? undefined : '未选中',
      disabled: !hasSel,
      action: () => runText(selText)
    },
    { label: '执行全部', action: () => runText(view?.state.doc.toString() ?? '') },
    { separator: true },
    {
      label: '复制',
      hint: hasSel ? undefined : '未选中',
      disabled: !hasSel,
      action: () => copyText(selText)
    },
    { label: '复制全部', action: () => copyText(view?.state.doc.toString() ?? '') },
    { label: '粘贴', action: pasteHere },
    { separator: true },
    {
      label: '格式化 SQL',
      hint: props.kind === 'redis' ? 'Redis 命令不是 SQL' : 'Alt / ⌥ + Shift + F',
      disabled: props.kind === 'redis',
      action: formatSql
    },
    { separator: true },
    { label: '全选', action: selectAllText }
  ])
}

/** 空白内容（比如只选了几个空格）不值得发一条查询出去 */
function runText(text: string): void {
  if (text.trim()) emit('run', text)
}

async function pasteHere(): Promise<void> {
  const text = await readClipboard()
  if (!text || !view) return
  // 走 replaceSelection：有选中就替换选中，没选中就在光标处插入，且照样进撤销栈
  view.dispatch(view.state.replaceSelection(text))
  view.focus()
}

function selectAllText(): void {
  if (!view) return
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
  view.focus()
}

/* ------------------------------------------------------------ SQL 格式化 */

/**
 * 各方言用哪套 formatter。
 *
 * 不用 `language: 'sql'` 一把梭：各家方言的引号（MySQL 反引号）、保留字、
 * 注释语法都不一样，用错方言会把合法的语句改坏 —— 比如达梦的 `"` 包标识符，
 * 走 MySQL 方言会被当成字符串。redis 根本没有 SQL，直接不参与。
 */
function formatterDialect(kind: DbKind) {
  if (isMysqlLike(kind)) return mysql
  if (kind === 'postgres' || kind === 'kingbase') return postgresql
  if (kind === 'dm') return plsql // 达梦语法贴 Oracle，plsql 方言最接近
  return standardSql
}

/**
 * 格式化：有选中就只格式化选中的片段，没选中就格式化整篇。
 *
 * 三个必须守住的点：
 * ① **失败不能毁原文**。sql-formatter 遇到残缺片段（比如只选了 `where x=1`）
 *    会抛错，整段替换前必须先算完结果，抛错就原样返回、只发提示。
 * ② **进撤销栈**。走 view.dispatch 的普通 changes，Ctrl+Z 能退回格式化前，
 *    别用 doc = ... 直接赋值（那样既丢历史也不触发 updateListener）。
 * ③ **结果没变就别 dispatch**。空语句 / 已经排好版的语句再点一次，会在
 *    撤销栈里堆一条空操作，用户按 Ctrl+Z 第一下"什么都没发生"。
 *    这种情况连提示都不发 —— 再点一次美化本来就该是静默的。
 */
function formatSql(): void {
  if (!view) return
  if (props.kind === 'redis') {
    emit('notice', 'Redis 命令不是 SQL，无法格式化', false)
    return
  }
  const sel = view.state.selection.main
  const from = sel.empty ? 0 : sel.from
  const to = sel.empty ? view.state.doc.length : sel.to
  const source = view.state.sliceDoc(from, to)
  if (!source.trim()) {
    emit('notice', '没有可格式化的内容', false)
    return
  }

  let pretty: string
  try {
    pretty = formatDialect(source, {
      dialect: formatterDialect(props.kind),
      keywordCase: 'upper',
      tabWidth: 2,
      // 每条语句之间空一行，跟编辑器里多语句的阅读习惯一致
      linesBetweenQueries: 1
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    emit(
      'notice',
      sel.empty ? `格式化失败：${msg}` : `选中的片段不是完整的 SQL，无法格式化：${msg}`,
      false
    )
    return
  }

  // 已经是排好版的语句：什么都不做，也不提示。
  // 美化本来就是个"点到为止"的动作，第二次点等于确认"现在这样就行"，
  // 再弹一句"已经是格式化状态"只是在告诉用户他刚做的事没有后果。
  if (pretty === source) return
  // 末尾换行是 formatter 加的，原文没换行时去掉，避免每次点都多一行空行
  const insert = sel.empty && !source.endsWith('\n') ? pretty.replace(/\n+$/, '') : pretty
  if (insert === source) return
  view.dispatch({
    changes: { from, to, insert },
    // 选中片段时让格式化后的整段保持选中，方便接着改或再跑一次
    selection: sel.empty ? { anchor: 0 } : { anchor: from, head: from + insert.length },
    scrollIntoView: true
  })
  view.focus()
  emit('notice', 'SQL 已格式化', true)
}

onMounted(() => {
  if (!host.value) return
  view = new EditorView({ state: buildState(props.modelValue), parent: host.value })
})

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

// 外部改了内容（比如从树上点表自动填入 SQL）要同步进来；
// 但用户自己敲字时 doc 和 prop 已经一致，这时再 replace 会把光标弹到开头
watch(
  () => props.modelValue,
  (next) => {
    if (!view) return
    const cur = view.state.doc.toString()
    if (cur === next) return
    view.dispatch({ changes: { from: 0, to: cur.length, insert: next } })
  }
)

watch(
  () => props.dark,
  (dark) => view?.dispatch({ effects: themeSlot.reconfigure(themeOf(dark)) })
)
watch(
  () => props.fontSize,
  (px) => view?.dispatch({ effects: fontSlot.reconfigure(fontTheme(px)) })
)
watch(
  () => props.kind,
  (kind) =>
    view?.dispatch({
      effects: [
        dialectSlot.reconfigure(sqlSupport(kind)),
        acSlot.reconfigure(acContent(kind, props.functions ?? [], props.structure))
      ]
    })
)
/**
 * 函数清单和库结构都是异步到手的：编辑器先挂上（此时两样都还是空的），
 * 主进程查完系统表才有内容。到了就重新配一次补全源 —— 用户不会为此重开编辑器。
 *
 * 两个分开 watch：函数查询（几十毫秒）通常比结构查询（几百毫秒）先回来，
 * 合成一个等最慢的，函数补全就得跟着一起等。
 */
watch(
  () => props.functions,
  (fns) =>
    view?.dispatch({
      effects: acSlot.reconfigure(acContent(props.kind, fns ?? [], props.structure))
    })
)
watch(
  () => props.structure,
  (dbSchema) =>
    view?.dispatch({
      effects: acSlot.reconfigure(acContent(props.kind, props.functions ?? [], dbSchema))
    })
)
watch(
  () => props.runOnEnter,
  (on) => view?.dispatch({ effects: keySlot.reconfigure(runKeymap(on)) })
)

/**
 * 在当前光标处插入文本（代码段 / 历史回填用）。
 *
 * 不用"读全文 → 拼字符串 → 整体替换"那条路：那样会把 CodeMirror 的撤销历史
 * 冲掉，光标也跳到末尾。dispatch 一个 changes 既保留 undo 栈，又把光标留在
 * 插进去那段之后，接着就能直接打字。
 */
function insertAtCursor(text: string): void {
  if (!view || !text) return
  const range = view.state.selection.main
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: { anchor: range.from + text.length },
    scrollIntoView: true
  })
  view.focus()
}

defineExpose({
  focus: () => view?.focus(),
  getText: currentText,
  format: formatSql,
  insertAtCursor
})
</script>

<template>
  <div ref="host" class="editor" @contextmenu.prevent="openMenu" @mousedown="onEditorMouseDown" />
</template>

<style scoped>
.editor {
  height: 100%;
  overflow: hidden;
  background: var(--bg);
}
.editor :deep(.cm-editor) {
  height: 100%;
}
.editor :deep(.cm-scroller) {
  overflow: auto;
}
</style>
