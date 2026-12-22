/**
 * 地图查看用到的坐标与几何工具。
 *
 * 整条链路只有一件事要说清楚：**库里的坐标不是底图的坐标**。
 *
 *   库里        CGCS2000 / 3 度带高斯克吕格，比如 EPSG:4527（中央经线 117°E）
 *   ↓ SQL 里    ST_Transform(geom, 4326) → WGS84 经纬度
 *   ↓ 这里      WGS84 → GCJ-02（火星坐标，高德的瓦片用的是它）
 *   ↓ 这里      GCJ-02 经纬度 → 归一化 Web 墨卡托（[0,1]²，绘制只做一次乘加）
 *   屏幕上      归一化坐标 × (256·2^zoom·dpr) 就是像素
 *
 * 为什么中间要过 GCJ-02：高德的瓦片本身就偏移过，直接把 WGS84 画上去，
 * 在安徽一带会整体偏 400~600 米 —— 地块跟路网对不上，看着像数据错了。
 *
 * ⚠ 天地图的瓦片是 CGCS2000（≈ WGS84），**这一跳必须跳过**，
 * 否则同样的 400~600 米会反向再错一次。要不要纠偏由底图决定，见 needsGcj()。
 */

/** 地球长半轴（GCJ-02 那套克拉索夫斯基椭球参数） */
const A = 6378245.0
const EE = 0.00669342162296594323
const PI = Math.PI

/** 墨卡托能表示的最大纬度，超过这个值 y 会跑到无穷 */
export const MAX_LAT = 85.05112877980659

/* -------------------------------------------------------------- 空间列类型 */

/**
 * 底图种类。`none` 是"不加载瓦片"，离线 / 内网环境下的兜底。
 *
 * 高德（vector / image）用 GCJ-02，天地图（tdt-*）用 CGCS2000 —— 后者与 WGS84
 * 只差厘米级，**千万不能再纠偏**，否则图斑会反向偏出去 400~600 米。
 * 换底图时图元必须重投影，见 needsGcj()。
 */
export type BaseLayer = 'vector' | 'image' | 'tdt-vec' | 'tdt-img' | 'none'

/** 这套底图要不要把 WGS84 纠偏成 GCJ-02 */
export function needsGcj(base: BaseLayer): boolean {
  return base === 'vector' || base === 'image'
}

/** 影像类底图（暗化只压暗、不反色） */
export function isImagery(base: BaseLayer): boolean {
  return base === 'image' || base === 'tdt-img'
}

export interface SpatialType {
  /** geometry / geography */
  base: 'geometry' | 'geography'
  /** POINT / MULTIPOLYGON …，大写；读不出来就当 GEOMETRY */
  geomType: string
  /** 列的 SRID；`geometry(Point)` 这种没写 SRID 的返回 undefined */
  srid?: number
}

/**
 * 解析列类型串里的空间信息。
 *
 * PG 的 `format_type` 给的是 `geometry(MultiPolygon,4527)`，SRID 就在括号里 ——
 * 决定要不要 ST_Transform 全靠它，所以必须解析出来而不是查 geometry_columns
 * （那个视图要 PostGIS 装了才有，视图列也查不到）。
 */
