<script setup lang="ts">
/**
 * 地图画布。
 *
 * 为什么自己画 Canvas 而不是引 OpenLayers / Leaflet：
 * 这个工具只干三件事 —— 铺高德瓦片、把图斑画上去、点一下看属性，
 * 而一个完整的 JS 地图库要占 200KB+ 并且自带一整套图层 / 交互 / 控件模型。
 * 这里需要的地图数学就三段（墨卡托、瓦片编号、GCJ-02 纠偏），
 * 写在 utils/geo.ts 里反而比"学一套库的 API"更好维护。
 *
 * ── 坐标链（改之前先看 geo.ts 顶部）────────────────────────────────
 *   GeoJSON(WGS84) → GCJ-02 → 归一化墨卡托 → 屏幕像素
 * 前两步在装配要素时一次算完（见 projectGeometry），绘制时只做乘加。
 *
 * ── 像素口径 ─────────────────────────────────────────────────────
 * canvas 的背衬尺寸是 `CSS 尺寸 × dpr`，而 ctx 的变换**始终保持单位矩阵** ——
 * 所有坐标自己乘 dpr。这样 `isPointInPath(x, y)` 的入参口径和路径口径天然一致
 * （那个方法是"不受当前变换影响"的，套了 scale 反而要到处补乘 dpr）。
 */
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { MapFeatureItem } from '../stores/app'
import {
  isImagery,
  mercToLngLat,
  needsGcj,
  projectGeometry,
  type BaseLayer,
  type MapShape
} from '../utils/geo'

/** 瓦片边长（CSS px），高德和主流 XYZ 服务都是 256 */
const TILE = 256
const MIN_ZOOM = 3
const MAX_ZOOM = 18

interface Prepared {
  shapes: MapShape[]
  /** 归一化墨卡托外包框 */
  bbox: [number, number, number, number]
  f: MapFeatureItem
}

interface Hit {
  i: number
  kind: 'path' | 'point'
  path?: Path2D
  x?: number
  y?: number
}

const props = withDefaults(
  defineProps<{
    features: MapFeatureItem[]
    /** 当前空间字段名：换了字段就自动缩放到新数据 */
    field: string
    base?: BaseLayer
    dark?: boolean
    /**
     * 底图要不要按深色处理。
     *
     * 高德没有公开的暗色瓦片服务（`amap://styles/dark` 只在 JS API 里有效，
     * 拿不到 XYZ 地址），所以暗色底图只能在画的时候把瓦片"压"暗 —— 见 tileFilter()。
     */
    dim?: boolean
    /** 天地图 Key。底图选天地图时才用得上，其余底图忽略 */
    tdtKey?: string
    /** 选中的要素（受控）：渲染时描边高亮 */
    selected?: MapFeatureItem | null
  }>(),
  { base: 'vector', dark: true, dim: false, tdtKey: '', selected: null }
)

const emit = defineEmits<{
  /**
   * 点选了一个要素 —— 或者点空白，`f` 为 null。
   *
   * `at` 是点击处相对画布的 CSS 像素：外层拿它把属性弹窗开在手指底下，
   * 而不是永远贴在右下角（用户的视线本来就在图斑上，弹窗离得越远越要"回头找"）。
   */
  select: [f: MapFeatureItem | null, at?: { x: number; y: number }]
  /** 选中的那个点在屏幕上的新位置：地图拖动 / 缩放后弹窗跟着图斑走 */
  anchor: [p: { x: number; y: number }]
  /** 比例尺、层级显示用。mpp = 每个 CSS 像素多少米 */
  view: [v: { zoom: number; mpp: number }]
  /**
   * 底图瓦片连续加载失败。
   *
   * 天地图这条路上最常见的原因就是 Key 无效 / 没配域名白名单，
   * 画布本身没法解释这件事，交给外层弹提示条。
   */
  tilefail: []
}>()

const host = ref<HTMLDivElement | null>(null)
const canvasEl = ref<HTMLCanvasElement | null>(null)
let ctx: CanvasRenderingContext2D | null = null

