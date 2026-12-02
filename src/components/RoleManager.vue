<script setup lang="ts">
/**
 * 角色维护：双击连接节点打开，落在右侧标签里。
 *
 * 版式照着 pgAdmin 的角色列表，但编辑不做弹框 —— 左边选、右边改，
 * 和在表设计器里改字段是同一个节奏：选中就填表，点保存才写库。
 *
 * 三种库的支持面不一样，界面按 `props.kind` 收窄：
 *   PG / 金仓：全部属性 + 库 / 模式 / 表三级权限；
 *   MySQL：账号（用户名 @ 主机）+ 密码 + 少量全局属性；
 *   达梦：只读列表。
 * 不支持的字段直接不渲染，而不是给一个点了会报错的控件。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { CirclePlus, Delete, DocumentChecked, Loading, Refresh } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import OracleRoleEditor from './OracleRoleEditor.vue'
import { useAppStore } from '../stores/app'
import type {
  DbKind,
  DbRolePrivChange,
  DbRolePrivRow,
  RoleGrantChange,
  RoleGrantKind,
  RoleGrantRow,
  RoleInfo,
  RoleInput
} from '../../electron/types'
import { isMysqlLike } from '../../electron/types'

const props = defineProps<{
  kind: DbKind
  connId: string
  /** 当前库：权限面板里模式 / 表这两层要用 */
  database?: string
  /**
   * 进来要落在哪个角色上（树上右键「编辑属性」/ 双击角色节点带过来的）。
   * 名字匹配不上就退回默认选中第一个 —— 角色可能刚被改名或删掉。
   */
  pick?: string
  /** 进来就是新建表单（树上「角色」分组右键 → 新建角色） */
  create?: boolean
}>()

const emit = defineEmits<{ close: [] }>()

const store = useAppStore()

const isPg = computed(() => props.kind === 'postgres' || props.kind === 'kingbase')
const isMy = computed(() => isMysqlLike(props.kind))
/** Oracle 的角色窗口结构完全不同，整块交给 OracleRoleEditor */
const isOracle = computed(() => props.kind === 'oracle')
const canEdit = computed(() => props.kind !== 'dm')

/**
 * 权限面板落到哪个库。
 *
 * 角色标签是连接级的（不进某个库），但模式和表这两层权限是「每库一份」，
 * 必须指定一个库。没显式给就用会话当前库 —— 这也正是那条连接能查到的库。
 */
const targetDb = computed(() => props.database || store.open[props.connId]?.database || '')

function errText(err: unknown): string {
  return (err as Error).message
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
}

/* ------------------------------------------------------------------ 列表 */

const roles = ref<RoleInfo[]>([])
const loading = ref(false)
const keyword = ref('')
const selKey = ref('')

/** MySQL 的账号是 用户名 + 主机 一对，名字单着不唯一 */
function keyOf(r: RoleInfo): string {
  return r.host ? `${r.name}@${r.host}` : r.name
}

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return roles.value
  return roles.value.filter((r) => keyOf(r).toLowerCase().includes(kw))
})

function untilText(r: RoleInfo): string {
  if (!r.validUntil) return '不过期'
  const d = new Date(r.validUntil)
  if (Number.isNaN(d.getTime())) return r.validUntil
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/* ------------------------------------------------------------------ 表单 */

function emptyForm(): RoleInput {
  return {
    name: '',
    host: isMy.value ? '%' : undefined,
    canLogin: true,
    superuser: false,
    createDb: false,
    createRole: false,
    inherit: true,
    replication: false,
    bypassRls: false,
    connectionLimit: -1,
    validUntil: '',
    comment: '',
    memberOf: [],
    password: ''
  }
}

const form = ref<RoleInput>(emptyForm())
/** 原角色名：有值 = 改，无值 = 新建 */
const original = ref<string | undefined>()
const isNew = computed(() => original.value === undefined)
const saving = ref(false)

/**
 * 库里的 ISO 时间 → 选择器吃的「本地时间」串。
 *
 * 这里必须自己转：`validUntil` 从后端来的是 `2026-11-18T08:00:00.000Z`，
 * 直接塞给日期控件是不认的（以前那个原生 `datetime-local` 就因为这个
 * 一直显示空白 —— 有效期看着像没设置）。
 */
function toInput(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 选择器给的本地时间 → 后端要的 ISO；空串表示不过期 */
function untilInput(v: string): string {
  const s = (v ?? '').trim()
  if (!s) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s)
  // 认不出形状就交给 Date 兜一次（比如别处粘进来的 ISO）
  const d = m
    ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))
    : new Date(s)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString()
}

function pick(r: RoleInfo): void {
  selKey.value = keyOf(r)
  original.value = r.name
  // validUntil 得先转成本地时间串：后端给的是 ISO，日期控件不认带 Z 的那种
  form.value = {
    ...r,
    validUntil: toInput(r.validUntil),
    memberOf: [...(r.memberOf ?? [])],
    password: ''
  }
  /*
   * 在权限面板里选角色 = 换个人看他的模式 / 表权限，不该把人踢回属性页。
   * 数据库那层是整库总览、不跟人走，选中谁都不影响表格，留在原地即可。
   */
  if (tab.value === 'grants') {
    if (grantKind.value !== 'database') {
      void ensureSchemas().then(() => loadGrants())
    }
    return
  }
  tab.value = 'general'
}

function startNew(): void {
  form.value = emptyForm()
  original.value = undefined
  selKey.value = ''
  tab.value = 'general'
}

/** PG 的系统角色改不动名字，也删不掉 */
const systemRole = computed(
  () => isPg.value && (original.value ?? form.value.name ?? '').startsWith('pg_')
)

const memberOptions = computed(() =>
  roles.value
    .filter((r) => r.name !== form.value.name && !r.host)
    .map((r) => r.name)
    .filter((n) => n !== 'public')
)

/** 「成员」页：谁把当前角色当成员（来自每个角色的 memberOf 反查） */
const myMembers = computed(() => {
  const me = form.value.name
  if (!me) return []
  return roles.value
    .filter((r) => r.name !== me && (r.memberOf ?? []).includes(me))
    .map((r) => r.name)
    .sort((a, b) => a.localeCompare(b))
})

