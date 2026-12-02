import { createClient, type RedisClientType } from 'redis'
import type {
  Cell,
  ColumnMeta,
  ConnectionConfig,
  ColumnInfo,
  DbKind,
  QueryResult,
  RedisKeyInfo,
  RedisKeyPage,
  RedisKvPage,
  RedisKvPreview,
  RedisWriteOp,
  RedisValue,
  TableInfo
} from '../../types'
import { explainError, nowMs, toCell, type DbDriver } from './shared'

/**
 * Redis 驱动。
 *
 * 它和另外三家不是一类东西：没有 SQL、没有模式、没有表结构，数据就是 key → value。
 * 硬套关系模型只会处处别扭，所以这里：
 * - `databases()` 返回 0…<databases-1>（Redis 的逻辑库，库名就是序号，靠 SELECT 切换）
 * - `tables()` / `columns()` 一律空 —— 树里不会走这条路，key 列表单独给通道
 * - `query()` 把编辑器里敲的文本**当成 Redis 命令**发出去（`GET foo`、`SCAN 0 COUNT 10`），
 *   这样 SQL 编辑器不用改就能当命令窗用，结果区也能直接显示
 *
 * 断线策略：只重试 3 次就放弃。Redis 服务端的空闲连接会被干掉，
 * 无限重连会让界面一直转圈而看不出"其实早就断了"。
 */
export class RedisDriver implements DbDriver {
  readonly kind: DbKind = 'redis'

  private client?: RedisClientType
  /** 当前选中的逻辑库序号。每换一次库都要 SELECT，不能靠连接自带 */
  private db = 0

  constructor(private cfg: ConnectionConfig) {}

  async connect(): Promise<string> {
    const c = createClient({
      socket: {
        host: this.cfg.host,
        port: this.cfg.port,
        // 内网自签证书很常见，和另外三家保持一致：加密但不管证书是谁签的
        tls: this.cfg.ssl ? true : undefined,
        connectTimeout: 8000,
        reconnectStrategy: (retries: number) => (retries > 3 ? false : 400)
      },
      username: this.cfg.user || undefined,
      password: this.cfg.password || undefined,
      /*
       * 必须显式压到 RESP2。
       * 客户端默认走 RESP3，握手第一步就是 `HELLO 3` —— 而 **Redis 6 以前根本没有
       * HELLO 命令**，老实例会直接回 `ERR unknown command 'HELLO'`，连接就此失败。
       * 实测 172.30.11.155 那台就是这个情况：换 RESP2 立刻连上（变成只差密码）。
       * RESP2 对新版本完全够用，我们也没用到 RESP3 的推送特性。
       */
      RESP: 2,
      // 库的选择在 ensureDb() 里做，这里不带 —— 连接失败时 db 越界会成为障眼法
      disableOfflineQueue: true
    // 显式压 RESP2 后返回类型是 RedisClientType<…, 2>，和默认的 RESP3 不兼容，
    // 但两者的命令接口完全一样，这里只是为了让字段类型统一成 RedisClientType
    }) as unknown as RedisClientType

    /*
     * 必须挂 error 监听：node-redis 没有监听器时会把连接错误直接 throw，
     * 在主进程里就是一次未捕获异常，整个应用退出。
     */
    c.on('error', () => {
      /* 真正的错误由每次命令的 reject 反馈给上层 */
    })

    await c.connect()
    this.client = c

    const ver = await this.serverVersion()
    const startDb = this.parseDb(this.cfg.database)
    if (startDb > 0) await this.ensureDb(startDb)
    return `Redis ${ver}`.trim()
  }

  async close(): Promise<void> {
    const c = this.client
    this.client = undefined
    if (!c) return
    // quit 会等已发出的命令回包；连接已经断掉时直接 destroy，避免卡在这里
    await (c.isOpen ? c.quit() : Promise.resolve()).catch(() => c.destroy())
  }

  /* ------------------------------------------------------------------ 命令 */

