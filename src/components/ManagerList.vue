<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Delete, Edit, Plus, Refresh } from '@element-plus/icons-vue'
import { useAppStore } from '../stores/app'
import { fmtDateTime } from '../utils/datetime'
import type { DbKind, RoleRow, TablespaceRow, UserRow } from '../../electron/types'

/**
 * 管理器列表页 —— Navicat 工具栏「用户 / 其它 → 表空间」打开的那三张表。
 *
 * 三者结构一样：工具条（设计 / 新建 / 删除 / 刷新）+ 只读表格 + 双击进编辑页。
 * 所以用一个组件按 mode 切列，而不是抄三份 —— 抄三份的下场是列宽和空态各写各的。
 *
 * 这里只做"列出来 + 转跳"，真正的编辑仍然是 UserDialog / RoleManager /
 * TablespaceDialog 那三张表单（它们已经是按 Navicat 逐页对过的）。
 */
const props = defineProps<{
  /**
   * mongoUser 是 MongoDB 专用的账号页：账号是**库级**对象，角色写成 `role@db`，
   * 和关系库那套"用户在实例上"的模型差得太远，所以单列一种模式，
   * 但工具条 / 表格 / 双击进表单的用法和另外三张表完全一样。
   */
  mode: 'user' | 'role' | 'tablespace' | 'mongoUser'
  connId: string
  database?: string
  connName: string
  dbKind: DbKind
}>()

const store = useAppStore()

const loading = ref(false)
/** 统一成字符串字典：三张表的列名不重叠，模板里 row[c.prop] 直接取，不然到处 as */
const rows = ref<Record<string, unknown>[]>([])
const sel = ref<string>('')
const note = ref('')

const LABEL = { user: '用户', role: '角色', tablespace: '表空间', mongoUser: '用户' } as const
const label = computed(() => LABEL[props.mode])

interface Col {
  prop: string
  label: string
  width: number
  kind?: 'check' | 'size' | 'pct' | 'date' | 'roles' | 'join'
}

const COLS: Record<'user' | 'role' | 'tablespace' | 'mongoUser', Col[]> = {
  user: [
    { prop: 'name', label: '名称', width: 240 },
    { prop: 'admin', label: '权限管理员', width: 96, kind: 'check' },
    { prop: 'userId', label: '用户 ID', width: 88 },
    { prop: 'status', label: '帐号状态', width: 120 },
    { prop: 'lockDate', label: '锁定日期', width: 150, kind: 'date' },
    { prop: 'expireDate', label: '过期日期', width: 150, kind: 'date' }
  ],
  role: [
    { prop: 'name', label: '名称', width: 260 },
    { prop: 'authentication', label: '验证', width: 160 },
    { prop: 'admin', label: '权限管理员', width: 96, kind: 'check' }
  ],
  mongoUser: [
    { prop: 'name', label: '名称', width: 220 },
    { prop: 'database', label: '认证库', width: 140 },
    // 角色是 [{role, db}]，显示成 `readWrite@nav_plan` —— 和 Navicat 的写法一致
    { prop: 'roles', label: '角色', width: 360, kind: 'roles' },
    { prop: 'mechanisms', label: '验证机制', width: 220, kind: 'join' }
  ],
  tablespace: [
    { prop: 'name', label: '名称', width: 200 },
    { prop: 'status', label: '状态', width: 100 },
    { prop: 'type', label: '类型', width: 110 },
    { prop: 'sizeMB', label: '大小', width: 110, kind: 'size' },
    { prop: 'usedPct', label: '% 已使用', width: 100, kind: 'pct' },
    { prop: 'extentManagement', label: '区管理', width: 110 },
    { prop: 'segmentManagement', label: '段空间管理', width: 110 },
    { prop: 'logging', label: '日志', width: 100 }
  ]
}

const cols = computed(() => COLS[props.mode])

watch(
  () => [props.connId, props.database, props.mode] as const,
  () => void load(),
  { immediate: true }
)

