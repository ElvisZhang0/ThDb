<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { DocumentChecked, Loading, Plus, Delete } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import { toPlain } from '../utils/ipc'
import type { MongoCollectionGrant, MongoUserInfo } from '../../electron/types'

/**
 * MongoDB 账号表单（新建 / 编辑）。
 *
 * 和关系库的 UserDialog 分开写：MongoDB 的账号是**库级**对象，属性只有
 * 「名字 + 口令 + 一组 { 角色, 授权库 }」三样，没有主机、表空间、概要文件那些东西。
 * 但交互刻意保持一致：顶部一个保存按钮、下面按「常规 / 角色」分页、
 * 最后给一页"等价命令"，和别的对象表单是同一套操作习惯。
 */
const props = defineProps<{
  connId: string
  /** 账号所在的库（新建时的认证库） */
  database?: string
  /** 有值 = 编辑这个账号 */
  editing?: string
}>()

const emit = defineEmits<{ close: [] }>()

const store = useAppStore()

type Tab = 'general' | 'roles' | 'grants' | 'cmd'
const tab = ref<Tab>('general')

/** 集合级权限：每行最后会变成一个自定义角色挂到用户身上 */
const grants = ref<MongoCollectionGrant[]>([])
/** 被删掉的行：保存时要 dropRole，不然旧权限还留着 */
const removedGrants = ref<MongoCollectionGrant[]>([])

const saving = ref(false)
const loading = ref(false)
const err = ref('')

const databases = ref<string[]>([])
/** 这个库上已有的账号（编辑时用来回填角色；顺便给"已存在"提示） */
const names = ref<string[]>([])

const form = reactive({
  name: props.editing ?? '',
  password: '',
  database: props.database || 'admin',
  roles: [] as Array<{ role: string; db: string }>
})

const isEdit = computed(() => !!props.editing)

/**
 * 常用内建角色。
 *
 * 只列官方的几个大类，用户照样能自己敲 —— MongoDB 的角色是"内建 + 自定义"，
 * 下拉里塞满一整份清单反而更难找。
 */
const BUILTIN_ROLES = [
  'read',
  'readWrite',
  'dbAdmin',
  'dbOwner',
  'userAdmin',
  'clusterAdmin',
  'clusterManager',
  'clusterMonitor',
  'hostManager',
  'backup',
  'restore',
  'root'
]

/** 等价命令：和关系库的「SQL 预览」一页同一个位置，作用也一样 */
const cmd = computed(() => {
  const roles = form.roles.map((r) => `{ role: "${r.role}", db: "${r.db}" }`).join(', ')
  const db = JSON.stringify(form.database || 'admin')
  if (!isEdit.value) {
    return (
      `db.getSiblingDB(${db}).createUser({\n` +
      `  user: ${JSON.stringify(form.name || 'name')},\n` +
      `  pwd: ${form.password ? '"••••••"' : 'null'},\n` +
      `  roles: [${roles}]\n` +
      `})`
    )
  }
  const bits = [
    form.password ? `pwd: "••••••"` : '',
    `roles: [${roles}]`
  ].filter(Boolean)
  return `db.getSiblingDB(${db}).updateUser(${JSON.stringify(form.name)},\n  { ${bits.join(', ')} })`
})

async function loadContext(): Promise<void> {
  loading.value = true
  err.value = ''
  try {
    await store.withSid(props.connId, async (sid) => {
      databases.value = await window.api.db.databases(sid)
      const list = await window.api.db.mongoUsers(sid, form.database || 'admin')
      names.value = list.map((u) => u.name)
      if (props.editing) {
        const hit: MongoUserInfo | undefined = list.find((u) => u.name === props.editing)
        if (hit) {
          form.roles = hit.roles.map((r) => ({ ...r }))
          form.database = hit.database
          grants.value = await window.api.db.mongoCollectionGrants(sid, form.database, props.editing!)
        } else {
          err.value = `在 ${form.database} 上没找到账号 ${props.editing}；如果它建在别的库上，请从那个库的用户列表进入`
        }
      }
    })
  } catch (e) {
    err.value = (e as Error).message
  } finally {
    loading.value = false
  }
}

function addRole(): void {
  // 默认给最小可用的 readWrite@当前库 —— 空行点保存会静默跳过，看着像没生效
  form.roles.push({ role: 'readWrite', db: form.database || 'admin' })
}

function removeRole(i: number): void {
  form.roles.splice(i, 1)
}

function addGrant(): void {
  grants.value.push({ database: form.database, collection: '', level: 'read' })
}

