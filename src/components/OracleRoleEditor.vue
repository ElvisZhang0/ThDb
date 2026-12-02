<script setup lang="ts">
/**
 * Oracle 角色属性编辑器 —— 照 Navicat 角色窗口的六页做：
 *   常规 / 成员属于 / 成员 / 服务器权限 / 权限 / SQL 预览。
 *
 * 为什么单独一个组件：RoleManager 是 PG / MySQL 那套（登录、复制、绕过 RLS 这些
 * PG 概念），Oracle 的角色只有「名字 + 验证方式」，真正的内容全在四张授权表里，
 * 硬塞进同一个表单会让两边都长出一堆 v-if。
 *
 * 保存方式和 Navicat 一致：所有改动拼成一串 GRANT / REVOKE，先在「SQL 预览」里
 * 看一眼，点保存才真正执行 —— 预览和执行走同一个 op，不会出现"看到一套、跑了另一套"。
 */
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { CirclePlus, Delete, DocumentChecked, Loading, Refresh } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import type { DdlOp, RoleDetail, RoleRow } from '../../electron/types'

const props = defineProps<{
  kind: string
  connId: string
  database?: string
  /** 进来落在哪个角色上 */
  pick?: string
  /** 进来就是新建 */
  create?: boolean
}>()

const emit = defineEmits<{ close: [] }>()

const store = useAppStore()

/* ------------------------------------------------------------------ 数据 */

const roles = ref<RoleRow[]>([])
const allRoles = ref<string[]>([])
const allUsers = ref<string[]>([])
const sysAll = ref<string[]>([])
const detail = ref<RoleDetail | null>(null)
const loading = ref(false)
const saving = ref(false)
const note = ref('')
const keyword = ref('')

/** 原角色名：空 = 新建 */
const original = ref<string | undefined>(props.create ? undefined : props.pick)
const name = ref(props.pick || '')
/** 验证方式：none = NOT IDENTIFIED（默认），password = IDENTIFIED BY 口令 */
const authMode = ref<'none' | 'password'>('none')
const password = ref('')

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return roles.value
  return roles.value.filter((r) => r.name.toLowerCase().includes(kw))
})

/* 四页的勾选状态。用 Record 而不是 Set：模板里 c.grant 直接可读，改起来也只是赋值 */
const roleChecks = ref<Record<string, { grant: boolean; admin: boolean }>>({})
const memberChecks = ref<Record<string, { grant: boolean; admin: boolean }>>({})
const sysChecks = ref<Record<string, { grant: boolean; admin: boolean }>>({})
const objRows = ref<
  { owner: string; object: string; privilege: string; grantable: boolean }[]
>([])

/** 新增对象权限时手填的三件套 */
const newObj = ref({ owner: '', object: '', privilege: 'SELECT', grantable: false })

function stripShell(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
    .replace(/^Error:\s*/, '')
}

/* ------------------------------------------------------------------ 读取 */

async function loadList(): Promise<void> {
  loading.value = true
  note.value = ''
  try {
    const connId = props.connId
    await store.withSid(connId, async (sid) => {
      const [rs, rn, us, sp] = await Promise.all([
        window.api.db.roleRows(sid, props.database),
        window.api.db.roleNames(sid, props.database),
        window.api.db.users(sid, props.database),
        window.api.db.systemPrivileges(sid)
      ])
      roles.value = rs
      allRoles.value = rn.filter(Boolean).sort((a, b) => a.localeCompare(b))
      allUsers.value = us.filter(Boolean).sort((a, b) => a.localeCompare(b))
      sysAll.value = sp
    })
    if (!sysAll.value.length) note.value = '没读到系统权限清单（SYSTEM_PRIVILEGE_MAP），服务器权限页会是空的'
  } catch (err) {
    note.value = '读不到角色清单：' + stripShell(err)
  } finally {
    loading.value = false
  }
}

