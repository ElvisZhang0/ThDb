/**
 * 表结构表单 → 结构化 DDL 请求。
 *
 * 设计器只负责收集"这张表长什么样"，这里负责把"改之前 / 改之后"两份快照
 * 翻成 `DdlOp` 清单。单独放一个文件，是因为**预览和执行必须走同一条路**：
 * 「SQL 预览」标签页拿到的语句，就是点保存时真正发出去的那几条 —— 预览里
 * 少了半句、保存时才报错，比不给预览更糟。
 *
 * 索引 / 约束 / 规则 / 触发器都没有"原地修改"这回事：定义一变就是另一个对象。
 * 所以差异计算只有三种结果 —— 新增、删除、以及"删了再建"。
 */
import { isMysqlLike } from '../../electron/types'
import type {
  AlterOp,
  ColumnDef,
  DbKind,
  DdlOp,
  TableConstraintDef,
  TableIndexDef,
  TableObjects,
  TableOptionsDef,
  TableSqlDef
} from '../../electron/types'

export interface TableDraft {
  kind: DbKind
  database?: string
  schema: string
  name: string
  /** 行编辑后的列 */
  columns: ColumnDef[]
  /** 打开时读到的列；新建时为空数组 */
  originalColumns: ColumnDef[]
  /** 行编辑后的附属对象 */
  objects: TableObjects
  /** 打开时读到的附属对象；新建时给空壳 */
  originalObjects?: TableObjects
}

/** 列签名：这几项任意一项变了，就得走 ALTER */
function columnSig(c: ColumnDef): string {
  return [
    c.type.trim(),
    c.nullable === false ? 1 : 0,
    /*
     * 主键**不在这里**。
     *
     * 它是表级约束，改它只能 DROP CONSTRAINT + ADD PRIMARY KEY，由
     * `diffPrimaryKey` 单独翻译成一条 `primaryKey` op。留在列签名里，
     * "只把主键挪到另一列"会额外生成一条把整列重写的 modify ——
     * MySQL 的 MODIFY 带主键会报错，PG 那边则会顺手重写类型 / NOT NULL / 默认值。
     */
    // 自增也是列定义的一部分：少了它，改了注释再保存就会把 AUTO_INCREMENT 抹掉
    c.autoIncrement ? 1 : 0,
    c.defaultValue?.trim() ?? '',
    c.comment?.trim() ?? '',
    // 属性区的两项也在列定义里：漏掉就成了"改了排序规则，保存时被静默丢掉"
    (c.collation ?? '').trim(),
    (c.virtualType ?? '').trim(),
    /*
     * 生成列的三个属性同理。`generated === undefined` 和空串是两回事：
     * 前者是普通列，后者是"勾了虚拟但表达式还没填"（界面会拦），
     * 所以这里用 `?? '\u0000'` 之类区分开 —— 直接 `?? ''` 会让
     * "普通列"和"生成列表达式为空"算成同一个签名。
     */
    c.generated === undefined ? 'plain' : 'gen:' + c.generated.trim(),
    c.generatedStored ? 1 : 0,
    c.binary ? 1 : 0,
    // Oracle 的单位 / 不可见：漏掉就会在"只改了别的列属性"时被静默丢掉
    (c.unit ?? '').trim().toUpperCase(),
    c.invisible ? 1 : 0
  ].join('|')
}

/**
 * 对比两份列定义，算出 ALTER 动作。
 *
 * 不处理"改列名"：改名等于删一列加一列，会把数据带走。这件事交给右键菜单的
 * 重命名（它生成的是 `ALTER TABLE … RENAME COLUMN`，数据不动）。
 */
export function diffColumns(orig: ColumnDef[], next: ColumnDef[]): AlterOp[] {
  const ops: AlterOp[] = []
  const origMap = new Map(orig.map((c) => [c.name, c]))
  const nextNames = new Set(next.map((c) => c.name))

  for (const c of next) {
    const o = origMap.get(c.name)
    if (!o) ops.push({ op: 'add', column: c })
    else if (columnSig(o) !== columnSig(c)) ops.push({ op: 'modify', name: c.name, column: c, prev: o })
  }
  for (const o of orig) {
    if (!nextNames.has(o.name)) ops.push({ op: 'drop', name: o.name })
  }
  return ops
}

function indexSig(i: TableIndexDef): string {
  return [
    i.unique ? 1 : 0,
    (i.method ?? '').toLowerCase(),
    i.columns.trim(),
    (i.where ?? '').trim(),
    // CONCURRENTLY 是建索引的方式，变了就得 drop 重建
    i.concurrent ? 1 : 0,
    (i.comment ?? '').trim()
  ].join('|')
}