export function parseSpatialType(t: string): SpatialType | null {
  const s = (t ?? '').trim()
  const m = /^(geometry|geography)\b\s*(?:\(\s*([A-Za-z]+)\s*(?:,\s*(-?\d+)\s*)?\))?/i.exec(s)
  if (m) {
    return {
      base: m[1].toLowerCase() as 'geometry' | 'geography',
      geomType: (m[2] || 'GEOMETRY').toUpperCase(),
      srid: m[3] ? Number(m[3]) : undefined
    }
  }
  /*
   * 裸类型名。
   *
   * MySQL 的 `information_schema.columns.column_type` 给的是 `point` / `polygon`，
   * 不带 `geometry` 前缀 —— 只认前缀的话，MySQL 的空间表会被判成"没有空间字段"，
   * 右键能点开「地图查看」，进去却是一片空白。
   *
   * 调用方必须先过 `isSpatialType(t, kind)`：PostgreSQL 也有一个叫 `point` 的内置
   * 图形类型（`(x,y)`，不是 PostGIS），那种列不能进这里。
   */
  if (/^(point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection)$/i.test(s)) {
    return { base: 'geometry', geomType: s.toUpperCase(), srid: undefined }
  }
  /*
   * 达梦：新版本数据字典已经给出具体子类型（ST_POINT / ST_MULTIPOLYGON /
   * ST_MULTILINESTRING …），老版本只有笼统的 ST_GEOMETRY。剥掉 ST_ 前缀后
   * 跟上面的裸类型名对齐（ST_GEOMETRY → GEOMETRY 走通用几何）。
   * 子类型和 SRID 仍存在几何对象自身，地图取数交给 DMGEO2 自己判。
   */
  if (/^ST_/i.test(s)) {
    const sub = s.slice(3).toUpperCase()
    if (
      /^(GEOMETRY|POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)$/.test(
        sub
      )
    ) {
      return { base: 'geometry', geomType: sub, srid: undefined }
    }
  }
  return null
}

/* ----------------------------------------------------------- WGS84 → GCJ-02 */

function outOfChina(lon: number, lat: number): boolean {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271
}

function transformLat(x: number, y: number): number {
  let r =
    -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  r += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  r += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0
  r += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0
  return r
}

function transformLng(x: number, y: number): number {
  let r = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  r += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  r += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0
  r += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0
  return r
}

/**
 * WGS84 → GCJ-02。
 *
 * 境外直接原样返回（这套偏移是国内加密算法，出了国界就没了）。
 * 逆变换不需要：底图和矢量都在 GCJ-02 上，没有"转回去"的场景。
 */
export function wgs84ToGcj02(lon: number, lat: number): [number, number] {
  if (outOfChina(lon, lat)) return [lon, lat]
  let dLat = transformLat(lon - 105.0, lat - 35.0)
  let dLon = transformLng(lon - 105.0, lat - 35.0)
  const radLat = (lat / 180.0) * PI
  let magic = Math.sin(radLat)
  magic = 1 - EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI)
  dLon = (dLon * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI)
  return [lon + dLon, lat + dLat]
}

/* --------------------------------------------------------------- 墨卡托投影 */

/** 经纬度 → 归一化 Web 墨卡托（左上角是 [0,0]，右下角是 [1,1]） */
export function toMerc(lon: number, lat: number): [number, number] {
  const clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat))
  const sin = Math.sin((clamped * PI) / 180)
  return [(lon + 180) / 360, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * PI)]
}

/** 归一化墨卡托 → 经纬度（这里出来的是 GCJ-02，只用来算比例尺 / 显示） */
export function mercToLngLat(x: number, y: number): [number, number] {
  const n = PI - 2 * PI * y
  return [x * 360 - 180, (180 / PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)))]
}

/* ------------------------------------------------------------ GeoJSON → 路径 */

export type ShapeKind = 'polygon' | 'line' | 'point'

export interface MapShape {
  kind: ShapeKind
  /**
   * 每段坐标，扁平存：`[x0,y0,x1,y1,…]`（归一化墨卡托）。
   *
   * 扁平 Float64Array 而不是 `{x,y}[]`：一屏几千个要素、几十万个顶点，
   * 对象数组光是遍历属性就要多花一倍时间，还会不停触发 GC。
   */
  parts: Float64Array[]
}

export interface ProjectedGeometry {
  shapes: MapShape[]
  /** 归一化墨卡托下的外包框 [x0, y0, x1, y1]，用来做视口剔除和"缩放到数据" */
  bbox: [number, number, number, number]
}

