<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument, DocumentChecked, Loading } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import type {
  AlterTablespaceInput,
  CreateTablespaceInput,
  CreateTablespaceOp,
  DbKind,
  TablespaceFileSpec
} from '../../electron/types'
import { isMysqlLike } from '../../electron/types'

/**
 * 新建表空间。
 *
 * 这不是"给对象换个盘"那么轻的事：两种库的做法差得很远 ——
 *   - PG / 金仓的 LOCATION 是服务器上的一个**空目录**，表空间自己往里放文件；
 *   - 达梦 / Oracle 的 DATAFILE 是**一个数据文件**，大小和自动扩展写在文件上。
 * 所以"位置"这一栏在两边的含义都不同（标签也跟着换），不能一个输入框糊过去。
 *
 * 位置是必填的：不写 LOCATION / DATAFILE，服务端要么报语法错，要么按
 * db_create_file_dest 之类的外部配置随便找地方放 —— 事后没人知道文件在哪。
 */
const props = defineProps<{
  modelValue: boolean
  kind: DbKind
  connId: string
  /** 达梦 / Oracle 的表空间是库级；PG 系是集群级，这里为空 */
  database?: string
  /** 编辑哪个表空间；不传 = 新建 */
  editing?: string
  /** 异步提交回调：await 它让 loading 覆盖真正的执行时长 */
  submit: (payload: CreateTablespaceInput) => Promise<void>
  alter: (payload: AlterTablespaceInput) => Promise<void>
}>()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  close: []
}>()

const store = useAppStore()

type Tab = 'general' | 'storage' | 'advanced' | 'sql'

const tab = ref<Tab>('general')
const loading = ref(false)
const saving = ref(false)
const owners = ref<string[]>([])
const note = ref('')
const preview = ref<{ sql: string[]; error?: string }>({ sql: [] })
/** 编辑态：原名字（定位）与主数据文件路径（达梦 / Oracle 扩容量时要用） */
const origName = ref('')
const datafile = ref('')

const form = reactive({
  name: '',
  location: '',
  sizeMB: 128,
  autoExtend: true,
  nextMB: 64,
  unlimited: true,
  maxMB: 1024,
  owner: '',
  /** MySQL：存储引擎（通用表空间只支持 InnoDB / NDB） */
  engine: 'InnoDB',
  /** 注释：PG / 达梦 / Oracle 走 COMMENT ON TABLESPACE，MySQL 没有 */
  comment: '',
  /**
   * 数据文件列表（达梦 / Oracle 新建）。
   *
   * Navicat 的表空间属性是一列"文件名 + 初始大小 + 自动扩展"的行，新建时就能加好几个；
   * 这里照着做，一条 CREATE TABLESPACE 里并列多个 DATAFILE。
   */
  files: [newFile()],

  /* ------- Oracle「存储」页（Navicat 表空间属性第二页） ------- */
  fileType: '' as '' | 'BIGFILE' | 'SMALLFILE',
  blockSize: 8192,
  tableCompression: '',
  manualSegment: false,
  /** 区管理：空 = 不写（用库默认），LOCAL 是最常见的 */
  extentManagement: '' as '' | 'LOCAL' | 'DICTIONARY',
  /** 本地区：0 = AUTOALLOCATE，>0 = UNIFORM SIZE nK */
  uniformSizeKB: 0,

  /* ------- Oracle「高级」页（Navicat 表空间属性第三页） ------- */
  logging: 'LOGGING' as 'LOGGING' | 'NOLOGGING',
  forceLogging: true,
  offline: false,
  flashback: 'ON' as 'ON' | 'OFF',
  encrypted: false,
  encryptionAlgorithm: 'AES128'
})

/** 一行数据文件的初值：128MB 起步、写满每次长 64MB、上限不限（达梦 / Oracle 的常规配置） */
function newFile(): {
  path: string
  sizeMB: number
  autoExtend: boolean
  nextMB: number
  unlimited: boolean
  maxMB: number
} {
  return { path: '', sizeMB: 128, autoExtend: true, nextMB: 64, unlimited: true, maxMB: 1024 }
}

