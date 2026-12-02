import type {
  Cell,
  DatabaseInfo,
  DatabaseOptions,
  DbKind,
  TableInfo,
  ColumnInfo,
  QueryResult,
  ForeignKeyInfo,
  RelationAccess,
  ExtensionList,
  TableObjects,
  TableStats,
  ColumnPicks,
  GeomSridOption,
  SchemaInfo,
  TablespaceInfo,
  UserInfo,
  FilegroupInfo,
  UserRow,
  RoleDetail,
  RoleRow,
  TablespaceRow
} from '../../types'
import { isMysqlLike } from '../../types'

/**
 * 各家驱动的统一契约。
 *
 * 为什么元数据不走"统一的 information_schema 查询"：
 * 四家的数据字典差得太远 —— MySQL 没有 schema 层（库即 schema）、
 * 达梦走 Oracle 那套 ALL_TABLES / ALL_TAB_COLUMNS、金仓和 PG 用 pg_catalog。
 * 硬套一层抽象出来全是特判，不如让每个驱动自己写自己的 SQL。
 */
export interface DbDriver {
  readonly kind: DbKind

  /** 建立连接，返回服务端版本串 */
  connect(): Promise<string>
  close(): Promise<void>

  /** 只能跑一条语句（由 db-manager 拆分后逐条调用） */
  /**
   * 执行一条语句。
   *
   * `maxRows` 省略 = **全部取回，不截断**。设置里已经没有「一次取回上限」这一项，
   * 默认就是有多少读多少；只在明知道只要一行的场合（count、探测）才传个 1 省点内存。
   */
  query(sql: string, maxRows?: number): Promise<QueryResult>

  /**
   * 在指定库里执行一条语句，不影响当前活跃库。
   *
   * 只有 PG / 金仓需要 —— 它们的连接是绑库的，要改「别的库」里的对象
   * 必须去那个库自己的连接上执行。MySQL 语句里可以直接写全名（`db`.`tbl`），
   * 达梦没有多库概念，这两家不用实现。
   */
  queryIn?(database: string, sql: string): Promise<void>

  /** 库列表。MySQL 的"库"就是它自己的 database */
  databases(): Promise<string[]>

  /**
   * 建库表单的候选值（所有者 / 模板 / 编码 / 字符集 …）。
   *
   * 可选：达梦的库只能由 dminit 创建、Redis 的库数量写在配置文件里，
   * 这两家根本不实现 —— 不实现就等于「这里不能建库」，界面据此换成说明文案。
   */
  databaseOptions?(): Promise<DatabaseOptions>

  /** 模式列表。MySQL 没有这一层，返回当前库名本身 */
  schemas(database?: string): Promise<string[]>

  /**
   * 库级对象：表空间 / 用户 / 角色。
   *
   * 只有达梦（以及同源的 Oracle）把这三种当成"库的直接内容"，和模式并列。
   * PG 系不实现 —— 它的表空间是集群级的，用户/角色也是集群级，挂在某个库下面
   * 会给出错误的归属；MySQL 的角色是服务端级的，同理。不实现 = 树上不长这几个节点。
   */
  /**
   * 表空间。
   *
   * `database` 的语义按各家自己的规矩走：
   *   · 达梦 / Oracle —— 忽略（一个实例只有一个库）
   *   · 金仓 —— 必须按库查，官方文档写明"一个表空间只隶属于一个数据库"
   *   · PG —— 忽略（表空间是整个 cluster 共享的，`pg_tablespace` 目录原文
   *     就是 "tablespaces within this database cluster"）
   */
  tablespaces?(database?: string): Promise<TablespaceInfo[]>
  /** 库级用户。Oracle 的 schema 就是 user，两者同一份清单 */
  users?(database?: string): Promise<string[]>
  /** 库级角色名。注意和 roles.ts 那份 RoleInfo[] 不是一回事 */
  roleNames?(database?: string): Promise<string[]>

