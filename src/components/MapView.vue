<script setup lang="ts">
/**
 * 地图查看面板。
 *
 * 结构跟「查看数据」对齐，只是把表格换成地图：
 *   顶部   过滤条 —— 和表数据用的是同一个 FilterBar、同一份 FilterState
 *   地图   占满整块（MapCanvas）
 *   浮层   左上：空间字段切换 / 统计 / 告警；右下：底图切换 / 明暗 / 缩放
 *
 * 原来左侧是一条 208px 的常驻侧栏，地图被挤窄一截，图斑密的时候更难受。
 * 现在这些控件只在需要时才浮出来：**只有一个空间字段时，字段切换那一条根本不渲染**。
 *
 * 为什么过滤条也要复用而不是在地图这边另写一套：用户对"筛出某个街道的图斑"
 * 的期待就是和看表时一样的操作、一样的括号、一样的 AND/OR。两套 UI 会变成
 * 两套行为，最后只有开发者分得清哪边支持什么。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import FilterBar from './FilterBar.vue'
import MapCanvas from './MapCanvas.vue'
import { useAppStore, type MapFeatureItem } from '../stores/app'
import { formatCount } from '../utils/format'
import { isSpatialType } from '../utils/sql'
import type { BaseLayer } from '../utils/geo'

const store = useAppStore()

const tab = computed(() => store.activeTab)
const state = computed(() => tab.value?.map ?? null)
const dark = computed(() => store.theme === 'dark')

const canvasRef = ref<InstanceType<typeof MapCanvas> | null>(null)

/** 选中的要素：属性弹窗的内容。换字段 / 换过滤条件 / 重取数据都要清掉 */
const selected = ref<MapFeatureItem | null>(null)

const base = ref<BaseLayer>('vector')

/*
 * 底图明暗。
 *
 * 默认跟主题走：深色界面配亮底图，晚上看图很刺眼 —— 高德又没给暗色瓦片地址，
 * 所以在这里把瓦片压暗（见 MapCanvas.tileFilter）。留一个按钮是因为"暗化"
 * 对彩色地物是有失真的：核地类边界时有人就愿意看原色，不能焊死成暗色。
 */
const dimOn = ref(store.theme === 'dark')
watch(
  () => store.theme,
  (t) => {
    // 换主题时回到默认：深色暗化、浅色原色。别把上一次的手动选择带到相反的主题里
    dimOn.value = t === 'dark'
  }
)
const dimBase = computed(() => store.theme === 'dark' && dimOn.value)

/**
 * 天地图 Key：一次填、长期用。
 *
 * 存的是本地配置文件（userData），不是这个标签的状态 —— 关掉标签、重启应用都还在，
 * 只有用户自己去改或者清空才会重新问。天地图 Key 是注册来的长期凭证，
 * 每开一张地图就让人输一遍毫无意义。
 */
const tdtKey = computed(() => store.config.settings.tdtKey ?? '')
const keyOpen = ref(false)
const keyDraft = ref('')
/** 弹窗是"第一次要 Key"还是"改 Key"：文案与按钮不一样 */
const keyFirst = ref(false)
/** 存完 Key 之后要切的底图（改 Key 时为 null，保持当前底图不动） */
let pendingBase: BaseLayer | null = null

/** 底图瓦片连续加载失败（多半是 Key 无效 / 域名白名单没放行） */
const tileFail = ref(false)

function isTdt(b: BaseLayer): boolean {
  return b === 'tdt-vec' || b === 'tdt-img'
}

function pickBase(b: BaseLayer): void {
  tileFail.value = false
  if (!isTdt(b) || tdtKey.value) {
    base.value = b
    return
  }
  // 没 Key 就先要 Key：切过去只会是一片空白，人根本不知道差的是什么
  pendingBase = b
  keyFirst.value = true
  keyDraft.value = ''
  keyOpen.value = true
}

function editKey(): void {
  keyFirst.value = false
  keyDraft.value = tdtKey.value
  keyOpen.value = true
}

async function saveKey(): Promise<void> {
  const k = keyDraft.value.trim()
  if (!k) return
  await store.setTdtKey(k)
  keyOpen.value = false
  tileFail.value = false
  const next = pendingBase ?? (isTdt(base.value) ? base.value : null)
  pendingBase = null
  // 赋同一个值也能触发 MapCanvas 的 tdtKey 监听 → 清瓦片缓存、重新拉
  if (next) base.value = next
}

/**
 * Key 形态检查（只提示，不拦）。
 *
 * 天地图的浏览器端 Key 是 32 位十六进制。粘错东西（多一个空格、粘成"服务端 Key"、
 * 或者只复制了半截）时，服务端会回 403，人看到的只是"底图出不来" —— 提前说一句能省一轮排查。
 * 不硬拦是因为规则可能会变，凭形状卡住用户比放过去更糟。
 */
const keyShapeOk = computed(() => /^[0-9a-f]{32}$/i.test(keyDraft.value.trim()))

/**
 * 底图按「来源」分组。
 *
 * 原来是一条平铺的文字带：矢量 / 影像 / 天地 / 天地影 / 空底。五个字并排，
 * 来源（高德还是天地图）藏在前两个字里，"天地影"这种缩写更是只有写代码的人懂；
 * 而且"矢量"和"影像"到底长什么样，只能点一下才知道。高德的做法是缩略图卡片
 * 按来源分组 —— 看一眼瓦片的颜色就认出来了。
 */
const BASE_GROUPS: {
  id: string
  name: string
  items: { id: BaseLayer; label: string; title: string }[]
}[] = [
  {
    id: 'amap',
    name: '高德',
    items: [
      { id: 'vector', label: '标准', title: '高德标准图（路网 + 注记）' },
      { id: 'image', label: '卫星', title: '高德卫星影像' }
    ]
  },
  {
    id: 'tdt',
    name: '天地图',
    items: [
      { id: 'tdt-vec', label: '标准', title: '天地图矢量（CGCS2000，需要 Key）' },
      { id: 'tdt-img', label: '影像', title: '天地图影像（CGCS2000，需要 Key）' }
    ]
  }
]