/** CSS 尺寸 / 背衬尺寸（device px） */
let cssW = 0
let cssH = 0
let cw = 0
let ch = 0
let dpr = 1

/** 视图中心：归一化墨卡托。用归一化而不是经纬度，拖动时只需一次减法 */
const center = { x: 0.5, y: 0.42 }
const zoom = ref(4)
/** 是否已经按数据范围对过位置：没对过之前不画，画了也是一屏海面 */
let fitted = false

const prepared = shallowRef<Prepared[]>([])
let dataBox: [number, number, number, number] | null = null

/* ------------------------------------------------------------------ 配色 */

/**
 * 配色从 CSS 变量读。
 *
 * Canvas 里写不了 `var(--accent)`，又不能把颜色写死 —— 深浅两套主题的
 * 强调色不一样（深色 #2dd4bf / 浅色 #0d9488），写死哪个都会有一边难看。
 */
let C = {
  bg: '#0f1218',
  grid: '#1b202b',
  fill: 'rgba(45,212,191,0.20)',
  stroke: '#2dd4bf',
  line: '#38bdf8',
  sel: '#f59e0b',
  selFill: 'rgba(245,158,11,0.30)'
}

function readColors(): void {
  const cs = getComputedStyle(document.documentElement)
  const pick = (n: string, fb: string) => (cs.getPropertyValue(n).trim() || fb)
  const accent = pick('--accent', '#2dd4bf')
  const accent2 = pick('--accent-2', '#38bdf8')
  C = {
    bg: pick('--bg-data', pick('--bg', '#0f1218')),
    grid: pick('--border-soft', '#1e242f'),
    // 填充用同一个强调色的低透明度版本；color-mix 在 getComputedStyle 里拿不到，
    // 干脆把 rgb 拆出来自己拼
    fill: hexA(accent, props.dark ? 0.22 : 0.16),
    stroke: accent,
    line: accent2,
    sel: '#f59e0b',
    selFill: 'rgba(245,158,11,0.28)'
  }
}

/** `#2dd4bf` / `rgb(...)` → 带透明度的 rgba()。认不出来的原样返回 */
function hexA(color: string, a: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)
  if (hex) {
    const n = parseInt(hex[1], 16)
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(color)
  if (rgb) return `rgba(${rgb[1].split(',').slice(0, 3).join(',')},${a})`
  return color
}

/* ------------------------------------------------------------------ 底图瓦片 */

interface TileRec {
  img: HTMLImageElement
  ok: boolean
}

const tiles = new Map<string, TileRec>()

/**
 * 一层瓦片 = 一组 XYZ 地址。
 *
 * 天地图的注记是**独立图层**（`cva` 文字注记叠在 `vec` 底图上），
 * 高德的 style=8 已经把注记烘进同一张图里，所以层数不一样 ——
 * 这里用"第几层"来索引，避免每次绘制都新建一堆闭包。
 */
function layerCount(base: BaseLayer): number {
  if (base === 'none') return 0
  return base === 'tdt-vec' || base === 'tdt-img' ? 2 : 1
}

/**
 * 天地图 WMTS。
 *
 * `_w` 后缀 = 球面墨卡托矩阵集（w 为 0~18 级），与画布的点阵一一对应，
 * 所以坐标不用额外处理 —— 但**图元不能纠偏**（见 geo.ts 的 needsGcj）。
 * 子域 t0~t7 按瓦片号轮换：单靠一个子域会被限流，表现出来就是大片空白。
 */
function tdtUrl(layer: 'vec' | 'img' | 'cva' | 'cia', z: number, x: number, y: number): string {
  const s = (x + y) % 8
  const tk = encodeURIComponent(props.tdtKey ?? '')
  return (
    `https://t${s}.tianditu.gov.cn/${layer}_w/wmts?SERVICE=WMTS&REQUEST=GetTile` +
    `&VERSION=1.0.0&LAYER=${layer}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles` +
    `&TILEMATRIX=${z}&TILEROW=${y}&TILECOL=${x}&tk=${tk}`
  )
}

