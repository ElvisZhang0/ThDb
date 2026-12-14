import { createRequire } from 'node:module'
import type { ConnectionConfig, DbKind } from '../../types'
import type { DbDriver } from './shared'
import { PostgresDriver } from './postgres'
import { MysqlDriver } from './mysql'
import { DmDriver, dmdbAvailability } from './dm'
import { RedisDriver } from './redis'
import { MssqlDriver } from './mssql'
import { OracleDriver } from './oracle'
import { MongoDriver } from './mongodb'
import { ElasticsearchDriver } from './elasticsearch'

export type { DbDriver } from './shared'

export function createDriver(cfg: ConnectionConfig): DbDriver {
  switch (cfg.kind) {
    case 'postgres':
    // 金仓走 PG 协议，复用同一个实现，差别只在默认端口和个别字典视图
    case 'kingbase':
      return new PostgresDriver(cfg)
    case 'mysql':
      return new MysqlDriver(cfg)
    // MariaDB 与 MySQL 同协议：驱动、字典、反引号、AUTO_INCREMENT 全通用
    case 'mariadb':
      return new MysqlDriver(cfg, 'mariadb')
    case 'dm':
      return new DmDriver(cfg)
    case 'mssql':
      return new MssqlDriver(cfg)
    case 'oracle':
      return new OracleDriver(cfg)
    case 'redis':
      return new RedisDriver(cfg)
    // 文档库：没有 SQL、没有模式层，树和视图都走专门分支
    case 'mongodb':
      return new MongoDriver(cfg)
    // 搜索引擎：HTTP REST，按版本分流端点；树和 DSL 工作台上走专门分支
    case 'elasticsearch':
      return new ElasticsearchDriver(cfg)
    default:
      throw new Error(`不支持的数据库类型：${String((cfg as ConnectionConfig).kind)}`)
  }
}

/** app.info 里展示"哪个驱动能用、哪个没装上"，装不上的要能自证清白 */
export function driverReport(): { kind: DbKind; available: boolean; version?: string; reason?: string }[] {
  const req = createRequire(__filename)
  const report: { kind: DbKind; available: boolean; version?: string; reason?: string }[] = []

  try {
    report.push({ kind: 'postgres', available: true, version: req('pg/package.json').version })
  } catch (err) {
    report.push({ kind: 'postgres', available: false, reason: (err as Error).message })
  }

  // 金仓和 PG 共用驱动，可用性跟着 pg 走
  report.push({ ...report[0], kind: 'kingbase' })

  try {
    report.push({ kind: 'mysql', available: true, version: req('mysql2/package.json').version })
  } catch (err) {
    report.push({ kind: 'mysql', available: false, reason: (err as Error).message })
  }

  report.push({ kind: 'dm', ...dmdbAvailability() })

  // SQL Server / Oracle 走纯 JS 驱动，装上包就能用，没有 native 编译这一关
  try {
    report.push({ kind: 'mssql', available: true, version: req('mssql/package.json').version })
  } catch (err) {
    report.push({ kind: 'mssql', available: false, reason: (err as Error).message })
  }

  try {
    report.push({ kind: 'oracle', available: true, version: req('oracledb/package.json').version })
  } catch (err) {
    report.push({ kind: 'oracle', available: false, reason: (err as Error).message })
  }

  try {
    report.push({ kind: 'redis', available: true, version: req('redis/package.json').version })
  } catch (err) {
    report.push({ kind: 'redis', available: false, reason: (err as Error).message })
  }

  try {
    report.push({ kind: 'mongodb', available: true, version: req('mongodb/package.json').version })
  } catch (err) {
    report.push({ kind: 'mongodb', available: false, reason: (err as Error).message })
  }

  // ES 走 Node 自带 http/https，没有第三方包要装，永远可用
  report.push({ kind: 'elasticsearch', available: true, version: process.version })

  // MariaDB 复用 mysql2，可用性跟着它走
  const my = report.find((r) => r.kind === 'mysql')
  if (my) report.push({ ...my, kind: 'mariadb' })

  return report
}
