<script setup lang="ts">
/**
 * 新建 / 编辑表结构。
 *
 * 一页只放字段是不够的 —— 一张表真正的内容，一半在列上，另一半挂在它周围的
 * 对象上：索引决定查询快不快，唯一 / 检查 / 外键决定什么数据能进来，
 * 规则和触发器决定写进来之后还会发生什么。这些以前只能手写 SQL，
 * 于是"建表"这件事在这套工具里只做了一半。
 *
 * ── 各页的形状 ──────────────────────────────────────────────────
 * 照 Navicat 的字段页/索引页来：一格一个属性。约束在 DDL 里只是"名字 + 一段定义"，
 * 但让人手打那段定义（`FOREIGN KEY (a) REFERENCES t(b) ON DELETE CASCADE`）
 * 既容易写错、也看不出哪里能填什么。所以约束体在界面上被拆成结构化几项
 * （字段选择弹层、参考表、ON DELETE 下拉…），改动时由 utils/tableParts 拼回
 * 库里那种规范写法 —— 存回去的还是同一段文本，主进程那条 DDL 路径一行没动。
 * 认不出来的写法（别人手写的怪语法）解析返回 null，那一行退回"直接改语句"，
 * 不会把人挡在门外。规则和触发器同理：有结构化表头，也可以直接改整条语句。
 *
 * 每家库支持的对象不同（MySQL 没有规则和排除约束，达梦没有触发器定义可读），
 * 不支持的页直接不出现 —— 给一个点了报错的标签，比不给更让人恼火。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import {
  Bottom,
  CirclePlus,
  CopyDocument,
  Delete,
  DocumentChecked,
  Key,
  Loading,
  Minus,
  Rank,
  Remove,
  Top
} from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import UiIcon from './UiIcon.vue'
import { useAppStore } from '../stores/app'
import type {
  ColumnDef,
  DbKind,
  DdlOp,
  TableConstraintDef,
  TableIndexDef,
  TableObjects,
  TableOptionsDef,
  TableSqlDef
} from '../../electron/types'
import { isMysqlLike } from '../../electron/types'
import { emptyTableObjects, planTableDdl } from '../utils/tablePlan'
import {
  buildConstraint,
  buildMyTrigger,
  buildRule,
  buildTrigger,
  emptyParts,
  FK_ACTIONS,
  MY_TRIGGER_EVENTS,
  MY_TRIGGER_TIMINGS,
  parseConstraint,
  parseMyTrigger,
  parseRule,
  parseTrigger,
  qi,
  splitList,
  unquoteIdent,
  type ConsParts,
  type ExcludeParts,
  type FkParts,
  type MyTriggerParts,
  type RuleParts,
  type TriggerParts
} from '../utils/tableParts'
import ColumnTypeSelect from './ColumnTypeSelect.vue'
import FieldPicker from './FieldPicker.vue'
import {
  arrayDims,
  defaultArgs,
  defaultColumnType,
  defaultTextType,
  geomParts,
  joinGeom,
  joinType,
  mergeTypeNames,
  splitType,
  stripArray,
  typeNotes,
  withArray
} from '../utils/columnTypes'

/* 行对象上挂的解析结果：认不出来时是 null，那一行退回"直接改语句" */
type ConsRow = TableConstraintDef & { cp?: ConsParts | null }
type RuleRow = TableSqlDef & { rp?: RuleParts | null }
/*
 * 触发器有两种结构：PG 系（时机 + 多事件 + 粒度 + 调函数）和 MySQL
 * （时机 + 单事件 + 直接写函数体）。同一行只会挂其中一个，另一个恒为 null，
 * 模板按 isMysql 分支渲染。
 */
type TriggerRow = TableSqlDef & { tp?: TriggerParts | null; mp?: MyTriggerParts | null }

/**
 * 拿连接 id 而不是 sessionId：设计器可能开着很久（一边看线上表一边加字段），
 * 期间连接掉了很正常。每次读列 / 提交 DDL 都经 `store.withSid` 现取会话。
 */
const props = defineProps<{
  modelValue: boolean
  kind: DbKind
  connId: string
  database?: string
  schema: string
  /** 有值 = 编辑这张表；不传 = 新建 */
  table?: string
  /** 异步提交回调：await 它的 Promise，loading 才能覆盖真正的执行（含排队）时长 */
  submit: (payload: { ops: DdlOp[]; name: string; isEdit: boolean }) => Promise<void>
}>()

const store = useAppStore()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  /** 请求关闭标签（×）——保存不关，失败要留着改 */
  close: []
}>()

const nameEl = ref<{ focus: () => void } | null>(null)

/* -------------------------------------------------------------- 标签页 */

type TabId =
  | 'fields'
  | 'indexes'
  | 'fks'
  | 'uniques'
  | 'checks'
  | 'excludes'
  | 'rules'
  | 'triggers'
  | 'options'
  | 'comment'
  | 'preview'

interface TabDef {
  id: TabId
  label: string
  /** 哪几种库有这一页 */
  kinds: DbKind[]
}

const PG_LIKE: DbKind[] = ['postgres', 'kingbase']
const ALL: DbKind[] = ['postgres', 'kingbase', 'mysql', 'mariadb', 'dm', 'mssql', 'oracle']

/**
 * 页序照抄 Navicat 的「设计表」窗口：
 * 字段 → 索引 → 外键 → 唯一 → 检查 → 排除 → 规则 → 触发器 → 选项 → 注释 → SQL 预览。
 *
 * 唯一 / 排除 / 规则 / 触发器在 Navicat 里没有单列（MySQL 的唯一靠索引页的勾，
 * 规则和触发器挂在表属性里），但这套工具里它们各自对应一类独立 DDL，
 * 合成一页反而不好写 —— 位置按 Navicat 的先后插进序列，高频的仍在最前。
 *
 * 「注释」是 Navicat 有而这里原来漏掉的一页：表注释是表的属性，不是"选项"，
 * 塞在选项页最下面谁都找不到。
 */
const TABS: TabDef[] = [
  { id: 'fields', label: '字段', kinds: ALL },
  { id: 'indexes', label: '索引', kinds: ALL },
  { id: 'fks', label: '外键', kinds: ALL },
  /*
   * 「唯一」只给 PG 系 / 达梦：那些库里唯一约束是独立对象，看不见就等于管不了。
   * MySQL 的唯一键就是一个唯一索引（SHOW INDEX 的 Non_unique=0），
   * Navicat 的 MySQL 表设计器也没有这一页 —— 唯一在「索引」页用那个勾表达。
   */
  /*
   * 唯一：PG / 达梦 / Oracle 的唯一是独立约束对象（Oracle 有 ALL_CONSTRAINTS 的 U 类型）。
   * MySQL 和 SQL Server 的唯一键本质都是唯一索引，Navicat 那两家也没有独立唯一页。
   */
  { id: 'uniques', label: '唯一', kinds: ['postgres', 'kingbase', 'dm', 'oracle'] },
  { id: 'checks', label: '检查', kinds: ALL },
  { id: 'excludes', label: '排除', kinds: PG_LIKE },
  { id: 'rules', label: '规则', kinds: PG_LIKE },
  { id: 'triggers', label: '触发器', kinds: [...PG_LIKE, 'mysql', 'mariadb', 'mssql', 'oracle'] },
  { id: 'options', label: '选项', kinds: ALL },
  { id: 'comment', label: '注释', kinds: ALL },
  { id: 'preview', label: 'SQL 预览', kinds: ALL }
]

const tabs = computed(() =>
  TABS.filter((t) => t.kinds.includes(props.kind)).map((t) =>
    t.id === 'uniques' && props.kind === 'oracle' ? { ...t, label: '唯一键' } : t
  )
)
/**
 * SQL 预览是标签序列里的普通一项（跟字段 / 外键 / 索引同列），不再是靠右的
 * 浮动工具按钮 —— 其他所有编辑器的 SQL 预览也都是普通标签，这里保持一致。
 * 页签仍分两段：结构的（字段…触发器）/ 表级的（选项、注释、SQL 预览），
 * 用一根 1px 竖线分开。
 */
const tab = ref<TabId>('fields')

/* ---------------------------------------------------------------- 状态 */

const tableName = ref('')
const columns = ref<ColumnDef[]>([])
const originalColumns = ref<ColumnDef[]>([])

const indexes = ref<TableIndexDef[]>([])
/** MySQL 索引页当前选中的行：底部那块只读信息（Collation / Cardinality）跟着它走 */
const selIdx = ref(0)
const curIdx = computed<TableIndexDef | null>(() => indexes.value[selIdx.value] ?? null)
/* 约束 / 规则 / 触发器：行上多挂一个解析结果（`cp` / `rp` / `tp`），
   body / sql 仍然是唯一真相，那几项只是界面用的投影 —— 见 utils/tableParts */
const constraints = ref<ConsRow[]>([])
const rules = ref<RuleRow[]>([])
const triggers = ref<TriggerRow[]>([])
/*
 * MySQL 触发器页的"选中行"：那一页是两段式（上表格 + 下 Definition），
 * 下面的框永远只编辑当前选中的那条。声明在这儿跟 selCol 同理 ——
 * 下面那个 immediate 的 watch 要写它。
 */
const selTrg = ref(0)
const curTrg = computed<TriggerRow | null>(() => triggers.value[selTrg.value] ?? null)
function removeTrigger(i: number): void {
  triggers.value.splice(i, 1)
  if (selTrg.value >= triggers.value.length) selTrg.value = Math.max(0, triggers.value.length - 1)
}

/**
 * 插入触发器（Navicat 工具条第二颗）：复制选中那条，插在它后面。
 *
 * 名字后面加 _copy —— 触发器名在一个库里唯一，复制过去不改名，
 * 保存时会被数据库以 "Trigger already exists" 顶回来。
 */
function insertTrigger(): void {
  const src = triggers.value[selTrg.value]
  if (!src) return
  const copy: TriggerRow = JSON.parse(JSON.stringify(src))
  copy.name = `${src.name}_copy`
  triggers.value.splice(selTrg.value + 1, 0, copy)
  selTrg.value += 1
}

/** 删除当前选中的触发器（工具条那颗「删除触发器」） */
function dropSelTrigger(): void {
  if (!triggers.value.length) return
  removeTrigger(selTrg.value)
}

/** 上下移：顺序就是保存时创建的顺序，MySQL 里同事件多条触发器的执行次序靠它 */
function moveTrigger(delta: number): void {
  const to = selTrg.value + delta
  if (to < 0 || to >= triggers.value.length) return
  const list = triggers.value
  const [row] = list.splice(selTrg.value, 1)
  list.splice(to, 0, row)
  selTrg.value = to
}
const options = ref<TableOptionsDef>({})
const comment = ref('')

/** 打开时读到的快照，保存时用来算差异 */
const originalObjects = ref<TableObjects>(emptyTableObjects())
/** 读不到某些对象时的说明（MySQL 5.7 没有检查约束视图之类） */
const note = ref('')

const loading = ref(false)
const saving = ref(false)

/*
 * 当前选中的字段行（字段页的"焦点"）。
 *
 * ⚠️ 必须跟其它状态一起声明在这里，**不能**挪到下面「行操作」那一段去：
 * 下面那个 `watch(props.modelValue, …, { immediate: true })` 是在 setup 里
 * 同步跑第一遍的，它要写 `selCol.value = 0`。之前这条声明被挪到了 watch
 * 之后，于是每次打开都抛 `Cannot access 'selCol' before initialization`，
 * 回调从那一行断掉 —— 表现就是「打开设计表什么都不读，一张空表」。
 */
const selCol = ref(0)

const isEdit = computed(() => !!props.table)

const isMysql = computed(() => isMysqlLike(props.kind))
/**
 * Oracle 表设计器按 Navicat 18 的版面走：列头是 名称/大小/比例/不为空，
 * 属性区是 默认/单位/不可见，选项页有那六项。这里集中放判断，
 * 免得模板里到处写 `props.kind === 'oracle'`。
 */
const isOracle = computed(() => props.kind === 'oracle')
/**
 * 自增四类库都要有：MySQL 是 AUTO_INCREMENT，达梦是 IDENTITY(1,1)，
 * PG / 金仓则是 SQL 标准的 `GENERATED … AS IDENTITY`（见 columnSql）。
 * Oracle 虽然 12c 起也有 IDENTITY，但 Navicat 的字段属性区不给这一格，
 * 对齐界面就不显示 —— 已有 identity 列仍由驱动读回，不会被误改。
 */
const hasAuto = computed(() => props.kind !== 'oracle')

/** 排序规则：PG / 金仓 / MySQL 都有 COLLATE 子句，达梦 / Oracle 没有 */
const supportsCollation = computed(() => props.kind !== 'dm' && props.kind !== 'oracle')
/** 数组维度是 PostgreSQL 的概念（`integer[]`），金仓同源 */
const supportsArray = computed(() => props.kind === 'postgres' || props.kind === 'kingbase')

/** Oracle「与递归并行」：空 = 不动；勾上后默认 PARALLEL 1，取消 = 不碰这一项 */
const parallelOn = computed({
  get: () => !!(options.value.parallel ?? ''),
  set: (on: boolean) => {
    options.value.parallel = on ? (options.value.parallel && options.value.parallel !== '0' ? options.value.parallel : '1') : ''
  }
})
const parallelN = computed({
  get: () => Number(options.value.parallel || 0),
  set: (n: number) => {
    options.value.parallel = String(Number.isFinite(n) ? Math.max(0, Math.min(128, n)) : 0)
  }
})

/** 属性区几个下拉的候选：从库里现读（读不到就留手输 / 离线清单，不影响保存） */
const collations = ref<string[]>([])
/**
 * 排序规则候选的 el-select-v2 形态（`{ value, label }`）。
 *
 * 为什么要换 v2：这个下拉在真实的 PG 上是 **1401 条**（pg_collation 里当前库编码
 * 可用的那些，外加 ICU 的）。原来的 `el-select` + `<el-option v-for>` 会把每一条都
 * 建成真实 DOM，而且字段页是 `v-if` 切换的 —— 每次打开表设计器、每次从别的页签
 * 切回「字段」，都要把这 1401 个节点重新建一遍（连同 Element 内部的 option 注册），
 * 主线程一口气卡几百毫秒，表现就是"打开新建表很卡、页签点了半天不动"。
 * v2 用虚拟列表，只渲染可视区那十来行，数据量再大也不参与页面构建。
 */
const collationOptions = computed(() => collations.value.map((c) => ({ value: c, label: c })))
/**
 * 当前库的默认排序规则。系统库的表/列字典里没有字符集信息时，用它兜底显示
 * （Navicat 就是这么做的）。只在展示层用 —— 不写回 c.collation，
 * 否则一保存就给本来「跟随表默认」的列硬加一句 COLLATE。
 */
const defaultCollation = ref('')
/**
 * 字段类型下拉的候选：数据库自己那份清单 + PG 语法别名。
 *
 * 先放一份离线清单让下拉立刻可用，随后被真读回来的那份**合并**（不是替换）——
 * 原来这里整体覆盖，导致读得到目录时反而比读不到时少了 `serial` 这一类：
 * 它们不是 `pg_type` 里的类型，只可能是语法层写法。合并规则见
 * `mergeTypeNames`：只补 PG / 金仓的别名，MySQL / 达梦的清单原样用。
 */
const typeNames = ref<string[]>(mergeTypeNames(props.kind, []))
/**
 * 用户自定义类型（PG 的 domain / enum / 复合 / 范围）。
 * Navicat 字段属性区有「虚拟类型」一格，就是把列声明成这些类型 ——
 * 选了非空值，写 DDL 时用它代替网格里的「类型」（见 db-manager 的 typeSql）。
 */
const customTypes = ref<string[]>([])
/**
 * 虚拟类型候选的 el-select-v2 形态。
 *
 * 和排序规则同一个坑，而且量更大：206 那台库有 **3244** 个 domain / enum / 复合 /
 * 范围类型。`el-select` + `el-option v-for` 等于每次进字段页都建 3244 个 DOM，
 * 这一条比排序规则的 1401 还重 —— 两项叠在一起就是"打开新建表卡、页签点不动"。
 * v2 只渲染可视区。
 */
const customTypeOptions = computed(() => customTypes.value.map((t) => ({ value: t, label: t })))
/** 别名右侧的说明：`varchar` → 同 character varying */
const typeHints = computed(() => typeNotes(props.kind))
/** 表的所有者候选（选项页那个下拉）。读不到就只留一个空框，不影响保存 */
const roleNames = ref<string[]>([])
/** 同上，虚拟列表形态 —— 角色多的库里这也能上百条 */
const roleOptions = computed(() => roleNames.value.map((n) => ({ value: n, label: n })))
let picksLoaded = false

async function loadPicks(): Promise<void> {
  if (picksLoaded) return
  picksLoaded = true
  try {
    const r = await store.withSid(props.connId, (sid) =>
      window.api.db.columnPicks(sid, props.database, props.schema)
    )
    collations.value = r.collations
    defaultCollation.value = r.defaultCollation ?? ''
    typeNames.value = mergeTypeNames(props.kind, r.columnTypes)
    // 用户自定义类型（domain / enum / 复合 / 范围）：字段属性区「虚拟类型」那格用
    customTypes.value = r.types ?? []
    // 所有者下拉：单独一次往返，读不到就空着（只影响选项页那个下拉）
    roleNames.value = await store
      .withSid(props.connId, (sid) => window.api.db.roles(sid))
      .then((list) => list.map((x) => x.name))
      .catch(() => [])
    // 几何子类型：库里认哪几种就用哪几种，读不到（没装 PostGIS）保留离线清单
    if (r.geomTypes?.length) geoTypes.value = r.geomTypes
    // SRID 只预置「本库在用的」+ 0，完整八千多行在选的时候远程搜
    geoSrids.value = asSridOptions(r.geomSrids ?? [])
  } catch {
    // 没有权限 / 驱动没实现：保持离线清单，几个下拉照样能敲值
  }
}

/** 默认值那一格的下拉建议：Navicat 也是给一串常用写法，不是自由输入到底 */
const DEFAULT_PICKS = [
  'NULL',
  'CURRENT_TIMESTAMP',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'now()',
  'true',
  'false',
  '0',
  "''"
]

function defaultPicks(q: string, cb: (rows: { value: string }[]) => void): void {
  const s = (q ?? '').trim().toLowerCase()
  cb(DEFAULT_PICKS.filter((v) => !s || v.toLowerCase().includes(s)).map((v) => ({ value: v })))
}

/**
 * 默认值输入框右侧那枚全局下拉箭头（--chevron）的点击处理。
 *
 * 和 ColumnTypeSelect 同理：el-autocomplete 默认没后缀也不认"点箭头展开"，
 * 全靠输入框 focus。箭头用 @mousedown.prevent 挡住默认行为，避免点一下把焦点
 * 从输入框挪走；再按焦点状态 focus() 或补派一次 focus 事件把候选叫出来。
 */
const defAutoEl = ref<HTMLElement | null>(null)
function openDefaultList(): void {
  const inp = defAutoEl.value?.querySelector('input')
  if (!inp) return
  if (document.activeElement === inp) inp.dispatchEvent(new FocusEvent('focus'))
  else inp.focus()
}

const isPg = computed(() => PG_LIKE.includes(props.kind))
/**
 * SQL Server / Oracle 的索引没有「方法」这一说（既不写 USING，也不分 BITMAP），
 * Navicat 原生也只列 名 / 字段 / 唯一 / 注释。给它们一条精简列，避免显示一个
 * 改了却不落库的 method 下拉。
 */
const isSimpleIdx = computed(() => props.kind === 'mssql' || props.kind === 'oracle')

/** 某一类约束（唯一 / 检查 / 外键 / 排除）在当前表单里的那几行 */
function consOf(kind: TableConstraintDef['kind']): ConsRow[] {
  return constraints.value.filter((c) => c.kind === kind)
}

/** 当前这一页对应哪类约束；不是约束页就是 null（工具条据此决定显示"添加"） */
const consKindOfTab = computed<TableConstraintDef['kind'] | null>(() => {
  switch (tab.value) {
    case 'fks':
      return 'foreignKey'
    case 'uniques':
      return 'unique'
    case 'checks':
      return 'check'
    case 'excludes':
      return 'exclude'
    default:
      return null
  }
})

/* ------------------------------ 约束 / 规则 / 触发器：结构化的那一层 */

const seedCons = (c: TableConstraintDef): ConsRow => ({
  ...c,
  cp: parseConstraint(c.kind, c.body)
})
const seedRule = (d: TableSqlDef): RuleRow => ({ ...d, rp: parseRule(d.sql)?.parts ?? null })
/**
 * 触发器读回来时按方言选解析器。
 *
 * 两套语法没有交集：PG 的句子必然带 `EXECUTE FUNCTION`，MySQL 的必然带
 * `FOR EACH ROW <body>`。用错解析器两条路都返回 null，界面就退化成
 * "这行认不出结构，直接改语句" —— 功能还在，但表头那几个控件全没了。
 */
