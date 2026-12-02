<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument, DocumentChecked, Loading } from '@element-plus/icons-vue'
import SqlEditor from './SqlEditor.vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import type { DdlOp, DbKind, RoleInfo } from '../../electron/types'

/**
 * 新建 / 编辑模式的表单，以及新建视图、新建函数。
 *
 * 模式的字段照着 Navicat 的「New Schema」摆：常规（模式名 + 所有者）、注释、
 * SQL 预览三页。三页不是装饰 —— 所有者与注释是两条独立的 DDL，
 * 而预览页能看到"我这一改到底会发什么语句"，改错人/写错注释在点下去之前就看得见。
 *
 * 建库不在这里 —— 它的字段随数据库种类整体换一套（见 DatabaseDialog.vue）。
 */
/*
 * type / trigger / synonym 三个 mode 只给 Oracle 用：这三类对象的定义在 Oracle 里就是
 * 一段存进 DBA_SOURCE 的源码（同义词是 DBA_SYNONYMS 里的一行），没有像 PG 那样的
 * 属性表单可填。走同一套「整段 DDL」版面，编辑起来和包 / 过程一模一样。
 */
type Mode =
  | 'schema'
  | 'view'
  | 'matview'
  | 'function'
  | 'procedure'
  | 'package'
  | 'event'
  | 'type'
  | 'trigger'
  | 'synonym'

type Tab = 'general' | 'comment' | 'sql'
/**
 * 视图设计器的页（照 Navicat 18 在 PostgreSQL 上的实拍）：
 * 定义 / 规则 / 高级 / 注释 / SQL 预览 —— 平铺一排，没有「对象」这层外壳。
 * 其中「规则」只有 PG 系有（视图本身就是一条 ON SELECT DO INSTEAD 的规则）。
 */
type ViewTab = 'definition' | 'rules' | 'advanced' | 'comment' | 'sql'

const props = defineProps<{
  modelValue: boolean
  mode: Mode
  /** 数据库种类：方言高亮 / 模式文案要用（金仓的模式叫 PUBLIC 之类） */
  kind: DbKind
  /** 新建视图时预填的查询 */
  presetQuery?: string
  /** 新建函数时的目标模式：PG / 金仓 / 达梦的函数名要带模式前缀，否则建到 public */
  schema?: string
  /** 连接 id：模式的角色候选、SQL 预览都要现取现用 */
  connId?: string
  /** 模式所在的库（PG 的 DDL 要落到具体库里执行） */
  database?: string
  /** 有值 = 编辑这个已有模式；没值 = 新建 */
  editingName?: string
  /** 异步提交回调：await 它让 loading 覆盖真正的执行时长 */
  submit: (payload: {
    name: string
    query?: string
    owner?: string
    comment?: string
    /** Navicat 视图设计器「高级」页的选项（按方言取其中几项，见 submit） */
    viewOptions?: {
      algorithm?: string
      definer?: string
      security?: string
      checkOption?: string
      owner?: string
      securityBarrier?: boolean
    }
    /** 实体化视图「高级」页：PG 系是所有者 / 表空间 / 是否立刻填充；Oracle / 达梦是刷新策略 */
    matviewOptions?: {
      owner?: string
      tablespace?: string
      withData?: boolean
      refresh?: string
      refreshMode?: string
    }
  }) => Promise<void>
}>()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  /** 请求关闭（标签里的 × / 取消）——由外层关掉这个编辑器标签 */
  close: []
}>()

const store = useAppStore()

const form = reactive({ name: '', query: '', owner: '', comment: '' })
const saving = ref(false)

/**
 * 视图「高级」页的字段（照 Navicat 18 实拍，两家方言不一样）：
 *   · MySQL / MariaDB：算法 = UNDEFINED / MERGE / TEMPTABLE；定义者 = user@host；
 *     安全性 = DEFINER / INVOKER；检查选项 = CASCADED / LOCAL。
 *   · PostgreSQL / 金仓：所有者（下拉角色）、检查选项、安全屏障（勾选框）。
 */
const viewOpt = reactive({
  algorithm: '',
  definer: '',
  security: '',
  checkOption: '',
  owner: '',
  securityBarrier: false,
  /* -------- 实体化视图专有（PG 系与 Oracle / 达梦各用一半） -------- */
  tablespace: '',
  withData: true,
  refresh: '',
  refreshMode: ''
})
/**
 * 实体化视图复用视图那套版面（定义 / 高级 / 注释 / SQL 预览），
 * 但去掉「规则」页：Navicat 的实体化视图设计器没有这一页，而且
 * pg_rewrite 里那条 _RETURN 对实体化视图也不是"可以改的规则"。
 */
const isMatview = computed(() => props.mode === 'matview')
const isView = computed(() => props.mode === 'view' || props.mode === 'matview')
const isMysqlView = computed(
  () => isView.value && !isMatview.value && (props.kind === 'mysql' || props.kind === 'mariadb')
)
const isPgView = computed(() => isView.value && (props.kind === 'postgres' || props.kind === 'kingbase'))
/** 视图注释：PG 系 / Oracle / 达梦有 COMMENT ON VIEW，MySQL 与 SQL Server 没有 */
const canViewComment = computed(
  () =>
    isView.value &&
    (isPgView.value || props.kind === 'oracle' || props.kind === 'dm')
)
/** 实体化视图的注释：达梦没有 COMMENT ON MATERIALIZED VIEW，其余两家有 */
const canMvComment = computed(
  () => isMatview.value && (isPgView.value || props.kind === 'oracle')
)
/** 实体化视图的注释能力（视图页与实体化视图页共用注释页，判断合成一处） */
const canCommentOfView = computed(() => (isMatview.value ? canMvComment.value : canViewComment.value))
/** Oracle / 达梦的刷新策略只在实体化视图的「高级」页出现 */
const isOraLikeMv = computed(
  () => isMatview.value && (props.kind === 'oracle' || props.kind === 'dm')
)
const ALGORITHMS = ['UNDEFINED', 'MERGE', 'TEMPTABLE']
const SECURITIES = ['DEFINER', 'INVOKER']
const CHECK_OPTIONS = ['CASCADED', 'LOCAL']
/** Oracle / 达梦实体化视图的刷新方式与时机（Oracle 还有 NEVER，达梦没有，保守只给这三项） */
const MV_REFRESH = ['FAST', 'COMPLETE', 'FORCE']
const MV_REFRESH_MODES = ['ON DEMAND', 'ON COMMIT']
/** 视图设计器的当前页 */
const viewTab = ref<ViewTab>('definition')

/**
 * 视图上的规则（PG 系）。只读：列 = 名称 / OID / 事件 / 代替执行 / 注释，
 * 选中一行在下面看它的完整定义 —— 版式照 Navicat 的「规则」页，但不做增删
 * （改规则要写 CREATE RULE，属于低频运维，交给查询标签更实在）。
 */
type ViewRule = {
  name: string
  oid: string
  event: string
  instead: string
  comment: string
  definition: string
}
const rules = ref<ViewRule[]>([])
const rulesLoading = ref(false)
const rulesErr = ref('')
const ruleSel = ref(-1)
const ruleDefinition = computed(() => rules.value[ruleSel.value]?.definition ?? '')

/** 函数 / 过程 / 包 / 事件也走 Navicat 那套「对象 + SQL 预览」两页 */
const srcTopTab = ref<'object' | 'sql'>('object')
/** 事件「对象」页下的三子页：定义 / 计划 / 注释 */
const evSubTab = ref<'definition' | 'plan' | 'comment'>('definition')

/* ------------------------------------------------------------ 模式专用状态 */

const tab = ref<Tab>('general')
const loading = ref(false)
const roles = ref<string[]>([])
/** 打开时读到的值：保存时只提交改过的项，也用来判断"没什么可保存" */
const orig = reactive({ name: '', owner: '', comment: '' })
/** 读不到属性时的说明（达梦、或无权限） */
const note = ref('')
const preview = ref<{ sql: string[]; error?: string }>({ sql: [] })

const isEditing = computed(() => !!props.editingName)
/**
 * 注释页只在 PG 系出现：达梦没有 COMMENT ON SCHEMA，MySQL 压根没有模式这一层。
 */
const canComment = computed(() => props.kind === 'postgres' || props.kind === 'kingbase')

/**
 * 模式名能不能改。
 *
 * 达梦的模式名就是用户名，改不了；其它情况允许 —— 改名走 ALTER SCHEMA RENAME，
 * 和树上那个「重命名模式」是同一条语句。
 */
const canRename = computed(() => props.kind !== 'dm')

/** 改了才算脏：三个属性都没动时保存按钮是灰的，避免"保存"了却什么都没发生 */
const dirty = computed(() => {
  if (!isEditing.value) return true
  if (canRename.value && form.name.trim() !== orig.name) return true
  if (form.owner !== orig.owner) return true
  if (canComment.value && form.comment !== orig.comment) return true
  return false
})

/**
 * 交给主进程的 DDL 描述。
 *
 * 预览和执行必须出自同一份 —— 所以这里只拼 op，SQL 由主进程的 buildDdl 生成，
 * 前端不自己拼一句"看着差不多"的语句。
 */
function buildOp(): DdlOp {
  const name = form.name.trim()
  if (!isEditing.value) {
    return {
      op: 'createSchema',
      database: props.database ?? '',
      name: name || '模式名',
      owner: form.owner.trim() || undefined,
      comment: canComment.value && form.comment.trim() ? form.comment.trim() : undefined
    }
  }
  return {
    op: 'alterSchema',
    database: props.database ?? '',
    name: props.editingName ?? '',
    // 没改名就不发 RENAME（发一条改了又改回去的语句没有意义）
    newName: canRename.value && name && name !== orig.name ? name : undefined,
    owner: form.owner !== orig.owner ? form.owner.trim() : undefined,
    comment: canComment.value && form.comment !== orig.comment ? form.comment : undefined
  }
}

