<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument, DocumentChecked, Loading } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import type { AddFileInput, CreateFilegroupInput } from '../../electron/types'

/**
 * SQL Server 的文件组。
 *
 * 它是唯一没有"表空间"这一层的关系库：库由一个或多个**文件组**组成，
 * 文件组里再放 0..n 个**数据文件**。一个文件组不挂文件时能建，但存不了表 ——
 * 建的时候没报错、建表时才说"文件组里没有文件"，所以这里默认就带一个文件。
 *
 * 两个用途共用一个表单：
 *   - 新建文件组（顺手加第一个数据文件）；
 *   - 给已有文件组加文件（扩容就是这么做的，SQL Server 没有 RESIZE 之外的"改大小"）。
 */
const props = defineProps<{
  modelValue: boolean
  connId: string
  database: string
  /** 有值 = 往这个文件组里加文件；无值 = 新建文件组 */
  filegroup?: string
  /** 异步提交回调：await 它让 loading 覆盖真正的执行时长 */
  submit: (payload: FilegroupPayload) => Promise<void>
}>()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  close: []
}>()

/** 两种语句共用一个表单，op 由这里补上，App 那边直接交给主进程执行 */
type FilegroupPayload =
  | (CreateFilegroupInput & { op: 'createFilegroup' })
  | (AddFileInput & { op: 'addFile' })

const store = useAppStore()

type Tab = 'general' | 'sql'

const tab = ref<Tab>('general')
const saving = ref(false)
const note = ref('')
const preview = ref<{ sql: string[]; error?: string }>({ sql: [] })

const form = reactive({
  name: '',
  fileName: '',
  path: '',
  sizeMB: 64,
  growthMB: 64,
  unlimited: true,
  maxMB: 1024,
  /** Navicat 文件组页的两个勾：只读 / 设为默认（只能建完再 MODIFY FILEGROUP） */
  readOnly: false,
  isDefault: false
})

const isAddFile = computed(() => !!props.filegroup)

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    reset()
  },
  { immediate: true }
)

function reset(): void {
  form.name = props.filegroup || ''
  form.fileName = ''
  form.path = ''
  form.sizeMB = 64
  form.growthMB = 64
  form.unlimited = true
  form.maxMB = 1024
  form.readOnly = false
  form.isDefault = false
  note.value = ''
  preview.value = { sql: [] }
  tab.value = 'general'
}

function stripShell(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
}