const seedTrigger = (d: TableSqlDef): TriggerRow =>
  isMysql.value
    ? { ...d, tp: null, mp: parseMyTrigger(d.sql)?.parts ?? null }
    : { ...d, tp: parseTrigger(d.sql)?.parts ?? null, mp: null }

/** 界面上改完任何一格，立刻把 body 拼回去 —— 差异计算、DDL 看的都是它 */
function syncCons(r: ConsRow): void {
  if (r.cp) r.body = buildConstraint(r.cp, props.kind)
}
function syncRule(r: RuleRow): void {
  if (!r.rp || !r.name.trim()) return
  r.sql = buildRule(r.name.trim(), r.rp, tableFullName(), props.kind)
}
/** 规则的 TO / 触发器的 ON 都写这张表：表名改了要跟着改，所以每次现算 */
function tableFullName(): string {
  const t = tableName.value.trim() || props.table || ''
  /*
   * MySQL 这边一律带反引号，规则和上面 buildMyTrigger 一样：驱动拼读回来的
   * 定义时无条件加引号，这边要是"能不引就不引"，两边字符串永远不相等，
   * 差异计算就会认成"触发器被改了"。
   */
  if (isMysqlLike(props.kind)) {
    const bq = (s: string) => '`' + s.replace(/`/g, '``') + '`'
    const db = props.database || props.schema
    return (db ? bq(db) + '.' : '') + bq(t)
  }
  return (props.schema ? `${qi(props.schema, props.kind)}.` : '') + qi(t, props.kind)
}
function syncTrigger(t: TriggerRow): void {
  if (!t.name.trim()) return
  if (isMysql.value) {
    // 函数体空着时宁可留着原句：拼一句 `FOR EACH ROW` 结尾的 DDL，预览里
    // 看着像"有内容"，执行时才知道缺东西
    if (!t.mp || !t.mp.body.trim()) return
    t.sql = buildMyTrigger(t.name.trim(), t.mp, tableFullName(), props.kind)
    return
  }
  if (!t.tp) return
  t.sql = buildTrigger(t.name.trim(), t.tp, tableFullName(), props.kind)
}

/**
 * 新增一行约束。
 *
 * 定义留空而不是预填样例：样例里带着 `other`、`a`、`age` 这些不存在的名字，
 * 用户忘了改就直接保存，得到的是一条报错 —— 空着 + 占位提示，改不改由他决定。
 */
function addCons(kind: TableConstraintDef['kind']): void {
  const parts = emptyParts(kind)
  constraints.value.push({
    kind,
    name: '',
    body: buildConstraint(parts, props.kind),
    cp: parts
  })
  // 新行一出来，「参考模式 / 参考表」两个下拉就得有东西可点 —— 不然首屏是空的，
  // 用户以为这一格坏了。落回本模式，跟他接下来要选的大概率一致
  if (kind === 'foreignKey') void ensureRefTables(props.schema)
}

function removeCons(c: ConsRow): void {
  constraints.value = constraints.value.filter((x) => x !== c)
}

/* 模板里读结构化那几项：类型收窄一次，省得每个绑定都写一长串判断 */
const uniqCols = (r: ConsRow): string =>
  r.cp?.kind === 'unique' ? r.cp.u.cols.map(unquoteIdent).join(', ') : ''
const checkExpr = (r: ConsRow): string => (r.cp?.kind === 'check' ? r.cp.c.expr : '')
const fkOf = (r: ConsRow): FkParts | null => (r.cp?.kind === 'foreignKey' ? r.cp.f : null)
const exOf = (r: ConsRow): ExcludeParts | null => (r.cp?.kind === 'exclude' ? r.cp.x : null)

function setUniqueCols(r: ConsRow, v: string[]): void {
  if (r.cp?.kind !== 'unique') return
  r.cp.u.cols = v.map((x) => qi(x, props.kind))
  syncCons(r)
}
function setCheckExpr(r: ConsRow, v: string): void {
  if (r.cp?.kind !== 'check') return
  r.cp.c.expr = v
  syncCons(r)
}
/** MySQL 的「不强制」：勾 = NOT ENFORCED */
function checkNotEnforced(r: ConsRow): boolean {
  return r.cp?.kind === 'check' ? !!r.cp.c.notEnforced : false
}
function setCheckNotEnforced(r: ConsRow, on: boolean): void {
  if (r.cp?.kind !== 'check') return
  r.cp.c.notEnforced = on
  syncCons(r)
}
function setFk(r: ConsRow, patch: Partial<FkParts>): void {
  if (r.cp?.kind !== 'foreignKey') return
  Object.assign(r.cp.f, patch)
  syncCons(r)
}
function setEx(r: ConsRow, patch: Partial<ExcludeParts>): void {
  if (r.cp?.kind !== 'exclude') return
  Object.assign(r.cp.x, patch)
  syncCons(r)
}

/* ------------------------------------------------------------ 选择弹层 */

interface PickItem {
  value: string
  label?: string
  hint?: string
}

const picker = ref<{
  open: boolean
  title: string
  items: PickItem[]
  selected: string[]
  anchor: { x: number; y: number } | null
  filterable: boolean
  single: boolean
  apply: (v: string[]) => void
}>({
  open: false,
  title: '',
  items: [],
  selected: [],
  anchor: null,
  filterable: false,
  single: false,
  apply: () => {}
})

/** 贴着「字段格」弹出来：浮层左边缘跟字段格左边缘对齐（Navicat 的弹层规矩）。
 *  原来往左挪 210px，看着像从隔壁列长出来的；空间不够时由 FieldPicker 的
 *  clamp 往回拉，不会越出屏幕，所以这里直接给 box.left。 */
function openPicker(
  e: MouseEvent,
  cfg: {
    title: string
    items: PickItem[]
    selected: string[]
    filterable?: boolean
    single?: boolean
    apply: (v: string[]) => void
  },
/**
 * 触发元素快照。异步调用方（pickRefCols 要先 await 参考表字段）必须在 await
 * 之前把 e.currentTarget 存下来传进来 —— currentTarget 只在事件分发期间有效，
 * await 之后浏览器已把它置 null，不快照就会退回 fallback 弹到屏幕左上角。
 */
  triggerEl?: HTMLElement | null
): void {
  const trigger = triggerEl ?? (e.currentTarget as HTMLElement | null)
  /* 定位锚点必须是「整个字段格」，不是那枚触发按钮：索引页的 … 只是字段格右端
     一枚 20px 图标，拿它当锚点，320px 宽的弹层就飘到索引类型列上方去了（张萌
     指的正是这个）。唯一 / 外键页的按钮虽是铺满格子的 .pcell，但取格子更统一。
     .fcell / .pcellw 是这两种字段格的包裹层，取它们的 left 就跟输入框左边缘齐。 */
  const cell = trigger?.closest('.fcell, .pcellw') as HTMLElement | null
  const box = (cell ?? trigger)?.getBoundingClientRect()
  picker.value = {
    open: true,
    title: cfg.title,
    items: cfg.items,
    selected: cfg.selected,
    filterable: !!cfg.filterable,
    single: !!cfg.single,
    anchor: box
      ? { x: Math.round(box.left), y: Math.round(box.bottom + 4) }
      : { x: 240, y: 160 },
    apply: cfg.apply
  }
}

/** 本表的字段清单（丢空名） */
function colItems(): PickItem[] {
  return columns.value
    .filter((c) => c.name.trim())
    .map((c) => ({ value: c.name.trim(), label: c.name.trim(), hint: c.type }))
}

/** 索引的字段格：选择器只管纯列名，`lower(x)` 这类表达式原样留在末尾 */
function pickIndexCols(e: MouseEvent, r: TableIndexDef): void {
  const cur = splitList(r.columns ?? '')
  const plain = cur.filter((x) => /^[\w$"]+$/.test(x)).map(unquoteIdent)
  const extra = cur.filter((x) => !/^[\w$"]+$/.test(x))
  openPicker(e, {
    title: '选择索引字段（勾选顺序就是索引列序）',
    items: colItems(),
    selected: plain,
    apply: (v) => {
      r.columns = [...v, ...extra].join(', ')
    }
  })
}

function pickUniqueCols(e: MouseEvent, r: ConsRow): void {
  if (r.cp?.kind !== 'unique') return
  openPicker(e, {
    title: '选择唯一约束的字段',
    items: colItems(),
    selected: r.cp.u.cols.map(unquoteIdent),
    apply: (v) => setUniqueCols(r, v)
  })
}

function pickFkCols(e: MouseEvent, r: ConsRow): void {
  const f = fkOf(r)
  if (!f) return
  openPicker(e, {
    title: '选择本表的外键字段',
    items: colItems(),
    selected: f.cols.map(unquoteIdent),
    apply: (v) => setFk(r, { cols: v.map((x) => qi(x, props.kind)) })
  })
}

/*
 * ── 外键页的「参考模式 / 参考表」两格 ─────────────────────────────
 * 照 Navicat：这两格都是**下拉**，不是弹层里挑。原因很实在 ——
 * 选表之前得先定位到哪个模式，弹层里把模式和表摊在一起（原来那样），
 * 同名的表分不清是哪个模式下的，选完还得回头确认。
 * 候选按模式缓存：一张表挂十个外键、指向两个模式，没必要读十遍表清单。
 */
const schemaNames = ref<string[]>([])
const tablesOfSchema = ref<Record<string, PickItem[]>>({})

/**
 * 模式清单：一次就够，切库才变。
 *
 * MySQL 没有"模式"这一层，它那一格的候选是**库**（Navicat 的 MySQL 外键页
 * 也是这么列的：参考模式下拉里放的是同一个连接下的库名）——
 * 跨库外键在 MySQL 里是合法写法，界面上不列出来就等于看不见它指向哪个库。
 */
async function ensureSchemas(): Promise<void> {
  if (schemaNames.value.length) return
  try {
    const list = await store.withSid(props.connId, (sid) =>
      isMysqlLike(props.kind)
        ? window.api.db.databases(sid)
        : window.api.db.schemas(sid, props.database)
    )
    schemaNames.value = list.length ? list : [props.schema]
  } catch {
    // 读不到清单不拦人：下拉里留着当前那一项，仍然能选表
    schemaNames.value = [props.schema]
  }
}

/**
 * 「参考表」要读哪个库 / 模式下的表。
 *
 * MySQL 驱动的 tables(database, schema) 认 `database || schema`，
 * 跨库时必须把目标库塞进第一个参数 —— 否则永远只读到本表的那个库。
 */
const refDbArg = (sch: string): string | undefined => (isPg.value ? props.database : sch)

/** 某个模式（MySQL 是库）下的表 / 视图，喂给「参考表」下拉 */
async function ensureRefTables(schema: string): Promise<void> {
  const sch = schema || props.schema
  if (tablesOfSchema.value[sch]) return
  try {
    const list = await store.withSid(props.connId, (sid) =>
      window.api.db.tables(sid, refDbArg(sch), sch)
    )
    tablesOfSchema.value = {
      ...tablesOfSchema.value,
      [sch]: list
        .filter(
          (t) => !t.kind || t.kind === 'table' || t.kind === 'view' || t.kind === 'partitioned table'
        )
        .map((t) => ({ value: t.name, label: t.name, hint: t.kind }))
    }
  } catch (err) {
    tablesOfSchema.value = { ...tablesOfSchema.value, [sch]: [] }
    ElMessage.error('读表清单失败：' + (err as Error).message)
  }
}

/** 这一行实际指向的模式（空串 = 就是本表所在的模式） */
const fkSchemaOf = (c: ConsRow): string => fkOf(c)?.refSchema || props.schema
const fkTableOptions = (c: ConsRow): PickItem[] => tablesOfSchema.value[fkSchemaOf(c)] ?? []

/**
 * 换模式（MySQL 是换库）。
 * 原来那张表大概率不在新模式下了，连参考字段一起清掉 —— 留着只会拼出一条
 * 引用了不存在列的外键。
 *
 * 只有 PG 系在本模式时存空串：`pg_get_constraintdef` 本来就不写模式名，
 * 写进去等于凭空多一次变更。MySQL 反过来 —— 它的字典里外键始终带库名，
 * 这里抹掉反而会让读回来的语句和存下去的不是同一条。
 */
function setFkSchema(c: ConsRow, sch: string): void {
  setFk(c, { refSchema: isPg.value && sch === props.schema ? '' : sch, refTable: '', refCols: [] })
  void ensureRefTables(sch)
}

/** 换参考表：原来的参考字段一并作废 */
function setFkTable(c: ConsRow, name: string): void {
  setFk(c, { refTable: name, refCols: [] })
}

/* 进「外键」页才去读模式 / 表清单：多数时候只是看一眼字段页，
   不该为它多跑两条查询 */
watch(tab, (t) => {
  if (t !== 'fks') return
  void ensureSchemas()
  const schemas = new Set<string>([props.schema])
  for (const c of constraints.value) {
    const f = fkOf(c)
    if (f) schemas.add(f.refSchema || props.schema)
  }
  for (const s of schemas) void ensureRefTables(s)
})

/** 被引用表的字段清单：按「模式.表」缓存，换表才重新读 */
const refColCache = new Map<string, string[]>()
async function pickRefCols(e: MouseEvent, r: ConsRow): Promise<void> {
  /* 必须在任何 await 之前存元素引用：currentTarget 在 await 之后会被浏览器置 null */
  const triggerEl = e.currentTarget as HTMLElement | null
  const f = fkOf(r)
  if (!f) return
  if (!f.refTable.trim()) {
    ElMessage.info('先选参考表，再选参考字段')
    return
  }
  const schema = f.refSchema || props.schema
  const key = `${schema}.${f.refTable}`
  try {
    let cols = refColCache.get(key)
    if (!cols) {
      const list = await store.withSid(props.connId, (sid) =>
        window.api.db.columns(sid, refDbArg(schema), schema, f.refTable)
      )
      cols = list.map((c) => c.name)
      refColCache.set(key, cols)
    }
    openPicker(e, {
      title: `参考字段 · ${key}`,
      items: cols.map((n) => ({ value: n, label: n })),
      selected: f.refCols.map(unquoteIdent),
      apply: (v) => setFk(r, { refCols: v.map((x) => qi(x, props.kind)) })
    }, triggerEl)
  } catch (err) {
    ElMessage.error('读参考表的字段失败：' + (err as Error).message)
  }
}

/* 规则 / 触发器页头那几个下拉的候选 */
const RULE_EVENTS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE']
const TRIGGER_EVENTS = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
const TRIGGER_TIMINGS = ['BEFORE', 'AFTER', 'INSTEAD OF']

function setRule(d: RuleRow, patch: Partial<RuleParts>): void {
  if (!d.rp) return
  Object.assign(d.rp, patch)
  syncRule(d)
}
/** 直接改语句时反过来更新表头：写得出来什么，表头就显示什么 */
function onRuleSql(d: RuleRow, v: string): void {
  d.sql = v
  const p = parseRule(v)
  if (p) d.rp = p.parts
}

function setTrigger(d: TriggerRow, patch: Partial<TriggerParts>): void {
  if (!d.tp) return
  Object.assign(d.tp, patch)
  syncTrigger(d)
}
function toggleTriggerEvent(d: TriggerRow, ev: string, on: boolean | string | number): void {
  if (!d.tp) return
  const set = new Set(d.tp.events)
  if (on) set.add(ev)
  else set.delete(ev)
  // 按固定顺序排，勾选 / 取消不会让语句里的词序来回跳
  d.tp.events = TRIGGER_EVENTS.filter((e) => set.has(e))
  syncTrigger(d)
}
function onTriggerSql(d: TriggerRow, v: string): void {
  d.sql = v
  if (isMysql.value) {
    const p = parseMyTrigger(v)
    if (p) d.mp = p.parts
    return
  }
  const p = parseTrigger(v)
  if (p) d.tp = p.parts
}

/** MySQL 触发器：只改时机 / 事件 / 函数体三项 */
function setMyTrigger(d: TriggerRow, patch: Partial<MyTriggerParts>): void {
  if (!d.mp) return
  Object.assign(d.mp, patch)
  syncTrigger(d)
}

/** 各页在按钮 / 状态条上的名字 */
const CONS_NAME: Record<TableConstraintDef['kind'], string> = {
  unique: '唯一约束',
  check: '检查约束',
  foreignKey: '外键',
  exclude: '排除约束'
}

/** 各页底部那句说明：说清这一页填的是什么，不用再教人写 SQL */
const CONS_TIP: Record<TableConstraintDef['kind'], string> = {
  unique:
    '唯一约束要求这几列的组合不重复。NULL 不参与比较，所以带空值的行可以有多条；勾选顺序就是索引里的列序。',
  check: '检查约束是一段返回布尔值的表达式，比如 age >= 0；保存时原样交给数据库校验。',
  foreignKey:
    '外键把本表的字段指向另一张表的字段：参考模式 → 参考表 → 参考字段，两边的字段按顺序一一对应。删除 / 更新时做什么，决定父表那行被改时子表怎么办。',
  exclude:
    '排除约束：任意两行都不允许同时满足「列 WITH 运算符」，用来表达"同一时段同一房间只能有一场"。'
}

/* -------------------------------------------------------------- 打开时读 */

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return
    tab.value = 'fields'
    selCol.value = 0
    selTrg.value = 0
    selIdx.value = 0
    tableName.value = props.table ?? ''
    loading.value = true
    note.value = ''
    // 同一个设计器实例会在不同库 / 表之间复用，候选得跟着换
    picksLoaded = false
    typeNames.value = mergeTypeNames(props.kind, [])
    void loadPicks()
    try {
      if (props.table) {
        const [cols, objs] = await store.withSid(props.connId, async (sid) => {
          const c = await window.api.db.columns(sid, props.database, props.schema, props.table!)
          // 附属对象读不到不该连字段一起打不开：先列，再对象
          const o = await window.api.db
            .tableObjects(sid, props.database, props.schema, props.table!)
            .catch(() => ({ ...emptyTableObjects(), note: '读取索引 / 约束失败' }))
          return [c, o] as const
        })
        columns.value = cols.map((c) => ({
          name: c.name,
          type: c.dataType,
          nullable: c.nullable !== false,
          primaryKey: !!c.primaryKey,
          autoIncrement: !!c.autoIncrement,
          defaultValue: c.defaultValue ?? '',
          comment: c.comment ?? '',
          // 属性区那两项也要回填，否则"没读到"会被当成"用户清空了"，保存时丢配置
          collation: c.collation,
          virtualType: c.virtualType,
          // 生成列 / BINARY 同理：读不到就退化成普通列，一保存就把定义写没了
          generated: c.generated,
          generatedStored: c.generatedStored,
          binary: c.binary,
          // Oracle 的单位 / 不可见：不回填的后果是保存时把这两项悄悄抹掉
          unit: c.unit,
          invisible: c.invisible
        }))
        originalColumns.value = columns.value.map((c) => ({ ...c }))

        indexes.value = objs.indexes.map((i) => ({ ...i }))
        // 读回来的定义顺手解析成结构化几项；解析不了的挂 null，界面会退回改语句
        constraints.value = objs.constraints.map((c) => seedCons(c))
        rules.value = objs.rules.map((r) => seedRule(r))
        triggers.value = objs.triggers.map((t) => seedTrigger(t))
        options.value = { ...objs.options }
        comment.value = objs.comment ?? ''
        originalObjects.value = {
          // 快照只留 body / sql：它是差异计算的基准，不该被界面上的解析结果污染
          indexes: objs.indexes.map((i) => ({ ...i })),
          constraints: objs.constraints.map((c) => ({ kind: c.kind, name: c.name, body: c.body })),
          rules: objs.rules.map((r) => ({ name: r.name, sql: r.sql })),
          triggers: objs.triggers.map((t) => ({ name: t.name, sql: t.sql })),
          options: { ...objs.options },
          comment: objs.comment ?? ''
        }
        note.value = objs.note ?? ''
      } else {
        columns.value = [
          { name: 'id', type: defaultColumnType(props.kind), nullable: false, primaryKey: true }
        ]
        originalColumns.value = []
        indexes.value = []
        constraints.value = []
        rules.value = []
        triggers.value = []
        // Oracle 的选项全是"留空 = 不动"，别预填 MySQL 的引擎 / 字符集
        options.value = isOracle.value ? {} : { engine: 'InnoDB', charset: 'utf8mb4' }
        comment.value = ''
        originalObjects.value = emptyTableObjects()
      }
    } catch (err) {
      ElMessage.error('读取表结构失败：' + (err as Error).message)
    } finally {
      loading.value = false
      // 新建表时第一个该填的就是表名，别让人先去找光标。
      // nextTick 不够 —— 面板刚挂上时输入框还没就绪，focus 会落到空；等一拍再点光标
      if (!props.table) {
        await nextTick()
        setTimeout(() => nameEl.value?.focus(), 180)
      }
    }
  },
  // 标签模式下组件随标签挂载，modelValue 一直是 true，没有 false→true 的跳变
  { immediate: true }
)

/* ------------------------------------------------------------ 行操作 */

/**
 * 当前选中行的派生值：没有选中行时属性面板显示第一行，免得空着。
 * （`selCol` 本身声明在上面的「状态」段，watch immediate 要用它）
 */
const selColRef = computed<ColumnDef | null>(() => columns.value[selCol.value] ?? null)

/* ------------------------------------------------ 类型 / 长度 / 小数点 */
/*
 * 网格里「类型」是下拉，「长度」「小数点」是两格数字 —— 这是 Navicat 字段页的
 * 形态：改长度不用钻进 `varchar(64)` 的括号里挪数字。
 *
 * 但列的真相只有一个字符串（`ColumnDef.type`），所以这三格都是它的投影：
 * 显示时拆、改完立刻拼回去。这样 DDL 那一路（tablePlan / 主进程）一行都不用动，
 * 代价是这三格不能直接 v-model，得走 :model-value + @update。
 */
/*
 * 数组维度（PG）是类型串的后缀（`integer[]`），Navicat 把它单独放在属性区的
 * 「维度」里。所以这三格算的是**剥掉后缀**的那一段，拼回去时再把后缀接上 ——
 * 否则选一次类型，`integer[][]` 就被压成 `integer`，维度悄悄丢了。
 */
const tPart = (r: ColumnDef): { base: string; length: string; scale: string } => {
  const raw = stripArray(r.type)
  // 几何的括号里是子类型 + SRID，不是长度：类型列只显示 `geometry`，参数归属性区
  const g = geomParts(raw)
  if (g) return { base: g.base, length: '', scale: '' }
  return splitType(raw)
}

const dimsOf = (r: ColumnDef): number => arrayDims(r.type)

/**
 * SQL 标准的整数类型白名单 —— IDENTITY 只能挂在这些类型上。
 * 用白名单而不是 `includes('int')`：后者会把 `point`（几何）、`interval` 也认成整数。
 * 注意 `serial` 一族不在表里：它自带序列默认值，和 IDENTITY 是两条互斥的路，
 * 勾了自增又填 serial，PG 会报 "column ... cannot have both identity and default"。
 */
const IDENTITY_INT_RE = /^(smallint|int2|integer|int|int4|bigint|int8)$/i
const isIdentityInt = (r: ColumnDef): boolean => IDENTITY_INT_RE.test(tPart(r).base)

/**
 * 「自增」勾选框能不能勾。
 *
 * · PG / 金仓：必须整型 + 主键 —— IDENTITY 是自增主键的实现方式，
 *   用户的需求就是"整型主键选中后才能勾自增"；不设主键的 identity 列
 *   虽然 PG 允许建，但不是这次给的入口。
 * · 达梦：已有列不能改成标识列（必须删了重建），建表 / 加列时可以勾。
 * · MySQL：只要整型（AUTO_INCREMENT 还要求建索引，但那由主键列保证）。
 */
function autoDisabled(r: ColumnDef | null): boolean {
  if (!r) return true
  if (isPg.value) return !isIdentityInt(r) || !r.primaryKey
  if (props.kind === 'dm') return isEdit.value
  // Oracle 的 IDENTITY 列用 NUMBER（不含 "int"），SQL Server 用 int/bigint/smallint
  if (props.kind === 'oracle') return !/^(number|integer|int|numeric)/i.test(r.type.trim())
  return !r.type.toLowerCase().includes('int')
}

/** 自增勾选框上那句说明，随禁用原因变，别让人对着灰掉的框猜为什么 */
function autoHint(r: ColumnDef | null): string {
  if (!r) return ''
  if (isPg.value) {
    if (!isIdentityInt(r)) return 'IDENTITY 自增主键只能用整数类型'
    if (!r.primaryKey) return '先设为主键，才能勾 IDENTITY 自增'
    return '这一列用 IDENTITY 自动生成主键值'
  }
  if (props.kind === 'dm') {
    return isEdit.value ? '达梦不能把已有列改成标识列：要新建表或加列时设' : '这一列的值由数据库生成'
  }
  return !r.type.toLowerCase().includes('int') ? '只有整数列能自增' : '这一列的值由数据库生成'
}

/**
 * 括号里不是纯数字的类型（enum('a','b')、geometry(Point,4326)）没有"长度"可言，
 * 长度和小数点两格要锁掉 —— 否则随手填个 1 就拼出 `enum('a','b')(1)` 这种废语句。
 */
function hasArgs(r: ColumnDef): boolean {
  // 几何列同理：参数由属性区的「几何类型 / SRID」负责，长度格不能动
  if (geomParts(stripArray(r.type))) return false
  return !/[()]/.test(tPart(r).base)
}

/*
 * ---------------------------------------------------- 长度 / 小数点的默认显示
 *
 * Navicat 的字段页里这两格从来不留空：`int4` 写 32、`timestamptz` 写 6、
 * `json` 写 0。我们原来一律显示「—」，看起来就像"没读到"。差别就在这里。
 *
 * 要看清这几个数的性质：它们是**类型自身的固有值**，不是用户的设置 ——
 * `integer(32)` 这种写法 PG 直接报错，所以只显示、绝不进 DDL。
 * 真正常用且真的能写的（`varchar(255)`、`numeric(10,2)`、`timestamp(6)`）
 * 仍然照旧可改；只有那些"填了就是废语句"的类型才把格子锁上。
 */
const IMPLICIT_BITS: Record<string, string> = {
  tinyint: '8',
  int1: '8',
  smallint: '16',
  int2: '16',
  mediumint: '24',
  int3: '24',
  integer: '32',
  int: '32',
  int4: '32',
  bigint: '64',
  int8: '64',
  smallserial: '16',
  serial2: '16',
  serial: '32',
  serial4: '32',
  bigserial: '64',
  serial8: '64',
  /*
   * 浮点的这一格不是"位数"而是精度：Navicat 的 float4 写 24、float8 写 53
   * （实际是 IEEE 单/双精度的有效二进制位）。此前没列进来，`real` 落到末尾
   * 默认分支显示 0 —— 跟 Navicat 对不上。这个值只显示，绝不进 DDL：
   * `real(24)` / `float4(24)` 在 PG 里都是非法写法。
   */
  real: '24',
  float4: '24',
  'double precision': '53',
  float8: '53'
}

/** 真正可以带长度 / 精度参数的类型：这些长度格保持可编辑 */
/*
 * `float` 后面排除 4/8：`float4` / `float8` 是 PG 简写，不能跟括号参数；
 * MySQL 的 `float(10,2)` 仍然要能改，所以不能整段拿掉 `float`。
 */
const ARG_TYPES_RE =
  /^(character varying|varchar|varchar2|nvarchar|nvarchar2|character|char|bpchar|nchar|numeric|decimal|dec|number|bit|bit varying|varbit|timestamp|time|interval|binary|varbinary|float(?!4|8))/

/** 已知不带参数的类型：格子里只显示固有值，改也没意义 */
const NO_ARG_TYPES_RE =
  /^(tinyint|int1|smallint|int2|mediumint|int3|integer|int|int4|bigint|int8|smallserial|serial2|serial|serial4|bigserial|serial8|real|float4|float8|double precision|json|jsonb|text|citext|bytea|boolean|bool|date|uuid|xml|inet|cidr|macaddr|money|name|tsvector|tsquery|point|line|lseg|box|path|polygon|circle)/

/** 类型固有的一对（长度, 小数点）。返回空串 = 这个类型"不限"，那格继续显示 — */
function implicitArgs(base: string): [string, string] {
  const b = base.trim().toLowerCase()
  if (IMPLICIT_BITS[b]) return [IMPLICIT_BITS[b], '0']
  // 时间类：PG 不给精度时就是最大 6 位小数秒（Navicat 这一格也写 6）
  if (/^(timestamp|time|interval)/.test(b)) return ['6', '0']
  // 不限长度的那几个别编数字：`varchar` 不带括号就是不限，写成 255 是撒谎
  if (ARG_TYPES_RE.test(b)) return ['', '']
  // 其余（json / text / uuid / date / bool…）：没有长度这回事，Navicat 里是 0
  return ['0', '0']
}

/** 长度 / 小数点两格显示什么：自己填了参数就显示参数，没有就显示类型固有值 */
function argText(r: ColumnDef, which: 'length' | 'scale'): string {
  const p = tPart(r)
  const own = which === 'length' ? p.length : p.scale
  if (own !== '') return own
  // 有长度、没小数点（varchar(255)）：小数位就是 0，Navicat 这一格也写 0
  if (which === 'scale' && p.length !== '') return '0'
  const im = implicitArgs(p.base)
  return which === 'length' ? im[0] : im[1]
}

/** 这两格能不能改：几何 / enum 不能；整数、json 这类不带参数的类型也锁掉 */
function argEditable(r: ColumnDef): boolean {
  if (!hasArgs(r)) return false
  const b = tPart(r).base.trim().toLowerCase()
  if (ARG_TYPES_RE.test(b)) return true
  // 规则外的类型保持原样（可改），别因为没列举到就把人锁死
  return !NO_ARG_TYPES_RE.test(b)
}

/* ------------------------------------------------------------ 空间列（PostGIS） */

/**
 * 几何子类型的离线兜底。
 *
 * 只在读不到库里那份清单时用（没装 PostGIS、权限不够、驱动没实现）。
 * 正常情况下 `loadPicks` 拿回来的才是真候选 —— 那是把规范名丢给
 * `postgis_type_name` 一个个验过、再由 `geometry_columns` 补上实际出现过的写法，
 * 所以 PostGIS 已经废弃的 `CURVE` / `SURFACE` 之类会自己消失。
 */
const GEO_TYPES_FALLBACK = [
  'POINT',
  'MULTIPOINT',
  'LINESTRING',
  'MULTILINESTRING',
  'POLYGON',
  'MULTIPOLYGON',
  'GEOMETRYCOLLECTION',
  'CIRCULARSTRING',
  'COMPOUNDCURVE',
  'CURVEPOLYGON',
  'MULTICURVE',
  'MULTISURFACE',
  'TRIANGLE',
  'TIN',
  'POLYHEDRALSURFACE'
]

/** 当前可选的子类型：先给兜底清单，读到库里的那份就替换掉 */
const geoTypes = ref<string[]>(GEO_TYPES_FALLBACK.slice())

/**
 * SRID 候选。
 *
 * 打开时只放「本库已经在用的」那几个 + 0；`spatial_ref_sys` 八千多行、
 * 三百多 KB，一次全塞给 `<el-select>` 会卡，公网库还要好几秒才回。
 * 用户真去选的时候按关键字远程搜（`searchSrids`），一次 50 条。
 */
const geoSrids = ref<{ value: string; label: string }[]>([])
const sridLoading = ref(false)
/** 搜索序号：输入快时会连发几次，只认最后一次回来的那份 */
let sridSeq = 0

/** `4527 · CGCS2000 / 3-degree Gauss-Kruger zone 39`；取不到名字就只显示号码 */
function sridLabel(srid: string, name: string): string {
  return name ? `${srid} · ${name}` : srid
}

/** 整理成下拉选项，并且永远把「0 = 不限定坐标系」摆在最前 */
function asSridOptions(list: { srid: string; name: string }[]): { value: string; label: string }[] {
  const out = list.map((s) => ({ value: s.srid, label: sridLabel(s.srid, s.name) }))
  if (!out.some((o) => o.value === '0')) out.unshift({ value: '0', label: '0 · 不限定坐标系' })
  return out
}

/**
 * 按关键字搜坐标系。
 *
 * 空串不搜：让下拉保留「本库在用的」那几项，比把 102001 这种冷门号码
 * 按 srid 排序铺一屏有用。
 */
async function searchSrids(q: string): Promise<void> {
  const mine = ++sridSeq
  const t = (q ?? '').trim()
  if (!t) {
    sridLoading.value = false
    return
  }
  sridLoading.value = true
  try {
    const rows = await store.withSid(props.connId, (sid) =>
      window.api.db.geomSrids(sid, props.database, t, 50)
    )
    if (mine !== sridSeq) return
    const opts = rows.map((s) => ({ value: s.srid, label: sridLabel(s.srid, s.name) }))
    // 当前选中的那一项无论搜什么都留着，否则搜一下自己就"没选"了
    const cur = selGeo.value?.srid ?? ''
    const keep = geoSrids.value.find((o) => o.value === cur)
    geoSrids.value =
      keep && !opts.some((o) => o.value === keep.value) ? [keep, ...opts] : opts
  } catch {
    // 搜不到就留着原来的候选；这一格本来就允许直接输号码
  } finally {
    if (mine === sridSeq) sridLoading.value = false
  }
}

/**
 * 把当前值的名字补进候选。
 *
 * 下拉里只有 `4527` 三个字符时，用户没法确认这是不是自己要的那个坐标系；
 * 补一次查询就能显示成全名。查不到就只放号码，不挡着保存。
 */
async function ensureSridLabel(value: string): Promise<void> {
  const v = (value ?? '').trim()
  if (!v || v === '0' || geoSrids.value.some((o) => o.value === v)) return
  let opts: { value: string; label: string }[] = [{ value: v, label: v }]
  try {
    const rows = await store.withSid(props.connId, (sid) =>
      window.api.db.geomSrids(sid, props.database, v, 5)
    )
    const hit = rows.find((r) => r.srid === v)
    if (hit) opts = [{ value: hit.srid, label: sridLabel(hit.srid, hit.name) }]
  } catch {
    // 查不到名字不影响选值
  }
  geoSrids.value = [...opts, ...geoSrids.value.filter((o) => o.value !== v)]
}

/**
 * 选中这一列的几何参数；不是几何列返回 null。
 *
 * 只在 PG 系出现：只有 PostGIS 的 geometry 类型带「子类型 + SRID」这层参数，
 * MySQL 的 geometry 是个光名字，给它摆两个填了也没用的下拉只会误导。
 */
const selGeo = computed(() => {
  if (props.kind !== 'postgres' && props.kind !== 'kingbase') return null
  const r = selColRef.value
  return r ? geomParts(stripArray(r.type)) : null
})

/** 改子类型：SRID 原样保留，数组后缀也接回去 */
function setGeoSub(sub: string): void {
  const r = selColRef.value
  const g = r && geomParts(stripArray(r.type))
  if (!r || !g) return
  r.type = withArray(joinGeom(g.base, sub, g.srid), dimsOf(r))
}

/** 改 SRID：只留数字（PostGIS 的 srid 是整数，负值只有未知坐标系会用到） */
function setGeoSrid(v: string): void {
  const r = selColRef.value
  const g = r && geomParts(stripArray(r.type))
  if (!r || !g) return
  const n = (v ?? '').replace(/[^\d-]/g, '')
  r.type = withArray(joinGeom(g.base, g.sub, n), dimsOf(r))
}

/*
 * 换到另一列时把它的 SRID 名字补进候选：打开设计器只读了「本库在用的」，
 * 而这一列可能是从别处导进来的号码（4269、102001 这类），
 * 不补的话下拉里只有一串数字，看不出是哪个坐标系。
 */
watch(
  () => selGeo.value?.srid ?? '',
  (v) => void ensureSridLabel(v),
  { immediate: true }
)

/** 这一列挂了排序规则有没有意义：只有字符 / 文本类才有 */
function isTextual(r: ColumnDef): boolean {
  const b = tPart(r).base.toLowerCase()
  return /^(character varying|varchar|character|char|bpchar|text|citext|name|nvarchar|nchar|nvarchar2|clob|tinytext|mediumtext|longtext)$/.test(
    b
  )
}

/**
 * 这一列的字符集。
 *
 * MySQL 只有 `information_schema.columns.collation_name`，字符集是排序规则名的
 * 前一段（`utf8mb4_general_ci` → `utf8mb4`）。列上没写排序规则时它跟着表走，
 * 所以回落到表级选项里的 charset —— 显示的必须是"实际会用到的那个"，
 * 不然用户以为这列是 utf8mb4，实际上跟着库跑成了 latin1。
 */
function colCharset(c: ColumnDef): string {
  const coll = (c.collation ?? '').trim()
  if (coll && coll.includes('_')) return coll.split('_')[0]
  // 列级没写 → 表级选项；表级也没有（系统库表就是这种情况）→ 库默认排序规则推字符集
  const tableCharset = (options.value.charset ?? '').trim()
  if (tableCharset) return tableCharset
  if (defaultCollation.value.includes('_')) return defaultCollation.value.split('_')[0]
  return '跟随库默认'
}

/** 勾 / 取消 BINARY：和 COLLATE 互斥，勾上就把排序规则清掉 */
function setBinary(c: ColumnDef, on: boolean): void {
  c.binary = on || undefined
  if (on) c.collation = undefined
}

/** 排序规则在 PG 系下是「schema + collation」两段显示，Navicat 也是这么摆的 */
const collationSchema = computed(() => props.kind === 'postgres' || props.kind === 'kingbase')

/**
 * PG 的 `serial` 一族是"展开式"而不是类型名：`col serial` 在新建列时会被改写成
 * `integer` + 建序列 + `DEFAULT nextval(...)`，但 `ALTER COLUMN … TYPE serial`
 * 一定报 `type "serial" does not exist`（实测见 scripts/pg-alias-probe.cjs）。
 * 选中时不拦，只把这件事说清楚 —— 用户可能是故意先改类型、再自己调默认值。
 */
const PG_SERIAL_RE = /^(smallserial|serial|bigserial|serial[248])$/

/** 这一列在打开设计器时就已经存在（不是刚加的） */
function isExisting(r: ColumnDef): boolean {
  return originalColumns.value.some((o) => o.name === r.name)
}

function setBase(r: ColumnDef, base: string): void {
  const cur = tPart(r)
  const dims = dimsOf(r)
  if (PG_SERIAL_RE.test(base) && isExisting(r)) {
    ElMessage.warning(
      `${base} 只能用在新增列上：改已有列的类型会报 type "${base}" does not exist，已有列请用 identity 或先建序列`
    )
  }
  if (cur.base === base) {
    // 重新选了同一种类型：长度是用户自己填的，留着
    r.type = withArray(joinType(base, cur.length, cur.scale), dims)
    return
  }
  const [len, sc] = defaultArgs(props.kind, base).split(',')
  r.type = withArray(joinType(base, len ?? '', sc ?? ''), dims)
  // 类型从整数改成别的（或改成 serial 一族）：IDENTITY 失去前提，清掉勾选，
  // 否则 DDL 会拼出 `text GENERATED … AS IDENTITY` 这种建不出来的语句
  if (isPg.value && r.autoIncrement && !isIdentityInt(r)) r.autoIncrement = false
}

function setLen(r: ColumnDef, v: string): void {
  const cur = tPart(r)
  r.type = withArray(joinType(cur.base, v.replace(/\D/g, ''), cur.scale), dimsOf(r))
}

function setScale(r: ColumnDef, v: string): void {
  const cur = tPart(r)
  r.type = withArray(joinType(cur.base, cur.length, v.replace(/\D/g, '')), dimsOf(r))
}

/** 属性区的「维度」：只改后缀，类型 / 长度原样不动 */
function setDims(r: ColumnDef, v: number): void {
  // 手输的可能是负数 / 小数 / 非数字：夹到 0–6 层，PG 的数组维数上限也就是这个量级
  const n = Number.isFinite(v) ? Math.min(6, Math.max(0, Math.floor(v))) : 0
  r.type = withArray(r.type, n)
}

function clampSel(): void {
  if (!columns.value.length) {
    selCol.value = 0
    return
  }
  selCol.value = Math.max(0, Math.min(selCol.value, columns.value.length - 1))
}

function addColumn(): void {
  columns.value.push({ name: '', type: defaultTextType(props.kind), nullable: true })
  selCol.value = columns.value.length - 1
}

/** Navicat 工具条第二颗：复制当前字段的定义插到它后面，名字留空等用户填 */
function insertColumn(): void {
  const at = Math.min(selCol.value + 1, columns.value.length)
  const src = columns.value[selCol.value]
  columns.value.splice(at, 0, src ? { ...src, name: '' } : { name: '', type: defaultTextType(props.kind), nullable: true })
  selCol.value = at
}

/** Navicat 工具条的上下移：字段顺序就是建表时的列序，拖动之外的精确方式 */
function moveColumn(delta: number): void {
  const from = selCol.value
  const to = from + delta
  if (to < 0 || to >= columns.value.length) return
  const [c] = columns.value.splice(from, 1)
  columns.value.splice(to, 0, c)
  selCol.value = to
}

function removeColumn(i: number): void {
  columns.value.splice(i, 1)
  clampSel()
}

/** 工具条的"删除"：删当前选中的那一行 */
function delSelColumn(): void {
  removeColumn(selCol.value)
}

/* 字段行拖拽排序：照 Navicat 的行头拖整行，取代原来的上下箭头。
   手柄单独占一列（DRAG_HANDLE），只有从手柄上按下才会启动拖拽 —— 名字、
   类型那些格子是输入框，整行 draggable 会在选文字时误触发拖行。 */
const dragFrom = ref<number | null>(null)
const dragOver = ref<number | null>(null)

function onFieldDragStart(e: DragEvent, i: number): void {
  dragFrom.value = i
  selCol.value = i
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    // Firefox 没有 setData 就不发 dragover/drop，补一个占位值
    e.dataTransfer.setData('text/plain', String(i))
    // 拖整行的幽灵像，而不是那一小截手柄
    const row = (e.currentTarget as HTMLElement)?.closest?.('.grid.row') as HTMLElement | null
    if (row && e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(row, 24, 12)
  }
}

function onFieldDragOver(e: DragEvent, i: number): void {
  if (dragFrom.value === null) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dragOver.value = i
}

function onFieldDrop(e: DragEvent, i: number): void {
  e.preventDefault()
  const from = dragFrom.value
  dragFrom.value = null
  dragOver.value = null
  if (from === null || from === i) return
  const [row] = columns.value.splice(from, 1)
  columns.value.splice(i, 0, row)
  selCol.value = i
}

function onFieldDragEnd(): void {
  dragFrom.value = null
  dragOver.value = null
}

/**
 * 当前行的主键开关。
 *
 * 顺带把"不是 null"点亮：主键列本来就允许不了空值，留着可空的勾
 * 只会让人以为这里能松一点。
 */
function togglePk(): void {
  const r = selColRef.value
  if (!r) return
  r.primaryKey = !r.primaryKey
  if (r.primaryKey) r.nullable = false
  /*
   * PG / 金仓的 IDENTITY 是"自增主键"这套配置的一半：主键一取消，自增就不能
   * 再挂在那儿了 —— 留着的话界面上勾还在、autoIncrement 还是 true，可它已经
   * 不满足"整型主键"的前提，改别的字段保存时会拼出一条非主键的 identity 列。
   * 顺手清掉，也省得用户以为取消主键后自增还生效。
   */
  if (isPg.value && !r.primaryKey) r.autoIncrement = false
}

/** 点某一行的那把钥匙：先把焦点挪到这一行，再切主键 */
function pkOf(i: number): void {
  selCol.value = i
  togglePk()
}

/**
 * 勾 / 取消「虚拟」。
 *
 * 勾上：`generated` 从 undefined 变成空串 —— 这个区别很重要，空串表示
 * "是生成列但表达式还没填"（校验会拦下来），undefined 表示"普通列"。
 * 同时清掉默认值和自增，那两个属性和生成列互斥。
 * 取消：两个字段一起抹掉，回到普通列。
 */
function toggleVirtual(c: ColumnDef): void {
  if (c.generated === undefined) {
    c.generated = ''
    c.generatedStored = false
    c.defaultValue = ''
    c.autoIncrement = false
  } else {
    c.generated = undefined
    c.generatedStored = undefined
  }
}

function addIndex(): void {
  // 达梦没有 `USING btree` 这个写法，普通索引在下拉里就是「普通」（normal）
  const method = props.kind === 'dm' ? 'normal' : 'btree'
  indexes.value.push({ name: '', unique: false, method, columns: '' })
}

function removeIndex(i: number): void {
  indexes.value.splice(i, 1)
}

/**
 * 新增一条规则 / 触发器。
 *
 * 骨架里的表名直接用当前表名 —— 只留一个 `mytable` 占位，十个用户里有八个
 * 保存时忘了换；函数名只能留占位（本表可以没有任何函数，编不出来）。
 */
function addSqlDef(which: 'rules' | 'triggers'): void {
  const base = (tableName.value.trim() || 'my_table').replace(/[^\w$]/g, '_')
  if (which === 'rules') {
    // 名字先填上占位：规则 / 触发器的语句里必须有名字，空着连预览都是半句
    const name = `${base}_rule`
    const parts: RuleParts = { event: 'INSERT', instead: false, action: 'NOTHING' }
    rules.value.push({ name, sql: buildRule(name, parts, tableFullName(), props.kind), rp: parts })
  } else {
    const name = `${base}_trg`
    /*
     * MySQL 的触发器没有"调哪个函数"，函数体直接写在 FOR EACH ROW 后面，
     * 所以新行的体是空的 —— 让用户在 Definition 里写，别拿一句假语句占位
     * （`SET NEW.x = 1` 里那个列在这张表上大概率不存在，一保存就报错）。
     */
    if (isMysql.value) {
      const parts: MyTriggerParts = { timing: 'BEFORE', event: 'INSERT', body: '' }
      triggers.value.push({ name, sql: '', mp: parts, tp: null })
      // 新加的那条自动选中：下面的 Definition 框立刻能写，不用先去点它
      selTrg.value = triggers.value.length - 1
      return
    }
    const parts: TriggerParts = {
      timing: 'BEFORE',
      events: ['INSERT'],
      updateOf: '',
      level: 'ROW',
      when: '',
      fn: 'my_func()'
    }
    triggers.value.push({ name, sql: buildTrigger(name, parts, tableFullName(), props.kind), tp: parts })
  }
}

/* -------------------------------------------------------------- 提交 */

/** 清掉名字空着的行 —— 用户点了"添加"又不填，不该让整张表保存失败 */
function tidy(): void {
  columns.value = columns.value.filter((c) => c.name.trim())
  indexes.value = indexes.value.filter((i) => i.name.trim())
  constraints.value = constraints.value.filter((c) => c.name.trim())
  rules.value = rules.value.filter((r) => r.name.trim())
  triggers.value = triggers.value.filter((t) => t.name.trim())
}

function collectObjects(): TableObjects {
  // 名字空着的行一律不参与 —— 用户点了"添加"还没填，不该变成一句非法 DDL
  return {
    indexes: indexes.value
      .filter((i) => i.name.trim())
      .map((i) => ({ ...i, name: i.name.trim(), columns: i.columns.trim() })),
    // 只挑模型里有的三个字段：行对象上还挂着界面用的解析结果（cp / rp / tp），
    // 别让它跟着去主进程
    constraints: constraints.value
      .filter((c) => c.name.trim())
      .map((c) => ({ kind: c.kind, name: c.name.trim(), body: c.body.trim() })),
    rules: rules.value
      .filter((r) => r.name.trim())
      .map((r) => ({ name: r.name.trim(), sql: r.sql.trim() })),
    triggers: triggers.value
      .filter((t) => t.name.trim())
      // MySQL 那句 DDL 现拼：表名可能刚改过，而这条触发器的体一个字没动，
      // 用 t.sql 会把旧表名带上，挂到一张已经不存在的表上
      .map((t) => ({
        name: t.name.trim(),
        sql: (isMysql.value && t.mp
          ? buildMyTrigger(t.name.trim(), t.mp, tableFullName(), props.kind)
          : t.sql
        ).trim()
      })),
    options: { ...options.value },
    comment: comment.value
  }
}

function buildOps(): DdlOp[] {
  const ops = planTableDdl({
    kind: props.kind,
    database: props.database,
    schema: props.schema,
    name: tableName.value.trim(),
    columns: columns.value
      .filter((c) => c.name.trim())
      .map((c) => ({ ...c, name: c.name.trim() })),
    originalColumns: originalColumns.value,
    objects: collectObjects(),
    originalObjects: originalObjects.value
  })
  /*
   * 必须拍平成纯数据再往下走。
   *
   * `alter` 的 op 里带着 `prev`（改动前那一列的原始值，主进程靠它判断"只改了注释"），
   * 它和 `column` 都是 Vue 的响应式 Proxy。预览与保存都要把 op 通过 IPC 发给主进程，
   * 而 IPC 走的是结构化克隆 —— Proxy 克隆不过去，直接抛 `An object could not be cloned.`。
   * 表现就是：编辑已有表、改个字段长度，SQL 预览一句都不出（报这个错），
   * 点保存同样失败。JSON 一趟是最省事的深拷贝，字段全是原始类型，不会丢东西。
   */
  return JSON.parse(JSON.stringify(ops)) as DdlOp[]
}

function validate(): string {
  if (!tableName.value.trim()) return '表名不能为空'
  const cols = columns.value.filter((c) => c.name.trim())
  if (!cols.length) return '至少要有一个字段'
  /*
   * Oracle 没有 ALTER TABLE … 直接重排已有列的语法（12c 起只能新建表再迁数据）。
   * 工具条给了「上移 / 下移」（新建表时列序就是 CREATE 的顺序），但编辑已有表
   * 时点了它保存会毫无反应 —— 不如在保存前说清楚。
   * 只看两边**共有**列的相对顺序，增列 / 删列不会误报。
   */
  if (props.kind === 'oracle' && isEdit.value && originalColumns.value.length) {
    const before = originalColumns.value.map((c) => c.name.trim()).filter(Boolean)
    const after = cols.map((c) => c.name.trim())
    const keep = before.filter((n) => after.includes(n))
    const now = after.filter((n) => before.includes(n))
    if (keep.join('\u0001') !== now.join('\u0001')) {
      return 'Oracle 不能直接调整已有列的顺序；上移 / 下移只对新建表生效'
    }
  }
  const seen = new Set<string>()
  for (const c of cols) {
    const n = c.name.trim()
    if (seen.has(n)) return `字段名重复：${n}`
    seen.add(n)
    // 勾了「虚拟」却没写表达式：DDL 拼出来是 `GENERATED ALWAYS AS () VIRTUAL`，
    // 服务端只会回一句语法错，说不清是哪一列
    if (c.generated !== undefined && !c.generated.trim()) {
      return `字段「${n}」勾了虚拟（生成列），但表达式是空的 —— 在下面的属性区里填`
    }
  }
  const dup = (list: { name: string }[], what: string): string => {
    const s = new Set<string>()
    for (const x of list) {
      const n = x.name.trim()
      if (!n) continue
      if (s.has(n)) return `${what}名重复：${n}`
      s.add(n)
    }
    return ''
  }
  const same =
    dup(indexes.value, '索引') ||
    dup(constraints.value, '约束') ||
    dup(rules.value, '规则') ||
    dup(triggers.value, '触发器')
  if (same) return same

  /*
   * 结构化那几页别"半截"就发出去：`UNIQUE ()`、`FOREIGN KEY (a) REFERENCES (b)`
   * 这种语句数据库只会回一句语法错，还得回头找是哪一行 —— 在这儿先说清楚。
   */
  for (const c of constraints.value) {
    if (!c.name.trim() || !c.cp) continue
    if (c.cp.kind === 'unique' && !c.cp.u.cols.length) return `唯一约束「${c.name}」还没选字段`
    if (c.cp.kind === 'check' && !c.cp.c.expr.trim()) return `检查约束「${c.name}」的表达式是空的`
    if (c.cp.kind === 'exclude' && !c.cp.x.elements.trim()) return `排除约束「${c.name}」还没填元素`
    if (c.cp.kind === 'foreignKey') {
      const f = c.cp.f
      if (!f.cols.length) return `外键「${c.name}」还没选本表的字段`
      if (!f.refTable.trim()) return `外键「${c.name}」还没选参考表`
      if (!f.refCols.length) return `外键「${c.name}」还没选参考字段`
      if (f.cols.length !== f.refCols.length) {
        return `外键「${c.name}」两边字段数不一致（${f.cols.length} 对 ${f.refCols.length}）`
      }
    }
  }
  for (const i of indexes.value) {
    if (i.name.trim() && !i.columns.trim()) return `索引「${i.name}」还没填字段`
  }

  /*
   * 规则 / 触发器的名字要出现在定义里。
   *
   * 建的时候执行的是定义那段原文，删的时候按"名称"去 DROP —— 两者对不上，
   * 就会出现"改了个名，结果删不掉旧的、又多建一个"。
   */
  for (const d of rules.value) {
    const n = d.name.trim()
    if (n && !d.sql.toLowerCase().includes(n.toLowerCase())) {
      return `定义里找不到名称「${n}」，两处要写成一样的`
    }
  }
  for (const t of triggers.value) {
    const n = t.name.trim()
    if (!n) continue
    /*
     * MySQL 这条分支不走"名称要出现在定义里"的检查：那句 DDL 是界面按
     * 名字 + 时机 + 事件 + 体现在拼的，名字一定在里面。生成列反过来 ——
     * 体空着的时候 syncTrigger 会拒绝拼（不拼出半句 DDL），于是 sql 一直是
     * 空串，按老规则查会报"定义里找不到名称"，用户改半天才明白是体没写。
     */
    if (isMysql.value) {
      if (!t.mp?.body.trim()) return `触发器「${n}」的函数体是空的：在下面的定义框里写 FOR EACH ROW 之后的部分`
      continue
    }
    if (!t.sql.toLowerCase().includes(n.toLowerCase())) {
      return `定义里找不到名称「${n}」，两处要写成一样的`
    }
  }
  return ''
}

async function submit(): Promise<void> {
  const bad = validate()
  if (bad) {
    ElMessage.warning(bad)
    return
  }
  tidy()
  const ops = buildOps()
  if (!ops.length) {
    ElMessage.info('结构没有变化')
    return
  }
  saving.value = true
  try {
    // 关不关由调用方决定：执行失败时对话框得留着，让人改完再试。
    // 必须 await：主进程 DDL 是串行队列，前面有慢任务时这里会等很久，
    // loading 要一直挂到真正执行完，否则点完跟没反应一样。
    await props.submit({ ops, name: tableName.value.trim(), isEdit: isEdit.value })
  } finally {
    saving.value = false
  }
}

/* ------------------------------------------------------------ SQL 预览 */

const previewSql = ref('')
const previewError = ref('')
const previewing = ref(false)

/**
 * 预览走主进程的同一个 buildDdl —— 前端自己拼一份"看着差不多"的语句，
 * 预览里少了半句、保存时才报错，比不给预览更糟。
 */
async function refreshPreview(): Promise<void> {
  previewing.value = true
  previewError.value = ''
  try {
    /*
     * 先过一遍保存时的同一套校验。
     *
     * 预览如果比保存宽松，就会出现"预览里有个没有名字的列、点保存却过了"
     * 或者反过来 —— 两种都让人不知道该信哪一份。空行本来在保存时会被
     * 丢掉，这里也一起丢掉，别让 `` varchar(255) 出现在预览里。
     */
    const bad = validate()
    if (bad) {
      previewSql.value = ''
      previewError.value = bad
      return
    }
    const ops = buildOps()
    if (!ops.length) {
      previewSql.value = ''
      previewError.value = '结构还没有任何变化'
      return
    }
    const lines: string[] = []
    for (const op of ops) {
      const r = await store.withSid(props.connId, (sid) => window.api.db.ddlPreview(sid, op))
      if (r.error) {
        previewSql.value = lines.join('\n\n')
        previewError.value = r.error
        return
      }
      for (const s of r.sql) lines.push(s.trim().replace(/;+$/, '') + ';')
    }
    previewSql.value = lines.join('\n\n')
  } catch (err) {
    previewError.value = (err as Error).message
  } finally {
    previewing.value = false
  }
}

watch(tab, (t) => {
  if (t === 'preview') void refreshPreview()
})

// 停在预览页时改了任何东西（切到别的页改完再回来会重算，但有时用户一边看一边改）
watch(
  [tableName, columns, indexes, constraints, rules, triggers, options, comment],
  () => {
    if (tab.value === 'preview') void refreshPreview()
  },
  { deep: true }
)

/* ------------------------------------------------------------ 小工具 */

/**
 * 打开时把方法下拉的默认值修正成这个库认的那几个。
 *
 * 从库里读回来的索引方法可能是 `USING btree` / `USING btree,` 之类，
 * 也可能这个库根本不用方法（达梦）。不修正的话下拉会显示成空，
 * 用户以为"方法丢了"，实际是选项列表里没有那一项。
 */
watch(
  () => props.kind,
  (k) => {
    const ok =
      isMysqlLike(k)
        ? // 读回的 method 可能是类型（fulltext/spatial/vector）也可能是方法（btree/hash/rtree），
          // 六值全收，缺一个就会把已有索引归一成 btree，保存时悄悄改坏
          ['btree', 'hash', 'rtree', 'fulltext', 'spatial', 'vector']
        : k === 'dm'
          ? ['normal', 'bitmap']
          : ['btree', 'hash', 'gin', 'gist', 'brin', 'spgist']
    for (const i of indexes.value) {
      const m = (i.method ?? '').toLowerCase()
      i.method = ok.includes(m) ? m : ok[0]
    }
  }
)

/**
 * 索引方法：三家不是同一套，别把 PG 的 gin / brin 摆给 MySQL 和达梦看 ——
 * 下拉里选得到、语句里又发不出去，比不给选更糟。
 *
 * 达梦的「方法」在语法里不是 `USING xxx`，而是动词前面的 `BITMAP` 修饰，
 * 所以它的值是 `bitmap` / 空，由 indexSql 拼 `CREATE BITMAP INDEX`。
 */
const methodOptions = computed(() => {
  if (isMysql.value) {
    /*
     * FULLTEXT / SPATIAL 在 MySQL 里不是 `USING xxx`，而是动词
     * （`CREATE FULLTEXT INDEX …`）。读回来的 Index_type 也是这四个值，
     * 所以清单必须收全 —— 少一个，打开带全文索引的表时下拉会被归一成
     * btree，一保存就把全文索引重建成普通索引了。
     */
    return [
      { value: 'btree', label: 'BTREE' },
      { value: 'hash', label: 'HASH' },
      { value: 'fulltext', label: 'FULLTEXT' },
      { value: 'spatial', label: 'SPATIAL' }
    ]
  }
  if (props.kind === 'dm') {
    // 达梦的索引方法不是 `USING` 后缀，而是动词前面的 BITMAP（见 db-manager 的 indexSql）
    // 文案同样用英文原文，不翻译成中文，跟 Navicat 的显示口径一致
    return [
      { value: 'normal', label: 'NORMAL' },
      { value: 'bitmap', label: 'BITMAP' }
    ]
  }
  return [
    { value: 'btree', label: 'btree' },
    { value: 'hash', label: 'hash' },
    { value: 'gin', label: 'gin' },
    { value: 'gist', label: 'gist' },
    { value: 'brin', label: 'brin' },
    { value: 'spgist', label: 'spgist' }
  ]
})

/* --------------------------------------------------------------- MySQL 索引 */
/*
 * Navicat 的 MySQL 索引页把索引拆成两列：「索引类型」（普通 / 唯一 / 全文 / 空间）
 * 和「索引方法」（BTREE / HASH）。而 SHOW INDEX 只有一个 Index_type，
 * 普通索引读出来是 BTREE、唯一索引也是 BTREE（唯一性在 Non_unique 里）、
 * 全文索引是 FULLTEXT、空间索引是 SPATIAL。
 *
 * 所以这里不是新增字段，而是把 r.unique + r.method 投影成那两列：
 *   全文 / 空间 → 类型就是它自己，方法无意义（压灰）
 *   其余       → 类型看 unique，方法看 method
 * 反着改也一样：选「全文」就把 method 写成 fulltext 并清掉 unique，
 * 选回「普通 / 唯一」时把 method 归到 btree —— 不归位的话，
 * 一条全文索引改成「普通」会拼出 `CREATE INDEX … USING FULLTEXT`，PG 里没有这写法。
 */
/*
 * 两列的清单严格照 Navicat 的 MySQL/MariaDB 索引页：
 *   索引类型：FULLTEXT / NORMAL / SPATIAL / UNIQUE / VECTOR —— 五项，文案与顺序都按 Navicat
 *   索引方法：BTREE / HASH / RTREE —— 三项
 * VECTOR 是 MariaDB 11.7+ 的向量索引（HNSW），RTREE 是空间索引的底层方法。
 * 以前少了这两项，Navicat 能选 app 却选不到 —— 现在补齐，DDL 也跟着支持（见 indexSql）。
 * 显示文案一律用英文原文（不翻译成中文）：Navicat 上长什么样，这里就长什么样。
 */
/*
 * 选项文案一律用 Navicat 的英文原文，不翻译成中文 —— Navicat 上是什么就显示什么，
 * 包括顺序（FULLTEXT / NORMAL / SPATIAL / UNIQUE / VECTOR，按 Navicat 下拉里的排布）。
 * 只用 label 做展示，value 保持小写，DDL / 归一化仍按 value 走，不受显示语言影响。
 */
const MY_IDX_KINDS = [
  { value: 'fulltext', label: 'FULLTEXT' },
  { value: 'normal', label: 'NORMAL' },
  { value: 'spatial', label: 'SPATIAL' },
  { value: 'unique', label: 'UNIQUE' },
  { value: 'vector', label: 'VECTOR' }
]
const MY_IDX_METHODS = [
  { value: 'btree', label: 'BTREE' },
  { value: 'hash', label: 'HASH' },
  { value: 'rtree', label: 'RTREE' }
]

/** 这几种「索引类型」自带算法，没有 BTREE/HASH 可选，方法列压灰 */
const SELF_METHOD_KINDS = ['fulltext', 'spatial', 'vector']

function myIdxKind(r: TableIndexDef): string {
  const m = String(r.method || '').toLowerCase()
  if (SELF_METHOD_KINDS.includes(m)) return m
  return r.unique ? 'unique' : 'normal'
}

function myIdxMethod(r: TableIndexDef): string {
  const m = String(r.method || '').toLowerCase()
  // 全文 / 空间 / 向量索引没有 BTREE、HASH 之分。这里回空串让那格显示占位符，
  // 而不是硬塞一个 BTREE —— 压灰的格子里写着 BTREE 等于告诉用户"它是 B 树索引"
  if (SELF_METHOD_KINDS.includes(m)) return ''
  return m || 'btree'
}

function myMethodLocked(r: TableIndexDef): boolean {
  const m = String(r.method || '').toLowerCase()
  return SELF_METHOD_KINDS.includes(m)
}

function setMyIdxKind(r: TableIndexDef, k: string): void {
  if (SELF_METHOD_KINDS.includes(k)) {
    r.unique = false
    r.method = k
    return
  }
  r.unique = k === 'unique'
  // 原来可能是 fulltext / spatial / vector，改成普通或唯一时必须归位，
  // 否则 USING 后面会跟个非法方法。rtree 是合法方法，要留着。
  const m = String(r.method || '').toLowerCase()
  if (m !== 'btree' && m !== 'hash' && m !== 'rtree') r.method = 'btree'
}

/** 空表格里那行说明文字 */
const EMPTY_HINT: Record<TabId, string> = {
  fields: '这张表还没有字段',
  indexes: '没有额外索引。主键和唯一约束的索引分别列在「字段」「唯一」页',
  fks: '没有外键',
  uniques: '没有唯一约束',
  checks: '没有检查约束',
  excludes: '没有排除约束',
  rules: '没有规则',
  triggers: '没有触发器 —— 点上面工具条的「添加触发器」',
  options: '表级选项都是默认值',
  comment: '',
  preview: ''
}

const currentEmpty = computed<boolean>(() => {
  switch (tab.value) {
    case 'fields':
      return !columns.value.length
    case 'indexes':
      return !indexes.value.length
    case 'fks':
      return !consOf('foreignKey').length
    case 'uniques':
      return !consOf('unique').length
    case 'checks':
      return !consOf('check').length
    case 'excludes':
      return !consOf('exclude').length
    case 'rules':
      return !rules.value.length
    case 'triggers':
      return !triggers.value.length
    default:
      return false
  }
})

/** 状态条左端那句话 —— Navicat 那里写的是 `Number of Fields: 25`，只有计数 */
const countText = computed(() => {
  if (tab.value === 'fields') return `字段数: ${columns.value.length}`
  if (tab.value === 'indexes') return `索引数: ${indexes.value.length}`
  const k = consKindOfTab.value
  if (k) return `${CONS_NAME[k]}数: ${consOf(k).length}`
  return ''
})

/** 状态条右端：保存会做什么 */
const footNote = computed(() =>
  isEdit.value ? '保存只发送与打开时相比发生变化的部分' : '保存会按顺序执行建表和下列对象'
)

// 切标签时把内容滚回顶部，否则从很长的字段页切到短页面会看到一片空白
const bodyEl = ref<HTMLDivElement | null>(null)
watch(tab, async () => {
  await nextTick()
  bodyEl.value?.scrollTo({ top: 0 })
})
</script>

<template>
  <EditorFrame flush @close="emit('close')">
    <!--
      工具条：照 Navicat 的「设计表」窗口，落在内容区最上面，只放**动作**。
      表名不在这儿 —— 标签页上写着「QY_3329 @landrevive_qz.gis」，跟 Navicat
      把表名写在窗口标题上是一个道理：这一行留给按钮，宽度全给网格。
      只有新建表时才临时出现一个表名输入框，因为那时还没有名字。
    -->
    <template #bar>
      <div class="tb">
      <button class="tbtn save" :disabled="saving" title="校验并执行差异语句" @click="submit">
        <el-icon :class="{ 'thbd-spin': saving }"><Loading v-if="saving" /><DocumentChecked v-else /></el-icon>
        <span>{{ saving ? '保存中…' : '保存' }}</span>
      </button>

      <template v-if="tab === 'fields'">
        <span class="tsep" />
        <button class="tbtn add" title="在末尾添加一个字段" @click="addColumn">
          <el-icon><CirclePlus /></el-icon><span>添加字段</span>
        </button>
        <button
          v-if="isOracle"
          class="tbtn"
          :disabled="!selColRef"
          title="复制选中字段的定义，插在它后面"
          @click="insertColumn"
        >
          <el-icon><CopyDocument /></el-icon><span>插入字段</span>
        </button>
        <button
          class="tbtn drop"
          :disabled="!columns.length"
          title="删除选中的字段"
          @click="delSelColumn"
        >
          <el-icon><Remove /></el-icon><span>删除字段</span>
        </button>
        <button
          class="tbtn"
          :disabled="!selColRef"
          :class="{ on: !!selColRef?.primaryKey }"
          :title="selColRef?.primaryKey ? '取消选中字段的主键' : '把选中字段设为主键'"
          @click="togglePk"
        >
          <el-icon><Key /></el-icon><span>主键</span>
        </button>
        <template v-if="isOracle">
          <button class="tbtn" :disabled="selCol <= 0" title="把选中字段上移一行" @click="moveColumn(-1)">
            <el-icon><Top /></el-icon><span>上移</span>
          </button>
          <button
            class="tbtn"
            :disabled="selCol >= columns.length - 1"
            title="把选中字段下移一行"
            @click="moveColumn(1)"
          >
            <el-icon><Bottom /></el-icon><span>下移</span>
          </button>
        </template>
      </template>

      <template v-else-if="tab === 'indexes'">
        <span class="tsep" />
        <button class="tbtn add" @click="addIndex">
          <el-icon><CirclePlus /></el-icon><span>添加索引</span>
        </button>
      </template>

      <template v-else-if="consKindOfTab">
        <span class="tsep" />
        <button class="tbtn add" @click="addCons(consKindOfTab)">
          <el-icon><CirclePlus /></el-icon><span>添加{{ CONS_NAME[consKindOfTab] }}</span>
        </button>
      </template>

      <template v-else-if="tab === 'rules' || tab === 'triggers'">
        <span class="tsep" />
        <button class="tbtn add" @click="addSqlDef(tab === 'rules' ? 'rules' : 'triggers')">
          <el-icon><CirclePlus /></el-icon>
          <span>添加{{ tab === 'rules' ? '规则' : '触发器' }}</span>
        </button>
        <!--
          Navicat 的触发器页工具条是「添加 / 插入 / 删除 / 上移 / 下移」五个：
          插入 = 复制当前这条插在它后面，删除和上下移都作用在选中的那一行上。
        -->
        <template v-if="tab === 'triggers'">
          <button class="tbtn" :disabled="!curTrg" title="复制选中的触发器插到它后面" @click="insertTrigger">
            <el-icon><CopyDocument /></el-icon><span>插入触发器</span>
          </button>
          <button class="tbtn drop" :disabled="!curTrg" title="删除选中的触发器" @click="dropSelTrigger">
            <el-icon><Remove /></el-icon><span>删除触发器</span>
          </button>
          <button class="tbtn ico" :disabled="selTrg <= 0" title="上移" @click="moveTrigger(-1)">
            <el-icon><Top /></el-icon>
          </button>
          <button class="tbtn ico" :disabled="selTrg >= triggers.length - 1" title="下移" @click="moveTrigger(1)">
            <el-icon><Bottom /></el-icon>
          </button>
        </template>
      </template>

      <span class="sp" />

      <!-- 新建：表名还没着落，标题里写不了，就在这儿给一格。
           这块贴着关闭按钮放（.tb 吃满工具条余量），表名是新建时唯一要想的东西，
           放在视线终点比挤在按钮堆里好找。 -->
      <template v-if="!isEdit">
        <span class="lb">表名</span>
        <el-input
          ref="nameEl"
          v-model="tableName"
          class="nm"
          size="small"
          placeholder="新表名"
          maxlength="63"
        />
      </template>

      </div>
    </template>

    <!-- 页签在工具条下方、紧贴网格 —— Navicat 的设计表窗口就是这个次序：
         工具条 → 页签 → 网格 → 字段属性 → 状态条。
         页签本身走全局 .nv-tabs / .nv-tab：一条底线 + 当前项 2px 强调色，
         十来个页签并排时靠"字重 + 线上亮段"定位，条带不铺底色。 -->
    <div class="nv-tabs flush">
      <button
        v-for="t in tabs"
        :key="t.id"
        class="nv-tab"
        :class="{ on: tab === t.id }"
        @click="tab = t.id"
      >
        {{ t.label }}
      </button>
    </div>

    <!-- loading 时给一句话：一进来是一张空网格，光转个圈看不出在等什么。
         背景用不透明的面板色，而不是全局那个半透明遮罩 —— 网格里这会儿只有
         一列表头和"这张表还没有字段"的占位，透出来只会和"正在读取"互相打脸。 -->
    <div
      v-loading="loading"
      element-loading-text="正在读取表结构…"
      element-loading-background="var(--bg-panel)"
      ref="bodyEl"
      class="body"
    >
      <p v-if="note" class="note">{{ note }}</p>

      <!-- ---------------------------------------------------------- 字段 -->
      <template v-if="tab === 'fields'">
        <!-- 列照 Navicat 一字不差地排：名 / 类型 / 长度 / 小数点 / 不是 null / 键 / 注释。
             没有行头窄条（Navicat 也没有，选中就整行变色），
             也没有「默认值」「自增」两列 —— 那两项在 Navicat 里属于底部属性区，
             摊进网格会把七列挤成九列，宽度一紧所有文字都变成省略号。 -->
        <div class="grid g-fld head" :class="{ my: isMysql }">
          <span class="grip-head c" />
          <span>{{ isOracle ? '名称' : '名' }}</span>
          <span>类型</span>
          <span class="c">{{ isOracle ? '大小' : '长度' }}</span>
          <span class="c">{{ isOracle ? '比例' : '小数点' }}</span>
          <span class="c">{{ isOracle ? '不为空' : '不是 null' }}</span>
          <!-- Navicat 的 MySQL 字段页在「不是 null」和「键」之间还有一列 Virtual。
               PG 没有生成列这个概念，那一格不出现。 -->
          <span v-if="isMysql" class="c">虚拟</span>
          <span class="c">键</span>
          <span>注释</span>
        </div>
        <div
          v-for="(r, i) in columns"
          :key="i"
          class="grid g-fld row"
          :class="{
            sel: i === selCol,
            my: isMysql,
            dragging: dragFrom === i,
            'drop-before': dragFrom !== null && dragFrom !== i && dragOver === i
          }"
          @click="selCol = i"
          @dragover="onFieldDragOver($event, i)"
          @drop="onFieldDrop($event, i)"
          @dragend="onFieldDragEnd"
        >
          <span
            class="grip"
            draggable="true"
            title="拖动调整字段顺序"
            @mousedown="selCol = i"
            @dragstart="onFieldDragStart($event, i)"
          >
            <el-icon><Rank /></el-icon>
          </span>
          <el-input v-model="r.name" size="small" placeholder="列名" />
          <!-- 类型只出基名（character varying），参数交给右边两格 ——
               这是把 `character varying(64)` 拆开显示的关键，
               DDL 里拼回去的还是整串。候选来自数据库，不做分组 / 翻译。 -->
          <ColumnTypeSelect
            :model-value="tPart(r).base"
            :options="typeNames"
            :notes="typeHints"
            :kind="kind"
            @update:model-value="setBase(r, $event)"
          />
          <!-- 长度 / 小数点：填了参数显示参数，没填显示类型固有值（照 Navicat），
               不带参数的类型这两格锁掉 —— `integer(32)` 这种根本建不出来 -->
          <el-input
            :model-value="argText(r, 'length')"
            size="small"
            class="num"
            :disabled="!argEditable(r)"
            placeholder="—"
            @update:model-value="setLen(r, $event)"
          />
          <el-input
            :model-value="argText(r, 'scale')"
            size="small"
            class="num"
            :disabled="!argEditable(r)"
            placeholder="—"
            @update:model-value="setScale(r, $event)"
          />
          <el-checkbox
            :model-value="!r.nullable"
            :disabled="!!r.primaryKey"
            class="c"
            @update:model-value="r.nullable = !$event"
            @click.stop
          />
          <!--
            虚拟列 = MySQL 的生成列。勾上之后这一列不存值，值由表达式算出来，
            属性区随之多出「表达式」和「存储方式」两格。
            勾上时顺手清掉默认值和自增：MySQL 里生成列带 DEFAULT 会直接报
            "This column cannot have a default value"，留着就是个必然失败的保存。
          -->
          <el-checkbox
            v-if="isMysql"
            :model-value="r.generated !== undefined"
            class="c"
            :title="
              r.generated !== undefined
                ? '这一列是生成列：值由表达式算出来，不落库'
                : '点一下声明成生成列（值由表达式算，不写 DEFAULT、不能自增）'
            "
            @update:model-value="toggleVirtual(r)"
            @click.stop
          />
          <!-- 主键随时可点：编辑已有表时保存会翻译成 DROP CONSTRAINT / ADD PRIMARY KEY
               （见 tablePlan 的 diffPrimaryKey）。Navicat 在这一列只给主键行画金色钥匙，
               其余留白 —— 这里也一样，非主键行那把钥匙平时不显形，鼠标扫到才浮出来。 -->
          <button
            class="pk"
            :class="{ on: r.primaryKey }"
            :title="r.primaryKey ? '取消主键' : '点一下设为主键'"
            @click.stop="pkOf(i)"
          >
            <el-icon><Key /></el-icon>
          </button>
          <el-input v-model="r.comment" size="small" />
        </div>
        <!-- 读表结构期间不要喊"还没有字段"：那一刻字段正在路上，
             和遮罩上的"正在读取表结构…"并排出现，等于自己打自己的脸 -->
        <p v-if="!columns.length && !loading" class="empty">
          这张表还没有字段 —— 点上面工具条的「添加字段」
        </p>
      </template>

      <!-- ---------------------------------------------------------- 索引 -->
      <template v-else-if="tab === 'indexes'">
        <!-- 列顺序照 Navicat 原生截图，逐列对齐（scripts/shots 里那张 PG 索引页）：
             PG / 金仓：Name / Fields / Index method / Unique / Concurrently / Comment
                      → 名 / 字段 / 索引方法 / 唯一 / 并发 / 注释（六列，除此之外没有别的）
             MySQL    ：Name / Fields / Index Type / Index method / Comment
                      → 名 / 字段 / 索引类型 / 索引方法 / 注释（Index Type 是普通/唯一/
                        全文/空间，Index method 才是 BTREE/HASH）
             达梦     ：无 Concurrently 列（数据库不支持），其余同 PG。
             「条件 WHERE」在 Navicat 的 PG 索引页里不是网格的一列 —— 它在选中索引
             后的下方属性区。之前我照代码注释自作主张塞进网格，是错的，已挪下去。 -->
        <div
          class="grid g-idx head"
          :class="{ wide: !isPg && !isMysql && !isSimpleIdx, my: isMysql, simple: isSimpleIdx }"
        >
          <span>名</span>
          <span>字段</span>
          <span v-if="!isSimpleIdx">{{ isPg ? '索引方法' : '索引类型' }}</span>
          <template v-if="isMysql">
            <span>索引方法</span>
            <span>注释</span>
          </template>
          <template v-else>
            <span class="c">唯一</span>
            <span v-if="isPg" class="c" title="CONCURRENTLY：建索引时不锁表">并发</span>
            <span>注释</span>
          </template>
          <span />
        </div>
        <div
          v-for="(r, i) in indexes"
          :key="i"
          class="grid g-idx"
          :class="{
            wide: !isPg && !isMysql && !isSimpleIdx,
            my: isMysql,
            simple: isSimpleIdx,
            sel: isMysql && i === selIdx
          }"
          @click="selIdx = i"
        >
          <el-input v-model="r.name" size="small" placeholder="idx_表_列" />
          <div class="fcell">
            <el-input v-model="r.columns" size="small" placeholder="col1, lower(col2)" />
            <button class="dots" title="从字段清单里挑（勾选顺序＝索引列序）" @click="pickIndexCols($event, r)">
              <UiIcon name="ellipsis" />
            </button>
          </div>
          <template v-if="isMysql">
            <el-select
              :model-value="myIdxKind(r)"
              size="small"
              class="mini"
              @update:model-value="setMyIdxKind(r, $event)"
            >
              <el-option v-for="k in MY_IDX_KINDS" :key="k.value" :label="k.label" :value="k.value" />
            </el-select>
            <el-select
              :model-value="myIdxMethod(r)"
              size="small"
              class="mini"
              placeholder="—"
              :disabled="myMethodLocked(r)"
              :title="
                myMethodLocked(r)
                  ? 'FULLTEXT / SPATIAL / VECTOR 用自带算法，没有 BTREE / HASH / RTREE 可选'
                  : 'BTREE / HASH / RTREE'
              "
              @update:model-value="r.method = $event"
            >
              <el-option v-for="m in MY_IDX_METHODS" :key="m.value" :label="m.label" :value="m.value" />
            </el-select>
            <el-input v-model="r.comment" size="small" placeholder="注释" />
          </template>
          <template v-else>
            <el-select v-if="!isSimpleIdx" v-model="r.method" size="small" class="mini">
              <el-option v-for="m in methodOptions" :key="m.value" :label="m.label" :value="m.value" />
            </el-select>
            <el-checkbox v-model="r.unique" class="c" />
            <el-checkbox
              v-if="isPg"
              v-model="r.concurrent"
              class="c"
              title="CONCURRENTLY：不锁表建索引（不能在事务块里执行）"
              @click.stop
            />
            <el-input v-model="r.comment" size="small" placeholder="注释" />
          </template>
          <button class="del" title="删除这个索引" @click="removeIndex(i)">
            <el-icon><Delete /></el-icon>
          </button>
        </div>
        <!-- Navicat 索引页底部那块属性区：选中一条索引才显示。
             MySQL 是只读的 Collation / Cardinality；
             PG / 金仓是「条件」编辑框 —— 部分索引的 WHERE 放这儿，不在网格里 -->
        <div v-if="isMysql && curIdx" class="idx-info">
          <span class="kl">Collation:</span>
          <span class="vl">{{ curIdx.collation || '—' }}</span>
          <span class="kl">Cardinality:</span>
          <span class="vl">{{ curIdx.cardinality || '—' }}</span>
        </div>
        <div v-if="isPg && curIdx" class="idx-prop">
          <span class="kl">条件（WHERE）:</span>
          <el-input
            v-model="curIdx.where"
            size="small"
            class="vl"
            placeholder="留空 = 全表索引；填 status = 'active' = 部分索引"
          />
          <span class="hint">只对这个索引生效</span>
        </div>
        <p v-if="isMysql" class="tip">
          「索引类型」选普通 / 唯一 / 全文 / 空间，「索引方法」再选 BTREE 或 HASH。
          唯一键就是索引类型为「唯一」的索引 —— 所以 MySQL 没有单独的「唯一」页。
          点右边的 <code>…</code> 从字段清单里挑，勾选顺序就是索引里的列序。
        </p>
        <p v-else class="tip">
          「字段」里可以直接写表达式（<code>lower(email)</code>）；点右边的 <code>…</code>
          从字段清单里挑，勾选顺序就是索引里的列序。部分索引的
          <code>WHERE</code> 条件填在选中索引后下方「条件」框里，留空即全表索引。
        </p>
      </template>

      <!-- ---------------------------------------------------------- 唯一 -->
      <template v-else-if="tab === 'uniques'">
        <div class="grid g-uniq head">
          <span>名</span>
          <span>字段</span>
          <span />
        </div>
        <template v-for="(c, i) in consOf('unique')" :key="i">
          <div v-if="c.cp" class="grid g-uniq">
            <el-input v-model="c.name" size="small" placeholder="uniq_表_列" />
            <!-- 字段格照 Navicat 的做法：文字和「…」贴在一起，整块可点。
                 原来那套"文字贴左 + 方框三点甩到列尾"在一列 800px 宽的地方
                 像两个不相干的东西，和左边检查页的输入框也不是一个长相。 -->
            <div class="pcellw">
              <button
                type="button"
                class="pcell"
                title="点一下选字段（勾选顺序＝约束里的列序）"
                @click="pickUniqueCols($event, c)"
              >
                <span class="pcv" :class="{ empty: !uniqCols(c) }">
                  {{ uniqCols(c) || '选择字段' }}
                </span>
                <span class="pca"><UiIcon name="ellipsis" /></span>
              </button>
            </div>
            <button class="del" title="删除这个唯一约束" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <div v-else class="rawrow">
            <span class="rawnote">这条约束认不出结构，直接改语句</span>
            <el-input v-model="c.body" size="small" spellcheck="false" />
            <button class="del" title="删除这个唯一约束" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
        </template>
        <p class="tip">{{ CONS_TIP.unique }}</p>
      </template>

      <!-- ---------------------------------------------------------- 检查 -->
      <template v-else-if="tab === 'checks'">
        <!-- 列序照 Navicat 的检查页：名 / 检查 / 不强制。
             「不强制」是 MySQL 8.0.16 的 NOT ENFORCED（写进字典但不校验），
             PG 系那一套叫 NOT VALID（只管存量行），两家不能混用，所以只给 MySQL 出这一列。 -->
        <div class="grid g-chk head" :class="{ my: isMysql }">
          <span>名</span>
          <span>检查</span>
          <span v-if="isMysql" class="c" title="勾上 = NOT ENFORCED，只记进字典、不真的校验">不强制</span>
          <span />
        </div>
        <template v-for="(c, i) in consOf('check')" :key="i">
          <div v-if="c.cp" class="grid g-chk" :class="{ my: isMysql }">
            <el-input v-model="c.name" size="small" placeholder="chk_表_条件" />
            <el-input
              :model-value="checkExpr(c)"
              size="small"
              spellcheck="false"
              placeholder="age >= 0"
              @update:model-value="setCheckExpr(c, $event)"
            />
            <el-checkbox
              v-if="isMysql"
              class="c"
              :model-value="checkNotEnforced(c)"
              title="勾上 = 这条检查只写进字典，插入时不做校验"
              @update:model-value="setCheckNotEnforced(c, !!$event)"
            />
            <button class="del" title="删除这个检查约束" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <div v-else class="rawrow">
            <span class="rawnote">这条约束认不出结构，直接改语句</span>
            <el-input v-model="c.body" size="small" spellcheck="false" />
            <button class="del" title="删除这个检查约束" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
        </template>
        <p class="tip">{{ CONS_TIP.check }}</p>
      </template>

      <!-- ---------------------------------------------------------- 外键 -->
      <template v-else-if="tab === 'fks'">
        <!-- 列序照 Navicat 的外键页：名 / 字段 / 参考模式 / 参考表 / 参考字段 / 删除时 / 更新时。
             「参考模式」PG 是 schema、MySQL 是库 —— 两边都要有：少了它，
             跨模式（跨库）的外键在界面上只剩一个光秃秃的表名，
             看不出指的是哪一层里的同名表。 -->
        <div class="grid g-fk head">
          <span>名</span>
          <span>字段</span>
          <span>参考模式</span>
          <span>参考表</span>
          <span>参考字段</span>
          <!-- 这两列保持左对齐（不加 .c）：下面 el-select 的文字也是左对齐，
               表头若居中反而对不上 NO ACTION 的起点。竖线对齐现在由 .c 的
               修复统一保证，不再靠"表头这一列别用 .c"逐处规避。 -->
          <span>删除时</span>
          <span>更新时</span>
          <span />
        </div>
        <template v-for="(c, i) in consOf('foreignKey')" :key="i">
          <div v-if="c.cp && fkOf(c)" class="grid g-fk">
            <el-input v-model="c.name" size="small" placeholder="fk_表_列" />
            <div class="pcellw">
              <button
                type="button"
                class="pcell"
                title="点一下选本表的字段（勾选顺序＝外键里的列序）"
                @click="pickFkCols($event, c)"
              >
                <span class="pcv" :class="{ empty: !fkOf(c)!.cols.length }">
                  {{ fkOf(c)!.cols.map(unquoteIdent).join(', ') || '选择字段' }}
                </span>
                <span class="pca"><UiIcon name="ellipsis" /></span>
              </button>
            </div>
            <el-select
              :model-value="fkSchemaOf(c)"
              size="small"
              placeholder="模式"
              @update:model-value="setFkSchema(c, $event)"
            >
              <el-option v-for="s in schemaNames" :key="s" :label="s" :value="s" />
            </el-select>
            <!-- 参考表：下拉 + 可输入。列表里没有的表（比如刚建的、权限看不见的）
                 还能手打 —— 否则这条路就彻底堵死了 -->
            <el-select
              :model-value="fkOf(c)!.refTable"
              size="small"
              placeholder="选表"
              filterable
              allow-create
              default-first-option
              @update:model-value="setFkTable(c, $event)"
            >
              <el-option
                v-for="t in fkTableOptions(c)"
                :key="t.value"
                :label="t.label || t.value"
                :value="t.value"
              />
            </el-select>
            <div class="pcellw">
              <button
                type="button"
                class="pcell"
                title="点一下选参考表里的字段（勾选顺序要和外键字段一一对应）"
                @click="pickRefCols($event, c)"
              >
                <span class="pcv" :class="{ empty: !fkOf(c)!.refCols.length }">
                  {{ fkOf(c)!.refCols.map(unquoteIdent).join(', ') || '选择字段' }}
                </span>
                <span class="pca"><UiIcon name="ellipsis" /></span>
              </button>
            </div>
            <el-select
              :model-value="fkOf(c)!.onDelete"
              size="small"
              @update:model-value="setFk(c, { onDelete: $event })"
            >
              <el-option v-for="a in FK_ACTIONS" :key="a" :label="a" :value="a" />
            </el-select>
            <el-select
              :model-value="fkOf(c)!.onUpdate"
              size="small"
              @update:model-value="setFk(c, { onUpdate: $event })"
            >
              <el-option v-for="a in FK_ACTIONS" :key="a" :label="a" :value="a" />
            </el-select>
            <button class="del" title="删除这个外键" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <div v-else class="rawrow">
            <span class="rawnote">这条外键认不出结构，直接改语句</span>
            <el-input v-model="c.body" size="small" spellcheck="false" />
            <button class="del" title="删除这个外键" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
        </template>
        <p class="tip">{{ CONS_TIP.foreignKey }}</p>
      </template>

      <!-- ---------------------------------------------------------- 排除 -->
      <template v-else-if="tab === 'excludes'">
        <div class="grid g-exc head">
          <span>名</span>
          <span>索引类型</span>
          <span>元素</span>
          <span>条件（WHERE）</span>
          <span />
        </div>
        <template v-for="(c, i) in consOf('exclude')" :key="i">
          <div v-if="c.cp && exOf(c)" class="grid g-exc">
            <el-input v-model="c.name" size="small" placeholder="exc_表_约束" />
            <el-select
              :model-value="exOf(c)!.method"
              size="small"
              class="mini"
              @update:model-value="setEx(c, { method: $event })"
            >
              <el-option v-for="m in methodOptions" :key="m.value" :label="m.label" :value="m.value" />
            </el-select>
            <el-input
              :model-value="exOf(c)!.elements"
              size="small"
              spellcheck="false"
              placeholder="room WITH =, during WITH &&"
              @update:model-value="setEx(c, { elements: $event })"
            />
            <el-input
              :model-value="exOf(c)!.where"
              size="small"
              spellcheck="false"
              placeholder="可选"
              @update:model-value="setEx(c, { where: $event })"
            />
            <button class="del" title="删除这个排除约束" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <div v-else class="rawrow">
            <span class="rawnote">这条排除约束认不出结构，直接改语句</span>
            <el-input v-model="c.body" size="small" spellcheck="false" />
            <button class="del" title="删除这个排除约束" @click="removeCons(c)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
        </template>
        <p class="tip">{{ CONS_TIP.exclude }}</p>
      </template>

      <!-- ---------------------------------------------------------- 规则 -->
      <template v-else-if="tab === 'rules'">
        <div v-for="(d, i) in rules" :key="i" class="sqlcard">
          <div class="sqlcard-head">
            <el-input v-model="d.name" size="small" class="nm" placeholder="规则名" @update:model-value="syncRule(d)" />
            <template v-if="d.rp">
              <span class="cl">事件</span>
              <el-select
                :model-value="d.rp.event"
                size="small"
                class="mini"
                @update:model-value="setRule(d, { event: $event })"
              >
                <el-option v-for="e in RULE_EVENTS" :key="e" :label="e" :value="e" />
              </el-select>
              <label class="cbx">
                <input
                  type="checkbox"
                  :checked="d.rp.instead"
                  @change="setRule(d, { instead: ($event.target as HTMLInputElement).checked })"
                />
                DO INSTEAD
              </label>
            </template>
            <span class="sp" />
            <button class="del" title="删除这条规则" @click="rules.splice(i, 1)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <p v-if="!d.rp" class="rawhint">这条规则的写法认不出结构，直接在下面改语句。</p>
          <el-input
            :model-value="d.sql"
            type="textarea"
            :rows="3"
            spellcheck="false"
            class="mono"
            placeholder="DO 后面那一段：NOTHING / INSERT … / NOTIFY …"
            @update:model-value="onRuleSql(d, $event)"
          />
        </div>
        <p class="tip">
          规则是 PG 自己的"在 INSERT / UPDATE 之前或之后做点别的"机制，和触发器不同，它不需要函数。
          「DO INSTEAD」不勾就是 ALSO（原操作照做，再多做一件事）。
        </p>
      </template>

      <!-- ---------------------------------------------------------- 触发器 -->
      <template v-else-if="tab === 'triggers'">
        <!--
          MySQL 照 Navicat 摆两段式：上面一张表（名 / 触发 / 插入 / 更新 / 删除），
          下面一个大的 Definition 框编辑选中的那一条。

          为什么不是一行一卡片：MySQL 的触发器的函数体动辄五行十行的 BEGIN…END，
          摊在行里会把这张表撑成一条竖井，一屏只看得到一条。上面扫一遍全表的
          事件绑定，下面专心写体，跟 Navicat 里的操作节奏一致。
        -->
        <template v-if="isMysql">
          <div class="grid g-mtrg head">
            <span>名称</span>
            <span class="c">触发</span>
            <span class="c">插入</span>
            <span class="c">更新</span>
            <span class="c">删除</span>
          </div>
          <div
            v-for="(d, i) in triggers"
            :key="i"
            class="grid g-mtrg row"
            :class="{ sel: i === selTrg }"
            @click="selTrg = i"
          >
            <el-input v-model="d.name" size="small" placeholder="触发器名" @update:model-value="syncTrigger(d)" />
            <el-select
              :model-value="d.mp?.timing ?? 'BEFORE'"
              size="small"
              class="mini c"
              @click.stop
              @update:model-value="setMyTrigger(d, { timing: $event })"
            >
              <el-option v-for="t in MY_TRIGGER_TIMINGS" :key="t" :label="t" :value="t" />
            </el-select>
            <!--
              三列是互斥的：MySQL 一条触发器只能挂一个事件。做成三个复选框的样子
              是照 Navicat，但点第二个不是"再勾一个"，是把事件改成它 —— 想同时
              管插入和更新，得建两条触发器（MySQL 本来就这么要求）。
            -->
            <el-checkbox
              v-for="ev in MY_TRIGGER_EVENTS"
              :key="ev"
              :model-value="d.mp?.event === ev"
              class="c ev"
              :title="`这条触发器在 ${ev} 时执行`"
              @click.stop
              @update:model-value="setMyTrigger(d, { event: ev })"
            />
          </div>
          <template v-if="curTrg">
            <div class="defb">
              <div class="defb-head">
                <span class="kl">定义</span>
              </div>
              <!--
                这里只写 FOR EACH ROW 之后那一段。整句的其余部分（CREATE TRIGGER /
                名 / 时机 / 事件 / ON 表）都归上面那张表管，两边各写一半才不会
                出现"表里改了时机、框里的语句还是旧的"这种事。
              -->
              <el-input
                :model-value="curTrg.mp?.body ?? ''"
                type="textarea"
                :rows="8"
                spellcheck="false"
                class="mono"
                placeholder="FOR EACH ROW 之后的部分，例如：&#10;BEGIN&#10;  SET NEW.updated_at = NOW();&#10;END"
                @update:model-value="setMyTrigger(curTrg, { body: $event })"
              />
            </div>
          </template>
        </template>

        <template v-else>
        <div v-for="(d, i) in triggers" :key="i" class="sqlcard">
          <div class="sqlcard-head">
            <el-input v-model="d.name" size="small" class="nm" placeholder="触发器名" @update:model-value="syncTrigger(d)" />
            <template v-if="d.tp">
              <span class="cl">时机</span>
              <el-select
                :model-value="d.tp.timing"
                size="small"
                class="mini"
                @update:model-value="setTrigger(d, { timing: $event })"
              >
                <el-option v-for="t in TRIGGER_TIMINGS" :key="t" :label="t" :value="t" />
              </el-select>
              <span class="cl">FOR EACH</span>
              <el-select
                :model-value="d.tp.level"
                size="small"
                class="mini"
                @update:model-value="setTrigger(d, { level: $event })"
              >
                <el-option label="ROW" value="ROW" />
                <el-option label="STATEMENT" value="STATEMENT" />
              </el-select>
            </template>
            <span class="sp" />
            <button class="del" title="删除这个触发器" @click="triggers.splice(i, 1)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <div v-if="d.tp" class="sqlcard-evs">
            <span class="cl">事件</span>
            <el-checkbox
              v-for="e in TRIGGER_EVENTS"
              :key="e"
              :model-value="d.tp.events.includes(e)"
              size="small"
              @update:model-value="toggleTriggerEvent(d, e, $event)"
            >
              {{ e }}
            </el-checkbox>
            <span class="cl">UPDATE OF</span>
            <el-input
              :model-value="d.tp.updateOf"
              size="small"
              class="of"
              placeholder="留空 = 任意列"
              @update:model-value="setTrigger(d, { updateOf: $event })"
            />
          </div>
          <p v-if="!d.tp" class="rawhint">这条触发器的写法认不出结构，直接在下面改语句。</p>
          <el-input
            :model-value="d.sql"
            type="textarea"
            :rows="3"
            spellcheck="false"
            class="mono"
            placeholder="完整语句：CREATE TRIGGER … EXECUTE FUNCTION …"
            @update:model-value="onTriggerSql(d, $event)"
          />
        </div>
        <p class="tip">
          触发器 = 时机（BEFORE / AFTER / INSTEAD OF）+ 事件（可多选）+ 粒度（ROW / STATEMENT）+
          一个已经存在的函数。<code>UPDATE OF 列</code> 只在 UPDATE 时需要，用来限定改哪几列才触发。
        </p>
        </template>
        <p v-if="isMysql" class="tip">
          MySQL 的触发器 = 时机（BEFORE / AFTER）+ <b>一个</b>事件 + 一段函数体。
          一条触发器只能挂一个事件，要同时管插入和更新就建两条；粒度固定是 FOR EACH ROW，
          没有语句级触发器，也不调用函数 —— 函数体直接写在 <code>FOR EACH ROW</code> 后面，
          多句时用 <code>BEGIN … END</code> 包起来（里面的分号会原样发过去，不需要改 delimiter）。
          新行的体先空着，填完再点保存。
        </p>
      </template>

      <!-- ---------------------------------------------------------- 选项 -->
      <template v-else-if="tab === 'options'">
        <!--
          Oracle 的六项照 Navicat「选项」页：表空间 / 日志 / 压缩 / 缓存 /
          行移动 / 与递归并行，逐项落到 DDL（见主进程 oracleOptionBits）。
          留空表示不动 —— 不要给已有表擅自填一组"默认值"。
        -->
        <template v-if="isOracle">
          <div class="form-row">
            <span class="lb">表空间</span>
            <el-input v-model="options.tablespace" size="small" class="pin" placeholder="留空 = 不动" />
          </div>
          <div class="form-row">
            <span class="lb">日志</span>
            <el-select v-model="options.logging" size="small" class="pin" clearable placeholder="不改">
              <el-option label="LOGGING" value="LOGGING" />
              <el-option label="NOLOGGING" value="NOLOGGING" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">压缩</span>
            <el-select v-model="options.compress" size="small" class="pin" clearable placeholder="不改">
              <el-option label="COMPRESS" value="COMPRESS" />
              <el-option label="COMPRESS FOR OLTP" value="COMPRESS FOR OLTP" />
              <el-option label="NOCOMPRESS" value="NOCOMPRESS" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">缓存</span>
            <el-select v-model="options.cache" size="small" class="pin" clearable placeholder="不改">
              <el-option label="CACHE" value="CACHE" />
              <el-option label="NOCACHE" value="NOCACHE" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">行移动</span>
            <el-select v-model="options.rowMovement" size="small" class="pin" clearable placeholder="不改">
              <el-option label="ENABLE ROW MOVEMENT" value="ENABLE ROW MOVEMENT" />
              <el-option label="DISABLE ROW MOVEMENT" value="DISABLE ROW MOVEMENT" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">与递归并行</span>
            <span class="par-wrap">
              <el-checkbox v-model="parallelOn" />
              <el-input-number
                v-model="parallelN"
                :min="0"
                :max="128"
                :controls="false"
                size="small"
                class="par-num"
                :disabled="!parallelOn"
              />
            </span>
          </div>
          <p class="tip">
            这是 <code>ALTER TABLE</code> 的表级属性：建表时接在建表语句尾部，改表时逐项发
            <code>ALTER TABLE …</code>。留空 / 不勾选表示不动，不会把库里现有配置改写掉。
          </p>
        </template>
        <!-- SQL Server 的表级选项不属于 CREATE/ALTER TABLE 里的普通子句，
             如实说明，不摆一排改了不落库的假控件。 -->
        <template v-else-if="isSimpleIdx">
          <div class="opt-note">
            <p>
              {{ props.kind === 'mssql' ? 'SQL Server' : 'Oracle' }} 的表存储选项
              <template v-if="props.kind === 'mssql'">（文件组、文本/图像存储、数据压缩）</template>
              <template v-else>（表空间、段、PCTFREE、初始/next 区大小）</template>
              不属于建表语句，需在数据库的存储管理工具中设置。
            </p>
            <p>字段、索引、约束、注释等可用上面的页签正常编辑并保存。</p>
          </div>
        </template>
        <template v-else-if="!isMysql">
          <div class="form-row">
            <span class="lb">未记录</span>
            <el-checkbox v-model="options.unlogged">
              UNLOGGED（不写 WAL，大批导入快，崩溃会丢数据）
            </el-checkbox>
          </div>
          <div class="form-row">
            <span class="lb">所有者</span>
            <el-select-v2
              v-model="options.owner"
              size="small"
              class="pin"
              filterable
              clearable
              :options="roleOptions"
              placeholder="留空 = 不改变"
            />
          </div>
          <div class="form-row">
            <span class="lb">表空间</span>
            <el-input v-model="options.tablespace" size="small" class="pin" placeholder="留空 = 库默认" />
          </div>
          <div class="form-row">
            <span class="lb">填充因子</span>
            <el-input
              v-model="options.fillFactor"
              size="small"
              class="pin"
              placeholder="10–100，留空 = 默认 100"
            />
          </div>
          <div class="form-row">
            <span class="lb">存储参数</span>
            <el-input
              v-model="options.storage"
              size="small"
              class="pin"
              placeholder="autovacuum_enabled=false, toast.autovacuum_enabled=false"
            />
          </div>
          <p class="tip">
            「存储参数」填的是 <code>WITH ( … )</code> 括号里的内容，逗号分隔；填充因子单独一格，
            保存时并进同一句 <code>WITH (fillfactor=…)</code>。清空存储参数会发一条
            <code>RESET</code> 把原来那几项撤掉。
          </p>
        </template>
        <template v-else>
          <!-- 顺序照 Navicat 的 MySQL「选项」页，两列一行：
               Engine / Tablespace / Character Set / Collation / Auto Increment /
               Row Format / Avg Row Length / Max Rows / Min Rows / Key Block Size /
               Data Directory / Index Directory / Stats Auto Recalc / Stats Persistent /
               Stats Sample Pages / Compression / Encryption / Partition。 -->
          <div class="form-row">
            <span class="lb">存储引擎</span>
            <el-input v-model="options.engine" size="small" class="pin" placeholder="InnoDB" />
            <span class="lb">表空间</span>
            <el-input v-model="options.tablespace" size="small" class="pin" placeholder="留空 = 不动" />
          </div>
          <div class="form-row">
            <span class="lb">字符集</span>
            <el-input v-model="options.charset" size="small" class="pin" placeholder="utf8mb4" />
            <span class="lb">排序规则</span>
            <el-input v-model="options.collate" size="small" class="pin" placeholder="utf8mb4_general_ci" />
          </div>
          <!--
            Navicat MariaDB 表设计器「选项」页的「存储」（Storage）：
            DEFAULT / DISK / MEMORY，对应 DDL 的 STORAGE 子句。
            只有 MariaDB 有这一项（MySQL 8 没有），所以严格按 kind 放行。
          -->
          <div v-if="props.kind === 'mariadb'" class="form-row">
            <span class="lb">存储</span>
            <el-select v-model="options.storageMedium" size="small" class="pin" clearable placeholder="默认">
              <el-option label="DEFAULT" value="DEFAULT" />
              <el-option label="DISK" value="DISK" />
              <el-option label="MEMORY" value="MEMORY" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">自增起点</span>
            <el-input
              v-model="options.autoIncrement"
              size="small"
              class="pin"
              placeholder="留空 = 不动"
              title="下一行会用到的自增值（AUTO_INCREMENT=n），只对含自增列的表有意义"
            />
            <span class="lb">行格式</span>
            <el-input v-model="options.rowFormat" size="small" class="pin" placeholder="DYNAMIC / COMPACT" />
          </div>
          <div class="form-row">
            <span class="lb">平均行长度</span>
            <el-input v-model="options.avgRowLength" size="small" class="pin" placeholder="留空 = 不动" title="AVG_ROW_LENGTH=n，优化提示值" />
            <span class="lb">最大行数</span>
            <el-input v-model="options.maxRows" size="small" class="pin" placeholder="留空 = 不动" title="MAX_ROWS=n，优化提示值" />
          </div>
          <div class="form-row">
            <span class="lb">最小行数</span>
            <el-input v-model="options.minRows" size="small" class="pin" placeholder="留空 = 不动" title="MIN_ROWS=n，优化提示值" />
            <span class="lb">索引块大小</span>
            <el-input
              v-model="options.keyBlockSize"
              size="small"
              class="pin"
              placeholder="8 / 4，留空 = 默认"
              title="KEY_BLOCK_SIZE，只对压缩表（ROW_FORMAT=COMPRESSED）生效"
            />
          </div>
          <div class="form-row">
            <span class="lb">数据目录</span>
            <el-input v-model="options.dataDirectory" size="small" class="pin" placeholder="留空 = 不动" title="DATA DIRECTORY='路径'，需 FILE 权限" />
            <span class="lb">索引目录</span>
            <el-input v-model="options.indexDirectory" size="small" class="pin" placeholder="留空 = 不动" title="INDEX DIRECTORY='路径'，需 FILE 权限" />
          </div>
          <div class="form-row">
            <span class="lb">统计重算</span>
            <el-select v-model="options.statsAutoRecalc" size="small" class="pin" clearable placeholder="默认">
              <el-option label="自动（1）" value="1" />
              <el-option label="不自动（0）" value="0" />
              <el-option label="跟服务端（DEFAULT）" value="DEFAULT" />
            </el-select>
            <span class="lb">统计持久</span>
            <el-select v-model="options.statsPersistent" size="small" class="pin" clearable placeholder="默认">
              <el-option label="持久（1）" value="1" />
              <el-option label="不持久（0）" value="0" />
              <el-option label="跟服务端（DEFAULT）" value="DEFAULT" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">采样页数</span>
            <el-input
              v-model="options.statsSamplePages"
              size="small"
              class="pin"
              placeholder="留空 = 默认"
              title="STATS_SAMPLE_PAGES，统计信息抽样多少页"
            />
            <span class="lb">页压缩</span>
            <el-select v-model="options.compression" size="small" class="pin" clearable placeholder="不改">
              <el-option label="zlib" value="zlib" />
              <el-option label="lz4" value="lz4" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">加密</span>
            <el-select v-model="options.encryption" size="small" class="pin" clearable placeholder="不改">
              <el-option label="加密（Y）" value="Y" />
              <el-option label="不加密（N）" value="N" />
            </el-select>
          </div>
          <div class="form-row">
            <span class="lb">分区</span>
            <el-input
              v-model="options.partition"
              size="small"
              class="pin wide"
              spellcheck="false"
              placeholder="PARTITION BY HASH(id) PARTITIONS 4"
              title="整段 PARTITION BY 定义，原样拼在建表 / ALTER 语句末尾"
            />
          </div>
          <p class="tip">
            这些是 <code>ALTER TABLE …</code> 的选项，保存时合成一句发出去；<b>留空表示不动</b>，
            不会被写成默认值（填了默认值等于把用户没碰过的属性改一遍）。顺序与项数照 Navicat 的选项页。<br />
            自增起点、索引块大小、页压缩、加密都跟存储引擎有关；数据 / 索引目录要 FILE 权限；
            8.0.16 之前的 MySQL 没有 <code>ENCRYPTION</code> —— 报错来自服务端，这里不做预判。<br />
            分区填整段 <code>PARTITION BY …</code>，改分区 MySQL 会重建整张表，请谨慎。
          </p>
        </template>
      </template>

      <!-- ---------------------------------------------------------- 注释 -->
      <template v-else-if="tab === 'comment'">
        <div class="cmt">
          <span class="lb">表注释</span>
          <el-input
            v-model="comment"
            type="textarea"
            :rows="5"
            placeholder="表的名称、用途、创建者等信息"
          />
        </div>
        <p class="tip">
          PostgreSQL / 达梦会生成 <code>COMMENT ON TABLE …</code>；MySQL 写进
          <code>ALTER TABLE … COMMENT = …</code>。清空它等于把原来的注释删掉。
        </p>
      </template>

      <!-- ------------------------------------------------------ SQL 预览 -->
      <template v-else-if="tab === 'preview'">
        <div v-if="previewError" class="pv-error">{{ previewError }}</div>
        <pre v-loading="previewing" class="pv">{{ previewSql || '（没有语句）' }}</pre>
        <p class="tip">
          这里就是点保存后会逐条执行的语句，顺序：先拆旧的（触发器 / 规则 / 约束 / 索引），
          再建新的，最后是选项和注释。
        </p>
      </template>

      <p v-if="currentEmpty && !loading" class="empty">{{ EMPTY_HINT[tab] }}</p>
    </div>

    <!--
      字段属性：Navicat 在网格下面留了一条，只放**网格里放不下**的属性 ——
      左列竖排「标签:」，右列固定宽度的控件，一行一个。
      顺序照 Navicat：默认 / 虚拟类型 / 排序规则 / 维度（「自增」只在 MySQL / 达梦出现）。
      「虚拟类型」把列声明成库里的 domain / enum 等用户自定义类型，候选来自数据字典；
      也允许手输（allow-create）—— 库里本来就是自定义类型的列，读回来时类型名会原样
      还原成这一格，不会被当成普通类型。
      「不是 null」「主键」不在这儿：它们已经是网格里的列，同一件事给两个入口，
      改了这头那头不同步的时候人就不知道该信哪个。
    -->
    <div v-if="tab === 'fields'" class="props">
      <template v-if="selColRef">
        <div v-if="selColRef.generated === undefined" class="prow">
          <span class="k">默认:</span>
          <div ref="defAutoEl" class="pin-wrap">
            <el-autocomplete
              v-model="selColRef.defaultValue"
              size="small"
              class="pin"
              value-key="value"
              :fetch-suggestions="defaultPicks"
              :trigger-on-focus="true"
              placeholder="留空 = 没有默认值"
            >
              <!-- 收起态右侧的全局下拉箭头，和类型栏、过滤条下拉用同一枚 --chevron -->
              <template #suffix>
                <span
                  class="tp-chev"
                  role="button"
                  title="展开常用默认值"
                  @mousedown.prevent="openDefaultList"
                />
              </template>
            </el-autocomplete>
          </div>
        </div>
        <!-- Oracle 字段属性区照 Navicat：默认 / 单位 / 不可见，三行，没有别的 -->
        <template v-if="isOracle">
          <div class="prow">
            <span class="k">单位:</span>
            <el-select
              v-model="selColRef.unit"
              size="small"
              class="pin"
              clearable
              placeholder="默认（BYTE）"
              title="字符列按字节还是按字符计长度：VARCHAR2(n BYTE|CHAR)；留空 = 库默认"
            >
              <el-option label="BYTE" value="BYTE" />
              <el-option label="CHAR" value="CHAR" />
            </el-select>
          </div>
          <div class="prow">
            <span class="k">不可见:</span>
            <el-checkbox v-model="selColRef.invisible" title="INVISIBLE 列不出现在 SELECT * 里，但显式写列名仍可读写">
              INVISIBLE（SELECT * 不返回这一列）
            </el-checkbox>
          </div>
        </template>
        <!--
          生成列不能有默认值 —— 这里不是"藏起来"，是 MySQL 会直接拒绝。
          表达式空着时给个明显的空框，校验会拦在保存前。
        -->
        <template v-if="selColRef.generated !== undefined">
          <div class="prow">
            <span class="k">表达式:</span>
            <el-input
              v-model="selColRef.generated"
              size="small"
              class="pin"
              spellcheck="false"
              placeholder="qty * price"
              title="生成列的取值表达式，不需要写 GENERATED ALWAYS AS"
            />
          </div>
          <div class="prow">
            <span class="k">存储:</span>
            <el-checkbox v-model="selColRef.generatedStored">
              STORED（落盘，可以建索引 / 被外键引用）
            </el-checkbox>
          </div>
        </template>
        <!--
          PG / 金仓的 IDENTITY 标签本身就写着「自增主键」：不是主键的列压根不给这一行，
          而不是灰着摆在那让人以为漏勾了（Navicat 的做法：属性区只列当前列能设的项）。
          MySQL / 达梦的自增不要求主键（AUTO_INCREMENT 只要有索引、达梦 IDENTITY 独立），
          所以那边照常显示，能不能勾仍由 autoDisabled 决定。
          已有 identity 列即使不是主键也不在这里露出，但驱动读回的值保留，不会被误改。
        -->
        <div
          v-if="hasAuto && selColRef.generated === undefined && (!isPg || selColRef.primaryKey)"
          class="prow"
        >
          <span class="k">自增:</span>
          <el-checkbox
            v-model="selColRef.autoIncrement"
            :disabled="autoDisabled(selColRef)"
            :title="autoHint(selColRef)"
          >
            {{ isPg ? 'IDENTITY 自增主键' : '这一列的值由数据库生成' }}
          </el-checkbox>
        </div>
        <!--
          虚拟类型：把这一列声明成库里的用户自定义类型（domain / enum / 复合 / 范围）。
          候选来自数据字典；库里没读全 / 要引用的类型还没建，就允许手输。
          存进去的是 ColumnDef.virtualType，写 DDL 时用它代替网格里的「类型」。
          MySQL 没有 domain 这层（enum 是类型本身），所以只在 PG / 金仓 / 达梦出现。
        -->
        <div v-if="!isMysql && !isOracle" class="prow">
          <span class="k">虚拟类型:</span>
          <!-- 3244 条候选，同样走虚拟列表（见 customTypeOptions 上的注释） -->
          <el-select-v2
            v-model="selColRef.virtualType"
            size="small"
            class="pin"
            clearable
            filterable
            allow-create
            default-first-option
            :reserve-keyword="false"
            :options="customTypeOptions"
            placeholder="留空 = 用网格里的类型"
            title="声明成库里的自定义类型（domain / enum / 复合 / 范围）；可手输"
          />
        </div>
        <div v-if="supportsCollation" class="prow">
          <span class="k">排序规则:</span>
          <!--
            只有字符 / 文本列能挂排序规则，别的类型这一栏跟 Navicat 一样压灰 ——
            数字列上写着 `default` 会让人以为"这里还能改点什么"。
            PG 系的排序规则在 schema 里，Navicat 拆成两段，左边那段只是个说明。
          -->
          <span v-if="collationSchema && isTextual(selColRef)" class="schema">pg_catalog</span>
          <!--
            用 el-select-v2（虚拟列表）而不是 el-select：候选有 1401 条，v1 会把
            每一条都建成 DOM，进页面 / 切页签时反复建毁，一次几百毫秒（见
            collationOptions 上的注释）。交互参数和 v1 一一对应：能敲、能清空、
            敲不到就回车新建（v2 的 allow-create 要配 filterable 才生效）。
          -->
          <el-select-v2
            v-model="selColRef.collation"
            size="small"
            class="pin"
            clearable
            filterable
            allow-create
            default-first-option
            :reserve-keyword="false"
            :options="collationOptions"
            :disabled="!isTextual(selColRef)"
            :placeholder="
              !isTextual(selColRef)
                ? '仅字符类型可设'
                : defaultCollation
                  ? `默认（${defaultCollation}）`
                  : '默认'
            "
            :title="
              isTextual(selColRef)
                ? `留空 = 用列的默认排序规则${defaultCollation ? `（当前库：${defaultCollation}）` : ''}`
                : '排序规则只对字符 / 文本类型有意义'
            "
          />
        </div>
        <!--
          MySQL 的属性区比 PG 多半行：字符集 / 二进制 / 键长度。
          · 字符集做成**只读**：MySQL 里字符集和排序规则是绑定的（排序规则名
            前半段就是字符集），两个都能改就会出现 `utf8mb4` + `latin1_swedish_ci`
            这种必报错组合。这里显示出来是为了让人看清"这列到底是哪个字符集"，
            真要换就换排序规则。
          · 二进制就是 `*_bin` 那一族排序规则的快捷写法，勾上顺手清掉 COLLATE。
          · 键长度不做：它只在本列参与索引时生效（`col(10)` 前缀），
            放在字段属性里会让人以为改了就能影响建表 —— 需要时在索引页的
            字段格里直接写 `name(10)`，那是 MySQL 原生语法。
        -->
        <div v-if="isMysql" class="prow">
          <span class="k">字符集:</span>
          <span class="ro">{{ colCharset(selColRef) }}</span>
        </div>
        <div v-if="isMysql && isTextual(selColRef)" class="prow">
          <span class="k">二进制:</span>
          <el-checkbox
            :model-value="!!selColRef.binary"
            @update:model-value="setBinary(selColRef, !!$event)"
          >
            BINARY（按字节比较，区分大小写）
          </el-checkbox>
        </div>
        <div v-if="supportsArray" class="prow">
          <span class="k">维度:</span>
          <!-- 普通文本框，不用 el-input-number：Navicat 这一格也没有步进按钮，
               而且它跟「长度」「小数点」两格走同一条 v-model 路径，行为一致 -->
          <el-input
            :model-value="String(dimsOf(selColRef))"
            size="small"
            class="pin"
            placeholder="0"
            title="数组维度：0 = 普通列；1 = 类型后加一层 []"
            @update:model-value="setDims(selColRef, Number($event))"
          />
        </div>
        <!--
          空间列的两个属性：PostGIS 把「什么几何 + 哪个坐标系」写在类型括号里，
          Navicat 摊成两格。改完直接拼回 `geometry(MULTIPOLYGON,4527)`，
          DDL 那一路不用知道这回事。
          两格的候选都来自库：子类型是 PostGIS 认的那几种，SRID 是 spatial_ref_sys。
        -->
        <template v-if="selGeo">
          <div class="prow">
            <span class="k">几何类型:</span>
            <el-select
              :model-value="selGeo.sub"
              size="small"
              class="pin"
              clearable
              filterable
              default-first-option
              :reserve-keyword="false"
              placeholder="不限（任意几何）"
              title="留空 = 这一列接受任意几何类型"
              @update:model-value="setGeoSub(String($event ?? ''))"
            >
              <el-option v-for="g in geoTypes" :key="g" :label="g" :value="g" />
            </el-select>
          </div>
          <div class="prow">
            <span class="k">SRID:</span>
            <el-select
              :model-value="selGeo.srid"
              size="small"
              class="pin"
              clearable
              filterable
              remote
              :remote-method="searchSrids"
              :loading="sridLoading"
              default-first-option
              :reserve-keyword="false"
              show-overflow-tooltip
              placeholder="0（不限定）· 输入号码或名称搜索"
              title="留空或 0 = 不限定坐标系；候选来自库里的 spatial_ref_sys（输号码或名称筛选）"
              @update:model-value="setGeoSrid(String($event ?? ''))"
            >
              <el-option v-for="s in geoSrids" :key="s.value" :label="s.label" :value="s.value" />
            </el-select>
          </div>
        </template>
      </template>
      <p v-else class="pnone">点上面任意一行字段，这里显示它的默认值、排序规则等属性</p>
    </div>

    <!-- 状态条：Navicat 这条左边只有一句「Number of Fields: 25」 -->
    <div class="status">
      <span>{{ countText }}</span>
      <span class="sp" />
      <span class="hint">{{ footNote }}</span>
    </div>

    <!-- 字段 / 表的选择弹层：传送到 body，贴着「…」按钮出现 -->
    <FieldPicker
      v-model="picker.open"
      :title="picker.title"
      :items="picker.items"
      :selected="picker.selected"
      :anchor="picker.anchor"
      :filterable="picker.filterable"
      :single="picker.single"
      @ok="picker.apply"
    />
  </EditorFrame>
</template>

<style scoped>
/* 整个对话框按「表名 / 工具条 / 网格 / 属性 / 页签」竖着排满，网格自己撑开。
   el-dialog 的 body 在 teleport 出去的树里，scoped 的 :deep 够不着，得走 :global */
:global(.tbl-dlg .el-dialog__body) {
  display: flex;
  flex-direction: column;
  height: 74vh;
  padding: 10px 14px 0;
}
:global(.tbl-dlg .el-dialog__header) {
  margin-right: 0;
  padding-bottom: 12px;
}
/* 表名只在新建时出现，不需要那么宽 */
.tb .nm {
  width: 168px;
}
.lb {
  flex: none;
  min-width: 40px;
  font-size: 12px;
  color: var(--text-dim);
}

/* ---------------------------------------------------------------- 标签 */
/* 页签用全局的 .nv-tabs / .nv-tab（一条底线 + 强调色，见 style.css）：
   条带透明、当前项加一档字重并把 2px 强调色压在底线上。 */

/* -------------------------------------------------------------- 工具条 */
.tb {
  /* 撑满工具条：里面的 .sp 才能把表名输入框、上下移箭头推到右边 */
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 34px;
  padding: 0;
}
.tbtn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.tbtn .el-icon {
  font-size: 14px;
}
.tbtn:hover:not(:disabled) {
  background: var(--bg-hover);
}
/* 保存是这一行里唯一的"主操作"，给它描边 + 强调色，但不上实底 ——
   Navicat 那枚蓝色软盘图标就是这个意思 */
.tbtn.save {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
}
.tbtn.save:hover:not(:disabled) {
  background: var(--accent-soft);
}
/* 加 = 绿、删 = 红，跟 Navicat 的图标配色一致（这里只染图标，不染文字） */
.tbtn.add .el-icon {
  color: var(--accent);
}
.tbtn.drop .el-icon {
  color: var(--danger);
}
.tbtn:disabled {
  opacity: 0.4;
  cursor: default;
}
.tbtn.ico {
  padding: 0 5px;
}
.tbtn.on {
  border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}
.tsep {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: var(--border);
}
.sp {
  flex: 1;
}

.body {
  flex: 1 1 auto;
  min-height: 120px;
  overflow: auto;
  background: var(--bg-panel);
}

.note {
  margin: 8px 12px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--warn) 12%, transparent);
  color: var(--warn);
  font-size: 11.5px;
}

