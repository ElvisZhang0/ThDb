<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { WorkspaceTab } from '../stores/app'
import { canCloseTab } from '../utils/closeGuard'
import { updateState } from '../utils/update-state'
import UiIcon from './UiIcon.vue'
import { sourceKindText } from '../utils/sourceLabel'

const props = defineProps<{
  tabs: WorkspaceTab[]
  activeId: string
}>()

const emit = defineEmits<{
  activate: [id: string]
  close: [id: string]
  'close-others': [id: string]
  'close-right': [id: string]
  'close-all': []
  'new-query': []
  settings: []
  about: []
  update: []
}>()

/* ------------------------------------------------------------ 连接色点 */

/**
 * 每个连接一个固定色。
 *
 * 多连接同时开着时，标签上光有表名分不清"这属于哪个库" ——
 * 色点取同一份色板，树、标签、状态栏都能对上，扫一眼就知道哪几个标签是一家。
 * 按连接首次出现的顺序取色，同一个连接在一个会话里颜色不会变。
 */
const PALETTE = ['#0D9488', '#6366F1', '#DC2626', '#D97706', '#7C3AED', '#0891B2', '#DB2777']

const colorMap = computed(() => {
  const m = new Map<string, string>()
  for (const t of props.tabs) {
    if (!m.has(t.connId)) m.set(t.connId, PALETTE[m.size % PALETTE.length])
  }
  return m
})

function colorOf(connId: string): string {
  return colorMap.value.get(connId) ?? '#94A3B8'
}

/* ------------------------------------------------------------ 位置串 */

/**
 * 有「模式」这一层的数据库。MySQL / Redis 只有库，没有模式。
 *
 * Oracle 也算：它没有「库」这一层，模式（= 用户）就是唯一能把两张同名表分开的东西，
 * 标签上必须写出来（`FREEPDB1.SYSTEM` 这种，前面的库名是连接里的服务名）。
 */
const SCHEMA_KINDS = new Set(['postgres', 'kingbase', 'dm', 'oracle'])

/**
 * 标签的位置串：`数据库.模式`。
 *
 * 一个库里常有好几个模式（public / gis / business），光写库名等于没说 ——
 * 两张同名表落在不同模式下，看标签根本分不出来，得靠位置串。
 * 没有模式这一层的库只写库名。
 */
function locOf(t: WorkspaceTab): string {
  const db = t.database ?? ''
  const sch = t.schema ?? ''
  // MySQL 的 table 标签会把库名塞进 schema 兜底，别写两遍
  if (sch && sch !== db && SCHEMA_KINDS.has(t.dbKind)) return db ? `${db}.${sch}` : sch
  return db || t.subtitle || ''
}

/**
 * 悬停提示里的完整定位串：`（连接名）数据库.模式.表名`。
 *
 * 标签自己只写 `库.模式`（表名已经在标题上了），可一个模式里常有好几张同前缀的表，
 * 光标停上去看不出到底打开的是哪一张 —— 提示里得把表名也带上。
 * 连接名放最前面并加括号：两台都叫「206」的连接（PG 一台、Redis 一台）
 * 光看库名分不出来。
 */
function fullPath(t: WorkspaceTab): string {
  const loc = locOf(t)
  const head = loc ? `（${t.connName}）${loc}` : `（${t.connName}）`
  // 只有数据表 / 视图标签才有"表名"这一层；查询、Redis 库标签没有
  if (t.kind === 'table') return `${head}.${t.table || t.title}`
  // 定义标签要把"视图 / 函数"写出来：标题只有对象名，光看名字分不出是哪一类
  if (t.kind === 'source') {
    const kind = sourceKindText(t.source?.objectKind)
    return `${kind} ${t.title} · ${head}`
  }
  return `${t.title} · ${head}`
}

/** 定义标签里改了没存 —— 标签上点个小点，别等到关掉才发现丢了一段 SQL */
function isDirty(t: WorkspaceTab): boolean {
  return t.kind === 'source' && t.sql !== (t.origin ?? '')
}

/**
 * 关标签前问一句（只对改过没存的定义标签）。
 *
 * 逻辑在 utils/closeGuard 里，Ctrl + W 走的是同一份 —— 两条关闭路径
 * 各写一份的话，迟早有一条漏掉确认。
 */
async function askClose(id: string): Promise<void> {
  const t = props.tabs.find((x) => x.id === id)
  const ok = await canCloseTab(t)
  if (ok) emit('close', id)
}

/* -------------------------------------------------------------- 滚动 */

const strip = ref<HTMLDivElement | null>(null)

