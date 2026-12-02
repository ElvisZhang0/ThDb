import { BSON, MongoClient, type Db, type Document } from 'mongodb'
import type {
  ColumnInfo,
  ConnectionConfig,
  DbKind,
  DocPage,
  DocStats,
  MongoCollectionGrant,
  MongoDocQuery,
  MongoIndexInfo,
  MongoIoRequest,
  MongoUserInfo,
  MongoUserOp,
  QueryResult,
  TableInfo
} from '../../types'
import type { DbDriver } from './shared'

/**
 * MongoDB 驱动。
 *
 * 和关系库驱动的根本差别：这里没有 SQL，也没有"模式 / 表 / 列"三层固定结构 ——
 * 数据库下面直接是集合，集合里的文档各带各的字段（schema-less）。所以：
 *   · `tables` / `columns` 仍然实现，是为了让树和「数据字典」这类通用界面能复用；
 *     列清单靠**采样**文档推断，不是读取元数据（Mongo 根本没有列元数据）。
 *   · `query` 不能跑 SQL，只能返回一条明确的错误 —— 与其假装能执行，
 *     不如让界面老实告诉用户"这里请用文档视图"。
 *   · 真正的浏览入口是 `documents()`：按页取原始文档，交给专门的文档视图渲染。
 */

/** 账号默认建在 admin 上；连接串里不写 authSource 时驱动也会退回 admin */
const DEFAULT_AUTH_DB = 'admin'
/** 推断字段时采样多少条文档。Navicat 同样只抽样，大集合不可能全扫 */
const SAMPLE_SIZE = 100
/** 单页最多取多少条，防止有人把 limit 填成一百万把内存打爆 */
const MAX_LIMIT = 1000
/**
 * 单次导出最多写多少条文档。
 *
 * Navicat 的导出向导会把结果流式写盘，这里图省事是"攒够再一次写"，
 * 所以必须有个上限 —— 一个两千万条的分区集合照单全收的话，
 * 主进程内存会先于磁盘满掉，界面上表现为整窗口卡死。
 */
const MAX_EXPORT_DOCS = 200_000
/** 导出文本的上限：撞上了就停下并说明原因，不生成半份文件 */
const MAX_EXPORT_BYTES = 100 * 1024 * 1024
/** 导入时每批 insertMany 多少条：太小往返多，太大单条报文超 16 MB 上限 */
const IMPORT_BATCH = 1000

export class MongoDriver implements DbDriver {
  readonly kind: DbKind = 'mongodb'
  private client: MongoClient | null = null
  private current = DEFAULT_AUTH_DB

  constructor(private cfg: ConnectionConfig) {}

  /* ------------------------------------------------------------- 连接 */

  private url(): string {
    const auth = this.cfg.user
      ? `${encodeURIComponent(this.cfg.user)}:${encodeURIComponent(this.cfg.password ?? '')}@`
      : ''
    const host = this.cfg.host || '127.0.0.1'
    const port = this.cfg.port || 27017
    const params = new URLSearchParams({
      /*
       * 认证库。界面上没有单独一栏，用「初始库」兼职：填了就认那个库，
       * 没填按 MongoDB 的惯例走 admin —— 绝大多数部署账号都建在 admin。
       */
      authSource: this.cfg.database || DEFAULT_AUTH_DB,
      // 单机 / 副本集单点都常见，直连比让驱动自己去发现拓扑稳得多
      directConnection: 'true'
    })
    if (this.cfg.ssl) {
      params.set('tls', 'true')
      // 内网自签证书极常见，跟关系库那边保持同一口径：不校验链
      params.set('tlsAllowInvalidCertificates', 'true')
    }
    return `mongodb://${auth}${host}:${port}/?${params.toString()}`
  }

  async connect(): Promise<string> {
    const client = new MongoClient(this.url(), {
      serverSelectionTimeoutMS: 15000,
      connectTimeoutMS: 15000
    })
    await client.connect()
    this.client = client
    this.current = this.cfg.database || DEFAULT_AUTH_DB
    const info = (await client.db('admin').command({ buildInfo: 1 })) as { version?: string }
    return `MongoDB ${info.version ?? ''}`.trim()
  }

  async close(): Promise<void> {
    await this.client?.close()
    this.client = null
  }

  private need(): MongoClient {
    if (!this.client) throw new Error('MongoDB 连接已关闭，请重新连接')
    return this.client
  }

  private db(name?: string): Db {
    return this.need().db(name || this.current)
  }

  async useDatabase(database: string): Promise<boolean> {
    // 库是惰性的：MongoDB 里"切库"只是换个名字，不存在失败
    this.current = database || DEFAULT_AUTH_DB
    return true
  }

