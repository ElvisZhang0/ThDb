import { deflateRawSync, inflateRawSync } from 'node:zlib'

/**
 * Shapefile 读写。
 *
 * 为什么自己写而不是接 gdal / shapefile 这类库：
 * 打包后的客户端要多带一个原生模块（gdal 还得随包发几十 MB 的 so），
 * 而我们只需要「点 / 线 / 面 + 属性表」这一小块 ESRI 规定的子集。
 * 边界很清楚：.shp（几何）+ .shx（索引）+ .dbf（属性）+ .prj（坐标系）+ .cpg（编码），
 * 五个文件按 shapefile 规范的字节布局直接拼，打成一个 zip 交出去。
 *
 * 三条硬规矩：
 *   1. **坐标一律按 WGS84 经纬度写**。.prj 固定成 WGS84，别的坐标系在取数时
 *      ST_Transform 过来 —— 一个包里混着不同坐标系的图元，打开必然错位。
 *   2. **面环方向必须按规范摆**：外环顺时针、内环逆时针。方向错了 QGIS 还能
 *      靠容差猜，ArcGIS 直接当成一个实心大面（洞被填上）。
 *   3. **DBF 的字段名按字节截断**，不能按字符切 —— 中文名 3 字节一个，
 *      按字符切出来的名字在字节层会撕成半个字，读出来是乱码。
 */

export type Pt = [number, number]

export type ShpGeom =
  | { type: 'point'; points: Pt[] }
  | { type: 'multipoint'; points: Pt[] }
  | { type: 'polyline'; parts: Pt[][] }
  /** 面：`outer[i]` 说明第 i 个环是外环还是洞 —— 方向不能靠猜，得从 WKB 结构带过来 */
  | { type: 'polygon'; parts: Pt[][]; outer: boolean[] }

export interface ShpField {
  /** .dbf 里真正写的字段名（≤10 字节，已去重） */
  dbf: string
  /** 对应的表列名 */
  column: string
  kind: 'C' | 'N' | 'D' | 'L'
  width: number
  decimals: number
}

export interface ShpRecord {
  values: (string | number | boolean | null)[]
  geom: ShpGeom
}

/* ------------------------------------------------------------------ WKB → 几何 */

/**
 * PostGIS / MySQL 的 `ST_AsBinary` 结果（十六进制串）转成 shapefile 能写的形状。
 *
 * 支持 2D / Z / M / ZM 以及 EWKB 的 SRID 前缀：Z、M 直接丢掉 ——
 * shapefile 的 Z 形状（type 11/13/15）不是所有工具都认，写 2D 最稳，
 * 而且我们的用途（导入另一个库、在 QGIS 里看）根本用不上高程。
 */
export function wkbToGeom(input: string | Buffer, at = 0): { geom: ShpGeom; end: number } {
  const buf = typeof input === 'string' ? Buffer.from(input.replace(/\s+/g, ''), 'hex') : input
  return readWkb(buf, at)
}

interface RawGeom {
  base: number
  /** 点序列（已经按 parts 摊平） */
  parts: Pt[][]
  /** 与 parts 同长：true = 面外环。非面几何一律 false，没有意义 */
  outer: boolean[]
  end: number
}

function readWkb(buf: Buffer, off: number): { geom: ShpGeom; end: number } {
  const g = readRaw(buf, off)
  switch (g.base) {
    case 1:
      return { geom: { type: 'point', points: g.parts[0] ?? [] }, end: g.end }
    case 4:
      return {
        geom: { type: 'multipoint', points: g.parts.flat() },
        end: g.end
      }
    case 2:
    case 5:
      // LineString / MultiLineString
      return { geom: { type: 'polyline', parts: g.parts }, end: g.end }
    case 3:
    case 6:
    case 7: {
      /*
       * Polygon / MultiPolygon / GeometryCollection：
       * 环全部塞进一条记录里，靠绕向区分外环和洞 —— 这是 shapefile 自己的表达方式。
       * 哪个是外环不能靠方向猜（库里两种绕向都有），只能用 WKB 结构里
       * 「每个 Polygon 的第一个环是外环」这条规则带过来。
       */
      const parts: Pt[][] = []
      const outer: boolean[] = []
      g.parts.forEach((ring, i) => {
        if (ring.length < 3) return
        parts.push(ring)
        outer.push(g.outer[i] ?? false)
      })
      return { geom: { type: 'polygon', parts, outer }, end: g.end }
    }
    default:
      throw new Error(`这个几何类型（WKB ${g.base}）导不出 shapefile`)
  }
}

