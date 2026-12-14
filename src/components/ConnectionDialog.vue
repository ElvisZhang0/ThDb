<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Connection,
  DocumentChecked,
  Link,
  Loading
} from '@element-plus/icons-vue'
import type { ConnectionConfig, DbKind } from '../../electron/types'
import { DEFAULT_PORT, KIND_LABEL } from '../../electron/types'
import { isMysqlLike } from '../../electron/types'
import { useAppStore } from '../stores/app'
import { toPlain } from '../utils/ipc'
import DbBrand from './DbBrand.vue'
import EditorFrame from './EditorFrame.vue'

/**
 * 新建 / 编辑连接 —— 和库 / 表 / 用户那些一样开成右侧标签页。
 *
 * 传 `connId` = 编辑那条连接（每次挂载从 store 现取，草稿改的是本地副本）；
 * 不传 = 新建，表单从 `store.blankConnection()` 起。
 * 保存成功后只发 `saved`，关标签由外面做（和别的编辑器一致）。
 *
 * 表单结构对齐 Navicat 17 的「新建连接 (PostgreSQL)」：
 * 常规 / 高级 / 数据库 / SSL / SSH / HTTP / 备注 七个页签。
 */
const props = defineProps<{ connId?: string }>()
const emit = defineEmits<{
  close: []
  saved: [cfg: ConnectionConfig]
}>()

const store = useAppStore()

/** 编辑的那条连接：从 store 现取一份浅拷贝，改表单不碰真配置 */
function initialCfg(): ConnectionConfig | null {
  const id = props.connId
  if (!id) return null
  const src = store.config.connections.find((c) => c.id === id)
  return src ? { ...src } : null
}

const KINDS: DbKind[] = [
  'postgres',
  'mysql',
  'mariadb',
  'kingbase',
  'dm',
  'mssql',
  'oracle',
  'redis',
  'mongodb',
  'elasticsearch'
]
/** 九个按钮挤在一排，用大家平时叫的简称；完整名字留在 title 上 */
const KIND_SHORT: Record<DbKind, string> = {
  postgres: 'PG',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  kingbase: '金仓',
  dm: '达梦',
  mssql: 'SQLServer',
  oracle: 'Oracle',
  redis: 'Redis',
  mongodb: 'MongoDB',
  elasticsearch: 'ES'
}

type Tab = 'general' | 'advanced' | 'database' | 'ssl' | 'ssh' | 'http' | 'note'
const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'general', label: '常规' },
  { key: 'advanced', label: '高级' },
  { key: 'database', label: '数据库' },
  { key: 'ssl', label: 'SSL' },
  { key: 'ssh', label: 'SSH' },
  { key: 'http', label: 'HTTP' },
  { key: 'note', label: '备注' }
]
/**
 * 各数据库的页签集合跟 Navicat 一样不一样：
 *   PG / 金仓 / MySQL / MariaDB  常规 高级 数据库 SSL SSH HTTP 备注
 *   Redis                        常规 高级 数据库 SSL SSH 备注       （无 HTTP）
 *   MongoDB                      常规 高级 SSL SSH 备注             （无 SQL 库概念、无 HTTP）
 *   Oracle/SQL Server            常规 高级 数据库 SSH 备注            （无 SSL / HTTP）
 *   达梦                          常规 高级 SSH 备注                  （无 数据库 / SSL / HTTP）
 */
const TAB_SETS: Record<DbKind, Tab[]> = {
  postgres: ['general', 'advanced', 'database', 'ssl', 'ssh', 'http', 'note'],
  kingbase: ['general', 'advanced', 'database', 'ssl', 'ssh', 'http', 'note'],
  mysql: ['general', 'advanced', 'database', 'ssl', 'ssh', 'http', 'note'],
  // MariaDB 与 MySQL 的握手、字符集、SSL 参数完全一致，页签照搬
  mariadb: ['general', 'advanced', 'database', 'ssl', 'ssh', 'http', 'note'],
  redis: ['general', 'advanced', 'database', 'ssl', 'ssh', 'note'],
  oracle: ['general', 'advanced', 'database', 'ssh', 'note'],
  mssql: ['general', 'advanced', 'database', 'ssh', 'note'],
  dm: ['general', 'advanced', 'ssh', 'note'],
  mongodb: ['general', 'advanced', 'ssl', 'ssh', 'note'],
  // ES 集群常见内网自签 HTTPS + SSH 隧道，但没有 SQL「数据库」这层
  elasticsearch: ['general', 'advanced', 'ssl', 'ssh', 'note']
}
/** 只显示当前库支持的页签；顺序跟 TABS 一致 */
const tabs = computed(() => TABS.filter((t) => TAB_SETS[form.kind].includes(t.key)))

type HttpTab = 'auth' | 'proxy'

const form = reactive<ConnectionConfig>(store.blankConnection())
const tab = ref<Tab>('general')
const httpTab = ref<HttpTab>('auth')
const testing = ref(false)
const saving = ref(false)
const testOk = ref('')
const testFail = ref('')
/** 数据库页：勾选要删的行（按行号存，增删后清掉） */
const dbChecked = reactive<Record<number, boolean>>({})
const urlOpen = ref(false)

/**
 * 从树上带进来的初始配置深拷贝一份。
 *
 * 不能直接用 structuredClone：props.initial 来自 store 里的 ref，
 * 拿到的是响应式 Proxy，structuredClone 只能克隆纯数据，遇到 Proxy 会抛
 * `DataCloneError` —— 表单于是拿不到值，只剩上一次的残留。
 * 另外 ssh / http / dbList 是嵌套结构，浅拷贝会让老配置缺字段时留下空白，
 * 所以这里按 blankConnection 的默认值逐层补齐。
 */
function cloneCfg(cfg: ConnectionConfig): ConnectionConfig {
  return JSON.parse(JSON.stringify(cfg)) as ConnectionConfig
}