/**
 * 底图面板的展开状态。
 *
 * 默认展开：第一次打开一张地图，得先看见"这里有几种底图、分别什么样子"。
 * 常看同一类数据的人会把它收起来（右下角就剩一条 26px 的竖条），收起后记住 ——
 * 每次开新标签都自己弹开会很烦。
 */
const LS_PANEL = 'thdb.map.basePanel'
const panelOpen = ref(localStorage.getItem(LS_PANEL) !== '0')

function togglePanel(): void {
  panelOpen.value = !panelOpen.value
  localStorage.setItem(LS_PANEL, panelOpen.value ? '1' : '0')
}

/** 底图版权署名。天地图要求署名，高德没说但一起标上没坏处 */
const attr = computed(() => {
  if (base.value === 'none') return '无底图'
  if (isTdt(base.value)) return '© 天地图 · GS(2024)0650号'
  return '© 高德地图'
})

/**
 * 过滤条能选的列：**去掉空间列**。
 *
 * `geometry like '%…%'` 在 PG 上直接报函数不存在，在 MySQL 上永远 false ——
 * 摆在下拉里只会让人点出一个报错。
 */
const filterCols = computed(() =>
  (tab.value?.target?.cols ?? []).filter((c) => !isSpatialType(c.dataType, tab.value?.dbKind))
)

const view = ref({ zoom: 4, mpp: 0 })

function onView(v: { zoom: number; mpp: number }): void {
  view.value = v
}

/**
 * 比例尺长度。
 *
 * 取"不超过 90px 的最大整数米数"，像 1 / 2 / 5 / 10 … 这样跳 ——
 * 标 137 米这种精确数没人算得出来，地图上的比例尺本来就是给人估读的。
 */
const scaleBar = computed(() => {
  const mpp = view.value.mpp
  if (!mpp || !Number.isFinite(mpp)) return null
  const steps = [
    1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000,
    200000, 500000, 1000000, 2000000
  ]
  let pick = steps[0]
  for (const s of steps) if (s / mpp <= 96) pick = s
  const px = Math.round(pick / mpp)
  return { label: pick >= 1000 ? `${pick / 1000} km` : `${pick} m`, px }
})

const sridText = computed(() => {
  const f = state.value?.fields.find((x) => x.name === state.value?.field)
  if (!f) return ''
  if (f.sridAuto) return `${f.geomType} · SRID 随几何自动转换`
  const srid = f.srid ? `EPSG:${f.srid}` : '未声明 SRID'
  return `${f.geomType} · ${srid}`
})

/**
 * 字段没声明 SRID。
 *
 * 这种列（`geometry(Point)` / SRID=0）里面装的是什么，只有建表的人知道：
 * 可能是经纬度，也可能是米制的投影坐标。我们按经纬度处理 —— 是经纬度就正好，
 * 是米制坐标就会把图斑甩到奇怪的位置，所以必须说一句，别让人以为数据错了。
 */
const sridMissing = computed(() => {
  const f = state.value?.fields.find((x) => x.name === state.value?.field)
  return !!f && !f.srid && !f.sridAuto
})

/**
 * 库里声明了 SRID，但库自己转不了 WGS84。
 *
 * MySQL 的 `ST_Transform` 要求 SRS 定义里带 TOWGS84，国内的 4527 / 4490 基本都没有，
 * 调一次直接报错，只能把米制坐标原样返回。与其让人对着一堆贴在地球角落的图斑猜，
 * 不如在这里说清楚：这张表得先做坐标转换再入库（或换 PG 那边看）。
 */
const sridNoTransform = computed(() => {
  const f = state.value?.fields.find((x) => x.name === state.value?.field)
  return !!f?.noTransform && !sridMissing.value
})

const sridNoTransformText = computed(() => {
  const f = state.value?.fields.find((x) => x.name === state.value?.field)
  return f?.srid ? `EPSG:${f.srid}` : ''
})

function pickField(name: string): void {
  if (!state.value || state.value.field === name) return
  closePop()
  void store.setMapField(name)
}

function refresh(): void {
  closePop()
  void store.reloadMap()
}

/**
 * 弹窗里的属性值：null / 空值就留白（""），不打占位符号。
 *
 * 之前显示 ∅ —— 这个符号不是人人都认得，一堆空列排下来满屏 ∅ 更像渲染坏了，
 * 而且用户就是按"空着"来理解数据库里的 null 的。长文本截断靠 CSS，完整值在 title。
 */
function showVal(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  return String(v)
}

/* ------------------------------------------------------- 属性弹窗的位置 */

/**
 * 属性弹窗跟着图斑走，中心对着点击处、开在上方，像一条 ToolTip。
 *
 * 原来的位置是"和右下角那排控件一起排"的产物 —— 控件搬去右下之后顺手挂上去的，
 * 结果是点哪个图斑都得扭头去看屏幕另一个角，尤其左下 / 左上那些点，
 * 视线要横跨整个地图。现在锚在点击处、水平居中、开在图斑上方。
 *
 * 锚点来自 MapCanvas（它才知道世界坐标 ↔ 屏幕像素怎么换），这里只负责摆放。
 * 三个必须守住的点：
 * ① 上方放不下（点画布顶部那排图斑）才翻到下方 —— 翻的时候箭头跟着换朝向，
 *    否则箭头会指反方向，比没有箭头更误导。
 * ② 收边之后弹窗会偏离锚点，所以箭头单独定位：跟着 left 的收边量一起平移，
 *    始终指着点击的那个点，而不是弹窗自己的中心。
 * ③ **属性多到放不下时压矮弹窗，不挪它**。靠锚点那条边必须钉在 POP_GAP 上，
 *    整块上下收边会让箭头离开图斑、指到旁边空地 —— 这正是"字段一多箭头就不准"的病根。
 */