/** 激活的标签必须露出来 —— 用全部标签菜单跳过去时尤其重要 */
watch(
  () => props.activeId,
  async () => {
    await nextTick()
    strip.value?.querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
)

function scrollBy(dir: number): void {
  strip.value?.scrollBy({ left: dir * 240, behavior: 'smooth' })
}

/* ------------------------------------------------------------ 标签右键 */

const menu = ref<{ x: number; y: number; id: string } | null>(null)
const menuEl = ref<HTMLDivElement | null>(null)

function onTabContextMenu(e: MouseEvent, t: WorkspaceTab): void {
  e.preventDefault()
  emit('activate', t.id)
  // 菜单靠边时往回缩，别一半挂在窗口外面
  menu.value = {
    x: Math.min(e.clientX, window.innerWidth - 190),
    y: Math.min(e.clientY, window.innerHeight - 190),
    id: t.id
  }
}

function closeMenu(): void {
  menu.value = null
}

/**
 * 右键菜单项的统一出口：先关菜单，再干活。
 *
 * **id 必须当参数传进来，不能在回调里现读 `menu.id`。**
 * 关菜单会把 `menu.value` 置成 null，而回调体是**之后**才执行的 ——
 * 在回调里写 `menu!.id` 读到的是 `null.id`，抛 TypeError 之后 emit 根本发不出去，
 * 表现就是"菜单能弹、点哪项都没反应"（四项里最先炸的就是它，
 * 所以看起来像"部分项无效"）。
 */
function menuAction(id: string, fn: (id: string) => void): void {
  closeMenu()
  fn(id)
}

/* ------------------------------------------------------- 全部标签下拉 */

const allOpen = ref(false)
const allEl = ref<HTMLDivElement | null>(null)

function toggleAll(): void {
  allOpen.value = !allOpen.value
}

function pickFromAll(id: string): void {
  allOpen.value = false
  emit('activate', id)
}

/* ------------------------------------------------------- 应用级菜单 */

/**
 * 设置 / 关于放在标签栏最右端的齿轮里。
 *
 * 这两个动作作用的对象是整个 App，不属于任何一次查询、也不属于某个连接，
 * 所以既不能挂在编辑器头上（那里是"我现在在哪儿写 SQL"），
 * 也不该单独占一条横栏 —— 一条只为两个按钮存在的栏，本身就在抢标签和数据的空间。
 * 右上角齿轮是这个位置唯一的惯例：找不到的人会先看这里。
 */
const appOpen = ref(false)
const appEl = ref<HTMLDivElement | null>(null)

function pickApp(what: 'settings' | 'about' | 'update'): void {
  appOpen.value = false
  // emit 的重载按字面量收窄，联合类型传不进去，只能分开写
  if (what === 'settings') emit('settings')
  else if (what === 'update') emit('update')
  else emit('about')
}

/** 有新版本未处理时，齿轮和菜单项都挂个红点；用户看过一次就消掉 */
const hasUpdate = computed(() => !!updateState.result?.hasUpdate && !updateState.launched)

/* 点空白处收起菜单 / 下拉 */
function onDocMouseDown(e: MouseEvent): void {
  const target = e.target as Node
  if (menu.value && !menuEl.value?.contains(target)) closeMenu()
  if (allOpen.value && !allEl.value?.contains(target)) allOpen.value = false
  if (appOpen.value && !appEl.value?.contains(target)) appOpen.value = false
}

onMounted(() => document.addEventListener('mousedown', onDocMouseDown))
onBeforeUnmount(() => document.removeEventListener('mousedown', onDocMouseDown))
</script>

<template>
  <div class="tabs-bar">
    <button class="new" title="新建查询（Ctrl / ⌘ + N）" @click="emit('new-query')">
      <UiIcon name="plus" />
      <span>创建查询</span>
    </button>

    <div ref="strip" class="strip">
      <div
        v-for="t in tabs"
        :key="t.id"
        class="tab"
        :class="{ on: t.id === activeId }"
        :title="fullPath(t)"
        @click="emit('activate', t.id)"
        @contextmenu="onTabContextMenu($event, t)"
      >
        <span class="dot" :style="{ background: colorOf(t.connId) }" />
        <span class="title">{{ t.title }}</span>
        <!-- 同一张表可能同时开着「数据」和「地图」两个标签，标题一模一样 —— 用一个小徽标分开 -->
        <span v-if="t.kind === 'map'" class="kbadge">地图</span>
        <span v-if="isDirty(t)" class="dirty" title="有未保存的改动" />
        <span v-if="locOf(t)" class="sub">{{ locOf(t) }}</span>
        <span v-if="t.running" class="run" title="正在执行" />
        <button class="x" aria-label="关闭标签" @click.stop="askClose(t.id)">
          <UiIcon name="close" />
        </button>
      </div>
    </div>

    <div class="ovf">
      <button class="obtn" title="向左滚动" @click="scrollBy(-1)">
        <UiIcon name="chevron-left" />
      </button>
      <button class="obtn" title="向右滚动" @click="scrollBy(1)">
        <UiIcon name="chevron-right" />
      </button>
      <div ref="allEl" class="allwrap">
        <button class="obtn" title="全部标签" @click="toggleAll">
          <UiIcon name="chevron-down" />
        </button>
        <div v-if="allOpen" class="all-list">
          <div
            v-for="t in tabs"
            :key="t.id"
            class="all-item"
            :class="{ on: t.id === activeId }"
            @click="pickFromAll(t.id)"
          >
            <span class="dot" :style="{ background: colorOf(t.connId) }" />
            <span class="atitle">{{ t.title }}</span>
            <span class="asub">{{ locOf(t) || t.connName }}</span>
            <button class="x" aria-label="关闭标签" @click.stop="askClose(t.id)">
              <UiIcon name="close" />
            </button>
          </div>
          <div v-if="!tabs.length" class="all-empty">没有打开的标签</div>
        </div>
      </div>
    </div>

    <!-- 应用级入口：跟标签操作隔一条竖线，避免被当成"再来一个标签按钮" -->
    <span class="vsep" />
    <div ref="appEl" class="appwrap">
      <button class="obtn gear" :title="hasUpdate ? '有新版本可用 · 设置 / 关于' : '设置 / 关于'" @click="appOpen = !appOpen">
        <UiIcon name="tune" />
        <span v-if="hasUpdate" class="upd-dot" />
      </button>
      <div v-if="appOpen" class="app-menu">
        <button class="app-item" @click="pickApp('settings')">
          <UiIcon name="tune" />
          <span>设置</span>
        </button>
        <button class="app-item" @click="pickApp('update')">
          <UiIcon name="info" />
          <span>检查更新</span>
          <span v-if="hasUpdate" class="upd-dot" />
        </button>
        <button class="app-item" @click="pickApp('about')">
          <UiIcon name="info" />
          <span>关于 ThBD</span>
        </button>
      </div>
    </div>

    <!-- 右键菜单：单个 × 之外的批量关闭 -->
    <div
      v-if="menu"
      ref="menuEl"
      class="ctx"
      :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
    >
      <button class="ctx-item" @click="menuAction(menu.id, askClose)">关闭</button>
      <button class="ctx-item" @click="menuAction(menu.id, (id) => emit('close-others', id))">
        关闭其它标签
      </button>
      <button class="ctx-item" @click="menuAction(menu.id, (id) => emit('close-right', id))">
        关闭右侧标签
      </button>
      <div class="ctx-sep" />
      <button class="ctx-item danger" @click="menuAction(menu.id, () => emit('close-all'))">
        全部关闭
      </button>
    </div>
  </div>
</template>

<style scoped>
.tabs-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 8px 0 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
}