async function load(): Promise<void> {
  if (!props.connId) return
  loading.value = true
  note.value = ''
  try {
    const list = await store.withSid(props.connId, async (sid) => {
      if (props.mode === 'user') return window.api.db.userRows(sid, props.database)
      if (props.mode === 'role') return window.api.db.roleRows(sid, props.database)
      if (props.mode === 'mongoUser') return window.api.db.mongoUsers(sid, props.database || 'admin')
      return window.api.db.tablespaceRows(sid, props.database)
    })
    rows.value = list as unknown as Record<string, unknown>[]
    // 读不到不等于空：三种情况都长这样，得说清楚是哪种，否则只能怀疑软件坏了
    if (!rows.value.length) {
      note.value =
        props.mode === 'tablespace'
          ? '没有读到表空间清单（可能当前账号没有 DBA_TABLESPACES 权限）'
          : props.mode === 'mongoUser'
            ? '这个库上没有账号（MongoDB 的账号属于某个库；admin 库能列出全部）'
            : `没有读到${label.value}清单（可能当前账号没有相应的数据字典权限）`
    }
    if (sel.value && !rows.value.some((r) => r.name === sel.value)) sel.value = ''
  } catch (err) {
    rows.value = []
    note.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

function pick(row: Record<string, unknown> | null): void {
  sel.value = String(row?.name ?? '')
}

function openForm(name?: string): void {
  store.openEditorTab({
    connId: props.connId,
    database: props.database,
    title: name
      ? `${label.value} ${name} · ${props.connName}`
      : `新建${label.value} · ${props.connName}`,
    editor: {
      form:
        props.mode === 'mongoUser'
          ? 'mongoUser'
          : props.mode === 'user'
            ? 'user'
            : props.mode === 'role'
              ? 'role'
              : 'tablespace',
      name
    }
  })
}

const edit = (): void => {
  if (sel.value) openForm(sel.value)
}
const create = (): void => openForm()

async function remove(): Promise<void> {
  const name = sel.value
  if (!name) return
  const risk =
    props.mode === 'tablespace'
      ? '表空间里的所有数据文件会一起删除，不可恢复。'
      : props.mode === 'mongoUser'
        ? '这个账号会被删除，它已有的角色授权一并消失（不影响库里的数据）。'
        : props.mode === 'user'
          ? '该用户下的所有对象（表 / 视图 / 索引）会一起删除，不可恢复。'
          : '该角色被授予的权限会一起消失。'
  try {
    await ElMessageBox.confirm(`确定删除${label.value}「${name}」？${risk}`, `删除${label.value}`, {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  try {
    await store.withSid(props.connId, async (sid) => {
      if (props.mode === 'mongoUser') {
        await window.api.db.mongoDropUser(sid, props.database || 'admin', name)
      } else if (props.mode === 'user') {
        await window.api.db.ddl(sid, { op: 'dropUser', database: props.database, name })
      } else if (props.mode === 'role') {
        await window.api.db.dropRole(sid, name)
      } else {
        await window.api.db.ddl(sid, {
          op: 'dropTablespace',
          database: props.database,
          name,
          includingContents: true
        })
      }
    })
    ElMessage.success(`已删除 ${name}`)
    sel.value = ''
    await load()
    store.bumpTree()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err))
  }
}

/** 角色列：`[{role, db}]` → `readWrite@nav_plan, dbAdmin@admin` */
function rolesText(v: unknown): string {
  if (!Array.isArray(v)) return ''
  return (v as Array<{ role?: string; db?: string }>)
    .map((r) => (r?.role ? `${r.role}@${r.db ?? ''}` : ''))
    .filter(Boolean)
    .join(', ')
}

/** 大小列：MB 直接显示，别给一串字节 */
function sizeText(v: unknown): string {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? `${n.toLocaleString()} MB` : ''
}
</script>

<template>
  <div class="mgr">
    <div class="bar">
      <button class="tbtn" type="button" :disabled="!sel" @click="edit">
        <el-icon><Edit /></el-icon>
        <span>设计{{ label }}</span>
      </button>
      <button class="tbtn" type="button" @click="create">
        <el-icon><Plus /></el-icon>
        <span>新建{{ label }}</span>
      </button>
      <button class="tbtn drop" type="button" :disabled="!sel" @click="remove">
        <el-icon><Delete /></el-icon>
        <span>删除{{ label }}</span>
      </button>
      <span class="sp" />
      <button class="tbtn" type="button" :disabled="loading" @click="load">
        <el-icon :class="{ 'thbd-spin': loading }"><Refresh /></el-icon>
        <span>刷新</span>
      </button>
    </div>

    <div v-if="note" class="note">{{ note }}</div>

    <el-table
      v-loading="loading"
      :data="rows"
      size="small"
      height="100%"
      border
      highlight-current-row
      class="grid"
      @current-change="pick"
      @row-dblclick="(r: Record<string, unknown>) => openForm(String(r.name))"
    >
      <el-table-column
        v-for="c in cols"
        :key="c.prop"
        :prop="c.prop"
        :label="c.label"
        :width="c.width"
        show-overflow-tooltip
      >
        <template #default="{ row }">
          <template v-if="c.kind === 'check'">
            <span class="chk" :class="{ on: row[c.prop] }">{{ row[c.prop] ? '✓' : '' }}</span>
          </template>
          <template v-else-if="c.kind === 'date'">{{ fmtDateTime(row[c.prop]) }}</template>
          <template v-else-if="c.kind === 'size'">{{ sizeText(row[c.prop]) }}</template>
          <template v-else-if="c.kind === 'pct'">
            {{ row[c.prop] === undefined ? '' : `${row[c.prop]} %` }}
          </template>
          <template v-else-if="c.kind === 'roles'">
            {{ rolesText(row[c.prop]) }}
          </template>
          <template v-else-if="c.kind === 'join'">
            {{ Array.isArray(row[c.prop]) ? (row[c.prop] as string[]).join(', ') : row[c.prop] ?? '' }}
          </template>
          <template v-else>{{ row[c.prop] ?? '' }}</template>
        </template>
      </el-table-column>
    </el-table>
  </div>
</template>

<style scoped>
.mgr {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-panel);
}
.bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.bar .sp {
  flex: 1;
}
.tbtn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-panel);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.tbtn:hover:not(:disabled) {
  border-color: var(--accent, #2563eb);
  color: var(--accent, #2563eb);
}
.tbtn:disabled {
  opacity: 0.45;
  cursor: default;
}
.tbtn.drop:hover:not(:disabled) {
  border-color: var(--danger, #e5484d);
  color: var(--danger, #e5484d);
}
.note {
  padding: 8px 12px;
  font-size: 12px;
  color: var(--text-faint);
  border-bottom: 1px solid var(--border);
}
.grid {
  flex: 1;
  min-height: 0;
}
.chk {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border: 1px solid var(--border);
  border-radius: 2px;
  font-size: 11px;
  line-height: 1;
  color: #fff;
}
.chk.on {
  border-color: var(--accent, #2563eb);
  background: var(--accent, #2563eb);
}
</style>
