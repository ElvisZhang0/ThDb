<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Aim, Loading } from '@element-plus/icons-vue'
import type { ExtensionItem } from '../../electron/types'
import { useAppStore } from '../stores/app'
import EditorFrame from './EditorFrame.vue'

/**
 * 扩展管理。
 *
 * 交互照 pgAdmin 那套：左「可用」右「已安装」，中间 > < 搬来搬去，
 * 点确定才真正执行 —— 装扩展是重操作（postgis 要建几百个函数），
 * 点一下发一条容易点出一堆半成品；批量确认让用户能先看清自己要做什么。
 */
const props = defineProps<{
  modelValue: boolean
  connId?: string
  /** 右键的那个库；PG 的连接绑库，这里决定去哪个库里查 */
  database?: string
  /** 标题里给个人能认的名字 */
  connName?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  /** 请求关闭标签（× / 应用完成） */
  close: []
  /** 装 / 卸成功：外面据此刷新函数清单（扩展会带来大量函数） */
  changed: []
}>()

const store = useAppStore()

const loading = ref(false)
const applying = ref(false)
/** 服务端能不能管扩展（读不到目录表时给原因） */
const unsupported = ref('')

/** 左栏：还没装。右栏：已经装上 */
const left = ref<ExtensionItem[]>([])
const right = ref<ExtensionItem[]>([])

/** 待执行的两组变更，点确定时才发给服务端 */
const toInstall = ref<string[]>([])
const toRemove = ref<string[]>([])

const selLeft = ref('')
const selRight = ref('')
const filter = ref('')
const errors = ref<string[]>([])

/*
 * 不再缓存 sessionId：扩展对话框可能开着好一会儿，会话过期后 `sid.value` 就是个
 * 死值，表现为"点应用没反应"。现在每次读/装/卸都经 `store.withSid` 现取。
 */

const shownLeft = computed(() => {
  const k = filter.value.trim().toLowerCase()
  if (!k) return left.value
  // 名字和注释都搜：用户常常记得"能做模糊匹配的那个"却记不住 unaccent
  return left.value.filter(
    (x) =>
      x.name.toLowerCase().includes(k) || (x.comment ?? '').toLowerCase().includes(k)
  )
})

const pendingCount = computed(() => toInstall.value.length + toRemove.value.length)

async function load(): Promise<void> {
  errors.value = []
  toInstall.value = []
  toRemove.value = []
  selLeft.value = ''
  selRight.value = ''
  filter.value = ''
  left.value = []
  right.value = []
  unsupported.value = ''

  loading.value = true
  try {
    const list = await store.withSid(props.connId, (s) =>
      window.api.db.extensions(s, props.database || undefined)
    )
    if (!list.supported) {
      unsupported.value = list.reason || '当前数据库不支持扩展管理'
      return
    }
    left.value = list.available
    right.value = list.installed
  } catch (err) {
    unsupported.value = (err as Error).message
      .replace(/^Error invoking remote method '[^']+': /, '')
      .replace(/^Error: /, '')
  } finally {
    loading.value = false
  }
}

// 随标签挂载即加载。扩展表单是一次性的（每次打开都重读目录），
// App 用 editorKey 的代数在重开时重挂本组件，所以这里 immediate 即可。
watch(
  () => [props.connId, props.database],
  () => {
    void load()
  },
  { immediate: true }
)

/** 按名字插入，保持两栏都是字母序 —— 搬完一项就跳到末尾会找不到刚动的那个 */
function insertSorted(arr: ExtensionItem[], item: ExtensionItem): void {
  const i = arr.findIndex((x) => x.name.localeCompare(item.name) > 0)
  if (i < 0) arr.push(item)
  else arr.splice(i, 0, item)
}

function moveRight(item?: ExtensionItem): void {
  const target = item ?? left.value.find((x) => x.name === selLeft.value)
  if (!target) return
  const i = left.value.findIndex((x) => x.name === target.name)
  if (i >= 0) left.value.splice(i, 1)
  insertSorted(right.value, target)

  // 刚撤销掉的卸载要抵消，否则"点了又点回来"会真的去删一遍
  const r = toRemove.value.indexOf(target.name)
  if (r >= 0) toRemove.value.splice(r, 1)
  else if (!toInstall.value.includes(target.name)) toInstall.value.push(target.name)

  selLeft.value = ''
  selRight.value = target.name
}

function moveLeft(item?: ExtensionItem): void {
  const target = item ?? right.value.find((x) => x.name === selRight.value)
  if (!target) return
  const i = right.value.findIndex((x) => x.name === target.name)
  if (i >= 0) right.value.splice(i, 1)
  insertSorted(left.value, target)

  const a = toInstall.value.indexOf(target.name)
  if (a >= 0) toInstall.value.splice(a, 1)
  else if (!toRemove.value.includes(target.name)) toRemove.value.push(target.name)

  selRight.value = ''
  selLeft.value = target.name
}

/** 已安装但版本落后于可用版本 —— 提示一句，但这次不做升级（要指定版本，另说） */
function upgradable(x: ExtensionItem): boolean {
  return !!x.installedVersion && !!x.version && x.installedVersion !== x.version
}