async function loadDetail(role: string): Promise<void> {
  const connId = props.connId
  try {
    const d = await store.withSid(connId, (sid) => window.api.db.roleInfo(sid, role))
    detail.value = d
    const rc: Record<string, { grant: boolean; admin: boolean }> = {}
    for (const r of allRoles.value) rc[r] = { grant: false, admin: false }
    for (const r of d.roles) rc[r.name] = { grant: true, admin: r.admin }
    roleChecks.value = rc

    const mc: Record<string, { grant: boolean; admin: boolean }> = {}
    // 成员可以是用户也可以是角色，两边名字合起来当作候选
    for (const n of [...allUsers.value, ...allRoles.value]) mc[n] = { grant: false, admin: false }
    for (const m of d.members) mc[m.name] = { grant: true, admin: m.admin }
    memberChecks.value = mc

    const sc: Record<string, { grant: boolean; admin: boolean }> = {}
    for (const p of sysAll.value) sc[p] = { grant: false, admin: false }
    for (const p of d.sysPrivs) sc[p.name] = { grant: true, admin: p.admin }
    sysChecks.value = sc

    objRows.value = d.objPrivs.map((o) => ({ ...o }))
  } catch (err) {
    note.value = '读不到角色明细：' + stripShell(err)
  }
}

async function reload(pickName?: string): Promise<void> {
  await loadList()
  const target = pickName ?? original.value
  if (target && roles.value.some((r) => r.name === target)) {
    pick(target)
    return
  }
  // 新建态：不动右边的表单
  if (original.value !== undefined && !roles.value.some((r) => r.name === original.value)) {
    original.value = undefined
    detail.value = null
  }
}

onMounted(async () => {
  await loadList()
  if (props.create) {
    startNew()
    return
  }
  const target = props.pick && roles.value.some((r) => r.name === props.pick) ? props.pick : roles.value[0]?.name
  if (target) pick(target)
})

function pick(row: RoleRow | string): void {
  const rn = typeof row === 'string' ? row : row.name
  original.value = rn
  name.value = rn
  authMode.value = 'none'
  password.value = ''
  void loadDetail(rn)
}

function startNew(): void {
  original.value = undefined
  name.value = ''
  authMode.value = 'none'
  password.value = ''
  detail.value = null
  objRows.value = []
  roleChecks.value = {}
  memberChecks.value = {}
  sysChecks.value = {}
}

/* ------------------------------------------------------------------ 差异 */

function buildOp(): DdlOp {
  const n = name.value.trim()
  if (!n) throw new Error('角色名不能为空')

  // 只有选了口令验证才带 password：新建时不带 = NOT IDENTIFIED，编辑时不带 = 不碰口令
  const pwd = authMode.value === 'password' ? password.value : undefined

  const hadRoles = new Map((detail.value?.roles ?? []).map((r) => [r.name, r.admin]))
  const addRoles: { name: string; admin: boolean }[] = []
  const dropRoles: string[] = []
  for (const [rn, c] of Object.entries(roleChecks.value)) {
    const had = hadRoles.get(rn)
    if (c.grant) {
      // 原来没授过、或"管理选项"变了 → 重新 GRANT 一次（带/不带 admin option）
      if (had === undefined || had !== c.admin) addRoles.push({ name: rn, admin: c.admin })
    } else if (had !== undefined) {
      dropRoles.push(rn)
    }
  }

  const hadMembers = new Map((detail.value?.members ?? []).map((m) => [m.name, m.admin]))
  const addMembers: { name: string; admin: boolean }[] = []
  const dropMembers: string[] = []
  for (const [mn, c] of Object.entries(memberChecks.value)) {
    const had = hadMembers.get(mn)
    if (c.grant) {
      if (had === undefined || had !== c.admin) addMembers.push({ name: mn, admin: c.admin })
    } else if (had !== undefined) {
      dropMembers.push(mn)
    }
  }

  const hadSys = new Map((detail.value?.sysPrivs ?? []).map((p) => [p.name, p.admin]))
  const addSysPrivs: { name: string; admin: boolean }[] = []
  const dropSysPrivs: string[] = []
  for (const [pn, c] of Object.entries(sysChecks.value)) {
    const had = hadSys.get(pn)
    if (c.grant) {
      if (had === undefined || had !== c.admin) addSysPrivs.push({ name: pn, admin: c.admin })
    } else if (had !== undefined) {
      dropSysPrivs.push(pn)
    }
  }

  // 对象权限按 所有者.对象.权限 三件套比对
  const key = (o: { owner: string; object: string; privilege: string }): string =>
    `${o.owner}.${o.object}.${o.privilege}`.toUpperCase()
  const hadObj = new Map(
    (detail.value?.objPrivs ?? []).map((o) => [key(o), { obj: o, grantable: o.grantable }] as const)
  )
  const grantObjPrivs: { owner: string; object: string; privilege: string; grantable: boolean }[] = []
  const revokeObjPrivs: { owner: string; object: string; privilege: string }[] = []
  const nowObj = new Map(objRows.value.map((o) => [key(o), o]))
  for (const [k, o] of nowObj) {
    const had = hadObj.get(k)
    if (had === undefined || had.grantable !== o.grantable) {
      grantObjPrivs.push({ owner: o.owner, object: o.object, privilege: o.privilege, grantable: o.grantable })
    }
  }
  for (const [k, v] of hadObj) {
    if (!nowObj.has(k)) {
      revokeObjPrivs.push({ owner: v.obj.owner, object: v.obj.object, privilege: v.obj.privilege })
    }
  }

  return {
    op: 'oracleRole',
    original: original.value,
    name: n,
    password: pwd,
    addRoles,
    dropRoles,
    addMembers,
    dropMembers,
    addSysPrivs,
    dropSysPrivs,
    grantObjPrivs,
    revokeObjPrivs
  }
}

