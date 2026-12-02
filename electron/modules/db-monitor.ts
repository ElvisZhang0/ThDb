/**
 * 会话 / 锁监控。
 *
 * 每种库都有一套自己的系统表，列名叫法五花八门。这里把它们统一成
 * SID / USER / APP / HOST / STATUS / SECONDS / SQL_TEXT 七列，
 * 前端就只要画一张表，不必为每个库写一套表头。
 *
 * 刻意不查 pg_locks 的 wait_event_type 之类版本相关字段 —— 系统视图
 * 跟数据库小版本绑得很死，写死了迟早在某个环境上整块报错。
 */
import type { DbKind, DbMonitorRequest, QueryResult } from '../types'
import type { DbDriver } from './drivers'
import { MongoDriver } from './drivers/mongodb'
import { nowMs } from './drivers/shared'

type View = 'sessions' | 'locks'

/** 统一列名，前端按名字取而不是按下标取，将来加列不会错位 */
const SESSION_COLS: QueryResult['columns'] = [
  { name: 'SID', dataType: 'text' },
  { name: 'USER', dataType: 'text' },
  { name: 'APP', dataType: 'text' },
  { name: 'HOST', dataType: 'text' },
  { name: 'STATUS', dataType: 'text' },
  { name: 'SECONDS', dataType: 'text' },
  { name: 'SQL_TEXT', dataType: 'text' }
]

const LOCK_COLS: QueryResult['columns'] = [
  { name: 'SID', dataType: 'text' },
  { name: 'USER', dataType: 'text' },
  { name: 'OBJECT', dataType: 'text' },
  { name: 'MODE', dataType: 'text' },
  { name: 'STATUS', dataType: 'text' }
]

function monitorSql(kind: DbKind, view: View): string | null {
  // PostgreSQL / Kingbase —— 两家的系统视图基本同源
  if (kind === 'postgres' || kind === 'kingbase') {
    return view === 'sessions'
      ? `select a.pid::text as "SID",
       coalesce(a.usename, '') as "USER",
       coalesce(a.application_name, '') as "APP",
       coalesce(a.client_addr::text, '') as "HOST",
       coalesce(a.state, '') as "STATUS",
       coalesce(extract(epoch from (now() - a.query_start))::bigint::text, '0') as "SECONDS",
       coalesce(left(replace(a.query, chr(10), ' '), 200), '') as "SQL_TEXT"
from pg_stat_activity a
where a.datname = current_database() and a.pid <> pg_backend_pid()
order by a.query_start desc nulls last
limit 200`
      : `select l.pid::text as "SID",
       coalesce(a.usename, '') as "USER",
       coalesce(c.relname, l.locktype) as "OBJECT",
       l.mode as "MODE",
       case when l.granted then 'granted' else 'waiting' end as "STATUS"
from pg_locks l
left join pg_stat_activity a on a.pid = l.pid
left join pg_class c on c.oid = l.relation
where l.pid <> pg_backend_pid()
order by l.granted, l.pid
limit 200`
  }

  // MySQL / MariaDB —— PROCESSLIST 就是 Navicat 的「进程」列表
  if (kind === 'mysql' || kind === 'mariadb') {
    return view === 'sessions'
      ? `select cast(ID as char) as SID,
       coalesce(USER, '') as USER_NAME,
       coalesce(COMMAND, '') as APP,
       coalesce(HOST, '') as HOST,
       coalesce(STATE, '') as STATUS,
       cast(TIME as char) as SECONDS,
       coalesce(left(INFO, 200), '') as SQL_TEXT
from information_schema.PROCESSLIST
where ID <> CONNECTION_ID()
order by TIME desc
limit 200`
      : `select cast(trx_mysql_thread_id as char) as SID,
       '' as USER_NAME,
       coalesce(left(trx_query, 200), '') as OBJECT,
       coalesce(trx_state, '') as MODE,
       cast(trx_started as char) as STATUS
from information_schema.INNODB_TRX
order by trx_started
limit 200`
  }

  if (kind === 'oracle') {
    return view === 'sessions'
      ? `select s.sid || ',' || s.serial# as SID,
       coalesce(s.username, '') as USER_NAME,
       coalesce(s.program, '') as APP,
       coalesce(s.machine, '') as HOST,
       s.status as STATUS,
       '' as SECONDS,
       coalesce(s.sql_id, '') as SQL_TEXT
from v$session s
where s.type = 'USER' and rownum <= 200`
      : `select s.sid || ',' || s.serial# as SID,
       coalesce(s.username, '') as USER_NAME,
       coalesce(o.object_name, '') as OBJECT,
       decode(l.locked_mode, 1, 'Null', 2, 'Row-S', 3, 'Row-X', 4, 'Share', 5, 'S/Row-X', 6, 'Exclusive', 'Unknown') as MODE,
       'held' as STATUS
from v$locked_object l
join all_objects o on l.object_id = o.object_id
join v$session s on l.session_id = s.sid
where rownum <= 200`
  }

  if (kind === 'mssql') {
    return view === 'sessions'
      ? `select cast(s.session_id as varchar(20)) as SID,
       coalesce(s.login_name, '') as USER_NAME,
       coalesce(s.program_name, '') as APP,
       coalesce(s.host_name, '') as HOST,
       s.status as STATUS,
       coalesce(cast(r.total_elapsed_time / 1000 as varchar(20)), '0') as SECONDS,
       coalesce(cast(r.command as varchar(40)), '') as SQL_TEXT
from sys.dm_exec_sessions s
left join sys.dm_exec_requests r on s.session_id = r.session_id
where s.is_user_process = 1 and s.session_id <> @@SPID
order by r.total_elapsed_time desc`
      : `select cast(request_session_id as varchar(20)) as SID,
       '' as USER_NAME,
       coalesce(resource_description, resource_type) as OBJECT,
       request_mode as MODE,
       request_status as STATUS
from sys.dm_tran_locks
where request_session_id <> @@SPID`
  }

  // 达梦的 v$sessions 和 Oracle 风格接近，字段名有出入时降级成一句提示
  if (kind === 'dm') {
    return view === 'sessions'
      ? `select cast(session_id as varchar(20)) as SID,
       coalesce(user_name, '') as USER_NAME,
       coalesce(appname, '') as APP,
       coalesce(hostname, '') as HOST,
       coalesce(state, '') as STATUS,
       '' as SECONDS,
       '' as SQL_TEXT
from v$sessions
limit 200`
      : `select cast(session_id as varchar(20)) as SID,
       coalesce(user_name, '') as USER_NAME,
       coalesce(object_name, '') as OBJECT,
       coalesce(lock_mode, '') as MODE,
       'held' as STATUS
from v$lock
limit 200`
  }

  return null
}