const anchor = ref<{ x: number; y: number } | null>(null)
const popEl = ref<HTMLDivElement | null>(null)
const stageEl = ref<HTMLElement | null>(null)
/** 画布可视区：决定往哪边翻、左右最多能放到哪 */
const stageW = ref(0)
const stageH = ref(0)
/** 弹窗高度（内容决定）：测一次用于判断上方放不放得下，属性条数变了会重测 */
const popH = ref(0)
/**
 * 高度量到之前先藏着。
 *
 * 真高度要等渲染完才知道，可位置一渲染就得给（否则第一帧是错的）。先拿兜底高度摆、
 * 量完再摆一次，属性多的图斑会看到弹窗"先冒出来再跳一下"；藏到量完只多一帧，但不跳。
 */
const popReady = ref(false)

/** 弹窗宽度，必须和 .mv-pop 的 width 一致 */
const POP_W = 268
/** 弹窗和锚点之间留的缝：正好容下箭头，再近就盖住图斑本身的边 */
const POP_GAP = 12
/** 箭头离弹窗左右边缘的最小留白：贴到圆角上会看着像歪了 */
const ARROW_INSET = 16
/** 画布四周的安全边：贴边会被 .mv-stage 的 overflow: hidden 切掉 */
const EDGE = 6
/** 两侧都放不下时弹窗最少留这么高（约等于标题栏）：再矮就只剩一条线，不如不显示 */
const MIN_POP_H = 64

/**
 * 算摆放，返回 null 表示还没锚点。
 *
 * 抽成函数是因为样式和箭头朝向读的是同一套判断 —— 分成两处算，
 * 早晚会有一天弹窗在上、箭头朝上，看着像坏了。
 *
 * 核心不变量：**靠锚点那条边 = 锚点 ∓ POP_GAP**，箭头尖就落在图斑旁边几像素。
 * 空间不够时改的是 maxH（弹窗高度），不是 top。
 */
function placement(): {
  left: number
  top: number
  arrowX: number
  below: boolean
  maxH: number
} | null {
  const a = anchor.value
  if (!a) return null
  const w = stageW.value || 900
  const h = stageH.value || 600
  const ph = popH.value || 220

  // 锚点上下各能匀出多少（都要扣掉缝隙和画布安全边）
  const spaceAbove = a.y - POP_GAP - EDGE
  const spaceBelow = h - EDGE - (a.y + POP_GAP)

  // 上方优先：ToolTip 的常规位置，而且点图斑时视线往上抬比往下自然（下方常被控件占着）。
  // 上方放不下再看下方；两边都放不下就挑宽的那边，靠压缩高度收场（见 maxH）。
  const below = ph <= spaceAbove ? false : ph <= spaceBelow ? true : spaceBelow > spaceAbove
  const room = Math.max(MIN_POP_H, below ? spaceBelow : spaceAbove)
  // 兜底的 62% 画布高度：属性几十条时别把整张地图糊住，超出的部分内部滚动
  const maxH = Math.min(ph, room, Math.round(h * 0.62))

  const top = below ? a.y + POP_GAP : a.y - POP_GAP - maxH
  // 兜底：room 被抬到 MIN_POP_H 时（画布极矮）才会生效，最多差 MIN_POP_H
  const clampedTop = Math.min(Math.max(EDGE, top), Math.max(EDGE, h - maxH - EDGE))

  // 水平居中在锚点上；出界就收边，箭头自己再追过去（见 arrowX）
  const left = Math.min(Math.max(EDGE, a.x - POP_W / 2), Math.max(EDGE, w - POP_W - EDGE))
  const arrowX = Math.min(Math.max(ARROW_INSET, a.x - left), POP_W - ARROW_INSET)

  return { left, top: clampedTop, arrowX, below, maxH }
}

const popBelow = computed(() => placement()?.below ?? false)

const popStyle = computed(() => {
  const p = placement()
  if (!p) return { left: '0px', top: '0px', visibility: 'hidden' as const }
  return {
    left: `${Math.round(p.left)}px`,
    top: `${Math.round(p.top)}px`,
    // 属性特别多的图斑靠它压矮（内容自己滚），而不是整块上移（见 placement ③）
    maxHeight: `min(60vh, ${Math.round(p.maxH)}px)`,
    // 箭头位置走自定义属性：CSS 里只有它知道箭头多大，JS 只负责给个 x
    '--pop-arrow-x': `${Math.round(p.arrowX)}px`,
    visibility: popReady.value ? ('visible' as const) : ('hidden' as const)
  }
})

/** 点选了一个要素：内容与锚点一起换，两者必须同源，否则弹窗会开在上一处的旁边 */
function onSelect(f: MapFeatureItem | null, at?: { x: number; y: number }): void {
  const changed = f !== selected.value
  selected.value = f
  anchor.value = f && at ? at : null
  // 换了一个图斑 = 属性条数可能完全不同，高度要重量，量之前先别露脸
  if (changed) {
    popH.value = 0
    popReady.value = false
  }
}

/** 收起弹窗：内容和锚点必须一起清，只清一个会留一个看不见的锚点（下一帧又弹回来） */
function closePop(): void {
  selected.value = null
  anchor.value = null
}

function measureStage(): void {
  const el = stageEl.value
  if (!el) return
  stageW.value = el.clientWidth
  stageH.value = el.clientHeight
}

let stageRO: ResizeObserver | null = null
onMounted(() => {
  measureStage()
  if (stageEl.value) {
    stageRO = new ResizeObserver(measureStage)
    stageRO.observe(stageEl.value)
  }
})
onBeforeUnmount(() => stageRO?.disconnect())

// 内容换了高度就变：选中项一确定就量一次，上方放不放得下用的是这个数
watch(selected, async () => {
  await nextTick()
  measurePop()
})

/**
 * 量弹窗的**自然高度**（标题 + 正文内容），不是 offsetHeight。
 *
 * offsetHeight 读的是被 max-height 压过的值：上一次压矮到 300 之后，回来还是 300，
 * 于是"上边放不下 500"这个判断永远看不到 500 的真值，方向就会来回跳。
 * 正文的 scrollHeight 不受弹窗高度影响，两个加起来才是内容真正要占多少。
 */