/* ------------------------------------------------------------------ 预览 / 保存 */

type Tab = 'general' | 'belongs' | 'members' | 'sys' | 'obj' | 'sql'
const tab = ref<Tab>('general')
const preview = ref<{ sql: string[]; error?: string }>({ sql: [] })

async function refreshPreview(): Promise<void> {
  try {
    preview.value = await store.withSid(props.connId, (sid) =>
      window.api.db.ddlPreview(sid, buildOp())
    )
  } catch (err) {
    preview.value = { sql: [], error: stripShell(err) }
  }
}

function goTab(t: Tab): void {
  tab.value = t
  if (t === 'sql') void refreshPreview()
}

async function save(): Promise<void> {
  let op: DdlOp
  try {
    op = buildOp()
  } catch (err) {
    ElMessage.warning(stripShell(err))
    return
  }
  saving.value = true
  try {
    await store.withSid(props.connId, (sid) => window.api.db.ddl(sid, op))
    ElMessage.success(original.value === undefined ? `已创建角色 ${name.value}` : '角色已保存')
    original.value = name.value.trim()
    password.value = ''
    await reload(original.value)
  } catch (err) {
    ElMessage.error(stripShell(err))
  } finally {
    saving.value = false
  }
}

async function remove(): Promise<void> {
  const n = original.value
  if (!n) return
  try {
    await ElMessageBox.confirm(`确定删除角色「${n}」？它被授予的权限会一起消失。`, '删除角色', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  try {
    await store.withSid(props.connId, (sid) => window.api.db.dropRole(sid, n))
    ElMessage.success(`已删除 ${n}`)
    original.value = undefined
    detail.value = null
    await reload()
  } catch (err) {
    ElMessage.error(stripShell(err))
  }
}

async function copySql(): Promise<void> {
  const text = preview.value.sql.join(';\n') + ';'
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success('语句已复制')
  } catch {
    ElMessage.warning('复制失败，请手动选中')
  }
}

/* ------------------------------------------------------------------ 过滤器 */

const fRole = ref('')
const fMember = ref('')
const fSys = ref('')

function matchRole(r: string): boolean {
  const kw = fRole.value.trim().toLowerCase()
  return !kw || r.toLowerCase().includes(kw)
}
function matchMember(r: string): boolean {
  const kw = fMember.value.trim().toLowerCase()
  return !kw || r.toLowerCase().includes(kw)
}
function matchSys(r: string): boolean {
  const kw = fSys.value.trim().toLowerCase()
  return !kw || r.toLowerCase().includes(kw)
}

function addObjRow(): void {
  const o = newObj.value
  if (!o.owner.trim() || !o.object.trim()) {
    ElMessage.warning('模式名和对象名都要填')
    return
  }
  objRows.value.push({
    owner: o.owner.trim(),
    object: o.object.trim(),
    privilege: o.privilege,
    grantable: o.grantable
  })
  newObj.value = { owner: '', object: '', privilege: 'SELECT', grantable: false }
}

const OBJ_PRIVS = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'ALTER',
  'EXECUTE',
  'REFERENCES',
  'INDEX',
  'READ',
  'DEBUG',
  'FLASHBACK'
]
</script>