function constraintSig(c: TableConstraintDef): string {
  return [c.kind, c.body.trim()].join('|')
}

function optionsSig(kind: DbKind, o: TableOptionsDef): string {
  if (isMysqlLike(kind)) {
    /*
     * 每一项都得进签名，否则"只改了一项"和"什么都没改"算出来一样，
     * 那条 ALTER 根本不会生成 —— 界面上改完点了保存，SQL 预览说「没有语句」。
     * 统一转小写去空格再比：`InnoDB` 和 `innodb` 在服务端是同一个引擎。
     */
    return [
      o.engine ?? '',
      o.charset ?? '',
      o.collate ?? '',
      o.rowFormat ?? '',
      o.autoIncrement ?? '',
      o.keyBlockSize ?? '',
      o.compression ?? '',
      o.encryption ?? '',
      o.statsAutoRecalc ?? '',
      o.statsPersistent ?? '',
      o.statsSamplePages ?? '',
      o.tablespace ?? '',
      o.avgRowLength ?? '',
      o.maxRows ?? '',
      o.minRows ?? '',
      o.dataDirectory ?? '',
      o.indexDirectory ?? '',
      o.partition ?? ''
    ]
      .map((s) => s.trim().toLowerCase())
      .join('|')
  }
  if (kind === 'oracle') {
    // 六项都得进签名，否则改了选项点保存会得到一句「没有语句」
    return [
      (o.tablespace ?? '').trim().toUpperCase(),
      (o.logging ?? '').trim().toUpperCase(),
      (o.compress ?? '').trim().toUpperCase(),
      (o.cache ?? '').trim().toUpperCase(),
      (o.rowMovement ?? '').trim().toUpperCase(),
      (o.parallel ?? '').trim().toUpperCase()
    ].join('|')
  }
  return [
    (o.storage ?? '').trim(),
    (o.fillFactor ?? '').trim(),
    (o.tablespace ?? '').trim(),
    o.unlogged ? 'u' : '',
    (o.owner ?? '').trim()
  ].join('|')
}

/** 按名字比对两类对象，返回要删的、要建的 */
function diffIndexes(orig: TableIndexDef[], next: TableIndexDef[]): { drop: string[]; add: TableIndexDef[] } {
  const origMap = new Map(orig.map((i) => [i.name, i]))
  const nextNames = new Set(next.map((i) => i.name))
  const drop: string[] = []
  const add: TableIndexDef[] = []

  for (const i of next) {
    const o = origMap.get(i.name)
    if (!o) add.push(i)
    else if (indexSig(o) !== indexSig(i)) {
      drop.push(i.name)
      add.push(i)
    }
  }
  for (const o of orig) if (!nextNames.has(o.name)) drop.push(o.name)
  return { drop, add }
}

function diffConstraints(
  orig: TableConstraintDef[],
  next: TableConstraintDef[]
): { drop: string[]; add: TableConstraintDef[] } {
  const origMap = new Map(orig.map((c) => [c.name, c]))
  const nextNames = new Set(next.map((c) => c.name))
  const drop: string[] = []
  const add: TableConstraintDef[] = []

  for (const c of next) {
    const o = origMap.get(c.name)
    if (!o) add.push(c)
    else if (constraintSig(o) !== constraintSig(c)) {
      drop.push(c.name)
      add.push(c)
    }
  }
  for (const o of orig) if (!nextNames.has(o.name)) drop.push(o.name)
  return { drop, add }
}

/** 规则 / 触发器：定义是整段语句，逐字比对 */
function diffSqlDefs(orig: TableSqlDef[], next: TableSqlDef[]): { drop: string[]; add: TableSqlDef[] } {
  const origMap = new Map(orig.map((d) => [d.name, d]))
  const nextNames = new Set(next.map((d) => d.name))
  const drop: string[] = []
  const add: TableSqlDef[] = []

  for (const d of next) {
    const o = origMap.get(d.name)
    if (!o || o.sql.trim() !== d.sql.trim()) {
      if (o) drop.push(d.name)
      add.push(d)
    }
  }
  for (const o of orig) if (!nextNames.has(o.name)) drop.push(o.name)
  return { drop, add }
}

const emptyObjects = (): TableObjects => ({
  indexes: [],
  constraints: [],
  rules: [],
  triggers: [],
  options: {}
})

/** 主键列，按表单里的字段顺序 —— 复合主键的列序就是 DDL 里的列序 */
function pkColumns(cols: ColumnDef[]): string[] {
  return cols.filter((c) => c.name.trim() && c.primaryKey).map((c) => c.name.trim())
}

/**
 * 主键有没有变。没变返回 null。
 *
 * 比的是**列和顺序**：复合主键 (a, b) 换成 (b, a) 在数据库里是两个不同的索引，
 * 但对查询没影响，这里按相同处理（没变化）。
 */
