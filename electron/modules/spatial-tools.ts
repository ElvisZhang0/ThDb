/**
 * 空间数据增强：GeoJSON 导出、几何有效性、空间索引、坐标系转换脚本。
 *
 * 这些都不是通用表格能力，硬塞进 table-io 会把那份文件搞成四不像；
 * 但几何列的识别又必须复用 spatialColumnOf —— PG 的 `point` 和 MySQL 的
 * `point` 完全不是一回事，两处各写一套判法迟早会分叉。
 */
import type {
  Cell,
  ColumnInfo,
  DbKind,
  QueryResult,
  TableIoRequest
} from '../types'
import { MYSQL_LIKE } from '../types'
import type { DbDriver } from './drivers'
import { nowMs, quoteIdent, quoteLiteral } from './drivers/shared'
import { spatialColumnOf, type TableTarget } from './table-io'

function fullName(kind: DbKind, t: TableTarget): string {
  const q = (n: string): string => quoteIdent(kind, n)
  if (MYSQL_LIKE.has(kind)) {
    return `${t.database ? q(t.database) + '.' : ''}${q(t.table)}`
  }
  return `${t.schema ? q(t.schema) + '.' : ''}${q(t.table)}`
}

function needSpatial(driver: DbDriver, cols: ColumnInfo[]) {
  const s = spatialColumnOf(cols, driver.kind)
  if (!s) throw new Error('这张表里没有识别到空间列（geometry / geography / MySQL 空间类型）')
  return s
}

/**
 * GeoJSON 导出。走数据库的 ST_AsGeoJSON，不在 JS 里自己拼几何 ——
 * WKT 到 GeoJSON 的转换要处理环形方向、多几何集合，重复实现只会出偏差。
 */
export async function exportGeojson(
  driver: DbDriver,
  t: TableTarget,
  cols: ColumnInfo[]
): Promise<{ fileName: string; content: string; rows: number; warnings: string[] }> {
  const kind = driver.kind
  if (kind !== 'postgres' && kind !== 'kingbase' && kind !== 'mysql' && kind !== 'mariadb') {
    throw new Error('当前数据库不支持 ST_AsGeoJSON，请改用 Shapefile 导出')
  }
  const sp = needSpatial(driver, cols)
  const q = (n: string): string => quoteIdent(kind, n)
  const attrs = cols.filter((c) => c.name !== sp.name)
  const sel = [`ST_AsGeoJSON(${q(sp.name)}) as __geomjson`, ...attrs.map((c) => q(c.name))].join(', ')
  const sql = `select ${sel} from ${fullName(kind, t)}`
  const t0 = nowMs()
  const res = await driver.query(sql, 100000)
  const warnings: string[] = []
  if (res.truncated) warnings.push('结果被截断，导出的 Feature 可能不完整')

  const features = res.rows.map((row) => {
    let geometry: unknown = null
    if (row[0] !== null && row[0] !== undefined) {
      try {
        geometry = JSON.parse(String(row[0]))
      } catch {
        warnings.push('有一格几何不是合法 GeoJSON，已按 null 导出')
      }
    }
    const properties: Record<string, Cell> = {}
    attrs.forEach((c, i) => {
      properties[c.name] = row[i + 1] ?? null
    })
    return { type: 'Feature', geometry, properties }
  })
  const content = JSON.stringify(
    { type: 'FeatureCollection', name: t.table, features },
    null,
    2
  )
  return {
    fileName: `${t.table.replace(/[^\w\u4e00-\u9fa5.-]/g, '_')}_${new Date().toISOString().slice(0, 10)}.geojson`,
    content,
    rows: features.length,
    warnings
  }
}