/**
 * 视图的 SQL 预览：前端照后端 createView 同一套语法拼一份示意，
 * 让「高级 / 注释」页的改动实时反映出来。真正执行仍走主进程 buildDdl。
 *
 * 两套方言分开拼：MySQL 的三个选项在 VIEW 前、PG 的 reloption 在名字与 AS 之间；
 * 所有者与注释是建完之后的两条独立语句，预览里也给出来，免得"看着只有一句"。
 */
const viewPreviewSql = computed(() => {
  if (!isView.value) return ''
  const name = form.name.trim() || (isMatview.value ? '实体化视图名' : '视图名')
  const full = [props.schema, name].filter(Boolean).join('.')
  const body = form.query.trim().replace(/;\s*$/, '') || '-- 在「定义」页写 SELECT 语句'
  const out: string[] = []

  /* ---------------- 实体化视图：先删后建（三家都不支持 OR REPLACE） ---------------- */
  if (isMatview.value) {
    if (isEditing.value) out.push(`DROP MATERIALIZED VIEW IF EXISTS ${full}`)
    const head = ['CREATE MATERIALIZED VIEW', isPgView.value ? full : name]
    if (isPgView.value) {
      if (viewOpt.tablespace.trim()) head.push(`TABLESPACE "${viewOpt.tablespace.trim()}"`)
      head.push('AS')
      out.push(`${head.join(' ')}\n${body}${viewOpt.withData ? '\nWITH DATA' : '\nWITH NO DATA'}`)
      if (viewOpt.owner.trim()) {
        out.push(`ALTER MATERIALIZED VIEW ${full} OWNER TO "${viewOpt.owner.trim()}"`)
      }
    } else {
      if (viewOpt.refresh) head.push(`REFRESH ${viewOpt.refresh}`)
      if (viewOpt.refreshMode) head.push(viewOpt.refreshMode)
      head.push('AS')
      out.push(`${head.join(' ')}\n${body}`)
    }
    if (canMvComment.value && form.comment.trim()) {
      out.push(
        `COMMENT ON MATERIALIZED VIEW ${full} IS '${form.comment.trim().replaceAll("'", "''")}'`
      )
    }
    return out.join(';\n\n')
  }

  /* ---------------- 普通视图 ---------------- */
  const head = ['CREATE']
  if (isMysqlView.value && viewOpt.algorithm) head.push(`ALGORITHM = ${viewOpt.algorithm}`)
  if (isMysqlView.value && viewOpt.definer.trim()) head.push(`DEFINER = ${viewOpt.definer.trim()}`)
  if (isMysqlView.value && viewOpt.security) head.push(`SQL SECURITY ${viewOpt.security}`)
  head.push(`VIEW ${isMysqlView.value ? name : full}`)
  if (isPgView.value && viewOpt.securityBarrier) head.push('WITH (security_barrier = true)')
  head.push('AS')
  let sel = body
  if ((isMysqlView.value || isPgView.value) && viewOpt.checkOption) {
    sel += `\nWITH ${viewOpt.checkOption} CHECK OPTION`
  }
  out.push(`${head.join(' ')}\n${sel}`)
  if (isPgView.value && viewOpt.owner.trim()) {
    out.push(`ALTER VIEW ${full} OWNER TO "${viewOpt.owner.trim()}"`)
  }
  if (canViewComment.value && form.comment.trim()) {
    out.push(`COMMENT ON VIEW ${full} IS '${form.comment.trim().replaceAll("'", "''")}'`)
  }
  return out.join(';\n\n')
})

/** 预览为空时给一句"为什么空"，别让人以为是没加载出来 */
const emptyHint = computed(() => {
  if (!isEditing.value && !form.name.trim()) return '先填模式名，这里就会出现建语句'
  if (isEditing.value && !dirty.value) return '没有改动，也就没有语句要执行'
  return '还没有可执行的语句（改点什么再来这里看）'
})

let pvTimer: number | undefined
/** 预览只在预览页里跑：切到别的页之后还每敲一个字发一次 IPC，纯属浪费 */
function schedulePreview(): void {
  if (props.mode !== 'schema' || !props.connId) return
  if (tab.value !== 'sql') return
  window.clearTimeout(pvTimer)
  pvTimer = window.setTimeout(() => void refreshPreview(), 180)
}

async function refreshPreview(): Promise<void> {
  if (props.mode !== 'schema' || !props.connId) return
  // 新建时连名字都没有，生成出来是 CREATE SCHEMA ""，不如不给
  if (!isEditing.value && !form.name.trim()) {
    preview.value = { sql: [] }
    return
  }
  const connId = props.connId
  try {
    preview.value = await store.withSid(connId, (sid) =>
      window.api.db.ddlPreview(sid, buildOp())
    )
  } catch (err) {
    preview.value = { sql: [], error: stripShell(err) }
  }
}

watch(tab, (t) => {
  if (t === 'sql') void refreshPreview()
})

watch([() => form.name, () => form.owner, () => form.comment], schedulePreview)

onBeforeUnmount(() => window.clearTimeout(pvTimer))

/**
 * 函数定义的默认模板，按库方言给一段能直接改成自己逻辑的骨架。
 *
 * Navicat 的函数设计器没有「名称」输入框：名字写在 CREATE 语句里（实拍新建函数
 * 的骨架就是 `CREATE DEFINER = CURRENT_USER FUNCTION ()`，名字那格是空的）。
 * 这里放一个 `new_function` 当占位，保存时从语句里解析真正的名字。
 *
 * PG / 金仓 / 达梦要把函数建在用户右键的那个模式下，所以函数名带模式前缀；
 * 少了前缀会静默建到 search_path 的第一个模式（通常是 public），在树上找不到。
 * MySQL 的函数属于库、创建语句里不写库名，所以不带前缀。
 */
function functionStub(): string {
  // 模式名直接拼进 SQL：来自树上已存在的模式节点，不是用户随手输入；仍按标识符加双引号兜住大小写 / 特殊字符
  const q = (n: string) => `"${n.replaceAll('"', '""')}"`
  const name = props.schema ? `${q(props.schema)}.new_function` : 'new_function'
  switch (props.kind) {
    case 'mysql':
    case 'mariadb':
      return 'CREATE DEFINER = CURRENT_USER FUNCTION `new_function`()\nRETURNS INT\nBEGIN\n  RETURN 0;\nEND;'
    case 'dm':
      return `CREATE OR REPLACE FUNCTION ${name}()\nRETURN INT\nAS\nBEGIN\n  RETURN 1;\nEND;`
    case 'kingbase':
    case 'postgres':
    default:
      if (props.kind === 'oracle') {
        // Oracle 的 CREATE 语句里不能带 schema 前缀（建到哪个用户由当前会话决定）
        return 'CREATE OR REPLACE FUNCTION new_function RETURN NUMBER AS\nBEGIN\n  RETURN 1;\nEND;'
      }
      return `CREATE OR REPLACE FUNCTION ${name}()\nRETURNS void\nLANGUAGE plpgsql\nAS $$\nBEGIN\n\nEND;\n$$;`
  }
}

/**
 * 存储过程 / 包的建对象模板。
 * 同样是整段 DDL：名字在语句里，保存时解析。
 */
function sourceStub(): string {
  if (props.mode === 'package') {
    return props.kind === 'oracle'
      ? 'CREATE OR REPLACE PACKAGE new_package AS\n\nEND;'
      : 'CREATE PACKAGE new_package AS\n\nEND'
  }
  /*
   * Oracle 的类型 / 触发器 / 同义词：写一段能直接跑的最小骨架，名字占位 new_xxx。
   * 触发器挂表那一段必须用户自己改成真表名 —— 骨架里给 "TABLE" 这句
   * 一眼看得出要改哪里，比给一张空表更容易上手。
   * Oracle 的 CREATE 语句不能带 schema 前缀（建到哪个用户由当前会话决定）。
   */
  if (props.mode === 'type') {
    return 'CREATE OR REPLACE TYPE new_type AS OBJECT (\n  ID NUMBER\n);\n/'
  }
  if (props.mode === 'trigger') {
    return 'CREATE OR REPLACE TRIGGER new_trigger\nBEFORE INSERT ON "TABLE"\nFOR EACH ROW\nBEGIN\n  NULL;\nEND;\n/'
  }
  if (props.mode === 'synonym') {
    // 同义词是单条 DDL：Oracle 不接受结尾分号（PL/SQL 块才用 `end;` + `/`）
    return 'CREATE OR REPLACE SYNONYM new_synonym FOR "TABLE"'
  }
  if (props.kind === 'oracle') {
    return 'CREATE OR REPLACE PROCEDURE new_procedure AS\nBEGIN\n\nEND;'
  }
  if (props.kind === 'mysql' || props.kind === 'mariadb') {
    return 'CREATE DEFINER = CURRENT_USER PROCEDURE `new_procedure`()\nBEGIN\n  SELECT 1;\nEND;'
  }
  return 'CREATE PROCEDURE new_procedure AS\nBEGIN\n  SELECT 1\nEND'
}

/* ---------------------------------------------- 事件设计器（照 Navicat 实拍） */

/**
 * Navicat 事件设计器「计划」页的取值。
 *
 * 实拍：AT / EVERY 两个单选；AT 右边是时间表达式下拉（默认 CURRENT_TIMESTAMP），
 * 下面一行「+ INTERVAL [数字][单位]」；EVERY 右边是「数字 + 单位」；
 * 再往下是 STARTS / ENDS 两个可勾选的时间点，各自也能挂一个 + INTERVAL。
 * 单位下拉实拍八项：YEAR / QUARTER / MONTH / DAY / HOUR / MINUTE / WEEK / SECOND。
 */