/* ---------------------------------------------------------------- 表格 */
/* 网格按 Navicat 的样子做成一张表：外框一圈、行列之间细线；单元格里的输入框
   平时不带边框（点进去才出现），一屏能看二十行，而不是一堆并排的方框 */
.grid {
  display: grid;
  align-items: stretch;
  min-height: 22px;
  /* 用 --border 而不是 --border-soft：软描边（#1e242f）压在 --bg-panel（#161a23）上
     几乎看不出线，深色主题里整张表就成了没有竖线的两列文字 */
  border-bottom: 1px solid var(--border);
}
/* Navicat 的网格是**横竖都有线**的真表格（不是只有横线）：
   七列宽度接近，只靠间距分不出列界，一条竖线比留白有用。

   竖线用**独立伪元素**画，不能画在格子自身的 border / 阴影上：
   字段页「键」列是 <button class="pk">，索引 / 外键页删除格是 <button
   class="del">。button 自带的 `border:none` 抹掉 border-right，它的
   `border-radius` 又让 inset box-shadow 沿着圆角走 —— 两种写法在这两类
   格子上的结果都是「表头（span）有线、数据行没线」。伪元素是独立盒子，
   在格子右缘画一条 1px 直线，跟格子是 span / div / button、有没有圆角、
   背景透明不透明、hover 态怎么变全都无关，这才是真正的断根。
   最后一格的右边线就是整张表的外框（Navicat 也有），保留，不去掉。 */