function readRaw(buf: Buffer, off: number): RawGeom {
  if (off + 5 > buf.length) throw new Error('WKB 数据不完整')
  const little = buf[off] === 1
  const rdU32 = (p: number) => (little ? buf.readUInt32LE(p) : buf.readUInt32BE(p))
  const rdI32 = (p: number) => (little ? buf.readInt32LE(p) : buf.readInt32BE(p))
  const rdF64 = (p: number) => (little ? buf.readDoubleLE(p) : buf.readDoubleBE(p))

  let p = off + 1
  let type = rdU32(p)
  p += 4

  // EWKB：高 3 位分别是 SRID / M / Z 标志
  const hasSrid = (type & 0x20000000) !== 0
  const ewkbM = (type & 0x40000000) !== 0
  const ewkbZ = (type & 0x80000000) !== 0
  type = type & 0x0fffffff

  let hasZ = ewkbZ
  let hasM = ewkbM
  if (type >= 3000) {
    hasZ = true
    hasM = true
    type -= 3000
  } else if (type >= 2000) {
    hasM = true
    type -= 2000
  } else if (type >= 1000) {
    hasZ = true
    type -= 1000
  }
  if (hasSrid) p += 4

  const dims = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0)
  const readPt = (): Pt => {
    const x = rdF64(p)
    const y = rdF64(p + 8)
    p += 8 * dims
    return [x, y]
  }

  switch (type) {
    case 1:
      return { base: 1, parts: [[readPt()]], outer: [false], end: p }

    case 2: {
      const n = rdI32(p)
      p += 4
      const line: Pt[] = []
      for (let i = 0; i < n; i++) line.push(readPt())
      return { base: 2, parts: [line], outer: [false], end: p }
    }

    case 3: {
      const n = rdI32(p)
      p += 4
      const rings: Pt[][] = []
      for (let i = 0; i < n; i++) {
        const m = rdI32(p)
        p += 4
        const ring: Pt[] = []
        for (let j = 0; j < m; j++) ring.push(readPt())
        rings.push(ring)
      }
      // OGC 规矩：第一个环是外环，其余是它的洞
      return { base: 3, parts: rings, outer: rings.map((_, i) => i === 0), end: p }
    }

    case 4: {
      const n = rdI32(p)
      p += 4
      const pts: Pt[] = []
      for (let i = 0; i < n; i++) pts.push(readPt())
      return { base: 4, parts: [pts], outer: [false], end: p }
    }

    case 5: {
      // MultiLineString
      const n = rdI32(p)
      p += 4
      const lines: Pt[][] = []
      for (let i = 0; i < n; i++) {
        const sub = readRaw(buf, p)
        lines.push(...sub.parts)
        p = sub.end
      }
      return { base: 5, parts: lines, outer: lines.map(() => false), end: p }
    }

    case 6:
    case 7: {
      // MultiPolygon / GeometryCollection：逐个读子几何，环全部收下
      const n = rdI32(p)
      p += 4
      const rings: Pt[][] = []
      const outer: boolean[] = []
      for (let i = 0; i < n; i++) {
        const sub = readRaw(buf, p)
        p = sub.end
        if (sub.base === 6 || sub.base === 5) {
          // 多面 / 多线：子几何里已经带好了内外环标记
          rings.push(...sub.parts)
          outer.push(...sub.outer)
        } else if (sub.base === 3 || sub.base === 1) {
          rings.push(...sub.parts)
          outer.push(...sub.outer)
        }
      }
      return { base: 6, parts: rings, outer, end: p }
    }

    default:
      throw new Error(`不认识的 WKB 类型 ${type}`)
  }
}

/* ---------------------------------------------------------------- 环方向与面积 */