const UNITS = ['YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'WEEK', 'SECOND']
const evPlan = reactive({
  mode: 'EVERY' as 'AT' | 'EVERY',
  atValue: 'CURRENT_TIMESTAMP',
  atInterval: false,
  atCount: 1,
  atUnit: 'DAY',
  everyCount: 1,
  everyUnit: 'DAY',
  starts: false,
  startsValue: '',
  startsInterval: false,
  startsCount: 1,
  startsUnit: 'DAY',
  ends: false,
  endsValue: '',
  endsInterval: false,
  endsCount: 1,
  endsUnit: 'DAY'
})
/** 设计器底部那一排，同样照实拍：定义者 / 状态 / ON COMPLETION */
const evOpt = reactive({
  definer: '',
  status: 'ENABLE' as 'ENABLE' | 'DISABLE' | 'DISABLE ON SLAVE',
  onCompletion: 'NOT PRESERVE' as 'NOT PRESERVE' | 'PRESERVE',
  comment: ''
})
const EV_STATUS = ['ENABLE', 'DISABLE', 'DISABLE ON SLAVE']
const EV_COMPLETION = ['NOT PRESERVE', 'PRESERVE']

const isEvent = computed(() => props.mode === 'event')

/** ON SCHEDULE 的那一段，按计划页的取值拼出来 */
function eventSchedule(): string {
  const p = evPlan
  const plus = (n: number, u: string) => ` + INTERVAL ${n || 1} ${u}`
  if (p.mode === 'AT') {
    const v = p.atValue.trim() || 'CURRENT_TIMESTAMP'
    const base = v.toUpperCase() === 'CURRENT_TIMESTAMP' ? 'CURRENT_TIMESTAMP' : `'${v}'`
    return `AT ${base}${p.atInterval ? plus(p.atCount, p.atUnit) : ''}`
  }
  let s = `EVERY ${p.everyCount || 1} ${p.everyUnit}`
  if (p.starts && p.startsValue.trim()) {
    s += `\n  STARTS '${p.startsValue.trim()}'${p.startsInterval ? plus(p.startsCount, p.startsUnit) : ''}`
  }
  if (p.ends && p.endsValue.trim()) {
    s += `\n  ENDS '${p.endsValue.trim()}'${p.endsInterval ? plus(p.endsCount, p.endsUnit) : ''}`
  }
  return s
}

/**
 * 事件的完整建语句。
 *
 * 子句顺序是 MySQL 规定的：ON SCHEDULE → ON COMPLETION → 状态 → COMMENT → DO。
 * 状态与 ON COMPLETION 总写出来（都是合法语法），这样预览和保存完全一致。
 */
const eventSql = computed(() => {
  if (!isEvent.value) return ''
  const name = form.name.trim() || '事件名'
  const definer = evOpt.definer.trim()
  const out = [
    `CREATE${definer ? ` DEFINER = ${definer}` : ''} EVENT \`${name}\``,
    `ON SCHEDULE ${eventSchedule()}`,
    `ON COMPLETION ${evOpt.onCompletion}`,
    evOpt.status,
  ]
  if (evOpt.comment.trim()) out.push(`COMMENT '${evOpt.comment.trim().replace(/'/g, "''")}'`)
  out.push(`DO ${form.query.trim() || 'SELECT 1'}`)
  return out.join('\n')
})

/** 函数 / 过程 / 包 / 事件：走设计器版面（不是模式的三页表单） */
const isSource = computed(() => isSourceMode(props.mode))
/** SQL 预览页的正文：事件是拼出来的，其余对象就是定义页那段 */
const sourcePreview = computed(() => (isEvent.value ? eventSql.value : form.query))

async function copySourceSql(): Promise<void> {
  try {
    await window.api.clipboard.write(sourcePreview.value)
    ElMessage.success('已复制')
  } catch {
    ElMessage.warning('复制失败，可以直接选中文本复制')
  }
}

/**
 * 从 CREATE FUNCTION / PROCEDURE / PACKAGE / EVENT 语句里取对象名。
 *
 * Navicat 没有名称输入框，名字只能从语句里读 —— 取关键字后面那个词，
 * 去掉引号和模式前缀（MySQL 的 drop 用的是裸名）。
 */
function nameFromDdl(sql: string): string {
  /*
   * TYPE / TRIGGER / SYNONYM 是 Oracle 那三类源码对象（类型、触发器、同义词）——
   * 它们的名字同样只写在语句里，没有独立的名称输入框。
   */
  const m = sql.match(
    /\b(?:FUNCTION|PROCEDURE|EVENT|TYPE|TRIGGER|SYNONYM|PACKAGE(?:\s+BODY)?)\s+(`[^`]+`|"[^"]+"|[\w$.]+)/i
  )
  if (!m) return ''
  return m[1].replace(/^[`"]|[`"]$/g, '').split('.').pop() ?? ''
}

/**
 * 编辑已有事件：把 SHOW CREATE EVENT 的完整语句拆回设计器各页。
 *
 * 语句形如
 *   CREATE DEFINER=`root`@`localhost` EVENT `e1`
 *   ON SCHEDULE EVERY 1 DAY STARTS '2026-01-01 00:00:00'
 *   ON COMPLETION NOT PRESERVE ENABLE COMMENT 'x' DO BEGIN … END
 * DO 之前是选项、之后是事件体 —— 所以先按 `DO` 切成两段，再各自按词法取。
 * 每项都是"匹配到才取"，缺省时保留 Navicat 的默认值。
 */