function tileUrl(li: number, z: number, x: number, y: number): string {
  const s = ((x + y) % 4) + 1
  switch (props.base) {
    case 'image':
      return `https://webst0${s}.is.autonavi.com/appmaptile?style=6&x=${x}&y=${y}&z=${z}`
    case 'tdt-vec':
      return tdtUrl(li === 0 ? 'vec' : 'cva', z, x, y)
    case 'tdt-img':
      return tdtUrl(li === 0 ? 'img' : 'cia', z, x, y)
    default:
      // style=8 = 高德标准矢量图（路网 + 注记）。lang=zh_cn 决定注记语言
      return `https://webrd0${s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=${x}&y=${y}&z=${z}`
  }
}

/** 连续失败几张就认输。个别瓦片 404（比如越界）不该弹提示 */
let failStreak = 0
let failNotified = false

/**
 * 取一张瓦片，没有就发起加载。
 *
 * 刻意**不设** `crossOrigin`：高德 / 天地的瓦片都不带 CORS 头，设了 anonymous 会直接加载失败。
 * 代价是画进 canvas 后画布被"污染"，但我们只画不读像素（不 toDataURL），没影响。
 */
function tile(li: number, z: number, x: number, y: number): TileRec | undefined {
  const key = `${props.base}#${li}/${z}/${x}/${y}`
  const hit = tiles.get(key)
  if (hit) return hit
  const img = new Image()
  const rec: TileRec = { img, ok: false }
  tiles.set(key, rec)
  img.onload = () => {
    rec.ok = true
    failStreak = 0
    requestDraw()
  }
  img.onerror = () => {
    // 离线 / 被墙 / CSP 拦下 / Key 无效：安静地留空，连续失败到阈值再通知外层
    rec.ok = false
    if (!failNotified) {
      failStreak++
      if (failStreak >= 6) {
        failNotified = true
        emit('tilefail')
      }
    }
    requestDraw()
  }
  img.src = tileUrl(li, z, x, y)
  if (tiles.size > 600) {
    // 拖动一路 zoom 下来能攒出几千张，按插入顺序淘汰前面的
    const drop = [...tiles.keys()].slice(0, 200)
    for (const k of drop) tiles.delete(k)
  }
  return rec
}

/** 当前缩放下，世界宽度（device px）。归一化坐标乘它就是像素 */
function worldPx(): number {
  return TILE * Math.pow(2, zoom.value) * dpr
}

/*
 * 点选的锚点。
 *
 * 存**世界坐标**（归一化墨卡托）而不是点击时的像素：地图一拖一缩，像素就变了，
 * 而"这个图斑在哪儿"没变 —— 存坐标才能让属性弹窗一直贴着它，而不是拖两下就漂到
 * 别处去。CSS 像素在每次绘制时重算，见 toScreen()。
 */
let pickAt: { x: number; y: number } | null = null
/** 上一次发出去的锚点：差不到半像素就别再喂 Vue 了 */
let lastAnchor = { x: -9999, y: -9999 }

/** 世界坐标 → 画布内的 CSS 像素（和 drawFeatures 里那套换算同一份） */
function toScreen(p: { x: number; y: number }): { x: number; y: number } {
  const w = worldPx()
  return {
    x: (p.x * w + cw / 2 - center.x * w) / dpr,
    y: (p.y * w + ch / 2 - center.y * w) / dpr
  }
}

/* -------------------------------------------------------------------- 绘制 */

let raf = 0
function requestDraw(): void {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    draw()
  })
}

/**
 * 深色底图：不动瓦片本身，改绘制时的滤镜。
 *
 * 为什么走这条路而不是换瓦片源：
 *  - 高德没有公开的暗色 XYZ 服务，`amap://styles/dark` 只有 JS API 能吃；
 *  - 换成 CartoDB / Esri 的暗色瓦片，坐标系是 WGS84，而图斑已经纠偏到
 *    GCJ-02 —— 两者叠一起会错 400~600 米，比"底图不暗"严重得多。
 *
 * 反色 + 色相旋转 180° 是社区里通用的"把亮底图压成暗色"做法：
 * 近白的瓦片底 → 近黑，深色的路网 / 注记 → 浅灰，绿地水域的色相被转回来。
 * 影像不做反色（会变成负片），只压暗降饱和 —— 卫星图本来就偏深，
 * 压到 0.6 倍在暗色界面里不刺眼，又不至于看不清地物。
 */