function buildOp(): FilegroupPayload {
  const base = {
    database: props.database,
    name: form.fileName.trim(),
    path: form.path.trim(),
    sizeMB: form.sizeMB,
    growthMB: form.growthMB,
    maxMB: form.unlimited ? undefined : form.maxMB
  }
  if (isAddFile.value) {
    return { op: 'addFile', filegroup: props.filegroup!, ...base }
  }
  return {
    op: 'createFilegroup',
    database: props.database,
    name: form.name.trim(),
    file: base.path
      ? {
          name: base.name,
          path: base.path,
          sizeMB: base.sizeMB,
          growthMB: base.growthMB,
          maxMB: base.maxMB
        }
      : undefined,
    readOnly: form.readOnly || undefined,
    isDefault: form.isDefault || undefined
  }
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
    form.fileName,
    form.path,
    form.sizeMB,
    form.growthMB,
    form.unlimited,
    form.maxMB,
    form.readOnly,
    form.isDefault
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
  if (!props.database) {
    ElMessage.warning('文件组要建在具体的库上')
    return
  }
  if (!isAddFile.value) {
    if (!form.name.trim()) {
      ElMessage.warning('文件组名不能为空')
      return
    }
    if (/["'`;\\\s]/.test(form.name.trim())) {
      ElMessage.warning('文件组名不要包含引号、分号、反斜杠或空格')
      return
    }
  }
  if (!form.path.trim()) {
    ElMessage.warning('数据文件的物理路径不能为空（例如 D:\\MSSQL\\data\\fg_land.ndf）')
    return
  }
  if (!/^[A-Za-z]:[\\/]|^\\\\/.test(form.path.trim())) {
    ElMessage.warning('物理路径要写服务器上的绝对路径（盘符或 UNC 共享路径）')
    return
  }
  if (!form.fileName.trim()) {
    ElMessage.warning('逻辑文件名不能为空')
    return
  }
  saving.value = true
  try {
    await props.submit(buildOp())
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
          <span>{{ saving ? '处理中…' : isAddFile ? '添加' : '创建' }}</span>
        </button>
      </div>
    </template>

    <div class="nv-tabs">
      <button class="nv-tab" :class="{ on: tab === 'general' }" @click="tab = 'general'">常规</button>
      <button class="nv-tab" :class="{ on: tab === 'sql' }" @click="tab = 'sql'">SQL 预览</button>
    </div>

    <el-form v-show="tab === 'general'" label-width="110px" class="fform">
      <el-form-item v-if="!isAddFile" label="文件组名" required>
        <el-input v-model="form.name" placeholder="例如 FG_LAND" maxlength="64" autofocus />
        <p class="hint">
          库 {{ database }} 下的新文件组；PRIMARY 是默认文件组，别重名
        </p>
      </el-form-item>
      <el-form-item v-else label="文件组">
        <el-input :model-value="filegroup" readonly class="ro" />
        <p class="hint">只往这个文件组里加文件，不会动它已有的文件</p>
      </el-form-item>

      <el-form-item label="逻辑文件名" required>
        <el-input v-model="form.fileName" placeholder="例如 FG_LAND_01" maxlength="64" />
        <p class="hint">库内唯一。逻辑名重复时服务端会直接拒（“file already exists”）</p>
      </el-form-item>

      <el-form-item label="物理路径" required>
        <el-input v-model="form.path" placeholder="D:\MSSQL\data\FG_LAND_01.ndf" />
        <p class="hint">
          服务器上的绝对路径（盘符或 UNC）。扩展名习惯用 .ndf；目录必须已经存在、SQL Server 服务账号可写
        </p>
      </el-form-item>

      <el-form-item label="初始大小">
        <el-input-number v-model="form.sizeMB" :min="1" :step="64" controls-position="right" />
        <span class="unit">MB</span>
      </el-form-item>

      <el-form-item label="每次增长">
        <el-input-number v-model="form.growthMB" :min="1" :step="64" controls-position="right" />
        <span class="unit">MB</span>
      </el-form-item>

      <el-form-item label="上限">
        <el-checkbox v-model="form.unlimited">不限制</el-checkbox>
        <el-input-number
          v-if="!form.unlimited"
          v-model="form.maxMB"
          :min="1"
          :step="256"
          controls-position="right"
        />
        <span v-if="!form.unlimited" class="unit">MB</span>
        <p class="hint">不限上限时磁盘满才会暴露问题；生产库一般给个明确上限</p>
      </el-form-item>

      <!-- Navicat 文件组页底下那两个勾：只读 / 默认。都得建完再 MODIFY FILEGROUP -->
      <template v-if="!isAddFile">
        <el-form-item label="只读">
          <el-checkbox v-model="form.readOnly">建完设为只读文件组</el-checkbox>
          <p class="hint">
            只读组里不能建表、不能写数据，适合放历史归档；改回来用 MODIFY FILEGROUP … READWRITE
          </p>
        </el-form-item>
        <el-form-item label="默认文件组">
          <el-checkbox v-model="form.isDefault">设为默认文件组</el-checkbox>
          <p class="hint">
            之后建表不写 ON 文件组就落到这里。一个库只能有一个默认；主文件组 PRIMARY 要让位得先改这里
          </p>
        </el-form-item>
      </template>

      <p v-if="note" class="hint warn">{{ note }}</p>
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
      <p v-else class="sqlp empty">先填逻辑文件名和物理路径，这里就会出现 ALTER DATABASE 语句</p>
      <p class="hint">预览与执行走同一条生成路径，这里少一句，执行时也会少一句</p>
    </div>
  </EditorFrame>
</template>

<style scoped>
.pane {
  min-height: 220px;
}
.fform :deep(.el-input) {
  width: 100%;
}
.fform :deep(.el-input-number) {
  width: 150px;
}
.fform :deep(.ro .el-input__inner) {
  color: var(--text-dim);
  background: var(--bg-hover);
}
.fform :deep(.el-form-item) {
  margin-bottom: 10px;
}
.fform .unit {
  margin-left: 8px;
  font-size: 12px;
  color: var(--text-dim);
}
.fform .hint,
.pane .hint {
  margin: 2px 0 0;
  /* el-form-item__content 是 flex，不加 flex-basis 的话提示会和复选框挤在同一行 */
  flex-basis: 100%;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-dim);
}
.fform .hint.warn {
  color: var(--warn);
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