function normalizeCfg(cfg: ConnectionConfig): ConnectionConfig {
  const base = store.blankConnection()
  const out: ConnectionConfig = { ...base, ...cfg }
  out.ssh = { ...base.ssh!, ...(cfg.ssh ?? {}) }
  out.http = {
    ...base.http!,
    ...(cfg.http ?? {}),
    auth: { ...base.http!.auth, ...(cfg.http?.auth ?? {}) },
    proxy: { ...base.http!.proxy, ...(cfg.http?.proxy ?? {}) }
  }
  out.dbList = Array.isArray(cfg.dbList) ? cfg.dbList.map((r) => ({ ...r })) : []
  return out
}

/**
 * 挂载即回填。
 *
 * 标签是"一开就是一个组件实例"，没有"打开/关闭"的跳变可言，所以只有 immediate 一次；
 * 编辑的目标连接由 `connId` 决定，改了它（同一个标签换目标）就重新读一份。
 */
watch(
  () => props.connId,
  () => {
    const src = initialCfg()
    Object.assign(form, normalizeCfg(src ? cloneCfg(src) : store.blankConnection()))
    tab.value = 'general'
    httpTab.value = 'auth'
    testOk.value = ''
    testFail.value = ''
    clearDbChecked()
  },
  { immediate: true }
)

function clearDbChecked(): void {
  for (const k of Object.keys(dbChecked)) delete dbChecked[Number(k)]
}

/** 换数据库类型时把端口带过去 —— 5236/54321 这种没人记得住 */
function onKindChange(kind: DbKind): void {
  form.kind = kind
  form.port = DEFAULT_PORT[kind]
  // 换类型一律退回常规页：各库同名页签的字段并不一样（PG 与 MySQL 都有「高级」，
  // 但内容完全不同），停在上一次的页签会让人以为字段没变
  tab.value = 'general'
  httpTab.value = 'auth'
  testOk.value = ''
  testFail.value = ''
  // 用户名跟着换常见默认值，用户改了就不动。Redis 6 之前根本没有用户名，留空即可
  if (!form.user || ['postgres', 'root', 'sysdba', 'SYSDBA'].includes(form.user)) {
    form.user =
      isMysqlLike(kind)
        ? 'root'
        : kind === 'dm'
          ? 'SYSDBA'
          : kind === 'redis'
            ? ''
            : kind === 'mssql'
              ? 'sa'
              : kind === 'oracle'
                ? 'system'
                : 'postgres'
  }
}

/** SSL 页证书路径、高级页脚本路径共用的选文件按钮：只要路径，不读内容 */
async function pickPath(set: (p: string) => void, title: string, filterName?: string, ext?: string): Promise<void> {
  try {
    const p = await window.api.dialog.pickFile(title, filterName, ext)
    if (p) set(p)
  } catch (err) {
    ElMessage.error('选择文件失败：' + (err as Error).message)
  }
}

function addDbRow(): void {
  form.dbList!.push({ name: '', autoOpen: false })
}

function removeDbRows(): void {
  const picked = Object.keys(dbChecked)
    .filter((k) => dbChecked[Number(k)])
    .map(Number)
    .sort((a, b) => b - a)
  for (const i of picked) form.dbList!.splice(i, 1)
  clearDbChecked()
}

/** URL... 按钮：按当前填写的字段拼连接串，方便复制给别的客户端用 */
const connUrl = computed(() => {
  const u = form.user ? encodeURIComponent(form.user) + (form.password ? ':' + encodeURIComponent(form.password) : '') + '@' : ''
  const db = form.database ? '/' + encodeURIComponent(form.database) : ''
  const scheme = form.kind === 'postgres' || form.kind === 'kingbase' ? 'postgresql' : form.kind
  return `${scheme}://${u}${form.host}:${form.port}${db}`
})

async function copyUrl(): Promise<void> {
  try {
    await window.api.clipboard.write(connUrl.value)
    ElMessage.success('连接串已复制')
  } catch {
    // file:// 下没有 navigator.clipboard，主进程写入失败就让用户手动选
    void ElMessageBox.alert(connUrl.value, '连接 URL', { confirmButtonText: '关闭' })
  }
}

async function doTest(): Promise<void> {
  testing.value = true
  testOk.value = ''
  testFail.value = ''
  try {
    // 表单是 reactive，嵌套的 ssh / http / dbList 都是 Proxy，
    // 直接发 IPC 会报 "An object could not be cloned."，必须先脱壳
    const version = await window.api.conn.test(toPlain(form))
    testOk.value = version || '连接成功'
  } catch (err) {
    testFail.value = (err as Error).message
      .replace(/^Error invoking remote method '[^']+': /, '')
      .replace(/^Error: /, '')
  } finally {
    testing.value = false
  }
}