/** 鞋带公式：正 = 逆时针，负 = 顺时针（X 向东、Y 向北的标准平面坐标） */
function signedArea(ring: Pt[]): number {
  let a = 0
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, y1] = ring[i]
    const [x2, y2] = ring[(i + 1) % n]
    a += x1 * y2 - x2 * y1
  }
  return a / 2
}

/** 外环 → 顺时针，内环 → 逆时针。方向不对就地翻转（不改变形态，只改绕向） */
function orient(ring: Pt[], outer: boolean): Pt[] {
  const a = signedArea(ring)
  if (!a) return ring
  const clockwise = a < 0
  return clockwise === outer ? ring : [...ring].reverse()
}

/**
 * 把环摆成 shapefile 认的方向：外环顺时针、洞逆时针。
 *
 * 内外环的身份由 WKB 结构决定（`outer[]`），**不能按方向反推** ——
 * PostGIS 里同一条 SQL 建出来的面和洞，绕向完全可能跟我们的期望相反。
 * 反推的话，运气不好会把整个面的洞当成外环，结果多出一个实心块。
 */
function orderRings(rings: Pt[][], outer: boolean[]): Pt[][] {
  const out: Pt[][] = []
  rings.forEach((r, i) => {
    if (r.length < 3) return
    out.push(orient(r, outer[i] ?? true))
  })
  return out
}

/* ------------------------------------------------------------------- 写 .shp */

const SHP_NULL = 0
const SHP_POINT = 1
const SHP_POLYLINE = 3
const SHP_POLYGON = 5
const SHP_MULTIPOINT = 8

interface Box {
  xmin: number
  ymin: number
  xmax: number
  ymax: number
}

function emptyBox(): Box {
  return {
    xmin: Number.POSITIVE_INFINITY,
    ymin: Number.POSITIVE_INFINITY,
    xmax: Number.NEGATIVE_INFINITY,
    ymax: Number.NEGATIVE_INFINITY
  }
}

function grow(b: Box, pts: Pt[]): void {
  for (const [x, y] of pts) {
    if (x < b.xmin) b.xmin = x
    if (y < b.ymin) b.ymin = y
    if (x > b.xmax) b.xmax = x
    if (y > b.ymax) b.ymax = y
  }
}

function boxOf(pts: Pt[][]): Box {
  const b = emptyBox()
  for (const p of pts) grow(b, p)
  const safe = (v: number, fb: number) => (Number.isFinite(v) ? v : fb)
  if (b.xmin > b.xmax) return { xmin: 0, ymin: 0, xmax: 0, ymax: 0 }
  return {
    xmin: safe(b.xmin, 0),
    ymin: safe(b.ymin, 0),
    xmax: safe(b.xmax, 0),
    ymax: safe(b.ymax, 0)
  }
}

/** 一条记录的内容（不含记录头那 8 字节），类型与点序列都由 ShpGeom 决定 */
function recordContent(geom: ShpGeom, type: number): Buffer {
  const empty = geom.type === 'point' ? geom.points.length === 0 : false
  if (empty) {
    const b = Buffer.alloc(4)
    b.writeInt32LE(SHP_NULL, 0)
    return b
  }

  if (type === SHP_POINT) {
    const [x, y] = geom.type === 'point' ? geom.points[0] : [0, 0]
    const b = Buffer.alloc(20)
    b.writeInt32LE(SHP_POINT, 0)
    b.writeDoubleLE(x, 4)
    b.writeDoubleLE(y, 12)
    return b
  }

  if (type === SHP_MULTIPOINT) {
    const pts = geom.type === 'multipoint' ? geom.points : []
    const b = Buffer.alloc(4 + 32 + 4 + pts.length * 16)
    let p = 0
    b.writeInt32LE(SHP_MULTIPOINT, p)
    p += 4
    const box = boxOf([pts])
    for (const v of [box.xmin, box.ymin, box.xmax, box.ymax]) {
      b.writeDoubleLE(v, p)
      p += 8
    }
    b.writeInt32LE(pts.length, p)
    p += 4
    for (const [x, y] of pts) {
      b.writeDoubleLE(x, p)
      b.writeDoubleLE(y, p + 8)
      p += 16
    }
    return b
  }

  // 线 / 面：type + bbox + numParts + numPoints + parts[] + points[]
  const rawParts =
    geom.type === 'polyline' || geom.type === 'polygon' ? geom.parts : []
  const outerFlags = geom.type === 'polygon' ? geom.outer : []
  const parts =
    type === SHP_POLYGON
      ? orderRings(rawParts, outerFlags)
      : rawParts.filter((p) => p.length >= 2)
  const totalPts = parts.reduce((n, p) => n + p.length, 0)
  const b = Buffer.alloc(4 + 32 + 4 + 4 + parts.length * 4 + totalPts * 16)
  let p = 0
  b.writeInt32LE(type, p)
  p += 4
  const box = boxOf(parts)
  for (const v of [box.xmin, box.ymin, box.xmax, box.ymax]) {
    b.writeDoubleLE(v, p)
    p += 8
  }
  b.writeInt32LE(parts.length, p)
  p += 4
  b.writeInt32LE(totalPts, p)
  p += 4
  let idx = 0
  for (const part of parts) {
    b.writeInt32LE(idx, p)
    p += 4
    idx += part.length
  }
  for (const part of parts) {
    for (const [x, y] of part) {
      b.writeDoubleLE(x, p)
      b.writeDoubleLE(y, p + 8)
      p += 16
    }
  }
  return b
}