function parseEventDdl(sql: string): void {
  const text = sql.trim().replace(/;\s*$/, '')
  const doAt = text.search(/\bDO\b/i)
  const head = doAt >= 0 ? text.slice(0, doAt) : text
  form.query = doAt >= 0 ? text.slice(doAt).replace(/^\s*DO\b\s*/i, '').trim() : ''

  form.name = nameFromDdl(text)

  const df = text.match(
    /\bDEFINER\s*=\s*(`[^`]*`|'[^']*'|[\w$]+)\s*@\s*(`[^`]*`|'[^']*'|[\w$%.]+)/i
  )
  evOpt.definer = df ? `${df[1].replace(/[`']/g, '')}@${df[2].replace(/[`']/g, '')}` : ''

  const sch = head.match(
    /ON\s+SCHEDULE\s+([\s\S]*?)(?=\s+ON\s+COMPLETION\b|\s+DISABLE\b|\s+ENABLE\b|\s+COMMENT\b|$)/i
  )
  const s = (sch?.[1] ?? '').replace(/\s+/g, ' ').trim()
  if (/^AT\b/i.test(s)) {
    evPlan.mode = 'AT'
    const m = s.match(
      /^AT\s+(CURRENT_TIMESTAMP|'[^']*'|"[^"]*"|[^+\s]+)(?:\s*\+\s*INTERVAL\s+(\d+)\s+(\w+))?/i
    )
    if (m) {
      evPlan.atValue = m[1].replace(/^['"]|['"]$/g, '')
      evPlan.atInterval = !!m[2]
      if (m[2]) {
        evPlan.atCount = Number(m[2])
        evPlan.atUnit = m[3].toUpperCase()
      }
    }
  } else if (/^EVERY\b/i.test(s)) {
    evPlan.mode = 'EVERY'
    const m = s.match(/^EVERY\s+(\d+)\s+(\w+)([\s\S]*)$/i)
    if (m) {
      evPlan.everyCount = Number(m[1])
      evPlan.everyUnit = m[2].toUpperCase()
      const rest = m[3] ?? ''
      const st = rest.match(
        /STARTS\s+(?:'([^']*)'|"([^"]*)"|([^\s+]+))(?:\s*\+\s*INTERVAL\s+(\d+)\s+(\w+))?/i
      )
      if (st) {
        evPlan.starts = true
        evPlan.startsValue = st[1] ?? st[2] ?? st[3] ?? ''
        evPlan.startsInterval = !!st[4]
        if (st[4]) {
          evPlan.startsCount = Number(st[4])
          evPlan.startsUnit = st[5].toUpperCase()
        }
      }
      const en = rest.match(
        /ENDS\s+(?:'([^']*)'|"([^"]*)"|([^\s+]+))(?:\s*\+\s*INTERVAL\s+(\d+)\s+(\w+))?/i
      )
      if (en) {
        evPlan.ends = true
        evPlan.endsValue = en[1] ?? en[2] ?? en[3] ?? ''
        evPlan.endsInterval = !!en[4]
        if (en[4]) {
          evPlan.endsCount = Number(en[4])
          evPlan.endsUnit = en[5].toUpperCase()
        }
      }
    }
  }

  const oc = head.match(/ON\s+COMPLETION\s+(NOT\s+PRESERVE|PRESERVE)/i)
  evOpt.onCompletion = oc
    ? (oc[1].toUpperCase().replace(/\s+/g, ' ') as 'NOT PRESERVE' | 'PRESERVE')
    : 'NOT PRESERVE'

  const stt = head.match(/DISABLE\s+ON\s+SLAVE|\bENABLE\b|\bDISABLE\b/i)
  evOpt.status = stt
    ? (stt[0].toUpperCase().replace(/\s+/g, ' ') as 'ENABLE' | 'DISABLE' | 'DISABLE ON SLAVE')
    : 'ENABLE'

  const cm = head.match(/COMMENT\s+'((?:[^']|'')*)'/i)
  evOpt.comment = cm ? cm[1].replace(/''/g, "'") : ''
}

/**
 * 编辑已有的函数 / 过程 / 包：把 SHOW CREATE …（Oracle 读 DBA_SOURCE）的整段 DDL 读回来。
 *
 * 设计器没有名称格，名字本来就写在语句里 —— 读回来的语句直接铺在「定义」页，
 * 保存时再从语句里解析名字，和新建走同一条路。
 */
async function loadSource(): Promise<void> {
  if (!props.connId || !props.editingName) return
  loading.value = true
  try {
    const body = await store.withSid(props.connId, (sid) =>
      window.api.db.objectSource(sid, {
        objectKind: props.mode as 'function' | 'procedure' | 'package' | 'type' | 'trigger' | 'synonym',
        database: props.database,
        schema: props.schema ?? '',
        name: props.editingName!
      })
    )
    form.name = props.editingName
    form.query = body.sql
    note.value = body.note ?? ''
  } catch (err) {
    note.value = '读取对象定义失败：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

/** 编辑事件时读回完整语句并拆开；新建 / 非事件不做 */
async function loadEvent(): Promise<void> {
  if (!isEvent.value || !isEditing.value || !props.connId) return
  loading.value = true
  try {
    const body = await store.withSid(props.connId, (sid) =>
      window.api.db.objectSource(sid, {
        objectKind: 'event',
        database: props.database,
        schema: props.schema ?? '',
        name: props.editingName!
      })
    )
    parseEventDdl(body.sql)
    note.value = body.note ?? ''
  } catch (err) {
    note.value = '读取事件定义失败：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

function isSourceMode(m: Mode): boolean {
  return (
    m === 'function' ||
    m === 'procedure' ||
    m === 'package' ||
    m === 'event' ||
    m === 'type' ||
    m === 'trigger' ||
    m === 'synonym'
  )
}

// 每次打开都重置，避免上一次的输入带进来。
// immediate：标签模式下组件随标签一起挂载，modelValue 一开始就是 true，没有 false→true 的跳变
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    form.name = ''
    form.query =
      props.mode === 'function'
        ? functionStub()
        : props.mode === 'event'
          ? // 事件设计器的「定义」页只放事件体，整条 CREATE EVENT 由计划页 + 底部选项拼
            'SELECT 1'
          : isSourceMode(props.mode)
            ? sourceStub()
            : props.presetQuery ?? 'select 1'
    form.owner = ''
    form.comment = ''
    viewOpt.algorithm = ''
    viewOpt.definer = ''
    viewOpt.security = ''
    viewOpt.checkOption = ''
    viewOpt.owner = ''
    viewOpt.securityBarrier = false
    viewOpt.tablespace = ''
    viewOpt.withData = true
    viewOpt.refresh = ''
    viewOpt.refreshMode = ''
    viewTab.value = 'definition'
    rules.value = []
    rulesErr.value = ''
    ruleSel.value = -1
    srcTopTab.value = 'object'
    evSubTab.value = 'definition'
    Object.assign(evPlan, {
      mode: 'EVERY',
      atValue: 'CURRENT_TIMESTAMP',
      atInterval: false,
      atCount: 1,
      atUnit: 'DAY',
      everyCount: 1,
      everyUnit: 'DAY',
      starts: false,
      startsValue: '',
      startsInterval: false,
      startsCount: 1,
      startsUnit: 'DAY',
      ends: false,
      endsValue: '',
      endsInterval: false,
      endsCount: 1,
      endsUnit: 'DAY'
    })
    Object.assign(evOpt, {
      definer: '',
      status: 'ENABLE',
      onCompletion: 'NOT PRESERVE',
      comment: ''
    })
    orig.name = ''
    orig.owner = ''
    orig.comment = ''
    note.value = ''
    preview.value = { sql: [] }
    tab.value = 'general'
    if (props.mode === 'schema') void loadSchema()
    else if (isView.value && isEditing.value) void loadView()
    else if (props.mode === 'event' && isEditing.value) void loadEvent()
    else if (isSourceMode(props.mode) && isEditing.value) void loadSource()
  },
  { immediate: true }
)

/**
 * 读角色候选 + （编辑时）当前模式的属性。
 *
 * 两者失败互不牵连：角色读不出来只是所有者下拉空着（还能手输），
 * 属性读不出来就退回"只能改名"，而不是让整个表单打不开。
 */
async function loadSchema(): Promise<void> {
  if (!props.connId) return
  loading.value = true
  try {
    const connId = props.connId
    const r = await store.withSid(connId, async (sid) => {
      const [list, info] = await Promise.all([
        window.api.db.roles(sid).catch(() => [] as RoleInfo[]),
        isEditing.value
          ? window.api.db.schemaInfo(sid, props.database, props.editingName!)
          : Promise.resolve(null)
      ])
      return { list, info }
    })
    roles.value = r.list
      .map((x) => x.name)
      .filter((n) => !!n)
      .sort((a, b) => a.localeCompare(b))
    if (r.info) {
      note.value = r.info.note ?? ''
      form.name = r.info.name
      form.owner = r.info.owner ?? ''
      form.comment = r.info.comment ?? ''
      orig.name = form.name
      orig.owner = form.owner
      orig.comment = form.comment
    }
  } catch (err) {
    // 编辑时读不到属性，至少让人还能改名；新建时读不到角色，就纯手输
    note.value = '读取模式属性失败：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

function stripShell(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  // IPC 的错误是双层壳：Error invoking remote method 'x': Error: 真正的原因
  return raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
}

/**
 * 编辑视图：把 SHOW CREATE VIEW 的完整 DDL 拆成「定义 + 高级四项」。
 *
 * MySQL/MariaDB 的 SHOW CREATE VIEW 形如：
 *   CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER
 *          VIEW `v` AS select ... from ... WITH CASCADED CHECK OPTION
 * 主进程把开头改成了 `CREATE OR REPLACE`。这里按词法把四个选项摘出来，
 * 剩下的 `AS` 之后就是 SELECT 定义 —— 回填到设计器的对应格子里。
 * 选项可能缺省、顺序固定但都允许没有，所以每项都是"匹配到才取"。
 */
function parseViewDdl(sql: string): {
  algorithm: string
  definer: string
  security: string
  checkOption: string
  select: string
} {
  let rest = sql.trim().replace(/;\s*$/, '')
  const take = (re: RegExp): string => {
    const m = rest.match(re)
    if (!m) return ''
    rest = rest.replace(re, ' ').trim()
    return m[1] ?? ''
  }
  const algorithm = take(/\bALGORITHM\s*=\s*(UNDEFINED|MERGE|TEMPTABLE)\b/i)
  const definer = take(/\bDEFINER\s*=\s*((?:`[^`]*`|'[^']*'|[\w.$]+)\s*(?:@\s*(?:`[^`]*`|'[^']*'|[\w.%]+))?)/i)
  const security = take(/\bSQL\s+SECURITY\s+(DEFINER|INVOKER)\b/i)
  const checkOption = take(/\bWITH\s+(CASCADED|LOCAL)\s+CHECK\s+OPTION\b/i)
  // 去掉 CREATE [OR REPLACE] VIEW 名字，取 AS 之后
  const sel = rest.match(/\bAS\s+([\s\S]+)$/i)
  return {
    algorithm: algorithm.toUpperCase(),
    definer: definer.replace(/`/g, '').trim(),
    security: security.toUpperCase(),
    checkOption: checkOption.toUpperCase(),
    select: (sel?.[1] ?? rest).trim()
  }
}

/**
 * 编辑视图时读回定义回填设计器；非视图/新建不做。
 *
 * MySQL 的 SHOW CREATE VIEW 带四个选项，按词法拆进高级页；
 * PG / 金仓的 objectSource 给的是 `create or replace view x as <select>`，
 * 外面那层壳必须剥掉 —— 设计器的「定义」页只放 SELECT，保存时后端会重新套壳，
 * 不剥就成了 `CREATE VIEW x AS create or replace view x as select …`。
 */
async function loadView(): Promise<void> {
  if (!isView.value || !isEditing.value || !props.connId) return
  loading.value = true
  try {
    const body = await store.withSid(props.connId, (sid) =>
      window.api.db.objectSource(sid, {
        objectKind: isMatview.value ? 'matview' : 'view',
        database: props.database,
        schema: props.schema ?? '',
        name: props.editingName!
      })
    )
    form.name = props.editingName!
    orig.name = form.name
    if (isMysqlView.value) {
      const p = parseViewDdl(body.sql)
      form.query = p.select
      viewOpt.algorithm = p.algorithm
      viewOpt.definer = p.definer
      viewOpt.security = p.security
      viewOpt.checkOption = p.checkOption
    } else {
      form.query = stripViewShell(body.sql)
    }
    note.value = body.note ?? ''
    if (isMatview.value) await loadMatviewMeta()
    else if (isPgView.value) await loadViewMeta()
  } catch (err) {
    note.value = `读取${isMatview.value ? '实体化视图' : '视图'}定义失败：` + stripShell(err)
  } finally {
    loading.value = false
  }
}

/** 把 `create materialized view "s"."m" as` / `create or replace view … as` 这层壳剥掉 */
function stripViewShell(sql: string): string {
  const t = sql.trim().replace(/;\s*$/, '')
  const m = t.match(/^create\s+(?:or\s+replace\s+)?(?:materialized\s+)?view\s+[\s\S]*?\bas\b/i)
  return m ? t.slice(m[0].length).trim() : t
}

/**
 * 实体化视图的属性回填，两套字典：
 *   · PG / 金仓：所有者 / 表空间 / 注释在 pg_class 与 pg_tablespace 里；
 *     "是否已填充"无法可靠反推（relispopulated 只表示当前可读，不代表意图），
 *     所以 WITH DATA 一律按默认 true 展示，不假装读到了。
 *   · Oracle / 达梦：ALL_MVIEWS 的 REFRESH_METHOD / REFRESH_MODE / TABLESPACE_NAME；
 *     注释在 Oracle 的 ALL_MVIEW_COMMENTS（达梦没有，跳过）。
 */
async function loadMatviewMeta(): Promise<void> {
  if (!props.connId || !props.editingName) return
  const name = props.editingName
  try {
    if (isPgView.value) {
      const reg = pgRegclass(props.schema ?? '', name)
      const r = await store.withSid(props.connId, (sid) =>
        window.api.sql.execute(
          sid,
          `select pg_get_userbyid(c.relowner) as owner,
                  coalesce(t.spcname, '') as tablespace,
                  coalesce(obj_description(c.oid, 'pg_class'), '') as comment
             from pg_class c
             left join pg_tablespace t on t.oid = c.reltablespace
            where c.oid = ${reg}`,
          1
        )
      )
      const row = r.results[0]
      if (row?.error) throw new Error(row.error)
      const cells = row?.rows?.[0] ?? []
      viewOpt.owner = String(cells[0] ?? '')
      viewOpt.tablespace = String(cells[1] ?? '')
      form.comment = String(cells[2] ?? '')
      orig.owner = viewOpt.owner
      orig.comment = form.comment
      await loadViewRoles()
      return
    }
    // Oracle / 达梦
    const ownerLit = `'${(props.schema ?? '').toUpperCase().replaceAll("'", "''")}'`
    const nameLit = `'${name.toUpperCase().replaceAll("'", "''")}'`
    const r = await store.withSid(props.connId, (sid) =>
      window.api.sql.execute(
        sid,
        `select refresh_method, refresh_mode, coalesce(tablespace_name, '') as ts
           from all_mviews where owner = ${ownerLit} and mview_name = ${nameLit}`,
        1
      )
    )
    const row = r.results[0]
    if (row?.error) throw new Error(row.error)
    const cells = row?.rows?.[0] ?? []
    viewOpt.refresh = String(cells[0] ?? '').toUpperCase()
    const rm = String(cells[1] ?? '').toUpperCase()
    viewOpt.refreshMode = rm === 'DEMAND' ? 'ON DEMAND' : rm === 'COMMIT' ? 'ON COMMIT' : ''
    if (props.kind === 'oracle') {
      try {
        const c = await store.withSid(props.connId, (sid) =>
          window.api.sql.execute(
            sid,
            `select coalesce(comments, '') from all_mview_comments
              where owner = ${ownerLit} and mview_name = ${nameLit}`,
            1
          )
        )
        form.comment = String(c.results[0]?.rows?.[0]?.[0] ?? '')
        orig.comment = form.comment
      } catch {
        /* 没有 ALL_MVIEW_COMMENTS 权限就算了，注释页留空不影响保存 */
      }
    }
  } catch (err) {
    note.value = '读取实体化视图属性失败：' + stripShell(err)
  }
}