function removeGrant(i: number): void {
  removedGrants.value.push({ ...grants.value[i] })
  grants.value.splice(i, 1)
}

/** 角色名后缀跟驱动里的 grantRoleName 保持一致，用来替换掉旧的 thdb_ 角色 */
function grantSuffix(user: string): string {
  return `_${user.replace(/[^A-Za-z0-9_.-]/g, '_')}`
}

async function submit(): Promise<void> {
  const name = form.name.trim()
  if (!name) {
    ElMessage.warning('用户名不能为空')
    tab.value = 'general'
    return
  }
  if (!isEdit.value && !form.password) {
    ElMessage.warning('新建账号必须给一个密码')
    tab.value = 'general'
    return
  }
  if (!isEdit.value && names.value.includes(name)) {
    ElMessage.warning(`${form.database} 上已经有叫 ${name} 的账号了`)
    tab.value = 'general'
    return
  }
  saving.value = true
  try {
    /*
     * 集合级权限要先落成自定义角色，再把角色名塞进用户的 roles。
     * MongoDB 的 updateUser 是整体替换角色清单，所以旧的 thdb_ 角色必须先剔掉，
     * 否则改名 / 删行之后旧权限还挂在账号上。
     */
    const grantRoles: Array<{ role: string; db: string }> = []
    await store.withSid(props.connId, async (sid) => {
      for (const g of removedGrants.value) {
        await window.api.db.mongoDropCollectionGrant(sid, form.database, name, toPlain(g))
      }
      for (const g of grants.value) {
        if (!g.database.trim()) continue
        const role = await window.api.db.mongoSaveCollectionGrant(sid, form.database, name, toPlain(g))
        grantRoles.push({ role, db: form.database })
      }
    })
    const suffix = grantSuffix(name)
    const roles = [
      ...form.roles.filter((r) => r.role.trim() && !(r.role.startsWith('thdb_') && r.role.endsWith(suffix))),
      ...grantRoles
    ]

    /*
     * 过一遍 toPlain：form 是 reactive，roles 里每一项都是 Proxy，
     * 直接过 IPC 会抛 "An object could not be cloned."（见 utils/ipc.ts）。
     */
    const payload = toPlain({
      database: form.database,
      name,
      password: form.password || undefined,
      roles,
      original: props.editing
    })
    await store.withSid(props.connId, (sid) => window.api.db.mongoSaveUser(sid, payload))
    ElMessage.success(isEdit.value ? '账号已保存' : `账号 ${name} 已创建`)
    emit('close')
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    saving.value = false
  }
}

onMounted(() => void loadContext())
</script>