function shpHeader(fileLenBytes: number, type: number, box: Box): Buffer {
  const h = Buffer.alloc(100)
  h.writeInt32BE(9994, 0)
  h.writeInt32BE(0, 4)
  h.writeInt32BE(0, 8)
  h.writeInt32BE(0, 12)
  h.writeInt32BE(0, 16)
  h.writeInt32BE(0, 20)
  // 文件长度以 16 位字为单位，含头本身
  h.writeInt32BE(fileLenBytes / 2, 24)
  h.writeInt32LE(1000, 28)
  h.writeInt32LE(type, 32)
  h.writeDoubleLE(box.xmin, 36)
  h.writeDoubleLE(box.ymin, 44)
  h.writeDoubleLE(box.xmax, 52)
  h.writeDoubleLE(box.ymax, 60)
  h.writeDoubleLE(0, 68)
  h.writeDoubleLE(0, 76)
  h.writeDoubleLE(0, 84)
  h.writeDoubleLE(0, 92)
  return h
}

/* ------------------------------------------------------------------- 写 .dbf */

function padBytes(s: string, width: number): Buffer {
  const raw = Buffer.from(s, 'utf-8')
  const out = Buffer.alloc(width, 0x20)
  // 按字节截断：中文一个字 3 字节，按字符切会在字节层撕成半个字
  raw.copy(out, 0, 0, Math.min(raw.length, width))
  return out
}

function dbfValue(v: string | number | boolean | null, f: ShpField): string {
  if (v === null || v === undefined) return ''
  if (f.kind === 'N') {
    const n = typeof v === 'number' ? v : Number(String(v).trim())
    if (!Number.isFinite(n)) return ''
    return f.decimals > 0 ? n.toFixed(f.decimals) : String(Math.round(n))
  }
  if (f.kind === 'L') {
    const s = typeof v === 'boolean' ? (v ? 'T' : 'F') : String(v).trim().toUpperCase()
    if (['TRUE', 'T', '1', 'Y', 'YES'].includes(s)) return 'T'
    if (['FALSE', 'F', '0', 'N', 'NO'].includes(s)) return 'F'
    return '?'
  }
  if (f.kind === 'D') {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v).trim())
    return m ? m[1] + m[2] + m[3] : ''
  }
  return String(v)
}

