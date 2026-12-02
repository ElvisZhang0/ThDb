<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument, DocumentChecked, Loading, Search } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import { toPlain } from '../utils/ipc'
import type {
  AlterUserInput,
  CreateUserOp,
  CreateUserInput,
  DbKind,
  ObjectPrivSpec,
  UserInfo,
  UserDbPriv,
  UserQuotaSpec
} from '../../electron/types'
import { isMysqlLike } from '../../electron/types'

/**
 * 新建用户。
 *
 * 为什么不复用「角色」页：那页是"权限管理"，一进去就是一列角色 + 库/模式/表
 * 三级权限勾选；而这里要的是"给我一个能登录的账号"——字段只有四五个。
 * 更要紧的是四家的口径本来就不一样：
 *   - MySQL 的账号是 `user@host` 两段，没有 host 就不知道谁能连；
 *   - 达梦 / Oracle 的默认表空间不给，账号就会长在实例默认表空间上；
 *   - SQL Server 的用户是**库级**主体，登录名才是实例级，一次建两个东西。
 * 把这些塞进角色页，那边每一块都要 v-if。
 *
 * PG / 金仓没有这个入口：CREATE USER 就是 CREATE ROLE … LOGIN，
 * 用角色页建出来的本来就是用户。
 */
const props = defineProps<{
  modelValue: boolean
  kind: DbKind
  connId: string
  /** SQL Server 的用户建在哪个库；其余家忽略 */
  database?: string
  /** 编辑哪个用户：MySQL 传 `user@host`；不传 = 新建 */
  editing?: string
  /** 异步提交回调：await 它让 loading 覆盖真正的执行时长 */
  submit: (payload: CreateUserInput) => Promise<void>
  alter: (payload: AlterUserInput) => Promise<void>
}>()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  /** 请求关闭标签（× / 取消 / 建完） */
  close: []
}>()

const store = useAppStore()
const saving = ref(false)

type Tab =
  | 'general'
  | 'advanced'
  | 'member'
  | 'quota'
  | 'syspriv'
  | 'objpriv'
  | 'dbpriv'
  | 'sql'

const tab = ref<Tab>('general')
const loading = ref(false)
/** 默认表空间候选（达梦 / Oracle），读不到就退回手输 */
const tablespaces = ref<string[]>([])
/** 临时表空间候选（Oracle）：从同一份清单里挑 CONTENTS=TEMPORARY 的 */
const tempTablespaces = ref<string[]>([])
/** 概要文件候选（Oracle）：DBA_PROFILES */
const profiles = ref<string[]>([])
/** 可授予的角色候选：PG / 金仓 / 达梦 / Oracle / SQL Server 都是"角色 TO 用户" */
const roleOptions = ref<string[]>([])
const note = ref('')
const preview = ref<{ sql: string[]; error?: string }>({ sql: [] })
/** 编辑态：原值（用来算授/收角色的差集） */
const origRoles = ref<string[]>([])
const info = ref<UserInfo | null>(null)

const isEdit = computed(() => !!props.editing)
/** 编辑哪个账号：MySQL 的 editing 是 `user@host`，要拆开 */
const editName = computed(() => {
  const raw = (props.editing || '').trim()
  if (!raw) return { name: '', host: '%' }
  if (!isMysqlLike(props.kind) && !raw.includes('@')) return { name: raw, host: '%' }
  const at = raw.lastIndexOf('@')
  return at < 0 ? { name: raw, host: '%' } : { name: raw.slice(0, at), host: raw.slice(at + 1) }
})

const form = reactive({
  name: '',
  password: '',
  confirm: '',
  host: '%',
  defaultTablespace: '',
  defaultSchema: 'dbo',
  canLogin: true,
  superuser: false,
  createDb: false,
  createRole: false,
  connectionLimit: -1,
  comment: '',
  grantConnect: true,
  quotaUnlimited: true,
  /** 已勾选的角色：新建 = 建完要授的；编辑 = 最终该有的（差集提交） */
  roles: [] as string[],
  /* ---- Navicat 同款配置项 ---- */
  /** MySQL：认证插件，空 = 服务端默认 */
  authPlugin: '',
  /** MySQL：资源限制，0 = 不限制 */
  maxQuestions: 0,
  maxUpdates: 0,
  maxConnections: 0,
  maxUserConnections: 0,
  /** PG 系：账号有效期，空 = 永不过期 */
  validUntil: '',
  /** Oracle：临时表空间 / 配置文件 / 账户状态 / 口令过期 */
  defaultTempTablespace: '',
  profile: '',
  /** Oracle：验证方式 PASSWORD / EXTERNAL / GLOBAL（Navicat「验证」） */
  authMode: 'PASSWORD' as 'PASSWORD' | 'EXTERNAL' | 'GLOBAL',
  accountLocked: false,
  passwordExpire: false,
  /**
   * Oracle：默认表空间上的配额（MB）。
   *
   * Navicat 的「配额」页是一张 表空间 / 配额 / 单位 的表；这里收敛成一个数：
   * 值落在**默认表空间**上，0 表示不额外给（配合 quotaUnlimited 二选一）。
   * 真要多表空间分别配额，建完到「编辑用户」里那句话更清楚。
   */
  quotaSizeMB: 0,
  /** Oracle / 达梦：授角色时带上 WITH ADMIN OPTION（被授者还能转授，达梦用） */
  grantAdminOption: false,
  /** Oracle：带「管理选项」的角色（Navicat「成员属于」页，逐角色） */
  roleAdmin: [] as string[],
  /** Oracle：要额外授的系统权限（CREATE TABLE / UNLIMITED TABLESPACE 这类） */
  sysPrivileges: [] as string[],
  /** Oracle：带 WithGrantOption 的系统权限（Navicat「服务器权限」页第三列） */
  sysPrivWithGrant: [] as string[],
  /**
   * Oracle 配额页：一行 = 一个表空间 + 配额值 + 单位（Navicat「配额」页那张表）。
   * 默认表空间那一行也在这里（不再是常规页的快捷控件），和 Navicat 一致。
   */
  quotas: [] as { tablespace: string; unlimited: boolean; sizeMB: number; unit: 'K' | 'M' | 'G' }[],
  /** Oracle：全部已授角色都默认生效（= DEFAULT ROLE ALL，建号时的默认行为） */
  defaultRolesAll: true,
  /** Oracle：只让这几个角色默认生效（defaultRolesAll 关掉时才有意义；空 = NONE） */
  defaultRoles: [] as string[],
  /** Oracle：对象级权限行（模式.对象 + 权限集合 + 是否可转授） */
  objRows: [] as { object: string; privileges: string[]; withGrantOption: boolean }[],
  /** SQL Server：绑定已有登录名，空 = 新建同名登录名 */
  loginName: '',
  /* ---- MySQL：Navicat 常规 / 高级 / 成员属于 / 权限 四页剩下的那几项 ---- */
  /** 口令过期策略：DEFAULT = 跟全局；NEVER = 永不过期；INTERVAL = 每 N 天 */
  passwordExpirePolicy: 'DEFAULT' as 'DEFAULT' | 'NEVER' | 'INTERVAL',
  /** INTERVAL 模式的天数 */
  passwordExpireDays: 90,
  /** SSL 分组：空 = 不要求；ANY / X509 / SPECIFIED */
  sslType: '',
  sslIssuer: '',
  sslSubject: '',
  sslCipher: '',
  /** 成员属于页里"默认"勾上的那几个角色（SET DEFAULT ROLE） */
  mysqlDefaultRoles: [] as string[],
  /** 权限页的行：数据库 / 名称 + 权限集合 */
  dbRows: [] as { database: string; table: string; privileges: string[] }[]
})

const isMysql = computed(() => isMysqlLike(props.kind))
const isPg = computed(() => props.kind === 'postgres' || props.kind === 'kingbase')
const isMssql = computed(() => props.kind === 'mssql')
const isOracle = computed(() => props.kind === 'oracle')
/** 达梦 / Oracle：账号带默认表空间 */
const hasTablespace = computed(() => props.kind === 'dm' || isOracle.value)
/** 密码是必需的几家（编辑态一律可空 = 不改） */
const needPassword = computed(
  () =>
    !isPg.value &&
    !isEdit.value &&
    !(isMssql.value && form.loginName.trim()) &&
    !(isOracle.value && form.authMode !== 'PASSWORD')
)
/** 有没有"角色 TO 用户"这一层。MySQL 的角色少用，入口留在角色分组那边 */
const hasRoles = computed(() => !isMysql.value)
/** MySQL 的「高级」页：Navicat 把四栏资源限制单独放一页 */
const hasAdvanced = computed(() => isMysql.value)

/**
 * Oracle 的「服务器权限」页。
 *
 * Navicat 的「新建用户」有这一页（Privilege / Grant / WithGrant 三列），对应的是
 * Oracle 的**系统权限**（GRANT CREATE TABLE TO u）。角色那一层管不到这些细项：
 * CONNECT 角色自带 CREATE SESSION，但 CREATE TABLE / UNLIMITED TABLESPACE 都不在里面。
 * 编辑态也显示：回读 DBA_SYS_PRIVS，勾上 = 补授，取消勾 = REVOKE（预览里一眼能看到）。
 *
 * MySQL / MariaDB 也有同一页：那边叫"服务器权限"，读的是 SHOW GRANTS 里
 * `ON *.*` 那一行，写的是 `GRANT … ON *.* TO u`。
 */
const hasSysPriv = computed(() => isOracle.value || isMysql.value)
/**
 * Oracle 的「权限」页（Navicat 把对象权限就叫"权限"）。
 * 达梦的语序不同，不硬凑 —— 只有 Oracle 显示这一页。
 */
const hasObjPriv = computed(() => isOracle.value)
/** Oracle 的「配额」页：Navicat 是一张 表空间 / 配额 / 单位 的表 */
const hasQuota = computed(() => isOracle.value)

/**
 * 「成员属于」页：Navicat 在 MySQL 和 Oracle 下都有这一页，只是列不同 ——
 *   - MySQL：名称 / 授予 / 默认
 *   - Oracle：角色名称 / 授予 / 管理选项 / 作为默认
 * MySQL 8 起有原生角色（GRANT role TO user），MariaDB 10.x 也有。
 */
const hasMember = computed(() => isMysql.value || isOracle.value)

/**
 * MySQL 的「权限」页：数据库 / 名称 两级目标 + 一排权限勾（GRANT … ON db.tbl）。
 *
 * 和「服务器权限」不是一层：那一页写 `ON *.*`（整个实例），这一页写
 * `ON \`db\`.*` 或 `ON \`db\`.\`tbl\``，只影响具体库 / 表。
 */
const hasDbPriv = computed(() => isMysql.value)
/** 编辑态回读的系统权限：用来算差集，也用来把清单外的权限补进勾选列表 */
const origSysPrivs = ref<string[]>([])
/** 编辑态回读的库 / 表级权限（MySQL）：「权限」页按目标 + 权限取差集 */
const origDbPrivs = ref<{ database: string; table: string; privileges: string[] }[]>([])

/**
 * Oracle「权限」页的权限列（Navicat 那张宽表就是一列一个权限）。
 * 顺序照 Navicat 截图里的字母序排，后面几个是表 / 视图 / 过程上常用的补充。
 */
const OBJ_PRIVS = [
  'ALTER',
  'DEBUG',
  'DELETE',
  'EXECUTE',
  'FLASHBACK',
  'INDEX',
  'INSERT',
  'LOCK',
  'READ',
  'REFERENCES',
  'SELECT',
  'UPDATE',
  'WRITE',
  'MERGE VIEW',
  'ON COMMIT REFRESH',
  'QUERY REWRITE'
]