/**
 * PG / 金仓：把已在库里的视图属性读回「高级 / 注释」页。
 *
 * reloptions 是 `{security_barrier=true,check_option=cascaded}` 这种数组，
 * 这里拼成逗号串再按 key=value 找；读不到就留空（等同"不改变"）。
 */
async function loadViewMeta(): Promise<void> {
  if (!props.connId || !isPgView.value) return
  const name = props.editingName
  if (!name) return
  const reg = pgRegclass(props.schema ?? '', name)
  try {
    const r = await store.withSid(props.connId, (sid) =>
      window.api.sql.execute(
        sid,
        `select pg_get_userbyid(c.relowner) as owner,
                coalesce(array_to_string(c.reloptions, ','), '') as opts,
                coalesce(obj_description(c.oid, 'pg_class'), '') as comment
           from pg_class c
          where c.oid = ${reg}`,
        1
      )
    )
    const row = r.results[0]
    if (row?.error) throw new Error(row.error)
    const cells = row?.rows?.[0] ?? []
    viewOpt.owner = String(cells[0] ?? '')
    const opts = String(cells[1] ?? '')
    const pick = (k: string): string => {
      const hit = opts.split(',').find((x) => x.trim().startsWith(`${k}=`))
      return hit ? hit.split('=')[1].trim() : ''
    }
    const co = pick('check_option').toUpperCase()
    viewOpt.checkOption = co === 'CASCADED' || co === 'LOCAL' ? co : ''
    viewOpt.securityBarrier = pick('security_barrier').toLowerCase() === 'true'
    form.comment = String(cells[2] ?? '')
    orig.owner = viewOpt.owner
    orig.comment = form.comment
  } catch (err) {
    note.value = '读取视图属性失败：' + stripShell(err)
  }
  // 所有者下拉的候选：读不到就只留空（还能手输）
  await loadViewRoles()
}

/** 所有者下拉的候选角色清单（视图与实体化视图共用） */
async function loadViewRoles(): Promise<void> {
  if (!props.connId) return
  try {
    const list = await store.withSid(props.connId, (sid) =>
      window.api.db.roles(sid).catch(() => [] as RoleInfo[])
    )
    roles.value = list
      .map((x) => x.name)
      .filter((n) => !!n)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    /* 没有角色字典权限就拉倒 */
  }
}

/** 拼一个 regclass 字面量：'"模式"."视图"'（引号内的引号翻倍，单引号同理） */
function pgRegclass(schema: string, name: string): string {
  const qi = (n: string) => `"${n.replaceAll('"', '""')}"`
  const full = schema ? `${qi(schema)}.${qi(name)}` : qi(name)
  return `'${full.replaceAll("'", "''")}'::regclass`
}

/**
 * 「规则」页的内容：PG 的视图本身就是一条 ON SELECT DO INSTEAD 规则，
 * 枚举 pg_rewrite 就能把规则连同定义一起列出来（Navicat 那五列同源）。
 */
async function loadViewRules(): Promise<void> {
  if (!props.connId || !isPgView.value || !props.editingName) return
  if (rules.value.length || rulesLoading.value) return
  rulesLoading.value = true
  rulesErr.value = ''
  const reg = pgRegclass(props.schema ?? '', props.editingName)
  try {
    const r = await store.withSid(props.connId, (sid) =>
      window.api.sql.execute(
        sid,
        `select r.rulename::text as name,
                r.oid::text as oid,
                case r.ev_type
                  when '1' then 'SELECT' when '2' then 'UPDATE'
                  when '3' then 'INSERT' when '4' then 'DELETE'
                  else r.ev_type::text end as event,
                case when r.is_instead then '是' else '否' end as instead,
                coalesce(obj_description(r.oid, 'pg_rewrite'), '') as comment,
                pg_get_ruledef(r.oid) as definition
           from pg_rewrite r
          where r.ev_class = ${reg}
          order by r.rulename`,
        200
      )
    )
    const res = r.results[0]
    if (res?.error) throw new Error(res.error)
    rules.value = (res?.rows ?? []).map((x) => ({
      name: String(x[0] ?? ''),
      oid: String(x[1] ?? ''),
      event: String(x[2] ?? ''),
      instead: String(x[3] ?? ''),
      comment: String(x[4] ?? ''),
      definition: String(x[5] ?? '')
    }))
    ruleSel.value = rules.value.length ? 0 : -1
  } catch (err) {
    rulesErr.value = '读取规则失败：' + stripShell(err)
  } finally {
    rulesLoading.value = false
  }
}

watch(viewTab, (t) => {
  if (t === 'rules') void loadViewRules()
})

async function copySql(): Promise<void> {
  const text = preview.value.sql.join('\n')
  if (!text) return
  try {
    await window.api.clipboard.write(text)
    ElMessage.success('已复制')
  } catch {
    ElMessage.warning('复制失败，可以直接选中文本复制')
  }
}

/** 视图 SQL 预览页的复制：复制前端拼出的那条 CREATE VIEW 示意 */
async function copyViewSql(): Promise<void> {
  try {
    await window.api.clipboard.write(viewPreviewSql.value)
    ElMessage.success('已复制')
  } catch {
    ElMessage.warning('复制失败，可以直接选中文本复制')
  }
}