const isPg = computed(() => props.kind === 'postgres' || props.kind === 'kingbase')
const isOracle = computed(() => props.kind === 'oracle')
const isMysql = computed(() => isMysqlLike(props.kind))
const isEdit = computed(() => !!props.editing)
/** 编辑态能不能调容量：只有达梦 / Oracle 的数据文件有 SIZE 这回事 */
const canResize = computed(() => props.kind === 'dm' || isOracle.value)
/** 新建达梦 / Oracle 的表空间时用"数据文件列表"，其余家仍是一行位置 */
const useFileList = computed(() => !isEdit.value && (props.kind === 'dm' || isOracle.value))
/** 注释这一栏：MySQL 的表空间不支持 COMMENT */
const canComment = computed(() => !isMysql.value)

/** PG 的"位置"是目录；达梦 / Oracle 是数据文件 —— 标签和占位都要换 */
const locationLabel = computed(() => (isPg.value ? '目录' : '数据文件'))
const locationPlaceholder = computed(() =>
  isPg.value
    ? '/data/pg/ts_land（服务器上的空目录）'
    : isOracle.value
      ? '/u01/app/oracle/oradata/TS_LAND.dbf'
      : 'TS_LAND.DBF（相对 DM 的 DATA 目录，也可写绝对路径）'
)

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    reset()
    if (isEdit.value) {
      form.name = props.editing || ''
      origName.value = props.editing || ''
      void loadCurrent()
    }
    if (isPg.value) void loadOwners()
  },
  { immediate: true }
)

function reset(): void {
  form.name = ''
  form.location = ''
  form.sizeMB = 128
  form.autoExtend = true
  form.nextMB = 64
  form.unlimited = true
  form.maxMB = 1024
  form.owner = ''
  form.engine = 'InnoDB'
  form.comment = ''
  form.files = [newFile()]
  form.fileType = ''
  form.blockSize = 8192
  form.tableCompression = ''
  form.manualSegment = false
  form.extentManagement = ''
  form.uniformSizeKB = 0
  form.logging = 'LOGGING'
  form.forceLogging = true
  form.offline = false
  form.flashback = 'ON'
  form.encrypted = false
  form.encryptionAlgorithm = 'AES128'
  origName.value = ''
  datafile.value = ''
  note.value = ''
  preview.value = { sql: [] }
  tab.value = 'general'
}

/**
 * 读回这个表空间当前的样子。
 *
 * 名字 / 容量 / 自动扩展从 `tablespaces()` 那份清单里取（树上刚展开过，
 * 服务端那边查一次就够），主数据文件路径留着给 RESIZE 用 ——
 * 达梦和 Oracle 改容量都必须指名道姓说是哪个文件。
 */