function measurePop(): void {
  const el = popEl.value
  if (!el) {
    popH.value = 0
    popReady.value = true
    return
  }
  const head = el.firstElementChild as HTMLElement | null
  const body = el.querySelector('.pop-body') as HTMLElement | null
  const natural = (head?.offsetHeight ?? 0) + (body?.scrollHeight ?? 0) + 2 // 上下各 1px 边框
  popH.value = natural || el.offsetHeight
  popReady.value = true
}

// 数据换了（换字段 / 改过滤 / 重取）：原来选中的要素已经不在屏幕上，弹窗必须跟着关
watch(
  () => [state.value?.field, state.value?.features] as const,
  () => {
    selected.value = null
    anchor.value = null
  }
)
</script>

<template>
  <div v-if="state" class="mapview">
    <!-- 过滤条：和「查看数据」同一个组件、同一份条件，切到表数据那边还在 -->
    <FilterBar v-if="filterCols.length" :key="tab?.id" :columns="filterCols" />

    <div class="mv-body">
      <!-- stageEl 必须挂在 .mv-stage 上：弹窗的 absolute 基准就是它，量它的尺寸才对得上 -->
      <div ref="stageEl" class="mv-stage">
        <MapCanvas
          ref="canvasRef"
          :features="state.features"
          :field="state.field"
          :base="base"
          :dark="dark"
          :dim="dimBase"
          :tdt-key="tdtKey"
          :selected="selected"
          @select="onSelect"
          @anchor="anchor = $event"
          @view="onView"
          @tilefail="tileFail = true"
        />

        <!--
          属性弹窗：开在点中的图斑上方、水平居中，箭头指着那个点（位置见 placement）。
          移出右下角那个竖栈 —— 那里只放跟"看地图"有关的控件，弹窗是"看这一个图斑"。
        -->
        <div
          v-if="selected && anchor"
          ref="popEl"
          class="mv-pop"
          :class="{ below: popBelow }"
          :style="popStyle"
        >
          <div class="pop-h">
            <span>要素属性</span>
            <button title="关闭" @click="closePop">✕</button>
          </div>
          <div class="pop-body">
            <div v-for="k in state.props" :key="k" class="kv">
              <span class="k" :title="k">{{ k }}</span>
              <span class="v selectable" :title="showVal(selected.props[k])">
                {{ showVal(selected.props[k]) }}
              </span>
            </div>
            <p v-if="!state.props.length" class="mv-tip">
              这张表只选了空间字段，没有其它属性 —— 在「查看数据」里能看到全部列。
            </p>
          </div>
        </div>

        <!--
          左上浮层：底图告警 / 空间字段切换 / 统计 / 数据告警。

          原来是一条 208px 的常驻侧栏，图斑本来就密，还被它挤掉一条。这些东西没有
          一个是"必须一直盯着"的：只有 1 个空间字段时连切换都不必出现。所以压成几行
          浮在画布上。整块 pointer-events: none（缝隙里还能拖地图），每条自己再打开响应。
        -->
        <div class="mv-hud" :class="{ 'hud-off': !!state.error }">
          <!-- 底图瓦片全失败：必须给一句话，否则对着空白画布会以为数据没取到 -->
          <div v-if="tileFail" class="mv-banner">
            <span>
              {{ isTdt(base) ? '天地图瓦片加载不出来' : '底图瓦片加载不出来' }} ——
              {{
                isTdt(base)
                  ? 'Key 可能无效，或天地图控制台里的「域名白名单」没有放行（本地调试建议填 *）。'
                  : '检查网络或代理设置。'
              }}
            </span>
            <button v-if="isTdt(base)" class="bb" @click="editKey">更换 Key</button>
            <button v-else class="bb" @click="pickBase('none')">用空底图</button>
          </div>

          <!-- 只有一个空间字段时整条不出现：直接渲染，不需要让人先「选一下」 -->
          <div v-if="state.fields.length > 1" class="hud-row">
            <span class="hud-k">空间字段</span>
            <button
              v-for="f in state.fields"
              :key="f.name"
              class="fp"
              :class="{ on: f.name === state.field }"
              :title="`${f.name} · ${f.type}`"
              @click="pickField(f.name)"
            >{{ f.name }}</button>
          </div>

          <!--
            这里不再有「上限」开关：地图有多少要素就画多少要素，要少画就加过滤条件。
            这一行只留"重取"和这一屏的三个数字（总 / 有几何 / 已绘），
            三个数字对齐着看，就能判断有没有漏画。
          -->
          <div class="hud-row">
            <button
              class="hud-btn"
              :disabled="state.loading"
              title="按当前过滤条件重新取数"
              @click="refresh"
            >重取</button>
            <span class="hud-sep" />
            <span class="hud-st"><i>总</i><b>{{ formatCount(state.total) }}</b></span>
            <span class="hud-st"><i>有几何</i><b>{{ formatCount(state.withGeom) }}</b></span>
            <span class="hud-st"><i>已绘</i><b>{{ formatCount(state.features.length) }}</b></span>
          </div>

          <!--
            不设取数上限，所以「已绘」正常等于「有几何」。少了就只有一个原因：
            库里的几何值不是合法 GeoJSON（ST_AsGeoJSON 给了 null 或坏串），解析时跳过。
          -->
          <!--
            只在一次取数完整结束后才判"解析不出来"：withGeom 在 count 那一步就有了，
            而几何大查询还在跑（loading）时 features 还是空/上一批，这时候比大小会把
            "还没读完"误报成"库里不是合法 GeoJSON"。报错时同理，别在错误遮罩上再叠一条。
          -->
          <p
            v-if="!state.loading && !state.error && state.withGeom > state.features.length"
            class="hud-warn"
          >
            {{ formatCount(state.withGeom - state.features.length) }}
            个要素的几何解析不出来（库里存的值不是合法 GeoJSON），没有画出来。
          </p>
          <p v-if="sridMissing" class="hud-warn">
            没声明 SRID，坐标按经纬度处理。要是库里存的是米制投影坐标，图斑位置会不对。
          </p>
          <p v-if="sridNoTransform" class="hud-warn">
            这个字段是 {{ sridNoTransformText }} 的米制投影坐标，当前库转不了 WGS84
            （MySQL 的 SRS 定义里没有 TOWGS84），画出来位置是错的 —— 得先转成 4326 再入库。
          </p>
        </div>

        <!-- 状态遮罩：加载 / 报错 / 空，三种都别让人对着空白猜 -->
        <div v-if="state.loading" class="mv-mask">
          <span class="spin" />
          <span>正在读取要素…</span>
        </div>
        <div v-else-if="state.error" class="mv-mask err">
          <b>取不到要素</b>
          <pre class="mono">{{ state.error }}</pre>
        </div>
        <div v-else-if="!state.features.length" class="mv-mask">
          <b>{{ state.fields.length ? '当前条件下没有可绘制的要素' : '这个对象没有空间字段' }}</b>
          <span class="dim">
            {{
              state.fields.length
                ? '换个过滤条件，或者确认这个字段的几何值不为空。'
                : state.note || '地图查看需要 geometry / geography 类型的列。'
            }}
          </span>
        </div>

        <!-- 底部：比例尺 + 层级 + 源坐标 + 版权 -->
        <div class="mv-foot">
          <span v-if="scaleBar" class="sc">
            <i :style="{ width: scaleBar.px + 'px' }" />
            <em>{{ scaleBar.label }}</em>
          </span>
          <span class="z">Z {{ view.zoom.toFixed(1) }}</span>
          <span v-if="state.field" class="src">{{ sridText }}</span>
          <span class="spacer" />
          <span class="attr">{{ attr }}</span>
        </div>

        <!--
          右下角：视图控件（属性弹窗 / 底图切换 / 缩放）。

          这是在线地图的通行位置 —— 高德、百度、天地图自己的站点都把"换底图"和
          "缩放"放在右手够得到的地方。原来我们散在右上角，还是一排纯文字按钮：
          五个名字并排摆着，来源（高德还是天地图）得从名字里猜，样式更是点一下才知道。
          现在按来源分组、每张底图给一张缩略图，照高德的样子来。

          这里只放"看地图"的控件；属性弹窗已经跟着点中的图斑走了（见上方 .mv-pop）。
        -->
        <div class="mv-view">
          <div class="mv-ctl">
            <!-- 底图面板：来源分组 + 缩略图卡片 -->
            <div v-show="panelOpen" class="bp">
              <div v-for="g in BASE_GROUPS" :key="g.id" class="bp-row">
                <span class="bp-src">{{ g.name }}</span>
                <button
                  v-for="b in g.items"
                  :key="b.id"
                  class="bp-card"
                  :class="{ on: base === b.id }"
                  :title="b.title"
                  @click="pickBase(b.id)"
                >
                  <!--
                    缩略图是画出来的，不是真瓦片：真瓦片要额外发请求，离线、Key 过期
                    或域名白名单没放行时就变成五个灰框 —— 而"这是不是我要的那张图"
                    恰恰是这时候最需要看清的。画出来的差别没那么真，但永远都在。
                  -->
                  <svg class="bp-thumb" :class="'th-' + b.id" viewBox="0 0 56 36" aria-hidden="true">
                    <rect width="56" height="36" />
                    <path class="g" d="M3 5h15v10H3zM38 3h13v11H38z" />
                    <path class="w" d="M-3 28q15-7 29-3t33-5v10H-3z" />
                    <path class="r" d="M-6 9 27 38M19-6 51 40" />
                    <path class="r2" d="M0 16h56M0 22h56" />
                  </svg>
                  <em>{{ b.label }}</em>
                </button>
                <button
                  v-if="g.id === 'tdt'"
                  class="bp-key"
                  :class="{ set: !!tdtKey }"
                  :title="tdtKey ? '天地图 Key 已保存 · 点开可更换' : '天地图需要 Key · 点这里填写'"
                  @click="editKey"
                >
                  Key
                </button>
              </div>

              <div class="bp-foot">
                <button
                  class="bp-none"
                  :class="{ on: base === 'none' }"
                  title="不加载底图（离线 / 只看图斑时用）"
                  @click="pickBase('none')"
                >
                  无底图
                </button>
                <span class="bp-flex" />
                <!-- 浅色主题里没有"压暗"这回事，整段不出现 -->
                <template v-if="dark">
                  <span class="bp-lb">明暗</span>
                  <span class="bp-seg">
                    <button :class="{ on: !dimOn }" title="底图原色" @click="dimOn = false">
                      亮
                    </button>
                    <button :class="{ on: dimOn }" title="压暗底图（贴合深色界面）" @click="dimOn = true">
                      暗
                    </button>
                  </span>
                </template>
              </div>
            </div>

            <!-- 缩放 + 面板开关：竖排贴边 -->
            <div class="mv-zoom">
              <div class="tg vert">
                <button title="放大" @click="canvasRef?.zoomIn()">+</button>
                <button title="缩小" @click="canvasRef?.zoomOut()">−</button>
                <button class="fit" title="缩放到全部要素" @click="canvasRef?.fitAll()">
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path
                      d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                    />
                  </svg>
                </button>
              </div>
              <div class="tg vert">
                <button
                  class="lay"
                  :class="{ on: panelOpen }"
                  :title="panelOpen ? '收起底图面板' : '切换底图'"
                  @click="togglePanel"
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path
                      d="M8 2.2 14.2 5.6 8 9 1.8 5.6z"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.4"
                      stroke-linejoin="round"
                    />
                    <path
                      d="M2.4 9.4 8 12.6l5.6-3.2"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.4"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!--
      天地图 Key 弹窗。
      第一次选天地图时强制打开（没 Key 就是一片空白），之后从右下底图面板里的「Key」按钮进来改。
      只弹一次：存在 settings 里，下次开应用直接用。
    -->
    <el-dialog
      v-model="keyOpen"
      :title="keyFirst ? '需要天地图 Key' : '天地图 Key'"
      width="440px"
      append-to-body
    >
      <div class="kdlg">
        <p>
          天地图（国家地理信息公共服务平台）的瓦片要带一个免费的浏览器端 Key 才能取。
          填一次就行 —— 存在本地配置文件里，<b>以后打开地图不会再问</b>。
        </p>
        <el-input
          v-model="keyDraft"
          placeholder="粘贴天地图 Key，例如 6f3a1c9d0b2e…"
          clearable
          spellcheck="false"
          @keyup.enter="saveKey"
        />
        <p v-if="keyDraft.trim() && !keyShapeOk" class="kdlg-warn">
          看着不像 Key：天地图的浏览器端 Key 是 32 位十六进制，确认没粘错、没混进别的字符。
          仍可以保存，但多半取不到瓦片。
        </p>
        <p class="kdlg-tip">
          没有 Key 就去
          <a href="https://console.tianditu.gov.cn/api/key" target="_blank" rel="noreferrer">
            天地图控制台
          </a>
          申请（类型选「浏览器端」）。注意控制台里的<b>域名白名单</b>：本地使用填
          <code>*</code>，否则瓦片会被拒。
        </p>
      </div>
      <template #footer>
        <button class="kbtn" @click="keyOpen = false">取消</button>
        <button class="kbtn primary" :disabled="!keyDraft.trim()" @click="saveKey">
          {{ keyFirst ? '保存并使用' : '保存' }}
        </button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.mapview {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-panel);
}