  /**
   * 管理器列表页的整行数据（Navicat「用户 / 角色 / 表空间」标签页）。
   *
   * 和上面三个"只给名字"的方法分工：树只需要名字，列表页要 ID / 状态 / 大小 / 使用率。
   * 不实现 = 该库没有这一页，界面显示"读不到清单"，不报错。
   */
  userRows?(database?: string): Promise<UserRow[]>
  roleRows?(database?: string): Promise<RoleRow[]>

  /** 单个角色明细（Navicat 角色属性后四页）；不实现 = 该库没有角色编辑器 */
  roleInfo?(role: string): Promise<RoleDetail>
  /** 全部系统权限名，供服务器权限页勾选 */
  systemPrivileges?(): Promise<string[]>
  tablespaceRows?(database?: string): Promise<TablespaceRow[]>

  /**
   * 单个用户的当前属性，编辑用户表单回填用。
   *
   * 口令不读（读不到明文，摘要也没必要搬上界面）；host 只有 MySQL 用得上。
   * 没实现就等于这家只能看名字，界面据此把"编辑用户"收起来。
   */
  userInfo?(database: string | undefined, name: string, host?: string): Promise<UserInfo>

  /**
   * SQL Server 的文件组（它的"表空间"）。
   *
   * 只有 mssql 实现：其余关系库的表空间走 `tablespaces()`。
   */
  filegroups?(database: string | undefined): Promise<FilegroupInfo[]>

  /**
   * 概要文件名（Oracle / 达梦的用户资源限制模板）。
   *
   * 只有这两家实现：新建用户表单里的「概要文件」下拉从这里取候选，
   * 其余数据库不实现 = 界面上不出现这一栏。
   */
  profiles?(database?: string): Promise<string[]>

  /**
   * 模式的属性（所有者 / 注释），编辑模式表单回填用。
   *
   * 可选：达梦的模式与用户绑定、也读不到 `COMMENT ON SCHEMA` 这类元信息，
   * 不实现就等于"这里只能看名字"，界面据此把编辑入口收起来。
   */
  schemaInfo?(database: string | undefined, schema: string): Promise<SchemaInfo>