.grid > * {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0 6px;
}
.grid > *::after {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 1px;
  background: var(--border);
  pointer-events: none;
}
/* 行高按 Navicat 压到 22px：一屏二十行，扫一眼就能看完一张表的全部字段。
   style.css 里 `.el-dialog .el-input__wrapper` 压了 26px 的 min-height，
   这里要 !important 才盖得住（否则行高全被输入框撑着，密不起来） */
.grid :deep(.el-input__wrapper) {
  min-height: 20px !important;
}
.grid :deep(.el-input__inner) {
  height: 20px;
  line-height: 20px;
  font-size: 12px;
}
/*
 * 网格格子是 flex 容器（上面那条），el-select 因此也变成了 flex 容器。
 * Element Plus 的 `.el-select__wrapper` 默认 `flex: 0 1 auto`，会缩到只剩
 * 右边那个箭头（实测 36px），选中的值宽度 0、一个字都看不见 ——
 * 索引页的「索引类型」就是这么空着的。让它自己撑满格子即可。
 */
.grid :deep(.el-select__wrapper) {
  flex: 1 1 auto;
  min-width: 0;
}
/* style.css 里给所有输入框压了 !important 的底色和描边（对话框里的表单要靠它），
   网格里必须同样带 !important 才盖得住 —— 否则每个格子还是一条方框，
   整张表就散成一堆控件了 */