.mv-body {
  flex: 1;
  min-height: 0;
  display: flex;
}

/* ------------------------------------------------------------- 左上浮层 */

/*
 * 整块不吃鼠标（缝隙里还能拖地图 / 缩放），里面每条 `.hud-row` 自己再打开响应。
 * 单条：一条 20px 的 chip 条，跟结果页脚一个高度。
 */
.mv-hud {
  position: absolute;
  top: 10px;
  left: 10px;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  /* 视图控件挪到右下之后，右边不必再空出一条了；宽度自身封顶 660px，
     再宽就成了一条挡地图的横带 */ 
  max-width: min(660px, calc(100% - 32px));
  pointer-events: none;
}
/* 取数出错时只留下那条底图告警，别让上一次的统计数字浮在报错上面 */
.hud-off .hud-row,
.hud-off .hud-warn {
  display: none;
}

.hud-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  box-shadow: var(--shadow);
  pointer-events: auto;
}
.hud-k {
  flex: none;
  font-size: 10.5px;
  letter-spacing: 0.04em;
  color: var(--text-faint);
}

/* 空间字段：一颗一颗的小药丸，名字用等宽字体（列名本来就是标识符） */
.fp {
  max-width: 168px;
  padding: 1px 8px;
  overflow: hidden;
  border: 1px solid var(--border-soft);
  border-radius: 999px;
  background: transparent;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
.fp:hover {
  border-color: var(--accent-line);
  color: var(--text);
}
.fp.on {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent);
}