  /**
   * 库的当前属性（编辑库表单回填用）。
   *
   * 可选：Oracle / 达梦 / Redis 的"库"不是 SQL 层的对象，改不了也没有属性页，
   * 不实现就等于"这里不能编辑库"，界面据此把入口收起来。
   */
  databaseInfo?(name: string): Promise<DatabaseInfo>
  tables(database: string | undefined, schema: string): Promise<TableInfo[]>
  columns(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ColumnInfo[]>

  /**
   * 表上挂着的索引 / 唯一 / 检查 / 外键 / 排除 / 规则 / 触发器 / 表级选项。
   *
   * 可选 —— 各家数据字典口径差得远（MySQL 没有规则、达梦的触发器定义取不全文）。
   * 不实现就等于「这里读不到」，界面给出说明而不是让设计器打不开；
   * 新建表时这些对象照样能写，只是编辑已有表时看不到现状。
   */
  tableObjects?(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableObjects>

  /**
   * 表信息（行数 / 大小 / 索引数 / 注释），给「数据字典」面板用。
   *
   * 可选：统计口径各家不同（Oracle 的 NUM_ROWS 要 ANALYZE 过才准，
   * PG 的 reltuples 是估算值），不实现的库面板只显示名字和列清单。
   */
  tableStats?(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<TableStats>

  /**
   * 字段属性区几个下拉的候选：排序规则 + 用户自定义类型 + 本库可用的列类型。
   *
   * 可选：达梦没有 COLLATE、MySQL 没有域类型，这两家返回空数组也行 ——
   * 界面那边几个下拉都允许手输，不要因为没候选就把设计器卡住。
   *
   * `columnTypes` 是**数据库自己那份类型清单**，只给类型名（`integer`、
   * `character varying`），不带长度参数 —— 那是「长度」列的事。前端列它，
   * 不做分组、不做中文翻译：库里有什么就照原样列什么。
   */
  columnPicks?(
    database: string | undefined,
    schema: string
  ): Promise<ColumnPicks>

  /**
   * 按关键字搜坐标系。
   *
   * 可选：只有装了 PostGIS 的库有 `spatial_ref_sys`。没这一层的库不给候选，
   * 界面退回手输 SRID —— 手输的号码 PostGIS 认不认，由建表那一刻说了算。
   */
  geomSrids?(
    database: string | undefined,
    query: string,
    limit: number
  ): Promise<GeomSridOption[]>

  /**
   * 本表的外键列指向哪里，给行内编辑的外键下拉用。
   *
   * 可选：达梦那套字典视图在权限受限的账号下查不出东西，
   * 拿不到就退回普通输入框 —— 能编辑，只是没有候选列表，不该因此让整个功能不可用。
   */
  foreignKeys?(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<ForeignKeyInfo[]>

  /**
   * 这个关系能不能写。
   *
   * 可选：拿不到就按"表可写、视图不可写"的老规矩处理 ——
   * 视图被误判成只读时用户只是双击不进去，不会写坏数据，这个方向的错更安全。
   */
  access?(
    database: string | undefined,
    schema: string,
    table: string
  ): Promise<RelationAccess>

  /**
   * 某个模式下的函数名。
   *
   * 跟 `db:functions`（编辑器补全用的全库清单）不是一个口径：那个要的是"这个库
   * 能调什么"，一条 where 都不加；这个要的是"这个模式下有什么"，必须按模式收窄。
   * 重载只留一个名字 —— 树上列几十行一模一样的 `date_trunc` 没有意义。
   */
  routines(database: string | undefined, schema: string): Promise<string[]>

  /**
   * 扩展目录 / 安装 / 卸载。
   *
   * 只有 PG 系（PostgreSQL、人大金仓）有 SQL 级的扩展机制；
   * MySQL 的 plugin 是服务端级的、达梦走包，都不是"跟着库走"的东西，不实现。
   * 三个方法一起给：界面要判断支不支持，看的是 `extensions()` 的 supported，
   * 所以不实现就等于「这家不支持」，不用再单独加一个能力位。
   */
  extensions?(database?: string): Promise<ExtensionList>
  installExtension?(database: string | undefined, name: string): Promise<void>
  removeExtension?(database: string | undefined, name: string): Promise<void>

  /**
   * 把"接下来 SQL 该跑在哪个库"切过去。
   * PG 那种"一个连接只能绑一个库"的，切库靠预建的客户端池；
   * MySQL 靠 USE。返回 false = 这次切换没生效（告诉界面别改高亮）。
   */
  useDatabase(database: string): Promise<boolean>

  /**
   * 切当前模式（PG 的 search_path / 达梦的 set schema）。
   *
   * 可选 —— MySQL 的库就是模式，没有"切换模式"这回事，实现了也只会返回 false。
   * 界面据此禁用那个下拉，而不是给一个点了没反应的控件。
   */
  useSchema?(schema: string): Promise<boolean>

  /**
   * 中止正在执行的那条语句。可选 —— 只有 PG / 金仓真正实现了
   * （靠另开一条连接发 pg_cancel_backend），其余返回 false，
   * 界面据此提示"这个库不支持取消"。之所以不做成必需方法：
   * MySQL 的 KILL QUERY 得从另一条连接发，而我们没有额外的连接可用。
   */
  cancel?(): Promise<boolean>
}

/* ------------------------------------------------------------------ 值拍平 */

/**
 * 把驱动吐出来的任意值变成能过 IPC 的四种基本类型。
 *
 * IPC 用的是 structured clone：Date 能过但渲染层拿到的是 Date 对象不好直接显示，
 * Buffer 能过但到了界面上是 `<Buffer 0a 1b>`，自定义类直接丢原型。
 * 统一在这儿拍平，界面层就不用再写一堆 instanceof 判断。
 */
export function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null
  const t = typeof v
  if (t === 'string' || t === 'number' || t === 'boolean') return v as Cell
  if (t === 'bigint') {
    const n = Number(v as bigint)
    // 超过 2^53 的整数转 Number 会悄悄丢精度 —— 宁可给字符串
    return Number.isSafeInteger(n) ? n : (v as bigint).toString()
  }
  if (v instanceof Date) return formatDateTime(v)
  if (Buffer.isBuffer(v)) return toHex(v)
  if (ArrayBuffer.isView(v)) {
    const view = v as ArrayBufferView
    return toHex(Buffer.from(view.buffer, view.byteOffset, view.byteLength))
  }
  if (t === 'object') {
    try {
      return JSON.stringify(v)
    } catch {
      return String(v)
    }
  }
  return String(v)
}

/** `2026-11-10 14:23:01`，有毫秒才带毫秒 —— 时间戳列全是 .000 看着很吵 */
function formatDateTime(d: Date): string {
  if (Number.isNaN(d.getTime())) return 'Invalid Date'
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const base =
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  return d.getMilliseconds() ? `${base}.${p(d.getMilliseconds(), 3)}` : base
}

/** 二进制列只给前 64 字节，够了 —— 全量铺在表格里既看不清也拖慢渲染 */
function toHex(buf: Buffer): string {
  const head = buf.subarray(0, 64).toString('hex').replace(/(..)/g, '$1 ').trim()
  return buf.length > 64 ? `0x${head} …（共 ${buf.length} 字节）` : `0x${head}`
}

/* --------------------------------------------------------------- SQL 切分 */

type Token = { text: string; kind: 'code' | 'quoted' | 'comment' }

/**
 * 把 SQL 拆成"代码 / 引号内 / 注释"三类片段。
 *
 * 为什么不能直接 `sql.split(';')`：
 * 字符串字面量里、注释里、PG 的 `$$ ... $$` 函数体里都能出现分号。
 * 直接切会把一条好好的建函数语句切成七八片，逐片执行全报语法错。
 */
function tokenize(sql: string): Token[] {
  const out: Token[] = []
  let code = ''
  const flush = () => {
    if (code) {
      out.push({ text: code, kind: 'code' })
      code = ''
    }
  }

  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    const next = sql[i + 1]

    // -- 行注释 / # 行注释（MySQL）
    if ((ch === '-' && next === '-') || ch === '#') {
      flush()
      let j = i
      while (j < sql.length && sql[j] !== '\n') j += 1
      out.push({ text: sql.slice(i, j), kind: 'comment' })
      i = j
      continue
    }

    // /* 块注释 */
    if (ch === '/' && next === '*') {
      flush()
      const end = sql.indexOf('*/', i + 2)
      const j = end < 0 ? sql.length : end + 2
      out.push({ text: sql.slice(i, j), kind: 'comment' })
      i = j
      continue
    }

    // '字符串' / "标识符" / `标识符`；'' 和 \' 都是转义
    if (ch === "'" || ch === '"' || ch === '`') {
      flush()
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === '\\' && ch !== '`') {
          j += 2 // MySQL 的反斜杠转义；PG 的 standard_conforming_strings 下也只是多跳一格
          continue
        }
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2 // '' 转义成一个引号
            continue
          }
          j += 1
          break
        }
        j += 1
      }
      out.push({ text: sql.slice(i, j), kind: 'quoted' })
      i = j
      continue
    }

    // PG 的美元引用 $tag$ ... $tag$
    if (ch === '$') {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i))
      if (m) {
        flush()
        const tag = m[0]
        const end = sql.indexOf(tag, i + tag.length)
        const j = end < 0 ? sql.length : end + tag.length
        out.push({ text: sql.slice(i, j), kind: 'quoted' })
        i = j
        continue
      }
    }

    code += ch
    i += 1
  }
  flush()
  return out
}