function buildDbf(fields: ShpField[], rows: ShpRecord[]): Buffer {
  const headerLen = 32 + fields.length * 32 + 1
  const recordLen = 1 + fields.reduce((n, f) => n + f.width, 0)
  const buf = Buffer.alloc(headerLen + rows.length * recordLen + 1, 0x20)

  const now = new Date()
  buf[0] = 0x03
  buf[1] = now.getFullYear() - 1900
  buf[2] = now.getMonth() + 1
  buf[3] = now.getDate()
  buf.writeUInt32LE(rows.length, 4)
  buf.writeUInt16LE(headerLen, 8)
  buf.writeUInt16LE(recordLen, 10)

  let p = 32
  for (const f of fields) {
    const nameBuf = Buffer.alloc(11)
    Buffer.from(f.dbf, 'utf-8').copy(nameBuf, 0, 0, Math.min(Buffer.byteLength(f.dbf), 10))
    nameBuf.copy(buf, p)
    buf[p + 11] = f.kind.charCodeAt(0)
    buf.writeUInt32LE(0, p + 12)
    buf[p + 16] = f.width
    buf[p + 17] = f.decimals
    p += 32
  }
  buf[p] = 0x0d
  p = headerLen

  for (const r of rows) {
    buf[p++] = 0x20
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]
      const s = dbfValue(r.values[i] ?? null, f)
      const cell = padBytes(s, f.width)
      // 数值右对齐，这是 dBASE 的惯例，读的一方（尤其老工具）靠右对齐判列
      if (f.kind === 'N') {
        const trimmed = s.slice(-f.width)
        cell.fill(0x20)
        Buffer.from(trimmed, 'utf-8').copy(cell, f.width - Buffer.byteLength(trimmed))
      }
      cell.copy(buf, p)
      p += f.width
    }
  }
  buf[buf.length - 1] = 0x1a
  return buf
}

/* --------------------------------------------------------------------- 写 zip */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function dosTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  }
}

export function zipFiles(files: { name: string; data: Buffer }[]): Buffer {
  const { time, date } = dosTime(new Date())
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const f of files) {
    const name = Buffer.from(f.name, 'utf-8')
    const crc = crc32(f.data)
    const deflated = deflateRawSync(f.data, { level: 6 })
    const useDeflate = deflated.length < f.data.length
    const body = useDeflate ? deflated : f.data
    const method = useDeflate ? 8 : 0

    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    // bit 11：文件名是 UTF-8。不置这一位，中文包名在 Windows 资源管理器里会乱码
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(f.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    name.copy(local, 30)
    locals.push(local, body)

    const cen = Buffer.alloc(46 + name.length)
    cen.writeUInt32LE(0x02014b50, 0)
    cen.writeUInt16LE(20, 4)
    cen.writeUInt16LE(20, 6)
    cen.writeUInt16LE(0x0800, 8)
    cen.writeUInt16LE(method, 10)
    cen.writeUInt16LE(time, 12)
    cen.writeUInt16LE(date, 14)
    cen.writeUInt32LE(crc, 16)
    cen.writeUInt32LE(body.length, 20)
    cen.writeUInt32LE(f.data.length, 24)
    cen.writeUInt16LE(name.length, 28)
    cen.writeUInt32LE(offset, 42)
    name.copy(cen, 46)
    centrals.push(cen)

    offset += local.length + body.length
  }

  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)

  return Buffer.concat([...locals, cd, end])
}

/* --------------------------------------------------------------------- 读 zip */

export function unzip(buf: Buffer): Record<string, Buffer> {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到目录区）')

  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out: Record<string, Buffer> = {}

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 目录区损坏')
    const method = buf.readUInt16LE(p + 10)
    const csize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf-8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const start = localOff + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(start, start + csize)
    out[name.split('/').pop()!.toLowerCase()] = method === 8 ? inflateRawSync(raw) : Buffer.from(raw)
  }
  return out
}

/* ------------------------------------------------------------------- 打包写出 */

/**
 * .prj 用 ESRI 的 WKT1 写法，末尾带上 `AUTHORITY["EPSG","4326"]`。
 *
 * 少这一段，QGIS 能认（它靠名字猜），ArcGIS 会当成"自定义坐标系"，
 * 打开就提示"坐标系统未知"；我们自己的导入器也要靠这串数字判断 srid。
 */
export const WGS84_PRJ =
  'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],' +
  'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]'

export interface ShapefileInput {
  /** 文件名主干，不带扩展名 */
  baseName: string
  fields: ShpField[]
  records: ShpRecord[]
}

export interface ShapefileOutput {
  zip: Buffer
  shapeType: string
  /** 因为形状混杂被丢掉的记录（比如一个包里同时有点和面） */
  skipped: number
}

/**
 * 生成整个 zip 包。
 *
 * 点 / 线 / 面三种形状不能混在一个 .shp 里（文件头只有一个 shape type），
 * 遇到混杂的输入不报错、也不去猜：按第一条记录的形状为准，其余跳过并在
 * 返回值里报数 —— 用户至少能拿到能用的那一部分，而不是一整包都导不出来。
 */
