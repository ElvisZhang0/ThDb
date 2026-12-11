#!/usr/bin/env node
/**
 * 生成应用图标。
 *
 * 为什么不引 sharp / pngjs：只需要画一个几何图形，多装一个带原生依赖的包不划算。
 * 这里用一个几十行的软件光栅器 —— 每个像素做 3×3 超采样求覆盖率，
 * 再用 Node 自带的 zlib 编成 PNG，ICO 直接把 PNG 塞进去（Vista 之后都支持）。
 *
 * 产物：
 *   build/icon.png          512×512，mac / 通用
 *   build/icon.ico          内嵌 256×256 PNG，Windows 安装包与任务栏
 *   build/icons/NxN.png     16~512，Linux 需要一整套
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* -------------------------------------------------------------- PNG 编码 */

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** rgba: Uint8Array，长度 w*h*4 */
function encodePng(rgba, w, h) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  // 10/11/12 = compression / filter / interlace，全 0

  // 每行前面加一个 filter 字节（0 = None）。图很小，不做行过滤也够。
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * (w * 4 + 1)
    raw[rowStart] = 0
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, rowStart + 1)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/* ---------------------------------------------------------------- 光栅器 */

const SS = 3 // 每轴 3 个采样点

/** 平滑过渡：把距离映射成 0~1 的覆盖率 */
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r)
  const cy = Math.min(Math.max(y, y0 + r), y1 - r)
  const dx = x - cx
  const dy = y - cy
  return dx * dx + dy * dy <= r * r
}

function insideEllipse(x, y, cx, cy, rx, ry) {
  const dx = (x - cx) / rx
  const dy = (y - cy) / ry
  return dx * dx + dy * dy <= 1
}

/** 点到线段的距离平方。用平方省掉 sqrt —— 512×512×9 次采样，乘不起这个开销 */
function dist2ToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  let t = ((px - ax) * dx + (py - ay) * dy) / len2
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const qx = ax + t * dx - px
  const qy = ay + t * dy - py
  return qx * qx + qy * qy
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t)
  ]
}

/**
 * 画图标：深色圆角底 + 一颗中心节点连向三个端点。
 *
 * 为什么换成「连接枢纽」而不是老版本的数据库圆柱：
 *   - 圆柱是数据库工具里最烂大街的符号，跟 Navicat / DBeaver 摆在任务栏上分不清；
 *   - 老版两道腰线 + 右下角小点在 16px 下糊成一团，只剩一坨青色；
 *   - ThBD 的核心不是"一个数据库"，而是"一个客户端连 PostgreSQL / MySQL /
 *     KingBase / DM / Oracle / MSSQL / MongoDB / Redis"，枢纽网络才是它的身份。
 *
 * 三个端点取上二下一的三角布局：比十字少一条线，16px 下不糊；
 * 比水平一字有层次，小尺寸也能看出是"一拖三"的连接关系。
 */
function render(size) {
  const out = new Uint8Array(size * size * 4)
  const S = size

  // 深蓝黑底 + 青绿主线，跟界面深色主题的 --accent (#2dd4bf) 同一支颜色
  const BG1 = [17, 25, 37]
  const BG2 = [9, 14, 22]
  const LINE = [45, 212, 191]
  const HUB = [94, 234, 212]
  const NODE = [20, 184, 166]

  const pad = S * 0.055
  const radius = S * 0.225

  /*
   * 枢纽在正中；三个端点代表不同类型的数据源。
   *
   * 图形要占满画布的 76% 宽，不是 45%：16px 任务栏图标里，0.055S 的端点
   * 只有 1.8px，加上 0.019S 的线（0.6px）会被超采样抹成一小坨。放大主体、
   * 加粗线条之后，16px 下中心圆 4.3px、端点 2.2px、线 0.7px，还能看清结构。
   */
  const hx = S * 0.5
  const hy = S * 0.48
  const hubR = S * 0.135
  const nodes = [
    [S * 0.19, S * 0.24],
    [S * 0.81, S * 0.24],
    [S * 0.5, S * 0.81]
  ]
  const nodeR = S * 0.07
  const halfLine = S * 0.023

  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      let bgCov = 0
      let lineCov = 0
      let nodeCov = 0
      let hubCov = 0

      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const px = x + (sx + 0.5) / SS
          const py = y + (sy + 0.5) / SS

          if (!insideRoundRect(px, py, pad, pad, S - pad, S - pad, radius)) continue
          bgCov += 1

          // 三条连线：中心 → 三个端点
          for (const [nx, ny] of nodes) {
            if (dist2ToSegment(px, py, hx, hy, nx, ny) <= halfLine * halfLine) {
              lineCov += 1
              break
            }
          }
          for (const [nx, ny] of nodes) {
            if (insideEllipse(px, py, nx, ny, nodeR, nodeR)) nodeCov += 1
          }
          if (insideEllipse(px, py, hx, hy, hubR, hubR)) hubCov += 1
        }
      }

      const n = SS * SS
      const covBg = bgCov / n
      if (covBg === 0) continue

      // 背景：左上到右下的线性渐变
      const t = clamp01((x / S) * 0.55 + (y / S) * 0.45 + 0.15)
      let rgb = mix(BG1, BG2, t)

      // 合成顺序：线 → 端点 → 中心。中心最后画，保证枢纽是最亮的一颗
      rgb = mix(rgb, LINE, clamp01((lineCov / n) * 1.3))
      rgb = mix(rgb, NODE, clamp01(nodeCov / n))
      rgb = mix(rgb, HUB, clamp01(hubCov / n))

      const i = (y * S + x) * 4
      out[i] = rgb[0]
      out[i + 1] = rgb[1]
      out[i + 2] = rgb[2]
      out[i + 3] = Math.round(clamp01(covBg) * 255)
    }
  }
  return out
}

/* ------------------------------------------------------------------ ICO */

/** 单张 256×256 PNG 的 ICO。Vista 之后的 Windows 都认这种格式 */
function encodeIco(png, size) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type = icon
  header.writeUInt16LE(1, 4) // count

  const entry = Buffer.alloc(16)
  entry[0] = size >= 256 ? 0 : size // 宽，0 表示 256
  entry[1] = size >= 256 ? 0 : size
  entry[2] = 0 // 调色板数
  entry[3] = 0 // reserved
  entry.writeUInt16LE(1, 4) // color planes
  entry.writeUInt16LE(32, 6) // bits per pixel
  entry.writeUInt32LE(png.length, 8)
  entry.writeUInt32LE(6 + 16, 12) // 数据偏移

  return Buffer.concat([header, entry, png])
}

/* --------------------------------------------------------------- 主流程 */

const buildDir = path.join(root, 'build')
const iconsDir = path.join(buildDir, 'icons')
fs.mkdirSync(iconsDir, { recursive: true })

const SIZES = [16, 32, 48, 64, 128, 256, 512]

for (const size of SIZES) {
  const px = render(size)
  const png = encodePng(px, size, size)
  if (size === 512) fs.writeFileSync(path.join(buildDir, 'icon.png'), png)
  if (size === 256) fs.writeFileSync(path.join(buildDir, 'icon.ico'), encodeIco(png, 256))
  fs.writeFileSync(path.join(iconsDir, `${size}x${size}.png`), png)
  console.log(`  ✓ ${size}×${size}`)
}

console.log('✓ 图标已生成到 build/')