.hud-btn {
  flex: none;
  height: 20px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text-dim);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
}
.hud-btn:hover:not(:disabled) {
  border-color: var(--accent-line);
  color: var(--text);
}
.hud-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.hud-sep {
  flex: none;
  width: 1px;
  height: 13px;
  background: var(--border-soft);
}

/* 统计：三个「标签 + 数字」，数字用等宽，几百上千位对齐才好扫 */
.hud-st {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  white-space: nowrap;
  font-size: 10.5px;
  color: var(--text-faint);
}
.hud-st b {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text);
}

/* 数据层面的提醒（截断 / SRID 没声明）：不挡图，但也不用悬停才知道 */
.hud-warn {
  max-width: 100%;
  margin: 0;
  padding: 4px 8px;
  border: 1px solid color-mix(in srgb, #e08a3c 34%, transparent);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: #e08a3c;
  font-size: 11px;
  line-height: 1.55;
  pointer-events: auto;
}

.mv-tip {
  margin: 7px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-faint);
}

/* ------------------------------------------------------------------ 地图 */

.mv-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--bg-data);
}

/* -------------------------------------------------------- 右下角视图控件 */

/*
 * 和左上浮层同一层。
 *
 * 状态遮罩（加载 / 空 / 取数报错）是铺满整块画布的，它只该盖住地图本身；
 * 控件压在它下面就会"整条变淡"——深色主题下尤其明显，半透明遮罩底把
 * 按钮糊成一片，看着像坏了。偏偏遮罩是 pointer-events: none，按钮其实
 * 还能点：能点却看不清，是最糟的一种状态。
 *
 * 底图切换、明暗、缩放本来就跟"有没有要素"无关，露出它们是合理的。
 *
 * 这里只有"看地图"的控件：属性弹窗已经改成跟着点中的图斑走（.mv-pop），
 * 不再挂在这个竖栈上 —— 它的位置取决于点了哪儿，跟这一排固定控件没关系。
 */
.mv-view {
  position: absolute;
  right: 10px;
  bottom: 30px;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  max-height: calc(100% - 40px);
}

.mv-ctl {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}

.mv-zoom {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* ------------------------------------------------------------ 底图面板 */

.bp {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  box-shadow: var(--shadow);
}

.bp-row {
  display: flex;
  align-items: flex-end;
  gap: 6px;
}

/* 来源名：竖排太挤、横排太宽，就用一行 10px 的小字贴在卡片左侧 */
.bp-src {
  flex: none;
  width: 34px;
  padding-bottom: 6px;
  color: var(--text-faint);
  font-size: 10.5px;
  letter-spacing: 0.04em;
  white-space: nowrap;
}

.bp-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 0;
  border: 1px solid var(--border-soft);
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
  overflow: hidden;
}
.bp-card:hover {
  border-color: var(--accent-line);
}
.bp-card.on {
  border-color: var(--accent);
  /* 内描边而不是外扩：悬停/选中不能让卡片长胖 1px，两行卡片一高一矮很显眼 */
  box-shadow: inset 0 0 0 1px var(--accent);
}
.bp-card em {
  padding-bottom: 3px;
  color: var(--text-dim);
  font-size: 10.5px;
  font-style: normal;
  line-height: 1.2;
  text-align: center;
  letter-spacing: 0.02em;
}
.bp-card:hover em,
.bp-card.on em {
  color: var(--text);
}

.bp-thumb {
  display: block;
  width: 62px;
  height: 40px;
}