/**
 * MySQL / MariaDB 的服务器权限清单（Navicat「服务器权限」页那一列）。
 *
 * 顺序照 MariaDB 11.8 的 SHOW PRIVILEGES 排，MySQL 8 多出来的几个
 * （BINLOG_ADMIN / CONNECTION_ADMIN 之类）也一并列上 —— 多列出来的项在
 * 老版本上勾了会被服务端拒，但至少不会"想勾却找不到"。
 * `USAGE` 不在里面：它是"没有任何权限"的占位词，勾上没有意义。
 */
const MYSQL_SERVER_PRIVS: { name: string; note?: string }[] = [
  { name: 'ALTER' },
  { name: 'ALTER ROUTINE' },
  { name: 'BINLOG_ADMIN', note: 'MySQL 8' },
  { name: 'BINLOG_MONITOR', note: 'MySQL 8' },
  { name: 'BINLOG_REPLAY', note: 'MySQL 8' },
  { name: 'CONNECTION_ADMIN', note: 'MySQL 8' },
  { name: 'CREATE' },
  { name: 'CREATE ROUTINE' },
  { name: 'CREATE TEMPORARY TABLES' },
  { name: 'CREATE USER' },
  { name: 'CREATE VIEW' },
  { name: 'DELETE' },
  { name: 'DROP' },
  { name: 'EVENT' },
  { name: 'EXECUTE' },
  { name: 'FILE' },
  { name: 'GRANT OPTION', note: '能把自己有的权限转授出去' },
  { name: 'INDEX' },
  { name: 'INSERT' },
  { name: 'LOCK TABLES' },
  { name: 'PROCESS' },
  { name: 'PROXY' },
  { name: 'REFERENCES' },
  { name: 'RELOAD' },
  { name: 'REPLICATION CLIENT' },
  { name: 'REPLICATION MASTER ADMIN' },
  { name: 'REPLICATION SLAVE' },
  { name: 'REPLICATION SLAVE ADMIN' },
  { name: 'SELECT' },
  { name: 'SET USER' },
  { name: 'SHOW DATABASES' },
  { name: 'SHOW VIEW' },
  { name: 'SHUTDOWN' },
  { name: 'SLAVE MONITOR', note: 'MariaDB' },
  { name: 'SUPER' },
  { name: 'TRIGGER' },
  { name: 'UPDATE' }
]

/**
 * MySQL 库 / 表级权限的候选（「权限」页那张宽表）。
 *
 * 取 `GRANT` 在库级和表级都合法的那些：CREATE USER / FILE / PROCESS 这类
 * 只能授到 `*.*`，出现在这一页里勾了也只会得到一条语法错误。
 */
const MYSQL_DB_PRIVS = [
  'ALTER',
  'ALTER ROUTINE',
  'CREATE',
  'CREATE ROUTINE',
  'CREATE TEMPORARY TABLES',
  'CREATE VIEW',
  'DELETE',
  'DROP',
  'EVENT',
  'EXECUTE',
  'GRANT OPTION',
  'INDEX',
  'INSERT',
  'LOCK TABLES',
  'REFERENCES',
  'SELECT',
  'SHOW VIEW',
  'TRIGGER',
  'UPDATE'
]

/**
 * 常用系统权限清单。
 *
 * 不照搬 DBA_SYS_PRIVS 的几百条：那一长串在建号的头五分钟里没人会翻，
 * 反而是这二十来条覆盖了"给个能建表能查询的账号"的全部场景。
 * 需要冷门权限的，建完之后在 SQL 窗口一句 GRANT 更快。
 */
const SYS_PRIVS: { name: string; note?: string }[] = [
  { name: 'CREATE SESSION', note: '登录（CONNECT 角色已含）' },
  { name: 'CREATE TABLE' },
  { name: 'CREATE VIEW' },
  { name: 'CREATE SEQUENCE' },
  { name: 'CREATE PROCEDURE' },
  { name: 'CREATE TRIGGER' },
  { name: 'CREATE TYPE' },
  { name: 'CREATE SYNONYM' },
  { name: 'CREATE JOB' },
  { name: 'CREATE ANY TABLE', note: '在别的模式里建表' },
  { name: 'SELECT ANY TABLE', note: '读全库（慎给）' },
  { name: 'INSERT ANY TABLE' },
  { name: 'UPDATE ANY TABLE' },
  { name: 'DELETE ANY TABLE' },
  { name: 'ALTER ANY TABLE' },
  { name: 'DROP ANY TABLE' },
  { name: 'UNLIMITED TABLESPACE', note: '不占配额（慎给）' },
  { name: 'SELECT ANY DICTIONARY' },
  { name: 'CREATE USER', note: '能建别的用户' },
  { name: 'ALTER USER' },
  { name: 'DROP USER' },
  { name: 'GRANT ANY PRIVILEGE', note: '能把权限转授出去' },
  { name: 'EXP_FULL_DATABASE' },
  { name: 'IMP_FULL_DATABASE' }
]

/** 服务器权限的筛选框 */
const privFilter = ref('')
/** 当前库类型对应的服务器权限清单：MySQL 用自己那份，其余（Oracle）用 SYS_PRIVS */
const sysPrivCatalog = computed(() => (isMysql.value ? MYSQL_SERVER_PRIVS : SYS_PRIVS))
const privShown = computed(() => {
  /*
   * 清单外的权限也要列出来：DBA 直接授的冷门权限（CREATE ANY VIEW 之类）如果
   * 不在列表里，用户打开表单就看不到它，一保存就被当成"取消勾选"而 REVOKE 掉。
   */
  const catalog = sysPrivCatalog.value
  const extra = origSysPrivs.value
    .filter((n) => !catalog.some((p) => p.name === n))
    .map((name) => ({ name, note: '已有权限（不在常用清单里）' }))
  const all = extra.length ? [...extra, ...catalog] : catalog
  const q = privFilter.value.trim().toUpperCase()
  if (!q) return all
  return all.filter((p) => p.name.includes(q) || (p.note || '').toUpperCase().includes(q))
})
/**
 * Oracle「权限」页：每一行对象的权限列（可筛选，Navicat 有个 Privilege Filter）。
 */
const objPrivFilter = ref('')
const objPrivColumns = computed(() => {
  const q = objPrivFilter.value.trim().toUpperCase()
  return q ? OBJ_PRIVS.filter((p) => p.includes(q)) : OBJ_PRIVS
})

/** 达梦建用户最常勾的两个系统角色 */
const DM_BUILTIN_ROLES = ['DBA', 'RESOURCE', 'PUBLIC']

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    reset()
    // 编辑态先把名字填上，再去库里读回其余属性
    form.name = editName.value.name
    form.host = editName.value.host
    if (isEdit.value) void loadInfo()
    if (hasTablespace.value) void loadTablespaces()
    if (isOracle.value) void loadProfiles()
    // MySQL 的「成员属于」也要一份角色清单（roleNames 已在 mysql 驱动里实现）
    if (hasRoles.value || hasMember.value) void loadRoleOptions()
  },
  { immediate: true }
)

function reset(): void {
  form.name = ''
  form.password = ''
  form.confirm = ''
  form.host = '%'
  form.defaultTablespace = ''
  form.defaultSchema = 'dbo'
  form.canLogin = true
  form.superuser = false
  form.createDb = false
  form.createRole = false
  form.connectionLimit = -1
  form.comment = ''
  form.grantConnect = true
  form.quotaUnlimited = true
  form.roles = []
  form.authPlugin = ''
  form.maxQuestions = 0
  form.maxUpdates = 0
  form.maxConnections = 0
  form.maxUserConnections = 0
  form.validUntil = ''
  form.defaultTempTablespace = ''
  form.profile = ''
  form.authMode = 'PASSWORD'
  form.accountLocked = false
  form.passwordExpire = false
  form.loginName = ''
  // 这几项以前漏了重置：连着开两个用户时，上一个的勾选会漏到下一个表单里
  form.sysPrivileges = []
  form.sysPrivWithGrant = []
  form.roleAdmin = []
  form.quotas = []
  form.defaultRolesAll = true
  form.defaultRoles = []
  form.objRows = []
  form.quotaSizeMB = 0
  form.grantAdminOption = false
  form.passwordExpirePolicy = 'DEFAULT'
  form.passwordExpireDays = 90
  form.sslType = ''
  form.sslIssuer = ''
  form.sslSubject = ''
  form.sslCipher = ''
  form.mysqlDefaultRoles = []
  form.dbRows = []
  origSysPrivs.value = []
  origDbPrivs.value = []
  origRoles.value = []
  info.value = null
  note.value = ''
  preview.value = { sql: [] }
  tab.value = 'general'
}