async function doSave(): Promise<void> {
  if (!form.name.trim()) {
    ElMessage.warning('给这条连接起个名字')
    return
  }
  if (!form.host.trim()) {
    ElMessage.warning('主机不能为空')
    return
  }
  saving.value = true
  try {
    const cfg = toPlain<ConnectionConfig>({
      ...form,
      name: form.name.trim(),
      host: form.host.trim()
    })
    await store.upsertConnection(cfg)
    ElMessage.success('已保存')
    // 关标签交给 App（它同时负责刷新树），这里只管把保存好的配置交出去
    emit('saved', cfg)
  } catch (err) {
    // 存盘失败：连接没真正落库，标签保持打开，让用户能重试或取消
    ElMessage.error('保存失败：' + (err as Error).message)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <EditorFrame @close="emit('close')">
    <template #bar>
      <div class="tb">
        <button class="tbtn save" :disabled="saving" title="保存并关闭这个标签" @click="doSave">
          <el-icon :class="{ 'thbd-spin': saving }">
            <Loading v-if="saving" />
            <DocumentChecked v-else />
          </el-icon>
          <span>{{ saving ? '保存中…' : '保存' }}</span>
        </button>
        <span class="tsep" />
        <button class="tbtn" :disabled="testing" title="用当前填写的参数连一次，不保存" @click="doTest">
          <el-icon :class="{ 'thbd-spin': testing }">
            <Loading v-if="testing" />
            <Connection v-else />
          </el-icon>
          <span>测试连接</span>
        </button>
        <button class="tbtn" title="按当前填写的内容拼一条连接串" @click="urlOpen = true">
          <el-icon><Link /></el-icon>
          <span>URL…</span>
        </button>
      </div>
    </template>

    <div class="conn-pane">
      <!-- 数据库类型放在页签之上：不同库的连接配置项不一样，先选类型再决定显示哪些页签 -->
      <div class="kind-row">
        <button
          v-for="k in KINDS"
          :key="k"
          type="button"
          class="kind"
          :class="{ on: form.kind === k }"
          :title="KIND_LABEL[k]"
          @click="onKindChange(k)"
        >
          <DbBrand :kind="k" :size="16" />
          <span>{{ KIND_SHORT[k] }}</span>
        </button>
      </div>

      <!-- 页签，与 Navicat「新建连接」窗口一致 -->
      <div class="nv-tabs">
        <button v-for="t in tabs" :key="t.key" class="nv-tab" :class="{ on: tab === t.key }" @click="tab = t.key">
          {{ t.label }}
        </button>
      </div>

      <div class="scroll">
        <!-- ------------------------------------------------------------ 常规 -->
        <div v-show="tab === 'general'" class="pane">
          <el-form label-width="118px" label-position="right">
            <el-form-item label="连接名称">
              <el-input v-model="form.name" placeholder="例如：生产库-订单" maxlength="40" />
            </el-form-item>

            <!-- PG / 金仓：连接名 / 主机 / 端口 / 初始数据库 / 用户名 / 密码 / 保存密码 -->
            <template v-if="form.kind === 'postgres' || form.kind === 'kingbase'">
              <el-form-item label="主机">
                <el-input v-model="form.host" placeholder="127.0.0.1" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="初始数据库">
                <el-input v-model="form.database" :placeholder="form.kind === 'kingbase' ? 'test' : 'postgres'" />
              </el-form-item>
              <el-form-item label="用户名">
                <el-input v-model="form.user" placeholder="数据库用户名" />
              </el-form-item>
            </template>

            <!-- MySQL：没有初始数据库字段 -->
            <template v-else-if="isMysqlLike(form.kind)">
              <el-form-item label="主机">
                <el-input v-model="form.host" placeholder="localhost" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="用户名">
                <el-input v-model="form.user" placeholder="root" />
              </el-form-item>
            </template>

            <!--
              MongoDB：主机 / 端口 / 认证数据库 / 用户名。
              它没有"初始库"的概念，但账号通常建在 admin 上，认证库（authSource）必须能填 ——
              这一栏复用 database 字段，驱动那边按 authSource 用。
            -->
            <template v-else-if="form.kind === 'mongodb'">
              <el-form-item label="主机">
                <el-input v-model="form.host" placeholder="127.0.0.1" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="认证数据库">
                <el-input v-model="form.database" placeholder="admin" />
              </el-form-item>
              <el-form-item label="用户名">
                <el-input v-model="form.user" placeholder="root" />
              </el-form-item>
            </template>

            <!--
              Elasticsearch：主机 / 端口 / 路径前缀（可选）/ 认证方式。
              没有"初始库"这层，database 在这里当 URL 前缀用（反代挂在子路径下时才填）。
            -->
            <template v-else-if="form.kind === 'elasticsearch'">
              <el-form-item label="主机">
                <el-input v-model="form.host" placeholder="127.0.0.1" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="路径前缀">
                <el-input v-model="form.database" placeholder="留空即用根路径" />
              </el-form-item>
              <el-form-item label="认证方式">
                <el-select v-model="form.esAuth" class="mid">
                  <el-option label="无" value="none" />
                  <el-option label="Basic" value="basic" />
                  <el-option label="API Key" value="apikey" />
                </el-select>
              </el-form-item>
              <template v-if="form.esAuth === 'basic'">
                <el-form-item label="用户名">
                  <el-input v-model="form.user" placeholder="elastic" />
                </el-form-item>
              </template>
              <template v-else-if="form.esAuth === 'apikey'">
                <el-form-item label="Key ID">
                  <el-input v-model="form.esApiKeyId" placeholder="API Key 的 id 段" />
                </el-form-item>
                <el-form-item label="Key Secret">
                  <el-input v-model="form.esApiKeySecret" type="password" show-password placeholder="API Key 的 secret 段" />
                </el-form-item>
              </template>
            </template>

            <!-- 达梦：配置方法下拉 + 主机 / 端口 / 用户名 -->
            <template v-else-if="form.kind === 'dm'">
              <el-form-item label="配置方法">
                <el-select v-model="form.configurationMethod" class="mid">
                  <el-option label="默认" value="Default" />
                </el-select>
              </el-form-item>
              <el-form-item label="主机">
                <el-input v-model="form.host" placeholder="127.0.0.1" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="用户名">
                <el-input v-model="form.user" placeholder="SYSDBA" />
              </el-form-item>
            </template>

            <!-- Oracle：连接类型 / 主机 / 端口 / 服务名称(服务名称 or SID) / 用户名 -->
            <template v-else-if="form.kind === 'oracle'">
              <el-form-item label="连接类型">
                <el-select v-model="form.oracleConnectionType" class="mid">
                  <el-option label="Basic" value="Basic" />
                  <el-option label="TNS" value="TNS" />
                </el-select>
              </el-form-item>
              <el-form-item label="主机">
                <el-input v-model="form.host" placeholder="127.0.0.1" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="服务名称">
                <el-input v-model="form.oracleServiceName" placeholder="ORCL" />
                <div class="radio-row">
                  <el-radio v-model="form.oracleServiceMode" value="service">服务名称</el-radio>
                  <el-radio v-model="form.oracleServiceMode" value="sid">SID</el-radio>
                </div>
              </el-form-item>
              <el-form-item label="用户名">
                <el-input v-model="form.user" placeholder="system" />
              </el-form-item>
            </template>

            <!-- SQL Server：主机(带 ...) / 初始数据库 / 验证方式 / 用户名 -->
            <template v-else-if="form.kind === 'mssql'">
              <el-form-item label="主机">
                <div class="with-btn">
                  <el-input v-model="form.host" placeholder="127.0.0.1" />
                  <el-button class="ellipsis" title="浏览服务器" @click="ElMessage.info('可在主机栏直接填写服务器名或 IP')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="初始数据库">
                <el-input v-model="form.database" placeholder="master" />
              </el-form-item>
              <el-form-item label="验证">
                <el-select v-model="form.mssqlAuth" class="mid">
                  <el-option label="SQL Server 验证" value="SQL Server 验证" />
                  <el-option label="Windows 验证" value="Windows 验证" />
                </el-select>
              </el-form-item>
              <el-form-item label="用户名">
                <el-input v-model="form.user" placeholder="sa" />
              </el-form-item>
            </template>

            <!-- Redis：类型 / 主机 / 端口 / 验证（没有独立用户名密码框） -->
            <template v-else-if="form.kind === 'redis'">
              <el-form-item label="类型">
                <el-select v-model="form.redisType" class="mid">
                  <el-option label="单机" value="单机" />
                  <el-option label="主从" value="主从" />
                  <el-option label="群集" value="群集" />
                </el-select>
              </el-form-item>
              <el-form-item label="主机">
                <el-input v-model="form.host" placeholder="localhost" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="验证">
                <el-select v-model="form.redisAuth" class="mid">
                  <el-option label="None" value="None" />
                  <el-option label="Password" value="Password" />
                </el-select>
                <el-input
                  v-if="form.redisAuth === 'Password'"
                  v-model="form.password"
                  type="password"
                  show-password
                  placeholder="Redis 密码"
                  class="redis-pwd"
                />
              </el-form-item>
            </template>

            <!-- 密码：Redis 走验证下拉，ES 走认证方式下拉（Basic 用口令 / API Key 用上面两段），其余库都有密码框 -->
            <el-form-item v-if="form.kind !== 'redis' && form.kind !== 'elasticsearch'" label="密码">
              <el-input v-model="form.password" type="password" show-password placeholder="留空表示用空密码" />
            </el-form-item>
            <el-form-item v-if="form.kind === 'elasticsearch' && form.esAuth === 'basic'" label="密码">
              <el-input v-model="form.password" type="password" show-password placeholder="Basic 认证的口令" />
            </el-form-item>
            <el-form-item v-if="form.kind !== 'redis'">
              <el-checkbox v-model="form.savePassword">保存密码</el-checkbox>
              <span class="hint">取消后不写入配置文件，下次连接需重新输入</span>
            </el-form-item>
          </el-form>
        </div>

        <!-- ------------------------------------------------------------ 高级 -->
        <div v-show="tab === 'advanced'" class="pane">
          <el-form label-width="150px" label-position="right">
            <!-- 所有库都有：设置位置 -->
            <el-form-item label="设置位置">
              <div class="with-btn">
                <el-input v-model="form.settingsLocation" placeholder="仅作记录；APP 使用固定配置目录" />
                <el-button class="ellipsis" title="选择连接设置文件" @click="pickPath((p) => (form.settingsLocation = p), '选择连接设置文件')">...</el-button>
              </div>
            </el-form-item>

            <!-- Oracle 高级页：角色 / 客户端字符集 / 保持连接间隔 / 操作系统验证 / 自动连接 / 限制会话 / 初始查询 -->
            <template v-if="form.kind === 'oracle'">
              <el-form-item label="角色">
                <el-select v-model="form.oracleRole" class="mid">
                  <el-option label="Default" value="Default" />
                  <el-option label="SYSDBA" value="SYSDBA" />
                  <el-option label="SYSOPER" value="SYSOPER" />
                </el-select>
              </el-form-item>
              <el-form-item label="客户端字符集">
                <el-select v-model="form.clientCharset" filterable allow-create default-first-option class="full">
                  <el-option label="自动" value="自动" />
                  <el-option label="UTF8" value="UTF8" />
                  <el-option label="GBK" value="GBK" />
                </el-select>
              </el-form-item>
              <el-form-item label="保持连接间隔（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.keepAlive" />
                  <el-input-number v-model="form.keepAliveInterval" :min="1" :disabled="!form.keepAlive" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.oracleOsAuth">操作系统验证</el-checkbox></el-form-item>
              <el-form-item><el-checkbox v-model="form.autoConnect">自动连接</el-checkbox></el-form-item>
              <el-form-item label="限制连接会话">
                <div class="with-btn">
                  <el-checkbox v-model="form.limitSessions" />
                  <el-input-number v-model="form.sessionLimit" :min="1" :disabled="!form.limitSessions" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="初始查询">
                <div class="with-btn">
                  <el-input v-model="form.initialQueries" type="textarea" :rows="2" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.initialQueries = p), '选择初始查询脚本', 'SQL 脚本', 'sql')">...</el-button>
                </div>
              </el-form-item>
            </template>

            <!-- SQL Server 高级页：驱动 / 连接超时 / 执行超时 / 证书 / 加密 / 自动连接 / 限制会话 / 参数 / 初始查询 -->
            <template v-else-if="form.kind === 'mssql'">
              <el-form-item label="Native Client 驱动程序">
                <el-select v-model="form.mssqlNativeDriver" filterable allow-create class="full" placeholder="留空用默认驱动">
                  <el-option label="SQL Server Native Client 11.0" value="SQL Server Native Client 11.0" />
                </el-select>
              </el-form-item>
              <el-form-item label="保持连接间隔（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.keepAlive" />
                  <el-input-number v-model="form.keepAliveInterval" :min="1" :disabled="!form.keepAlive" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="连接超时（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.mssqlConnectTimeoutOn" />
                  <el-input-number v-model="form.mssqlConnectTimeout" :min="1" :disabled="!form.mssqlConnectTimeoutOn" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="执行超时（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.mssqlExecTimeoutOn" />
                  <el-input-number v-model="form.mssqlExecTimeout" :min="1" :disabled="!form.mssqlExecTimeoutOn" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.mssqlTrustCert">信任服务器证书</el-checkbox></el-form-item>
              <el-form-item><el-checkbox v-model="form.mssqlEncrypt">使用加密</el-checkbox></el-form-item>
              <el-form-item><el-checkbox v-model="form.autoConnect">自动连接</el-checkbox></el-form-item>
              <el-form-item label="限制连接会话">
                <div class="with-btn">
                  <el-checkbox v-model="form.limitSessions" />
                  <el-input-number v-model="form.sessionLimit" :min="1" :disabled="!form.limitSessions" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="连接参数">
                <div class="with-btn">
                  <el-input v-model="form.connectionParams" type="textarea" :rows="2" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.connectionParams = p), '选择连接参数文件', '文本文件', 'txt')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="初始查询">
                <div class="with-btn">
                  <el-input v-model="form.initialQueries" type="textarea" :rows="2" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.initialQueries = p), '选择初始查询脚本', 'SQL 脚本', 'sql')">...</el-button>
                </div>
              </el-form-item>
            </template>

            <!-- Redis 高级页：保持连接间隔 / 连接超时（毫秒） / 自动连接 / 限制会话 / 兼容性按钮 -->
            <template v-else-if="form.kind === 'redis'">
              <el-form-item label="保持连接间隔（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.keepAlive" />
                  <el-input-number v-model="form.keepAliveInterval" :min="1" :disabled="!form.keepAlive" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="连接超时（毫秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.redisConnectTimeoutOn" />
                  <el-input-number v-model="form.redisConnectTimeoutMs" :min="0" :disabled="!form.redisConnectTimeoutOn" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.autoConnect">自动连接</el-checkbox></el-form-item>
              <el-form-item label="限制连接会话">
                <div class="with-btn">
                  <el-checkbox v-model="form.limitSessions" />
                  <el-input-number v-model="form.sessionLimit" :min="1" :disabled="!form.limitSessions" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item><el-button class="compat-btn">兼容性</el-button></el-form-item>
            </template>

            <!-- 达梦高级页：自动连接 / 限制会话 / 连接参数 / 初始查询 + 通讯加密证书目录 -->
            <template v-else-if="form.kind === 'dm'">
              <!--
                达梦实例开了通讯加密（ENABLE_ENCRYPT = 1）时，不带证书连上去只会在
                握手阶段被掐断。dmdb 认的目录里必须按固定文件名放三样东西，只收目录。
              -->
              <el-form-item label="证书目录">
                <el-input v-model="form.sslPath" placeholder="留空 = 读 DM_HOME/bin/client_ssl/用户名" />
                <div class="ssl-tip">库开了通讯加密才需要。目录内要有 client-cert.pem、client-key.pem、ca-cert.pem</div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.autoConnect">自动连接</el-checkbox></el-form-item>
              <el-form-item label="限制连接会话">
                <div class="with-btn">
                  <el-checkbox v-model="form.limitSessions" />
                  <el-input-number v-model="form.sessionLimit" :min="1" :disabled="!form.limitSessions" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="连接参数">
                <div class="with-btn">
                  <el-input v-model="form.connectionParams" type="textarea" :rows="2" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.connectionParams = p), '选择连接参数文件', '文本文件', 'txt')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="初始查询">
                <div class="with-btn">
                  <el-input v-model="form.initialQueries" type="textarea" :rows="2" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.initialQueries = p), '选择初始查询脚本', 'SQL 脚本', 'sql')">...</el-button>
                </div>
              </el-form-item>
            </template>

            <!--
              MySQL / MariaDB 高级页：照 Navicat 实拍的一列排下来 ——
              驱动 / 字符集 / 三个超时 / 压缩 / 自动连接 / 命名管道 / 限制会话 / 初始查询。
              这一页没有「连接参数」（那是 PG 系才有的格子）。
            -->
            <template v-else-if="isMysqlLike(form.kind)">
              <el-form-item label="客户端驱动程序">
                <el-select v-model="form.mysqlClientDriver" class="full" placeholder="默认">
                  <el-option label="默认" value="" />
                </el-select>
              </el-form-item>
              <el-form-item label="客户端字符集">
                <el-select v-model="form.clientCharset" filterable allow-create default-first-option class="full">
                  <el-option label="自动" value="自动" />
                  <el-option label="UTF8" value="UTF8" />
                  <el-option label="GBK" value="GBK" />
                  <el-option label="GB18030" value="GB18030" />
                  <el-option label="LATIN1" value="LATIN1" />
                </el-select>
              </el-form-item>
              <el-form-item label="保持连接间隔（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.keepAlive" />
                  <el-input-number v-model="form.keepAliveInterval" :min="1" :max="86400" :disabled="!form.keepAlive" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="连接超时（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.mysqlConnectTimeoutOn" />
                  <el-input-number v-model="form.mysqlConnectTimeout" :min="1" :disabled="!form.mysqlConnectTimeoutOn" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="读取超时（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.mysqlReadTimeoutOn" />
                  <el-input-number v-model="form.mysqlReadTimeout" :min="1" :disabled="!form.mysqlReadTimeoutOn" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="写入超时（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.mysqlWriteTimeoutOn" />
                  <el-input-number v-model="form.mysqlWriteTimeout" :min="1" :disabled="!form.mysqlWriteTimeoutOn" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.mysqlCompress">使用压缩</el-checkbox></el-form-item>
              <el-form-item><el-checkbox v-model="form.autoConnect">自动连接</el-checkbox></el-form-item>
              <el-form-item>
                <div class="with-btn">
                  <el-checkbox v-model="form.mysqlNamedPipe">使用命名管道、套接字</el-checkbox>
                  <el-input
                    v-model="form.mysqlSocketPath"
                    :disabled="!form.mysqlNamedPipe"
                    class="full"
                    placeholder="管道名 / socket 路径"
                  />
                </div>
              </el-form-item>
              <el-form-item label="限制连接会话">
                <div class="with-btn">
                  <el-checkbox v-model="form.limitSessions" />
                  <el-input-number v-model="form.sessionLimit" :min="1" :max="1000" :disabled="!form.limitSessions" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="初始查询">
                <div class="with-btn">
                  <el-input v-model="form.initialQueries" type="textarea" :rows="2" placeholder="连接成功后执行的 SQL，多条用分号分隔" />
                  <el-button class="ellipsis" title="选择 SQL 脚本文件" @click="pickPath((p) => (form.initialQueries = p), '选择初始查询脚本', 'SQL 脚本', 'sql')">...</el-button>
                </div>
              </el-form-item>
            </template>

            <!-- PG / 金仓：字符集 / 保持连接间隔 / 自动连接 / 限制会话 / 连接参数 / 初始查询 -->
            <template v-else>
              <el-form-item label="客户端字符集">
                <el-select v-model="form.clientCharset" filterable allow-create default-first-option class="full">
                  <el-option label="自动" value="自动" />
                  <el-option label="UTF8" value="UTF8" />
                  <el-option label="GBK" value="GBK" />
                  <el-option label="GB18030" value="GB18030" />
                  <el-option label="LATIN1" value="LATIN1" />
                </el-select>
              </el-form-item>
              <el-form-item label="保持连接间隔（秒）">
                <div class="with-btn">
                  <el-checkbox v-model="form.keepAlive" />
                  <el-input-number v-model="form.keepAliveInterval" :min="1" :max="86400" :disabled="!form.keepAlive" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.autoConnect">自动连接</el-checkbox></el-form-item>
              <el-form-item label="限制连接会话">
                <div class="with-btn">
                  <el-checkbox v-model="form.limitSessions" />
                  <el-input-number v-model="form.sessionLimit" :min="1" :max="1000" :disabled="!form.limitSessions" controls-position="right" class="mini-num" />
                </div>
              </el-form-item>
              <el-form-item label="连接参数">
                <div class="with-btn">
                  <el-input v-model="form.connectionParams" type="textarea" :rows="2" placeholder="追加到连接串的 k=v 参数，一行一个或用分号分隔" />
                  <el-button class="ellipsis" title="从文件读入连接参数" @click="pickPath((p) => (form.connectionParams = p), '选择连接参数文件', '文本文件', 'txt')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="初始查询">
                <div class="with-btn">
                  <el-input v-model="form.initialQueries" type="textarea" :rows="2" placeholder="连接成功后执行的 SQL，多条用分号分隔" />
                  <el-button class="ellipsis" title="选择 SQL 脚本文件" @click="pickPath((p) => (form.initialQueries = p), '选择初始查询脚本', 'SQL 脚本', 'sql')">...</el-button>
                </div>
              </el-form-item>
            </template>
          </el-form>
        </div>

        <!-- ---------------------------------------------------------- 数据库 -->
        <div v-show="tab === 'database'" class="pane">
          <el-checkbox v-model="form.customDbList" class="db-toggle">使用自定义数据库列表</el-checkbox>
          <div class="db-grid" :class="{ off: !form.customDbList }">
            <div class="db-row db-head">
              <span />
              <span>数据库</span>
              <span>自动打开</span>
            </div>
            <div v-for="(row, i) in form.dbList" :key="i" class="db-row">
              <el-checkbox v-model="dbChecked[i]" />
              <el-input v-model="row.name" :disabled="!form.customDbList" placeholder="数据库名" />
              <el-checkbox v-model="row.autoOpen" :disabled="!form.customDbList" />
            </div>
            <div v-if="!form.dbList?.length" class="db-empty">列表为空</div>
          </div>
          <div class="db-actions">
            <el-button :disabled="!form.customDbList" @click="addDbRow">添加数据库到列表</el-button>
            <el-button :disabled="!form.customDbList || !Object.values(dbChecked).some(Boolean)" @click="removeDbRows">
              从列表中移除数据库
            </el-button>
          </div>
        </div>

        <!-- ------------------------------------------------------------- SSL -->
        <div v-show="tab === 'ssl'" class="pane">
          <el-form label-width="118px" label-position="right">
            <el-form-item label="使用 SSL">
              <el-switch v-model="form.ssl" />
            </el-form-item>
            <!-- PG / 金仓才有 SSL 模式下拉 -->
            <el-form-item v-if="form.kind === 'postgres' || form.kind === 'kingbase'" label="SSL 模式">
              <el-select v-model="form.sslMode" :disabled="!form.ssl" class="mid">
                <el-option label="disable" value="disable" />
                <el-option label="allow" value="allow" />
                <el-option label="prefer" value="prefer" />
                <el-option label="require" value="require" />
                <el-option label="verify-ca" value="verify-ca" />
                <el-option label="verify-full" value="verify-full" />
              </el-select>
            </el-form-item>
          </el-form>

          <!-- PG / 金仓：使用验证 / 客户端密钥 / 客户端证书 / 根证书 / 证书撤销列表 -->
          <fieldset v-if="form.kind === 'postgres' || form.kind === 'kingbase'" class="verify" :disabled="!form.ssl">
            <legend>验证</legend>
            <el-form label-width="118px" label-position="right">
              <el-form-item><el-checkbox v-model="form.sslVerify">使用验证</el-checkbox></el-form-item>
              <el-form-item label="客户端密钥">
                <div class="with-btn">
                  <el-input v-model="form.sslClientKey" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslClientKey = p), '选择客户端密钥')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="客户端证书">
                <div class="with-btn">
                  <el-input v-model="form.sslClientCert" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslClientCert = p), '选择客户端证书')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="根证书">
                <div class="with-btn">
                  <el-input v-model="form.sslRootCert" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslRootCert = p), '选择根证书')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="证书撤销列表">
                <div class="with-btn">
                  <el-input v-model="form.sslCRL" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslCRL = p), '选择证书撤销列表')">...</el-button>
                </div>
              </el-form-item>
            </el-form>
          </fieldset>

          <!-- MySQL：使用验证 / 客户端密钥 / 客户端证书 / CA 证书 / 验证针对 CA 的服务器证书 / 指定密码 -->
          <fieldset v-else-if="isMysqlLike(form.kind)" class="verify" :disabled="!form.ssl">
            <legend>验证</legend>
            <el-form label-width="118px" label-position="right">
              <el-form-item><el-checkbox v-model="form.sslVerify">使用验证</el-checkbox></el-form-item>
              <el-form-item label="客户端密钥">
                <div class="with-btn">
                  <el-input v-model="form.sslClientKey" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslClientKey = p), '选择客户端密钥')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="客户端证书">
                <div class="with-btn">
                  <el-input v-model="form.sslClientCert" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslClientCert = p), '选择客户端证书')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="CA 证书">
                <div class="with-btn">
                  <el-input v-model="form.sslRootCert" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslRootCert = p), '选择 CA 证书')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.sslVerifyCa">验证针对 CA 的服务器证书</el-checkbox></el-form-item>
              <el-form-item label="指定密码">
                <el-input v-model="form.sslPassword" type="password" show-password />
              </el-form-item>
            </el-form>
          </fieldset>

          <!-- Redis：客户端密钥 / 客户端证书 / CA 证书 / 验证针对 CA 的服务器证书 / 服务器名称指示 -->
          <fieldset v-else-if="form.kind === 'redis'" class="verify" :disabled="!form.ssl">
            <legend>验证</legend>
            <el-form label-width="130px" label-position="right">
              <el-form-item label="客户端密钥">
                <div class="with-btn">
                  <el-input v-model="form.sslClientKey" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslClientKey = p), '选择客户端密钥')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="客户端证书">
                <div class="with-btn">
                  <el-input v-model="form.sslClientCert" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslClientCert = p), '选择客户端证书')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item label="CA 证书">
                <div class="with-btn">
                  <el-input v-model="form.sslRootCert" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.sslRootCert = p), '选择 CA 证书')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item><el-checkbox v-model="form.sslVerifyCa">验证针对 CA 的服务器证书</el-checkbox></el-form-item>
              <el-form-item label="服务器名称指示">
                <el-input v-model="form.sslServerNameIndication" />
              </el-form-item>
            </el-form>
          </fieldset>

        </div>

        <!-- ------------------------------------------------------------ SSH -->
        <div v-show="tab === 'ssh'" class="pane">
          <el-form label-width="118px" label-position="right">
            <el-form-item>
              <el-checkbox v-model="form.ssh!.enabled">使用 SSH 隧道</el-checkbox>
            </el-form-item>
          </el-form>
          <fieldset class="verify" :disabled="!form.ssh?.enabled">
            <legend>SSH 隧道</legend>
            <el-form label-width="118px" label-position="right">
              <el-form-item label="主机">
                <el-input v-model="form.ssh!.host" placeholder="SSH 主机" />
              </el-form-item>
              <el-form-item label="端口">
                <el-input-number v-model="form.ssh!.port" :min="1" :max="65535" controls-position="right" class="port" />
              </el-form-item>
              <el-form-item label="用户名">
                <el-input v-model="form.ssh!.user" placeholder="跳板机用户名" />
              </el-form-item>
              <el-form-item label="验证方法">
                <el-select v-model="form.ssh!.authMethod" class="mid">
                  <el-option label="密码" value="password" />
                  <el-option label="公钥" value="privateKey" />
                </el-select>
              </el-form-item>
              <el-form-item v-if="form.ssh!.authMethod === 'password'" label="密码">
                <el-input v-model="form.ssh!.password" type="password" show-password placeholder="跳板机密码" />
              </el-form-item>
              <el-form-item v-else label="私钥文件">
                <div class="with-btn">
                  <el-input v-model="form.ssh!.privateKeyPath" placeholder="本机私钥文件路径" />
                  <el-button class="ellipsis" @click="pickPath((p) => (form.ssh!.privateKeyPath = p), '选择 SSH 私钥')">...</el-button>
                </div>
              </el-form-item>
              <el-form-item>
                <el-checkbox v-model="form.ssh!.savePassword">保存密码</el-checkbox>
              </el-form-item>
            </el-form>
          </fieldset>
        </div>

        <!-- ------------------------------------------------------------ HTTP -->
        <div v-show="tab === 'http'" class="pane">
          <el-form label-width="150px" label-position="right">
            <el-form-item>
              <el-checkbox v-model="form.http!.enabled">使用 HTTP 隧道</el-checkbox>
            </el-form-item>
            <el-form-item label="隧道网址">
              <el-input v-model="form.http!.tunnelUrl" :disabled="!form.http?.enabled" placeholder="http://host:port" />
            </el-form-item>
            <el-form-item>
              <el-checkbox v-model="form.http!.base64" :disabled="!form.http?.enabled">使用 base64 编码传出查询</el-checkbox>
            </el-form-item>
          </el-form>

          <fieldset class="verify" :disabled="!form.http?.enabled">
            <legend />
            <div class="nv-tabs inner">
              <button class="nv-tab" :class="{ on: httpTab === 'auth' }" @click="httpTab = 'auth'">验证</button>
              <button class="nv-tab" :class="{ on: httpTab === 'proxy' }" @click="httpTab = 'proxy'">代理</button>
            </div>

            <div v-show="httpTab === 'auth'" class="pane inner-pane">
              <el-form label-width="118px" label-position="right">
                <el-form-item>
                  <el-checkbox v-model="form.http!.auth.usePassword">使用密码验证</el-checkbox>
                </el-form-item>
                <el-form-item label="用户名">
                  <el-input v-model="form.http!.auth.user" :disabled="!form.http!.auth.usePassword" />
                </el-form-item>
                <el-form-item label="密码">
                  <el-input v-model="form.http!.auth.password" type="password" show-password :disabled="!form.http!.auth.usePassword" />
                </el-form-item>
                <el-form-item>
                  <el-checkbox v-model="form.http!.auth.savePassword" :disabled="!form.http!.auth.usePassword">保存密码</el-checkbox>
                </el-form-item>
                <el-form-item>
                  <el-checkbox v-model="form.http!.auth.useCert">使用证书验证</el-checkbox>
                </el-form-item>
                <el-form-item label="客户端密钥">
                  <div class="with-btn">
                    <el-input v-model="form.http!.auth.clientKey" :disabled="!form.http!.auth.useCert" />
                    <el-button class="ellipsis" :disabled="!form.http!.auth.useCert" @click="pickPath((p) => (form.http!.auth.clientKey = p), '选择客户端密钥')">...</el-button>
                  </div>
                </el-form-item>
                <el-form-item label="客户端证书">
                  <div class="with-btn">
                    <el-input v-model="form.http!.auth.clientCert" :disabled="!form.http!.auth.useCert" />
                    <el-button class="ellipsis" :disabled="!form.http!.auth.useCert" @click="pickPath((p) => (form.http!.auth.clientCert = p), '选择客户端证书')">...</el-button>
                  </div>
                </el-form-item>
                <el-form-item label="CA 证书">
                  <div class="with-btn">
                    <el-input v-model="form.http!.auth.caCert" :disabled="!form.http!.auth.useCert" />
                    <el-button class="ellipsis" :disabled="!form.http!.auth.useCert" @click="pickPath((p) => (form.http!.auth.caCert = p), '选择 CA 证书')">...</el-button>
                  </div>
                </el-form-item>
                <el-form-item label="通行短语">
                  <el-input v-model="form.http!.auth.passphrase" type="password" show-password :disabled="!form.http!.auth.useCert" />
                </el-form-item>
              </el-form>
            </div>

            <div v-show="httpTab === 'proxy'" class="pane inner-pane">
              <el-form label-width="118px" label-position="right">
                <el-form-item>
                  <el-checkbox v-model="form.http!.proxy.enabled">使用代理</el-checkbox>
                </el-form-item>
                <el-form-item label="主机">
                  <el-input v-model="form.http!.proxy.host" :disabled="!form.http!.proxy.enabled" />
                </el-form-item>
                <el-form-item label="端口">
                  <el-input-number v-model="form.http!.proxy.port" :min="1" :max="65535" :disabled="!form.http!.proxy.enabled" controls-position="right" class="port" />
                </el-form-item>
                <el-form-item label="用户名">
                  <el-input v-model="form.http!.proxy.user" :disabled="!form.http!.proxy.enabled" />
                </el-form-item>
                <el-form-item label="密码">
                  <el-input v-model="form.http!.proxy.password" type="password" show-password :disabled="!form.http!.proxy.enabled" />
                </el-form-item>
                <el-form-item>
                  <el-checkbox v-model="form.http!.proxy.savePassword" :disabled="!form.http!.proxy.enabled">保存密码</el-checkbox>
                </el-form-item>
              </el-form>
            </div>
          </fieldset>
          <div class="ssl-tip http-tip">HTTP 隧道的配置会保存，但当前版本尚未按它转发连接；需要隧道请用 SSH 页。</div>
        </div>

        <!-- ------------------------------------------------------------ 备注 -->
        <div v-show="tab === 'note'" class="pane">
          <div class="note-lbl">备注:</div>
          <el-input v-model="form.note" type="textarea" :rows="12" maxlength="500" />
          <div class="note-foot">* 更改将应用于所有连接配置文件。</div>
        </div>
      </div>

      <div v-if="testOk" class="test ok selectable">{{ testOk }}</div>
      <div v-if="testFail" class="test fail selectable">{{ testFail }}</div>
    </div>

    <el-dialog v-model="urlOpen" title="连接 URL" width="520px" append-to-body>
      <el-input :model-value="connUrl" readonly class="selectable" />
      <template #footer>
        <el-button @click="urlOpen = false">关闭</el-button>
        <el-button type="primary" @click="copyUrl">复制</el-button>
      </template>
    </el-dialog>
  </EditorFrame>