/*
 * 五种底图的缩略图配色。一张画法、五套色：
 * 标准图是浅底 + 绿地 + 蓝水 + 白路；影像反过来 —— 深绿底、暗水、灰路。
 * 这几个色值是照着各自瓦片的实际观感挑的，不追求精确，只要扫一眼能对上号。
 */
.th-vector {
  --tb: #f1eee7;
  --tg: #cfe0bd;
  --tw: #a9cbe0;
  --tr: #ffffff;
  --tr2: #f0cf8c;
}
.th-image {
  --tb: #2b3a26;
  --tg: #3d5531;
  --tw: #22405c;
  --tr: #6d6a58;
  --tr2: #4c5342;
}
/* 天地图的标准图偏冷（蓝白），跟高德的米色底放一起才分得开 —— 两张都叫"标准"，
   光靠左下角那行来源名认，扫一眼是分不出来的 */
.th-tdt-vec {
  --tb: #e6eef7;
  --tg: #cfe4d8;
  --tw: #8fbcd9;
  --tr: #ffffff;
  --tr2: #d3dfeb;
}
.th-tdt-img {
  --tb: #1f2b21;
  --tg: #33472c;
  --tw: #1c3550;
  --tr: #5c5f4e;
  --tr2: #43483a;
}
.bp-thumb rect {
  fill: var(--tb);
}
.bp-thumb .g {
  fill: var(--tg);
}
.bp-thumb .w {
  fill: var(--tw);
}
.bp-thumb .r {
  fill: none;
  stroke: var(--tr);
  stroke-width: 3.4;
}
.bp-thumb .r2 {
  fill: none;
  stroke: var(--tr2);
  stroke-width: 1.3;
}

/* 天地图 Key：没存时是醒目的橙字，存了就退成普通灰（它变成"改"而不是"填"） */
.bp-key {
  flex: none;
  margin-bottom: 3px;
  padding: 1px 4px;
  border: 1px solid color-mix(in srgb, #e08a3c 45%, transparent);
  border-radius: 3px;
  background: transparent;
  color: #e08a3c;
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.02em;
  cursor: pointer;
}
.bp-key.set {
  border-color: var(--border-soft);
  color: var(--text-faint);
}
.bp-key:hover {
  border-color: var(--accent-line);
  color: var(--accent);
}

.bp-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--border-soft);
}
.bp-flex {
  flex: 1;
}
.bp-none {
  padding: 2px 7px;
  border: 1px solid var(--border-soft);
  border-radius: 3px;
  background: transparent;
  color: var(--text-dim);
  font-size: 10.5px;
  cursor: pointer;
}
.bp-none:hover {
  border-color: var(--accent-line);
  color: var(--text);
}
.bp-none.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
.bp-lb {
  color: var(--text-faint);
  font-size: 10.5px;
}
/* 亮 / 暗：两格连体，跟标签里的分段按钮一个观感 */
.bp-seg {
  display: inline-flex;
  overflow: hidden;
  border: 1px solid var(--border-soft);
  border-radius: 3px;
}
.bp-seg button {
  width: 22px;
  height: 18px;
  padding: 0;
  border: none;
  border-left: 1px solid var(--border-soft);
  background: transparent;
  color: var(--text-dim);
  font-family: var(--font);
  font-size: 10.5px;
  cursor: pointer;
}
.bp-seg button:first-child {
  border-left: none;
}
.bp-seg button:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.bp-seg button.on {
  background: var(--accent-soft);
  color: var(--accent);
}
.tg {
  display: flex;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  /*
   * 实底，不做毛玻璃。
   *
   * 原来这里是 `color-mix(bg-elev 92%, transparent)` + `backdrop-filter: blur(6px)`：
   * 底下是张有地名、有路网的地图，磨砂一压，界面上的小字被周围那层糊掉的纹理
   * 拖着，深色下尤其像失焦。这一条只有 26px 高，靠阴影和描边就已经能从地图上
   * 站出来了，不需要再借半透明去"融进去"。
   */
  background: var(--bg-elev);
  box-shadow: var(--shadow);
}
.tg button {
  display: grid;
  place-items: center;
  min-width: 26px;
  height: 26px;
  padding: 0 5px;
  border: none;
  border-left: 1px solid var(--border-soft);
  background: transparent;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.tg button:first-child {
  border-left: none;
}
.tg button:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.tg button.on {
  background: var(--accent-soft);
  color: var(--accent);
}
.tg button.fit {
  font-size: 0;
}
/* 竖排（缩放 / 图层开关）：分隔线从左边挪到上边 */
.tg.vert {
  flex-direction: column;
}
.tg.vert button {
  border-left: none;
  border-top: 1px solid var(--border-soft);
}
.tg.vert button:first-child {
  border-top: none;
}

/* 底图取不到时的横幅：挂在浮层里的第一行，不能像遮罩那样盖住整块画布（图斑还是能看的） */
.mv-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 100%;
  padding: 7px 10px;
  pointer-events: auto;
  border: 1px solid color-mix(in srgb, var(--danger) 40%, var(--border));
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  box-shadow: var(--shadow);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-dim);
}
.mv-banner .bb {
  flex: none;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
}
.mv-banner .bb:hover {
  border-color: var(--accent);
  color: var(--accent);
}

/* 遮罩不挡鼠标：拖地图 / 缩放还能用（数据没回来时也想挪一下视野） */
.mv-mask {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-dim);
  pointer-events: none;
  background: color-mix(in srgb, var(--bg-data) 72%, transparent);
}
.mv-mask b {
  color: var(--text);
  font-weight: 600;
}
.mv-mask .dim {
  color: var(--text-faint);
  font-size: 11.5px;
}
.mv-mask.err {
  color: var(--danger);
  pointer-events: auto;
  background: color-mix(in srgb, var(--bg-data) 88%, transparent);
}
.mv-mask.err pre {
  max-width: min(620px, 92%);
  max-height: 220px;
  overflow: auto;
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text-dim);
  font-size: 11.5px;
  text-align: left;
  white-space: pre-wrap;
}
.spin {
  width: 16px;
  height: 16px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: mvspin 0.7s linear infinite;
}
@keyframes mvspin {
  to {
    transform: rotate(360deg);
  }
}