/**
 * 这段文本里有没有"能执行的东西"（除了注释和空白之外的任何片段）。
 *
 * 以前这里用的是一条 `^(\s*(--…|#…|\/*…*\/)\s*)+$` 的正则，结果在"注释很长、
 * 末尾又跟着一条真语句"时会把主进程卡死：`\s*` 和 `--[^\n]*` 都能吞空白，
 * 组合出来的匹配路径是指数级的，一旦整体匹配失败就回溯到天亮。
 * 导入一整个 .sql（开头几行版权注释）必然踩这个坑，所以改成走一遍词法分析。
 */
function hasExecutablePart(sql: string): boolean {
  return tokenize(sql).some((t) => t.kind !== 'comment' && t.text.trim() !== '')
}

/** 拆成一条条可独立执行的语句；纯注释和空语句会被丢掉 */
export function splitStatements(sql: string): string[] {
  const parts: string[] = []
  let cur = ''

  for (const t of tokenize(sql)) {
    if (t.kind !== 'code') {
      cur += t.text
      continue
    }
    let rest = t.text
    let idx = rest.indexOf(';')
    while (idx >= 0) {
      cur += rest.slice(0, idx)
      const s = cur.trim()
      // 只由注释组成的片段没有执行价值，跳过
      if (s && hasExecutablePart(s)) parts.push(s)
      cur = ''
      rest = rest.slice(idx + 1)
      idx = rest.indexOf(';')
    }
    cur += rest
  }

  const tail = cur.trim()
  if (tail && hasExecutablePart(tail)) parts.push(tail)
  return parts
}