</template>

<style scoped>
/* 页签用全局的 .nv-tabs / .nv-tab（一条底线 + 强调色，见 style.css）。
   这个对话框的内容区没有 14px 内边距，按原来的 -8px 往上收；HTTP 里那排二级页签再小一号。 */
.nv-tabs {
  margin: -8px 0 12px;
}
.nv-tabs.inner {
  height: 28px;
  margin: -4px 0 10px;
  padding-top: 0;
}

/*
 * 内容区自己占满剩余高度：类型条和页签钉在上面，只有表单滚。
 * 原来在浮层里是给 scroll 一个 max-height: 60vh —— 标签页里高度由窗口决定，
 * 再用视口百分比会在高窗口下留一大块空白、矮窗口下反被顶出去。
 */
.conn-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding-right: 4px;
}
.pane {
  padding: 2px 2px 4px;
}
.inner-pane {
  padding: 10px 6px 0;
}
.full {
  width: 100%;
}
.mid {
  width: 230px;
}
.kind-row {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.kind {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 7px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-dim);
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.12s;
  font-family: inherit;
}
.kind:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.kind.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--text);
}
.port {
  width: 150px;
  flex: 0 0 auto;
}
.with-btn {
  display: flex;
  gap: 6px;
  width: 100%;
  align-items: flex-start;
}
.with-btn .ellipsis {
  flex: 0 0 auto;
  width: 34px;
  padding: 4px 0;
}
.mini-num {
  width: 110px;
  margin-left: 8px;
}
.radio-row {
  display: flex;
  gap: 18px;
  margin-top: 4px;
}
.redis-pwd {
  width: 230px;
  margin-top: 6px;
}
.compat-btn {
  width: 110px;
}
.hint {
  margin-left: 10px;
  color: var(--text-faint);
  font-size: 12px;
}
.ssl-tip {
  margin-top: 3px;
  color: var(--text-faint);
  font-size: 11.5px;
  line-height: 1.5;
}
.http-tip {
  margin-top: 10px;
}
.verify {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  margin: 6px 0 12px 118px;
  padding: 10px 12px 2px;
}
.verify legend {
  padding: 0 6px;
  font-size: 12px;
  color: var(--text-dim);
}
.verify:disabled {
  opacity: 0.55;
}
.dm-ssl {
  margin-top: 8px;
}

/* 数据库页：勾选 / 库名 / 自动打开三列 */
.db-toggle {
  margin-bottom: 12px;
}
.db-grid {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  min-height: 220px;
  padding: 4px 8px 8px;
}
.db-grid.off {
  opacity: 0.55;
}
.db-row {
  display: grid;
  grid-template-columns: 32px 1fr 90px;
  gap: 8px;
  align-items: center;
  padding: 4px 0;
}
.db-head {
  color: var(--text-dim);
  font-size: 12px;
  border-bottom: 1px solid var(--border);
  padding-bottom: 6px;
}
.db-empty {
  color: var(--text-faint);
  font-size: 12px;
  padding: 12px 4px;
}
.db-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.note-lbl {
  font-size: 12.5px;
  color: var(--text-dim);
  margin-bottom: 6px;
}
.note-foot {
  color: var(--text-faint);
  font-size: 11.5px;
  margin-top: 8px;
}

.test {
  margin: 4px 0 0;
  padding: 8px 10px;
  border-radius: var(--radius);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 90px;
  overflow: auto;
}
.test.ok {
  background: var(--accent-soft);
  color: var(--accent);
}
.test.fail {
  background: rgba(224, 85, 95, 0.12);
  color: var(--danger);
}
</style>