.mv-foot {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 8px;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 10.5px;
  color: var(--text-faint);
  pointer-events: none;
  text-shadow: 0 1px 2px color-mix(in srgb, var(--bg-data) 90%, transparent);
}
.mv-foot .spacer {
  flex: 1;
}
/* 比例尺：左边固定、右侧拉伸，一眼能对着地图量 */
.sc {
  display: inline-flex;
  flex-direction: column;
  gap: 2px;
  min-width: 40px;
}
.sc i {
  display: block;
  height: 0;
  border: 1px solid var(--text-faint);
  border-top: none;
}
.sc em {
  font-style: normal;
  font-family: var(--font-mono);
}
.z {
  font-family: var(--font-mono);
}
.attr {
  letter-spacing: 0.02em;
}
/* 源坐标：MULTIPOLYGON · EPSG:3857 —— 看着不起眼，但图上位置不对时第一个要看的 */
.src {
  font-family: var(--font-mono);
  letter-spacing: 0.01em;
  opacity: 0.8;
}

/* --------------------------------------------------------------- 属性弹窗 */

.mv-pop {
  /*
   * 开在点中的图斑上方，横坐标由 placement 算（JS 那边才知道锚点在哪）。
   *
   * 宽是定值：定位要先知道宽度才能决定收边到哪儿，
   * 所以这里必须和脚本里的 POP_W 一致 —— 改一处记得改另一处。
   * 层级在浮层（.mv-hud / .mv-view 都是 3）之上：弹窗盖住比例尺可以，
   * 反过来就是"点了图斑却看不清属性"。
   */
  position: absolute;
  z-index: 4;
  width: 268px;
  /* 画布被挤到比弹窗还窄时别整块被切掉（这时 JS 的定位会偏，但内容还可读） */
  max-width: calc(100% - 12px);
  max-height: 60vh;
  display: flex;
  flex-direction: column;
  /* 内容高于 60vh 时让 .pop-body 自己滚，头部固定 */
  min-height: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--bg-panel) 96%, transparent);
  box-shadow: var(--shadow-pop);
  backdrop-filter: blur(8px);
}
/*
 * 箭头：两枚纯 border 画的三角叠起来 —— 外面那枚描边色、里面那枚弹窗底色。
 *
 * 之前用"旋转 45° 的方块"：方块的上半截是伸进弹窗里的，属性多的时候正文滚到底，
 * 那半截就把最后几行字盖住了（看着像一块白斑压在内容上）。三角形只往外长，
 * 弹窗里面除了底边那 1px 边框之外一像素都不占。
 *
 * 尺寸对账（above 为例，H = 弹窗底边）：
 *   外三角 border-width 9px → 高 9；bottom: -8px → 顶边落在 H-1（正好压住那 1px 边框），
 *   尖在 H+8。内三角高 8、bottom: -7px → 顶边也在 H-1，比外面小一圈，留出 1px 描边。
 * 两枚都用 translateX(-50%) 对到 --pop-arrow-x（收边后弹窗会偏离锚点，箭头得自己追过去）。
 * 不用 clip-path 画三角形：它没描边，没有描边的箭头贴着弹窗边框会像一块补丁。
 */
.mv-pop::before,
.mv-pop::after {
  content: '';
  position: absolute;
  left: var(--pop-arrow-x, 50%);
  width: 0;
  height: 0;
  border-style: solid;
  border-color: transparent;
  transform: translateX(-50%);
  pointer-events: none;
}
/* 弹窗在上：箭头在底边朝下，落在点击的图斑上 */
.mv-pop:not(.below)::before {
  bottom: -8px;
  border-width: 9px 9px 0 9px;
  border-top-color: var(--border);
}
.mv-pop:not(.below)::after {
  bottom: -7px;
  border-width: 8px 8px 0 8px;
  border-top-color: var(--bg-panel);
}
/* 上方放不下翻到下方：箭头在顶边朝上（不跟着翻就会指反方向） */
.mv-pop.below::before {
  top: -8px;
  border-width: 0 9px 9px 9px;
  border-bottom-color: var(--border);
}
.mv-pop.below::after {
  top: -7px;
  border-width: 0 8px 8px 8px;
  border-bottom-color: var(--bg-panel);
}
.pop-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* 压矮弹窗时标题栏不能被压：它带着关闭按钮，缩没了就关不掉 */
  flex: 0 0 auto;
  padding: 6px 8px 6px 10px;
  border-bottom: 1px solid var(--border-soft);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--text-faint);
  text-transform: uppercase;
}
.pop-h button {
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
}
.pop-h button:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.pop-body {
  /* 弹窗被 max-height 压矮后，由这里吸收差额并出现滚动条（标题栏固定）
     min-height: 0 是必须的：flex 子项默认最小高度等于内容高度，不放开就压不下去 */
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 4px 0 6px;
}
.kv {
  display: flex;
  gap: 8px;
  padding: 3px 10px;
  font-size: 11.5px;
  line-height: 1.5;
}
.kv:hover {
  background: var(--bg-hover);
}
.kv .k {
  flex: 0 0 84px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kv .v {
  flex: 1;
  min-width: 0;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 11px;
}

/* ---------------------------------------------------------- 天地图 Key 弹窗 */

.kdlg {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-dim);
}
.kdlg b {
  color: var(--text);
  font-weight: 600;
}
.kdlg a {
  color: var(--accent);
  text-decoration: none;
}
.kdlg a:hover {
  text-decoration: underline;
}
.kdlg-tip {
  color: var(--text-faint);
  font-size: 11.5px;
}
.kdlg-tip code {
  padding: 0 4px;
  border-radius: 3px;
  background: var(--bg-elev);
  font-family: var(--font-mono);
  color: var(--text);
}
.kdlg-warn {
  margin-top: -4px;
  color: var(--warn, #f59e0b);
  font-size: 11.5px;
}
.kbtn {
  padding: 5px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}
.kbtn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.kbtn.primary {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
.kbtn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  border-color: var(--border);
  color: var(--text-faint);
}
</style>