function tileFilter(): string {
  if (!props.dim) return ''
  return isImagery(props.base)
    ? 'brightness(0.58) saturate(0.7)'
    : 'invert(1) hue-rotate(180deg) brightness(0.9) contrast(0.92) saturate(0.65)'
}

function drawTiles(): void {
  if (!ctx) return
  // 瓦片只取整数级：小数级靠缩放画，缩得不多（±0.5 级）看不出来，省掉一轮"跨级重采样"
  const z = Math.max(MIN_ZOOM, Math.min(17, Math.round(zoom.value)))
  const n = Math.pow(2, z)
  const size = TILE * Math.pow(2, zoom.value - z) * dpr
  const w = worldPx()
  const halfX = cw / 2 / w
  const halfY = ch / 2 / w
  const x0 = Math.floor((center.x - halfX) * n)
  const x1 = Math.floor((center.x + halfX) * n)
  const y0 = Math.max(0, Math.floor((center.y - halfY) * n))
  const y1 = Math.min(n - 1, Math.floor((center.y + halfY) * n))

  const layers = layerCount(props.base)
  const filter = tileFilter()
  // 滤镜只包住瓦片这一圈，图斑必须按原色画，不然强调色会被反成互补色
  if (filter) ctx.filter = filter
  // 先铺主图，再把注记（天地图第二层）叠上去 —— 顺序反了文字会被压在底图下面
  for (let li = 0; li < layers; li++) {
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        // 经度方向可以绕地球一圈：x 取模之后还是同一张图
        const wrap = ((tx % n) + n) % n
        const rec = tile(li, z, wrap, ty)
        if (!rec?.ok) continue
        const sx = (tx / n - center.x) * w + cw / 2
        const sy = (ty / n - center.y) * w + ch / 2
        // +1：相邻瓦片各自取整之后会留出半像素缝，露出来就是一道道白线
        ctx.drawImage(rec.img, sx, sy, size + 1, size + 1)
      }
    }
  }
  if (filter) ctx.filter = 'none'
}

/** 没有底图时的格子底：至少让人看得出"能拖、有东西" */
function drawGrid(): void {
  if (!ctx) return
  ctx.strokeStyle = C.grid
  ctx.lineWidth = 1
  const step = 64 * dpr
  for (let x = 0; x < cw; x += step) {
    ctx.beginPath()
    ctx.moveTo(x + 0.5, 0)
    ctx.lineTo(x + 0.5, ch)
    ctx.stroke()
  }
  for (let y = 0; y < ch; y += step) {
    ctx.beginPath()
    ctx.moveTo(0, y + 0.5)
    ctx.lineTo(cw, y + 0.5)
    ctx.stroke()
  }
}

/**
 * 空间点在底图上的绘制半径（CSS px，绘制时再乘 dpr）。
 * 瓦片信息密度高，3px 出头的小点容易被淹没 —— 这里放大，命中区同步跟上。
 */
const POINT_R = 6
const POINT_R_SELECTED = 9
const POINT_HIT_R = 11

/** 上一次绘制留下的可点区域，点选直接在这些 Path2D 上做命中判断 */
let hits: Hit[] = []