.grid :deep(.el-input__wrapper),
.grid :deep(.el-textarea__inner) {
  padding: 0 3px !important;
  background: transparent !important;
  box-shadow: none !important;
}
.grid :deep(.el-input__wrapper:hover) {
  background: var(--bg-hover) !important;
  box-shadow: 0 0 0 1px var(--border) inset !important;
}
.grid :deep(.el-input__wrapper.is-focus) {
  background: var(--bg-elev) !important;
  box-shadow: 0 0 0 1px var(--accent) inset !important;
}
/* Element 的勾选框自带 30px 右外边距（一排勾选框用的），在这里会把居中的
   「不是 null」推歪，也会把属性区的「主键」顶到很远处 */
.grid .el-checkbox,
.prow :deep(.el-checkbox) {
  margin-right: 0;
}
.grid .el-checkbox {
  height: 22px;
}
/* 字段页八列：拖拽手柄 / 名 / 类型 / 长度 / 小数点 / 不是 null / 键 / 注释。
   手柄是 Navicat 那种行头，只占一条窄格；前两列吃剩余宽度（长列名、
   `character varying(64)` 这种要放得下），中间几列定宽 ——
   长度、小数点里最多三四个字符，给多了全是空白 */
.g-fld {
  grid-template-columns:
    24px minmax(110px, 1.3fr) minmax(96px, 1.15fr) 58px 56px 74px 44px
    minmax(120px, 1.5fr);
}
/* MySQL 多一列「虚拟」——不重算模板的话，后面那三格会整体左移一列，
   主键钥匙扣在注释格里，看着像错位 */