/** 一个顶点：经纬度 →（按底图决定是否纠偏到 GCJ-02）→ 归一化墨卡托 */
function project(coord: number[], gcj: boolean): [number, number] {
  const lon = Number(coord?.[0])
  const lat = Number(coord?.[1])
  // 坐标里混进 null / 空环的情况不罕见（脏数据、联合几何），不能让整条要素消失
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return [NaN, NaN]
  if (!gcj) return toMerc(lon, lat)
  const [gLon, gLat] = wgs84ToGcj02(lon, lat)
  return toMerc(gLon, gLat)
}

class Builder {
  shapes: MapShape[] = []
  bbox: [number, number, number, number] | null = null

  /** 要不要纠偏。构造时按底图定，整批要素共用 */
  constructor(private gcj: boolean) {}

  /** 一条坐标串入路径；闭合与否由 kind 决定，不靠 GeoJSON 里那个重复的收尾点 */
  push(pts: number[][], kind: ShapeKind): void {
    if (!pts?.length) return
    const arr = new Float64Array(pts.length * 2)
    let n = 0
    for (const p of pts) {
      const [x, y] = project(p, this.gcj)
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      arr[n++] = x
      arr[n++] = y
      this.grow(x, y)
    }
    if (n === 0) return
    this.shapes.push({ kind, parts: [arr.subarray(0, n)] })
  }

  grow(x: number, y: number): void {
    const b = this.bbox
    if (!b) this.bbox = [x, y, x, y]
    else {
      if (x < b[0]) b[0] = x
      if (y < b[1]) b[1] = y
      if (x > b[2]) b[2] = x
      if (y > b[3]) b[3] = y
    }
  }

  /** 多边形：外环 + 内环放进同一个 shape，绘制时用 evenodd 挖洞 */
  pushPolygon(rings: number[][][]): void {
    const parts: Float64Array[] = []
    for (const ring of rings ?? []) {
      if (!ring?.length) continue
      const arr = new Float64Array(ring.length * 2)
      let n = 0
      for (const p of ring) {
        const [x, y] = project(p, this.gcj)
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue
        arr[n++] = x
        arr[n++] = y
        this.grow(x, y)
      }
      if (n >= 6) parts.push(arr.subarray(0, n))
    }
    if (parts.length) this.shapes.push({ kind: 'polygon', parts })
  }
}

function walk(geom: any, b: Builder): void {
  if (!geom || typeof geom !== 'object') return
  const type = String(geom.type ?? '')
  const c = geom.coordinates
  switch (type) {
    case 'Point':
      b.push([c], 'point')
      return
    case 'MultiPoint':
      b.push(c ?? [], 'point')
      return
    case 'LineString':
      b.push(c ?? [], 'line')
      return
    case 'MultiLineString':
      for (const line of c ?? []) b.push(line ?? [], 'line')
      return
    case 'Polygon':
      b.pushPolygon(c ?? [])
      return
    case 'MultiPolygon':
      for (const poly of c ?? []) b.pushPolygon(poly ?? [])
      return
    case 'GeometryCollection':
      for (const g of geom.geometries ?? []) walk(g, b)
      return
    case 'Feature':
      walk(geom.geometry, b)
      return
    case 'FeatureCollection':
      for (const f of geom.features ?? []) walk(f, b)
      return
    default:
      return
  }
}

/**
 * GeoJSON（WGS84）→ 可直接绘制的形状。
 *
 * 顶点在这里一次性换算完（含 GCJ-02 的三角函数），绘制时只做乘加 ——
 * 拖动地图时每帧都要重算屏幕坐标，逐点再跑一遍 sin/atan 会明显掉帧。
 *
 * `gcj` 由底图决定：高德 true、天地图 false（见 BaseLayer）。
 */
export function projectGeometry(geom: unknown, gcj = true): ProjectedGeometry | null {
  const b = new Builder(gcj)
  walk(geom, b)
  if (!b.shapes.length || !b.bbox) return null
  return { shapes: b.shapes, bbox: b.bbox }
}