  /* --------------------------------------------------------- SQL 通道 */

  /**
   * MongoDB 没有 SQL。
   *
   * 不抛异常而是回一条带 error 的空结果：外面是多语句执行器，一条失败不该
   * 让整个会话崩掉，用户看到的应该是"这一条没跑成"而不是弹窗。
   */
  async query(sql: string): Promise<QueryResult> {
    return {
      statement: sql,
      columns: [],
      rows: [],
      rowCount: 0,
      durationMs: 0,
      error:
        'MongoDB 不支持 SQL：请用左侧树双击集合打开文档视图，或使用 MongoDB 查询语法（当前版本暂未提供查询窗口）'
    }
  }

  /**
   * 跑一条数据库命令（Navicat 集合右键「维护」里的 compact / validate / reIndex
   * 都是 runCommand，不是 SQL）。命令按 EJSON 文本传进来，结果摊成单列 JSON，
   * 这样前端能直接复用那张"跑一条语句出一张表"的结果面板。
   */
  async command(database: string, commandText: string): Promise<QueryResult> {
    let cmd: Record<string, unknown>
    try {
      cmd = JSON.parse(commandText) as Record<string, unknown>
    } catch {
      throw new Error('命令不是合法的 JSON，例如 {"compact":"parcels"}')
    }
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
      throw new Error('命令必须是 JSON 对象')
    }
    const t0 = Date.now()
    const out = await this.db(database).command(cmd)
    return {
      statement: commandText,
      columns: [{ name: 'result', dataType: 'json' }],
      rows: [[JSON.stringify(out, null, 2)]],
      rowCount: 1,
      durationMs: Date.now() - t0
    }
  }

  /* ------------------------------------------------------------- 结构 */

  async databases(): Promise<string[]> {
    const { databases } = await this.need().db().admin().listDatabases({ nameOnly: true })
    return databases.map((d) => d.name).sort((a, b) => a.localeCompare(b))
  }

  /** MongoDB 没有模式层：库就是最外那层，返回库名本身让上层逻辑照常走 */
  async schemas(database?: string): Promise<string[]> {
    return [database || this.current]
  }

  async tables(database?: string, _schema?: string): Promise<TableInfo[]> {
    const db = this.db(database)
    const infos = await db.listCollections({}, { nameOnly: false }).toArray()
    return infos
      // system.views / system.profile 这些是服务端自己的，跟用户无关
      .filter((i) => !i.name.startsWith('system.'))
      .map((i) => ({
        schema: db.databaseName,
        name: i.name,
        // 视图和时序集合在树上用不同图标；分不出来的一律当普通集合
        kind: i.type === 'view' ? 'view' : i.type === 'timeseries' ? 'timeseries' : 'table',
        comment: (i.options as { comment?: string } | undefined)?.comment
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * 列清单 = 采样文档的字段并集。
   *
   * 类型取"第一次见到的那个值的 BSON 类型"，一个字段在采样里出现多种类型时
   * 只报常见那种 —— 面板上的用途是"这张集合大概长什么样"，不是严格 schema。
   */
  async columns(database: string | undefined, _schema: string, table: string): Promise<ColumnInfo[]> {
    const db = this.db(database)
    const sample = await db
      .collection(table)
      .aggregate([{ $sample: { size: SAMPLE_SIZE } }])
      .toArray()
      .catch(() => [] as Document[])

    const order: string[] = []
    const types = new Map<string, string>()
    for (const doc of sample) {
      for (const [k, v] of Object.entries(doc)) {
        if (!types.has(k)) {
          order.push(k)
          types.set(k, bsonType(v))
        }
      }
    }
    return order.map((name) => ({
      name,
      dataType: types.get(name) ?? 'mixed',
      nullable: sample.some((d) => d[name] === undefined || d[name] === null),
      primaryKey: name === '_id'
    }))
  }

  /** MongoDB 没有存储过程/函数 */
  async routines(): Promise<string[]> {
    return []
  }

  /* --------------------------------------------------------- 文档视图 */

  /**
   * 取一页文档。
   *
   * filter / sort 都是 EJSON 文本，交给 `EJSON.parse` 才能认出
   * `{"_id":{"$oid":"..."}}` 这类写法；解析失败直接把错抛给界面，
   * 用户改一下过滤器就行，别静默当成空条件（那会让人以为筛选生效了）。
   */
  async documents(
    database: string,
    collection: string,
    opts: MongoDocQuery = {}
  ): Promise<DocPage> {
    const db = this.db(database)
    const coll = db.collection(collection)

    const filter = parseDoc(opts.filter) as Document
    const sort = parseDoc(opts.sort) as Document | null
    const skip = Math.max(0, Math.floor(opts.skip ?? 0))
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(opts.limit ?? 200)))

    const total = await coll.countDocuments(filter)
    let cursor = coll.find(filter).skip(skip).limit(limit)
    if (sort && Object.keys(sort).length) cursor = cursor.sort(sort)
    const docs = await cursor.toArray()

    const plain = docs.map((d) => toPlain(d))
    // _id 已摊平成字符串给界面看，这里留一份原始 EJSON：改 / 删要按类型定位
    const ids = docs.map((d) => BSON.EJSON.stringify({ v: d._id }))
    const fields: string[] = []
    const seen = new Set<string>()
    for (const d of plain) {
      for (const k of Object.keys(d)) {
        if (seen.has(k)) continue
        seen.add(k)
        fields.push(k)
      }
    }
    return { docs: plain, ids, total, skip, limit, fields }
  }

  /**
   * system.js 里存的 JS 函数（Navicat 树里的「函数」）。
   *
   * MongoDB 5.0 起服务端不再执行 system.js，但集合本身还在 —— 老库里存的东西
   * 照样该能看见，所以只读不写。读不到（没有这个集合）就当空。
   */
  async functions(database: string): Promise<string[]> {
    try {
      const docs = await this.db(database)
        .collection('system.js')
        .find({}, { projection: { _id: 1 } })
        .toArray()
      return docs.map((d) => String(d._id)).sort()
    } catch {
      return []
    }
  }

  /**
   * system.js 里某个函数的源码。
   *
   * MongoDB 5.0 起服务端不再执行 system.js，但老库里存的东西照样看得见 ——
   * 只读展示，界面上不给"保存"（写回去也没有任何东西会执行它）。
   */
  async functionSource(database: string, name: string): Promise<string> {
    const doc = (await this.db(database)
      .collection('system.js')
      .findOne({ _id: name as never })) as { value?: unknown } | null
    if (!doc) throw new Error(`没有找到函数 ${name}`)
    const v = doc.value
    if (typeof v === 'string') return v
    const code = (v as { code?: string } | null)?.code
    return code ?? String(v ?? '')
  }

  /* ------------------------------------------------------------ 写操作 */

  /** 新增一条文档，返回新 _id 的 EJSON 文本 */
  async insert(database: string, collection: string, docText: string): Promise<string> {
    const doc = BSON.EJSON.parse(docText, { relaxed: true }) as Document
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error('文档必须是一个 JSON 对象，比如 {"name":"示例"}')
    }
    const r = await this.db(database).collection(collection).insertOne(doc)
    return BSON.EJSON.stringify({ v: r.insertedId })
  }

  /**
   * 整条替换（保留 _id）。
   *
   * 用 replaceOne 而不是 updateOne：界面上是"把这条文档改成这样"，
   * 删掉的字段就该真的消失，$set 会把旧字段留着。
   */
  async replace(database: string, collection: string, idText: string, docText: string): Promise<boolean> {
    const id = (BSON.EJSON.parse(idText, { relaxed: true }) as { v: unknown }).v
    const doc = BSON.EJSON.parse(docText, { relaxed: true }) as Document
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error('文档必须是一个 JSON 对象')
    }
    // _id 不可改，替换时强制回填原值
    doc._id = id as Document['_id']
    const r = await this.db(database).collection(collection).replaceOne({ _id: id } as Document, doc)
    return r.matchedCount > 0
  }

  /** 按 _id 批量删除 */
  async remove(database: string, collection: string, ids: string[]): Promise<number> {
    const vals = ids.map((t) => (BSON.EJSON.parse(t, { relaxed: true }) as { v: unknown }).v)
    if (!vals.length) return 0
    const r = await this.db(database)
      .collection(collection)
      .deleteMany({ _id: { $in: vals } } as Document)
    return r.deletedCount
  }

  /** 新建集合（显式建，空集合也能立刻出现在树里） */
  async createCollection(database: string, name: string): Promise<void> {
    await this.db(database).createCollection(name)
  }

  async renameCollection(database: string, from: string, to: string): Promise<void> {
    await this.db(database).renameCollection(from, to)
  }

  /**
   * 复制集合：`$out` 把整份数据写到新集合。
   *
   * 不用「读出来再 insertMany」—— 大集合会把内存吃穿；$out 在服务端做。
   * 索引不会跟着过去（Navicat 的复制集合也一样，只复制结构和数据）。
   */
  async copyCollection(database: string, from: string, to: string): Promise<void> {
    const db = this.db(database)
    const exists = await db.listCollections({ name: to }).hasNext()
    if (exists) throw new Error(`集合「${to}」已存在`)
    await db.collection(from).aggregate([{ $out: to }]).toArray()
  }

  /** 建索引，返回索引名 */
  async createIndex(
    database: string,
    collection: string,
    keysText: string,
    name?: string,
    unique?: boolean,
    sparse?: boolean
  ): Promise<string> {
    const keys = BSON.EJSON.parse(keysText, { relaxed: true }) as Record<string, unknown>
    const opts: Record<string, unknown> = {}
    if (name) opts.name = name
    if (unique) opts.unique = true
    if (sparse) opts.sparse = true
    return this.db(database).collection(collection).createIndex(keys as never, opts as never)
  }

  async dropIndex(database: string, collection: string, name: string): Promise<void> {
    if (name === '_id_') throw new Error('_id 上的索引删不掉')
    await this.db(database).collection(collection).dropIndex(name)
  }

  /** 删集合（连带索引一起没） */
  async dropCollection(database: string, collection: string): Promise<void> {
    await this.db(database).dropCollection(collection)
  }

  /** 清空集合：只删文档，保留集合本身与索引 */
  async clearCollection(database: string, collection: string): Promise<number> {
    const r = await this.db(database).collection(collection).deleteMany({})
    return r.deletedCount
  }

  async indexes(database: string, collection: string): Promise<MongoIndexInfo[]> {
    const db = this.db(database)
    const idx = await db.collection(collection).indexes().catch(() => [])
    return idx.map((i) => ({
      name: i.name ?? '',
      keys: Object.entries(i.key ?? {}).map(([field, dir]) => ({ field, dir: String(dir) })),
      unique: i.unique === true,
      sparse: i.sparse === true,
      primary: i.name === '_id_'
    }))
  }

  async stats(database: string, collection: string): Promise<DocStats> {
    const db = this.db(database)
    try {
      // collStats 在部分托管服务上被禁；拿不到就给 0，不让面板报错
      const s = (await db.command({ collStats: collection })) as {
        count?: number
        avgObjSize?: number
        storageSize?: number
        totalIndexSize?: number
      }
      return {
        count: s.count ?? 0,
        avgSize: s.avgObjSize,
        storageSize: s.storageSize,
        indexSize: s.totalIndexSize
      }
    } catch {
      const count = await db.collection(collection).estimatedDocumentCount().catch(() => 0)
      return { count }
    }
  }

  /* ------------------------------------------------- 导出 / 导入 */

  /**
   * 导出文档。
   *
   * 集合级：JSON 是「一个文档数组」，CSV 是顶层字段的扁平表（嵌套值写成 JSON 串，
   * 和 Navicat 导 CSV 的做法一致 —— CSV 没有嵌套这一说）。
   * 库级：`{ "集合名": [文档…] }`，导入时按集合名逐份倒回去。
   *
   * 返回值里带 warnings 而不是抛错：撞上体积 / 条数上限时，前面已经读出来的
   * 那些照样该给用户，只是要明确告诉他"这不是全量"。
   */
  async exportDocs(req: MongoIoRequest): Promise<{
    text: string
    docs: number
    collections: number
    warnings: string[]
  }> {
    const db = this.db(req.database)
    const warnings: string[] = []
    let bytes = 0

    const readAll = async (coll: string, filter: Document): Promise<Document[]> => {
      const out: Document[] = []
      const cur = db.collection(coll).find(filter)
      while (await cur.hasNext()) {
        if (out.length >= MAX_EXPORT_DOCS) {
          warnings.push(
            `${coll}：只导出了前 ${MAX_EXPORT_DOCS.toLocaleString()} 条（单次上限），其余请用过滤条件分批导出`
          )
          break
        }
        out.push((await cur.next()) as Document)
      }
      return out
    }

    if (req.collection) {
      const filter = parseDoc(req.filter) as Document
      const list = await readAll(req.collection, filter)
      const text =
        req.format === 'csv'
          ? docsToCsv(list, warnings)
          : docsToJson(list, `集合 ${req.collection}`, warnings)
      if (Buffer.byteLength(text, 'utf8') > MAX_EXPORT_BYTES) {
        throw new Error('导出内容超过 100 MB 上限，已中止。请加过滤条件分批导出')
      }
      return { text, docs: list.length, collections: 1, warnings }
    }

    if (req.format === 'csv') {
      throw new Error('CSV 一个文件装不下一整个库：请先选一个集合，或改用 JSON 导出整库')
    }

    const infos = await this.tables(req.database)
    const names = infos.filter((i) => i.kind !== 'view').map((i) => i.name)
    const skipped = infos.filter((i) => i.kind === 'view').length
    if (skipped) warnings.push(`跳过了 ${skipped} 个视图（只导出实体集合）`)

    const parts: string[] = []
    let docs = 0
    for (const name of names) {
      const list = await readAll(name, {})
      docs += list.length
      const body = list.map((d) => '    ' + singleLine(d)).join(',\n')
      parts.push(`  ${JSON.stringify(name)}: [${body ? '\n' + body + '\n  ' : ''}]`)
      bytes += Buffer.byteLength(parts[parts.length - 1], 'utf8')
      if (bytes > MAX_EXPORT_BYTES) {
        throw new Error('导出内容超过 100 MB 上限，已中止。请改用逐个集合导出')
      }
    }
    const text =
      `{\n  "__thdb": { "database": ${JSON.stringify(req.database)}, "collections": ${names.length}, ` +
      `"exportedAt": ${JSON.stringify(new Date().toISOString())} },\n` +
      parts.join(',\n') +
      '\n}\n'
    return { text, docs, collections: names.length, warnings }
  }

  /**
   * 导入文档。
   *
   * 整份数据放在**一个事务之外**：MongoDB 单机部署没有多文档事务，
   * 硬包一层事务只会在副本集上才成功。所以这里是"逐批插入 + 失败即停"，
   * 返回已经插进去的条数，由界面告诉用户停在哪 —— 比假装原子性诚实。
   */
  async importDocs(
    req: MongoIoRequest,
    text: string
  ): Promise<{ docs: number; collections: number; warnings: string[] }> {
    const warnings: string[] = []
    const db = this.db(req.database)
    let inserted = 0

    const put = async (coll: string, list: Document[]): Promise<void> => {
      for (let i = 0; i < list.length; i += IMPORT_BATCH) {
        const batch = list.slice(i, i + IMPORT_BATCH)
        if (!batch.length) continue
        try {
          const r = await db.collection(coll).insertMany(batch, { ordered: false })
          inserted += r.insertedCount
        } catch (e) {
          /*
           * ordered:false 时"部分成功"也会抛：_id 重复是最常见的一种
           * （同一份文件导两次）。这时驱动把已插入的条数放在 insertedCount /
           * result.insertedCount 上，写错误放在 writeErrors 里 ——
           * 两个位置都认，老版本驱动只给后者。认不出来就原样往上抛。
           */
          const err = e as {
            message?: string
            insertedCount?: number
            writeErrors?: Array<{ errmsg?: string }>
            result?: { insertedCount?: number; writeErrors?: Array<{ errmsg?: string }> }
          }
          const errs = err.writeErrors ?? err.result?.writeErrors ?? []
          const detail = `${err.message ?? ''} ${errs.map((x) => x.errmsg ?? '').join(' ')}`
          if (!/E11000|duplicate key/i.test(detail)) throw e
          inserted += err.insertedCount ?? err.result?.insertedCount ?? 0
          const dup = Math.max(1, errs.length)
          warnings.push(`${coll}：${dup} 条文档的 _id 已存在，已跳过`)
        }
      }
    }

    if (req.collection) {
      const list =
        req.format === 'csv' ? csvToDocs(text, warnings) : jsonToDocs(text, req.collection)
      if (req.truncate) await db.collection(req.collection).deleteMany({})
      await put(req.collection, list)
      return { docs: inserted, collections: 1, warnings }
    }

    if (req.format === 'csv') throw new Error('CSV 只能导入到一个集合：请先在树上选集合')
    const parsed = BSON.EJSON.parse(text, { relaxed: true }) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('整库导入的文件必须形如 {"集合名": [文档…]}')
    }
    const names = Object.keys(parsed).filter((k) => !k.startsWith('__'))
    for (const name of names) {
      const list = parsed[name]
      if (!Array.isArray(list)) {
        warnings.push(`${name} 不是数组，已跳过`)
        continue
      }
      if (req.truncate) await db.collection(name).deleteMany({})
      await put(name, list as Document[])
    }
    return { docs: inserted, collections: names.length, warnings }
  }

  /* ------------------------------------------------------------ 账号 */

  /**
   * 账号清单。
   *
   * `usersInfo` 在 admin 库上能列出全部库的账号，在普通库上只列本库 ——
   * 这不是权限问题，是 MongoDB 的账号本来就属于某个库。
   */
  async listUsers(database: string): Promise<MongoUserInfo[]> {
    const db = this.db(database || DEFAULT_AUTH_DB)
    const r = (await db.command({ usersInfo: 1 })) as {
      users?: Array<{
        user: string
        db: string
        roles?: Array<{ role: string; db: string }>
        mechanisms?: string[]
      }>
    }
    return (r.users ?? [])
      .map((u) => ({
        name: u.user,
        database: u.db,
        roles: (u.roles ?? []).map((x) => ({ role: x.role, db: x.db })),
        mechanisms: u.mechanisms ?? []
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * 新建账号 / 改口令 / 重设角色。
   *
   * MongoDB 的账号不能改名：改 name 等于换一个账号，所以两个名字不一致时直接拒绝，
   * 让用户明确"新建一个再把旧的删掉"，而不是悄悄建出一个重复账号。
   */
  async saveUser(op: MongoUserOp): Promise<void> {
    const name = (op.name || '').trim()
    if (!name) throw new Error('用户名不能为空')
    const original = (op.original || '').trim()
    if (original && original !== name) {
      throw new Error('MongoDB 的账号不能改名：请新建一个账号，再把旧的删掉')
    }
    const db = this.db(op.database || DEFAULT_AUTH_DB)
    const roles = (op.roles ?? []).map((r) => ({ role: r.role, db: r.db || op.database }))

    if (!original) {
      if (!op.password) throw new Error('新建账号必须给一个密码')
      await db.command({ createUser: name, pwd: op.password, roles })
      return
    }
    const cmd: Record<string, unknown> = { updateUser: name }
    if (op.password) cmd.pwd = op.password
    // updateUser 的 roles 是整体替换：给了就是"最终该有这几个"
    if (op.roles) cmd.roles = roles
    if (Object.keys(cmd).length > 1) await db.command(cmd)
  }

  async dropUser(database: string, name: string): Promise<void> {
    if (!name) throw new Error('没有选账号')
    await this.db(database || DEFAULT_AUTH_DB).command({ dropUser: name })
  }

  /* ------------------------------------------------------ 集合级权限 */

  /**
   * 把账号 / 库 / 集合名压成合法且可读的角色名。
   * MongoDB 角色名本身允许多数字符，但#!/空格在内建命令预览里很难看，统一替换掉。
   */
  private grantRoleName(user: string, g: MongoCollectionGrant): string {
    const safe = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, '_')
    return `thdb_${g.level}_${safe(g.database)}_${safe(g.collection || '*')}_${safe(user)}`
  }

  private grantActions(level: MongoCollectionGrant['level']): string[] {
    return level === 'read'
      ? ['find', 'collStats']
      : [
          'find',
          'insert',
          'update',
          'remove',
          'createIndex',
          'dropIndex',
          'collStats',
          'bypassDocumentValidation'
        ]
  }

  /** 列出这个账号已有的集合级权限（靠角色名后缀反推，角色名里带了账号名） */
  async listCollectionGrants(authDb: string, user: string): Promise<MongoCollectionGrant[]> {
    const r = (await this.db(authDb || DEFAULT_AUTH_DB).command({ rolesInfo: 1 })) as {
      roles?: Array<{
        role: string
        db: string
        privileges?: Array<{
          resource: { db: string; collection: string }
          actions: string[]
        }>
      }>
    }
    const suffix = `_${user.replace(/[^A-Za-z0-9_.-]/g, '_')}`
    return (r.roles ?? [])
      .filter((x) => x.db === (authDb || DEFAULT_AUTH_DB) && x.role.startsWith('thdb_') && x.role.endsWith(suffix))
      .map((x) => {
        const p = x.privileges?.[0]
        return {
          database: p?.resource.db ?? '',
          collection: p?.resource.collection ?? '',
          level: p?.actions.includes('insert') ? ('readWrite' as const) : ('read' as const)
        }
      })
      .sort((a, b) => a.database.localeCompare(b.database) || a.collection.localeCompare(b.collection))
  }

  /** 建或改一个集合级权限角色，返回角色名（调用方要把它塞进用户的 roles） */
  async saveCollectionGrant(
    authDb: string,
    user: string,
    g: MongoCollectionGrant
  ): Promise<string> {
    if (!g.database.trim()) throw new Error('授权库不能为空')
    const name = this.grantRoleName(user, g)
    const db = this.db(authDb || DEFAULT_AUTH_DB)
    const info = (await db.command({ rolesInfo: 1 })) as { roles?: Array<{ role: string }> }
    const exists = (info.roles ?? []).some((r) => r.role === name)
    const body = {
      privileges: [
        {
          resource: { db: g.database.trim(), collection: g.collection.trim() },
          actions: this.grantActions(g.level)
        }
      ],
      roles: []
    }
    if (exists) await db.command({ updateRole: name, ...body })
    else await db.command({ createRole: name, ...body })
    return name
  }

  async dropCollectionGrant(authDb: string, user: string, g: MongoCollectionGrant): Promise<void> {
    try {
      await this.db(authDb || DEFAULT_AUTH_DB).command({ dropRole: this.grantRoleName(user, g) })
    } catch {
      // 角色本来就不存在（账号改了授权库 / 集合名），删不掉是正常事
    }
  }

  /* ------------------------------------------------------ 聚合管道 */

  /**
   * 执行聚合管道。
   *
   * `pipeline` 是 JSON 数组文本（`[{ "$match": … }, { "$group": … }]`）——
   * 走文本而不是对象，理由和文档过滤器一样：IPC 传不了 BSON 类型，
   * 让用户按 EJSON 写、主进程解析，`{"$oid":…}` 这类写法才认得。
   */
  async aggregate(
    database: string,
    collection: string,
    pipelineText: string,
    limit?: number
  ): Promise<DocPage> {
    const raw = pipelineText.trim()
    let pipeline: Document[] = []
    if (raw) {
      const parsed = BSON.EJSON.parse(raw, { relaxed: true }) as unknown
      if (!Array.isArray(parsed)) throw new Error('管道必须是一个 JSON 数组，例如 [{ "$match": {} }]')
      pipeline = parsed as Document[]
    }
    const cap = Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit ?? 200)))
    const docs = await this.db(database)
      .collection(collection)
      .aggregate(pipeline, { allowDiskUse: true })
      .limit(cap)
      .toArray()

    const plain = docs.map((d) => toPlain(d))
    const fields: string[] = []
    const seen = new Set<string>()
    for (const d of plain) {
      for (const k of Object.keys(d)) {
        if (seen.has(k)) continue
        seen.add(k)
        fields.push(k)
      }
    }
    // 聚合结果是投影 / 分组之后的，_id 未必存在，也不一定能唯一定位原文档 —— 只读
    return { docs: plain, ids: [], total: plain.length, skip: 0, limit: cap, fields }
  }
}