<template>
  <EditorFrame @close="emit('close')">
    <template #bar>
      <div class="tb">
        <button class="tbtn save" :disabled="saving" title="执行这条命令" @click="submit">
          <el-icon :class="{ 'thbd-spin': saving }">
            <Loading v-if="saving" />
            <DocumentChecked v-else />
          </el-icon>
          <span>{{ saving ? '保存中…' : isEdit ? '保存' : '创建' }}</span>
        </button>
      </div>
    </template>

    <div class="nv-tabs">
      <button class="nv-tab" :class="{ on: tab === 'general' }" @click="tab = 'general'">常规</button>
      <button class="nv-tab" :class="{ on: tab === 'roles' }" @click="tab = 'roles'">角色</button>
      <button class="nv-tab" :class="{ on: tab === 'grants' }" @click="tab = 'grants'">集合权限</button>
      <button class="nv-tab" :class="{ on: tab === 'cmd' }" @click="tab = 'cmd'">命令预览</button>
    </div>

    <div v-if="loading" class="pane-loading">正在读取账号与库清单…</div>
    <div v-else-if="err" class="err">{{ err }}</div>

    <template v-else>
      <el-form v-show="tab === 'general'" label-width="96px" class="uform">
        <el-form-item label="用户名" required>
          <el-input
            v-model="form.name"
            :disabled="isEdit"
            placeholder="例如 landrevive"
            maxlength="64"
            autofocus
            @keyup.enter="submit"
          />
          <p v-if="isEdit" class="hint">
            MongoDB 的账号不能改名：要换名字请新建一个，再把旧的删掉
          </p>
        </el-form-item>

        <el-form-item :label="isEdit ? '新密码' : '密码'" :required="!isEdit">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            :placeholder="isEdit ? '留空 = 不改口令' : '登录口令'"
            @keyup.enter="submit"
          />
          <p v-if="isEdit" class="hint">口令不回读，留空表示保持原样</p>
        </el-form-item>

        <el-form-item label="认证库">
          <el-select v-model="form.database" :disabled="isEdit" filterable allow-create>
            <el-option v-for="d in databases" :key="d" :label="d" :value="d" />
          </el-select>
          <p class="hint">
            账号属于某个库（<code>db.createUser</code>）。建在 admin 上时可以在任意库上认证；
            建在业务库上则只在那一个库里存在
          </p>
        </el-form-item>
      </el-form>

      <div v-show="tab === 'roles'" class="roles">
        <p class="hint lead">
          角色决定这个账号能做什么。每一项是「角色 + 授权库」——
          <code>readWrite@nav_plan</code> 表示对 nav_plan 库可读可写。
        </p>
        <div class="rows">
          <div v-for="(r, i) in form.roles" :key="i" class="row">
            <el-select v-model="r.role" filterable allow-create default-first-option class="role">
              <el-option v-for="x in BUILTIN_ROLES" :key="x" :label="x" :value="x" />
            </el-select>
            <span class="at">@</span>
            <el-select v-model="r.db" filterable allow-create default-first-option class="db">
              <el-option v-for="d in databases" :key="d" :label="d" :value="d" />
            </el-select>
            <button class="tbtn" type="button" title="移除这一项" @click="removeRole(i)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <div v-if="!form.roles.length" class="empty">还没有角色：这个账号能登录，但什么都读不到</div>
        </div>
        <button class="tbtn" type="button" @click="addRole">
          <el-icon><Plus /></el-icon>
          <span>添加角色</span>
        </button>
      </div>

      <div v-show="tab === 'grants'" class="roles">
        <p class="hint lead">
          MongoDB 的库级角色管不到单张集合。这里每一行会生成一个自定义角色，
          精确到「哪个库 / 哪个集合 / 读还是读写」，保存时自动授权给这个账号。
        </p>
        <div class="rows">
          <div v-for="(g, i) in grants" :key="i" class="row grant-row">
            <el-select v-model="g.database" filterable allow-create default-first-option class="db">
              <el-option v-for="d in databases" :key="d" :label="d" :value="d" />
            </el-select>
            <span class="at">/</span>
            <el-input v-model="g.collection" class="coll" placeholder="集合名（留空=整库）" />
            <el-select v-model="g.level" class="level">
              <el-option label="只读" value="read" />
              <el-option label="读写" value="readWrite" />
            </el-select>
            <button class="tbtn" type="button" title="移除这一项" @click="removeGrant(i)">
              <el-icon><Delete /></el-icon>
            </button>
          </div>
          <div v-if="!grants.length" class="empty">还没有集合级权限</div>
        </div>
        <button class="tbtn" type="button" @click="addGrant">
          <el-icon><Plus /></el-icon>
          <span>添加集合权限</span>
        </button>
      </div>

      <div v-show="tab === 'cmd'" class="cmdwrap">
        <pre class="cmd">{{ cmd }}</pre>
        <p class="hint">
          MongoDB 没有 SQL，这里给的是等价的 shell 命令 —— 想搬去 mongosh 里跑，直接复制即可
        </p>
      </div>
    </template>
  </EditorFrame>
</template>

<style scoped>
.tb {
  display: flex;
  align-items: center;
  gap: 6px;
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
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.tbtn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.tbtn.save {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.tbtn:disabled {
  opacity: 0.5;
  cursor: default;
}
.pane-loading {
  padding: 24px 4px;
  color: var(--text-faint);
  font-size: 12px;
}
.err {
  margin: 4px 4px 12px;
  padding: 10px 12px;
  border: 1px solid var(--danger, #e5484d);
  border-radius: 6px;
  color: var(--danger, #e5484d);
  font-size: 12px;
  white-space: pre-wrap;
}
.uform {
  max-width: 620px;
}
.hint {
  margin: 4px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-faint);
}
.hint code {
  padding: 0 3px;
  border-radius: 3px;
  background: var(--bg-sub, rgba(0, 0, 0, 0.05));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.roles {
  max-width: 720px;
}
.hint.lead {
  margin-bottom: 10px;
}
.rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 10px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.row .role {
  width: 240px;
}
.row .db {
  width: 220px;
}
.row .at {
  color: var(--text-faint);
  font-size: 12px;
}
.grant-row .db {
  width: 150px;
}
.grant-row .coll {
  width: 200px;
}
.grant-row .level {
  width: 110px;
}
.empty {
  padding: 12px;
  border: 1px dashed var(--border);
  border-radius: 6px;
  color: var(--text-faint);
  font-size: 12px;
}
.cmdwrap {
  max-width: 760px;
}
.cmd {
  margin: 0 0 8px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-sub, rgba(0, 0, 0, 0.03));
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
}
</style>