/** 读回这个用户当前的样子（不含口令） */
async function loadInfo(): Promise<void> {
  loading.value = true
  try {
    const connId = props.connId
    const inf = await store.withSid(connId, (sid) =>
      window.api.db.userInfo(
        sid,
        props.database || undefined,
        form.name,
        isMysql.value ? form.host : undefined
      )
    )
    info.value = inf
    if (inf.host) form.host = inf.host
    if (typeof inf.defaultTablespace === 'string') form.defaultTablespace = inf.defaultTablespace
    if (typeof inf.defaultSchema === 'string') form.defaultSchema = inf.defaultSchema || 'dbo'
    if (typeof inf.canLogin === 'boolean') form.canLogin = inf.canLogin
    if (typeof inf.superuser === 'boolean') form.superuser = inf.superuser
    if (typeof inf.createDb === 'boolean') form.createDb = inf.createDb
    if (typeof inf.createRole === 'boolean') form.createRole = inf.createRole
    if (typeof inf.connectionLimit === 'number') form.connectionLimit = inf.connectionLimit
    if (typeof inf.comment === 'string') form.comment = inf.comment
    if (typeof inf.quotaUnlimited === 'boolean') form.quotaUnlimited = inf.quotaUnlimited
    if (typeof inf.authPlugin === 'string') form.authPlugin = inf.authPlugin
    if (typeof inf.maxQuestions === 'number') form.maxQuestions = inf.maxQuestions
    if (typeof inf.maxUpdates === 'number') form.maxUpdates = inf.maxUpdates
    if (typeof inf.maxConnections === 'number') form.maxConnections = inf.maxConnections
    if (typeof inf.maxUserConnections === 'number') form.maxUserConnections = inf.maxUserConnections
    if (typeof inf.validUntil === 'string') form.validUntil = inf.validUntil
    if (typeof inf.defaultTempTablespace === 'string') form.defaultTempTablespace = inf.defaultTempTablespace
    if (typeof inf.profile === 'string') form.profile = inf.profile
    if (inf.authMode === 'EXTERNAL' || inf.authMode === 'GLOBAL') form.authMode = inf.authMode
    if (typeof inf.accountStatus === 'string') {
      form.accountLocked = inf.accountStatus.includes('LOCKED')
      form.passwordExpire = inf.accountStatus.includes('EXPIRED')
    }
    if (typeof inf.loginName === 'string') form.loginName = inf.loginName
    form.roles = [...(inf.roles || [])]
    origRoles.value = [...(inf.roles || [])]

    /* ---- MySQL：口令过期策略 / SSL / 库表权限 ---- */
    if (isMysql.value) {
      form.passwordExpirePolicy = inf.passwordExpirePolicy || 'DEFAULT'
      form.passwordExpireDays = inf.passwordExpireDays || 90
      form.sslType = (inf.sslType || '').toUpperCase()
      form.sslIssuer = inf.sslIssuer || ''
      form.sslSubject = inf.sslSubject || ''
      form.sslCipher = inf.sslCipher || ''
      /*
       * 库表权限：一个 GRANT 目标一行。`table` 空 = 整库（ON db.*），
       * 界面里「名称」列留空就是这个意思，比写个 `*` 更贴着 Navicat 的样子。
       */
      form.dbRows = (inf.dbPrivs || []).map((d) => ({
        database: d.database,
        table: d.table || '',
        privileges: [...(d.privileges || [])]
      }))
      origDbPrivs.value = form.dbRows.map((r) => ({ ...r, privileges: [...r.privileges] }))
      form.mysqlDefaultRoles = [...(inf.defaultRoles || [])]
    }

    /* ---- 授权细节回读（系统权限 / 配额 / 默认角色 / 对象权限）---- */
    form.sysPrivileges = [...(inf.sysPrivileges || [])]
    origSysPrivs.value = [...(inf.sysPrivileges || [])]
    form.sysPrivWithGrant = [...(inf.sysPrivWithGrant || [])]
    form.roleAdmin = [...(inf.roleAdmin || [])]
    /*
     * 配额：Navicat「配额」页是一张全量表，默认表空间那一行也在表里，
     * 不再拆成常规页的快捷控件（那样同一个表空间会出现两次）。
     * DBA_TS_QUOTAS 里给的是字节数，驱动折成 MB，单位统一显示 M —— 用户改单位时
     * 改的是界面值，保存时按所选单位原样发给 QUOTA。
     */
    if (inf.quotas?.length) {
      form.quotas = inf.quotas.map((z) => ({
        tablespace: z.tablespace,
        unlimited: !!z.unlimited,
        sizeMB: z.sizeMB ?? 0,
        unit: z.unit || 'M'
      }))
    }
    /*
     * 默认角色：DBA_ROLE_PRIVS 的 DEFAULT_ROLE 是逐角色一列，回读时判断
     * "是不是全部角色都默认"——是就收成开关的 ON（DEFAULT ROLE ALL）。
     */
    const roleList = form.roles
    const defRoles = inf.defaultRoles || []
    form.defaultRolesAll = roleList.length > 0 && roleList.every((r) => defRoles.includes(r))
    form.defaultRoles = form.defaultRolesAll ? [] : [...defRoles]
    form.objRows = (inf.objectPrivs || []).map((o) => ({
      object: o.owner ? `${o.owner}.${o.object}` : o.object,
      privileges: [...(o.privileges || [])],
      withGrantOption: !!o.withGrantOption
    }))
    if (inf.note) note.value = inf.note
  } catch (err) {
    note.value = '读不到这个用户的属性：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

/**
 * 角色候选。
 *
 * 把"当前已经有的"并进候选里：某些角色是 DBA 直接授的、不在 roleNames 那份清单里
 * （或者当前账号没权限读全），下拉里没有这一项的话，用户一打开就看不到它，
 * 保存时还会被当成"被取消了"而 REVOKE 掉。
 */
async function loadRoleOptions(): Promise<void> {
  try {
    const connId = props.connId
    const list = await store.withSid(connId, (sid) =>
      window.api.db.roleNames(sid, props.database || undefined)
    )
    const merged = [...list]
    // 达梦的三个内置角色一定要在候选里：非 DBA 账号读 DBA_ROLES 只看到自己那几个
    if (props.kind === 'dm') {
      for (const r of DM_BUILTIN_ROLES) if (!merged.includes(r)) merged.push(r)
    }
    for (const r of [...origRoles.value, ...form.roles]) {
      if (!merged.includes(r)) merged.push(r)
    }
    roleOptions.value = merged
  } catch {
    roleOptions.value = [...origRoles.value]
  }
}

/**
 * 「成员属于」页的两列勾选。
 *
 * 取消「授予」时顺手把「默认」也摘掉：MySQL 里没授过的角色不能是默认角色，
 * 留着那个勾下一次保存必然报 "Role … is not granted to …"。
 */
function toggleRole(name: string, on: boolean): void {
  if (on) {
    if (!form.roles.includes(name)) form.roles.push(name)
    return
  }
  form.roles = form.roles.filter((r) => r !== name)
  form.mysqlDefaultRoles = form.mysqlDefaultRoles.filter((r) => r !== name)
}

function toggleDefaultRole(name: string, on: boolean): void {
  if (on) {
    if (!form.mysqlDefaultRoles.includes(name)) form.mysqlDefaultRoles.push(name)
    return
  }
  form.mysqlDefaultRoles = form.mysqlDefaultRoles.filter((r) => r !== name)
}

/* ---- Oracle「权限」页：对象矩阵里的一个权限格 ---- */
function toggleObjPriv(
  row: { object: string; privileges: string[]; withGrantOption: boolean },
  priv: string,
  on: boolean
): void {
  const cur = row.privileges.map((p) => p.toUpperCase())
  if (on) {
    if (!cur.includes(priv)) row.privileges.push(priv)
  } else {
    row.privileges = row.privileges.filter((p) => p.toUpperCase() !== priv)
  }
  schedulePreview()
}

/* ---- Oracle「服务器权限」页的两列勾选：Grant / WithGrantOption ---- */
function toggleSysPriv(name: string, on: boolean): void {
  if (on) {
    if (!form.sysPrivileges.includes(name)) form.sysPrivileges.push(name)
  } else {
    form.sysPrivileges = form.sysPrivileges.filter((p) => p !== name)
    form.sysPrivWithGrant = form.sysPrivWithGrant.filter((p) => p !== name)
  }
  schedulePreview()
}

function toggleSysPrivGrant(name: string, on: boolean): void {
  if (on) {
    if (!form.sysPrivWithGrant.includes(name)) form.sysPrivWithGrant.push(name)
  } else {
    form.sysPrivWithGrant = form.sysPrivWithGrant.filter((p) => p !== name)
  }
  schedulePreview()
}

/* ---- Oracle「成员属于」页的三列勾选：授予 / 管理选项 / 作为默认 ---- */
function toggleRoleAdmin(name: string, on: boolean): void {
  if (on) {
    if (!form.roleAdmin.includes(name)) form.roleAdmin.push(name)
  } else {
    form.roleAdmin = form.roleAdmin.filter((r) => r !== name)
  }
  schedulePreview()
}

/** Oracle 的「作为默认」列：DEFAULT ROLE ALL 时对所有已授角色都显示勾上 */
function oracleRoleIsDefault(name: string): boolean {
  return form.defaultRolesAll
    ? form.roles.includes(name)
    : form.defaultRoles.includes(name)
}

function toggleOracleDefaultRole(name: string, on: boolean): void {
  /*
   * 一旦手动改某个角色的默认状态，就从"全部默认（ALL）"切到显式名单。
   * 显式名单以当前可见的已授角色为底，避免漏掉本来勾着的那些。
   */
  if (form.defaultRolesAll) {
    form.defaultRoles = [...form.roles]
    form.defaultRolesAll = false
  }
  if (on) {
    if (!form.defaultRoles.includes(name)) form.defaultRoles.push(name)
  } else {
    form.defaultRoles = form.defaultRoles.filter((r) => r !== name)
  }
  schedulePreview()
}

/** 「权限」页加一行 / 删一行 */
function addDbRow(): void {
  form.dbRows.push({ database: '', table: '', privileges: [] })
}

async function loadTablespaces(): Promise<void> {
  loading.value = true
  try {
    const connId = props.connId
    const list = await store.withSid(connId, (sid) =>
      window.api.db.tablespaces(sid, props.database || undefined)
    )
    /*
     * 默认表空间只能选永久表空间：Oracle 的 TEMP 表空间选进 DEFAULT TABLESPACE
     * 会直接报 ORA-12914（can not assign blocks from a temporary tablespace）。
     * 所以按 CONTENTS 分成两份，临时的那份给「临时表空间」那一栏用。
     */
    const permanent = list.filter((t) => (t.type || 'PERMANENT') !== 'TEMPORARY')
    tablespaces.value = permanent.map((t) => t.name)
    tempTablespaces.value = list.filter((t) => t.type === 'TEMPORARY').map((t) => t.name)
    // 只有一个默认表空间时先选上：绝大多数情况下这就是用户想要的
    if (!form.defaultTablespace && tablespaces.value.length === 1) {
      form.defaultTablespace = tablespaces.value[0]
    }
  } catch (err) {
    note.value = '读不到表空间列表，可以手输：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

/** 概要文件候选（Oracle）。读不到就只给 DEFAULT，表单不会因此打不开 */
async function loadProfiles(): Promise<void> {
  try {
    const connId = props.connId
    const list = await store.withSid(connId, (sid) =>
      window.api.db.profiles(sid, props.database || undefined)
    )
    profiles.value = list.length ? list : ['DEFAULT']
  } catch {
    profiles.value = ['DEFAULT']
  }
}

function stripShell(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  // IPC 的错误是双层壳：Error invoking remote method 'x': Error: 真正的原因
  return raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
}

/**
 * Oracle 的配额全量清单（Navicat「配额」页那张表）。
 *
 * 一行一个表空间，同名只留一行：两句 QUOTA 落同一个表空间时后一句会静默覆盖
 * 前一句，界面上却看不出哪句生效。默认表空间那一行也在表里，不再单独拼。
 */
function oracleQuotas(): UserQuotaSpec[] {
  const out: UserQuotaSpec[] = []
  const seen = new Set<string>()
  for (const r of form.quotas) {
    const t = r.tablespace.trim()
    if (!t || seen.has(t.toUpperCase())) continue
    seen.add(t.toUpperCase())
    out.push(
      r.unlimited
        ? { tablespace: t, unlimited: true }
        : {
            tablespace: t,
            sizeMB: Math.max(0, Math.trunc(r.sizeMB)),
            unit: r.unit || 'M'
          }
    )
  }
  return out
}

/**
 * 库 / 表级权限的差集（MySQL「权限」页）。
 *
 * 比较键是 `库.表`（表空 = 整库），值是该目标上的权限集合。
 * 界面删掉一整行 = 这个目标上的权限全收回，和 Oracle 对象权限那一页同一套规矩。
 */
function dbPrivDiff(): { grants: UserDbPriv[]; revokes: UserDbPriv[] } {
  const key = (d: string, t?: string): string =>
    `${(d || '').trim().toLowerCase()}.${(t || '').trim().toLowerCase()}`
  const before = new Map<string, { database: string; table: string; privileges: string[] }>()
  for (const r of origDbPrivs.value) {
    before.set(key(r.database, r.table), {
      database: r.database,
      table: r.table,
      privileges: r.privileges.map((p) => p.toUpperCase())
    })
  }
  const grants: UserDbPriv[] = []
  const revokes: UserDbPriv[] = []
  const seen = new Set<string>()
  for (const r of form.dbRows) {
    const db = r.database.trim()
    const cur = r.privileges.map((p) => p.toUpperCase())
    if (!db || !cur.length) continue
    const k = key(db, r.table)
    seen.add(k)
    const old = before.get(k)?.privileges || []
    const add = cur.filter((p) => !old.includes(p))
    const drop = old.filter((p) => !cur.includes(p))
    const target = { database: db, table: r.table.trim() || undefined }
    if (add.length) grants.push({ ...target, privileges: add })
    if (drop.length) revokes.push({ ...target, privileges: drop })
  }
  // 整行被删掉 = 这个库 / 表上的权限全收回
  for (const [k, o] of before) {
    if (!seen.has(k)) {
      revokes.push({ database: o.database, table: o.table || undefined, privileges: o.privileges })
    }
  }
  return { grants, revokes }
}

/** 配额的比较键：只比"哪个表空间给多少"，顺序无关 */
function quotaKey(list?: { tablespace: string; unlimited?: boolean; sizeMB?: number; unit?: string }[]): string {
  return (list || [])
    .map((z) =>
      `${z.tablespace.toUpperCase()}:${z.unlimited ? 'U' : Math.max(0, Math.trunc(z.sizeMB ?? 0)) + (z.unit || 'M')}`
    )
    .sort()
    .join('|')
}

/** 默认角色的比较键：'ALL' / 'NONE' / 名单 */
function defaultRoleKey(all: boolean, list: string[]): string {
  if (all) return 'ALL'
  return list.length ? [...list].map((r) => r.toUpperCase()).sort().join(',') : 'NONE'
}

/**
 * 对象权限的差集。
 *
 * 库里一行是"对象 + 一条权限"，界面上是一行"对象 + 权限集合"，
 * 所以按对象聚合后再逐条比。转授权收窄（原来能转授、现在不能）必须
 * REVOKE 再 GRANT —— Oracle 没有"只收回转授权"以外的写法，
 * 而普通 REVOKE 会把权限本身一起收走，所以要紧跟着再授一次。
 */
function objectPrivDiff(): { grants: ObjectPrivSpec[]; revokes: ObjectPrivSpec[] } {
  const norm = (s: string): string => s.trim().replace(/\s+/g, '').toUpperCase()
  const before = new Map<string, { object: string; privileges: string[]; withGrantOption: boolean }>()
  for (const o of info.value?.objectPrivs || []) {
    const object = o.owner ? `${o.owner}.${o.object}` : o.object
    before.set(norm(object), {
      object,
      privileges: (o.privileges || []).map((p) => p.toUpperCase()),
      withGrantOption: !!o.withGrantOption
    })
  }

  const grants: ObjectPrivSpec[] = []
  const revokes: ObjectPrivSpec[] = []
  const seen = new Set<string>()

  for (const r of form.objRows) {
    const object = r.object.trim()
    const cur = r.privileges.map((p) => p.toUpperCase())
    if (!object || !cur.length) continue
    const key = norm(object)
    seen.add(key)
    const old = before.get(key)
    const oldPrivs = old?.privileges || []

    if (old?.withGrantOption && !r.withGrantOption) {
      // 只收窄转授权：先全收回，紧跟着按当前权限集合重授（不带 option）
      revokes.push({ object, privileges: cur })
      grants.push({ object, privileges: cur, withGrantOption: false })
    } else {
      const add = cur.filter((p) => !oldPrivs.includes(p))
      if (add.length) grants.push({ object, privileges: add, withGrantOption: r.withGrantOption })
    }
    const drop = oldPrivs.filter((p) => !cur.includes(p))
    if (drop.length) revokes.push({ object, privileges: drop })
  }
  // 界面上整行被删掉 = 这个对象上的权限全收回
  for (const [key, o] of before) {
    if (!seen.has(key)) revokes.push({ object: o.object, privileges: o.privileges })
  }
  return { grants, revokes }
}

/**
 * 交给主进程的 DDL 描述。
 *
 * 预览和执行必须出自同一份 —— 语句由主进程按数据库种类拼，
 * 前端不自己拼一句"看着差不多"的。
 */
function createFields(): CreateUserInput {
  const base: CreateUserInput = {
    database: props.database,
    name: form.name.trim() || '新用户',
    password: form.password
  }
  if (isMysql.value) {
    return {
      ...base,
      host: form.host.trim() || '%',
      // 0 = 不限制，不往上送（主进程只在 >= 0 时才拼 WITH MAX_…）
      authPlugin: form.authPlugin || undefined,
      maxQuestions: form.maxQuestions || undefined,
      maxUpdates: form.maxUpdates || undefined,
      maxConnections: form.maxConnections || undefined,
      maxUserConnections: form.maxUserConnections || undefined,
      // 口令过期：DEFAULT 不送（= 跟全局走，本来就不用发子句）
      passwordExpirePolicy: form.passwordExpirePolicy === 'DEFAULT' ? undefined : form.passwordExpirePolicy,
      passwordExpireDays:
        form.passwordExpirePolicy === 'INTERVAL' ? Math.max(1, form.passwordExpireDays) : undefined,
      // SSL：空 = 不要求；其余交给主进程拼 REQUIRE 子句
      sslType: form.sslType || undefined,
      sslIssuer: form.sslType === 'SPECIFIED' ? form.sslIssuer.trim() || undefined : undefined,
      sslSubject: form.sslType === 'SPECIFIED' ? form.sslSubject.trim() || undefined : undefined,
      sslCipher: form.sslType === 'SPECIFIED' ? form.sslCipher.trim() || undefined : undefined,
      // 成员属于：建号时勾上的角色直接 GRANT
      grantRoles: form.roles,
      // 默认角色只在勾了具体几个时才发；一个没勾 = 跟服务端默认走
      defaultRoles: form.mysqlDefaultRoles.length ? [...form.mysqlDefaultRoles] : undefined,
      dbPrivs: form.dbRows
        .filter((r) => r.database.trim() && r.privileges.length)
        .map((r) => ({
          database: r.database.trim(),
          table: r.table.trim() || undefined,
          privileges: [...r.privileges]
        }))
    }
  }
  if (isPg.value) {
    return {
      ...base,
      canLogin: form.canLogin,
      superuser: form.superuser,
      createDb: form.createDb,
      createRole: form.createRole,
      connectionLimit: form.connectionLimit,
      validUntil: form.validUntil || undefined,
      comment: form.comment.trim() || undefined,
      grantRoles: form.roles
    }
  }
  if (isMssql.value) {
    return {
      ...base,
      defaultSchema: form.defaultSchema.trim() || 'dbo',
      // 给了就是"绑已有登录名"，不再建登录名（此时密码也不是必填）
      loginName: form.loginName.trim() || undefined,
      grantRoles: form.roles
    }
  }
  return {
    ...base,
    defaultTablespace: form.defaultTablespace.trim() || undefined,
    defaultTempTablespace: isOracle.value ? form.defaultTempTablespace.trim() || undefined : undefined,
    profile: isOracle.value ? form.profile.trim() || undefined : undefined,
    authMode: isOracle.value ? form.authMode : undefined,
    accountLocked: isOracle.value && form.accountLocked ? true : undefined,
    passwordExpire: isOracle.value && form.passwordExpire ? true : undefined,
    /* Navicat 没有单独的 CONNECT 勾选项：在「成员属于」页里按角色勾。
       内置的 grantConnect 仍默认给上，避免不加角色建出来的账号连不上库。 */
    grantConnect: form.grantConnect,
    /*
     * Oracle 的配额完全由「配额」页那张表决定。显式传 false 关掉主进程里
     * "没给 quotas 就默认 QUOTA UNLIMITED ON 默认表空间"的老兜底 ——
     * Navicat 新建用户时配额页一行都不勾，建出来就是没有配额。
     */
    quotaUnlimited: isOracle.value ? false : form.quotaUnlimited,
    quotas: isOracle.value ? oracleQuotas() : undefined,
    grantAdminOption: form.grantAdminOption || undefined,
    roleAdmin: isOracle.value ? [...form.roleAdmin] : undefined,
    sysPrivileges: isOracle.value ? form.sysPrivileges : undefined,
    sysPrivWithGrant: isOracle.value ? [...form.sysPrivWithGrant] : undefined,
    // 新建时 DEFAULT ROLE ALL 本来就是 Oracle 的默认行为，不必单独发一句
    defaultRoles: isOracle.value && !form.defaultRolesAll ? form.defaultRoles : undefined,
    objectPrivs: isOracle.value ? form.objRows.filter((r) => r.object.trim() && r.privileges.length).map((r) => ({
      object: r.object.trim(),
      privileges: r.privileges,
      withGrantOption: r.withGrantOption || undefined
    })) : undefined,
    grantRoles: form.roles
  }
}

/**
 * 编辑态提交的差异。
 *
 * 角色按"最终该有哪几个"取差集：多出来的 GRANT、少掉的 REVOKE。
 * 直接全量 REVOKE + GRANT 会在中间有一小段时间权限是空的，
 * 正好在这个窗口里跑起来的作业会失败。
 */
function alterFields(): AlterUserInput {
  const payload: AlterUserInput = {
    database: props.database,
    name: form.name.trim(),
    host: isMysql.value ? form.host.trim() || '%' : undefined,
    password: form.password || undefined
  }
  if (isPg.value) {
    payload.canLogin = form.canLogin
    payload.superuser = form.superuser
    payload.createDb = form.createDb
    payload.createRole = form.createRole
    payload.connectionLimit = form.connectionLimit
    payload.comment = form.comment
    // 有效期只在真变了才发；清空 = VALID UNTIL 'infinity'（永不过期）
    if (form.validUntil !== (info.value?.validUntil || '')) {
      payload.validUntil = form.validUntil || 'infinity'
    }
  }
  if (isMysql.value) {
    const inf = info.value
    if ((inf?.authPlugin || '') !== form.authPlugin) payload.authPlugin = form.authPlugin
    if ((inf?.maxQuestions ?? 0) !== form.maxQuestions) payload.maxQuestions = form.maxQuestions
    if ((inf?.maxUpdates ?? 0) !== form.maxUpdates) payload.maxUpdates = form.maxUpdates
    if ((inf?.maxConnections ?? 0) !== form.maxConnections) payload.maxConnections = form.maxConnections
    if ((inf?.maxUserConnections ?? 0) !== form.maxUserConnections) {
      payload.maxUserConnections = form.maxUserConnections
    }
    /*
     * 口令过期策略：只在真变了时才发。这一项是"最终状态"语义 ——
     * 从 INTERVAL 改回 DEFAULT 必须发一句 PASSWORD EXPIRE DEFAULT 才生效，
     * 所以不能像别的字段那样"没变就不发"之外再省掉这个分支。
     */
    const oldPolicy = inf?.passwordExpirePolicy || 'DEFAULT'
    const oldDays = inf?.passwordExpireDays || 90
    if (form.passwordExpirePolicy !== oldPolicy) {
      payload.passwordExpirePolicy = form.passwordExpirePolicy
      if (form.passwordExpirePolicy === 'INTERVAL') {
        payload.passwordExpireDays = Math.max(1, form.passwordExpireDays)
      }
    } else if (form.passwordExpirePolicy === 'INTERVAL' && form.passwordExpireDays !== oldDays) {
      payload.passwordExpirePolicy = 'INTERVAL'
      payload.passwordExpireDays = Math.max(1, form.passwordExpireDays)
    }
    /*
     * SSL：变了才发（否则每次保存都会多一句 REQUIRE NONE，把别人的 SSL 限制抹掉）。
     * 逐项比，因为"指定"模式下改的往往只是其中一项。
     */
    const sslChanged =
      (inf?.sslType || '').toUpperCase() !== form.sslType.toUpperCase() ||
      (inf?.sslIssuer || '') !== form.sslIssuer.trim() ||
      (inf?.sslSubject || '') !== form.sslSubject.trim() ||
      (inf?.sslCipher || '') !== form.sslCipher.trim()
    if (sslChanged) {
      payload.sslType = form.sslType
      payload.sslIssuer = form.sslType === 'SPECIFIED' ? form.sslIssuer.trim() : ''
      payload.sslSubject = form.sslType === 'SPECIFIED' ? form.sslSubject.trim() : ''
      payload.sslCipher = form.sslType === 'SPECIFIED' ? form.sslCipher.trim() : ''
    }
    /* 服务器权限：和 Oracle 同一套差集，只是语句落到 ON *.* 上 */
    const nextPrivs = form.sysPrivileges.map((p) => p.toUpperCase())
    const oldPrivs = origSysPrivs.value.map((p) => p.toUpperCase())
    const addPrivs = nextPrivs.filter((p) => !oldPrivs.includes(p))
    const dropPrivs = oldPrivs.filter((p) => !nextPrivs.includes(p))
    if (addPrivs.length) payload.sysPrivileges = addPrivs
    if (dropPrivs.length) payload.revokeSysPrivileges = dropPrivs
    /* 权限页：按 库.表 + 权限集合 取差集 */
    const dbDiff = dbPrivDiff()
    if (dbDiff.grants.length) payload.dbPrivs = dbDiff.grants
    if (dbDiff.revokes.length) payload.revokeDbPrivs = dbDiff.revokes
    /* 成员属于：GRANT / REVOKE 角色 */
    const addRoles = form.roles.filter((r) => !origRoles.value.includes(r))
    const dropRoles = origRoles.value.filter((r) => !form.roles.includes(r))
    if (addRoles.length) payload.grantRoles = addRoles
    if (dropRoles.length) payload.revokeRoles = dropRoles
    /* 默认角色：MySQL 8 的 SET DEFAULT ROLE；MariaDB 没有这个概念，界面也不显示这一列 */
    const oldDefaults = [...(inf?.defaultRoles || [])].sort().join(',')
    const newDefaults = [...form.mysqlDefaultRoles].sort().join(',')
    if (oldDefaults !== newDefaults) payload.defaultRoles = [...form.mysqlDefaultRoles]
  }
  if (isMssql.value) {
    payload.defaultSchema = form.defaultSchema.trim() || 'dbo'
    const nextLogin = form.loginName.trim()
    if (nextLogin && nextLogin !== (info.value?.loginName || '').trim()) {
      payload.loginName = nextLogin
    }
  }
  if (hasTablespace.value) {
    payload.defaultTablespace = form.defaultTablespace.trim() || undefined
    if (isOracle.value) {
      /*
       * 配额按"最终状态"发：主进程逐行 ALTER USER … QUOTA，sizeMB = 0 的那句
       * 就是收回这个表空间上的配额。只有真变了才发（比 JSON 而不是比对象引用）。
       */
      const nextQuotas = oracleQuotas()
      if (quotaKey(nextQuotas) !== quotaKey(info.value?.quotas)) payload.quotas = nextQuotas
      payload.defaultTempTablespace = form.defaultTempTablespace.trim() || undefined
      payload.profile = form.profile.trim() || undefined
      /*
       * 系统权限：只发有变化的那两批。收回是危险动作，必须由用户真的取消勾选
       * 才发生 —— 不能因为"读不到原值"就把整份权限收掉。
       */
      const nextPrivs = form.sysPrivileges.map((p) => p.toUpperCase())
      const oldPrivs = origSysPrivs.value.map((p) => p.toUpperCase())
      const addPrivs = nextPrivs.filter((p) => !oldPrivs.includes(p))
      const dropPrivs = oldPrivs.filter((p) => !nextPrivs.includes(p))
      if (addPrivs.length) payload.sysPrivileges = addPrivs
      if (dropPrivs.length) payload.revokeSysPrivileges = dropPrivs
      /*
       * WithGrantOption 变了而权限本身没变时，要 REVOKE + GRANT 重新发一次才能改选项，
       * 所以把"选项变化的权限"也塞进两堆里（顺序：先收再授，见 buildDdl）。
       */
      const nextGrant = form.sysPrivWithGrant.map((p) => p.toUpperCase())
      const oldGrant = (info.value?.sysPrivWithGrant || []).map((p) => p.toUpperCase())
      const grantFlipped = nextPrivs.filter(
        (p) => nextGrant.includes(p) !== oldGrant.includes(p) && !addPrivs.includes(p)
      )
      if (grantFlipped.length) {
        payload.revokeSysPrivileges = [...(payload.revokeSysPrivileges || []), ...grantFlipped]
        payload.sysPrivileges = [...(payload.sysPrivileges || []), ...grantFlipped]
      }
      if (addPrivs.length || grantFlipped.length) payload.sysPrivWithGrant = nextGrant
      // 对象权限：按对象聚合后取差集
      const diff = objectPrivDiff()
      if (diff.grants.length) payload.objectPrivs = diff.grants
      if (diff.revokes.length) payload.revokeObjectPrivs = diff.revokes
      // 默认角色只在变化时发
      const oldDefaultKey =
        (info.value?.roles || []).length > 0 &&
        (info.value?.roles || []).every((r) => (info.value?.defaultRoles || []).includes(r))
          ? 'ALL'
          : defaultRoleKey(false, info.value?.defaultRoles || [])
      if (defaultRoleKey(form.defaultRolesAll, form.defaultRoles) !== oldDefaultKey) {
        payload.defaultRoles = form.defaultRolesAll ? ['ALL'] : [...form.defaultRoles]
      }
      // 锁定 / 解锁只在和库里现状不一致时才发，免得每次保存都多一句 ACCOUNT UNLOCK
      const lockedNow = !!info.value?.accountStatus?.includes('LOCKED')
      if (form.accountLocked !== lockedNow) payload.accountLocked = form.accountLocked
      // 验证方式：只有真变了才发（IDENTIFIED BY / EXTERNALLY / GLOBALLY）
      const oldAuth = info.value?.authMode || 'PASSWORD'
      if (form.authMode !== oldAuth) payload.authMode = form.authMode
      // 口令过期是一次性动作：勾上才发 PASSWORD EXPIRE，取消勾不会"反过期"
      if (form.passwordExpire) payload.passwordExpire = true
    }
  }
  if (hasRoles.value) {
    payload.grantRoles = form.roles.filter((r) => !origRoles.value.includes(r))
    payload.revokeRoles = origRoles.value.filter((r) => !form.roles.includes(r))
    if (form.grantAdminOption) payload.grantAdminOption = true
    if (isOracle.value) {
      const nextAdmin = form.roleAdmin.map((r) => r.toUpperCase())
      const oldAdmin = (info.value?.roleAdmin || []).map((r) => r.toUpperCase())
      /* 管理选项翻转的角色要 REVOKE + GRANT 重新发，否则 WITH ADMIN OPTION 改不掉 */
      const flipped = form.roles
        .filter((r) => nextAdmin.includes(r.toUpperCase()) !== oldAdmin.includes(r.toUpperCase()))
        .map((r) => r.toUpperCase())
      const addRoles = (payload.grantRoles || []).map((r) => r.toUpperCase())
      const dropRoles = (payload.revokeRoles || []).map((r) => r.toUpperCase())
      for (const r of flipped) {
        if (!dropRoles.includes(r)) {
          payload.revokeRoles = [...(payload.revokeRoles || []), r]
          dropRoles.push(r)
        }
        if (!addRoles.includes(r)) {
          payload.grantRoles = [...(payload.grantRoles || []), r]
          addRoles.push(r)
        }
      }
      if (flipped.length || (payload.grantRoles || []).length) payload.roleAdmin = nextAdmin
    }
  }
  return payload
}

function buildOp(): CreateUserOp | (AlterUserInput & { op: 'alterUser' }) {
  const op = isEdit.value
    ? { op: 'alterUser' as const, ...alterFields() }
    : { op: 'createUser' as const, ...createFields() }
  /*
   * 过 IPC 前必须脱掉 Vue 的响应式外壳：roles / sysPrivileges 是 reactive 数组，
   * 直接传会被结构化克隆拒掉（报 "An object could not be cloned."）。
   * 预览与执行都走这里，一处收口。
   */
  return toPlain(op)
}

let pvTimer: number | undefined
/** 预览只在预览页里跑：切到别的页之后还每敲一个字发一次 IPC，纯属浪费 */
function schedulePreview(): void {
  if (tab.value !== 'sql') return
  window.clearTimeout(pvTimer)
  pvTimer = window.setTimeout(() => void refreshPreview(), 180)
}

async function refreshPreview(): Promise<void> {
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

watch(
  () => [
    form.name,
    form.password,
    form.host,
    form.defaultTablespace,
    form.defaultSchema,
    form.roles,
    form.quotaUnlimited,
    form.authPlugin,
    form.maxQuestions,
    form.maxUpdates,
    form.maxConnections,
    form.maxUserConnections,
    form.validUntil,
    form.defaultTempTablespace,
    form.profile,
    form.accountLocked,
    form.passwordExpire,
    form.quotaSizeMB,
    form.grantAdminOption,
    form.sysPrivileges,
    form.quotas,
    form.defaultRolesAll,
    form.defaultRoles,
    form.objRows,
    form.loginName,
    form.passwordExpirePolicy,
    form.passwordExpireDays,
    form.sslType,
    form.sslIssuer,
    form.sslSubject,
    form.sslCipher,
    form.mysqlDefaultRoles,
    form.dbRows
  ],
  schedulePreview,
  // quotas / objRows 里是对象，浅比较看不出表格里改了什么
  { deep: true }
)

onBeforeUnmount(() => window.clearTimeout(pvTimer))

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

async function submit(): Promise<void> {
  const name = form.name.trim()
  if (!name) {
    ElMessage.warning('用户名不能为空')
    return
  }
  if (!isEdit.value && /["'`;\\\s]/.test(name) && !isMysql.value) {
    ElMessage.warning('用户名不要包含引号、分号、反斜杠或空格')
    return
  }
  if (!isEdit.value && isMysql.value && !/^[A-Za-z0-9_.\-*%]+$/.test(name)) {
    ElMessage.warning('MySQL 用户名只能包含字母、数字、下划线、点、短横线、星号和百分号')
    return
  }
  if (needPassword.value && !form.password) {
    ElMessage.warning('密码不能为空')
    return
  }
  // 编辑态密码留空 = 不改；填了就得两次一致
  if (form.password || !isEdit.value) {
    if (form.confirm !== form.password) {
      ElMessage.warning('两次输入的密码不一致')
      return
    }
  }
  if (form.password && isMssql.value && form.password.length < 8) {
    // 关掉了 CHECK_POLICY，但服务端仍可能因为过短直接拒（密码策略由系统账户控制）
    ElMessage.warning('SQL Server 的密码至少 8 位')
    return
  }
  /*
   * 默认角色只能点名"已经授过的"角色，给一个没授的设默认会报 ORA-01919。
   * 这里先挡一道：比在库里回滚一条 ALTER USER 强。
   */
  if (isOracle.value && !form.defaultRolesAll) {
    const missing = form.defaultRoles.filter((r) => !form.roles.includes(r))
    if (missing.length) {
      ElMessage.warning(`默认角色必须先授出去：${missing.join('、')}`)
      return
    }
  }
  // MySQL 的 SET DEFAULT ROLE 同样只能点已授过的角色，否则报 "Role … is not granted"
  if (isMysql.value) {
    const missing = form.mysqlDefaultRoles.filter((r) => !form.roles.includes(r))
    if (missing.length) {
      ElMessage.warning(`默认角色必须先授出去：${missing.join('、')}`)
      return
    }
  }
  // 「指定」SSL 型至少要填一项，不然 REQUIRE 子句是空的
  if (isMysql.value && form.sslType === 'SPECIFIED') {
    if (!form.sslIssuer.trim() && !form.sslSubject.trim() && !form.sslCipher.trim()) {
      ElMessage.warning('SSL 选「指定」时，发行者 / 主题 / 密码至少填一项')
      return
    }
  }
  saving.value = true
  try {
    // await 真正的 DDL：服务端串行队列排队期间 loading 要一直挂着
    if (isEdit.value) {
      await props.alter(toPlain(alterFields()))
    } else {
      await props.submit(toPlain(createFields()))
    }
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <EditorFrame @close="emit('close')">
    <template #bar>
      <div class="tb">
        <button class="tbtn save" :disabled="saving" title="执行这条语句" @click="submit">
          <el-icon :class="{ 'thbd-spin': saving }"><Loading v-if="saving" /><DocumentChecked v-else /></el-icon>
          <span>{{ saving ? '保存中…' : isEdit ? '保存' : '创建' }}</span>
        </button>
      </div>
    </template>

    <div class="nv-tabs">
      <button class="nv-tab" :class="{ on: tab === 'general' }" @click="tab = 'general'">常规</button>
      <button v-if="hasAdvanced" class="nv-tab" :class="{ on: tab === 'advanced' }" @click="tab = 'advanced'">
        高级
      </button>
      <!-- 成员属于：Navicat 的第三页，MySQL 8 / MariaDB 的原生角色都在这 -->
      <button v-if="hasMember" class="nv-tab" :class="{ on: tab === 'member' }" @click="tab = 'member'">
        成员属于
      </button>
      <!-- Oracle 的「配额」页：Navicat 是一张 表空间 / 配额 / 单位 的表 -->
      <button v-if="hasQuota" class="nv-tab" :class="{ on: tab === 'quota' }" @click="tab = 'quota'">
        配额
      </button>
      <button v-if="hasSysPriv" class="nv-tab" :class="{ on: tab === 'syspriv' }" @click="tab = 'syspriv'">
        服务器权限
      </button>
      <!--
        权限页：MySQL 是库 / 表级授权（ON db.*）；Oracle 是对象级授权，
        Navicat 那边就叫「权限」（不叫"对象权限"），两家用同一个页签位置。
      -->
      <button v-if="hasDbPriv || hasObjPriv" class="nv-tab" :class="{ on: tab === 'dbpriv' || (hasObjPriv && tab === 'objpriv') }" @click="tab = isOracle ? 'objpriv' : 'dbpriv'">
        权限
      </button>
      <button class="nv-tab" :class="{ on: tab === 'sql' }" @click="tab = 'sql'">SQL 预览</button>
    </div>

    <div v-if="loading" class="pane-loading">正在读取账号信息…</div>

    <template v-else>
      <el-form v-show="tab === 'general'" label-width="96px" class="uform">
        <el-form-item label="用户名" required>
          <el-input
            v-model="form.name"
            :placeholder="isMysql ? '例如 landrevive' : '例如 LANDREVIVE'"
            :disabled="isEdit"
            maxlength="63"
            autofocus
            @keyup.enter="submit"
          />
          <p v-if="isEdit" class="hint">
            用户名不支持改名（MySQL 要 RENAME USER、达梦 / Oracle 根本没有这回事），要换名字请新建
          </p>
          <p v-else-if="isOracle" class="hint">Oracle 的用户名就是模式名，建完库里就多一个同名模式</p>
          <p v-else-if="isMssql" class="hint">
            会同时建登录名（实例级）和用户（{{ database || '当前库' }}），两边同名
          </p>
        </el-form-item>

        <!-- MySQL 的账号是 user@host：不写 host 就不知道谁能连 -->
        <el-form-item v-if="isMysql" label="主机">
          <el-select v-model="form.host" filterable allow-create default-first-option :disabled="isEdit">
            <el-option label="%（任意来源）" value="%" />
            <el-option label="localhost（仅本机）" value="localhost" />
            <el-option label="127.0.0.1" value="127.0.0.1" />
          </el-select>
          <p class="hint">
            账号在库里记作 {{ form.name || '用户名' }}@{{ form.host || '%' }}
            <template v-if="isEdit">（host 是账号的一部分，不支持在这里改）</template>
          </p>
        </el-form-item>

        <!-- Oracle：验证方式（Navicat 常规页第二栏），EXTERNAL / GLOBAL 不需要密码 -->
        <el-form-item v-if="isOracle" label="验证">
          <el-select v-model="form.authMode" @change="schedulePreview">
            <el-option label="PASSWORD（口令认证）" value="PASSWORD" />
            <el-option label="EXTERNAL（操作系统认证）" value="EXTERNAL" />
            <el-option label="GLOBAL（目录服务认证）" value="GLOBAL" />
          </el-select>
          <p class="hint">
            EXTERNAL / GLOBAL 由操作系统或目录服务认证，不写密码；口令过期只适用于 PASSWORD
          </p>
        </el-form-item>

        <el-form-item
          v-if="!isOracle || form.authMode === 'PASSWORD'"
          :label="isEdit ? '新密码' : '密码'"
          :required="needPassword"
        >
          <el-input
            v-model="form.password"
            type="password"
            show-password
            autocomplete="new-password"
            :placeholder="isEdit ? '留空 = 不改口令' : ''"
          />
          <p v-if="isEdit" class="hint">留空就不发 ALTER 口令那一句；填了就按新口令改</p>
          <p v-else-if="!needPassword" class="hint">PG 系不给密码就是纯权限角色，登不进去</p>
          <p v-else-if="isMssql" class="hint">至少 8 位；这里关掉了 CHECK_POLICY，省得被系统密码复杂度挡回来</p>
          <p v-else-if="isOracle" class="hint">Oracle 12c 之后的口令区分大小写，这里原样传下去</p>
        </el-form-item>

        <el-form-item
          v-if="(needPassword || isEdit) && (!isOracle || form.authMode === 'PASSWORD')"
          :label="isEdit ? '确认新密码' : '确认密码'"
        >
          <el-input v-model="form.confirm" type="password" show-password autocomplete="new-password" />
        </el-form-item>
        <!-- Oracle：密码过期复选框，紧跟在确认密码后面（Navicat 同一行的位置） -->
        <el-form-item v-if="isOracle && form.authMode === 'PASSWORD'" label="">
          <el-checkbox v-model="form.passwordExpire">密码过期</el-checkbox>
          <p class="hint">勾上后首次登录必须改密码；只影响下次登录，已有会话不会断</p>
        </el-form-item>

        <!-- MySQL：认证插件（Navicat 常规页最后一栏）-->
        <el-form-item v-if="isMysql" label="认证方式">
          <el-select v-model="form.authPlugin" placeholder="服务端默认" @change="schedulePreview">
            <el-option label="服务端默认（MySQL 8 = caching_sha2_password）" value="" />
            <el-option label="caching_sha2_password" value="caching_sha2_password" />
            <el-option label="mysql_native_password" value="mysql_native_password" />
            <el-option label="sha256_password" value="sha256_password" />
          </el-select>
          <p class="hint">
            老客户端（5.x 驱动、部分 BI 工具）连不上 8.0 默认的 caching_sha2_password，
            要兼容就给 mysql_native_password
          </p>
        </el-form-item>

        <!--
          MySQL：口令过期策略（Navicat 常规页最后一栏）。
          三档对应不同子句：DEFAULT 不发语句（跟全局 default_password_lifetime 走）、
          NEVER = PASSWORD EXPIRE NEVER、INTERVAL = PASSWORD EXPIRE INTERVAL n DAY。
        -->
        <el-form-item v-if="isMysql" label="密码过期策略">
          <div class="row-inline">
            <el-select v-model="form.passwordExpirePolicy" style="width: 190px">
              <el-option label="DEFAULT（跟服务端全局设置）" value="DEFAULT" />
              <el-option label="永不过期（NEVER）" value="NEVER" />
              <el-option label="每 N 天过期（INTERVAL）" value="INTERVAL" />
            </el-select>
            <template v-if="form.passwordExpirePolicy === 'INTERVAL'">
              <el-input-number v-model="form.passwordExpireDays" :min="1" :max="3650" size="small" />
              <span class="unit">天</span>
            </template>
          </div>
          <p class="hint">
            DEFAULT 并不等于"永不过期"：它跟随服务端的 default_password_lifetime，
            那边配了 90 天这里就也是 90 天
          </p>
        </el-form-item>

        <!-- PG 系：账号有效期 -->
        <el-form-item v-if="isPg" label="有效期">
          <el-date-picker
            v-model="form.validUntil"
            type="datetime"
            value-format="YYYY-MM-DD HH:mm:ss"
            placeholder="留空 = 永不过期"
            clearable
          />
          <p class="hint">
            到点之后这个账号就登不上库（不影响已有连接）；清空这一栏保存 = 改回永不过期
          </p>
        </el-form-item>

        <!-- SQL Server：绑已有登录名 -->
        <el-form-item v-if="isMssql" label="登录名">
          <el-input v-model="form.loginName" placeholder="留空 = 新建同名登录名" maxlength="63" />
          <p class="hint">
            填一个已存在的登录名就只建库用户，不再建登录名 —— 同一个登录名可以在多个库里各挂一个用户
          </p>
        </el-form-item>

        <!-- 达梦 / Oracle：默认表空间 -->
        <el-form-item v-if="hasTablespace" label="默认表空间">
          <el-select
            v-model="form.defaultTablespace"
            filterable
            allow-create
            clearable
            default-first-option
            placeholder="留空 = 实例默认表空间"
          >
            <el-option v-for="t in tablespaces" :key="t" :label="t" :value="t" />
          </el-select>
          <p class="hint">不指定的话，用户建的表会落在实例默认表空间上，容量迟早吃紧</p>
        </el-form-item>

        <!-- Oracle：临时表空间（排序 / 哈希用，和默认表空间是两回事）-->
        <el-form-item v-if="isOracle" label="临时表空间">
          <el-select
            v-model="form.defaultTempTablespace"
            filterable
            allow-create
            clearable
            default-first-option
            placeholder="留空 = 实例默认临时表空间"
          >
            <el-option v-for="t in tempTablespaces" :key="t" :label="t" :value="t" />
          </el-select>
          <p class="hint">
            大排序、建索引这些操作会在临时表空间里做；给错了会让会话报 ORA-01652 临时段不足
          </p>
        </el-form-item>

        <!-- Oracle：配置文件（Navicat 的叫法，就是 PROFILE 资源限制模板）-->
        <el-form-item v-if="isOracle" label="配置文件">
          <el-select v-model="form.profile" filterable allow-create clearable placeholder="DEFAULT">
            <el-option v-for="p in profiles" :key="p" :label="p" :value="p" />
          </el-select>
          <p class="hint">配置文件管口令策略和会话资源上限，不选就是 DEFAULT</p>
        </el-form-item>

        <!-- Oracle：锁定账号（Navicat 常规页最后一栏，勾选 = ACCOUNT LOCK）-->
        <el-form-item v-if="isOracle" label="">
          <el-checkbox v-model="form.accountLocked">锁定账号</el-checkbox>
          <p class="hint">锁定的账号不删也能临时停用，解锁走同一栏</p>
        </el-form-item>

        <!-- SQL Server：默认架构 -->
        <el-form-item v-if="isMssql" label="默认架构">
          <el-input v-model="form.defaultSchema" placeholder="dbo" maxlength="63" />
          <p class="hint">用户建对象时不写架构名，就落到这个架构下</p>
        </el-form-item>

        <!--
          角色：新建 = 建完顺手授；编辑 = 最终该有的那套（保存时按差集 GRANT / REVOKE）。
          达梦最需要这一块：不给 RESOURCE / DBA 的新用户，建表会被直接拒。
        -->
        <el-form-item v-if="hasRoles && !isOracle" :label="isEdit ? '已授角色' : '授予角色'">
          <el-select
            v-model="form.roles"
            multiple
            filterable
            allow-create
            default-first-option
            collapse-tags
            collapse-tags-tooltip
            :max-collapse-tags="3"
            placeholder="不选 = 不授角色"
          >
            <el-option v-for="r in roleOptions" :key="r" :label="r" :value="r" />
          </el-select>
          <p class="hint">
            <template v-if="props.kind === 'dm'">
              达梦的新用户不授 RESOURCE / DBA 的话，连建表都会被拒；PUBLIC 是内置角色，一般不用动
            </template>
            <template v-else-if="isOracle">
              除了 CONNECT（登录），建表还要 RESOURCE 或显式对象权限
            </template>
            <template v-else-if="isMssql">
              这是<b>库级</b>角色（db_datareader / db_owner 这类），不是服务器角色
            </template>
            <template v-else>
              PG 系里角色可以嵌套（把权限组授给这个账号）；编辑时按差集只发有变化的那几条
            </template>
          </p>
        </el-form-item>

        <!--
          Oracle 不授 CONNECT 的账号连不上库。Navicat 把 CONNECT 当作「成员属于」页里的
          一个普通角色，这里额外保留一个开关兜底：新建时默认勾上，避免建出空账号。
          其余授权细节（管理选项 / 作为默认）都在「成员属于」页，配额在「配额」页。
        -->
        <el-form-item v-if="isOracle" label="">
          <el-checkbox v-model="form.grantConnect">授予 CONNECT 角色（能登录）</el-checkbox>
          <p class="hint">其他角色在「成员属于」页勾选；CONNECT 不勾的话账号建出来登不进去</p>
        </el-form-item>

        <p v-if="note" class="hint warn">{{ note }}</p>
      </el-form>

      <!--
        MySQL 的「高级」页：Navicat 把四栏资源限制单独放一页。
        四列在 mysql.user 里都是整数，0 = 不限制，所以数字框的 0 就是"没限制"。
      -->
      <el-form v-show="tab === 'advanced'" label-width="96px" class="uform">
        <el-form-item label="每小时查询">
          <el-input-number v-model="form.maxQuestions" :min="0" :step="1000" controls-position="right" />
          <span class="unit">次</span>
          <p class="hint">MAX_QUERIES_PER_HOUR，0 = 不限制</p>
        </el-form-item>
        <el-form-item label="每小时更新">
          <el-input-number v-model="form.maxUpdates" :min="0" :step="1000" controls-position="right" />
          <span class="unit">次</span>
          <p class="hint">MAX_UPDATES_PER_HOUR，只算会改数据的语句，0 = 不限制</p>
        </el-form-item>
        <el-form-item label="每小时连接">
          <el-input-number v-model="form.maxConnections" :min="0" :step="100" controls-position="right" />
          <span class="unit">次</span>
          <p class="hint">MAX_CONNECTIONS_PER_HOUR，按"小时"计的新建连接数，0 = 不限制</p>
        </el-form-item>
        <el-form-item label="最大用户连接">
          <el-input-number
            v-model="form.maxUserConnections"
            :min="0"
            :step="10"
            controls-position="right"
          />
          <span class="unit">个</span>
          <p class="hint">
            MAX_USER_CONNECTIONS，是"同时在线"的上限（上面那栏是每小时累计），0 = 不限制
          </p>
        </el-form-item>
        <p class="hint">这几项是给采集端 / 定时任务账号兜底的，限制生效后超了会直接拒绝连接</p>

        <!--
          SSL 分组（Navicat 高级页下半部分）。
          对应的是 REQUIRE 子句：ANY = REQUIRE SSL、X509 = REQUIRE X509、
          SPECIFIED = 逐项校验发行者 / 主题 / 加密套件。
        -->
        <div class="ssl-box">
          <div class="ssl-title">SSL</div>
          <el-form-item label="SSL 类型">
            <el-select v-model="form.sslType" style="width: 200px">
              <el-option label="（不要求）" value="" />
              <el-option label="ANY（要求加密连接）" value="ANY" />
              <el-option label="X509（要求客户端证书）" value="X509" />
              <el-option label="SPECIFIED（指定发行者 / 主题）" value="SPECIFIED" />
            </el-select>
            <p class="hint">
              ANY 只要求"连接是加密的"；X509 还要求客户端出示证书；
              SPECIFIED 再往下校验证书里的发行者 / 主题
            </p>
          </el-form-item>
          <template v-if="form.sslType === 'SPECIFIED'">
            <el-form-item label="发行者">
              <el-input v-model="form.sslIssuer" placeholder="/C=CN/O=Example/CN=Example CA" />
            </el-form-item>
            <el-form-item label="主题">
              <el-input v-model="form.sslSubject" placeholder="/C=CN/O=Example/CN=client" />
            </el-form-item>
            <el-form-item label="密码">
              <el-input v-model="form.sslCipher" placeholder="加密套件，如 ECDHE-RSA-AES256-GCM-SHA384" />
              <p class="hint">这一栏是 CIPHER（加密套件），不是账号口令</p>
            </el-form-item>
          </template>
        </div>
      </el-form>

      <!--
        MySQL 的「成员属于」：Navicat 那张 名称 / 授予 / 默认 的表。
        授予 = GRANT role TO user；默认 = SET DEFAULT ROLE（只有 MySQL 8 有这个概念，
        MariaDB 里授了就直接生效，所以那一列在 MariaDB 下不显示）。
      -->
      <div v-show="tab === 'member'" class="pane">
        <div class="priv-head">
          <span class="priv-count">
            共 {{ roleOptions.length }} 个角色 · 已授予 {{ form.roles.length }} 个
          </span>
        </div>

        <!-- Oracle：Navicat 的四列 角色名称 / 授予 / 管理选项 / 作为默认 -->
        <div v-if="isOracle" class="roletable roletable-ora">
          <div class="rohead">
            <span>角色名称</span>
            <span>授予</span>
            <span>管理选项</span>
            <span>作为默认</span>
          </div>
          <div v-if="!roleOptions.length" class="objempty">
            读不到角色清单。需要授权的角色要先在库里建出来，才能勾到这里。
          </div>
          <div v-for="r in roleOptions" :key="r" class="rorow">
            <span class="roname">{{ r }}</span>
            <span>
              <el-checkbox
                :model-value="form.roles.includes(r)"
                @update:model-value="(v: unknown) => toggleRole(r, !!v)"
              />
            </span>
            <span>
              <el-checkbox
                :model-value="form.roleAdmin.includes(r)"
                :disabled="!form.roles.includes(r)"
                @update:model-value="(v: unknown) => toggleRoleAdmin(r, !!v)"
              />
            </span>
            <span>
              <el-checkbox
                :model-value="oracleRoleIsDefault(r)"
                :disabled="!form.roles.includes(r)"
                @update:model-value="(v: unknown) => toggleOracleDefaultRole(r, !!v)"
              />
            </span>
          </div>
        </div>

        <!-- MySQL / MariaDB：Navicat 的三列 名称 / 授予 / 默认 -->
        <div v-else class="roletable">
          <div class="rohead">
            <span>名称</span>
            <span>授予</span>
            <span v-if="kind !== 'mariadb'">默认</span>
          </div>
          <div v-if="!roleOptions.length" class="objempty">
            这个连接上还没有角色。角色要先在「角色」那一页建出来，才能授给账号。
          </div>
          <div v-for="r in roleOptions" :key="r" class="rorow">
            <span class="roname">{{ r }}</span>
            <span>
              <el-checkbox
                :model-value="form.roles.includes(r)"
                @update:model-value="(v: unknown) => toggleRole(r, !!v)"
              />
            </span>
            <span v-if="kind !== 'mariadb'">
              <el-checkbox
                :model-value="form.mysqlDefaultRoles.includes(r)"
                :disabled="!form.roles.includes(r)"
                @update:model-value="(v: unknown) => toggleDefaultRole(r, !!v)"
              />
            </span>
          </div>
        </div>
        <p class="hint">
          取消勾选「授予」会在保存时发 REVOKE … FROM，这个账号立刻就失去该角色的权限
        </p>
        <p v-if="isOracle" class="hint">
          「管理选项」= WITH ADMIN OPTION（能把这条角色再授给别人）；「作为默认」= 登录后自动生效。
          新建时默认全部已授角色都生效，手动改任意一行会切成显式名单（DEFAULT ROLE …）。
        </p>
        <p v-else-if="kind !== 'mariadb'" class="hint">
          「默认」= 登录后自动生效的角色（SET DEFAULT ROLE）。不勾的话角色授了也要手动 SET ROLE 才生效
        </p>
      </div>

      <!--
        Oracle 的「配额」页：Navicat 是一张 表空间 / 配额 / 单位 的表。
        一行一个表空间；勾了「配额」列的复选框 = UNLIMITED，否则填数字 + 单位。
      -->
      <div v-show="tab === 'quota'" class="pane">
        <div class="priv-head">
          <span class="priv-count">共 {{ form.quotas.length }} 行 · 空着的表空间不给配额</span>
          <button
            type="button"
            class="tbtn mini"
            @click="form.quotas.push({ tablespace: '', unlimited: false, sizeMB: 0, unit: 'M' })"
          >
            <span>添加表空间</span>
          </button>
        </div>
        <div v-if="!form.quotas.length" class="objempty">
          还没有配额行。点「添加表空间」选一个表空间，勾上配额复选框就是不限额度。
        </div>
        <div v-for="(row, i) in form.quotas" :key="i" class="quota-page-row">
          <el-select
            v-model="row.tablespace"
            filterable
            allow-create
            default-first-option
            size="small"
            placeholder="表空间"
            class="qtsp"
          >
            <el-option v-for="t in tablespaces" :key="t" :label="t" :value="t" />
          </el-select>
          <el-checkbox
            :model-value="row.unlimited"
            size="small"
            @update:model-value="(v: unknown) => { row.unlimited = !!v; schedulePreview() }"
          >
            不限
          </el-checkbox>
          <template v-if="!row.unlimited">
            <el-input-number
              v-model="row.sizeMB"
              :min="0"
              :step="128"
              size="small"
              controls-position="right"
              @change="schedulePreview"
            />
            <el-select v-model="row.unit" size="small" class="qunit" @change="schedulePreview">
              <el-option label="K" value="K" />
              <el-option label="M" value="M" />
              <el-option label="G" value="G" />
            </el-select>
          </template>
          <button type="button" class="tbtn mini" title="删掉这一行" @click="form.quotas.splice(i, 1); schedulePreview()">
            <span>移除</span>
          </button>
        </div>
        <p class="hint">
          配额决定"能不能往这个表空间写数据"：不给配额的账号能登录，但建表会报 ORA-01950。
          UNLIMITED 对应 QUOTA UNLIMITED，数字 + 单位对应 QUOTA n K/M/G。
        </p>
      </div>

      <!--
        Oracle 的「服务器权限」页：Navicat 用 Privilege / Grant 两列的表格列全量，
        这里换成可筛选的勾选列表 —— 同样的信息，一屏能扫完，也不用横向滚动。
      -->
      <div v-show="tab === 'syspriv'" class="pane">
        <div class="priv-head">
          <el-input v-model="privFilter" size="small" placeholder="筛权限" clearable class="priv-search">
            <template #prefix>
              <el-icon><Search /></el-icon>
            </template>
          </el-input>
          <span class="priv-count">
            已勾 {{ form.sysPrivileges.length }} 项 · 角色里已含的不要再勾一遍
          </span>
        </div>
        <!-- Oracle：Navicat 的三列 Privilege / Grant / WithGrantOption -->
        <div v-if="isOracle" class="roletable privtable-ora">
          <div class="rohead">
            <span>Privilege</span>
            <span>Grant</span>
            <span>WithGrantOption</span>
          </div>
          <div v-for="p in privShown" :key="p.name" class="rorow">
            <span class="roname" :title="p.note || p.name">
              {{ p.name }}
              <span v-if="p.note" class="priv-note">{{ p.note }}</span>
            </span>
            <span>
              <el-checkbox
                :model-value="form.sysPrivileges.includes(p.name)"
                @update:model-value="(v: unknown) => toggleSysPriv(p.name, !!v)"
              />
            </span>
            <span>
              <el-checkbox
                :model-value="form.sysPrivWithGrant.includes(p.name)"
                :disabled="!form.sysPrivileges.includes(p.name)"
                @update:model-value="(v: unknown) => toggleSysPrivGrant(p.name, !!v)"
              />
            </span>
          </div>
        </div>
        <!-- MySQL：单选列表就够（没有 WithGrantOption 这一层） -->
        <el-checkbox-group v-else v-model="form.sysPrivileges" class="priv-list">
          <el-checkbox v-for="p in privShown" :key="p.name" :value="p.name" :label="p.name">
            <span class="priv-name">{{ p.name }}</span>
            <span v-if="p.note" class="priv-note">{{ p.note }}</span>
          </el-checkbox>
        </el-checkbox-group>
        <p class="hint">
          <template v-if="isMysql">
            这里列的是 MySQL 的<b>服务器级</b>权限（GRANT … ON *.* TO 用户）：作用于整个实例，
            包括所有库。只想给某一个库的权限，用右边「权限」那一页 —— 两层不是一回事。
          </template>
          <template v-else>
            这里列的是 Oracle 的系统权限（GRANT … TO 用户），和上面「授予角色」是两套东西：
            CONNECT 角色只带 CREATE SESSION，建表要 RESOURCE 或单独授 CREATE TABLE。
          </template>
        </p>
        <p v-if="isEdit" class="hint">
          编辑态里这里是<b>库里当前已授</b>的系统权限：新勾上的补授；
          取消勾的会发 REVOKE FROM，取消前想清楚 —— 收回后这个账号立刻不能再做那个动作
        </p>
      </div>

      <!--
        MySQL 的「权限」页：Navicat 那张宽表的等价物。
        一行 = 一个 GRANT 目标（库 / 库.表）+ 一组权限；「名称」留空就是整库。
      -->
      <div v-show="tab === 'dbpriv'" class="pane">
        <div class="priv-head">
          <span class="priv-count">
            共 {{ form.dbRows.length }} 个授权目标 · 名称留空 = 整个库
          </span>
          <button type="button" class="tbtn mini" @click="addDbRow">
            <span>添加权限</span>
          </button>
        </div>
        <div v-if="!form.dbRows.length" class="objempty">
          还没有库 / 表级授权。例如给采集账号授 <code>landrevive_qz</code> 整库的 SELECT
        </div>
        <div v-for="(row, i) in form.dbRows" :key="i" class="dbrow">
          <el-input v-model="row.database" size="small" placeholder="数据库" class="dbcell" />
          <el-input v-model="row.table" size="small" placeholder="名称（留空 = 整库）" class="dbcell" />
          <el-select
            v-model="row.privileges"
            multiple
            collapse-tags
            collapse-tags-tooltip
            :max-collapse-tags="2"
            size="small"
            placeholder="选权限"
            class="dbprivcell"
          >
            <el-option v-for="p in MYSQL_DB_PRIVS" :key="p" :label="p" :value="p" />
          </el-select>
          <button type="button" class="tbtn mini" title="删掉这一行" @click="form.dbRows.splice(i, 1)">
            <span>移除</span>
          </button>
        </div>
        <p class="hint">
          一行一句 GRANT：<code>GRANT SELECT, INSERT ON `库`.* TO 账号</code>。
          编辑态里删掉某条权限会发 REVOKE … ON 同一目标 FROM 账号。
        </p>
      </div>

      <!--
        Oracle 的「对象权限」页：Navicat 用"对象 + 权限 + 可转授"三列的表格。
        这里按对象聚合（一行 = 一个对象 + 一组权限），比一行一条权限少滚很多屏。
      -->
      <div v-show="tab === 'objpriv'" class="pane">
        <div class="priv-head">
          <span class="priv-count">
            共 {{ form.objRows.length }} 个对象 · 只授到具体表 / 视图上，不等于整库权限
          </span>
          <el-input
            v-model="objPrivFilter"
            size="small"
            placeholder="Privilege Filter"
            clearable
            class="priv-search"
          >
            <template #prefix><el-icon><Search /></el-icon></template>
          </el-input>
          <button type="button" class="tbtn mini" @click="form.objRows.push({ object: '', privileges: [], withGrantOption: false }); schedulePreview()">
            <span>添加权限</span>
          </button>
        </div>
        <div v-if="!form.objRows.length" class="objempty">
          还没有对象权限。例如给采集账号授 <code>LANDREVIVE.T_PARCEL</code> 的 SELECT
        </div>
        <!--
          Navicat 的对象权限是一张宽表：模式 / 名称 + 一列一个权限勾。
          这里把"模式.对象"收进一列（对象列），权限列按 OBJ_PRIVS 展开；
          同一行里勾多个权限会合成一条 GRANT，比一行一条少滚很多屏。
        -->
        <div v-else class="objmatrix">
          <div class="omhead">
            <span class="omobj">对象</span>
            <span v-for="p in objPrivColumns" :key="p" class="ompriv" :title="p">{{ p }}</span>
            <span class="omgrant">WithGrant</span>
            <span class="omdel" />
          </div>
          <div v-for="(row, i) in form.objRows" :key="i" class="omrow">
            <el-input
              v-model="row.object"
              size="small"
              placeholder="模式.对象，如 LANDREVIVE.T_PARCEL"
              class="omobj"
            />
            <span v-for="p in objPrivColumns" :key="p" class="ompriv">
              <el-checkbox
                :model-value="row.privileges.map((x) => x.toUpperCase()).includes(p)"
                @update:model-value="(v: unknown) => toggleObjPriv(row, p, !!v)"
              />
            </span>
            <span class="omgrant">
              <el-checkbox
                v-model="row.withGrantOption"
                :disabled="!row.privileges.length"
                size="small"
              />
            </span>
            <button type="button" class="tbtn mini" title="删掉这一行" @click="form.objRows.splice(i, 1); schedulePreview()">
              <span>移除</span>
            </button>
          </div>
        </div>
        <p class="hint">
          每一列是一个对象权限，勾上就是一句 GRANT 的一部分；「WithGrant」= WITH GRANT OPTION，
          被授者还能把权限转给别人。编辑态里去掉勾会发 REVOKE。
        </p>
      </div>

      <div v-show="tab === 'sql'" class="pane">
        <div class="sqlhead">
          <span class="sqlh">将执行的语句</span>
          <button class="tbtn mini" :disabled="!preview.sql.length" title="复制全部" @click="copySql">
            <el-icon><CopyDocument /></el-icon><span>复制</span>
          </button>
        </div>
        <pre v-if="preview.sql.length" class="sqlp selectable">{{ preview.sql.join(';\n\n') }};</pre>
        <p v-else-if="preview.error" class="sqlp err selectable">{{ preview.error }}</p>
        <p v-else class="sqlp empty">
          {{ isEdit ? '没有要改的字段时这里就是空的；改动任意一项会出现 ALTER 语句' : '先填用户名和密码，这里就会出现建用户的语句' }}
        </p>
        <p class="hint">预览与创建走同一条生成路径，这里少一句，执行时也会少一句</p>
      </div>
    </template>
  </EditorFrame>
</template>

<style scoped>

.pane-loading {
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-dim);
}

.pane {
  min-height: 220px;
}

.uform :deep(.el-select),
.uform :deep(.el-input) {
  width: 100%;
}
.uform :deep(.el-form-item) {
  margin-bottom: 10px;
}
/* 数字框不该被上面那条 width:100% 拉满 —— 后面还要跟单位和说明 */
.uform :deep(.el-input-number) {
  width: 150px;
}
.uform .unit {
  margin-left: 8px;
  font-size: 12px;
  color: var(--text-dim);
}
.uform .hint,
.pane .hint {
  margin: 2px 0 0;
  /* content 是 flex：不占满一行的话会和 checkbox 挤在一起 */
  flex-basis: 100%;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-dim);
}
.uform .hint.warn {
  color: var(--warn);
}

.sqlhead {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
/* 配额那一行：勾"不限"时后面两个控件直接不渲染，不留空槽 */
.quota-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
}
.quota-sep {
  font-size: 12px;
  color: var(--text-dim);
}
/* 配额页：默认表空间之外的额外配额行 */
.quota-extra {
  flex-basis: 100%;
  margin-top: 6px;
}
.quota-extra-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
}
.quota-extra-head .qh {
  font-size: 12px;
  color: var(--text-dim);
}
.quota-extra-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
/* 上面那条 width:100% 是给整行控件的，行内表格要收窄 */
.quota-extra-row :deep(.el-select) {
  width: 190px;
}
.quota-extra-row :deep(.el-input-number) {
  width: 120px;
}
/* 对象权限页 */
.objrow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.objrow :deep(.el-input) {
  width: 240px;
}
.objrow :deep(.el-select) {
  width: 220px;
}
/* 「权限」页（MySQL 库 / 表级）：数据库 + 名称 + 权限多选 + 移除 */
.dbrow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.dbrow .dbcell {
  width: 200px;
  flex: none;
}
.dbrow .dbprivcell {
  width: 320px;
  flex: none;
}
/* 常规页里"下拉 + 数字 + 单位"同一行 */
.row-inline {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* 高级页的 SSL 分组：Navicat 那里是一个带标题的框 */
.ssl-box {
  margin: 14px 0 4px;
  padding: 10px 12px 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
}
.ssl-title {
  margin-bottom: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-dim);
  letter-spacing: 0.02em;
}
/* 成员属于：名称 / 授予 / 默认 三列 */
.roletable {
  max-height: 420px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
}
.rohead,
.rorow {
  display: grid;
  grid-template-columns: 1fr 70px 70px;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  height: 28px;
  font-size: 12.5px;
}
.rohead {
  position: sticky;
  top: 0;
  height: 26px;
  font-size: 11.5px;
  color: var(--text-dim);
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
}
.rorow + .rorow {
  border-top: 1px solid var(--border);
}
.roname {
  font-family: var(--font-mono);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Oracle「成员属于」四列（Navicat 的 角色名称 / 授予 / 管理选项 / 作为默认） */
.roletable-ora .rohead,
.roletable-ora .rorow {
  grid-template-columns: 1fr 64px 80px 80px;
}
.privtable-ora .rohead,
.privtable-ora .rorow {
  grid-template-columns: 1fr 64px 110px;
}
.privtable-ora .priv-note {
  margin-left: 6px;
  font-size: 11px;
  color: var(--text-dim);
}
/* Oracle「配额」页：表空间 + 不限勾 + 数值 + 单位 + 移除 */
.quota-page-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  padding: 2px 0;
}
.quota-page-row .qtsp {
  width: 220px;
  flex: none;
}
.quota-page-row .qunit {
  width: 64px;
  flex: none;
}
.quota-page-row :deep(.el-input-number) {
  width: 130px;
}
/* Oracle「权限」页：对象 + 一列一个权限勾（Navicat 的宽表） */
.objmatrix {
  max-height: 420px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
}
.omhead,
.omrow {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 8px;
  min-height: 30px;
}
.omhead {
  position: sticky;
  top: 0;
  height: 30px;
  font-size: 11px;
  color: var(--text-dim);
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  z-index: 1;
}
.omrow + .omrow {
  border-top: 1px solid var(--border);
}
.omobj {
  width: 230px;
  flex: none;
}
.ompriv {
  width: 58px;
  flex: none;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
}
.omgrant {
  width: 74px;
  flex: none;
  text-align: center;
  font-size: 10.5px;
}
.omdel {
  width: 50px;
  flex: none;
}
.objempty {
  padding: 20px 0;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-faint);
}
.objempty code {
  font-family: var(--font-mono);
  font-size: 12px;
}
/* 服务器权限：一屏能扫完的勾选列表，不学 Navicat 那种横向滚动的表格 */
.priv-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
}
.priv-search {
  max-width: 200px;
}
.priv-count {
  font-size: 11.5px;
  color: var(--text-dim);
}
.priv-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 420px;
  overflow: auto;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
}
.priv-list :deep(.el-checkbox) {
  height: 24px;
  margin-right: 0;
}
.priv-name {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text);
}
.priv-note {
  margin-left: 8px;
  font-size: 11.5px;
  color: var(--text-dim);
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
</style>
