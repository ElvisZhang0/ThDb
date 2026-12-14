import * as http from 'node:http'
import * as https from 'node:https'
import type {
  ColumnInfo,
  ConnectionConfig,
  DbKind,
  EsApiQuery,
  EsApiResult,
  EsDocWrite,
  EsFieldInfo,
  EsIndexInfo,
  EsIndexOp,
  EsQuery,
  EsSearchResult,
  EsVersion,
  QueryResult,
  TableInfo
} from '../../types'
import type { DbDriver } from './shared'

/**
 * Elasticsearch 驱动。
 *
 * 和其余驱动最大的差别：ES 走 HTTP REST，不是二进制协议，也不需要装任何 npm 包 ——
 * Node 自带的 http/https 就够。这里刻意不用全局 fetch：自签证书的集群必须能关掉
 * 证书校验（内网极常见），fetch 的 dispatcher 不好带，原生 https.request 直接给
 * `rejectUnauthorized`。
 *
 * 版本差异（6/7/8/9）是这个文件存在的另一半理由：
 *  · 6：有 type 层。建索引 / 改映射必须带 type（`_doc`），_mapping 结果里多套一层 type。
 *  · 7：type 废弃但仍在。include_type_name 还认，hits.total 从数字变成 {value,relation}。
 *  · 8/9：type 彻底移除。include_type_name 传了会报错，映射直接就是 properties。
 * 统一用 `_doc` 作为文档端点（6/7/8/9 都认），映射则按 major 决定带不带 type。
 */

/** 单次搜索的默认条数。ES 默认 10，太小了，看文档时几乎总要翻页 */
const DEFAULT_SIZE = 50
/** 硬上限：一次把几万条 _source 搬过 IPC 会把界面卡住 */
const MAX_SIZE = 10000
/** 请求超时（毫秒）。慢聚合可能更久，但无限等下去更糟 */
const REQUEST_TIMEOUT = 60000

export class ElasticsearchDriver implements DbDriver {
  readonly kind: DbKind = 'elasticsearch'
  private version: EsVersion = { number: '', major: 7 }
  private base = ''
  private authHeader = ''
  private rejectCert = true

  constructor(private cfg: ConnectionConfig) {}

  /* ------------------------------------------------------------- 连接 */