async function submit(): Promise<void> {
  const isSrc = isSourceMode(props.mode)
  /*
   * 函数 / 过程 / 包没有「名称」输入框（Navicat 也没有）：名字写在 CREATE 语句里，
   * 这里把它解析出来 —— 主进程按名字做 DROP … IF EXISTS，名字错了会删错对象。
   * 事件是拼出来的，名字仍来自设计器顶部那一格。
   */
  const name = isSrc && props.mode !== 'event' ? nameFromDdl(form.query) : form.name.trim()
  if (!name) {
    ElMessage.warning(
      isSrc && props.mode !== 'event'
        ? '语句里没找到对象名：请按 CREATE FUNCTION 名字(…) 的写法把名字补上'
        : '名称不能为空'
    )
    return
  }
  let payload: {
    name: string
    query?: string
    owner?: string
    comment?: string
    viewOptions?: {
      algorithm?: string
      definer?: string
      security?: string
      checkOption?: string
      owner?: string
      securityBarrier?: boolean
    }
    matviewOptions?: {
      owner?: string
      tablespace?: string
      withData?: boolean
      refresh?: string
      refreshMode?: string
    }
  }
  if (props.mode === 'schema') {
    if (isEditing.value && !dirty.value) {
      ElMessage.info('没有需要保存的修改')
      return
    }
    payload = {
      name,
      owner: isEditing.value
        ? form.owner !== orig.owner
          ? form.owner.trim()
          : undefined
        : form.owner.trim() || undefined,
      comment: canComment.value
        ? isEditing.value
          ? form.comment !== orig.comment
            ? form.comment
            : undefined
          : form.comment.trim()
            ? form.comment
            : undefined
        : undefined
    }
  } else {
    const withSql = isView.value || isSrc
    // 事件：整条 CREATE EVENT 由「计划」页 + 底部选项拼出来；其余对象就是编辑器里那段
    const query = props.mode === 'event' ? eventSql.value : form.query
    if (withSql && !query.trim()) {
      const label: Record<string, string> = {
        view: '视图定义',
        matview: '实体化视图定义',
        function: '函数定义',
        procedure: '过程定义',
        package: '包定义',
        event: '事件定义',
        type: '类型定义',
        trigger: '触发器定义',
        synonym: '同义词定义'
      }
      ElMessage.warning(`${label[props.mode] ?? '定义'}不能为空`)
      return
    }
    payload = { name, query: withSql ? query : undefined }
    /*
     * 「高级」页按方言各发一份：
     *   · 普通视图，MySQL / MariaDB：算法 / 定义者 / 安全性 / 检查选项；
     *   · 普通视图，PG / 金仓：所有者 / 检查选项 / 安全屏障；
     *   · 实体化视图，PG / 金仓：所有者 / 表空间 / 是否立刻填充；
     *   · 实体化视图，Oracle / 达梦：刷新方式 / 刷新时机。
     * 注释单独走 payload.comment，后端按对象类型拼 COMMENT ON …
     */
    if (isMatview.value) {
      payload.matviewOptions = isPgView.value
        ? {
            owner: viewOpt.owner.trim() || undefined,
            tablespace: viewOpt.tablespace.trim() || undefined,
            withData: viewOpt.withData
          }
        : {
            refresh: viewOpt.refresh || undefined,
            refreshMode: viewOpt.refreshMode || undefined
          }
    } else if (isMysqlView.value) {
      payload.viewOptions = {
        algorithm: viewOpt.algorithm || undefined,
        definer: viewOpt.definer.trim() || undefined,
        security: viewOpt.security || undefined,
        checkOption: viewOpt.checkOption || undefined
      }
    } else if (isPgView.value) {
      payload.viewOptions = {
        owner: viewOpt.owner.trim() || undefined,
        checkOption: viewOpt.checkOption || undefined,
        securityBarrier: viewOpt.securityBarrier || undefined
      }
    }
    if (canCommentOfView.value) payload.comment = form.comment
  }

  saving.value = true
  try {
    // await 父组件的异步 handler：DDL 在主进程串行排队时，loading 要一直挂着
    await props.submit(payload)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <EditorFrame @close="emit('close')">
    <template #bar>
      <div class="tb">
        <button
          class="tbtn save"
          :disabled="saving || (mode === 'schema' && isEditing && !dirty)"
          :title="isEditing ? '执行变更语句' : '执行建对象的语句'"
          @click="submit"
        >
          <el-icon :class="{ 'thbd-spin': saving }"><Loading v-if="saving" /><DocumentChecked v-else /></el-icon>
          <span>{{ saving ? '保存中…' : isEditing ? '保存' : '创建' }}</span>
        </button>
      </div>
    </template>

    <!-- ======================================================== 模式：三页 -->
    <template v-if="mode === 'schema'">
      <div class="nv-tabs">
        <button class="nv-tab" :class="{ on: tab === 'general' }" @click="tab = 'general'">常规</button>
        <button
          v-if="canComment"
          class="nv-tab"
          :class="{ on: tab === 'comment' }"
          @click="tab = 'comment'"
        >
          注释
        </button>
        <button class="nv-tab" :class="{ on: tab === 'sql' }" @click="tab = 'sql'">SQL 预览</button>
      </div>

      <div v-if="loading" class="pane-loading">正在读取模式属性…</div>

      <template v-else>
        <!-- 常规：模式名 + 所有者 -->
        <el-form v-show="tab === 'general'" label-width="84px" class="sform">
          <el-form-item label="模式名称" required>
            <el-input
              v-model="form.name"
              :disabled="!canRename"
              placeholder="例如 landrevive"
              maxlength="63"
              autofocus
              @keyup.enter="submit"
            />
            <p v-if="canRename" class="hint">改这一项等于执行 ALTER SCHEMA … RENAME TO</p>
            <p v-else class="hint">达梦的模式名与用户名绑定，不能修改</p>
          </el-form-item>
          <el-form-item label="所有者">
            <el-select
              v-model="form.owner"
              filterable
              allow-create
              default-first-option
              clearable
              placeholder="默认当前用户"
            >
              <el-option v-for="o in roles" :key="o" :label="o" :value="o" />
            </el-select>
            <!-- 达梦的 CREATE SCHEMA 必须带 AUTHORIZATION，留空会被服务端拒 -->
            <p v-if="kind === 'dm'" class="hint warn">达梦的模式必须绑定一个所有者，这一项要填</p>
            <p v-else class="hint">留空表示跟随连接身份，不额外发 ALTER OWNER</p>
          </el-form-item>
          <p v-if="note" class="hint warn">{{ note }}</p>
        </el-form>

        <!-- 注释：COMMENT ON SCHEMA -->
        <div v-show="tab === 'comment'" class="pane">
          <el-input
            v-model="form.comment"
            type="textarea"
            :rows="7"
            maxlength="2000"
            show-word-limit
            placeholder="这个模式是干什么的（保存在 COMMENT ON SCHEMA 上，不是本地备注）"
          />
          <p class="hint">
            清空并保存会发 <code>COMMENT ON SCHEMA … IS NULL</code>，把已有注释删掉
          </p>
        </div>

        <!-- SQL 预览：真正会执行的语句，来自主进程同一份 buildDdl -->
        <div v-show="tab === 'sql'" class="pane">
          <div class="sqlhead">
            <span class="sqlh">将执行的语句</span>
            <button class="tbtn mini" :disabled="!preview.sql.length" title="复制全部" @click="copySql">
              <el-icon><CopyDocument /></el-icon><span>复制</span>
            </button>
          </div>
          <pre v-if="preview.sql.length" class="sqlp selectable">{{ preview.sql.join(';\n\n') }};</pre>
          <p v-else-if="preview.error" class="sqlp err selectable">{{ preview.error }}</p>
          <p v-else class="sqlp empty">{{ emptyHint }}</p>
          <p class="hint">预览与保存走同一条生成路径，这里少一句，执行时也会少一句</p>
        </div>
      </template>
    </template>

    <!--
      ============================== 视图：照 Navicat 视图设计器的页结构
      Navicat 18 在 PostgreSQL 上实拍（2026-11-24）：一排平铺五个页签
      「定义 / 规则 / 高级 / 注释 / SQL 预览」，没有「对象」那层外壳。
        · 定义：SELECT 定义（Navicat 那格是可视化建视图的画布，我们直接给 SQL 编辑器）
        · 规则：名称 / OID / 事件 / 代替执行 / 注释 + 选中的那条的完整定义（只有 PG 系有）
        · 高级：MySQL = 算法 / 定义者 / 安全性 / 检查选项；
                PG = 所有者 / 检查选项 / 安全屏障
        · 注释：COMMENT ON VIEW
      工具栏的「预览 / 解释 / 视图创建工具 / 美化 SQL」按用户要求不做。
    -->
    <template v-else-if="mode === 'view' || mode === 'matview'">
      <div class="nv-tabs">
        <button
          class="nv-tab"
          :class="{ on: viewTab === 'definition' }"
          @click="viewTab = 'definition'"
        >
          定义
        </button>
        <button
          v-if="isPgView && !isMatview"
          class="nv-tab"
          :class="{ on: viewTab === 'rules' }"
          @click="viewTab = 'rules'"
        >
          规则
        </button>
        <button class="nv-tab" :class="{ on: viewTab === 'advanced' }" @click="viewTab = 'advanced'">
          高级
        </button>
        <button class="nv-tab" :class="{ on: viewTab === 'comment' }" @click="viewTab = 'comment'">
          注释
        </button>
        <button class="nv-tab" :class="{ on: viewTab === 'sql' }" @click="viewTab = 'sql'">
          SQL 预览
        </button>
      </div>

      <p v-if="loading" class="pane-loading">
        正在读取{{ isMatview ? '实体化视图' : '视图' }}定义…
      </p>

      <!-- 定义页：名称 + SELECT 定义，编辑器用主编辑器那个（高亮/补全/括号配对都在） -->
      <el-form v-show="viewTab === 'definition'" label-width="64px" class="view-form">
        <el-form-item label="名称">
          <el-input
            v-model="form.name"
            :placeholder="isMatview ? '实体化视图名称' : '视图名称'"
            maxlength="63"
          />
        </el-form-item>
        <el-form-item label="定义">
          <div class="sql-box">
            <SqlEditor
              v-model="form.query"
              :kind="kind"
              :dark="store.theme === 'dark'"
              :font-size="store.config.settings.fontSize"
              :run-on-enter="false"
              :functions="store.functions"
              :structure="store.structure"
            />
          </div>
        </el-form-item>
      </el-form>

      <!-- 规则页（PG / 金仓）：视图本身就是一条 ON SELECT DO INSTEAD 规则，这里只读列出 -->
      <div v-show="viewTab === 'rules'" class="vrules">
        <p v-if="!isEditing" class="hint iv-hint">
          新视图还没有规则；保存之后 PG 会自动给它建一条 `_RETURN`（ON SELECT DO INSTEAD）
        </p>
        <p v-else-if="rulesLoading" class="pane-loading">正在读取规则…</p>
        <p v-else-if="rulesErr" class="hint iv-hint err">{{ rulesErr }}</p>
        <template v-else>
          <table class="vr-tb">
            <thead>
              <tr>
                <th class="c-name">名称</th>
                <th class="c-oid">OID</th>
                <th class="c-ev">事件</th>
                <th class="c-instead">代替执行</th>
                <th>注释</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(r, i) in rules"
                :key="r.oid"
                :class="{ on: i === ruleSel }"
                @click="ruleSel = i"
              >
                <td class="c-name">{{ r.name }}</td>
                <td class="c-oid">{{ r.oid }}</td>
                <td class="c-ev">{{ r.event }}</td>
                <td class="c-instead">{{ r.instead }}</td>
                <td class="c-cmt" :title="r.comment">{{ r.comment }}</td>
              </tr>
              <tr v-if="!rules.length">
                <td class="vr-empty" colspan="5">这个视图上没有规则</td>
              </tr>
            </tbody>
          </table>
          <div class="vr-def">
            <span class="vr-lb">定义</span>
            <pre class="vr-sql selectable">{{ ruleDefinition || '—' }}</pre>
          </div>
          <p class="hint iv-hint">
            规则只读展示：改规则要写 CREATE RULE，属于低频运维，在查询标签里发更直接
          </p>
        </template>
      </div>

      <!-- 高级页：两套方言字段不同，按库给 -->
      <el-form v-show="viewTab === 'advanced'" label-width="96px" class="view-form view-adv">
        <!-- 实体化视图 · PG / 金仓：所有者 / 表空间 / 是否填充 -->
        <template v-if="isMatview && isPgView">
          <el-form-item label="所有者">
            <el-select
              v-model="viewOpt.owner"
              filterable
              clearable
              allow-create
              default-first-option
              :reserve-keyword="false"
              placeholder="留空 = 当前用户"
              title="对应 ALTER MATERIALIZED VIEW … OWNER TO，建完后单独发一条"
            >
              <el-option v-for="r in roles" :key="r" :label="r" :value="r" />
            </el-select>
          </el-form-item>
          <el-form-item label="表空间">
            <el-input v-model="viewOpt.tablespace" placeholder="留空 = 数据库默认表空间" />
          </el-form-item>
          <el-form-item label="数据填充">
            <el-radio-group v-model="viewOpt.withData">
              <el-radio :value="true">WITH DATA（建完立刻填充）</el-radio>
              <el-radio :value="false">WITH NO DATA（先建空壳）</el-radio>
            </el-radio-group>
            <p class="hint">
              WITH NO DATA 建出来是不可查询状态，要先执行 REFRESH MATERIALIZED VIEW 才能查
            </p>
          </el-form-item>
        </template>
        <!-- 实体化视图 · Oracle / 达梦：刷新方式 / 刷新时机 -->
        <template v-else-if="isOraLikeMv">
          <el-form-item label="刷新方式">
            <el-select v-model="viewOpt.refresh" clearable placeholder="默认（COMPLETE）">
              <el-option v-for="r in MV_REFRESH" :key="r" :label="r" :value="r" />
            </el-select>
          </el-form-item>
          <el-form-item label="刷新时机">
            <el-select v-model="viewOpt.refreshMode" clearable placeholder="默认（ON DEMAND）">
              <el-option v-for="r in MV_REFRESH_MODES" :key="r" :label="r" :value="r" />
            </el-select>
          </el-form-item>
          <p class="hint">
            FAST 需要基表上先建物化视图日志；ON COMMIT 要求基表在同一库且能快速刷新，否则建的时候会报错
          </p>
        </template>
        <template v-else-if="isMysqlView">
          <el-form-item label="算法">
            <el-select v-model="viewOpt.algorithm" clearable placeholder="默认">
              <el-option v-for="a in ALGORITHMS" :key="a" :label="a" :value="a" />
            </el-select>
          </el-form-item>
          <el-form-item label="定义者">
            <el-input v-model="viewOpt.definer" placeholder="例如 root@localhost，留空用当前用户" />
          </el-form-item>
          <el-form-item label="安全性">
            <el-select v-model="viewOpt.security" clearable placeholder="默认">
              <el-option v-for="s in SECURITIES" :key="s" :label="s" :value="s" />
            </el-select>
          </el-form-item>
          <el-form-item label="检查选项">
            <el-select v-model="viewOpt.checkOption" clearable placeholder="默认">
              <el-option v-for="c in CHECK_OPTIONS" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
        </template>
        <template v-else-if="isPgView">
          <el-form-item label="所有者">
            <el-select
              v-model="viewOpt.owner"
              filterable
              clearable
              allow-create
              default-first-option
              :reserve-keyword="false"
              placeholder="留空 = 当前用户"
              title="对应 ALTER VIEW … OWNER TO，保存时单独发一条"
            >
              <el-option v-for="r in roles" :key="r" :label="r" :value="r" />
            </el-select>
          </el-form-item>
          <el-form-item label="检查选项">
            <el-select v-model="viewOpt.checkOption" clearable placeholder="默认">
              <el-option v-for="c in CHECK_OPTIONS" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item label="安全屏障">
            <el-checkbox v-model="viewOpt.securityBarrier">
              启用安全屏障（WITH security_barrier = true）
            </el-checkbox>
            <p class="hint">开启后优化器不会把带泄漏风险的函数条件下推，代价是部分查询计划变差</p>
          </el-form-item>
        </template>
        <p v-else class="hint">当前数据库类型的视图没有这几项配置</p>
      </el-form>

      <!-- 注释页：Navicat 是一整块文本区 -->
      <div v-show="viewTab === 'comment'" class="pane">
        <el-input
          v-if="canCommentOfView"
          v-model="form.comment"
          type="textarea"
          :rows="8"
          resize="none"
          :placeholder="
            isMatview
              ? '实体化视图注释（保存时发 COMMENT ON MATERIALIZED VIEW … IS \'…\'）'
              : '视图注释（保存时发 COMMENT ON VIEW … IS \'…\'）'
          "
        />
        <p v-else class="hint iv-hint">
          <template v-if="isMatview">
            这个库没有实体化视图注释：达梦没有 COMMENT ON MATERIALIZED VIEW
          </template>
          <template v-else>
            这个库没有视图注释：MySQL 的 CREATE VIEW 不收注释，SQL Server 要挂扩展属性
          </template>
        </p>
      </div>

      <!-- SQL 预览页：与保存同一套语法的实时示意 -->
      <div v-show="viewTab === 'sql'" class="pane">
        <div class="sqlhead">
          <span class="sqlh">将执行的语句</span>
          <button class="tbtn mini" title="复制全部" @click="copyViewSql">
            <el-icon><CopyDocument /></el-icon><span>复制</span>
          </button>
        </div>
        <pre class="sqlp selectable">{{ viewPreviewSql }}</pre>
        <p v-if="isMatview && isEditing" class="hint warn">
          实体化视图不支持 CREATE OR REPLACE：保存时会先 DROP MATERIALIZED VIEW 再重建。
          对象上的授权会丢失；如果有别的对象依赖它，DROP 会被拒绝，需要先处理依赖。
        </p>
        <p v-else class="hint">
          高级页与注释页的改动会实时反映在这里；真正执行的是主进程生成的同一条语句
        </p>
      </div>
    </template>

    <!--
      ==================== 函数 / 过程 / 包 / 事件：照 Navicat 设计器
      实拍（18.0.8，本地 MariaDB）：
        · 函数 / 过程：顶层「对象 / SQL 预览」，对象页里只有「定义」一页，
          定义页是整段 CREATE 语句，**没有名称输入框**（名字在语句里）。
        · 事件：顶层同样是「对象 / SQL 预览」，对象页下三页「定义 / 计划 / 注释」，
          窗口底部一排「定义者 / 状态 / ON COMPLETION」。
      工具栏的「运行 / 停止」按之前的约定不做。
    -->
    <template v-else-if="isSource">
      <div class="nv-tabs">
        <button class="nv-tab" :class="{ on: srcTopTab === 'object' }" @click="srcTopTab = 'object'">
          对象
        </button>
        <button class="nv-tab" :class="{ on: srcTopTab === 'sql' }" @click="srcTopTab = 'sql'">
          SQL 预览
        </button>
      </div>

      <p v-if="loading" class="pane-loading">正在读取对象定义…</p>

      <template v-if="!loading && srcTopTab === 'object'">
        <!-- 二级页签只有「事件」才有意义（定义 / 计划 / 注释）：
             函数、过程、包只有一格定义，单独再排一条只有一项的页签条只是噪音。 -->
        <div v-if="isEvent" class="nv-tabs inline">
          <button
            class="nv-tab"
            :class="{ on: evSubTab === 'definition' }"
            @click="evSubTab = 'definition'"
          >
            定义
          </button>
          <button class="nv-tab" :class="{ on: evSubTab === 'plan' }" @click="evSubTab = 'plan'">
            计划
          </button>
          <button
            class="nv-tab"
            :class="{ on: evSubTab === 'comment' }"
            @click="evSubTab = 'comment'"
          >
            注释
          </button>
        </div>

        <!-- 定义：函数 / 过程 / 包 = 整段 DDL；事件 = 事件体 -->
        <div v-show="!isEvent || evSubTab === 'definition'" class="src-def">
          <el-form v-if="isEvent" label-width="64px" class="view-form ev-name">
            <el-form-item label="名称">
              <el-input v-model="form.name" placeholder="事件名称" maxlength="63" autofocus />
            </el-form-item>
          </el-form>
          <div class="sql-box tall">
            <SqlEditor
              v-model="form.query"
              :kind="kind"
              :dark="store.theme === 'dark'"
              :font-size="store.config.settings.fontSize"
              :run-on-enter="false"
              :functions="store.functions"
              :structure="store.structure"
            />
          </div>
          <p v-if="!isEvent" class="hint">
            名字写在语句里：保存时从 CREATE 语句中解析（Navicat 的这几类设计器也没有单独的名称格）
          </p>
          <p v-if="note" class="hint warn">{{ note }}</p>
        </div>

        <!-- 计划：Navicat 的 AT / EVERY 构造器 -->
        <div v-if="isEvent" v-show="evSubTab === 'plan'" class="pane plan">
          <div class="prow">
            <el-radio v-model="evPlan.mode" value="AT">AT</el-radio>
            <el-select
              v-model="evPlan.atValue"
              filterable
              allow-create
              default-first-option
              class="pv"
              :disabled="evPlan.mode !== 'AT'"
            >
              <el-option label="CURRENT_TIMESTAMP" value="CURRENT_TIMESTAMP" />
            </el-select>
          </div>
          <div class="prow sub">
            <el-checkbox v-model="evPlan.atInterval" :disabled="evPlan.mode !== 'AT'">
              + INTERVAL
            </el-checkbox>
            <el-input-number
              v-model="evPlan.atCount"
              :min="1"
              :controls="false"
              class="pn"
              :disabled="evPlan.mode !== 'AT' || !evPlan.atInterval"
            />
            <el-select v-model="evPlan.atUnit" class="pu" :disabled="evPlan.mode !== 'AT' || !evPlan.atInterval">
              <el-option v-for="u in UNITS" :key="u" :label="u" :value="u" />
            </el-select>
          </div>

          <div class="prow">
            <el-radio v-model="evPlan.mode" value="EVERY">EVERY</el-radio>
            <el-input-number v-model="evPlan.everyCount" :min="1" :controls="false" class="pn" />
            <el-select v-model="evPlan.everyUnit" class="pu">
              <el-option v-for="u in UNITS" :key="u" :label="u" :value="u" />
            </el-select>
          </div>

          <div class="prow sub">
            <el-checkbox v-model="evPlan.starts">STARTS</el-checkbox>
            <el-input
              v-model="evPlan.startsValue"
              class="pv"
              :disabled="!evPlan.starts"
              placeholder="2026-01-01 00:00:00"
            />
            <el-checkbox v-model="evPlan.startsInterval" :disabled="!evPlan.starts">+ INTERVAL</el-checkbox>
            <el-input-number
              v-model="evPlan.startsCount"
              :min="1"
              :controls="false"
              class="pn"
              :disabled="!evPlan.starts || !evPlan.startsInterval"
            />
            <el-select
              v-model="evPlan.startsUnit"
              class="pu"
              :disabled="!evPlan.starts || !evPlan.startsInterval"
            >
              <el-option v-for="u in UNITS" :key="u" :label="u" :value="u" />
            </el-select>
          </div>

          <div class="prow sub">
            <el-checkbox v-model="evPlan.ends">ENDS</el-checkbox>
            <el-input
              v-model="evPlan.endsValue"
              class="pv"
              :disabled="!evPlan.ends"
              placeholder="2026-12-31 00:00:00"
            />
            <el-checkbox v-model="evPlan.endsInterval" :disabled="!evPlan.ends">+ INTERVAL</el-checkbox>
            <el-input-number
              v-model="evPlan.endsCount"
              :min="1"
              :controls="false"
              class="pn"
              :disabled="!evPlan.ends || !evPlan.endsInterval"
            />
            <el-select
              v-model="evPlan.endsUnit"
              class="pu"
              :disabled="!evPlan.ends || !evPlan.endsInterval"
            >
              <el-option v-for="u in UNITS" :key="u" :label="u" :value="u" />
            </el-select>
          </div>

          <p class="hint">计划页只改 ON SCHEDULE 那一段，事件体仍在「定义」页；改完可到 SQL 预览核对整条语句</p>
        </div>

        <!-- 注释：事件独有，对应 COMMENT '…' -->
        <div v-if="isEvent" v-show="evSubTab === 'comment'" class="pane">
          <el-input
            v-model="evOpt.comment"
            type="textarea"
            :rows="7"
            maxlength="2000"
            show-word-limit
            placeholder="这个事件是干什么的（写进 CREATE EVENT … COMMENT '…'）"
          />
        </div>
      </template>

      <!-- SQL 预览：事件是拼出来的整条语句，其余对象就是定义页那段 -->
      <div v-if="!loading" v-show="srcTopTab === 'sql'" class="pane">
        <div class="sqlhead">
          <span class="sqlh">将执行的语句</span>
          <button class="tbtn mini" title="复制全部" @click="copySourceSql">
            <el-icon><CopyDocument /></el-icon><span>复制</span>
          </button>
        </div>
        <pre class="sqlp selectable">{{ sourcePreview }}</pre>
        <p class="hint">预览与保存走同一段文本，这里少一句，执行时也会少一句</p>
      </div>

      <!-- 底部状态条：定义者 / 状态 / ON COMPLETION（事件独有，照 Navicat 实拍） -->
      <div v-if="isEvent && !loading" class="ev-foot">
        <label class="ff">
          <span>定义者:</span>
          <el-input v-model="evOpt.definer" placeholder="N/A（留空 = 当前用户）" />
        </label>
        <label class="ff">
          <span>状态:</span>
          <el-select v-model="evOpt.status">
            <el-option v-for="s in EV_STATUS" :key="s" :label="s" :value="s" />
          </el-select>
        </label>
        <label class="ff wide">
          <span>ON COMPLETION:</span>
          <el-select v-model="evOpt.onCompletion">
            <el-option v-for="c in EV_COMPLETION" :key="c" :label="c" :value="c" />
          </el-select>
        </label>
      </div>
    </template>

  </EditorFrame>
</template>

<style scoped>
/* 页签用全局的 .nv-tabs / .nv-tab（一条底线 + 强调色，见 style.css） */

.pane-loading {
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-dim);
}

.pane {
  min-height: 220px;
}

.sform :deep(.el-select),
.sform :deep(.el-input) {
  width: 100%;
}
.sform :deep(.el-form-item) {
  margin-bottom: 10px;
}

.pane .hint,
.sform .hint,
.src-def .hint {
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-dim);
}
.sform .hint.warn,
.src-def .hint.warn,
.pane .hint.warn {
  color: var(--warn);
}
.pane .hint code {
  padding: 0 3px;
  border-radius: 3px;
  background: var(--bg-hover);
  font-family: var(--font-mono);
  font-size: 10.5px;
}