export function buildShapefile(input: ShapefileInput): ShapefileOutput {
  const records = input.records
  if (!records.length) throw new Error('这张表里没有可导出的图元')

  const first = records[0].geom
  const type =
    first.type === 'point' || first.type === 'multipoint'
      ? SHP_POINT
      : first.type === 'polyline'
        ? SHP_POLYLINE
        : SHP_POLYGON

  const keep: ShpRecord[] = []
  let skipped = 0
  for (const r of records) {
    const t =
      r.geom.type === 'point' || r.geom.type === 'multipoint'
        ? SHP_POINT
        : r.geom.type === 'polyline'
          ? SHP_POLYLINE
          : SHP_POLYGON
    if (t !== type) {
      skipped++
      continue
    }
    keep.push(r)
  }
  if (!keep.length) throw new Error('所有图元的形状都不一致，无法写进同一个 shapefile')

  const box = emptyBox()
  const contents = keep.map((r) => {
    if (r.geom.type === 'point') grow(box, r.geom.points)
    else if (r.geom.type === 'multipoint') grow(box, r.geom.points)
    else grow(box, r.geom.parts.flat())
    return recordContent(r.geom, type)
  })
  const finalBox =
    box.xmin > box.xmax
      ? { xmin: 0, ymin: 0, xmax: 0, ymax: 0 }
      : { xmin: box.xmin, ymin: box.ymin, xmax: box.xmax, ymax: box.ymax }

  // .shp：头 + 每条记录（记录头 8 字节 + 内容）
  const bodyLen = contents.reduce((n, c) => n + 8 + c.length, 0)
  const shp = Buffer.alloc(100 + bodyLen)
  shpHeader(100 + bodyLen, type, finalBox).copy(shp, 0)
  let p = 100
  contents.forEach((c, i) => {
    shp.writeInt32BE(i + 1, p)
    shp.writeInt32BE(c.length / 2, p + 4)
    c.copy(shp, p + 8)
    p += 8 + c.length
  })

  // .shx：每条记录只有「偏移 + 长度」两个 32 位整数
  const shx = Buffer.alloc(100 + keep.length * 8)
  shpHeader(shx.length, type, finalBox).copy(shx, 0)
  let off = 100
  for (let i = 0; i < contents.length; i++) {
    shx.writeInt32BE(off / 2, 100 + i * 8)
    shx.writeInt32BE(contents[i].length / 2, 100 + i * 8 + 4)
    off += 8 + contents[i].length
  }

  const dbf = buildDbf(input.fields, keep)
  const base = input.baseName

  return {
    zip: zipFiles([
      { name: `${base}.shp`, data: shp },
      { name: `${base}.shx`, data: shx },
      { name: `${base}.dbf`, data: dbf },
      { name: `${base}.prj`, data: Buffer.from(WGS84_PRJ, 'utf-8') },
      // .cpg 告诉读的一边「属性表是 UTF-8」：不写的话中文会按 GBK 解成乱码
      { name: `${base}.cpg`, data: Buffer.from('UTF-8', 'utf-8') }
    ]),
    shapeType: type === SHP_POINT ? '点' : type === SHP_POLYLINE ? '线' : '面',
    skipped
  }
}

/* ------------------------------------------------------------------- 读 shp 包 */

export interface ReadShapefileResult {
  /** WKT，坐标系按 .prj 声明的 srid（没有 .prj 就当 4326） */
  features: { wkt: string; props: Record<string, string | number | null> }[]
  fieldNames: string[]
  shapeType: string
  srid: number
  warnings: string[]
}

/** DBF 里没有 .cpg 时怎么猜编码：先按 UTF-8 严格解，解不动就退回 GBK */
function decodeText(buf: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gbk').decode(buf)
    } catch {
      return buf.toString('utf-8')
    }
  }
}

function trimText(s: string): string {
  return s.replace(/\u0000/g, '').replace(/\s+$/, '')
}

interface DbfTable {
  fields: { name: string; kind: string; width: number; decimals: number }[]
  rows: (string | number | null)[][]
}