function diffPrimaryKey(
  orig: ColumnDef[],
  next: ColumnDef[]
): { prev: string[]; next: string[] } | null {
  const a = pkColumns(orig)
  const b = pkColumns(next)
  if (a.length === b.length && a.every((n, i) => n === b[i])) return null
  return { prev: a, next: b }
}

/**
 * 一份表单 → 一组 DDL 请求（按执行顺序）。
 *
 * 新建：一条 createTable 把所有对象带上（主进程会按 建表 → 索引 → 约束 → 规则 →
 * 触发器 的顺序展开，见 buildDdl 里的说明）。
 * 编辑：列的变化一条 alterTable，对象的变化一条 tableObjects，两者都要就两条。
 */
export function planTableDdl(d: TableDraft): DdlOp[] {
  const base = { database: d.database, schema: d.schema }
  const orig = d.originalObjects ?? emptyObjects()
  const isEdit = !!d.originalColumns.length

  if (!isEdit) {
    return [
      {
        op: 'createTable',
        ...base,
        name: d.name,
        columns: d.columns,
        comment: d.objects.comment?.trim() || undefined,
        indexes: d.objects.indexes,
        constraints: d.objects.constraints,
        rules: d.objects.rules,
        triggers: d.objects.triggers,
        options: d.objects.options
      }
    ]
  }

  const ops: DdlOp[] = []

  const colOps = diffColumns(d.originalColumns, d.columns)
  const pk = diffPrimaryKey(d.originalColumns, d.columns)
  const pkOp: DdlOp | null = pk
    ? {
        op: 'primaryKey',
        ...base,
        name: d.name,
        columns: pk.next,
        prevColumns: pk.prev.length ? pk.prev : undefined
      }
    : null

  /*
   * 删列和拆主键碰在一起时，**先拆主键**。
   *
   * `drop column id` 在原主键里时，PG 会直接拒绝（"cannot drop column …
   * because it is part of the primary key"），MySQL 也要先 DROP PRIMARY KEY
   * 才能删。反过来，加列 / 改列必须在 ADD PRIMARY KEY 之前 —— 新列得先存在。
   * 所以按"这次要删的列里有没有原主键列"决定先后。
   */
  const droppedCols = new Set(colOps.filter((o) => o.op === 'drop').map((o) => o.name))
  const pkFirst = !!pk && pk.prev.some((n) => droppedCols.has(n))

  if (pkFirst && pkOp) ops.push(pkOp)
  if (colOps.length) ops.push({ op: 'alterTable', ...base, name: d.name, ops: colOps })
  if (!pkFirst && pkOp) ops.push(pkOp)

  const idx = diffIndexes(orig.indexes, d.objects.indexes)
  const con = diffConstraints(orig.constraints, d.objects.constraints)
  const rules = diffSqlDefs(orig.rules, d.objects.rules)
  const trg = diffSqlDefs(orig.triggers, d.objects.triggers)

  const optChanged = optionsSig(d.kind, orig.options) !== optionsSig(d.kind, d.objects.options)
  const commentChanged = (orig.comment ?? '').trim() !== (d.objects.comment ?? '').trim()

  if (
    idx.drop.length ||
    idx.add.length ||
    con.drop.length ||
    con.add.length ||
    rules.drop.length ||
    rules.add.length ||
    trg.drop.length ||
    trg.add.length ||
    optChanged ||
    commentChanged
  ) {
    ops.push({
      op: 'tableObjects',
      ...base,
      name: d.name,
      dropIndexes: idx.drop.length ? idx.drop : undefined,
      dropConstraints: con.drop.length ? con.drop : undefined,
      dropRules: rules.drop.length ? rules.drop : undefined,
      dropTriggers: trg.drop.length ? trg.drop : undefined,
      addIndexes: idx.add.length ? idx.add : undefined,
      addConstraints: con.add.length ? con.add : undefined,
      addRules: rules.add.length ? rules.add : undefined,
      addTriggers: trg.add.length ? trg.add : undefined,
      options: optChanged ? d.objects.options : undefined,
      // UNLOGGED / 所有者只在真变了时发语句，判断得看打开时那份
      prevOptions: optChanged ? orig.options : undefined,
      // 清空存储参数时得点名 RESET，数据库自己不知道该撤哪几项
      resetStorage: optChanged ? (orig.options.storage ?? '').trim() || undefined : undefined,
      comment: commentChanged ? (d.objects.comment ?? '') : undefined
    })
  }

  return ops
}

/** 空壳：新建表时当"原始快照"用 */
export function emptyTableObjects(): TableObjects {
  return emptyObjects()
}