async function apply(): Promise<void> {
  if (!pendingCount.value) {
    emit('close')
    return
  }

  applying.value = true
  errors.value = []
  const failed: string[] = []
  let done = 0

  try {
    // 整批共用一个会话：会话过期就现连一次，不会装着装着变成"每条都在报会话已断开"
    await store.withSid(props.connId, async (s) => {
      // 先卸后装：卸载失败不影响后面的安装，各自独立报错
      for (const name of [...toRemove.value]) {
        try {
          await window.api.db.extensionRemove(s, props.database || undefined, name)
          done++
        } catch (err) {
          failed.push(errText(err))
        }
      }
      for (const name of [...toInstall.value]) {
        try {
          await window.api.db.extensionInstall(s, props.database || undefined, name)
          done++
        } catch (err) {
          failed.push(errText(err))
        }
      }
    })
  } catch (err) {
    // 连不上 / 中途断链：一条都没发出去时也要让人看见原因
    failed.push(errText(err))
  }
  applying.value = false

  if (failed.length) {
    errors.value = failed
    // 有失败就按服务端的真实状态重来一次，别让界面继续显示"已装/已卸"
    await load()
    errors.value = failed
    if (done) emit('changed')
    /*
     * 这里刻意不弹 toast。
     *
     * 面板下方那块「以下操作没有成功」已经把每一条原文列全了；再补一句
     * 「N 项没成功，详见下方」，同一个失败在一屏里出现两次（右上角红条 + 列表），
     * 看着像失败了两回，还多了一步关提示的动作。
     */
    return
  }

  emit('changed')
  emit('close')
  ElMessage.success(done ? `已更新 ${done} 个扩展` : '没有需要应用的改动')
}

function errText(err: unknown): string {
  return (err as Error).message
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
}

/** 双击直接搬，不用先选中再找按钮 */
function onDblLeft(x: ExtensionItem): void {
  moveRight(x)
}
function onDblRight(x: ExtensionItem): void {
  moveLeft(x)
}

// 打开时把焦点给左栏列表，方便直接上下键 + 回车（随标签挂载后焦点默认在别处）
const leftBox = ref<HTMLElement | null>(null)
watch(
  () => props.modelValue,
  async (v) => {
    if (!v) return
    await nextTick()
    leftBox.value?.focus()
  },
  { immediate: true }
)
</script>

<template>
  <EditorFrame @close="emit('close')">
    <template #bar>
      <div class="tb">
        <button
          v-if="!unsupported"
          class="tbtn save"
          :disabled="loading || applying"
          title="执行选中的安装 / 卸载"
          @click="apply"
        >
          <el-icon :class="{ 'thbd-spin': applying }"><Loading v-if="applying" /><Aim v-else /></el-icon><span>{{ applying ? '应用中…' : '应用' }}</span>
        </button>
        <span v-if="pendingCount" class="pending">
          待应用：{{ pendingCount }} 项
          <span v-if="toInstall.length">· 安装 {{ toInstall.length }}</span>
          <span v-if="toRemove.length">· 卸载 {{ toRemove.length }}</span>
        </span>
      </div>
    </template>

    <div class="ext-sub">
      <span class="who">
        {{ connName || '当前连接' }}
        <span class="sep">·</span>
        <span class="mono">{{ database || '(默认库)' }}</span>
      </span>
      <span class="tip">改动在点「应用」后生效</span>
    </div>

    <!-- 读不到扩展目录：这不是空列表，是没这功能或没权限，得说清 -->
    <div v-if="unsupported" class="ext-void">
      <p class="vt">无法管理扩展</p>
      <p class="vd">{{ unsupported }}</p>
    </div>

    <div v-else class="ext-body">
      <!-- 可用 -->
      <section class="pane">
        <header class="pane-hd">
          <span class="pt">可用</span>
          <span class="pn">{{ shownLeft.length }}</span>
        </header>
        <div class="pane-filter">
          <input v-model="filter" class="flt" placeholder="按名字或说明筛选" spellcheck="false" />
        </div>
        <div ref="leftBox" class="list" tabindex="0">
          <div v-if="loading" class="empty">正在读取扩展目录…</div>
          <div v-else-if="!shownLeft.length" class="empty">
            {{ filter ? '没有匹配的扩展' : '全部扩展都已安装' }}
          </div>
          <div
            v-for="x in shownLeft"
            :key="x.name"
            class="row"
            :class="{ on: selLeft === x.name }"
            :title="x.comment || x.name"
            @click="selLeft = x.name"
            @dblclick="onDblLeft(x)"
          >
            <span class="nm">{{ x.name }}</span>
            <span class="ver">{{ x.version }}</span>
          </div>
        </div>
        <footer class="pane-ft">双击直接装到右边</footer>
      </section>

      <!-- 中间的搬运按钮 -->
      <div class="mid">
        <button class="mv" :disabled="!selLeft" title="安装选中项" @click="moveRight()">
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
              d="M5.5 3.5 L10.5 8 L5.5 12.5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <button class="mv" :disabled="!selRight" title="卸载选中项" @click="moveLeft()">
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
              d="M10.5 3.5 L5.5 8 L10.5 12.5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
      </div>

      <!-- 已安装 -->
      <section class="pane">
        <header class="pane-hd">
          <span class="pt">已安装</span>
          <span class="pn">{{ right.length }}</span>
        </header>
        <div class="pane-filter">
          <span class="flt-static">这些扩展已经装在这个库里</span>
        </div>
        <div class="list">
          <div v-if="loading" class="empty">正在读取扩展目录…</div>
          <div v-else-if="!right.length" class="empty">这个库还没装任何扩展</div>
          <div
            v-for="x in right"
            :key="x.name"
            class="row"
            :class="{ on: selRight === x.name }"
            :title="x.comment || x.name"
            @click="selRight = x.name"
            @dblclick="onDblRight(x)"
          >
            <span class="nm">
              {{ x.name }}
              <span v-if="upgradable(x)" class="bdg" :title="`可升级到 ${x.version}`">可升级</span>
            </span>
            <span class="ver">{{ x.installedVersion || x.version }}</span>
          </div>
        </div>
        <footer class="pane-ft">双击移回左边即卸载</footer>
      </section>
    </div>

    <!-- 失败明细：一次可能失败好几个，全列出来，别让用户一个个试 -->
    <div v-if="errors.length" class="ext-errs">
      <p class="eh">以下操作没有成功（其余已生效）：</p>
      <p v-for="(e, i) in errors" :key="i" class="ei">{{ e }}</p>
    </div>

  </EditorFrame>