/**
 * 终止会话。数字 ID 一律先校验格式再拼进 SQL —— 这是从监控面板传过来的
 * 字符串，绝不能让它直接进 SQL 文本。
 */
async function killSession(
  driver: DbDriver,
  kind: DbKind,
  sid: string | undefined
): Promise<QueryResult> {
  if (!sid?.trim()) throw new Error('缺少会话 ID')
  const raw = sid.trim()
  let sql: string

  if (kind === 'oracle') {
    if (!/^\d+,\d+$/.test(raw)) throw new Error('Oracle 会话 ID 格式应为 sid,serial#')
    sql = `alter system kill session '${raw}' immediate`
  } else if (kind === 'dm') {
    if (!/^\d+$/.test(raw)) throw new Error('会话 ID 必须是数字')
    sql = `call SP_CLOSE_SESSION(${raw})`
  } else if (
    kind === 'postgres' ||
    kind === 'kingbase' ||
    kind === 'mysql' ||
    kind === 'mariadb' ||
    kind === 'mssql'
  ) {
    if (!/^\d+$/.test(raw)) throw new Error('会话 ID 必须是数字')
    sql =
      kind === 'postgres' || kind === 'kingbase'
        ? `select pg_terminate_backend(${raw}) as killed`
        : `kill ${raw}`
  } else {
    throw new Error(`${kind} 不支持从这里终止会话`)
  }

  const t0 = nowMs()
  await driver.query(sql, 10)
  return {
    statement: sql,
    columns: [{ name: '结果', dataType: 'text' }],
    rows: [[`已终止会话 ${raw}`]],
    rowCount: 1,
    durationMs: nowMs() - t0
  }
}

/** 会话 / 锁监控统一入口 */
export async function monitorDatabase(
  driver: DbDriver,
  req: DbMonitorRequest
): Promise<QueryResult> {
  const kind = driver.kind
  const t0 = nowMs()

  if (kind === 'mongodb') {
    const cmd =
      req.view === 'kill'
        ? `{"killOp":1,"op":${Number(req.sid)}}`
        : req.view === 'locks'
          ? `{"currentOp":1,"waitingForLock":true}`
          : `{"currentOp":1}`
    if (req.view === 'kill' && !/^\d+$/.test(req.sid ?? '')) {
      throw new Error('操作 ID（opid）必须是数字')
    }
    return (driver as MongoDriver).command(req.database || 'admin', cmd)
  }

  if (kind === 'redis') {
    if (req.view === 'kill') {
      if (!req.sid?.trim() || /[\r\n]/.test(req.sid)) throw new Error('连接地址不合法')
      const res = await driver.query(`CLIENT KILL ${req.sid.trim()}`, 10)
      return { ...res, statement: `CLIENT KILL ${req.sid.trim()}` }
    }
    const res = await driver.query('CLIENT LIST', 200)
    return { ...res, statement: 'CLIENT LIST' }
  }

  if (req.view === 'kill') return killSession(driver, kind, req.sid)

  const sql = monitorSql(kind, req.view)
  if (!sql) throw new Error(`${kind} 的${req.view === 'locks' ? '锁' : '会话'}监控还没适配`)
  const res = await driver.query(sql, 200)
  return {
    ...res,
    columns: req.view === 'locks' ? LOCK_COLS : SESSION_COLS,
    durationMs: nowMs() - t0
  }
}