.g-fld.my {
  grid-template-columns:
    24px minmax(110px, 1.3fr) minmax(96px, 1.15fr) 58px 56px 74px 52px 44px
    minmax(120px, 1.5fr);
}
/* 拖拽手柄：平时淡到几乎看不见，鼠标扫到那一行才浮出来（跟主键钥匙一个规矩），
   免得二十行都挂一串把手，整张表看着像待办清单。
   padding 置 0：`.grid > *` 给的 6px 左右内边距会把 24px 的格子挤成 12px。 */
.g-fld .grip,
.g-fld .grip-head {
  padding: 0;
  justify-content: center;
  color: var(--text-faint);
}
.g-fld .grip {
  height: 100%;
  cursor: grab;
  user-select: none;
}
.g-fld .grip:active {
  cursor: grabbing;
}
.g-fld.row:hover .grip {
  color: var(--text-muted);
}
/* 拖起来的那行淡掉，落点行上沿画一条强调色的插入线 ——
   没有这两样反馈，用户不知道自己拖的是哪行、会插到哪 */
.g-fld.row.dragging {
  opacity: 0.4;
}
.g-fld.row.drop-before {
  box-shadow: inset 0 2px 0 var(--accent);
}
.num :deep(.el-input__inner) {
  text-align: center;
}
.row:hover {
  background: var(--bg-hover);
}
.row.sel {
  background: var(--accent-soft);
}
.pk {
  display: flex;
  align-items: center;
  justify-content: center;
  /* 铺满整列、图标居中；列竖线由 .grid > * 的 inset 阴影画，不靠按钮的 border */
  width: 100%;
  height: 20px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-faint);
  font-size: 13px;
  cursor: pointer;
}
/* Navicat 这一列只有主键行画钥匙，其余是空白 ——
   三十行都挂一把灰钥匙，等于没有信息。要设主键时鼠标扫过行才浮出来 */