/** 勾一个「成员属于」：按候选顺序重排，避免顺序抖动导致每次都像脏了 */
function toggleMemberOf(name: string, on: boolean): void {
  const set = new Set(form.value.memberOf ?? [])
  if (on) set.add(name)
  else set.delete(name)
  form.value.memberOf = memberOptions.value.filter((n) => set.has(n))
}

/* ------------------------------------------------------------ SQL 预览 */

/**
 * SQL 预览（Navicat 角色窗口最后一页：重做 / DDL 两个子页）。
 *
 * 这里不连库、也不去主进程跑一遍 —— 语句是照着主进程 saveRole 那套拼法
 * 在前端重放出来的（`createUser` / `alterRole` 的 PG 分支）：新建给一条
 * CREATE ROLE 把属性一次带全；改只发真正变了的项，再加上成员关系与权限
 * 页的差集。所以点保存前看到什么，写下去就是什么。
 *
 * 只对 PG / 金仓开放：MySQL 那个面板管的是「账号」而不是角色，
 * 拿 CREATE ROLE 去糊一份预览反而会骗人。
 */
const sqlSub = ref<'redo' | 'ddl'>('ddl')

function qi(s: string): string {
  return `"${s.replaceAll('"', '""')}"`
}
function ql(s: string): string {
  return `'${s.replaceAll("'", "''")}'`
}

const ddlStatements = computed<string[]>(() => {
  if (!isPg.value) return []
  const f = form.value
  const name = (f.name || '').trim()
  if (!name) return ['-- 先在上面的「常规」页填一个角色名']
  const orig = original.value ? roles.value.find((r) => r.name === original.value) : undefined
  const out: string[] = []

  if (!orig) {
    /* 新建：一条语句把属性给全，和主进程 createRole 的拼法一致 */
    const flags = [f.canLogin === false ? 'NOLOGIN' : 'LOGIN']
    if (f.superuser) flags.push('SUPERUSER')
    if (f.createDb) flags.push('CREATEDB')
    if (f.createRole) flags.push('CREATEROLE')
    const bits: string[] = [flags.join(' ')]
    const pwd = (f.password || '').trim()
    if (pwd) bits.push(`PASSWORD ${ql(pwd)}`)
    if (typeof f.connectionLimit === 'number' && f.connectionLimit >= 0) {
      bits.push(`CONNECTION LIMIT ${Math.trunc(f.connectionLimit)}`)
    }
    const until = untilInput(f.validUntil ?? '')
    if (until) bits.push(`VALID UNTIL ${ql(until)}`)
    out.push(`CREATE ROLE ${qi(name)} WITH ${bits.join(' ')};`)
    if ((f.comment || '').trim()) out.push(`COMMENT ON ROLE ${qi(name)} IS ${ql(f.comment.trim())};`)
  } else {
    /* 改：属性和原值比，改了的才发 —— 只改密码不该顺手把有效期抹掉 */
    const bits: string[] = []
    if (!!f.canLogin !== !!orig.canLogin) bits.push(f.canLogin ? 'LOGIN' : 'NOLOGIN')
    if (!!f.superuser !== !!orig.superuser) bits.push(f.superuser ? 'SUPERUSER' : 'NOSUPERUSER')
    if (!!f.createDb !== !!orig.createDb) bits.push(f.createDb ? 'CREATEDB' : 'NOCREATEDB')
    if (!!f.createRole !== !!orig.createRole) bits.push(f.createRole ? 'CREATEROLE' : 'NOCREATEROLE')
    if (
      typeof f.connectionLimit === 'number' &&
      f.connectionLimit >= 0 &&
      f.connectionLimit !== orig.connectionLimit
    ) {
      bits.push(`CONNECTION LIMIT ${Math.trunc(f.connectionLimit)}`)
    }
    const pwd = (f.password || '').trim()
    if (pwd) bits.push(`PASSWORD ${ql(pwd)}`)
    const until = untilInput(f.validUntil ?? '')
    const origUntil = orig.validUntil ? new Date(orig.validUntil).toISOString() : ''
    // 清空有效期 = VALID UNTIL 'infinity'，PG 认这个字面量
    if (until !== origUntil) bits.push(`VALID UNTIL ${ql(until || 'infinity')}`)
    if (bits.length) out.push(`ALTER ROLE ${qi(name)} WITH ${bits.join(' ')};`)
    if ((f.comment ?? '') !== (orig.comment ?? '')) {
      out.push(
        (f.comment || '').trim()
          ? `COMMENT ON ROLE ${qi(name)} IS ${ql(f.comment.trim())};`
          : `COMMENT ON ROLE ${qi(name)} IS NULL;`
      )
    }
    /* 成员属于：先收回再补授，和保存那条路径同一个顺序 */
    const before = new Set(orig.memberOf ?? [])
    const now = new Set(f.memberOf ?? [])
    for (const r of before) if (!now.has(r)) out.push(`REVOKE ${qi(r)} FROM ${qi(name)};`)
    for (const r of now) if (!before.has(r)) out.push(`GRANT ${qi(r)} TO ${qi(name)};`)
  }

  /*
   * 权限页的差集：只反映「已经加载过的那一层」（库 / 模式 / 表）。
   * 没点过权限页就是空的，不硬编一句 "没有改动" 骗人。
   */
  const on = { database: 'DATABASE', schema: 'SCHEMA', table: 'TABLE' } as const
  for (const r of grantRows.value) {
    const added = r.privs.filter((p) => !r.orig.includes(p))
    const removed = r.orig.filter((p) => !r.privs.includes(p))
    if (!added.length && !removed.length) continue
    const target =
      grantKind.value === 'table'
        ? `${qi(r.schema || 'public')}.${qi(r.object)}`
        : qi(r.schema || r.object)
    for (const p of added) out.push(`GRANT ${p} ON ${on[grantKind.value]} ${target} TO ${qi(name)};`)
    for (const p of removed) out.push(`REVOKE ${p} ON ${on[grantKind.value]} ${target} FROM ${qi(name)};`)
  }

  return out
})