function parseDbf(buf: Buffer): DbfTable {
  const count = buf.readUInt32LE(4)
  const headerLen = buf.readUInt16LE(8)
  const recordLen = buf.readUInt16LE(10)

  const fields: DbfTable['fields'] = []
  for (let p = 32; p + 32 <= headerLen - 1; p += 32) {
    if (buf[p] === 0x0d) break
    const nameRaw = buf.subarray(p, p + 11)
    const zero = nameRaw.indexOf(0)
    const name = decodeText(zero >= 0 ? nameRaw.subarray(0, zero) : nameRaw).trim()
    fields.push({
      name,
      kind: String.fromCharCode(buf[p + 11]),
      width: buf[p + 16],
      decimals: buf[p + 17]
    })
  }

  const rows: DbfTable['rows'] = []
  let p = headerLen
  for (let i = 0; i < count && p + recordLen <= buf.length; i++) {
    const deleted = buf[p] === 0x2a
    p += 1
    const row: (string | number | null)[] = []
    for (const f of fields) {
      const cell = buf.subarray(p, p + f.width)
      p += f.width
      const s = decodeText(cell)
      if (deleted) {
        row.push(null)
        continue
      }
      if (f.kind === 'N' || f.kind === 'F') {
        const t = s.trim()
        if (!t) row.push(null)
        else {
          const n = Number(t)
          row.push(Number.isFinite(n) ? n : null)
        }
      } else if (f.kind === 'L') {
        const t = s.trim().toUpperCase()
        row.push(t === 'T' || t === 'Y' ? 1 : t === 'F' || t === 'N' ? 0 : null)
      } else {
        const t = trimText(s)
        row.push(t === '' ? null : t)
      }
    }
    if (!deleted) rows.push(row)
  }
  return { fields, rows }
}

interface ShpShape {
  type: number
  points: Pt[]
  parts: number[]
}

function readShpShapes(buf: Buffer): ShpShape[] {
  const out: ShpShape[] = []
  let p = 100
  while (p + 8 <= buf.length) {
    const len = buf.readInt32BE(p + 4) * 2
    const start = p + 8
    const end = start + len
    if (end > buf.length) break
    const type = buf.readInt32LE(start)
    const shape: ShpShape = { type, points: [], parts: [] }

    if (type === SHP_POINT) {
      shape.points.push([buf.readDoubleLE(start + 4), buf.readDoubleLE(start + 12)])
    } else if (type === SHP_MULTIPOINT) {
      const n = buf.readInt32LE(start + 36)
      let q = start + 40
      for (let i = 0; i < n; i++) {
        shape.points.push([buf.readDoubleLE(q), buf.readDoubleLE(q + 8)])
        q += 16
      }
    } else if (type === SHP_POLYLINE || type === SHP_POLYGON) {
      const numParts = buf.readInt32LE(start + 36)
      const numPoints = buf.readInt32LE(start + 40)
      let q = start + 44
      for (let i = 0; i < numParts; i++) {
        shape.parts.push(buf.readInt32LE(q))
        q += 4
      }
      for (let i = 0; i < numPoints; i++) {
        shape.points.push([buf.readDoubleLE(q), buf.readDoubleLE(q + 8)])
        q += 16
      }
    } else if (type === 11 || type === 13 || type === 15) {
      // Z 形状：布局和 2D 一样，只是一条记录后面多一段 Z（有时再跟 M），忽略即可
      const numParts = buf.readInt32LE(start + 36)
      const numPoints = buf.readInt32LE(start + 40)
      let q = start + 44
      for (let i = 0; i < numParts; i++) {
        shape.parts.push(buf.readInt32LE(q))
        q += 4
      }
      for (let i = 0; i < numPoints; i++) {
        shape.points.push([buf.readDoubleLE(q), buf.readDoubleLE(q + 8)])
        q += 16
      }
      shape.type = type === 11 ? SHP_POINT : type === 13 ? SHP_POLYLINE : SHP_POLYGON
    } else if (type !== SHP_NULL) {
      // 不认识就跳过这一条，不整包失败
    }

    if (shape.points.length) out.push(shape)
    p = end
  }
  return out
}