/* 创建查询：动作入口，和标签分开放 —— 否则会被误认成"第一个标签" */
.new {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.new:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.new .ui-icon {
  color: var(--text-dim);
}
.new:hover .ui-icon {
  color: var(--accent);
}

/* 标签条：不压缩宽度（一缩就分不清表名），装不下就横向滚 */
.strip {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  display: flex;
  align-items: flex-end;
  gap: 3px;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.strip::-webkit-scrollbar {
  height: 0;
}

.tab {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 240px;
  height: 30px;
  padding: 0 8px 0 9px;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  background: var(--bg-panel-2);
  color: var(--text-dim);
  font-size: 12px;
  cursor: pointer;
  user-select: none;
  /* 未激活的标签靠"底色差一档"区分，不画边框 —— 十几个标签一起画边框会糊成一片 */
  border-top: 2px solid transparent;
}
.tab:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.tab.on {
  height: 34px;
  background: var(--bg);
  color: var(--text);
  border-top-color: var(--accent);
  /* 和下方内容区连成一片：靠这一条盖住容器底边 */
  margin-bottom: -1px;
  padding-bottom: 1px;
}

.dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.title {
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tab.on .title {
  font-weight: 500;
}

/*
 * 标签种类徽标（目前只有「地图」）。
 *
 * 同一张表的「查看数据」和「地图查看」标题完全一样，关错标签是常事。
 * 做成 9px 的小方块而不是加个图标：标签栏本来就窄，图标认不出来还占 16px。
 */
.kbadge {
  flex: 0 0 auto;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 9.5px;
  line-height: 14px;
  letter-spacing: 0.02em;
}

.sub {
  flex: 0 0 auto;
  /* 要放得下「库名.模式名」，92px 会把后半个模式名截掉 */
  max-width: 112px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  color: var(--text-faint);
}
/*
 * 副标题（库名）只在激活标签上露出来。
 *
 * 十几个标签并排时，每个都带一截库名会把标题挤成省略号 ——
 * 而"我在哪个库"这个信息，看激活的那一个就够了，其余靠色点区分连接。
 */
.tab:not(.on) .sub {
  display: none;
}

.run {
  flex: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 1.5px solid var(--accent);
  border-right-color: transparent;
  animation: spin 0.8s linear infinite;
}

/*
 * 未保存的小点。
 *
 * 和 .run 那个转圈圈刻意做成两种东西：空心转 = 正在跑，实心静 = 还没落地。
 * 尺寸取 5px —— 比连接色点（6px）小一点，它说的是"这一份内容的状态"，
 * 不该跟"这是哪个连接"抢同一档注意力。
 */
.dirty {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/*
 * 关闭按钮。
 *
 * 跟标签栏的 ‹ › ▾ ⚙ 用同一套：透明底 + 圆角 + hover 才浮出一层底色，
 * 提示走标签自己的 title（气泡里是完整路径），不给它单独写 title ——
 * 一个 18px 的小叉上再挂一句"关闭标签"，气泡跟着鼠标在标签右端闪，
 * 跟同一个标签别处弹出的内容不是一回事，看着像两个按钮。
 */
.x {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.1s, background 0.1s, color 0.1s;
}
.tab:hover .x,
.tab.on .x,
.all-item:hover .x {
  opacity: 1;
}
/* 激活标签上那个叉一直露在外面，淡灰会显得像没启用 */
.tab.on .x {
  color: var(--text-dim);
}
/* 整条标签已经是 --bg-hover，叉自己再用同色等于没有反馈，深一档 */
.x:hover {
  background: var(--bg-active);
  color: var(--text);
}

/* ---------------------------------------------------- 溢出控制 */
.ovf {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 2px;
}
/*
 * 溢出键 / 齿轮的公共外壳。
 *
 * 从 20×22 放到 24×24：这几个按钮原来是「‹ › ▾」三个字符，12px 字号落在
 * 一个 40px 高的标签条里，细得几乎看不出是按钮，而它们旁边就是 26px 的
 * 「创建查询」和 30px 的标签 —— 一排里只有这几个是"点不中的小东西"。
 * 图标统一换 16px 的 UiIcon（1:1 分辨率，见 UiIcon 里的四条规则），
 * 盒子跟着放大到 24，点得中、也压得住旁边的标签。
 */
.obtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  font-family: inherit;
  cursor: pointer;
}
.obtn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.allwrap {
  position: relative;
}
.all-list {
  position: absolute;
  right: 0;
  top: 26px;
  z-index: 3000;
  width: 240px;
  max-height: 300px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
}
.all-item {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.all-item:hover {
  background: var(--bg-hover);
}
.all-item.on {
  background: var(--bg-active);
}
.atitle {
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.asub {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  color: var(--text-faint);
  text-align: right;
}
.all-empty {
  padding: 8px 6px;
  font-size: 11px;
  color: var(--text-faint);
}

/* ---------------------------------------------------- 应用级菜单 */
/* 竖线：左边是"跟标签有关"的操作，右边是"跟这个 App 有关"的操作 */
.vsep {
  flex: 0 0 auto;
  width: 1px;
  height: 16px;
  margin: 0 2px;
  background: var(--border);
}
.appwrap {
  position: relative;
  flex: 0 0 auto;
}
/* 齿轮比 ‹ › ▾ 那几个字形按钮重一档，否则看着像第四个小箭头 */
.gear {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
}
/* 更新提示点：用青色而不是红色，红色在这套界面里是"错误 / 断开" */
.upd-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}
.gear .upd-dot {
  position: absolute;
  top: 2px;
  right: 2px;
  box-shadow: 0 0 0 1px var(--bg-panel);
}
.app-menu {
  position: absolute;
  right: 0;
  top: 26px;
  z-index: 3000;
  width: 148px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
}
.app-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  height: 26px;
  padding: 0 7px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.app-item .ui-icon {
  flex: 0 0 auto;
  color: var(--text-dim);
}
.app-item:hover {
  background: var(--bg-hover);
}
.app-item:hover .ui-icon {
  color: var(--accent);
}

/* ---------------------------------------------------- 右键菜单 */
.ctx {
  position: fixed;
  z-index: 4000;
  min-width: 176px;
  padding: 5px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
}
.ctx-item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.ctx-item:hover:not(:disabled) {
  background: var(--bg-active);
}
.ctx-item:disabled {
  opacity: 0.4;
  cursor: default;
}
.ctx-item.danger {
  color: var(--danger);
}
.ctx-item.danger:hover {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
}
.ctx-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--border);
}
</style>