/* ------------------------------------------------------------------ 工具 */

/** 单条文档的 EJSON 单行文本（保留 ObjectId / 日期的类型标记） */
function singleLine(doc: Document): string {
  return BSON.EJSON.stringify(doc, { relaxed: true })
}

/**
 * 文档数组 → JSON 文本。
 *
 * 用 EJSON 而不是 JSON.stringify：`_id` 是 ObjectId、时间字段是 Date，
 * 直接 JSON 化会变成 `{}` 或者一串 ISO 文本 —— 再导入时就丢类型了。
 */
function docsToJson(list: Document[], label: string, warnings: string[]): string {
  if (!list.length) warnings.push(`${label} 里没有文档，导出的是一个空数组`)
  const body = list.map((d) => '  ' + singleLine(d)).join(',\n')
  return `[${body ? '\n' + body + '\n' : ''}]\n`
}

/** CSV 单元格转义：含逗号 / 引号 / 换行的值整体加引号，内部引号翻倍 */
function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  let s: string
  if (typeof v === 'string') s = v
  else if (v instanceof Date) s = v.toISOString()
  else if ((v as { _bsontype?: string })?._bsontype === 'ObjectId') {
    // ObjectId 直接给十六进制：写 `{"$oid":…}` 进 CSV 只会让人看不懂，也导不回来
    s = String((v as { toHexString?: () => string }).toHexString?.() ?? v)
  } else if (typeof v === 'object') s = JSON.stringify(v)
  else s = String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/**
 * 文档数组 → CSV。
 *
 * 列取所有文档**顶层**字段的并集（Mongo 没有固定列，只能这么来）；
 * 嵌套对象 / 数组写成 JSON 串 —— 和 Navicat 导 CSV 的口径一致，
 * 想原样往返请用 JSON。
 */