/** 几何有效性：把无效行和原因列出来，方便直接从结果里定位要修的记录 */
export async function checkGeometry(
  driver: DbDriver,
  t: TableTarget,
  cols: ColumnInfo[]
): Promise<QueryResult> {
  const kind = driver.kind
  const sp = needSpatial(driver, cols)
  if (kind !== 'postgres' && kind !== 'kingbase' && kind !== 'mysql' && kind !== 'mariadb') {
    throw new Error('当前数据库没有 ST_IsValid / ST_IsValidReason')
  }
  const q = (n: string): string => quoteIdent(kind, n)
  const key = cols.find((c) => c.name !== sp.name)
  const keyExpr = key ? q(key.name) : 'null'
  const sql =
    kind === 'mysql' || kind === 'mariadb'
      ? `select ${keyExpr} as \`KEY\`, ST_IsValid(${q(sp.name)}) as VALID, ` +
        `ST_IsValidReason(${q(sp.name)}) as REASON from ${fullName(kind, t)}`
      : `select ${keyExpr} as "KEY", ST_IsValid(${q(sp.name)}) as VALID, ` +
        `ST_IsValidReason(${q(sp.name)}) as REASON from ${fullName(kind, t)}`
  const t0 = nowMs()
  const res = await driver.query(sql, 2000)
  return {
    ...res,
    columns: [
      { name: 'KEY', dataType: 'text' },
      { name: 'VALID', dataType: 'bool' },
      { name: 'REASON', dataType: 'text' }
    ],
    durationMs: nowMs() - t0
  }
}

/** 空间索引清单 + 使用次数（用得少的索引往往是白建的） */
export async function spatialIndexes(driver: DbDriver, t: TableTarget): Promise<QueryResult> {
  const kind = driver.kind
  const t0 = nowMs()
  if (kind === 'postgres' || kind === 'kingbase') {
    const rel = `${t.schema || 'public'}.${t.table}`
    const sql = `select i.relname as "INDEX", am.amname as "METHOD",
       coalesce(s.idx_scan::text, '0') as "SCANS",
       pg_get_indexdef(i.oid) as "DEFINITION"
from pg_class i
join pg_index x on x.indexrelid = i.oid
join pg_am am on i.relam = am.oid
left join pg_stat_user_indexes s on s.indexrelid = i.oid
where x.indrelid = ${quoteLiteral(rel)}::regclass
  and am.amname in ('gist', 'spgist', 'brin')
order by s.idx_scan nulls last`
    const res = await driver.query(sql, 200)
    return {
      ...res,
      columns: [
        { name: 'INDEX', dataType: 'text' },
        { name: 'METHOD', dataType: 'text' },
        { name: 'SCANS', dataType: 'int8' },
        { name: 'DEFINITION', dataType: 'text' }
      ],
      durationMs: nowMs() - t0
    }
  }
  if (MYSQL_LIKE.has(kind)) {
    const db = t.database ? `${quoteIdent(kind, t.database)}.` : ''
    const res = await driver.query(`show index from ${db}${quoteIdent(kind, t.table)}`, 200)
    const idx = res.columns.findIndex((c) => c.name.toLowerCase() === 'index_type')
    const rows = idx < 0 ? res.rows : res.rows.filter((r) => /spatial/i.test(String(r[idx] ?? '')))
    return { ...res, rows, rowCount: rows.length, durationMs: nowMs() - t0 }
  }
  throw new Error('当前数据库的空间索引清单还没适配')
}

/**
 * 批量坐标转换：只生成 SQL，不在这里执行。
 *
 * 这是全表 UPDATE，一旦 SRID 填错整张表的几何就废了。把 SQL 交回界面，
 * 让人看清条件再决定执不执行 —— 跟 Navicat 的「生成 SQL」是同一层防御。
 */
export function transformSql(
  driver: DbDriver,
  t: TableTarget,
  cols: ColumnInfo[],
  toSrid: number
): string {
  if (!Number.isInteger(toSrid) || toSrid <= 0) throw new Error('目标 SRID 必须是正整数')
  const sp = needSpatial(driver, cols)
  const kind = driver.kind
  if (kind !== 'postgres' && kind !== 'kingbase' && kind !== 'mysql' && kind !== 'mariadb') {
    throw new Error('当前数据库不支持 ST_Transform')
  }
  const q = (n: string): string => quoteIdent(kind, n)
  return (
    `-- 坐标系批量转换：${sp.name} → SRID ${toSrid}\n` +
    `-- 建议先备份，或放在事务里跑：BEGIN; ... ROLLBACK 先看结果\n` +
    `update ${fullName(kind, t)}\n` +
    `   set ${q(sp.name)} = ST_Transform(${q(sp.name)}, ${toSrid})\n` +
    ` where ${q(sp.name)} is not null;`
  )
}