<template>
  <EditorFrame @close="emit('close')">
    <template #bar>
      <div class="tb">
        <button class="tbtn save" :disabled="saving" title="执行这些 GRANT / REVOKE" @click="save">
          <el-icon :class="{ 'thbd-spin': saving }"><Loading v-if="saving" /><DocumentChecked v-else /></el-icon>
          <span>{{ saving ? '保存中…' : '保存' }}</span>
        </button>
        <button class="tbtn add" title="新建一个角色" @click="startNew">
          <el-icon><CirclePlus /></el-icon><span>新建角色</span>
        </button>
        <button class="tbtn drop" :disabled="!original" @click="remove">
          <el-icon><Delete /></el-icon><span>删除</span>
        </button>
        <span class="sp" />
        <input v-model="keyword" class="q" placeholder="筛选角色" spellcheck="false" />
        <button class="tbtn" title="重新读取角色清单" @click="reload()">
          <el-icon :class="{ spin: loading }"><Refresh /></el-icon>
        </button>
      </div>
    </template>

    <div class="or-body">
      <!-- 左：角色清单（名称 / 验证） -->
      <div class="or-list">
        <div class="or-head">
          <span class="c-nm">名称</span>
          <span class="c-auth">验证</span>
        </div>
        <div class="or-rows">
          <div
            v-for="r in filtered"
            :key="r.name"
            class="or-row"
            :class="{ sel: r.name === original }"
            @click="pick(r)"
          >
            <span class="c-nm" :title="r.name">{{ r.name }}</span>
            <span class="c-auth">{{ r.authentication }}</span>
          </div>
        </div>
        <div v-if="!loading && !filtered.length" class="or-none">
          {{ keyword ? '没有匹配的角色' : '这个库读不到角色清单' }}
        </div>
      </div>

      <!-- 右：六个页签 -->
      <div class="or-panel">
        <div class="nv-tabs">
          <button class="nv-tab" :class="{ on: tab === 'general' }" @click="goTab('general')">常规</button>
          <button class="nv-tab" :class="{ on: tab === 'belongs' }" @click="goTab('belongs')">成员属于</button>
          <button class="nv-tab" :class="{ on: tab === 'members' }" @click="goTab('members')">成员</button>
          <button class="nv-tab" :class="{ on: tab === 'sys' }" @click="goTab('sys')">服务器权限</button>
          <button class="nv-tab" :class="{ on: tab === 'obj' }" @click="goTab('obj')">权限</button>
          <button class="nv-tab" :class="{ on: tab === 'sql' }" @click="goTab('sql')">SQL 预览</button>
        </div>

        <!-- 常规 -->
        <div v-if="tab === 'general'" class="frm">
          <label class="frow">
            <span class="flbl">角色名称</span>
            <input
              v-model="name"
              class="fin"
              :disabled="original !== undefined"
              spellcheck="false"
              placeholder="例如 R_LANDVIEW"
            />
          </label>
          <p v-if="original" class="hint">Oracle 没有 ALTER ROLE … RENAME，角色建完不能改名</p>

          <label class="frow">
            <span class="flbl">验证</span>
            <select v-model="authMode" class="fin sel">
              <option value="none">NOT IDENTIFIED</option>
              <option value="password">口令验证</option>
            </select>
          </label>
          <label v-if="authMode === 'password'" class="frow">
            <span class="flbl">密码</span>
            <input v-model="password" class="fin" type="password" autocomplete="new-password" />
          </label>
          <p class="hint">
            验证方式填口令后，必须先用 SET ROLE 并提供口令才能启用这个角色的权限；
            留空（NOT IDENTIFIED）就是授了即生效
          </p>

          <p v-if="detail?.authentication" class="hint">
            当前验证方式：{{ detail.authentication }}
          </p>
          <p v-if="note" class="hint warn">{{ note }}</p>
        </div>

        <!-- 成员属于：这个角色本身属于哪些角色 -->
        <div v-else-if="tab === 'belongs'" class="tbl-pane">
          <div class="fbar">
            <input v-model="fRole" class="fq" placeholder="筛选角色" spellcheck="false" />
            <span class="fcnt">{{ Object.values(roleChecks).filter((c) => c.grant).length }} 个已授予</span>
          </div>
          <div class="grid">
            <div class="grid-head g3">
              <span>角色名称</span><span>授予</span><span>管理选项</span>
            </div>
            <div class="grid-rows">
              <div v-for="r in allRoles.filter(matchRole)" :key="r" class="grid-row g3">
                <span class="ell" :title="r">{{ r }}</span>
                <span class="c">
                  <input
                    type="checkbox"
                    :checked="roleChecks[r]?.grant"
                    @change="roleChecks[r] = { grant: ($event.target as HTMLInputElement).checked, admin: roleChecks[r]?.admin ?? false }"
                  />
                </span>
                <span class="c">
                  <input
                    type="checkbox"
                    :disabled="!roleChecks[r]?.grant"
                    :checked="roleChecks[r]?.admin"
                    @change="roleChecks[r] = { grant: roleChecks[r]?.grant ?? false, admin: ($event.target as HTMLInputElement).checked }"
                  />
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 成员：谁拥有这个角色 -->
        <div v-else-if="tab === 'members'" class="tbl-pane">
          <div class="fbar">
            <input v-model="fMember" class="fq" placeholder="筛选用户 / 角色" spellcheck="false" />
            <span class="fcnt">{{ Object.values(memberChecks).filter((c) => c.grant).length }} 个成员</span>
          </div>
          <div class="grid">
            <div class="grid-head g3">
              <span>成员</span><span>授予</span><span>管理选项</span>
            </div>
            <div class="grid-rows">
              <div
                v-for="m in [...allUsers, ...allRoles].filter(matchMember)"
                :key="m"
                class="grid-row g3"
              >
                <span class="ell" :title="m">{{ m }}</span>
                <span class="c">
                  <input
                    type="checkbox"
                    :checked="memberChecks[m]?.grant"
                    @change="memberChecks[m] = { grant: ($event.target as HTMLInputElement).checked, admin: memberChecks[m]?.admin ?? false }"
                  />
                </span>
                <span class="c">
                  <input
                    type="checkbox"
                    :disabled="!memberChecks[m]?.grant"
                    :checked="memberChecks[m]?.admin"
                    @change="memberChecks[m] = { grant: memberChecks[m]?.grant ?? false, admin: ($event.target as HTMLInputElement).checked }"
                  />
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 服务器权限 -->
        <div v-else-if="tab === 'sys'" class="tbl-pane">
          <div class="fbar">
            <input v-model="fSys" class="fq" placeholder="筛选权限名（如 CREATE TABLE）" spellcheck="false" />
            <span class="fcnt">{{ Object.values(sysChecks).filter((c) => c.grant).length }} 个已授予</span>
          </div>
          <div class="grid">
            <div class="grid-head g3">
              <span>权限</span><span>授予</span><span>管理选项</span>
            </div>
            <div class="grid-rows">
              <div v-for="p in sysAll.filter(matchSys)" :key="p" class="grid-row g3">
                <span class="ell" :title="p">{{ p }}</span>
                <span class="c">
                  <input
                    type="checkbox"
                    :checked="sysChecks[p]?.grant"
                    @change="sysChecks[p] = { grant: ($event.target as HTMLInputElement).checked, admin: sysChecks[p]?.admin ?? false }"
                  />
                </span>
                <span class="c">
                  <input
                    type="checkbox"
                    :disabled="!sysChecks[p]?.grant"
                    :checked="sysChecks[p]?.admin"
                    @change="sysChecks[p] = { grant: sysChecks[p]?.grant ?? false, admin: ($event.target as HTMLInputElement).checked }"
                  />
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 对象权限 -->
        <div v-else-if="tab === 'obj'" class="tbl-pane">
          <div class="fbar">
            <input v-model="newObj.owner" class="fq sm" placeholder="模式" spellcheck="false" />
            <input v-model="newObj.object" class="fq sm" placeholder="对象名" spellcheck="false" />
            <select v-model="newObj.privilege" class="fq sm sel">
              <option v-for="p in OBJ_PRIVS" :key="p" :value="p">{{ p }}</option>
            </select>
            <label class="chk"><input v-model="newObj.grantable" type="checkbox" /><span>可转授</span></label>
            <button class="tbtn" type="button" @click="addObjRow">
              <el-icon><CirclePlus /></el-icon><span>添加权限</span>
            </button>
          </div>
          <div class="grid">
            <div class="grid-head g4">
              <span>模式</span><span>名称</span><span>权限</span><span>可转授</span>
            </div>
            <div class="grid-rows">
              <div v-for="(o, i) in objRows" :key="`${o.owner}.${o.object}.${o.privilege}`" class="grid-row g4">
                <span class="ell" :title="o.owner">{{ o.owner }}</span>
                <span class="ell" :title="o.object">{{ o.object }}</span>
                <span>{{ o.privilege }}</span>
                <span class="c">
                  <input v-model="o.grantable" type="checkbox" />
                  <button class="x" type="button" title="移除这一行" @click="objRows.splice(i, 1)">×</button>
                </span>
              </div>
            </div>
            <div v-if="!objRows.length" class="grid-none">这个角色还没有对象级权限</div>
          </div>
        </div>

        <!-- SQL 预览 -->
        <div v-else class="pane">
          <div class="pbar">
            <span class="pt">{{ preview.error ? '无法生成语句' : `${preview.sql.length} 条语句` }}</span>
            <button class="tbtn" type="button" :disabled="!preview.sql.length" @click="copySql">
              复制
            </button>
          </div>
          <p v-if="preview.error" class="hint warn">{{ preview.error }}</p>
          <pre v-else class="sql">{{ preview.sql.join(';\n') }};</pre>
        </div>
      </div>
    </div>
  </EditorFrame>