function drawFeatures(): void {
  hits = []
  const list = prepared.value
  if (!ctx || !list.length) return

  const w = worldPx()
  const ox = cw / 2 - center.x * w
  const oy = ch / 2 - center.y * w
  const halfX = cw / 2 / w
  const halfY = ch / 2 / w

  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    const b = item.bbox
    // 视口剔除：整块在屏幕外就别建路径了，几千个要素全靠这一步保住帧率
    if (
      b[2] < center.x - halfX ||
      b[0] > center.x + halfX ||
      b[3] < center.y - halfY ||
      b[1] > center.y + halfY
    ) {
      continue
    }
    const isSel = props.selected === item.f

    for (const shape of item.shapes) {
      if (shape.kind === 'point') {
        ctx.fillStyle = isSel ? C.sel : C.stroke
        ctx.strokeStyle = C.bg
        ctx.lineWidth = 1.6 * dpr
        for (const part of shape.parts) {
          const x = part[0] * w + ox
          const y = part[1] * w + oy
          ctx.beginPath()
          ctx.arc(x, y, (isSel ? POINT_R_SELECTED : POINT_R) * dpr, 0, Math.PI * 2)
          ctx.fill()
          ctx.stroke()
          hits.push({ i, kind: 'point', x, y })
        }
        continue
      }

      const path = new Path2D()
      for (const part of shape.parts) {
        path.moveTo(part[0] * w + ox, part[1] * w + oy)
        for (let k = 2; k < part.length; k += 2) {
          path.lineTo(part[k] * w + ox, part[k + 1] * w + oy)
        }
        if (shape.kind === 'polygon') path.closePath()
      }

      if (shape.kind === 'polygon') {
        // evenodd：内环（洞）也能被挖出来，不用自己判断环的方向
        ctx.fillStyle = isSel ? C.selFill : C.fill
        ctx.fill(path, 'evenodd')
        ctx.strokeStyle = isSel ? C.sel : C.stroke
        ctx.lineWidth = (isSel ? 2.6 : 1.2) * dpr
        ctx.stroke(path)
      } else {
        ctx.strokeStyle = isSel ? C.sel : C.line
        ctx.lineWidth = (isSel ? 2.6 : 1.6) * dpr
        ctx.stroke(path)
      }
      hits.push({ i, kind: 'path', path })
    }
  }
}

let lastEmit = ''
function draw(): void {
  const cv = canvasEl.value
  if (!cv || !ctx || !cw || !ch) return

  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, cw, ch)
  ctx.fillStyle = C.bg
  ctx.fillRect(0, 0, cw, ch)

  if (props.base === 'none') drawGrid()
  else drawTiles()
  drawFeatures()

  // 比例尺只需要"层级 + 中心纬度"，变了才通知外面，避免每帧都往 Vue 里写
  const [, lat] = mercToLngLat(center.x, center.y)
  const mpp = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (TILE * Math.pow(2, zoom.value))
  const sig = `${zoom.value.toFixed(2)}|${mpp.toFixed(3)}`
  if (sig !== lastEmit) {
    lastEmit = sig
    emit('view', { zoom: zoom.value, mpp })
  }

  // 属性弹窗的锚点：拖动 / 缩放每帧都在改，只有真的挪动了半像素以上才通知
  if (pickAt && props.selected) {
    const a = toScreen(pickAt)
    if (Math.abs(a.x - lastAnchor.x) + Math.abs(a.y - lastAnchor.y) > 0.5) {
      lastAnchor = a
      emit('anchor', a)
    }
  }
}

/* -------------------------------------------------------------------- 交互 */

let drag: { x: number; y: number; moved: boolean } | null = null
let hoverAt = 0

function localPoint(e: MouseEvent | WheelEvent): { x: number; y: number } {
  const rect = canvasEl.value!.getBoundingClientRect()
  return { x: (e.clientX - rect.left) * dpr, y: (e.clientY - rect.top) * dpr }
}

/** 命中判断：多边形按填充 + 描边（细线也得点得到），点按半径 */
function pick(x: number, y: number): number | null {
  if (!ctx) return null
  // isPointInStroke 用的是当前 lineWidth：临时放宽到 10px，细线才好点
  ctx.lineWidth = 10 * dpr
  for (let k = hits.length - 1; k >= 0; k--) {
    const h = hits[k]
    if (h.kind === 'point') {
      const r = POINT_HIT_R * dpr
      if (Math.abs((h.x ?? 0) - x) <= r && Math.abs((h.y ?? 0) - y) <= r) return h.i
      continue
    }
    if (!h.path) continue
    if (ctx.isPointInPath(h.path, x, y) || ctx.isPointInStroke(h.path, x, y)) return h.i
  }
  return null
}

function clampCenter(): void {
  // 纬度方向不能拖出墨卡托的范围，否则一屏全是空白
  center.y = Math.max(0.001, Math.min(0.999, center.y))
}