  /**
   * 把编辑器里的文本当 Redis 命令执行。
   *
   * 不会做语法校验 —— 命令错就原样回 Redis 的报错，那比"猜你想执行什么"更有用。
   */
  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const t0 = nowMs()
    const argv = tokenize(sql)
    if (!argv.length) {
      return { statement: sql, columns: [], rows: [], rowCount: 0, durationMs: 0 }
    }
    try {
      const raw = await this.need().sendCommand(argv)
      // 没有上限就是全展平；`keys *` 这种巨量回复由调用方自己承担
      const { columns, rows, truncated } = flattenReply(raw, maxRows)
      return {
        statement: sql,
        columns,
        rows,
        rowCount: rows.length,
        durationMs: nowMs() - t0,
        truncated
      }
    } catch (err) {
      return {
        statement: sql,
        columns: [],
        rows: [],
        rowCount: 0,
        durationMs: nowMs() - t0,
        error: explainError(err)
      }
    }
  }

  /* ---------------------------------------------------------------- 库/模式 */

  /**
   * Redis 的逻辑库。数量问 `CONFIG GET databases`，
   * 没权限（很多生产实例把 CONFIG 关了）就按默认 16 个列 —— 多列了不碍事，
   * 少列了用户会以为库"丢了"。
   */
  async databases(): Promise<string[]> {
    let n = 16
    try {
      const r = await this.need().configGet('databases')
      const v = Array.isArray(r) ? r[0] : (r as Record<string, string>)?.databases
      const parsed = Number(v)
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 256) n = parsed
    } catch {
      /* 权限不足就用默认值 */
    }
    /*
     * 只给序号，不拼 "db" 前缀。
     *
     * Redis 逻辑库的正式名字就是数字（`SELECT 3` 选的是 3 号库），
     * 树里显示成 "db3" 等于我们自己造了个名字，用户对着它没有任何可参照的东西。
     * 连接配置里两种写法都认（见 parseDb），填 db3 也照样落到 3 号库。
     */
    return Array.from({ length: n }, (_, i) => String(i))
  }

  async schemas(): Promise<string[]> {
    return []
  }

  /** Redis 没有表。key 列表走 `keys()`，别混进这个通道 */
  async tables(): Promise<TableInfo[]> {
    return []
  }

  async columns(): Promise<ColumnInfo[]> {
    return []
  }

  async routines(): Promise<string[]> {
    return []
  }

  async useDatabase(database: string): Promise<boolean> {
    await this.ensureDb(this.parseDb(database))
    return true
  }

  async useSchema(): Promise<boolean> {
    return false
  }

  /* -------------------------------------------------------------- key 浏览 */

  /**
   * 扫一批 key，顺便带上类型和 TTL。
   *
   * 必须用 SCAN 不能用 KEYS：KEYS 是 O(N) 且会阻塞整个实例，
   * 生产库上几百万 key 一敲就能把服务卡住几秒。
   *
   * 类型和 TTL 用 MULTI 打包一次发 —— 逐个 await 的话 300 个 key 就是 600 次往返，
   * 单机都要等半秒。
   */
  async keys(dbIndex: string, cursor = '0', pattern = '*', limit = 300): Promise<RedisKeyPage> {
    const c = this.need()
    await this.ensureDb(this.parseDb(dbIndex))

    const seen: string[] = []
    let cur = cursor
    do {
      const r = await c.scan(cur, { MATCH: pattern, COUNT: 200 })
      cur = String(r.cursor ?? '0')
      for (const k of r.keys) {
        if (seen.length >= limit) break
        seen.push(k)
      }
      // 要么扫完了，要么攒够了。攒够时把游标留着，下次还能接着扫
      if (cur === '0' || seen.length >= limit) break
    } while (true)

    if (!seen.length) return { keys: [], cursor: cur }

    const multi = c.multi()
    for (const k of seen) {
      multi.type(k)
      multi.ttl(k)
    }
    const flat = await multi.exec()
    const keys: RedisKeyInfo[] = seen.map((k, i) => ({
      key: k,
      type: String(flat[i * 2] ?? 'unknown'),
      ttl: Number(flat[i * 2 + 1] ?? -1)
    }))
    return { keys, cursor: cur, more: cur !== '0' }
  }

  /**
   * 把一个 key 摊平成表格。
   *
   * 每种类型的形状都不一样，但结果区只认"列 + 行"，所以在这里一次性转好 ——
   * 界面上就不需要为 list / hash / zset 各写一套渲染。
   */
  async value(dbIndex: string, key: string): Promise<RedisValue> {
    const c = this.need()
    await this.ensureDb(this.parseDb(dbIndex))

    const type = await c.type(key)
    if (type === 'none') throw new Error('这个 key 已经不存在了（可能被删或过期），刷新一下')
    const ttl = await c.ttl(key)

    const base = { key, type, ttl }
    switch (type) {
      case 'string': {
        const raw = await c.get(key)
        const text = raw ?? ''
        // 单个 string 可能几 MB（图片、序列化的对象），全塞进结果区会卡死渲染
        const cut = text.length > 200_000
        return {
          ...base,
          columns: ['value'],
          rows: [[cut ? `${text.slice(0, 200_000)}\n…（共 ${text.length} 字符，已截断）` : text]],
          text: cut ? undefined : text,
          truncated: cut
        }
      }
      case 'hash': {
        const obj = await c.hGetAll(key)
        const rows = Object.entries(obj).map(([f, v]) => [f, v] as Cell[])
        return { ...base, columns: ['field', 'value'], rows: rows.slice(0, 1000), truncated: rows.length > 1000 }
      }
      case 'list': {
        const arr = await c.lRange(key, 0, 999)
        const len = await c.lLen(key)
        return {
          ...base,
          columns: ['index', 'value'],
          rows: arr.map((v, i) => [i, v]),
          truncated: len > arr.length
        }
      }
      case 'set': {
        // SCAN 家族的游标必须是字符串，传 0 会被当成非法参数
        const r = await c.sScan(key, '0', { COUNT: 1000 })
        const rows = r.members.map((m) => [m] as Cell[])
        return { ...base, columns: ['member'], rows, truncated: String(r.cursor) !== '0' }
      }
      case 'zset': {
        const arr = (await c.zRangeWithScores(key, 0, 999)) ?? []
        const total = await c.zCard(key)
        return {
          ...base,
          columns: ['score', 'member'],
          rows: arr.map((x) => [x.score, String(x.value)]),
          truncated: total > arr.length
        }
      }
      case 'stream': {
        const arr = (await c.xRange(key, '-', '+', { COUNT: 200 })) ?? []
        return {
          ...base,
          columns: ['id', 'fields'],
          rows: arr.map((x) => [String(x.id), JSON.stringify(x.message)]),
          truncated: arr.length >= 200
        }
      }
      default:
        return { ...base, columns: ['value'], rows: [['（暂不支持的类型）']] }
    }
  }

  /**
   * 整个库的 KEY / VALUE 总览（双击树上的库走这里）。
   *
   * 和 `keys()` 的区别：那边只给 key 名，一个个点开才能看值 ——
   * 对几十万 key 的库，"先展开再点"根本走不动。这里一次把库里的 key 连值摘要摊成一张表。
   *
   * 值只给预览，理由见 `RedisKvPreview` 的注释。
   * 分批（每批 24 个 key 并发）而不是一口气推 300 个：
   * 一次灌几百条命令进去，服务端会当洪水处理，客户端也要同时等几百个 Promise；
   * 而纯串行 await 又是 600+ 次往返，单机都要好几秒。
   */
  async kvList(dbIndex: string, cursor = '0', pattern = '*', limit = 300): Promise<RedisKvPage> {
    const c = this.need()
    await this.ensureDb(this.parseDb(dbIndex))

    const seen: string[] = []
    let cur = cursor
    do {
      const r = await c.scan(cur, { MATCH: pattern, COUNT: 200 })
      cur = String(r.cursor ?? '0')
      for (const k of r.keys) {
        if (seen.length >= limit) break
        seen.push(k)
      }
      if (cur === '0' || seen.length >= limit) break
    } while (true)

    const rows: RedisKvPreview[] = []
    const BATCH = 24
    for (let i = 0; i < seen.length; i += BATCH) {
      const part = await Promise.all(
        seen.slice(i, i + BATCH).map((k) =>
          // 单个 key 读失败（被删、权限、类型古怪）不能拖垮整张表
          this.preview(k).catch(
            (): RedisKvPreview => ({ key: k, type: '?', value: '（读取失败）' })
          )
        )
      )
      rows.push(...part)
    }
    return { rows, cursor: cur, more: cur !== '0' }
  }

  /** 一个 key 的值摘要。列表里只要"够认出这是什么"，不求完整 */
  private async preview(key: string): Promise<RedisKvPreview> {
    const c = this.need()
    const type = await c.type(key)
    const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

    switch (type) {
      case 'string': {
        const raw = (await c.get(key)) ?? ''
        return { key, type, value: cut(raw, 160), truncated: raw.length > 160 }
      }
      case 'hash': {
        // 不能用 hGetAll：几万个字段的 hash 会把整个对象搬进内存，而我们只要前几个
        const [len, r] = await Promise.all([c.hLen(key), c.hScan(key, '0', { COUNT: 12 })])
        const items = r.entries
          .slice(0, 4)
          .map((e) => `${e.field}: ${cut(String(e.value ?? ''), 60)}`)
        return {
          key,
          type,
          value: `{${items.join(', ')}${len > items.length ? `, …共 ${len} 个字段` : ''}}`,
          truncated: len > items.length
        }
      }
      case 'list': {
        const [len, arr] = await Promise.all([c.lLen(key), c.lRange(key, 0, 3)])
        const items = arr.map((v) => cut(String(v ?? ''), 60))
        return {
          key,
          type,
          value: `[${items.join(', ')}${len > items.length ? `, …共 ${len} 个` : ''}]`,
          truncated: len > items.length
        }
      }
      case 'set': {
        const [len, r] = await Promise.all([c.sCard(key), c.sScan(key, '0', { COUNT: 8 })])
        const members = r.members.slice(0, 4).map((m) => cut(String(m), 60))
        return {
          key,
          type,
          value: `{${members.join(', ')}${len > members.length ? `, …共 ${len} 个` : ''}}`,
          truncated: len > members.length
        }
      }
      case 'zset': {
        const [len, arr] = await Promise.all([c.zCard(key), c.zRangeWithScores(key, 0, 3)])
        const items = (arr ?? []).map((x) => `${cut(String(x.value), 40)} (${x.score})`)
        return {
          key,
          type,
          value: `[${items.join(', ')}${len > items.length ? `, …共 ${len} 个` : ''}]`,
          truncated: len > items.length
        }
      }
      case 'stream': {
        const [len, arr] = await Promise.all([c.xLen(key), c.xRange(key, '-', '+', { COUNT: 2 })])
        const items = (arr ?? []).map((x) => `${x.id} ${cut(JSON.stringify(x.message), 80)}`)
        return {
          key,
          type,
          value: items.length
            ? `${items.join(' | ')}${len > items.length ? ` …共 ${len} 条` : ''}`
            : '（空）',
          truncated: len > items.length
        }
      }
      default:
        return { key, type, value: '（这种类型的值不支持预览，双击 key 看）' }
    }
  }

  /** 删 key。返回真正删掉的个数（不存在的 key 不算） */
  async del(dbIndex: string, keys: string[]): Promise<number> {
    if (!keys.length) return 0
    await this.ensureDb(this.parseDb(dbIndex))
    return Number(await this.need().del(keys))
  }

  /**
   * 写 key：新增 / 覆盖 string、改 TTL。
   *
   * 复杂类型（hash/list/set/zset）的多行编辑走 put；这里不碰它们的单元素，
   * 因为那要区分 HSET / RPUSH / ZADD 的语义，界面上给一整张表更安全。
   */
  async put(op: RedisWriteOp): Promise<void> {
    await this.ensureDb(this.parseDb(op.db))
    const c = this.need()
    const type = op.type ?? 'string'
    switch (type) {
      case 'string':
        if (op.value === undefined) throw new Error('字符串的值不能为空')
        await c.set(op.key, op.value)
        break
      case 'hash': {
        await c.del(op.key)
        const pairs = (op.rows ?? []).filter((r) => r.length >= 2)
        if (pairs.length) await c.hSet(op.key, Object.fromEntries(pairs.map((r) => [String(r[0]), String(r[1] ?? '')])))
        break
      }
      case 'list': {
        await c.del(op.key)
        const vals = (op.rows ?? []).map((r) => String(r[0] ?? '')).filter(Boolean)
        if (vals.length) await c.rPush(op.key, vals)
        break
      }
      case 'set': {
        await c.del(op.key)
        const vals = (op.rows ?? []).map((r) => String(r[0] ?? '')).filter(Boolean)
        if (vals.length) await c.sAdd(op.key, vals)
        break
      }
      case 'zset': {
        await c.del(op.key)
        const vals = (op.rows ?? []).filter((r) => r.length >= 2)
        if (vals.length) {
          await c.zAdd(op.key, vals.map((r) => ({ score: Number(r[0]) || 0, value: String(r[1]) })))
        }
        break
      }
      default:
        throw new Error(`暂不支持写入 ${type} 类型`)
    }
    if (op.ttl !== undefined && op.ttl !== 0) {
      if (op.ttl < 0) await c.persist(op.key)
      else await c.expire(op.key, op.ttl)
    }
  }

  /** 改名。目标已存在时 Redis 会覆盖，先挡一道免得误删数据 */
  async rename(dbIndex: string, from: string, to: string): Promise<void> {
    await this.ensureDb(this.parseDb(dbIndex))
    const c = this.need()
    if (from === to) return
    if (await c.exists(to)) throw new Error(`目标 key「${to}」已经存在`)
    await c.rename(from, to)
  }

  /** 单独改 TTL；-1 = 永久 */
  async expire(dbIndex: string, key: string, seconds: number): Promise<void> {
    await this.ensureDb(this.parseDb(dbIndex))
    const c = this.need()
    if (seconds < 0) await c.persist(key)
    else await c.expire(key, seconds)
  }

  /* ------------------------------------------------------------------ 内部 */

  private need(): RedisClientType {
    const c = this.client
    if (!c || !c.isOpen) throw new Error('Redis 连接已断开：双击左侧连接重新建立')
    return c
  }

  /** 'db3' / '3' / '' → 3 */
  private parseDb(name?: string): number {
    if (!name) return 0
    const n = Number(String(name).replace(/^db/i, ''))
    return Number.isInteger(n) && n >= 0 ? n : 0
  }

  private async ensureDb(idx: number): Promise<void> {
    if (this.db === idx) return
    await this.need().select(idx)
    this.db = idx
  }

  private async serverVersion(): Promise<string> {
    try {
      const info = await this.need().info('server')
      return /redis_version:([^\r\n]+)/.exec(info)?.[1]?.trim() ?? ''
    } catch {
      return ''
    }
  }
}