.pk.on {
  color: var(--accent);
}
.pk:not(.on) {
  opacity: 0;
}
.row:hover .pk:not(.on) {
  opacity: 0.5;
}
.pk:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
  opacity: 1;
}
.g-idx {
  /* PG / 金仓（照 Navicat 原生索引页六列 + 删）：
     名 / 字段或表达式 / 索引方法 / 唯一 / 并发 / 注释 / 删。
     列宽必须按这个顺序排，否则输入框会落到隔壁列头下面 */
  grid-template-columns: 1.1fr 1.6fr 96px 44px 44px 1.1fr 30px;
}
/* 达梦没有 Concurrently 列（不支持），比 PG 少一格 */
.g-idx.wide {
  grid-template-columns: 1.1fr 1.8fr 96px 44px 1.2fr 30px;
}
/* MySQL：名 / 字段 / 索引类型 / 索引方法 / 注释 / 删。
   两个下拉都定宽 —— 「普通/唯一/全文/空间」最长三个字，
   BTREE / HASH 五个字母，给多了就是两条空白横条 */
.g-idx.my {
  grid-template-columns: 1.1fr 1.8fr 104px 96px 1.2fr 30px;
}
/* SQL Server / Oracle：名 / 字段 / 唯一 / 注释 / 删，没有索引方法那一格 */
.g-idx.simple {
  grid-template-columns: 1.1fr 1.8fr 44px 1.2fr 30px;
}
.g-con {
  grid-template-columns: 1.2fr 3fr 30px;
}
/* 唯一 / 检查：名 + 那一项 + 删 */
.g-uniq,
.g-chk {
  grid-template-columns: 1.1fr 3fr 30px;
}
/* MySQL 的检查页多一列「不强制」（NOT ENFORCED），宽度只够放一个勾 */
.g-chk.my {
  grid-template-columns: 1.1fr 3fr 56px 30px;
}
/* 外键：名 / 字段 / 参考模式 / 参考表 / 参考字段 / 删除时 / 更新时 / 删。
   ON DELETE / ON UPDATE 给固定宽度 —— 里面最长的词是 SET DEFAULT；
   参考模式也是一格下拉，宽度够放 public / information_schema 这种名字 */