/** 语句开头的动词，用来决定结果区怎么显示（"影响 3 行" vs 表格） */
export function statementVerb(sql: string): string {
  const m = /^\s*(\w+)/.exec(sql)
  return (m?.[1] ?? '').toUpperCase()
}

/* ------------------------------------------------------------------ 错误 */

/**
 * 原样返回数据库 / 驱动抛出的错误文案，不做任何意译。
 *
 * 这里曾经按 code 把 pg / mysql 的原始报错翻成中文大白话，例如把
 * "cannot drop the currently open database" 翻成"对象正在被使用，暂时动不了…"。
 * 坑点：翻译后的句子把原文塞进括号，关键的技术信息被埋没，排查时看不到数据库
 * 真正报了什么，翻译本身也会过时 / 失真。现在统一只做收口拼装：
 * message + detail + hint 全是数据库自己给的原文，一个字都不改写。
 */
export function explainError(err: unknown): string {
  const e = err as { message?: string; detail?: string; hint?: string }
  const msg = e?.message ?? String(err)

  // pg 的 detail / hint 里常藏着真正的原因（比如违反约束时到底哪一列冲突），
  // 它们同样是数据库原文，逐行拼上即可，不翻译、不改写。
  const extra = [e?.detail, e?.hint].filter(Boolean).join('\n')
  return extra ? `${msg}\n${extra}` : msg
}

/** 给标识符加引号。各家的引号不一样，且标识符里可能有空格/保留字 */
export function quoteIdent(kind: DbKind, name: string): string {
  // MariaDB 与 MySQL 同用反引号 —— 少了这一条，MariaDB 导出的对象名会带双引号
  if (isMysqlLike(kind)) return '`' + name.replace(/`/g, '``') + '`'
  // SQL Server 用方括号；标识符里出现 ] 时写成 ]] 转义
  if (kind === 'mssql') return '[' + name.replace(/]/g, ']]') + ']'
  // Oracle 字典里的对象名默认全大写，不加引号时大小写不敏感；这里把名字统一转大写，
  // 生成的 "NAME" 才能和数据字典里存的名字精确对上（用户手输的小写在库里也是大写对象）
  if (kind === 'oracle') return '"' + name.toUpperCase().replace(/"/g, '""') + '"'
  return '"' + name.replace(/"/g, '""') + '"'
}

/** 把标识符塞进字符串字面量（元数据查询里当条件用） */
export function quoteLiteral(name: string): string {
  return "'" + name.replace(/'/g, "''") + "'"
}

/** 计时用的，精度比 Date.now() 高得多 */
export function nowMs(): number {
  return Number(process.hrtime.bigint() / 1000n) / 1000
}