/** 「重做」子页：Navicat 那儿是把要执行的语句按顺序列出来，和 DDL 页同源 */
const sqlText = computed(() => ddlStatements.value.join('\n'))

async function copyRoleSql(): Promise<void> {
  try {
    await navigator.clipboard.writeText(sqlText.value)
    ElMessage.success('已复制')
  } catch {
    ElMessage.warning('复制失败，请手动选中')
  }
}

/** 属性复选框。PG 与 MySQL 的能改项不一样，没有的键直接不出现 */
interface FlagDef {
  key: 'canLogin' | 'superuser' | 'createDb' | 'createRole' | 'inherit' | 'replication' | 'bypassRls' | 'locked'
  label: string
}
const flags = computed<FlagDef[]>(() => {
  if (isPg.value) {
    // 文案与顺序照 Navicat「新建角色 · 常规」实拍：可以登录 / 超级用户 / 可以创建数据库 /
    // 可以创建角色 / 继承权限 / 可以复制 / 可以绕过 RLS
    return [
      { key: 'canLogin', label: '可以登录' },
      { key: 'superuser', label: '超级用户' },
      { key: 'createDb', label: '可以创建数据库' },
      { key: 'createRole', label: '可以创建角色' },
      { key: 'inherit', label: '继承权限' },
      { key: 'replication', label: '可以复制' },
      { key: 'bypassRls', label: '可以绕过 RLS' }
    ]
  }
  if (isMy.value) {
    return [
      { key: 'superuser', label: '超级用户' },
      { key: 'createDb', label: '创建数据库' },
      { key: 'locked', label: '锁定账号' }
    ]
  }
  return []
})

function flagOn(key: FlagDef['key']): boolean {
  return !!(form.value as unknown as Record<string, unknown>)[key]
}

function setFlag(key: FlagDef['key'], on: boolean): void {
  ;(form.value as unknown as Record<string, unknown>)[key] = on
}

async function reload(select?: string): Promise<void> {
  loading.value = true
  try {
    const list = await store.withSid(props.connId, (sid) => window.api.db.roles(sid))
    roles.value = list
    if (select !== undefined) {
      const hit = list.find(
        (r) => r.name === select && (isMy.value ? r.host === form.value.host : true)
      )
      if (hit) pick(hit)
      else {
        selKey.value = ''
        original.value = undefined
        form.value = emptyForm()
      }
    } else if (selKey.value && !list.some((r) => keyOf(r) === selKey.value)) {
      selKey.value = ''
    }
  } catch (err) {
    ElMessage.error(errText(err))
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  // Oracle 走 OracleRoleEditor，这里不去读 listRoles（驱动没有 PG 那套字段）
  if (isOracle.value) return
  await reload()
  // 从「角色」分组右键新建进来的：直接空表单，不要先选中某个角色
  if (props.create) {
    startNew()
    return
  }
  // 从角色节点右键 / 双击进来的：落在那一个上（MySQL 的名字带 host，按 key 比）
  if (props.pick) {
    const hit =
      roles.value.find((r) => keyOf(r) === props.pick) ||
      roles.value.find((r) => r.name === props.pick)
    if (hit) {
      pick(hit)
      return
    }
    ElMessage.warning(`没找到角色 ${props.pick}，可能已被改名或删除`)
  }
  // 进来先落在第一个角色上：面板空着会让人以为"读不出来"
  if (roles.value.length) pick(roles.value[0])
})

async function save(): Promise<void> {
  const data: RoleInput = JSON.parse(JSON.stringify(form.value))
  data.name = (data.name || '').trim()
  if (!data.name) {
    ElMessage.warning('角色名不能为空')
    return
  }
  data.validUntil = untilInput(data.validUntil ?? '')
  if (!isPg.value) {
    data.memberOf = []
    data.comment = ''
    data.validUntil = ''
  }
  saving.value = true
  try {
    /*
     * MySQL 的账号是「名字 + 主机」一对，改名 / 改主机等于换一个账号，
     * 所以把选中的那一行完整 key 作为 original 带过去，后端据此判断有没有改名。
     */
    const origArg = isMy.value && !isNew.value ? selKey.value : original.value
    await store.withSid(props.connId, (sid) =>
      window.api.db.saveRole(sid, data, origArg)
    )
    ElMessage.success(isNew.value ? `已创建角色 ${data.name}` : '角色已保存')
    await reload(data.name)
  } catch (err) {
    ElMessage.error(errText(err))
  } finally {
    saving.value = false
  }
}