.g-fk {
  grid-template-columns: 1fr 1.05fr 148px 1.1fr 1fr 112px 112px 30px;
}
/* 排除：名 / 索引类型 / 元素 / 条件 / 删 */
.g-exc {
  grid-template-columns: 1fr 92px 1.6fr 1.1fr 30px;
}
/* MySQL 触发器：名称 / 触发 / 插入 / 更新 / 删除。
   三个事件列只放一个勾，60px 够；「触发」那列要放下 BEFORE / AFTER。
   删除走工具条那颗「删除触发器」，跟 Navicat 一样不在行尾再挂一个叉 */
.g-mtrg {
  grid-template-columns: minmax(150px, 1.6fr) 96px 60px 60px 60px;
}

/* MySQL 触发器页下方的定义框：跟 Navicat 一样是一整块带底色的区域，
   上面一行说明「定义 · 触发器名 · FOR EACH ROW」，下面才是可编辑的语句体 */
.defb {
  margin-top: 10px;
  padding: 8px 10px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
}
.defb-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  font-size: 11.5px;
  color: var(--text-dim);
}
.defb-head .kl {
  color: var(--text);
  font-weight: 500;
}
.defb-head .kl-sub {
  color: var(--text-faint);
}
.defb-head .sp {
  flex: 1 1 auto;
}

/* --------------------------------------------------- 带"…"的格子 */
/* 左边显示已选内容（或输入框），右边一个小按钮开选择弹层 */
.fcell {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  padding-right: 2px;
}
.fcell :deep(.el-input) {
  flex: 1 1 auto;
  min-width: 0;
}
/*
 * 「点一下选…」的格子（唯一 / 外键的字段、参考字段）。
 *
 * 外观跟同一行的「参考模式 / 参考表」那些 el-select 对齐：铺满整格、透明底、
 * 右侧一个下拉箭头。之前这里是贴着文字收缩的裸按钮（"…"），
 * 在一个上百像素宽的列里只占一小块，看着像没铺开的输入框 —— 张萌指出的正是这个。
 *
 * 边框不能常驻：el-input / el-select 在 .grid 里都被 `box-shadow:none !important`
 * 抹平了，平时没框，hover / focus 才浮出来。按钮要是写死 1px 实线，就成了整行
 * 唯一一直挂框的格子（张萌：「选择字段的时候这个 border 一直常驻」）。
 * 用 transparent 占位而不是 none，尺寸跟 hover 态一致，切换时不跳 2px。
 *
 * 但交互不能真换成 el-select：这些字段是**有序多选**（字段顺序＝约束/外键里的列序），
 * el-select 的 tag 不好调顺序，所以仍是点开 FieldPicker 弹层勾选、↑↓ 排序。
 * 这里只把它画成下拉的样子，点击行为不变。
 *
 * 竖线画在外层 .pcellw 上：`.grid > *` 的 border-right 是列界，按钮自己不能背这根线。
 */
.pcellw {
  display: flex;
  align-items: center;
  min-width: 0;
  padding-right: 2px;
}
.pcell {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  height: 24px;
  margin: 0;
  /* 左内边距 3px + 外层 .pcellw 的 6px = 9px，跟同一行 el-select / el-input
     的文字起点（.grid 6px + wrapper 3px）对齐 */
  padding: 0 3px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.12s, background 0.12s;
}
.pcell:hover {
  border-color: var(--border);
  background: var(--bg-hover);
}
.pcell:focus-visible {
  outline: none;
  border-color: var(--accent);
  background: var(--bg-elev);
}
.pcell .pcv {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pcell .pcv.empty {
  color: var(--text-faint);
}
/* 「选择字段」图标固定在右端。统一用 UiIcon 的三点实心图标（16px），
   不再是用文字画的「▾」—— 那玩意 10px 下细得像头皮屑，还和索引页的「…」
   长得不一样。这里只管颜色和位置，形状交给 UiIcon 按真实像素画。 */
.pcell .pca {
  flex: none;
  display: flex;
  align-items: center;
  color: var(--text-dim);
}
.pcell:hover .pca {
  color: var(--text);
}
/* 索引页那个「选择字段」按钮：挨着可编辑的输入框，跟着一起平掉 ——
   原来是一枚带边框的小方块，悬在格子右端，和旁边没有边框的输入框不是一套东西。
   尺寸给到 20×20 正好托住 16px 的图标，再小就会把圆点裁掉一圈。 */
.dots {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 3px;
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
}
.dots:hover {
  background: var(--bg-hover);
  color: var(--text);
}
/* 网格里的下拉：和输入框一样平（输入框那边已经用 !important 抹过底色和描边，
   下拉漏了这一条 —— 于是同一行里「名」是白字，「索引类型」却扣在一个小方框里）。
   悬停 / 展开时才浮出描边，跟输入框的行为对齐 */
.grid :deep(.el-select__wrapper) {
  padding: 0 3px !important;
  background: transparent !important;
  box-shadow: none !important;
}
.grid :deep(.el-select__wrapper:hover) {
  background: var(--bg-hover) !important;
  box-shadow: 0 0 0 1px var(--border) inset !important;
}
.grid :deep(.el-select__wrapper.is-focused) {
  background: var(--bg-elev) !important;
  box-shadow: 0 0 0 1px var(--accent) inset !important;
}
/* 解析不出结构的行：一句说明 + 直接改语句 */
.rawrow {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
}
.rawnote {
  flex: none;
  max-width: 200px;
  color: var(--warn);
  font-size: 11px;
}
.rawrow :deep(.el-input) {
  flex: 1 1 auto;
  min-width: 0;
}
.rawhint {
  margin: 0 0 6px;
  color: var(--warn);
  font-size: 11px;
}
/* 规则 / 触发器卡片表头里的标签与勾选框。
   下拉必须定宽：Element 的 .el-select 自带 width:100%，在 flex 行里会一路撑到
   把「DO INSTEAD」挤成两行。空白用 .sp 顶开，删除按钮才会留在最右。 */
.sqlcard-head .sp {
  flex: 1;
}
.sqlcard-head .el-select {
  flex: none;
  width: 132px;
}
.sqlcard-head .cbx {
  white-space: nowrap;
}
.sqlcard-head .cl {
  flex: none;
  color: var(--text-dim);
  font-size: 11px;
}
.sqlcard-head .cbx {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-dim);
  font-size: 11px;
  cursor: pointer;
}
.sqlcard-evs {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.sqlcard-evs .of {
  width: 170px;
}
/* 选项页那几个宽控件 */
.form-row .pin {
  flex: none;
  width: 260px;
}
/* 分区定义是一整段表达式，单独占满一行 */
.form-row .pin.wide {
  width: 640px;
}
/* MySQL 索引页底部那块只读信息（Collation / Cardinality） */
.idx-info {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  font-size: 11.5px;
}
.idx-info .kl {
  color: var(--text-dim);
}
.idx-info .vl {
  min-width: 90px;
  color: var(--text);
}
/* PG / 金仓索引页底部属性区：部分索引的 WHERE（Navicat 放在选中项下方，不在网格列里） */
.idx-prop {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  font-size: 11.5px;
}
.idx-prop .kl {
  color: var(--text-dim);
  white-space: nowrap;
}
.idx-prop .vl {
  flex: 1;
  min-width: 0;
}
.idx-prop .hint {
  color: var(--text-faint);
  white-space: nowrap;
}
/* MySQL 索引行选中态：跟字段页 / 触发器页一致，点哪行底部信息就跟着走 */
.g-idx.sel {
  background: var(--accent-soft);
}
.head {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 24px;
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-dim);
}
/* 表头左对齐的几列（名 / 类型 / 注释）要和下方输入框里的文字齐平：
   数据格的 el-input wrapper 自带 3px 左内边距，表头 span 没有 —— 同样 6px
   格子 padding 下，表头文字就比数据文字左了 3px（实测见 align-probe）。
   居中列（.c）两边对称，补了反而把中心推歪，所以只补 :not(.c) 的左列。 */
.grid.head > span:not(.c) {
  padding-left: 9px;
}
/*
 * 居中列：只把**内容**居中，格子本身必须铺满整个列轨道。
 *
 * 以前写的是 justify-self:center —— 它让 grid item（格子）收缩到内容的宽度，
 * 而 .grid > * 的列竖线是画在格子自身的 border-right 上的。于是竖线的位置
 * 跟着文字/控件的宽度漂到列中间：字段页「长度」表头比数据格左 11px，
 * 「不是 null」表头比数据格右 16.4px（grid-align-probe 实测）。这就是
 * "表头跟内容单元格错开"反复出现的真正原因。
 *
 * 改成 justify-content:center + 保持格子 stretch：内容照样居中，但每条
 * 竖线都钉在列轨道右边缘，表头和数据行天然对齐 —— 一处改动覆盖全部
 * 居中列，不用再逐列去补 padding 或去掉 .c。
 */
.c {
  justify-content: center;
  text-align: center;
}
.mini {
  width: 100%;
}
/* 网格里的删除按钮是最后一格：固定 24px 会让格子收缩，右边界比表头那格
   少 6px（30px 列减去左右各 6px padding）。铺满列轨道、图标仍居中，
   格子和表头的边界就重合了。卡片 / rawrow 里的删按钮不是 grid item，
   保留上面的 24px 定宽，别被这一条撑成整行。 */
.grid > .del {
  width: 100%;
}
.del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
}
.del:hover {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
}
.add {
  margin: 8px 6px;
}

/* ------------------------------------------------------------ 字段属性 */
/*
 * Navicat 的字段属性：左边一列「标签:」竖排、左对齐，右边一列**固定起点**的控件。
 * 起点固定这件事比对齐本身更要紧 —— 七八行标签长短不一，控件跟着标签走就会
 * 变成一条锯齿状的边，读起来像每行各说各的。
 */
.props {
  flex: none;
  margin: 0;
  padding: 8px 14px 10px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel-2);
}
.prow {
  display: flex;
  align-items: center;
  min-height: 28px;
}
/* 标签列定宽：几项（默认 / 自增 / 排序规则 / 维度）左对齐在一条竖线上，
   跟 Navicat 属性区一样，不是各按自己字宽对齐 */
.prow .k {
  flex: none;
  width: 78px;
  color: var(--text-dim);
  font-size: 11.5px;
}
/* 只读值（字符集）：跟旁边输入框里的字同一号、同一颜色，
   但不要边框 —— 它不可编辑，画个框反而骗人去点 */
.prow .ro {
  font-size: 11.5px;
  color: var(--text);
}
/* 控件列也定宽：Navicat 这一列大约 280px，拉满整个窗口反而看不过来。
   autocomplete 得单独钉一下 —— EP 自己的 `.el-autocomplete` 是 width:100%，
   光给根元素 width 会被它内部的 100% 撑回去。
   外面包了 .pin-wrap 只为拿 ref 挂箭头点击，宽度约束挪到外层。 */
.prow .pin-wrap {
  flex: none;
  width: 280px;
}
.prow .pin,
.prow :deep(.el-autocomplete) {
  /* 定宽而不是 100%：属性区横跨整个内容区，100% 会把这几个下拉拉成一条横贯
     1000px 的长条（新表时「排序规则」「虚拟类型」就是两行超长输入框），既不像
     Navicat 也不好看。280 是这一列的基准宽度，「默认值」外面那层 .pin-wrap
     同宽，两列才对得上。 */
  flex: none;
  width: 280px;
  max-width: 100%;
}
/* 默认值框右侧的全局下拉箭头：跟类型栏、SelectBox 用同一枚 --chevron */
.prow .tp-chev {
  display: block;
  width: 8px;
  height: 5px;
  background: var(--chevron) no-repeat center / 8px 5px;
  cursor: pointer;
  opacity: 0.85;
}
.prow .tp-chev:hover {
  opacity: 1;
}
.prow :deep(.el-input__suffix) {
  display: flex;
  align-items: center;
  right: 6px;
}
/* 排序规则左边那一段（PG 的 schema）：只读说明，不进 DDL，所以做成灰底标签 */
.prow .schema {
  flex: none;
  width: 86px;
  height: 24px;
  margin-right: 4px;
  padding: 0 8px;
  line-height: 22px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  color: var(--text-faint);
  font-size: 11.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.prow :deep(.el-checkbox__label) {
  font-size: 11.5px;
}
.pnone {
  margin: 2px 0;
  color: var(--text-faint);
  font-size: 11.5px;
}

/* -------------------------------------------------------------- 状态条 */
/* Navicat 底部这条只有一句「Number of Fields: 25」，右边什么都没有 */
.status {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 0 14px;
  height: 26px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel-2);
  color: var(--text-dim);
  font-size: 11px;
}
.status .hint {
  color: var(--text-faint);
}

/* --------------------------------------------------------- 规则/触发器 */
.sqlcard {
  margin: 8px 12px 10px;
  padding: 8px;
  border: 1px solid var(--border-soft);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
}
.sqlcard-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.sqlcard-head .nm {
  max-width: 260px;
}
.mono :deep(textarea) {
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.5;
}

/* ------------------------------------------------------------------ 选项 */
.form-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 12px 10px;
}
.form-row .lb {
  min-width: 66px;
}
/* Oracle「与递归并行」：勾 + 一个没有步进箭头的数字框，照 Navicat 那一行 */
.par-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}
.par-num {
  width: 180px;
}
.tip {
  margin: 10px 12px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-faint);
}
.tip code {
  padding: 0 3px;
  border-radius: 3px;
  background: var(--bg-hover);
  font-family: var(--font-mono);
}
/* SQL Server / Oracle 的选项页：没有可写的表级选项，给一段说明而不是空空白 */
.opt-note {
  margin: 16px 14px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  font-size: 12px;
  line-height: 1.8;
  color: var(--text-dim);
}
.opt-note p {
  margin: 0 0 6px;
}
.opt-note p:last-child {
  margin-bottom: 0;
}
.cmt {
  margin: 8px 12px 10px;
}
.cmt .lb {
  display: block;
  margin-bottom: 6px;
}

.empty {
  margin: 26px 0;
  text-align: center;
  color: var(--text-faint);
  font-size: 12px;
}

/* -------------------------------------------------------------- 预览 */
.pv {
  margin: 8px 12px;
  padding: 10px 12px;
  min-height: 120px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}
.pv-error {
  margin: 0 6px 8px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
  font-size: 11.5px;
}

.foot-note {
  float: left;
  font-size: 11px;
  line-height: 32px;
  color: var(--text-faint);
}
</style>