function fmt(n: number): string {
  // 经纬度 1e-9 度 ≈ 0.1 毫米，再多的位数是噪声
  const v = Math.abs(n) < 1e-12 ? 0 : n
  return String(Math.round(v * 1e9) / 1e9)
}

function ringToWkt(ring: Pt[]): string {
  const closed =
    ring.length > 1 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1]
      ? ring
      : [...ring, ring[0]]
  return '(' + closed.map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(', ') + ')'
}

function shapeToWkt(s: ShpShape): string {
  if (s.type === SHP_POINT) {
    const [pt] = s.points
    return `POINT(${fmt(pt[0])} ${fmt(pt[1])})`
  }
  if (s.type === SHP_MULTIPOINT) {
    return 'MULTIPOINT(' + s.points.map(([x, y]) => `(${fmt(x)} ${fmt(y)})`).join(', ') + ')'
  }

  const bounds = [...s.parts, s.points.length]
  const parts: Pt[][] = []
  for (let i = 0; i < bounds.length - 1; i++) {
    parts.push(s.points.slice(bounds[i], bounds[i + 1]))
  }
  if (!parts.length) parts.push(s.points)

  if (s.type === SHP_POLYLINE) {
    if (parts.length === 1) return 'LINESTRING(' + parts[0].map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(', ') + ')'
    return 'MULTILINESTRING(' + parts.map(ringToWkt).join(', ') + ')'
  }

  /*
   * 面：shapefile 靠绕向分组 —— 外环顺时针、洞逆时针。
   * 这里按同样规则还原成 POLYGON / MULTIPOLYGON；遇到方向不规范的包，
   * 退一步把所有环当成独立面（宁可多个面，也不要把洞填成实心）。
   */
  const polys: Pt[][][] = []
  for (const ring of parts) {
    if (ring.length < 3) continue
    const isHole = signedArea(ring) > 0
    if (isHole && polys.length) polys[polys.length - 1].push(ring)
    else polys.push([ring])
  }
  if (!polys.length) throw new Error('这个面要素没有合法的环')
  if (polys.length === 1) return 'POLYGON(' + polys[0].map(ringToWkt).join(', ') + ')'
  return 'MULTIPOLYGON(' + polys.map((p) => '(' + p.map(ringToWkt).join(', ') + ')').join(', ') + ')'
}

export function readShapefile(zip: Buffer): ReadShapefileResult {
  const files = unzip(zip)
  const shp = files['.shp'] ?? Object.entries(files).find(([k]) => k.endsWith('.shp'))?.[1]
  if (!shp) throw new Error('这个压缩包里没有 .shp 文件')

  const dbf = Object.entries(files).find(([k]) => k.endsWith('.dbf'))?.[1]
  const prj = Object.entries(files).find(([k]) => k.endsWith('.prj'))?.[1]
  const warnings: string[] = []

  const shapes = readShpShapes(shp)
  if (!shapes.length) throw new Error('这个 .shp 里没有图元')

  const table = dbf ? parseDbf(dbf) : { fields: [], rows: [] }
  if (!dbf) warnings.push('压缩包里没有 .dbf，只导入几何，不导入属性')

  /*
   * .prj 只认「能不能读到 EPSG 号」。读到就按它建几何，
   * 读不到（自定义投影 / 只有 WKT1 名称）统一当 4326 —— 写 shp 时我们固定是 WGS84，
   * 绝大多数回流的包也都是它。
   */
  let srid = 4326
  if (prj) {
    const txt = prj.toString('utf-8')
    const m = /AUTHORITY\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]/i.exec(txt)
    if (m) srid = Number(m[1])
    else warnings.push('坐标系的 .prj 里没有 EPSG 号，按 WGS84（4326）处理')
  }

  const features = shapes.map((s, i) => {
    const props: Record<string, string | number | null> = {}
    const row = table.rows[i]
    if (row) table.fields.forEach((f, k) => (props[f.name] = row[k] ?? null))
    return { wkt: shapeToWkt(s), props }
  })

  const type0 = shapes[0].type
  return {
    features,
    fieldNames: table.fields.map((f) => f.name),
    shapeType: type0 === SHP_POINT ? '点' : type0 === SHP_POLYLINE ? '线' : '面',
    srid,
    warnings
  }
}