function onDown(e: PointerEvent): void {
  if (e.button !== 0) return
  drag = { x: e.clientX, y: e.clientY, moved: false }
  canvasEl.value?.setPointerCapture(e.pointerId)
  host.value?.classList.add('grabbing')
}

function onMove(e: PointerEvent): void {
  if (drag) {
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return
    drag.moved = true
    drag.x = e.clientX
    drag.y = e.clientY
    const w = worldPx()
    center.x -= (dx * dpr) / w
    center.y -= (dy * dpr) / w
    clampCenter()
    requestDraw()
    return
  }
  // 悬停变手型：每 80ms 才判一次，几千个要素时逐帧命中判断会拖慢拖动
  const now = performance.now()
  if (now - hoverAt < 80) return
  hoverAt = now
  const p = localPoint(e)
  const hit = pick(p.x, p.y)
  if (canvasEl.value) canvasEl.value.style.cursor = hit === null ? 'grab' : 'pointer'
}

function onUp(e: PointerEvent): void {
  if (!drag) return
  const moved = drag.moved
  drag = null
  host.value?.classList.remove('grabbing')
  if (moved) return
  // 没拖动才算点选：拖着地图经过某个图斑就弹属性，是最招人烦的一种"贴心"
  const p = localPoint(e)
  const hit = pick(p.x, p.y)
  if (hit === null) {
    pickAt = null
    emit('select', null)
    return
  }
  /*
   * 点击点留成世界坐标：地图一拖一缩，弹窗还能贴着同一个图斑。
   * 反算是 drawFeatures 那套正向换算的逆运算（screen = world * w + 屏心 - 中心 * w）。
   */
  const w = worldPx()
  pickAt = {
    x: (p.x - cw / 2 + center.x * w) / w,
    y: (p.y - ch / 2 + center.y * w) / w
  }
  const at = toScreen(pickAt)
  lastAnchor = at
  emit('select', prepared.value[hit].f, at)
}

function onWheel(e: WheelEvent): void {
  const p = localPoint(e)
  // deltaMode 1 = 按行滚（部分鼠标 / Firefox），换算成像素量级再算
  const delta = -e.deltaY * (e.deltaMode === 1 ? 16 : 1)
  zoomAt(zoom.value + delta * 0.0022, p.x, p.y)
}

function zoomAt(next: number, px: number, py: number): void {
  const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next))
  if (Math.abs(z - zoom.value) < 1e-4) return
  const w0 = worldPx()
  // 先记下光标下面的地物坐标，缩放后再把它挪回光标下面 —— 不然缩放会"跑"
  const nx = center.x + (px - cw / 2) / w0
  const ny = center.y + (py - ch / 2) / w0
  zoom.value = z
  const w1 = worldPx()
  center.x = nx - (px - cw / 2) / w1
  center.y = ny - (py - ch / 2) / w1
  clampCenter()
  requestDraw()
}

function stepZoom(dir: 1 | -1): void {
  zoomAt(zoom.value + dir * 0.75, cw / 2, ch / 2)
}

/** 缩放到全部要素（或什么都没取到时回到全国视野） */
function fitAll(): void {
  if (!cw || !ch) return
  const box = dataBox
  if (!box) {
    center.x = 0.823
    center.y = 0.42
    zoom.value = 4
    fitted = true
    requestDraw()
    return
  }
  const pad = 46 * dpr
  const dx = Math.max(box[2] - box[0], 1e-12)
  const dy = Math.max(box[3] - box[1], 1e-12)
  const fitW = Math.max(32, cw - pad * 2)
  const fitH = Math.max(32, ch - pad * 2)
  const w = Math.min(fitW / dx, fitH / dy)
  zoom.value = Math.max(MIN_ZOOM, Math.min(16, Math.log2(w / (TILE * dpr))))
  center.x = (box[0] + box[2]) / 2
  center.y = (box[1] + box[3]) / 2
  clampCenter()
  fitted = true
  requestDraw()
}

/* --------------------------------------------------------------- 数据装配 */