/* SQL 预览 */
.sqlhead {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.sqlh {
  font-size: 12px;
  color: var(--text-dim);
}
.tbtn.mini {
  height: 22px;
  padding: 0 8px;
  font-size: 11.5px;
}
.sqlp {
  margin: 0 0 6px;
  min-height: 132px;
  padding: 10px 12px;
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
}
.sqlp.err {
  border-color: color-mix(in srgb, var(--danger) 40%, var(--border));
  color: var(--danger);
}
.sqlp.empty {
  border-style: dashed;
  color: var(--text-faint);
  font-family: inherit;
  font-size: 12.5px;
}

.sql-box {
  width: 100%;
  height: 300px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}
/* el-form-item 的默认内容区高度随内容走，这里要它撑满，不然编辑器量不到高度 */
.sql-box :deep(.cm-editor) {
  font-size: 12.5px;
}

/* -------- 视图：「对象」页里的二级页签，同样走全局 .nv-tabs.inline -------- */

.view-form :deep(.el-select),
.view-form :deep(.el-input) {
  width: 100%;
}
.view-form :deep(.el-form-item) {
  margin-bottom: 12px;
}
.view-form .hint {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--text-dim);
}
/* 高级页的下拉收窄一点，Navicat 里这几格都不是通栏 */
.view-adv :deep(.el-select) {
  max-width: 320px;
}
.view-adv :deep(.el-input) {
  max-width: 320px;
}
/* 勾选框后面的说明要独占一行，否则会挤在「安全屏障」右边跟着文字跑 */
.view-adv :deep(.el-form-item__content) {
  flex-wrap: wrap;
}
.view-adv .hint {
  flex: 0 0 100%;
}