</template>

<style scoped>
.or-body {
  display: flex;
  height: 100%;
  min-height: 0;
}

/* 左清单 */
.or-list {
  flex: 0 0 260px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--border);
  background: var(--bg-panel);
}
.or-head,
.or-row {
  display: grid;
  grid-template-columns: 1fr 96px;
  gap: 8px;
  padding: 0 10px;
  align-items: center;
  height: 26px;
  font-size: 12px;
}
.or-head {
  color: var(--text-dim);
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.or-rows {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.or-row {
  cursor: default;
  color: var(--text);
}
.or-row:hover {
  background: var(--bg-hover);
}
.or-row.sel {
  background: var(--bg-active);
}
.or-row .c-auth,
.or-head .c-auth {
  color: var(--text-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.or-none {
  padding: 12px 10px;
  color: var(--text-dim);
  font-size: 12px;
}

/* 右面板 */
.or-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
/* 面板自身没有内边距，页签条不要再往外顶 */
.or-panel > .nv-tabs {
  margin: 0 0 10px;
}

/* 常规页 */
.frm {
  padding: 16px 18px;
  overflow: auto;
}
.frow {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.flbl {
  flex: 0 0 84px;
  color: var(--text-dim);
  font-size: 12px;
  text-align: right;
}
.fin {
  flex: 0 0 280px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--field-bg);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
}
.fin:disabled {
  opacity: 0.6;
}
.fin.sel {
  cursor: pointer;
}
.hint {
  margin: 2px 0 10px 94px;
  max-width: 620px;
  color: var(--text-dim);
  font-size: 12px;
  line-height: 1.6;
}
.hint.warn {
  color: #d9a13b;
}

/* 勾选表格 */
.tbl-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.fbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-soft);
  flex: 0 0 auto;
}
.fq {
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--field-bg);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
}
.fq.sm {
  flex: 0 0 120px;
}
.fq.sel {
  cursor: pointer;
}
.fcnt {
  margin-left: auto;
  color: var(--text-dim);
  font-size: 12px;
}
.chk {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--text-dim);
  font-size: 12px;
}
.grid {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.grid-head,
.grid-row {
  display: grid;
  gap: 8px;
  padding: 0 10px;
  align-items: center;
  height: 26px;
  font-size: 12px;
}
.grid-head {
  color: var(--text-dim);
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}
.grid-rows {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.grid-row:hover {
  background: var(--bg-hover);
}
.grid-row .c,
.grid-head .c {
  text-align: center;
}
.grid-head.g3,
.grid-row.g3 {
  grid-template-columns: 1fr 72px 88px;
}
.grid-head.g4,
.grid-row.g4 {
  grid-template-columns: 140px 1fr 110px 100px;
}
.ell {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grid-none {
  padding: 14px 10px;
  color: var(--text-dim);
  font-size: 12px;
}
.x {
  margin-left: 6px;
  border: 0;
  background: transparent;
  color: var(--text-dim);
  font-size: 14px;
  cursor: pointer;
}
.x:hover {
  color: #e06c75;
}

/* SQL 预览 */
.pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 10px 12px;
  gap: 8px;
}
.pbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}
.pt {
  color: var(--text-dim);
  font-size: 12px;
}
.sql {
  flex: 1;
  min-height: 0;
  overflow: auto;
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--field-bg);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-all;
}
.sp {
  flex: 1;
}
.q {
  width: 150px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--field-bg);
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
}
.spin {
  animation: thbd-spin 0.9s linear infinite;
}
</style>