function rebuild(): void {
  const out: Prepared[] = []
  let box: [number, number, number, number] | null = null
  // 纠偏与否是**整批**的事：高德要转 GCJ-02，天地图不能转
  const gcj = needsGcj(props.base)
  for (const f of props.features ?? []) {
    const g = projectGeometry(f.geometry, gcj)
    if (!g) continue
    out.push({ shapes: g.shapes, bbox: g.bbox, f })
    if (!box) box = [...g.bbox]
    else {
      if (g.bbox[0] < box[0]) box[0] = g.bbox[0]
      if (g.bbox[1] < box[1]) box[1] = g.bbox[1]
      if (g.bbox[2] > box[2]) box[2] = g.bbox[2]
      if (g.bbox[3] > box[3]) box[3] = g.bbox[3]
    }
  }
  prepared.value = out
  dataBox = box
  // 第一次拿到数据才定位；之后换过滤条件不该把用户刚拖到的位置顶走
  if (!fitted && out.length) fitAll()
  else requestDraw()
}

/* ---------------------------------------------------------------- 尺寸 / 生命周期 */

let ro: ResizeObserver | null = null

function resize(): void {
  const el = host.value
  const cv = canvasEl.value
  if (!el || !cv) return
  const rect = el.getBoundingClientRect()
  dpr = window.devicePixelRatio || 1
  cssW = Math.max(1, Math.round(rect.width))
  cssH = Math.max(1, Math.round(rect.height))
  cw = Math.round(cssW * dpr)
  ch = Math.round(cssH * dpr)
  cv.width = cw
  cv.height = ch
  cv.style.width = cssW + 'px'
  cv.style.height = cssH + 'px'
  readColors()
  if (!fitted && prepared.value.length) fitAll()
  else requestDraw()
}

onMounted(() => {
  ctx = canvasEl.value?.getContext('2d') ?? null
  readColors()
  ro = new ResizeObserver(resize)
  if (host.value) ro.observe(host.value)
  resize()
})

onBeforeUnmount(() => {
  ro?.disconnect()
  ro = null
  if (raf) cancelAnimationFrame(raf)
  tiles.clear()
})

watch(() => props.features, rebuild, { immediate: true })

watch(
  () => props.field,
  () => {
    // 换空间字段 = 换一批完全不同的图元，视野必须跟着重置
    if (props.features.length) fitAll()
  }
)

/** 换底图 / 换 Key：瓦片缓存和失败计数都得归零 */
function resetTiles(): void {
  tiles.clear()
  failStreak = 0
  failNotified = false
}

/** 只清失败计数（换天地图的矢量 / 影像时瓦片不用丢，但提示条要能再出现一次） */
function resetFail(): void {
  failStreak = 0
  failNotified = false
}

watch(
  () => [props.base, props.dark, props.dim, props.tdtKey] as const,
  ([base], prev) => {
    readColors()
    if (!prev || prev[3] !== props.tdtKey) resetTiles()
    // 换底图要重新拉瓦片：缓存 key 里带 base，旧的不会被误用。
    // dim 不换瓦片（压暗是画的时候加的滤镜），重画一次就够了
    if (prev && prev[0] !== base) resetFail()
    if (!prev || needsGcj(prev[0]) !== needsGcj(base)) {
      // 高德 ↔ 天地图：坐标系换了，图元得重新投影一遍，不然整层偏几百米
      rebuild()
      return
    }
    requestDraw()
  }
)

watch(
  () => props.selected,
  () => requestDraw()
)

defineExpose({ fitAll, zoomIn: () => stepZoom(1), zoomOut: () => stepZoom(-1) })
</script>

<template>
  <div ref="host" class="mc">
    <canvas
      ref="canvasEl"
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
      @wheel.prevent="onWheel"
      @dblclick="zoomAt(zoom + 1, localPoint($event).x, localPoint($event).y)"
      @contextmenu.prevent
    />
  </div>
</template>

<style scoped>
.mc {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  touch-action: none;
  cursor: grab;
}
.mc.grabbing {
  cursor: grabbing;
}
canvas {
  display: block;
}
</style>