async function loadCurrent(): Promise<void> {
  loading.value = true
  try {
    const connId = props.connId
    const list = await store.withSid(connId, (sid) =>
      window.api.db.tablespaces(sid, props.database || undefined)
    )
    const t = list.find((x) => x.name === origName.value)
    if (!t) {
      note.value = `读不到表空间 ${origName.value} 的属性（可能已经被删掉了）`
      return
    }
    const f = t.files[0]
    form.location = f?.path || ''
    datafile.value = f?.path || ''
    if (typeof t.sizeMB === 'number') form.sizeMB = Math.max(1, Math.round(t.sizeMB))
    if (f) {
      form.autoExtend = !!f.autoExtend
      if (typeof f.maxMB === 'number' && f.maxMB > 0) {
        form.unlimited = false
        form.maxMB = Math.round(f.maxMB)
      } else {
        form.unlimited = true
      }
    }
    if (t.files.length > 1) {
      note.value = `这个表空间有 ${t.files.length} 个数据文件，这里只改第一个；其余请到数据文件节点上处理`
    }
  } catch (err) {
    note.value = '读不到表空间属性：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

async function loadOwners(): Promise<void> {
  loading.value = true
  try {
    const connId = props.connId
    const list = await store.withSid(connId, (sid) => window.api.db.roleNames(sid))
    owners.value = list.filter(Boolean).sort((a, b) => a.localeCompare(b))
  } catch (err) {
    note.value = '读不到角色列表，可以手输：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

function stripShell(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
}

function fields(): CreateTablespaceInput {
  const base = { database: props.database, name: form.name.trim() || '新表空间' }
  const comment = canComment.value ? form.comment.trim() || undefined : undefined

  if (isPg.value) {
    return {
      ...base,
      location: form.location.trim(),
      owner: form.owner.trim() || undefined,
      comment
    }
  }

  if (isMysql.value) {
    // MySQL 的通用表空间：一个 .ibd + 引擎 + 自动扩展步长（CREATE 里没有初始大小这一说）
    return {
      ...base,
      location: form.location.trim(),
      engine: form.engine.trim() || 'InnoDB',
      autoExtend: form.autoExtend,
      nextMB: form.autoExtend ? form.nextMB : undefined
    }
  }

  /*
   * 达梦 / Oracle：多数据文件。files 给了就以它为准，单文件那组字段同时填上第一个 ——
   * 老路径（编辑态 / 别处调 createTablespace 的地方）拿到的还是原来那份形状。
   */
  const files = fileSpecs()
  const first = files[0]
  return {
    ...base,
    location: first?.path || form.location.trim(),
    sizeMB: first?.sizeMB,
    autoExtend: first?.autoExtend,
    nextMB: first?.nextMB,
    maxMB: first?.maxMB,
    files,
    comment,
    /*
     * 「存储 / 高级」两页只对 Oracle 有意义：达梦的 CREATE TABLESPACE 不认
     * EXTENT MANAGEMENT / SEGMENT SPACE MANAGEMENT / FORCE LOGGING 这些子句，
     * 传上去主进程也不会拼（只在 oracle 分支里读）。
     */
    ...(isOracle.value
      ? {
          fileType: form.fileType || undefined,
          blockSize: form.blockSize || undefined,
          tableCompression: form.tableCompression || undefined,
          manualSegment: form.manualSegment,
          extentManagement: form.extentManagement || undefined,
          uniformSizeKB: form.extentManagement === 'LOCAL' ? form.uniformSizeKB || undefined : undefined,
          logging: form.logging,
          forceLogging: form.forceLogging,
          offline: form.offline,
          flashback: form.flashback,
          encrypted: form.encrypted,
          encryptionAlgorithm: form.encrypted ? form.encryptionAlgorithm : undefined
        }
      : {})
  }
}

/** 只把填了路径的行交上去：空行是"还没填"，不是"建一个空文件" */
function fileSpecs(): TablespaceFileSpec[] {
  return form.files
    .map((f) => ({
      path: f.path.trim(),
      sizeMB: Math.max(1, Math.trunc(f.sizeMB)),
      autoExtend: f.autoExtend,
      nextMB: f.autoExtend ? Math.max(1, Math.trunc(f.nextMB)) : undefined,
      maxMB: f.autoExtend && !f.unlimited ? Math.max(1, Math.trunc(f.maxMB)) : undefined
    }))
    .filter((f) => f.path)
}

function addFile(): void {
  form.files.push(newFile())
}

function removeFile(i: number): void {
  // 至少留一行：全删光了表单上就没有可以填的地方
  if (form.files.length <= 1) return
  form.files.splice(i, 1)
}

function buildOp(): CreateTablespaceOp | (AlterTablespaceInput & { op: 'alterTablespace' }) {
  if (isEdit.value) {
    const next = form.name.trim()
    return {
      op: 'alterTablespace',
      database: props.database,
      name: origName.value,
      newName: next && next !== origName.value ? next : undefined,
      owner: isPg.value ? form.owner.trim() || undefined : undefined,
      // PG / MySQL 没有"改文件大小"这回事，传上去只会被主进程拒
      sizeMB: canResize.value ? form.sizeMB : undefined,
      autoExtend: canResize.value ? form.autoExtend : undefined,
      nextMB: canResize.value && form.autoExtend ? form.nextMB : undefined,
      maxMB: canResize.value && form.autoExtend && !form.unlimited ? form.maxMB : undefined,
      datafile: canResize.value ? datafile.value || undefined : undefined
    }
  }
  return { op: 'createTablespace', ...fields() }
}

let pvTimer: number | undefined
function schedulePreview(): void {
  if (tab.value !== 'sql') return
  window.clearTimeout(pvTimer)
  pvTimer = window.setTimeout(() => void refreshPreview(), 180)
}

async function refreshPreview(): Promise<void> {
  try {
    preview.value = await store.withSid(props.connId, (sid) =>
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
    form.location,
    form.sizeMB,
    form.autoExtend,
    form.nextMB,
    form.unlimited,
    form.maxMB,
    form.owner,
    form.engine,
    form.comment,
    // 存储 / 高级两页上的项改了也要重拼语句，否则预览停在上一次的样子
    form.fileType,
    form.blockSize,
    form.tableCompression,
    form.manualSegment,
    form.extentManagement,
    form.uniformSizeKB,
    form.logging,
    form.forceLogging,
    form.offline,
    form.flashback,
    form.encrypted,
    form.encryptionAlgorithm,
    // 文件行是深对象：浅 watch 抓不到行内的输入，序列化一下当变更信号
    JSON.stringify(form.files)
  ],
  schedulePreview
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
    ElMessage.warning(isEdit.value ? '新名称不能为空（不打算改名就保持原样）' : '表空间名不能为空')
    return
  }
  if (/["'`;\\\s]/.test(name)) {
    ElMessage.warning('表空间名不要包含引号、分号、反斜杠或空格')
    return
  }
  if (!isEdit.value) {
    // 达梦 / Oracle 走数据文件列表：有几行算几行，一行都没填就不用往下走了
    if (useFileList.value && !fileSpecs().length) {
      ElMessage.warning('至少要填一个数据文件的路径')
      return
    }
    if (!useFileList.value && !form.location.trim()) {
      ElMessage.warning(`请填写${locationLabel.value}`)
      return
    }
  }
  if (!isPg.value && (!form.sizeMB || form.sizeMB <= 0)) {
    ElMessage.warning('大小要大于 0')
    return
  }
  saving.value = true
  try {
    if (isEdit.value) {
      await props.alter({
        database: props.database,
        name: origName.value,
        newName: name !== origName.value ? name : undefined,
        owner: isPg.value ? form.owner.trim() || undefined : undefined,
        sizeMB: canResize.value ? form.sizeMB : undefined,
        autoExtend: canResize.value ? form.autoExtend : undefined,
        nextMB: canResize.value && form.autoExtend ? form.nextMB : undefined,
        maxMB: canResize.value && form.autoExtend && !form.unlimited ? form.maxMB : undefined,
        datafile: canResize.value ? datafile.value || undefined : undefined
      })
    } else {
      await props.submit(fields())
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
      <!-- 存储 / 高级 两页是 Oracle 专有：达梦 / PG / MySQL 的表空间属性没有这些子句 -->
      <button
        v-if="isOracle"
        class="nv-tab"
        :class="{ on: tab === 'storage' }"
        @click="tab = 'storage'"
      >
        存储
      </button>
      <button
        v-if="isOracle"
        class="nv-tab"
        :class="{ on: tab === 'advanced' }"
        @click="tab = 'advanced'"
      >
        高级
      </button>
      <button class="nv-tab" :class="{ on: tab === 'sql' }" @click="tab = 'sql'">SQL 预览</button>
    </div>

    <div v-if="loading" class="pane-loading">正在读取角色列表…</div>

    <template v-else>
      <el-form v-show="tab === 'general'" label-width="96px" class="tform">
        <el-form-item :label="isEdit ? '新名称' : '表空间名'" required>
          <el-input
            v-model="form.name"
            :placeholder="isPg ? '例如 ts_land' : '例如 TS_LAND'"
            maxlength="30"
            autofocus
            @keyup.enter="submit"
          />
          <p v-if="isEdit" class="hint">保持原样就不改名；改名后下面语句里的其他动作会作用在新名字上</p>
        </el-form-item>

        <el-form-item v-if="!useFileList" :label="locationLabel" :required="!isEdit">
          <el-input
            v-model="form.location"
            :placeholder="isEdit ? '' : locationPlaceholder"
            :readonly="isEdit"
            :class="{ ro: isEdit }"
          />
          <p v-if="isEdit" class="hint">
            位置建完就不能改（各家都没有"挪数据文件"的 DDL）；要换位置只能新建表空间再迁表
          </p>
          <p v-else-if="isPg" class="hint">
            服务器上的绝对路径，目录必须已经存在、属于当前服务端用户，且是空的 ——
            这几条不满足服务端会直接拒
          </p>
          <p v-else-if="isOracle" class="hint">
            数据文件的绝对路径；目录要由 DBA 事先建好并授权
          </p>
          <p v-else class="hint">
            相对路径按达梦实例的 DATA 目录算；文件不存在时服务端会自己创建
          </p>
        </el-form-item>

        <!-- 达梦 / Oracle：数据文件列表（Navicat 表空间属性里那张表） -->
        <el-form-item v-if="useFileList" label="数据文件" required>
          <div class="files">
            <div class="frow fhead">
              <span>文件名</span>
              <span>初始大小</span>
              <span>自动扩展</span>
              <span>每次扩展</span>
              <span>扩展上限</span>
              <span />
            </div>
            <div v-for="(f, i) in form.files" :key="i" class="frow">
              <el-input
                v-model="f.path"
                size="small"
                :placeholder="i === 0 ? locationPlaceholder : 'TS_LAND02.DBF'"
              />
              <el-input-number v-model="f.sizeMB" size="small" :min="1" :step="64" controls-position="right" />
              <el-checkbox v-model="f.autoExtend">自动</el-checkbox>
              <el-input-number
                v-model="f.nextMB"
                size="small"
                :min="1"
                :step="32"
                :disabled="!f.autoExtend"
                controls-position="right"
              />
              <div class="cap">
                <el-checkbox v-model="f.unlimited">不限</el-checkbox>
                <el-input-number
                  v-if="!f.unlimited"
                  v-model="f.maxMB"
                  size="small"
                  :min="1"
                  :step="256"
                  controls-position="right"
                />
              </div>
              <button
                class="del"
                type="button"
                :disabled="form.files.length <= 1"
                title="删掉这一行"
                @click="removeFile(i)"
              >
                ×
              </button>
            </div>
            <button class="addf" type="button" @click="addFile">+ 添加数据文件</button>
          </div>
          <p class="hint">
            多个文件并列写进同一条 CREATE TABLESPACE … DATAFILE；单位都是 MB。
            「扩展上限」勾"不限"= Oracle 的 MAXSIZE UNLIMITED / 达梦不写 MAXSIZE
          </p>
        </el-form-item>

        <!-- PG 只有目录 + 所有者，没有"文件多大"这回事 -->
        <el-form-item v-if="isPg" label="所有者">
          <el-select
            v-model="form.owner"
            filterable
            allow-create
            clearable
            default-first-option
            :placeholder="isEdit ? '留空 = 不改所有者' : '默认当前用户'"
          >
            <el-option v-for="o in owners" :key="o" :label="o" :value="o" />
          </el-select>
          <p class="hint">
            {{ isEdit ? 'PG 的表空间大小由文件系统决定，没有扩容这一说；只能改名 / 换所有者' : '建表空间要超级用户权限（pg_tablespace 是全局对象）' }}
          </p>
        </el-form-item>

        <!-- MySQL 的通用表空间：一个 .ibd + 引擎 + 写满后每次长多少（Navicat 那页的项） -->
        <template v-if="isMysql && !isEdit">
          <el-form-item label="引擎">
            <el-select v-model="form.engine" allow-create filterable default-first-option>
              <el-option label="InnoDB（默认）" value="InnoDB" />
              <el-option label="NDB" value="NDB" />
            </el-select>
            <p class="hint">通用表空间只支持 InnoDB / NDB；建完改不了引擎</p>
          </el-form-item>
          <el-form-item label="自动扩展">
            <el-checkbox v-model="form.autoExtend">写满后自动增长</el-checkbox>
            <el-input-number
              v-if="form.autoExtend"
              v-model="form.nextMB"
              :min="1"
              :step="32"
              controls-position="right"
            />
            <span v-if="form.autoExtend" class="unit">MB</span>
            <p class="hint">
              AUTOEXTEND_SIZE：每次长多少，不是上限。初始大小这一栏 MySQL 不给（CREATE 里的
              ADD DATAFILE 只认 ENGINE / FILE_BLOCK_SIZE，INITIAL_SIZE 只有 ALTER 才有）
            </p>
          </el-form-item>
        </template>

        <el-form-item v-if="isMysql && isEdit" label="说明">
          <p class="hint">MySQL 的通用表空间只支持改名（ALTER TABLESPACE … RENAME TO），引擎和大小都动不了</p>
        </el-form-item>

        <template v-if="canResize && isEdit">
          <el-form-item :label="isEdit ? '目标大小' : '初始大小'">
            <el-input-number v-model="form.sizeMB" :min="1" :step="64" controls-position="right" />
            <span class="unit">MB</span>
          </el-form-item>
          <p v-if="isEdit" class="hint">
            这是数据文件 RESIZE 之后的大小，不能小于里面已经用掉的空间（否则服务端会报错）
          </p>
          <el-form-item label="自动扩展">
            <el-checkbox v-model="form.autoExtend">数据文件写满后自动增长</el-checkbox>
          </el-form-item>
          <el-form-item v-if="form.autoExtend" label="每次扩展">
            <el-input-number v-model="form.nextMB" :min="1" :step="32" controls-position="right" />
            <span class="unit">MB</span>
          </el-form-item>
          <el-form-item v-if="form.autoExtend" label="扩展上限">
            <el-checkbox v-model="form.unlimited">不限制</el-checkbox>
            <el-input-number
              v-if="!form.unlimited"
              v-model="form.maxMB"
              :min="1"
              :step="256"
              controls-position="right"
            />
            <span v-if="!form.unlimited" class="unit">MB</span>
          </el-form-item>
        </template>

        <!-- 注释：PG / 达梦 / Oracle 都能加（COMMENT ON TABLESPACE），MySQL 没有 -->
        <el-form-item v-if="canComment && !isEdit" label="注释">
          <el-input
            v-model="form.comment"
            type="textarea"
            :rows="2"
            maxlength="200"
            placeholder="留空 = 不加注释"
          />
        </el-form-item>

        <p v-if="note" class="hint warn">{{ note }}</p>
      </el-form>

      <!-- Oracle 存储页：照 Navicat 表空间属性第二页逐项排（文件类型 → 区管理） -->
      <el-form v-show="tab === 'storage'" label-width="96px" class="tform">
        <el-form-item label="文件类型">
          <el-select v-model="form.fileType" clearable placeholder="按库默认（SMALLFILE）">
            <el-option label="SMALLFILE" value="SMALLFILE" />
            <el-option label="BIGFILE" value="BIGFILE" />
          </el-select>
          <p class="hint">
            BIGFILE 只能有一个数据文件、上限 32T；SMALLFILE 可以挂多个文件、单文件上限 32G
          </p>
        </el-form-item>

        <el-form-item label="块大小">
          <el-select v-model="form.blockSize" style="width: 160px">
            <el-option label="8192" :value="8192" />
            <el-option label="16384" :value="16384" />
            <el-option label="32768" :value="32768" />
          </el-select>
          <span class="unit">字节</span>
          <p class="hint">
            只能是库的 db_block_size 的整数倍，否则 ORA-29339；建完改不了
          </p>
        </el-form-item>

        <el-form-item label="大小">
          <el-input-number
            v-if="form.files.length"
            v-model="form.files[0].sizeMB"
            :min="1"
            :step="64"
            controls-position="right"
          />
          <span class="unit">MB</span>
          <p class="hint">和常规页数据文件清单里第一行是同一个值，两边改哪边都一样</p>
        </el-form-item>

        <el-form-item label="表压缩">
          <el-select v-model="form.tableCompression" clearable placeholder="不压缩">
            <el-option label="NONE（不压缩）" value="NONE" />
            <el-option label="BASIC" value="BASIC" />
            <el-option label="OLTP" value="OLTP" />
            <el-option label="QUERY LOW" value="QUERY LOW" />
            <el-option label="QUERY HIGH" value="QUERY HIGH" />
            <el-option label="ARCHIVE LOW" value="ARCHIVE LOW" />
            <el-option label="ARCHIVE HIGH" value="ARCHIVE HIGH" />
          </el-select>
          <p class="hint">DEFAULT TABLE COMPRESS FOR …：在这个表空间里新建的表默认按这个压缩</p>
        </el-form-item>

        <el-form-item label=" ">
          <el-checkbox v-model="form.manualSegment">手动段管理</el-checkbox>
          <p class="hint">不勾 = SEGMENT SPACE MANAGEMENT AUTO（Oracle 10g 之后推荐的唯一选择）</p>
        </el-form-item>

        <fieldset class="grp">
          <legend>区管理</legend>
          <el-form-item label="区管理">
            <el-select v-model="form.extentManagement" clearable placeholder="按库默认（LOCAL）">
              <el-option label="LOCAL" value="LOCAL" />
              <el-option label="DICTIONARY" value="DICTIONARY" />
            </el-select>
          </el-form-item>
          <el-form-item label="本地区">
            <el-select
              v-model="form.uniformSizeKB"
              :disabled="form.extentManagement !== 'LOCAL'"
              style="width: 200px"
            >
              <el-option label="自动分配（AUTOALLOCATE）" :value="0" />
              <el-option label="统一 64K" :value="64" />
              <el-option label="统一 128K" :value="128" />
              <el-option label="统一 256K" :value="256" />
              <el-option label="统一 512K" :value="512" />
              <el-option label="统一 1M" :value="1024" />
              <el-option label="统一 2M" :value="2048" />
              <el-option label="统一 4M" :value="4096" />
              <el-option label="统一 8M" :value="8192" />
            </el-select>
            <p class="hint">
              UNIFORM SIZE 适合大小一致的小表；AUTOALLOCATE 让 Oracle 自己按 64K 起逐次翻倍。
              选 AUTOALLOCATE 时区大小不可控，容易产生碎片
            </p>
          </el-form-item>
        </fieldset>
      </el-form>

      <!-- Oracle 高级页：日志 / 强制记录 / 离线 / 闪回 / 加密 -->
      <el-form v-show="tab === 'advanced'" label-width="96px" class="tform">
        <el-form-item label="日志">
          <el-select v-model="form.logging">
            <el-option label="LOGGING" value="LOGGING" />
            <el-option label="NOLOGGING" value="NOLOGGING" />
          </el-select>
          <p class="hint">NOLOGGING 写入快，但介质恢复时这些块会被标记为损坏，DG 备库也读不到</p>
        </el-form-item>

        <el-form-item label=" ">
          <el-checkbox v-model="form.forceLogging">强制记录</el-checkbox>
          <p class="hint">FORCE LOGGING：即使表上写了 NOLOGGING 也强制记 redo</p>
        </el-form-item>

        <el-form-item label=" ">
          <el-checkbox v-model="form.offline">离线</el-checkbox>
          <p class="hint">建完直接 OFFLINE，里面的表暂时不可访问；要用时 ALTER TABLESPACE … ONLINE</p>
        </el-form-item>

        <el-form-item label="闪回">
          <el-select v-model="form.flashback">
            <el-option label="ON" value="ON" />
            <el-option label="OFF" value="OFF" />
          </el-select>
          <p class="hint">FLASHBACK ON 才能对这个表空间里的表做闪回查询 / 闪回表</p>
        </el-form-item>

        <fieldset class="grp">
          <legend>加密</legend>
          <el-form-item label=" ">
            <el-checkbox v-model="form.encrypted">使用加密</el-checkbox>
            <p class="hint">ENCRYPTION USING '…' DEFAULT STORAGE(ENCRYPT)：表空间里新建的表默认加密存储</p>
          </el-form-item>
          <el-form-item label="算法">
            <el-select v-model="form.encryptionAlgorithm" :disabled="!form.encrypted">
              <el-option label="AES128" value="AES128" />
              <el-option label="AES192" value="AES192" />
              <el-option label="AES256" value="AES256" />
            </el-select>
            <p class="hint">要用 AES256 得先在 sqlnet.ora 里配好加密钱包（ENCRYPTION_WALLET_LOCATION）</p>
          </el-form-item>
        </fieldset>

        <p v-if="isEdit" class="hint warn">
          编辑态下面这些只有「日志 / 强制记录 / 闪回」能改（ALTER TABLESPACE）；文件类型、块大小、
          区管理、段管理建完就是死的，改了也不会生效
        </p>
      </el-form>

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
          {{ isEdit ? '没有改动时这里是空的；改名或调整大小后才出现 ALTER 语句' : `先填名字和${locationLabel}，这里就会出现建表空间的语句` }}
        </p>
        <p class="hint">预览与{{ isEdit ? '保存' : '创建' }}走同一条生成路径，这里少一句，执行时也会少一句</p>
      </div>
    </template>
  </EditorFrame>
</template>

<style scoped>

/* Navicat「存储 / 高级」两页里的分组框（区管理、加密），标题压在边框上 */
.tform .grp {
  margin: 6px 0 14px;
  padding: 10px 12px 2px;
  border: 1px solid var(--line);
  border-radius: 4px;
}
.tform .grp legend {
  padding: 0 6px;
  color: var(--text-dim);
  font-size: 12px;
}

.pane-loading {
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-dim);
}

.pane {
  min-height: 220px;
}

.tform :deep(.el-select),
.tform :deep(.el-input) {
  width: 100%;
}
.tform :deep(.el-form-item) {
  margin-bottom: 10px;
}
/* 数字框不该被上面那条 width:100% 拉满 —— 它后面还要跟单位 */
.tform :deep(.el-input-number) {
  width: 150px;
}
.tform .unit {
  margin-left: 8px;
  font-size: 12px;
  color: var(--text-dim);
}

/* 数据文件列表：六列 —— 文件名 / 初始大小 / 自动扩展 / 每次 / 上限 / 删除 */
.files {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
}
.frow {
  display: grid;
  grid-template-columns: minmax(0, 1.7fr) 104px 76px 104px minmax(0, 1.15fr) 22px;
  gap: 8px;
  align-items: center;
  padding: 3px 0;
}
.fhead {
  font-size: 11px;
  color: var(--text-dim);
}
.frow :deep(.el-input-number) {
  width: 100%;
}
.cap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.del {
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-dim);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.del:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--danger);
}
.del:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.addf {
  margin-top: 6px;
  padding: 3px 8px;
  border: 1px dashed var(--border);
  border-radius: 4px;
  background: transparent;
  color: var(--text-dim);
  font-family: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.addf:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.tform .hint,
.pane .hint {
  margin: 2px 0 0;
  /* content 是 flex：不占满一行的话会和 checkbox / 数字框挤在一起 */
  flex-basis: 100%;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-dim);
}
.tform .hint.warn {
  color: var(--warn);
}
/* 编辑态的位置是只读的：看着像输入框但改不动，要比 disabled 更清楚 */
.tform :deep(.ro .el-input__inner) {
  color: var(--text-dim);
  background: var(--bg-hover);
}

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
</style>