/* ------------------------------------------------------------------ 工具 */

/**
 * 命令按空格切词，但要认引号 —— `SET k "a b"` 里的空格属于值，
 * 不处理的话只能写不带空格的值，很难用。
 */
function tokenize(line: string): string[] {
  const out: string[] = []
  let buf = ''
  let quote: string | null = null
  let has = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        buf += line[++i]
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      buf += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (/\s/.test(ch)) {
      if (has || buf) {
        out.push(buf)
        buf = ''
        has = false
      }
      continue
    }
    buf += ch
    has = true
  }
  if (has || buf) out.push(buf)
  return out
}

/**
 * Redis 的返回值 → 列 + 行。
 *
 * 三种形状：标量（GET）、数组（LRANGE / KEYS）、嵌套数组（HGETALL 在部分客户端里
 * 就是 [k,v,k,v]）。看着杂，但只要能放进结果区就够了 —— 真要精确解析的结构，
 * 用户会自己敲命令。
 */
function flattenReply(
  raw: unknown,
  maxRows?: number
): { columns: ColumnMeta[]; rows: Cell[][]; truncated?: boolean } {
  const col = (name: string): ColumnMeta => ({ name, dataType: '' })

  if (raw === null || raw === undefined) {
    return { columns: [col('value')], rows: [['(nil)']] }
  }
  if (typeof raw !== 'object') {
    return { columns: [col('value')], rows: [[toCell(raw)]] }
  }
  if (Array.isArray(raw)) {
    const list = raw.slice(0, Math.max(1, maxRows ?? Infinity))
    const rows = list.map((v, i): Cell[] => [
      i,
      v === null || v === undefined
        ? null
        : typeof v === 'object'
          ? JSON.stringify(v)
          : toCell(v)
    ])
    return {
      columns: [col('index'), col('value')],
      rows,
      truncated: raw.length > list.length
    }
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  const rows = entries.slice(0, Math.max(1, maxRows ?? Infinity)).map(
    ([k, v]): Cell[] => [k, v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : toCell(v)]
  )
  return { columns: [col('field'), col('value')], rows, truncated: entries.length > rows.length }
}