  async connect(): Promise<string> {
    const host = this.cfg.host || '127.0.0.1'
    const port = this.cfg.port || 9200
    // 「初始库」在 ES 里没有对应物；留空就用根路径
    const prefix = (this.cfg.database || '').replace(/^\/+|\/+$/g, '')
    this.base = `${this.cfg.ssl ? 'https' : 'http'}://${host}:${port}${prefix ? '/' + prefix : ''}`
    this.rejectCert = !this.cfg.sslVerify

    if (this.cfg.esAuth === 'apikey') {
      const raw = `${this.cfg.esApiKeyId ?? ''}:${this.cfg.esApiKeySecret ?? ''}`
      this.authHeader = `ApiKey ${Buffer.from(raw, 'utf8').toString('base64')}`
    } else if (this.cfg.esAuth === 'basic' && this.cfg.user) {
      const raw = `${this.cfg.user}:${this.cfg.password ?? ''}`
      this.authHeader = `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
    } else {
      this.authHeader = ''
    }

    const root = (await this.request('GET', '/')) as {
      version?: { number?: string; distribution?: string }
    }
    const number = root?.version?.number ?? ''
    const major = parseInt(number.split('.')[0] ?? '', 10)
    const distribution = /opensearch/i.test(root?.version?.distribution ?? '')
      ? 'opensearch'
      : 'elasticsearch'
    this.version = {
      number,
      // 版本串读不到时按 7 处理：7 的写法（无 type、total 为对象）在 6/8/9 上都能降级兼容
      major: Number.isFinite(major) ? major : 7,
      distribution
    }
    const label = distribution === 'opensearch' ? 'OpenSearch' : 'Elasticsearch'
    return `${label} ${number}`.trim()
  }

  async close(): Promise<void> {
    // 无状态 HTTP，没有要释放的连接池
  }

  esVersionInfo(): EsVersion {
    return { ...this.version }
  }

  /* ------------------------------------------------------- HTTP 底座 */

  /**
   * 发一个请求并解析 JSON。
   *
   * 错误原文直接抛：ES 的报错体里带 `root_cause` / `reason`，排查全靠它，
   * 翻成中文大白话反而把关键信息丢了（和 shared.explainError 一个口径）。
   */
  private request(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>
  ): Promise<unknown> {
    const url = new URL(this.base + path)
    if (params) {
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    }
    const payload = body === undefined ? null : JSON.stringify(body)
    const headers: Record<string, string | number> = { Accept: 'application/json' }
    if (payload) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8')
    }
    if (this.authHeader) headers.Authorization = this.authHeader

    return new Promise((resolve, reject) => {
      const lib = url.protocol === 'https:' ? https : http
      const req = lib.request(
        url,
        {
          method,
          headers,
          timeout: REQUEST_TIMEOUT,
          ...(url.protocol === 'https:' ? { rejectUnauthorized: this.rejectCert } : {})
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            const status = res.statusCode ?? 0
            if (status >= 200 && status < 300) {
              if (!text.trim()) return resolve(null)
              try {
                resolve(JSON.parse(text))
              } catch {
                // _cat 的 text/plain 兜底（我们已经要 format=json，正常走不到）
                resolve(text)
              }
              return
            }
            let detail = text
            try {
              const parsed = JSON.parse(text) as {
                error?: { reason?: string; root_cause?: Array<{ reason?: string }> }
              }
              const reason = parsed?.error?.reason ?? parsed?.error?.root_cause?.[0]?.reason
              if (reason) detail = reason
            } catch {
              /* 非 JSON 错误体，原样回显 */
            }
            reject(new Error(`ES ${status}: ${detail}`))
          })
        }
      )
      req.on('timeout', () => req.destroy(new Error('请求超时（60 秒）')))
      req.on('error', reject)
      if (payload) req.write(payload, 'utf8')
      req.end()
    })
  }

  /** 索引名做 URL 转义 —— 名字里可能有 . - 通配符，逗号分隔多个索引时不能整体转义 */
  private idx(name: string): string {
    return name.split(',').map((n) => encodeURIComponent(n.trim())).join(',')
  }

  /* ------------------------------------------------- DbDriver 契约 */

  async query(sql: string, _maxRows?: number): Promise<QueryResult> {
    // ES 没有 SQL：这个入口把文本当 DSL 搜索体，让通用查询窗口也不至于完全没反应
    const started = Date.now()
    try {
      const parsed = JSON.parse(sql || '{}') as Record<string, unknown>
      const r = await this.searchRaw('', parsed)
      const rows: Array<Array<string | number | null>> = r.hits.map((h) => [
        h.id,
        h.index,
        h.score,
        h.source
      ])
      return {
        statement: sql,
        columns: [
          // 注意字段名是 dataType（见 types.ts 的 ColumnMeta），不是 type ——
          // 写成 type 编译期会被 `as` 吃掉，运行期拿到的列元信息里就没有类型了
          { name: '_id', dataType: 'text' },
          { name: '_index', dataType: 'text' },
          { name: '_score', dataType: 'float8' },
          { name: '_source', dataType: 'json' }
        ],
        rows,
        rowCount: rows.length,
        durationMs: Date.now() - started
      }
    } catch (err) {
      return {
        statement: sql,
        columns: [],
        rows: [],
        rowCount: 0,
        durationMs: Date.now() - started,
        error: (err as Error).message
      }
    }
  }

  async databases(): Promise<string[]> {
    // ES 没有"库"这一层，树里直接列索引；返回空数组让通用路径不长出假节点
    return []
  }

  async schemas(): Promise<string[]> {
    return []
  }

  async useDatabase(): Promise<boolean> {
    // ES 的"当前索引"由每条搜索自己指定，没有会话级切换
    return false
  }

  async tables(): Promise<TableInfo[]> {
    const list = await this.listIndices()
    // kind 而不是 type（TableInfo 的字段名），否则界面拿不到图标分类
    return list.map((i) => ({ schema: '', name: i.name, kind: 'INDEX' }))
  }

  async columns(_database: string | undefined, _schema: string, table: string): Promise<ColumnInfo[]> {
    const fields = await this.mappingOf(table)
    return fields.map((f) => ({
      name: f.name,
      type: f.type,
      dataType: f.type,
      nullable: true
    })) as ColumnInfo[]
  }

  async routines(): Promise<string[]> {
    return []
  }

  /* ------------------------------------------------------------ 索引 */

  async listIndices(): Promise<EsIndexInfo[]> {
    /*
     * 只要名字。health / docs.count / store.size / aliases 这几列看着有用，
     * 但树和下拉框一个字都没用上 —— 而一个上万索引的集群（GeoServer 那种
     * 按图幅切 index 的）带上 aliases 列，响应能到几十 MB，光 IPC 传输就是几秒。
     * 别名另有 `/_cat/aliases`，需要时单独取。
     */
    const raw = (await this.request('GET', '/_cat/indices', undefined, {
      format: 'json',
      h: 'index',
      expand_wildcards: 'open,closed'
    })) as Array<Record<string, string>>
    if (!Array.isArray(raw)) return []
    return raw.map((r) => ({ name: r.index ?? '' }))
  }

  async aliasesAndStreams(): Promise<{ aliases: string[]; dataStreams: string[] }> {
    const [aliasesRaw, streamsRaw] = await Promise.all([
      this.request('GET', '/_cat/aliases', undefined, { format: 'json', h: 'alias' }).catch(() => []),
      this.request('GET', '/_data_stream').catch(() => null)
    ])
    const aliases = Array.isArray(aliasesRaw)
      ? [...new Set(aliasesRaw.map((a) => String((a as { alias?: string }).alias ?? '')).filter(Boolean))]
      : []
    const ds = (streamsRaw as { data_streams?: Array<{ name?: string }> })?.data_streams
    const dataStreams = Array.isArray(ds)
      ? ds.map((d) => d.name ?? '').filter(Boolean)
      : []
    return { aliases, dataStreams }
  }

  async mappingOf(index: string): Promise<EsFieldInfo[]> {
    // ES 8/9 传 include_type_name 会直接报错；6/7 不传也能读出 properties，所以统一不传
    const raw = (await this.request('GET', `/${this.idx(index)}/_mapping`)) as Record<
      string,
      { mappings?: Record<string, unknown> }
    >
    const out: EsFieldInfo[] = []
    for (const entry of Object.values(raw ?? {})) {
      const mappings = entry?.mappings ?? {}
      // 6.x 是 { mappings: { _doc: { properties } } }；7+ 是 { mappings: { properties } }
      let props = mappings.properties as Record<string, unknown> | undefined
      if (!props) {
        for (const v of Object.values(mappings)) {
          if (v && typeof v === 'object' && 'properties' in (v as object)) {
            props = (v as { properties: Record<string, unknown> }).properties
            break
          }
        }
      }
      this.flattenProps(props, '', out)
    }
    return out
  }

  /** 把嵌套 properties 拍平成点号路径。multi-fields（fields）不单列，避免同名字段刷屏 */
  private flattenProps(
    props: Record<string, unknown> | undefined,
    prefix: string,
    out: EsFieldInfo[]
  ): void {
    if (!props) return
    for (const [name, def] of Object.entries(props)) {
      if (!def || typeof def !== 'object') continue
      const d = def as { type?: string; properties?: Record<string, unknown>; enabled?: boolean }
      const path = prefix ? `${prefix}.${name}` : name
      if (d.properties) {
        this.flattenProps(d.properties, path, out)
        continue
      }
      const type = d.type ?? (d.enabled === false ? 'object' : 'unknown')
      out.push({ name: path, type, searchable: type !== 'object' && type !== 'binary' })
    }
  }

  /**
   * 索引当前 mapping 的原始 JSON 文本（给"修改映射"用）。
   *
   * 为什么不复用 `mappingOf` 的拍平结果：那个是把 properties 压成 `点号路径 + type`
   * 的清单，只够看不够改 —— 回写时会把 analyzer / format / fields(multi-field)
   * 这些参数全丢掉，ES 对"同名字段换了定义"是要报错的。改映射必须给用户原始定义。
   * 6.x 外面还有一层 type（`_doc`），这里剥掉，因为 putMapping 回写时自己会补。
   */
  async mappingsOf(index: string): Promise<string> {
    const raw = (await this.request('GET', `/${this.idx(index)}/_mapping`)) as Record<
      string,
      { mappings?: Record<string, unknown> }
    >
    const entry = raw?.[index] ?? Object.values(raw ?? {})[0]
    let m = (entry?.mappings ?? {}) as Record<string, unknown>
    // 7+ 直接是 { properties }；6.x 是 { _doc: { properties } } —— 取第一个带 properties 的
    if (!('properties' in m)) {
      for (const v of Object.values(m)) {
        if (v && typeof v === 'object' && 'properties' in (v as object)) {
          m = v as Record<string, unknown>
          break
        }
      }
    }
    return JSON.stringify(m, null, 2)
  }

  async createIndex(op: EsIndexOp): Promise<void> {
    const body: Record<string, unknown> = {}
    if (op.settings?.trim()) body.settings = JSON.parse(op.settings)
    if (op.mappings?.trim()) {
      const mappings = JSON.parse(op.mappings)
      // 6.x 必须在 mappings 里套一层 type
      body.mappings = this.version.major <= 6 ? { _doc: mappings } : mappings
    }
    await this.request('PUT', `/${this.idx(op.name)}`, body)
  }

  async putMapping(op: EsIndexOp): Promise<void> {
    if (!op.mappings?.trim()) return
    const mappings = JSON.parse(op.mappings)
    // 6：/_mapping/_doc；7/8/9：/_mapping（7 带 type 也能用，但统一不带更省心）
    const path =
      this.version.major <= 6
        ? `/${this.idx(op.name)}/_mapping/_doc`
        : `/${this.idx(op.name)}/_mapping`
    await this.request('PUT', path, mappings)
  }

  /**
   * 读索引的 settings（可改的那部分）。
   *
   * 原始响应是 `{ "<index>": { "settings": { "index": { ... } } } }`，而且带一堆
   * 只读的派生项（uuid / creation_date / version / provided_name…）和内部结构
   * （routing / resize）。原样丢给用户改，点保存必然撞 "Can't update non dynamic
   * settings"。这里摊平成一层 `{ "number_of_replicas": "1", ... }` 并剔掉只读项 ——
   * ES 的 PUT _settings 接受这种扁平写法，不必再套 "index" 这一层。
   */
  async settingsOf(index: string): Promise<string> {
    const raw = (await this.request('GET', `/${this.idx(index)}/_settings`)) as Record<
      string,
      { settings?: Record<string, unknown> }
    >
    const entry = raw?.[index] ?? Object.values(raw ?? {})[0]
    const settings = (entry?.settings ?? {}) as Record<string, unknown>
    // `settings.index` 是正常形态；万一某些版本把键直接摊在 settings 上，兜一下
    const flat = (settings.index && typeof settings.index === 'object'
      ? { ...(settings.index as Record<string, unknown>) }
      : { ...settings }) as Record<string, unknown>
    const readonly = [
      'uuid',
      'creation_date',
      'provided_name',
      'version',
      'verified_before_close',
      'routing',
      'resize'
    ]
    for (const k of readonly) delete flat[k]
    return JSON.stringify(flat, null, 2)
  }

  /** 改索引的 settings（副本数、refresh_interval、analysis… 能改的只是 dynamic 那批） */
  async putSettings(op: EsIndexOp): Promise<void> {
    if (!op.settings?.trim()) return
    const body = JSON.parse(op.settings)
    // 用户可能照界面回来的扁平写法，也可能自己套了 index 层，两种 ES 都收
    await this.request('PUT', `/${this.idx(op.name)}/_settings`, body)
  }

  /**
   * 把一个字段从**所有文档**里抹掉（不是从 mapping 里删定义 —— ES 没有这个能力）。
   *
   * ES 的 mapping 只能加不能删，所以"删除字段"实际能做到的只有两件事：
   *  1. 清数据：`_update_by_query` 跑一段 painless，把 `_source` 里这个键去掉；
   *  2. 彻底移除：建新索引（mapping 里不含该字段）+ `_reindex` + 切别名/改名。
   * 这里做的是第 1 种 —— 它不需要停机、不丢别的字段，是安全的默认动作。
   * 返回被更新的文档数，让调用方能把"影响了几条"如实报给用户。
   *
   * 嵌套字段（`user.name`）不支持：painless 里要按层拆 map 逐级删，
   * 而且父级可能是对象也可能是数组，脚本写错一次就是静默删坏数据。
   */
  async removeFieldData(index: string, field: string): Promise<number> {
    if (field.includes('.')) {
      throw new Error('嵌套字段暂不支持清空（painless 按层拆解的边界太多），请用 _update_by_query 手写脚本')
    }
    const raw = (await this.request(
      'POST',
      `/${this.idx(index)}/_update_by_query`,
      {
        query: { exists: { field } },
        script: {
          lang: 'painless',
          source: 'if (ctx._source.containsKey(params.f)) { ctx._source.remove(params.f) }',
          params: { f: field }
        }
      },
      // refresh：清完立刻能查到；conflicts=proceed：并发写的文档跳过而不是整批回滚
      { refresh: 'true', conflicts: 'proceed', wait_for_completion: 'true' }
    )) as { updated?: number }
    return raw?.updated ?? 0
  }

  async deleteIndex(name: string): Promise<void> {
    await this.request('DELETE', `/${this.idx(name)}`)
  }

  async refresh(index: string): Promise<void> {
    await this.request('POST', `/${this.idx(index)}/_refresh`)
  }

  /* ------------------------------------------------------------ 搜索 */

  private async searchRaw(index: string, body: Record<string, unknown>): Promise<EsSearchResult> {
    const path = index && index !== '_all' ? `/${this.idx(index)}/_search` : '/_search'
    const raw = (await this.request('POST', path, body)) as {
      took?: number
      hits?: {
        total?: number | { value: number; relation?: string }
        hits?: Array<{
          _id?: string
          _index?: string
          _score?: number | null
          _source?: unknown
        }>
      }
      aggregations?: unknown
      _shards?: { total?: number; successful?: number; failed?: number }
    }
    const totalRaw = raw?.hits?.total
    const total =
      typeof totalRaw === 'number'
        ? totalRaw
        : (totalRaw as { value?: number } | undefined)?.value ?? 0
    const relation =
      typeof totalRaw === 'object' && totalRaw?.relation === 'gte' ? 'gte' : ('eq' as const)
    const hits = (raw?.hits?.hits ?? []).map((h) => ({
      id: h._id ?? '',
      index: h._index ?? '',
      score: h._score ?? null,
      source: JSON.stringify(h._source ?? null)
    }))
    return {
      hits,
      total,
      totalRelation: relation,
      tookMs: raw?.took ?? 0,
      aggregations:
        raw?.aggregations && Object.keys(raw.aggregations as object).length
          ? JSON.stringify(raw.aggregations, null, 2)
          : '',
      shards: raw?._shards
        ? {
            total: raw._shards.total ?? 0,
            successful: raw._shards.successful ?? 0,
            failed: raw._shards.failed ?? 0
          }
        : undefined
    }
  }

  async search(q: EsQuery): Promise<EsSearchResult> {
    let body: Record<string, unknown>
    try {
      body = JSON.parse(q.body || '{}') as Record<string, unknown>
    } catch (err) {
      throw new Error(`DSL 不是合法 JSON：${(err as Error).message}`)
    }
    // 显式 size/from 覆盖 body 里的同名字段（工具栏的分页优先于用户贴的 JSON）
    if (q.size !== undefined) body.size = Math.min(Math.max(q.size, 0), MAX_SIZE)
    else if (body.size === undefined) body.size = DEFAULT_SIZE
    if (q.from !== undefined) body.from = Math.max(q.from, 0)
    return this.searchRaw(q.index ?? '', body)
  }

  /**
   * 按 API 发请求（`_search` 之外的那几个）。
   *
   * 为什么不让前端传路径：路径决定后果。`DELETE /{index}` 删的是索引，
   * `POST /{index}/_delete_by_query` 删的是文档 —— 前端拼错一个后缀就是另一件事。
   * 这里只认白名单里的几项，路径由 api 决定，前端连选择的机会都没有。
   *
   * body 不做结构校验：`_count` 只要 query、`_update_by_query` 还要 script，
   * 各家形状差得远，提前校验只会把 ES 那句精确的 `reason` 换成一句更模糊的话。
   */
  async apiQuery(q: EsApiQuery): Promise<EsApiResult> {
    let body: Record<string, unknown> = {}
    if (q.body.trim()) {
      try {
        body = JSON.parse(q.body) as Record<string, unknown>
      } catch (err) {
        throw new Error(`请求体不是合法 JSON：${(err as Error).message}`)
      }
    }
    const name = q.index?.trim() ?? ''
    const base = name ? `/${this.idx(name)}` : ''
    const started = Date.now()
    switch (q.api) {
      case 'count': {
        // 不指定索引 = 全集群计数，合法且有用
        const raw = await this.request('POST', `${base}/_count`, body)
        return { raw: JSON.stringify(raw, null, 2), tookMs: Date.now() - started }
      }
      case 'updateByQuery':
      case 'deleteByQuery': {
        if (!name) {
          throw new Error('改 / 删类操作必须指定索引：不指定等于对全集群动手，误伤面太大')
        }
        const suffix = q.api === 'updateByQuery' ? '_update_by_query' : '_delete_by_query'
        // conflicts=proceed：并发改过的文档跳过，不让整批回滚；refresh=true：跑完立刻可查
        const raw = await this.request('POST', `${base}/${suffix}`, body, {
          conflicts: 'proceed',
          refresh: 'true'
        })
        return { raw: JSON.stringify(raw, null, 2), tookMs: Date.now() - started }
      }
      case 'createDoc': {
        if (!name) throw new Error('新增文档必须指定索引')
        const raw = await this.request('POST', `${base}/_doc`, body, { refresh: 'true' })
        return { raw: JSON.stringify(raw, null, 2), tookMs: Date.now() - started }
      }
      default:
        // search 走 EsQuery（要分页和 hits 归一），到这里说明前端传错了
        throw new Error(`不支持的 API：${String(q.api)}`)
    }
  }

  /* ------------------------------------------------------------ 文档 */

  async putDoc(op: EsDocWrite): Promise<string> {
    let doc: unknown
    try {
      doc = JSON.parse(op.doc)
    } catch (err) {
      throw new Error(`文档不是合法 JSON：${(err as Error).message}`)
    }
    const path = op.id
      ? `/${this.idx(op.index)}/_doc/${encodeURIComponent(op.id)}`
      : `/${this.idx(op.index)}/_doc`
    const r = (await this.request('PUT', path, doc)) as { _id?: string }
    return r?._id ?? op.id ?? ''
  }

  async getDoc(index: string, id: string): Promise<string> {
    const r = (await this.request('GET', `/${this.idx(index)}/_doc/${encodeURIComponent(id)}`)) as {
      _source?: unknown
    }
    return JSON.stringify(r?._source ?? null, null, 2)
  }

  async deleteDoc(index: string, id: string): Promise<void> {
    await this.request('DELETE', `/${this.idx(index)}/_doc/${encodeURIComponent(id)}`)
  }
}