async function remove(): Promise<void> {
  if (!original.value) return
  const target = keyOf(form.value as RoleInfo) || original.value
  try {
    await ElMessageBox.confirm(
      `删除角色 ${target}？它拥有的对象要先把属主转走，否则数据库会拒绝。`,
      '删除角色',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  try {
    await store.withSid(props.connId, (sid) => window.api.db.dropRole(sid, target))
    ElMessage.success(`已删除角色 ${target}`)
    selKey.value = ''
    original.value = undefined
    form.value = emptyForm()
    await reload()
  } catch (err) {
    ElMessage.error(errText(err))
  }
}

/* -------------------------------------------------------------- 权限面板 */

/**
 * 右侧面板的页签：常规 / 注释 / 权限。
 * 以前是靠工具条上的两个按钮切 props/grants，现在改成 Navicat 那种页签。
 */
const tab = ref<'general' | 'memberOf' | 'member' | 'grants' | 'comment' | 'sql'>('general')

interface LocalGrantRow {
  object: string
  schema?: string
  privs: string[]
  orig: string[]
}

const PRIVS: Record<RoleGrantKind, string[]> = {
  database: ['CONNECT', 'CREATE', 'TEMPORARY'],
  schema: ['USAGE', 'CREATE'],
  table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
}

const grantKind = ref<RoleGrantKind>('database')
const grantRows = ref<LocalGrantRow[]>([])
const grantBusy = ref(false)
const grantSchema = ref('')
const schemas = ref<string[]>([])

/**
 * 权限总览（数据库层）：一个库 × 所有角色。
 *
 * 和上面那套「选一个角色、看他能碰哪些对象」是同一份数据的两个切面 ——
 * 这里是 Navicat 的 Privilege Manager 那种看法：站在库的角度问"谁能连、谁能建"。
 * 数据来自 dbRolePrivileges（一条 SQL 展开全部角色），不按角色跑 N 遍。
 */
interface LocalDbRow extends DbRolePrivRow {
  orig: string[]
}
const dbList = ref<string[]>([])
const grantDb = ref('')
const dbRows = ref<LocalDbRow[]>([])
const dbKeyword = ref('')
const dbPrivs = PRIVS.database

const dbFiltered = computed(() => {
  const kw = dbKeyword.value.trim().toLowerCase()
  if (!kw) return dbRows.value
  return dbRows.value.filter((r) => r.role.toLowerCase().includes(kw))
})

const dbDirty = computed(() =>
  dbRows.value.some((r) => r.privs.join(',') !== r.orig.join(','))
)

const privList = computed(() => PRIVS[grantKind.value])

const grantDirty = computed(() =>
  grantRows.value.some((r) => {
    const now = r.privs.join(',')
    const before = r.orig.join(',')
    return now !== before
  })
)

async function loadGrants(): Promise<void> {
  if (!original.value) return
  grantBusy.value = true
  try {
    const list: RoleGrantRow[] = await store.withSid(props.connId, (sid) =>
      window.api.db.roleGrants(
        sid,
        original.value as string,
        grantKind.value,
        targetDb.value,
        grantKind.value === 'table' ? grantSchema.value : undefined
      )
    )
    grantRows.value = list.map((r) => ({ ...r, orig: [...r.privs] }))
  } catch (err) {
    grantRows.value = []
    ElMessage.error(errText(err))
  } finally {
    grantBusy.value = false
  }
}

async function ensureSchemas(): Promise<void> {
  if (schemas.value.length) return
  try {
    schemas.value = await store.withSid(props.connId, (sid) =>
      window.api.db.schemas(sid, targetDb.value)
    )
    if (!grantSchema.value) {
      grantSchema.value =
        schemas.value.find((s) => s === 'public') ?? schemas.value[0] ?? ''
    }
  } catch {
    schemas.value = []
  }
}

/** 点页签：权限页第一次进来要现读权限矩阵，别只切个标题 */
async function goTab(t: 'general' | 'memberOf' | 'member' | 'grants' | 'comment' | 'sql'): Promise<void> {
  if (t === 'grants') {
    await openGrants()
    return
  }
  tab.value = t
}

async function openGrants(): Promise<void> {
  tab.value = 'grants'
  // 数据库层是"整库总览"，不依赖选中谁；模式 / 表那两层才必须有个角色
  if (grantKind.value === 'database') {
    await loadDbMatrix()
    return
  }
  if (!original.value) return
  await ensureSchemas()
  await loadGrants()
}

/** 查一个库上所有角色的库级权限；库清单只在第一次打开时拉一遍 */
async function loadDbMatrix(): Promise<void> {
  grantBusy.value = true
  try {
    /*
     * 每次都重拉库清单：刚在树里建完库再回来，缓存里没有那一条，
     * 下拉就"少了一个库"。pg_database 一次查询很轻，不值得为它做缓存失效。
     */
    dbList.value = await store.withSid(props.connId, (sid) =>
      window.api.db.databases(sid)
    )
    if (!grantDb.value || !dbList.value.includes(grantDb.value)) {
      grantDb.value = dbList.value.includes(targetDb.value)
        ? targetDb.value
        : dbList.value[0] ?? ''
    }
    if (!grantDb.value) {
      dbRows.value = []
      return
    }
    const db = grantDb.value
    const list = await store.withSid(props.connId, (sid) =>
      window.api.db.dbRolePrivileges(sid, db)
    )
    dbRows.value = list.map((r) => ({ ...r, orig: [...r.privs] }))
  } catch (err) {
    dbRows.value = []
    ElMessage.error(errText(err))
  } finally {
    grantBusy.value = false
  }
}

async function pickDb(d: string): Promise<void> {
  if (d === grantDb.value) return
  if (dbDirty.value) {
    try {
      await ElMessageBox.confirm(
        `${grantDb.value} 上还有没保存的勾选，切过去就丢了。要继续吗？`,
        '未保存的改动',
        { type: 'warning', confirmButtonText: '丢弃并切换', cancelButtonText: '留在这里' }
      )
    } catch {
      return
    }
  }
  grantDb.value = d
  dbKeyword.value = ''
  await loadDbMatrix()
}

function toggleDbPriv(r: LocalDbRow, p: string, on: boolean): void {
  // 超管的库级权限恒为真，不给改 —— 改了也不会生效
  if (r.superuser) return
  const set = new Set(r.privs)
  if (on) set.add(p)
  else set.delete(p)
  r.privs = dbPrivs.filter((x) => set.has(x))
}

async function applyDbGrants(): Promise<void> {
  const changes: DbRolePrivChange[] = []
  for (const r of dbRows.value) {
    const now = new Set(r.privs)
    const before = new Set(r.orig)
    const grant = r.privs.filter((p) => !before.has(p))
    const revoke = r.orig.filter((p) => !now.has(p))
    if (!grant.length && !revoke.length) continue
    changes.push({ role: r.role, grant, revoke })
  }
  if (!changes.length) return
  grantBusy.value = true
  try {
    await store.withSid(props.connId, (sid) =>
      window.api.db.saveDbRolePrivileges(sid, grantDb.value, changes)
    )
    ElMessage.success(`已更新 ${changes.length} 个角色在 ${grantDb.value} 上的权限`)
    await loadDbMatrix()
  } catch (err) {
    ElMessage.error(errText(err))
  } finally {
    grantBusy.value = false
  }
}

/** 应用按钮：两套视图共用一个，禁用条件各自看自己的 dirty */
const saveDisabled = computed(() =>
  grantBusy.value || (grantKind.value === 'database' ? !dbDirty.value : !grantDirty.value)
)

function onApply(): void {
  if (grantKind.value === 'database') void applyDbGrants()
  else void applyGrants()
}

async function setGrantKind(k: RoleGrantKind): Promise<void> {
  if (grantKind.value === k) return
  grantKind.value = k
  if (k === 'database') {
    await loadDbMatrix()
    return
  }
  if (!original.value) {
    grantRows.value = []
    return
  }
  await ensureSchemas()
  await loadGrants()
}

/**
 * 切了库，模式和表这两层就换了一套 —— 缓存里的模式清单与勾选状态必须作废，
 * 否则面板上显示的是上一个库的对象，改下去就授错地方了。
 * 总览那一页同理：库换了就得重新读那一个库的角色权限。
 */
watch(targetDb, () => {
  schemas.value = []
  grantSchema.value = ''
  grantRows.value = []
  if (tab.value !== 'grants') return
  if (grantKind.value === 'database') void loadDbMatrix()
  else if (original.value) void openGrants()
})

function hasPriv(r: LocalGrantRow, p: string): boolean {
  return r.privs.includes(p)
}

function togglePriv(r: LocalGrantRow, p: string, on: boolean): void {
  const set = new Set(r.privs)
  if (on) set.add(p)
  else set.delete(p)
  r.privs = privList.value.filter((x) => set.has(x))
}

async function applyGrants(): Promise<void> {
  if (!original.value) return
  const changes: RoleGrantChange[] = []
  for (const r of grantRows.value) {
    const now = new Set(r.privs)
    const before = new Set(r.orig)
    const grant = r.privs.filter((p) => !before.has(p))
    const revoke = r.orig.filter((p) => !now.has(p))
    if (!grant.length && !revoke.length) continue
    changes.push({
      kind: grantKind.value,
      object: r.object,
      schema: grantKind.value === 'table' ? grantSchema.value : undefined,
      grant,
      revoke
    })
  }
  if (!changes.length) return
  grantBusy.value = true
  try {
    await store.withSid(props.connId, (sid) =>
      window.api.db.saveRoleGrants(sid, original.value as string, changes)
    )
    ElMessage.success(`已更新 ${changes.length} 个对象的权限`)
    await loadGrants()
  } catch (err) {
    ElMessage.error(errText(err))
  } finally {
    grantBusy.value = false
  }
}

/** 新建时还没有名字，用这个把标题上的名字补出来 */
const panelTitle = computed(() => {
  if (isNew.value) return '新建角色'
  return original.value ?? ''
})
</script>

<template>
  <!-- Oracle：常规 / 成员属于 / 成员 / 服务器权限 / 权限 / SQL 预览 六页，另起一个组件 -->
  <OracleRoleEditor
    v-if="isOracle"
    :kind="kind"
    :conn-id="connId"
    :database="database"
    :pick="props.pick"
    :create="create"
    @close="emit('close')"
  />
  <EditorFrame v-else @close="emit('close')">
    <template #bar>
    <div class="tb">
      <button class="tbtn save" :disabled="saving || !canEdit" title="执行差异语句" @click="save">
        <el-icon :class="{ 'thbd-spin': saving }"><Loading v-if="saving" /><DocumentChecked v-else /></el-icon>
        <span>{{ saving ? '保存中…' : '保存' }}</span>
      </button>
      <button class="tbtn add" :disabled="!canEdit" title="新建一个角色" @click="startNew">
        <el-icon><CirclePlus /></el-icon><span>新建角色</span>
      </button>
      <button class="tbtn drop" :disabled="!original || systemRole || !canEdit" @click="remove">
        <el-icon><Delete /></el-icon><span>删除</span>
      </button>

      <span class="sp" />
      <input v-model="keyword" class="q" placeholder="筛选角色" spellcheck="false" />
      <button class="tbtn" title="重新读取角色清单" @click="reload()">
        <el-icon :class="{ spin: loading }"><Refresh /></el-icon>
      </button>
    </div>
    </template>

    <div class="rm-body">
      <!-- 左：角色清单。列宽固定，名称与备注吃掉剩余宽度 -->
      <div class="rm-list">
        <div class="rm-head">
          <span class="c-nm">名称</span>
          <span class="c-login">登录</span>
          <span class="c-conn">连接</span>
          <span class="c-until">到期</span>
          <span class="c-cmt">备注</span>
        </div>
        <div class="rm-rows">
          <div
            v-for="r in filtered"
            :key="keyOf(r)"
            class="rm-row"
            :class="{ sel: keyOf(r) === selKey }"
            @click="pick(r)"
          >
            <span class="c-nm" :title="keyOf(r)">{{ keyOf(r) }}</span>
            <span class="c-login">{{ r.canLogin ? '是' : '否' }}</span>
            <span class="c-conn">{{ r.connectionLimit < 0 ? '不限' : r.connectionLimit }}</span>
            <span class="c-until">{{ untilText(r) }}</span>
            <span class="c-cmt" :title="r.comment">{{ r.comment }}</span>
          </div>
        </div>
        <div v-if="!loading && !filtered.length" class="rm-none">
          {{ keyword ? '没有匹配的角色' : '这个连接上读不到角色' }}
        </div>
      </div>

      <!-- 右：常规 / 成员属于 / 成员 / 权限 / 注释（页序照 Navicat 角色对话框） -->
      <div class="rm-panel">
        <div class="nv-tabs">
          <button class="nv-tab" :class="{ on: tab === 'general' }" @click="goTab('general')">常规</button>
          <button
            v-if="isPg"
            class="nv-tab"
            :class="{ on: tab === 'memberOf' }"
            @click="goTab('memberOf')"
          >
            成员属于
          </button>
          <button v-if="isPg" class="nv-tab" :class="{ on: tab === 'member' }" @click="goTab('member')">
            成员
          </button>
          <button
            v-if="isPg"
            class="nv-tab"
            :class="{ on: tab === 'grants' }"
            @click="goTab('grants')"
          >
            权限
          </button>
          <button
            v-if="isPg"
            class="nv-tab"
            :class="{ on: tab === 'comment' }"
            @click="goTab('comment')"
          >
            注释
          </button>
          <button v-if="isPg" class="nv-tab" :class="{ on: tab === 'sql' }" @click="goTab('sql')">
            SQL 预览
          </button>
        </div>

        <template v-if="tab !== 'grants' && tab !== 'sql'">
          <div class="ph">
            <span class="ph-t">{{ panelTitle }}</span>
            <span v-if="original" class="ph-s">{{ isPg ? 'Role' : '账号' }}</span>
          </div>

          <div v-if="!canEdit" class="note">
            达梦的用户属性这里只做查看：改用户名、密码、锁定状态需要 DM 自己的语法，
            没有在真机上验证过的写法不放进这个界面。
          </div>

          <div v-if="tab === 'general'" class="frm">
            <label class="frow">
              <span class="flbl">名称</span>
              <input
                v-model="form.name"
                class="fin"
                :disabled="systemRole"
                spellcheck="false"
                placeholder="角色名"
              />
            </label>

            <label v-if="isMy" class="frow">
              <span class="flbl">主机</span>
              <input v-model="form.host" class="fin" spellcheck="false" placeholder="%" />
            </label>

            <div v-if="flags.length" class="frow">
              <span class="flbl">属性</span>
              <div class="chks">
                <label v-for="f in flags" :key="f.key" class="chk">
                  <input
                    type="checkbox"
                    :checked="flagOn(f.key)"
                    @change="setFlag(f.key, ($event.target as HTMLInputElement).checked)"
                  />
                  <span>{{ f.label }}</span>
                </label>
              </div>
            </div>

            <label class="frow">
              <span class="flbl">密码</span>
              <input
                v-model="form.password"
                class="fin"
                type="password"
                autocomplete="new-password"
                :placeholder="isNew ? (isMy ? '必填' : '可留空') : '留空表示不修改'"
              />
            </label>

            <label class="frow">
              <span class="flbl">连接限制</span>
              <input
                v-model.number="form.connectionLimit"
                class="fin num"
                type="number"
                min="-1"
              />
              <span class="fhint">-1 表示不限</span>
            </label>

            <label v-if="isPg" class="frow">
              <span class="flbl">有效期</span>
              <!--
                原生 `datetime-local` 既不跟应用的主题走，也不认后端给的 ISO 串
                （带 Z 的值塞进去是空的）—— 换成 Element Plus 的日期时间选择器，
                值和 `form.validUntil` 都是本地时间 `YYYY-MM-DD HH:mm`。
              -->
              <el-date-picker
                v-model="form.validUntil"
                class="fdate"
                type="datetime"
                size="small"
                format="YYYY-MM-DD HH:mm"
                value-format="YYYY-MM-DD HH:mm"
                placeholder="永不过期"
                :clearable="true"
              />
              <span class="fhint">留空表示永不过期</span>
            </label>

            <!-- 成员关系只放「成员属于」页：Navicat 的常规页没有这一格 -->

            <div v-if="systemRole" class="note">
              pg_ 开头的是系统角色：名字不能改，也不能删除。
            </div>
            <div v-if="isMy && !isNew" class="note">
              MySQL 的账号名和主机一起定位一个账号。改名请新建一个再删掉旧的 ——
              直接 RENAME USER 会把授权一并带走，这里不做半套。
            </div>
          </div>

          <!-- 成员属于：勾上 = 这个角色挂到那个角色下面（PG 的 GRANT a TO b） -->
          <div v-else-if="tab === 'memberOf'" class="frm member-pane">
            <p class="note">
              勾选表示「当前角色是它的成员」，会随新建 / 保存一起发 GRANT / REVOKE；默认角色在
              Navicat 里另有「默认」一列，PostgreSQL 没有这个概念，这一列不出现。
            </p>
            <div class="rtable">
              <div class="rhead"><span>名称</span><span>授予</span></div>
              <label v-for="n in memberOptions" :key="n" class="rrow">
                <span class="rname">{{ n }}</span>
                <input
                  type="checkbox"
                  :checked="(form.memberOf ?? []).includes(n)"
                  :disabled="!canEdit"
                  @change="toggleMemberOf(n, ($event.target as HTMLInputElement).checked)"
                />
              </label>
              <div v-if="!memberOptions.length" class="note">这个连接上没有别的角色可挂</div>
            </div>
          </div>

          <!-- 成员：谁挂着当前角色，只读 —— 改要在对方那一行改 -->
          <div v-else-if="tab === 'member'" class="frm member-pane">
            <div class="rtable">
              <div class="rhead"><span>名称</span></div>
              <div v-for="n in myMembers" :key="n" class="rrow">
                <span class="rname">{{ n }}</span>
              </div>
              <div v-if="!myMembers.length" class="note">还没有角色以它为成员</div>
            </div>
          </div>

          <div v-else-if="tab === 'comment' && isPg" class="frm comment-pane">
            <label class="frow">
              <span class="flbl">备注</span>
              <input
                v-model="form.comment"
                class="fin"
                spellcheck="false"
                placeholder="这个角色的用途（COMMENT ON ROLE）"
              />
              <span class="fhint">清空这一栏会删掉库里的注释</span>
            </label>
          </div>
        </template>

        <!-- SQL 预览：Navicat 角色窗口最后一页。左边两个子页（重做 / DDL），
             内容都是"这次保存会发出去的语句"，还没保存就看得见 -->
        <template v-else-if="tab === 'sql'">
          <div class="gp">
            <div class="gp-bar">
              <button class="gtab" :class="{ on: sqlSub === 'redo' }" @click="sqlSub = 'redo'">重做</button>
              <button class="gtab" :class="{ on: sqlSub === 'ddl' }" @click="sqlSub = 'ddl'">DDL</button>
              <span class="sp" />
              <button class="tbtn" @click="copyRoleSql">复制</button>
            </div>
            <pre class="sqlpv mono">{{ sqlText || '-- 没有检测到改动' }}</pre>
            <p class="note">
              这些语句就是点「保存」时会发出去的：属性只发改过的那几项，成员关系和权限页算差集，
              所以只改密码不会顺手把有效期或授权抹掉。
            </p>
          </div>
        </template>

        <template v-else>
          <div class="gp">
            <div class="gp-bar">
              <button
                v-for="k in (['database', 'schema', 'table'] as RoleGrantKind[])"
                :key="k"
                class="gtab"
                :class="{ on: grantKind === k }"
                @click="setGrantKind(k)"
              >
                {{ k === 'database' ? '数据库' : k === 'schema' ? '模式' : '表' }}
              </button>
              <el-select
                v-if="grantKind === 'table'"
                v-model="grantSchema"
                class="gschema"
                size="small"
                @change="loadGrants"
              >
                <el-option v-for="s in schemas" :key="s" :label="s" :value="s" />
              </el-select>
              <span class="sp" />
              <input
                v-if="grantKind === 'database'"
                v-model="dbKeyword"
                class="q"
                placeholder="筛选角色名"
                spellcheck="false"
              />
              <button class="tbtn save" :disabled="saveDisabled" @click="onApply">应用</button>
            </div>

            <!--
              数据库层是"整库总览"：左边选库，右边是这个库上每个角色的
              CONNECT / CREATE / TEMPORARY。就是 Navicat 的 Privilege Manager 那页。
            -->
            <template v-if="grantKind === 'database'">
              <div class="note">
                勾选状态来自 has_database_privilege，含从成员角色继承来的权限；
                取消勾选只会 REVOKE 直接授予的那一份。PUBLIC 是伪角色，库里人人都有。
              </div>
              <div class="dbm">
                <div class="dbm-side">
                  <div class="dbm-side-t">数据库</div>
                  <div class="dbm-dbs">
                    <div
                      v-for="d in dbList"
                      :key="d"
                      class="dbm-db"
                      :class="{ on: d === grantDb }"
                      :title="d"
                      @click="pickDb(d)"
                    >
                      {{ d }}
                    </div>
                    <div v-if="!dbList.length && !grantBusy" class="dbm-none">读不到库清单</div>
                  </div>
                </div>

                <div class="dbm-main">
                  <div class="grant-head">
                    <span class="gn">角色</span>
                    <span v-for="p in dbPrivs" :key="p" class="gc">{{ p }}</span>
                  </div>
                  <div class="grant-rows">
                    <div
                      v-for="r in dbFiltered"
                      :key="r.role"
                      class="grant-row"
                      :class="{ su: r.superuser }"
                      :title="
                        r.superuser
                          ? '超级用户：库级权限恒有，这里只读'
                          : r.role === 'PUBLIC'
                            ? 'PUBLIC：库里所有角色都带这份权限'
                            : r.role
                      "
                    >
                      <span class="gn" :title="r.role">{{ r.role }}</span>
                      <span v-for="p in dbPrivs" :key="p" class="gc">
                        <input
                          type="checkbox"
                          :checked="r.privs.includes(p)"
                          :disabled="r.superuser"
                          @change="
                            toggleDbPriv(r, p, ($event.target as HTMLInputElement).checked)
                          "
                        />
                      </span>
                    </div>
                    <div v-if="!dbFiltered.length && !grantBusy" class="rm-none">
                      这个库上没有可管理的角色
                    </div>
                  </div>
                </div>
              </div>
            </template>

            <template v-else-if="!original">
              <div class="rm-none">先在左边选一个角色，再看它在这些对象上的权限</div>
            </template>

            <template v-else>
              <!--
                两条说明都放表格上方。
                以前那条"勾选来自 has_*_privilege"挂在最底下，而 .grant-rows 是
                flex:1 会撑满剩余高度 —— 表格短的时候它就孤零零贴在面板底部，
                浅色下像一块没用的白条。
              -->
              <div class="note">
                勾选状态来自 has_*_privilege，含从成员角色继承来的权限；
                取消勾选只会 REVOKE 直接授予的那一份。
              </div>
              <div v-if="form.superuser" class="note">
                超级用户在库里恒有全部权限，这里的勾选不会真正收紧它。
              </div>

              <div class="grant-head">
                <span class="gn">对象</span>
                <span v-for="p in privList" :key="p" class="gc">{{ p }}</span>
              </div>
              <div class="grant-rows">
                <div v-for="r in grantRows" :key="r.object" class="grant-row">
                  <span class="gn" :title="r.object">{{ r.object }}</span>
                  <span v-for="p in privList" :key="p" class="gc">
                    <input
                      type="checkbox"
                      :checked="hasPriv(r, p)"
                      @change="togglePriv(r, p, ($event.target as HTMLInputElement).checked)"
                    />
                  </span>
                </div>
                <div v-if="!grantRows.length && !grantBusy" class="rm-none">这一层没有对象</div>
              </div>
            </template>
          </div>
        </template>
      </div>
    </div>
  </EditorFrame>
</template>

<style scoped>
/* ---------------------------------------------------------------- 工具条 */
.tb {
  /* 撑满工具条：里面的 .sp 才能把筛选框和刷新推到右边 */
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 34px;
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
  outline: none;
}
.tbtn .el-icon {
  font-size: 14px;
}
.tbtn:hover:not(:disabled) {
  background: var(--bg-hover);
}
.tbtn.save {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
}
.tbtn.save:hover:not(:disabled) {
  background: var(--accent-soft);
}
.tbtn.add .el-icon {
  color: var(--accent);
}
.tbtn.drop .el-icon {
  color: var(--danger);
}
.tbtn.on {
  background: var(--bg-hover);
  color: var(--text);
}
.tbtn:disabled {
  opacity: 0.4;
  cursor: default;
}
.tsep {
  flex: none;
  width: 1px;
  height: 12px;
  margin: 0 8px;
  background: var(--border);
}
.sp {
  flex: 1;
}
.q {
  width: 150px;
  height: 24px;
  margin-right: 4px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  outline: none;
}
.q:focus {
  border-color: var(--accent);
}
.spin {
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* ---------------------------------------------------------------- 两栏 */
.rm-body {
  flex: 1;
  min-height: 0;
  display: flex;
  margin: 0 -14px -10px;
  border-top: 1px solid var(--border);
}

.rm-list {
  flex: 0 0 46%;
  min-width: 280px;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--border);
  /* 左栏比右栏压一档：浅色下两边都是白，不压这一档就只剩一条线在分家 */
  background: var(--bg-panel-2);
}
.rm-head,
.rm-row {
  display: grid;
  grid-template-columns: minmax(110px, 1fr) 40px 52px 84px minmax(60px, 1fr);
  align-items: center;
  gap: 0;
  height: 24px;
  padding: 0 8px;
  font-size: 11.5px;
}
.rm-head {
  flex: none;
  height: 26px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text-faint);
  font-size: 11px;
}
.rm-rows {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.rm-row {
  border-bottom: 1px solid var(--border-soft);
  color: var(--text-dim);
  cursor: default;
  user-select: none;
}
.rm-row:hover {
  background: var(--bg-hover);
}
.rm-row.sel {
  background: var(--accent-soft);
  color: var(--text);
}
.c-nm,
.c-cmt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-right: 8px;
}
.c-nm {
  color: inherit;
}
.c-login,
.c-conn,
.c-until {
  text-align: center;
  white-space: nowrap;
}
.rm-none {
  padding: 14px 12px;
  color: var(--text-faint);
  font-size: 11.5px;
}

/* ---------------------------------------------------------------- 属性 */
.rm-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: auto;
  padding: 10px 14px 16px;
}
/* 页签条顶到面板边框上：面板自己是 10px/14px 内边距，负边距刚好抵消 */
.rm-panel > .nv-tabs {
  margin: -10px -14px 10px;
}
/* 右侧面板的页签：常规 / 注释 / 权限，和 Navicat 的对象窗口同一条底线 */
.rhead,
.rrow {
  display: grid;
  grid-template-columns: 1fr 64px;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  height: 26px;
  font-size: 12px;
}
.rhead {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 28px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-head, var(--bg-hover));
  color: var(--text-dim);
  font-size: 11.5px;
}
.rrow {
  border-bottom: 1px solid var(--border-soft);
  color: var(--text);
  cursor: default;
}
.rrow:last-child {
  border-bottom: 0;
}
.rrow:hover {
  background: var(--hover-tint);
}
.rname {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rrow input[type='checkbox'] {
  justify-self: start;
}

.ph {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 10px;
}
.ph-t {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.ph-s {
  font-size: 10.5px;
  color: var(--text-faint);
}
.frm {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 600px;
}
.frow {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
}
.flbl {
  flex: none;
  width: 62px;
  font-size: 11.5px;
  color: var(--text-dim);
}
.fin {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  outline: none;
  /* color-scheme 跟全局 :root[data-theme] 走：这里写死 dark 会让浅色下的
     密码圆点、数字微调、日期图标全按深色画，灰得像禁用态 */
}
.fin:focus {
  border-color: var(--accent);
}
.fin:disabled {
  opacity: 0.55;
}
.fin.num {
  flex: 0 0 90px;
}
.fhint {
  font-size: 10.5px;
  color: var(--text-faint);
  white-space: nowrap;
}
.fsel {
  flex: 1;
  min-width: 0;
}
.fdate {
  flex: 1;
  min-width: 0;
}
.chks {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
}
.chk {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text);
  cursor: pointer;
  user-select: none;
}
.chk input,
.grant-row input {
  width: 13px;
  height: 13px;
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.note {
  /* 说明都在内容上方（属性区的只读提示、权限区的两条），所以留的是下间距 */
  margin: 0 0 8px;
  padding: 6px 9px;
  border-left: 2px solid var(--border);
  background: var(--bg-panel-2);
  color: var(--text-faint);
  font-size: 11px;
  line-height: 1.6;
}

/* ---------------------------------------------------------------- 权限 */
.gp {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
}
.gp-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  margin-bottom: 8px;
}
.gtab {
  height: 24px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  outline: none;
}
.gtab:hover {
  color: var(--text);
}
.gtab.on {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent);
}
.gschema {
  width: 140px;
  margin-left: 8px;
}