/* -------- 视图「规则」页：上面一张表，下面选中那条的完整定义 -------- */
.vrules {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  gap: 8px;
}
.iv-hint {
  margin: 0;
}
.iv-hint.err {
  color: var(--danger);
}
.vr-tb {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 12px;
}
.vr-tb th {
  height: 24px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-dim);
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
}
.vr-tb td {
  height: 24px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border-soft);
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.vr-tb tbody tr {
  cursor: default;
}
.vr-tb tbody tr:hover td {
  background: var(--bg-hover);
}
.vr-tb tbody tr.on td {
  background: var(--accent-soft);
}
.vr-tb .c-name {
  width: 34%;
}
.vr-tb .c-oid {
  width: 90px;
  font-family: var(--font-mono);
}
.vr-tb .c-ev {
  width: 90px;
}
.vr-tb .c-instead {
  width: 80px;
}
.vr-tb .c-cmt {
  color: var(--text-dim);
}
.vr-empty {
  padding: 12px 8px;
  color: var(--text-faint);
  text-align: center;
}
.vr-def {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
  gap: 4px;
}
.vr-lb {
  font-size: 11.5px;
  color: var(--text-dim);
}
.vr-sql {
  flex: 1 1 auto;
  min-height: 120px;
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  overflow: auto;
  white-space: pre-wrap;
}

/* -------- 函数 / 过程 / 包 / 事件：Navicat 设计器 -------- */
.src-def {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 320px;
}
.src-def .sql-box.tall {
  flex: 1;
  height: 420px;
}
.ev-name :deep(.el-form-item) {
  margin-bottom: 6px;
}
.ev-name :deep(.el-input) {
  max-width: 320px;
}

/* 计划页：照实拍的四行——AT / +INTERVAL / EVERY / STARTS / ENDS */
.plan {
  padding-top: 4px;
}
.prow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  min-height: 26px;
}
.prow.sub {
  margin-top: -4px;
  padding-left: 24px;
}
.prow .pv {
  width: 220px;
}
.prow .pn {
  width: 92px;
}
.prow .pu {
  width: 120px;
}

/* 底部状态条：定义者 / 状态 / ON COMPLETION */
.ev-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 18px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border-soft);
  font-size: 12px;
  color: var(--text-dim);
}
.ev-foot .ff {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ev-foot .ff .el-input {
  width: 210px;
}
.ev-foot .ff .el-select {
  width: 168px;
}
.ev-foot .ff.wide .el-select {
  width: 150px;
}
</style>