</template>

<style scoped>
.ext-sub {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--text-dim);
}
.ext-sub .sep {
  color: var(--text-faint);
  margin: 0 2px;
}
.ext-sub .mono {
  font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace);
  color: var(--text);
}
.ext-sub .tip {
  margin-left: auto;
  color: var(--text-faint);
}

.ext-body {
  display: flex;
  gap: 10px;
  flex: 1;
  min-height: 320px;
}
.pane {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  overflow: hidden;
}
.pane-hd {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border-soft);
  background: var(--bg-panel-2);
}
.pane-hd .pt {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.pane-hd .pn {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.pane-filter {
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-soft);
}
.flt {
  width: 100%;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-panel);
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.flt:focus {
  border-color: var(--accent-line);
}
.flt-static {
  display: block;
  height: 24px;
  line-height: 24px;
  font-size: 11px;
  color: var(--text-faint);
}

.list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  outline: none;
}
.list::-webkit-scrollbar {
  width: 10px;
}
.list::-webkit-scrollbar-thumb {
  background: var(--scroll-thumb);
  border-radius: 5px;
  border: 2px solid transparent;
  background-clip: content-box;
}
.list::-webkit-scrollbar-thumb:hover {
  background: var(--scroll-thumb-hover);
  background-clip: content-box;
}
.empty {
  padding: 18px 12px;
  font-size: 12px;
  color: var(--text-faint);
  text-align: center;
}

.row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 24px;
  padding: 0 10px;
  font-size: 12px;
  cursor: default;
  user-select: none;
}
.row:hover {
  background: var(--bg-hover);
}
.row.on {
  background: var(--accent-soft);
  color: var(--text);
}
.row .nm {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace);
}
.row .ver {
  flex: 0 0 auto;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace);
}
.bdg {
  display: inline-block;
  margin-left: 6px;
  padding: 0 4px;
  height: 14px;
  line-height: 14px;
  border-radius: 3px;
  font-size: 10px;
  font-family: inherit;
  color: var(--warn);
  background: rgba(251, 191, 36, 0.12);
  vertical-align: 1px;
}

.pane-ft {
  padding: 5px 10px;
  border-top: 1px solid var(--border-soft);
  font-size: 11px;
  color: var(--text-faint);
  background: var(--bg-panel-2);
}

.mid {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
}
.mv {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-panel-2);
  color: var(--text-dim);
  cursor: pointer;
}
.mv:hover:not(:disabled) {
  background: var(--bg-active);
  border-color: var(--accent-line);
  color: var(--accent);
}
.mv:disabled {
  opacity: 0.35;
  cursor: default;
}

.ext-void {
  padding: 40px 24px;
  text-align: center;
  border: 1px dashed var(--border);
  border-radius: 6px;
  background: var(--bg);
}
.ext-void .vt {
  margin: 0 0 6px;
  font-size: 13px;
  color: var(--text);
}
.ext-void .vd {
  margin: 0;
  font-size: 12px;
  color: var(--text-dim);
  line-height: 1.6;
  word-break: break-word;
}

.ext-errs {
  margin-top: 10px;
  padding: 8px 10px;
  max-height: 120px;
  overflow: auto;
  border: 1px solid rgba(248, 113, 113, 0.35);
  border-radius: 5px;
  background: rgba(248, 113, 113, 0.08);
}
.ext-errs .eh {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--danger);
}
.ext-errs .ei {
  margin: 2px 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-dim);
  word-break: break-word;
}

.pending {
  margin-right: 12px;
  font-size: 12px;
  color: var(--text-dim);
}
</style>