/* SQL 预览的语句块：Navicat 那边是一整块白底带线的编辑器，
   这里用一块可滚动的等宽区域顶替，长语句不会被折成面条 */
.sqlpv {
  flex: 1;
  min-height: 120px;
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  user-select: text;
}
.grant-head,
.grant-row {
  display: flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  font-size: 11.5px;
}
.grant-head {
  flex: none;
  height: 26px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text-faint);
  font-size: 11px;
}
.grant-rows {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.grant-row {
  border-bottom: 1px solid var(--border-soft);
  color: var(--text-dim);
}
.grant-row:hover {
  background: var(--bg-hover);
}
.gn {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gc {
  flex: none;
  width: 72px;
  text-align: center;
  white-space: nowrap;
}

/* ------------------------------------------------- 权限总览（按库看角色） */
.dbm {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 10px;
}
.dbm-side {
  flex: none;
  width: 150px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.dbm-side-t {
  flex: none;
  height: 26px;
  display: flex;
  align-items: center;
  padding: 0 9px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text-faint);
  font-size: 11px;
}
.dbm-dbs {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.dbm-db {
  height: 24px;
  display: flex;
  align-items: center;
  padding: 0 9px;
  /* 选中态靠左边一根 2px 竖条托住：浅色主题下 accent-soft 太淡，
     只换底色几乎看不出选的是哪个库 */
  border-left: 2px solid transparent;
  font-size: 12px;
  color: var(--text-dim);
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbm-db:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.dbm-db.on {
  border-left-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
.dbm-none {
  padding: 8px 9px;
  font-size: 11px;
  color: var(--text-faint);
}
.dbm-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
/* 超管那几行：勾是勾着的，但撤不掉 */
.grant-row.su .gn {
  color: var(--text-faint);
}
.grant-row input:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>

<!--
  日期控件的根节点包在 el-tooltip 里，上面那把 scoped 的 data-v 打不到它，
  所以宽度这条样式另起一个不带 scoped 的块，靠 .fdate 圈地（同 DateField 的 .dtf）。
-->
<style>
.fdate .el-date-editor {
  width: 100%;
}
/* 行高 24：和同栏的原生输入框（.fin）一样厚，别让一行里冒出两种高度 */
.fdate .el-input__wrapper {
  min-height: 24px;
}
</style>