function docsToCsv(list: Document[], warnings: string[]): string {
  const cols: string[] = []
  const seen = new Set<string>()
  let nested = false
  for (const d of list) {
    for (const [k, v] of Object.entries(d)) {
      if (v && typeof v === 'object') nested = true
      if (seen.has(k)) continue
      seen.add(k)
      cols.push(k)
    }
  }
  if (nested) warnings.push('嵌套的字段 / 数组按 JSON 文本写出，导回来会变成字符串；要保类型请用 JSON')
  if (!cols.length) return ''
  const lines = [cols.map(csvCell).join(',')]
  for (const d of list) lines.push(cols.map((c) => csvCell(d[c])).join(','))
  return lines.join('\r\n') + '\r\n'
}

/** 一行 CSV → 单元格数组（支持引号内的逗号与换行） */
function parseCsv(text: string): string[][] {
  const out: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const src = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += c
      continue
    }
    if (c === '"') {
      quoted = true
      continue
    }
    if (c === ',') {
      row.push(cell)
      cell = ''
      continue
    }
    if (c === '\r') continue
    if (c === '\n') {
      row.push(cell)
      out.push(row)
      row = []
      cell = ''
      continue
    }
    cell += c
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    out.push(row)
  }
  return out.filter((r) => r.some((x) => x.trim() !== ''))
}

/** CSV 单元格 → BSON 值：看起来像数字 / 布尔 / JSON 的就还原，其余当字符串 */
function cellValue(raw: string): unknown {
  const s = raw.trim()
  if (s === '') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return Number(s)
  if (/^[[{]/.test(s)) {
    try {
      return BSON.EJSON.parse(s, { relaxed: true })
    } catch {
      return raw
    }
  }
  return raw
}

function csvToDocs(text: string, warnings: string[]): Document[] {
  const rows = parseCsv(text)
  if (rows.length < 2) {
    warnings.push('CSV 里只有表头没有数据行')
    return []
  }
  const head = rows[0]!.map((h) => h.trim()).filter(Boolean)
  warnings.push('CSV 里的空单元格按 null 入库；数字 / 布尔 / JSON 会自动还原类型')
  return rows.slice(1).map((r) => {
    const doc: Document = {}
    head.forEach((k, i) => {
      const v = cellValue(r[i] ?? '')
      /*
       * _id 找回来：MongoDB 的 _id 默认是 ObjectId，CSV 里只能存成十六进制串。
       * 24 位十六进制按对象 id 还原，其余（自己塞的字符串 / 数字 id）原样保留。
       */
      doc[k] =
        k === '_id' && typeof v === 'string' && /^[0-9a-fA-F]{24}$/.test(v)
          ? new BSON.ObjectId(v)
          : v
    })
    return doc
  })
}

/** JSON 文本 → 文档数组：整份解析失败时退回"一行一条"的 NDJSON 写法 */
function jsonToDocs(text: string, label: string): Document[] {
  const t = text.replace(/^\uFEFF/, '').trim()
  if (!t) return []
  try {
    const parsed = BSON.EJSON.parse(t, { relaxed: true }) as unknown
    if (Array.isArray(parsed)) return parsed as Document[]
    if (parsed && typeof parsed === 'object') return [parsed as Document]
    throw new Error('不是文档数组')
  } catch (err) {
    const lines = t
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length > 1) {
      try {
        return lines.map((l) => BSON.EJSON.parse(l, { relaxed: true }) as Document)
      } catch {
        /* 落到下面统一报错 */
      }
    }
    throw new Error(
      `${label} 的 JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n` +
        '文件应当是文档数组（[{…},{…}]）或每行一条文档的 NDJSON'
    )
  }
}

/** 空串当"没有条件"；非空就按 EJSON 解析，出错原样抛出 */
function parseDoc(text?: string): unknown {
  const t = text?.trim()
  if (!t) return {}
  return BSON.EJSON.parse(t, { relaxed: true })
}

/** 驱动对象 → 可直接过 IPC 的普通对象 */
function toPlain(doc: Document): Record<string, unknown> {
  try {
    const raw = JSON.parse(BSON.EJSON.stringify(doc, { relaxed: true })) as Record<string, unknown>
    return normalize(raw) as Record<string, unknown>
  } catch {
    // 极端情况（循环引用）不该让整页取不出来
    return { _raw: String(doc) }
  }
}

/**
 * 把 EJSON 的包装壳摊平成可读值。
 *
 * `{"$oid":"..."}` / `{"$date":"..."}` 这种写法适合机器之间传，放在表格里
 * 每条都套一层花括号就没法看了。这里按 Navicat 文档视图的习惯摊开：
 * ObjectId → 十六进制串，日期 → 本地时间，其余递归处理。
 */
function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalize)
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
    if (keys.length === 1) {
      if (typeof o.$oid === 'string') return o.$oid
      if (typeof o.$date === 'string') return fmtDate(new Date(o.$date))
      if (typeof o.$numberLong === 'string') return Number(o.$numberLong)
      if (typeof o.$numberDecimal === 'string') return o.$numberDecimal
    }
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(o)) out[k] = normalize(val)
    return out
  }
  return v
}

/** yyyy-MM-dd HH:mm:ss —— 和表数据视图里的时间列保持同一种写法 */
function fmtDate(d: Date): string {
  if (Number.isNaN(d.getTime())) return String(d)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** BSON 值的类型名，跟 Navicat 文档视图里标的那套叫法靠拢 */
function bsonType(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return 'array'
  if (v instanceof Date) return 'date'
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'double'
  if (typeof v === 'string') return 'string'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'bigint') return 'long'
  if (Buffer.isBuffer(v)) return 'binData'
  const name = (v as { _bsontype?: string })?._bsontype
  if (name) return name.charAt(0).toLowerCase() + name.slice(1)
  return 'object'
}