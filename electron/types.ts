/**
 * 主进程与渲染进程共享的类型定义。
 * 只放纯类型 + 少量常量，不引入任何运行时依赖 —— preload 和渲染层都会 import 它，
 * 一旦带上 node 侧依赖，渲染层打包就会炸。
 */

/* ------------------------------------------------------------------ 数据库种类 */

/**
 * 支持的数据库种类。
 *
 * `redis` 不是关系库：没有 SQL、没有模式，数据是 key → value。
 * 放进同一个 `kind` 里是因为连接、会话、树这几层的行为完全一样，
 * 只有"往下钻"和"看数据"两处要分叉。
 */
export type DbKind =
  | 'postgres'
  | 'mysql'
  | 'mariadb'
  | 'kingbase'
  | 'dm'
  | 'redis'
  | 'mssql'
  | 'oracle'
  | 'mongodb'
  | 'elasticsearch'

/** 各家的默认端口。人大金仓默认 54321，达梦默认 5236 —— 都不是"常识"，写死在这儿省得每次问 */
export const DEFAULT_PORT: Record<DbKind, number> = {
  postgres: 5432,
  mysql: 3306,
  mariadb: 3306,
  kingbase: 54321,
  dm: 5236,
  redis: 6379,
  mssql: 1433,
  oracle: 1521,
  mongodb: 27017,
  elasticsearch: 9200
}

export const KIND_LABEL: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  kingbase: 'KingBase 人大金仓',
  dm: 'DM 达梦',
  redis: 'Redis',
  mssql: 'SQL Server',
  oracle: 'Oracle',
  mongodb: 'MongoDB',
  elasticsearch: 'Elasticsearch'
}

/**
 * PG 协议家族：PostgreSQL / 金仓。它们共用 pg 驱动、pg_catalog 字典、DDL 方言。
 * 布尔参数给渲染层用（TableDesigner 等），避免到处写 `kind === 'postgres' || kind === 'kingbase'`。
 */
export const PG_LIKE: ReadonlySet<DbKind> = new Set<DbKind>(['postgres', 'kingbase'])
/**
 * MySQL 协议家族：MySQL / MariaDB。
 *
 * MariaDB 是 MySQL 5.7 那条线的分支，`mysql2` 驱动、`information_schema`、反引号、
 * `AUTO_INCREMENT`、`SHOW CREATE TABLE` 全都通用，差别只在版本串和几个新特性
 * （MariaDB 的 `AUTO_INCREMENT` 起点、`JSON` 是 LONGTEXT 别名、没有 `caching_sha2_password`）。
 * 所以驱动复用，只把"要不要按 MySQL 方言处理"收成一个判断，免得各处写两遍 kind。
 */
export const MYSQL_LIKE: ReadonlySet<DbKind> = new Set<DbKind>(['mysql', 'mariadb'])

/** 宽松版：连接的类型可能还没确定（`undefined`），调用点不必到处兜空 */
export function isMysqlLike(kind?: DbKind | null): boolean {
  return kind === 'mysql' || kind === 'mariadb'
}
/** 关系库（有表设计器、有 SQL）：Redis / MongoDB 不算 */
export const RELATIONAL: ReadonlySet<DbKind> = new Set<DbKind>([
  'postgres', 'mysql', 'mariadb', 'kingbase', 'dm', 'mssql', 'oracle'
])
/** 非关系库：数据不是"表 + 行 + 列"，树和视图各自分叉 */
export const NON_SQL: ReadonlySet<DbKind> = new Set<DbKind>(['redis', 'mongodb', 'elasticsearch'])

export interface ConnectionConfig {
  id: string
  name: string
  kind: DbKind
  host: string
  port: number
  user: string
  /** 落盘时由 safeStorage 加密，读到内存才解密。渲染进程拿到的是明文 */
  password?: string
  /**
   * 初始库。
   * PG/金仓留空会连到与用户名同名的库上（没有就报错）；
   * MySQL 留空等于不选库，后续所有查询都得写 `库.表` 全名；
   * 达梦留空连默认库；
   * Redis 这里填的是 **库序号**（`0`…`15`，写 `db3` 也认），留空当 0 号库。
   */
  database?: string
  /** 是否走 TLS。内网自签证书也常见，所以驱动侧一律 rejectUnauthorized:false */
  ssl?: boolean
  /**
   * 达梦专用：SSL 证书目录。
   *
   * 实例上 `ENABLE_ENCRYPT = 1`（通讯加密）时，不带证书连上去只会在握手阶段被掐断，
   * 报 `[6001] 网络通信异常`，看不出是证书的事。目录里必须依次有
   * `client-cert.pem`、`client-key.pem`、`ca-cert.pem` 三个文件 —— 这是 dmdb 的
   * 硬性约定，名字不对它不会去读。
   */
  sslPath?: string
  color?: string
  note?: string

  /* ------------------------------------------------ Navicat 连接配置项 */
  /**
   * 记住密码。Navicat 的 General 页有「Save password」勾。
   * false 时连上后不落盘口令（下次要重新输）；老连接没这个字段，按 true 处理。
   */
  savePassword?: boolean
  /** Navicat 的 Configuration Method，目前只有 Default 一种；留字段是为配置能原样往返 */
  configurationMethod?: string
  /** Navicat Advanced 页：Auto connect —— 展开连接节点时是否自动连。APP 默认就是连的 */
  autoConnect?: boolean
  /** Navicat Advanced 页：Limit connection sessions + 数字 */
  limitSessions?: boolean
  sessionLimit?: number
  /** Navicat Advanced 页：Connection Parameters —— 追加到连接串的 k=v 参数（换行或分号分隔） */
  connectionParams?: string
  /** Navicat Advanced 页：Initial Queries —— 连上后立刻执行的 SQL（分号分隔） */
  initialQueries?: string
  /** Navicat Advanced 页：Settings Location —— 连接设置存放位置，仅作记录，APP 用固定配置目录 */
  settingsLocation?: string
  /**
   * Navicat Advanced 页：客户端字符集。默认「自动」，交给驱动按服务端协商；
   * 只有用户显式选了具体编码才写进连接串（PG: client_encoding）。
   */
  clientCharset?: string
  /** Navicat Advanced 页：保持连接间隔（秒），勾上才生效；Navicat 默认 240 */
  keepAlive?: boolean
  keepAliveInterval?: number
  /**
   * Navicat Database 页：使用自定义数据库列表。
   * 勾上后只显示 dbList 里的库，autoOpen 决定连上后自动展开哪个库。
   * 未勾时按服务端返回的全部库显示。
   */
  customDbList?: boolean
  dbList?: Array<{ name: string; autoOpen: boolean }>
  /**
   * Navicat SSL 页。
   * ssl 是总开关（沿用旧字段）；下面几项只有 ssl=true 时才有意义。
   * sslMode 默认 require，与截图一致；证书路径留空表示不做该项验证。
   * 驱动侧 PG 走 rejectUnauthorized:false，自签证书也接受 —— 这些项目前只落盘往返，
   * 不参与实际 TLS 参数（真正按证书校验需要驱动层再接 clientKey/cert/ca）。
   */
  sslMode?: string
  sslVerify?: boolean
  sslClientKey?: string
  sslClientCert?: string
  sslRootCert?: string
  sslCRL?: string
  /**
   * MySQL / Redis 的 SSL 页字段（与 PG 系不同）：
   * sslVerifyCa = 「验证针对 CA 的服务器证书」；sslPassword = MySQL 的「指定密码」；
   * sslServerNameIndication = Redis 的「服务器名称指示」(SNI)。
   */
  sslVerifyCa?: boolean
  sslPassword?: string
  sslServerNameIndication?: string

  /* --------------------------- 各数据库类型专属的连接配置（Navicat 对齐） --------------------------- */
  /** Oracle 常规页：连接类型（Basic）/ 服务名称 + 服务名称或 SID 单选 / 高级页的角色、操作系统验证 */
  oracleConnectionType?: string
  oracleServiceName?: string
  oracleServiceMode?: 'service' | 'sid'
  oracleRole?: string
  oracleOsAuth?: boolean
  /** SQL Server 常规页的验证方式 + 高级页的驱动 / 超时 / 证书 / 加密 */
  mssqlAuth?: string
  mssqlNativeDriver?: string
  mssqlConnectTimeout?: number
  mssqlConnectTimeoutOn?: boolean
  mssqlExecTimeout?: number
  mssqlExecTimeoutOn?: boolean
  mssqlTrustCert?: boolean
  mssqlEncrypt?: boolean
  /**
   * MySQL / MariaDB 高级页（Navicat）：客户端驱动 / 三个超时 / 压缩 / 命名管道。
   *
   * Navicat 的 MySQL 高级页和 PG 那页不是同一套字段 —— 它有「客户端驱动程序」、
   * 连接 / 读取 / 写入三个超时、使用压缩、命名管道或套接字，没有「连接参数」。
   * 这些项目前只落盘往返（驱动层用默认 socket 行为），和 mssql 那几个超时一样的处理。
   */
  mysqlClientDriver?: string
  mysqlConnectTimeout?: number
  mysqlConnectTimeoutOn?: boolean
  mysqlReadTimeout?: number
  mysqlReadTimeoutOn?: boolean
  mysqlWriteTimeout?: number
  mysqlWriteTimeoutOn?: boolean
  mysqlCompress?: boolean
  mysqlNamedPipe?: boolean
  /** 命名管道 / 套接字的名字（Navicat 里跟在「使用命名管道、套接字」后面的那一格） */
  mysqlSocketPath?: string
  /** Redis 常规页的类型 / 验证方式 + 高级页的连接超时（毫秒） */
  redisType?: string
  redisAuth?: string
  redisConnectTimeoutMs?: number
  redisConnectTimeoutOn?: boolean
  /**
   * Elasticsearch 的认证方式。
   *
   * 复用通用 user/password 装 Basic 的用户名口令；API Key 另存两段
   * （ES 的 ApiKey 认证是 base64(id:secret) 一整串，界面拆成两栏填更清楚）。
   * 'none' / 空 = 不认证（本地裸奔的开发实例最常见）。
   */
  esAuth?: 'none' | 'basic' | 'apikey'
  /** API Key 的 id 与 secret（esAuth='apikey' 时用） */
  esApiKeyId?: string
  esApiKeySecret?: string
  /**
   * Navicat HTTP 页：HTTP 隧道。
   * enabled=false 时整页灰掉，不影响直连；tunnelUrl 是隧道网址。
   * auth / proxy 分别是「验证」「代理」两个子页签的内容。
   * 注意：APP 的实际连接只实现了 SSH 隧道 —— HTTP 隧道的配置能存能改，
   * 但驱动层还没有按它转发（避免界面上给了开关却假装能用）。
   */
  http?: {
    enabled: boolean
    tunnelUrl: string
    base64: boolean
    auth: {
      usePassword: boolean
      user: string
      password?: string
      savePassword?: boolean
      useCert: boolean
      clientKey: string
      clientCert: string
      caCert: string
      passphrase: string
    }
    proxy: {
      enabled: boolean
      host: string
      port: number
      user: string
      password?: string
      savePassword?: boolean
    }
  }
  /**
   * Navicat SSH 页：Use SSH tunnel + 跳板机参数。
   * enabled=true 时主进程先经跳板机开一条 TCP 转发，再把数据库 host/port 指到转发端口。
   * authMethod 目前支持 password；privateKey 预留（需 pem 文件路径）。
   */
  ssh?: {
    enabled: boolean
    host: string
    port: number
    user: string
    authMethod: 'password' | 'privateKey'
    password?: string
    privateKeyPath?: string
    savePassword?: boolean
  }

  createdAt: number
  lastUsedAt?: number
}

/**
 * 一条保存下来的查询（Navicat 树里 schema 下的「查询」分组）。
 *
 * 它不属于数据库 —— 库那边没有"查询"这种对象，Navicat 也是把 .sql 存在
 * 自己的连接配置里。所以这里落在配置文件，跟着连接走；换台机器导配置时
 * 查询也跟着过去（密码不导，查询是纯文本，没有泄密面）。
 */
export interface SavedQuery {
  id: string
  /** 归属：哪个连接 + 哪个库 + 哪个模式（Oracle/PG 的模式；MySQL 留空） */
  connId: string
  database?: string
  schema?: string
  name: string
  sql: string
  updatedAt: number
}

export interface AppSettings {
  theme: 'dark' | 'light'
  /** SQL 编辑器字号 */
  fontSize: number
  /** 回车执行还是 Ctrl+Enter 执行 */
  runOnEnter: boolean
  /**
   * 天地图 Key（浏览器端）。空串 = 还没填过，界面上第一次选天地图时会弹框要。
   *
   * 存在配置文件里而不是每次问：天地图 Key 是长期凭证，不是一次性口令；
   * 存盘位置与连接密码同目录（userData），不随安装目录变。
   */
  tdtKey?: string
  /**
   * 保存的查询。省略 / 空数组都表示"一条都没存过"，
   * 老配置文件里没有这个键，读出来是 undefined，界面按空处理即可。
   */
  savedQueries?: SavedQuery[]
  /** SQL 代码段：跟连接无关的个人片段库，分组由用户自己填 */
  snippets?: SqlSnippet[]
  /** SQL 执行历史：最近 200 条，超出的最旧记录会被丢掉 */
  queryHistory?: QueryHistoryItem[]
  /**
   * 启动时静默检查更新。没写过这个键就按"开"处理 —— 老配置升级后不用手改。
   * 纯内网机器可以关掉，只在「关于 → 检查更新」里手动查。
   */
  updateAutoCheck?: boolean
  /**
   * 自定义更新源（指向 latest.json 的完整 URL，也支持 file://）。
   * 留空走内置的三条通道（直连 GitHub + 两个国内加速）。
   */
  updateFeed?: string
  /*
   * 这里没有「关闭时收到托盘」的开关，是有意的：
   * 关窗收托盘是固定行为 —— 数据库工具常常"开着备查"，关掉窗口把连接、
   * 未保存的 SQL、结果集全丢掉，代价比留个托盘图标大得多。
   * 真要退出走托盘右键菜单；托盘建不出来时自动退回"关窗即退出"。
   */
}

/* --------------------------------------------------------------- 检查更新 */

/**
 * 内置更新源：直连 + 两个国内加速，并发请求谁先回用谁。
 *
 * 地址用 `releases/latest/download/latest.json` —— 永远指向最新 Release 的同名附件，
 * 发版时不用改代码。只对 public 仓库有效。
 */
export const DEFAULT_UPDATE_FEEDS: string[] = [
  'https://github.com/ElvisZhang0/ThDb/releases/latest/download/latest.json',
  'https://ghfast.top/https://github.com/ElvisZhang0/ThDb/releases/latest/download/latest.json',
  'https://gh-proxy.com/https://github.com/ElvisZhang0/ThDb/releases/latest/download/latest.json'
]

export const DEFAULT_UPDATE_FEED = DEFAULT_UPDATE_FEEDS[0]

/** 已知 GitHub 加速前缀：下载地址自动补镜像，直连断流时能换道 */
export const GH_MIRROR_PREFIXES = ['https://ghfast.top/', 'https://gh-proxy.com/']

/** latest.json 里的一个安装包 */
export interface UpdateAsset {
  /** win32 / darwin / linux */
  platform: string
  /** x64 / arm64 */
  arch: string
  /** exe / dmg / zip / AppImage / deb / rpm / tar.gz */
  format: string
  url: string
  /** 备用镜像（不含 url 本身），按顺序兜底 */
  mirrors?: string[]
  size?: number
  /** 小写十六进制；有就必须校验，防内网源放错版本 */
  sha256?: string
}

export interface UpdateManifest {
  version: string
  publishedAt?: string
  notes?: string
  assets: UpdateAsset[]
}

export interface UpdateCheckResult {
  current: string
  latest?: string
  hasUpdate: boolean
  notes?: string
  asset?: UpdateAsset
  /** 实际取到数据的通道（可能是某个镜像） */
  feed?: string
  /** 失败原因，原样带出来给用户看 */
  error?: string
  /** 有新版本但没有当前平台的包（免安装版不算） */
  unsupported?: string
}

export interface UpdateProgress {
  transferred: number
  total: number
  percent: number
  speed: number
}

export interface AppConfig {
  connections: ConnectionConfig[]
  settings: AppSettings
}

/* -------------------------------------------------------------------- 会话 */

export interface SessionInfo {
  sessionId: string
  connectionId: string
  /** 服务端 version() 原串，状态栏显示 */
  serverVersion: string
  /** 连接建立时刻，用于状态栏"已连接 3 分钟" */
  connectedAt: number
}

/* ------------------------------------------------------------------ 查询结果 */

/**
 * 单元格的值。
 *
 * 主进程在把结果送过来之前统一"拍平"成这四种 —— 日期转 ISO 串、Buffer 转 0x 十六进制、
 * JSON 转字符串。原因有两个：
 * ① IPC 走 structured clone，Buffer / 自定义类过去会丢原型或直接报错；
 * ② 表格只需要"显示 + 复制"，不需要保留原始类型。
 *
 * 代价：将来要做"结果集行内编辑"时得回来改这里，让原始值另外带一份。
 */
export type Cell = string | number | boolean | null

export interface ColumnMeta {
  name: string
  /** 数据库里的原始类型名，如 int4 / varchar / NUMBER */
  dataType: string
  nullable?: boolean
  primaryKey?: boolean
}

export interface QueryResult {
  /** 这条语句本身，多语句结果页签要拿它当标题 */
  statement: string
  columns: ColumnMeta[]
  /**
   * **为什么用二维数组而不是对象数组**：
   * `select a.id, b.id from a join b` 这种会出来两列同名列，映射成对象时后面的把前面的覆盖掉，
   * 用户看到的列就莫名其妙少了一列。二维数组按位置对齐，天然没有这个问题。
   */
  rows: Cell[][]
  rowCount: number
  /** INSERT / UPDATE / DELETE / DDL 才有意义 */
  affectedRows?: number
  durationMs: number
  /** 这条语句失败时的错误文案。多语句执行时单条失败不中断后面的 */
  error?: string
  /**
   * 结果被截断了。
   *
   * SQL 驱动不再按行数上限截断（设置里那一项已经拿掉），这个标记留给
   * 那些**协议本身就会截**的地方：Redis 的 `keys *`、集合展开之类的固定上限。
   */
  truncated?: boolean
}

/* --------------------------------------------------------------- MongoDB */

/** 文档查询的入参。过滤器 / 排序都用 JSON 文本传，跟界面上那个输入框一一对应 */
export interface MongoDocQuery {
  skip?: number
  limit?: number
  /**
   * MongoDB 的 filter 文档，JSON 文本。
   *
   * 走文本而不是对象：IPC 只认结构化克隆，`ObjectId("...")` / `ISODate(...)` 这类
   * shell 写法传不过来；让用户在框里按 EJSON 写，主进程解析成真正的类型更省事。
   */
  filter?: string
  /** 排序文档，JSON 文本，如 `{"createTime":-1}` */
  sort?: string
}

/**
 * 一页文档。
 *
 * `docs` 里已经是可 JSON 序列化的普通对象（ObjectId / Date / Decimal128 都转成了
 * 字符串或 EJSON 形式），前端直接渲染，不用再认驱动类型。
 */
export interface DocPage {
  docs: Array<Record<string, unknown>>
  /**
   * 与 docs 一一对应的 `_id`（EJSON 文本，如 `{"$oid":"68a..."}`）。
   *
   * docs 里的 _id 已经被摊平成可读字符串给界面看了，反推不回 ObjectId；
   * 编辑 / 删除要按原类型定位，所以单列一份原始值。
   */
  ids: string[]
  /** 满足 filter 的文档总数 */
  total: number
  skip: number
  limit: number
  /** 本页出现过的字段名并集，按首次出现顺序 —— 文档是 schema-less 的，表头只能这么来 */
  fields: string[]
}

/** 新建 / 替换文档、建集合、建索引用的入参（都是 EJSON 文本） */
export interface MongoWriteOp {
  database: string
  collection: string
  /** 新文档正文（EJSON） */
  doc?: string
  /** 目标文档的 _id（EJSON） */
  id?: string
  /** 重命名 / 复制 / 新建时的目标名 */
  target?: string
  /** 建索引：键定义 EJSON，如 `{"parcelNo":1}` */
  keys?: string
  /** 建索引：索引名与唯一/稀疏等选项 */
  name?: string
  unique?: boolean
  sparse?: boolean
}

export interface MongoIndexInfo {
  name: string
  /** 索引键与方向，如 [{ field: 'name', dir: '1' }] */
  keys: Array<{ field: string; dir: string }>
  unique?: boolean
  sparse?: boolean
  /** 是不是 `_id_` 那个默认索引（不允许删） */
  primary?: boolean
}

export interface DocStats {
  count: number
  /** 平均文档大小（字节） */
  avgSize?: number
  /** 集合占用存储（字节） */
  storageSize?: number
  /** 索引占用（字节） */
  indexSize?: number
}

/* -------------------------------------------------------- Elasticsearch */

/** 服务端版本探测结果。ES 6/7/8/9 的端点与 mapping 形状不同，驱动按 major 分流 */
export interface EsVersion {
  number: string
  major: number
  distribution?: 'elasticsearch' | 'opensearch'
}

/** 索引列表的一行（`_cat/indices?format=json` 归一化后的结果） */
export interface EsIndexInfo {
  name: string
  health?: string
  status?: string
  docsCount?: string
  storeSize?: string
  /** 别名（可能多个，逗号拼接；_cat 的 aliases 列） */
  aliases?: string
}

/** 字段映射的一行（从 _mapping 的 properties 递归拍平） */
export interface EsFieldInfo {
  /** 完整路径，嵌套字段用点号，如 `user.name` */
  name: string
  type: string
  /** 是否可被搜索（keyword/text/数值…都有 value；object 之类可能没有） */
  searchable: boolean
}

/** 字段并集里的一条候选（`_field_caps` 结果） */
export interface EsFieldCap {
  name: string
  types: string[]
}

/**
 * 一次搜索的入参。查询体是 JSON 文本 —— 让用户直接写原生 DSL，
 * 不做任何"查询建造器"，ES 的 DSL 本来就是给人读的 JSON。
 */
export interface EsQuery {
  /** 索引名；留空 = 全部（`_all` / 无索引路径） */
  index?: string
  /** 完整的搜索体（`query` / `aggs` / `sort` / `size` 都在里面），JSON 文本 */
  body: string
  /** 显式覆盖 size（为空时用 body 里的 size，再兜 50） */
  size?: number
  /** 显式覆盖 from（深分页用 search_after 时由调用方另传） */
  from?: number
}

/**
 * ES 查询页可以选的 API。
 *
 * 用"语义"而不是裸 HTTP 动词：`DELETE /{index}` 是删索引，`POST /{index}/_delete_by_query`
 * 才是删文档 —— 让用户选一个 DELETE 再自己拼路径，等于把误删索引的机会摆在手边。
 * 这里每一项对应一个确定的端点，UI 上直接把拼出来的路径写出来（`POST /orders/_search`）。
 */
export type EsApiKind = 'search' | 'count' | 'updateByQuery' | 'deleteByQuery' | 'createDoc'

/** 除 `_search` 之外的 API 入参（`_search` 走 EsQuery，那边有分页和 hits 归一） */
export interface EsApiQuery {
  /** 索引名；留空只有 count 说得通（跨索引计数），改删类会直接拒绝 */
  index?: string
  api: EsApiKind
  /** 请求体 JSON 文本，留空按 `{}` 发 */
  body: string
}

/** 非搜索类 API 的响应：原文 JSON + 客户端耗时 */
export interface EsApiResult {
  raw: string
  tookMs: number
}

/**
 * 搜索结果。
 *
 * hits 与 aggregations 分开给：表格只_rows 那部分，聚合树单独渲染 —— 结构完全不同，
 * 塞进一张二维表里只会到处特判。
 */
export interface EsSearchResult {
  /** 命中的文档，`_source` 是原文 JSON；`_id` / `_index` / `_score` 单列出来便于操作 */
  hits: Array<{ id: string; index: string; score: number | null; source: string }>
  /** 命中总数。`relation` = gte 时表示"至少这么多"（ES 7+ 的默认上限行为） */
  total: number
  totalRelation: 'eq' | 'gte'
  tookMs: number
  /** 聚合结果原文 JSON（没有 aggs 就是空串） */
  aggregations: string
  /** 参与响应的分片总数 / 成功数（排查 partial 用） */
  shards?: { total: number; successful: number; failed: number }
}

/** 文档写入。doc 是 `_source` 的 JSON 文本；id 留空由 ES 生成 */
export interface EsDocWrite {
  index: string
  id?: string
  doc: string
}

/** 建 / 改索引。settings 与 mappings 都是 JSON 文本，留空给默认值 */
export interface EsIndexOp {
  name: string
  /** `{"number_of_shards":1,"number_of_replicas":0,...}` */
  settings?: string
  /** `{"properties":{...}}`；ES 6 会自动补 type 层 */
  mappings?: string
}

/* --------------------------------------------- MongoDB 导出 / 导入 */

/**
 * 集合或整库的导出 / 导入。
 *
 * 和关系库那套 `DumpRequest` 分开，是因为两边"一份数据"的形状根本不同：
 * 关系库导出的是能重新执行的 .sql，MongoDB 导出的是**文档本身**（JSON），
 * 硬塞进同一个请求结构只会多出一堆永远用不上的字段。
 *
 * `collection` 留空 = 整库：导出成一个 `{ 集合名: [文档…] }` 的 JSON，
 * 导入时按集合名逐份倒回去；CSV 只支持集合级（一个文件装不下多张表的列）。
 */
export interface MongoIoRequest {
  database: string
  /** 集合名；空 = 整个库（仅 JSON） */
  collection?: string
  format: 'json' | 'csv'
  /** 落点 / 来源的绝对路径 */
  path: string
  /** 导出时的过滤条件（EJSON 文本），空 = 全部文档 */
  filter?: string
  /** 导入前先清空目标集合（默认 false：追加） */
  truncate?: boolean
}

export interface MongoIoResult {
  path: string
  /** 导出 / 导入实际处理的文档数 */
  docs: number
  /** 整库导出 / 导入时的集合数 */
  collections?: number
  bytes: number
  /** 撞上单次上限、类型靠猜之类需要用户知道的事 */
  warnings: string[]
  durationMs: number
}

/* ---------------------------------------------------- MongoDB 用户 */

/**
 * 一个 MongoDB 账号。
 *
 * 账号是**库级**对象（`db.createUser`），角色也是一组 `{ role, db }` ——
 * 和关系库"用户挂在实例上"的模型不同，所以单独一种结构，不复用 UserRow。
 */
export interface MongoUserInfo {
  name: string
  /** 账号建在哪个库上 */
  database: string
  roles: Array<{ role: string; db: string }>
  /** SCRAM-SHA-1 / SCRAM-SHA-256 … */
  mechanisms?: string[]
}

export interface MongoUserOp {
  /** 账号所在的库（新建时的认证库） */
  database: string
  name: string
  /** 空 = 不改口令 */
  password?: string
  /** 给了就是**最终**角色清单（updateUser 的 roles 是整体替换） */
  roles?: Array<{ role: string; db: string }>
  /** 编辑时原账号所在库（Mongo 不允许改名换库，改了就是另一个账号） */
  original?: string
}

/**
 * MongoDB 集合级权限。
 *
 * MongoDB 的用户角色只能挂到库级（read / readWrite@db），想精确到集合
 * 必须建自定义角色 + privileges。这里把这件事包成一行"库 / 集合 / 级别"，
 * 角色名由账号和集合推导，前端不用碰 createRole 那套命令。
 */
export interface MongoCollectionGrant {
  /** 授权资源所在的库 */
  database: string
  /** 集合名；留空 = 整个库（等价于库级自定义角色） */
  collection: string
  level: 'read' | 'readWrite'
}

export interface ExecuteResult {  results: QueryResult[]
  durationMs: number
}

/* ---------------------------------------------------------------- 结构探索 */

export type RenameKind = 'database' | 'schema' | 'table'

/**
 * 重命名请求。
 *
 * 各家数据库的对象层级和 DDL 语法差太远（MySQL 根本没有独立的模式层，
 * 也改不了库名；达梦改不了库名；PG 的表还分 table / view / matview），
 * 所以这里只描述"要改哪个对象"，具体生成什么语句由主进程按驱动种类决定。
 */
export interface RenameTarget {
  kind: RenameKind
  /** 目标所在库：表/模式改名时必填 —— PG 一个连接只绑一个库，得去对的库上执行 */
  database?: string
  /** 表所属模式 */
  schema?: string
  /** 表的具体种类：table / view / matview，PG 系据此决定 ALTER TABLE 还是 ALTER VIEW */
  relKind?: string
  oldName: string
  newName: string
}

/* -------------------------------------------------------------- 结构维护 */

/** 建表时的列定义。type 是原始类型串，直接拼进 DDL（varchar(50) / int4 / numeric(10,2)） */
export interface ColumnDef {
  name: string
  type: string
  nullable?: boolean
  primaryKey?: boolean
  /** MySQL 用 AUTO_INCREMENT；PG 系用 serial/identity，交给用户写类型 */
  autoIncrement?: boolean
  defaultValue?: string
  comment?: string
  /**
   * 排序规则（`COLLATE x`）。
   *
   * 空 = 不显式指定，跟着列类型 / 库的默认走。只有排序规则**不同于类型的默认**
   * 时才从数据字典读回来 —— PG 的 `attcollation` 对 text 永远是 100（default），
   * 无条件显示会让每一列都写着 `default`，等于没信息。
   */
  collation?: string
  /**
   * 虚拟类型：把这一列声明成库里的用户自定义类型（domain / enum / composite / range）。
   *
   * 对应 Navicat 字段属性区那一项，也是它 Type 下拉里 `(Type)` 那一项的去处：
   * 选了非空值就用它代替 `type` 写进 DDL。
   */
  virtualType?: string
  /**
   * 生成列（MySQL 的 Generated Column）的表达式，对应 Navicat 字段页那个
   * 「Virtual」勾。非 undefined 表示这一列**不存值**，值由表达式算出来：
   *   `total DECIMAL(10,2) GENERATED ALWAYS AS (qty * price) VIRTUAL`
   *
   * 空串 = 勾了虚拟但表达式还没填（界面在校验里拦下，不会拼出半句 DDL）。
   * 生成列不能有默认值、不能自增 —— columnSql 里那几项会被跳过。
   */
  generated?: string
  /** 生成列的存储方式：true = STORED（落盘），false/空 = VIRTUAL（查时算） */
  generatedStored?: boolean
  /**
   * MySQL 的 `BINARY` 属性（让这一列的比较按字节走，不再忽略大小写）。
   *
   * 它和 `COLLATE xxx_bin` 是等价写法，但那是一族几百个名字；存一个布尔，
   * 由 columnSql 拼 `BINARY` 更不容易拼错，也不会因为库的默认排序规则
   * 换了就对不上。
   */
  binary?: boolean
  /**
   * Oracle 的字节 / 字符语义（Navicat 字段属性区的「单位」）。
   * 只作用于字符类型：VARCHAR2(n BYTE) / VARCHAR2(n CHAR)；空 = 库默认。
   */
  unit?: string
  /** Oracle 的不可见列（INVISIBLE）：SELECT * 不带它，显式列名仍可读写 */
  invisible?: boolean
}

/** 表结构变更的单项操作。改列名不在这里 —— 改名会丢数据，故意不提供一键入口 */
export type AlterOp =
  | { op: 'add'; column: ColumnDef }
  | { op: 'drop'; name: string }
  /**
   * `prev` 是打开时读到的旧定义。
   *
   * 有了它，主进程才知道这一次是改了类型、改了默认值，还是只改了注释 ——
   * 达梦改列要 `MODIFY`（一条把整列重定义），只改注释却发 MODIFY 会把
   * 其它属性也重写一遍；PG 那边注释本来就得单独发 `COMMENT ON COLUMN`。
   * 缺省（老调用方 / 新建）时按「全量重写」处理。
   */
  | { op: 'modify'; name: string; column: ColumnDef; prev?: ColumnDef }

/* -------------------------------------------- 表的附属对象（设计器各标签页） */

/**
 * 索引。
 *
 * `columns` 收的是"括号里那一段"：可以是一串列名，也可以是表达式
 * （`lower(name)`、`(a + b)`）—— 表达式索引的写法和普通列在 DDL 里完全一样，
 * 拆成两套输入框只会逼用户去想"我这个算列还是算表达式"。
 *
 * 每一行是一整个索引对象，读回来与写出去的形状相同：编辑时按名字对比，
 * 变了就 drop 掉重建（改索引没有原地修改这回事）。
 */
export interface TableIndexDef {
  name: string
  unique?: boolean
  /** btree / hash / gin / gist / brin；MySQL 只有 btree / hash */
  method?: string
  /** 列或表达式，逗号分隔 */
  columns: string
  /** 部分索引的条件（WHERE 之后那段） */
  where?: string
  /** CONCURRENTLY：不锁表建索引（PG / 金仓，Navicat 索引页那一列） */
  concurrent?: boolean
  comment?: string
  /** MySQL 索引的只读信息（Navicat 索引页底部那两栏）：排序规则 / 基数 */
  collation?: string
  cardinality?: string
}

/**
 * 唯一 / 检查 / 外键 / 排除。
 *
 * 一律用「约束体」表示，也就是 `ADD CONSTRAINT <名> <体>` 里那个体：
 * `UNIQUE (a, b)`、`CHECK (a > 0)`、`EXCLUDE USING gist (c WITH &&)`、
 * `FOREIGN KEY (a) REFERENCES b(id) ON DELETE CASCADE`。
 *
 * 为什么不拆成一组结构化字段：这四种约束的语法差得太远（排除约束里是
 * "列 WITH 运算符"，检查约束里是一段任意表达式），拆出来就是一个永远补不全的
 * 表单；而约束体是从数据字典里原样读出来的，逐字回写不会变形。
 */
export interface TableConstraintDef {
  kind: 'unique' | 'check' | 'foreignKey' | 'exclude'
  name: string
  body: string
}

/** 规则 / 触发器：定义本身就是完整语句，读出什么写回什么 */
export interface TableSqlDef {
  name: string
  sql: string
}

/** 表级选项。PG 系看 storage/tablespace，MySQL 看引擎/字符集/行格式 */
export interface TableOptionsDef {
  /** PG：WITH (...) 里的内容（**不含 fillfactor**，那一项单独拿出来给「填充因子」） */
  storage?: string
  /** PG：WITH (fillfactor = n)。Navicat 的「Fill Factor (%)」 */
  fillFactor?: string
  tablespace?: string
  /** PG：UNLOGGED 表（不写 WAL，导入数据时快，崩溃会丢） */
  unlogged?: boolean
  /** PG：表的所有者角色 */
  owner?: string
  engine?: string
  charset?: string
  collate?: string
  rowFormat?: string
  /**
   * MariaDB 专属：表设计器「选项」页的「存储」（Navicat 的 Storage），
   * 取值 DEFAULT / DISK / MEMORY，对应 DDL 的 STORAGE [DISK|MEMORY]。
   * MySQL 8 没有这个子句，只有 MariaDB 的 Aria/MyISAM 引擎支持。
   */
  storageMedium?: string
  /*
   * 以下都是 MySQL 的 ALTER TABLE 选项，Navicat 的 Options 页里有。
   * 一律用字符串存原始值：`AUTO_INCREMENT` 是个整数，`COMPRESSION` 是带引号的
   * 词，`STATS_AUTO_RECALC` 还可能是 `DEFAULT` —— 用一个宽类型装，
   * 由 optionsSql 那边逐项校验（见 safeWord / safeNum），读回来也原样回填。
   */
  /** 下一行的自增起点（AUTO_INCREMENT=n），只对含自增列的表有意义 */
  autoIncrement?: string
  /** InnoDB 索引块大小（KEY_BLOCK_SIZE=n，只在压缩表上生效） */
  keyBlockSize?: string
  /** 页压缩算法：zlib / lz4 / none */
  compression?: string
  /** 表空间加密：Y / N（8.0.16+） */
  encryption?: string
  /** 统计信息自动重算：1 / 0 / DEFAULT */
  statsAutoRecalc?: string
  /** 统计信息是否持久化：1 / 0 / DEFAULT */
  statsPersistent?: string
  /** 统计采样页数（STATS_SAMPLE_PAGES=n） */
  statsSamplePages?: string
  /** 平均行长度（AVG_ROW_LENGTH=n）：MySQL 的提示值 */
  avgRowLength?: string
  /** 最大 / 最小行数（MAX_ROWS / MIN_ROWS=n）：MySQL 的优化提示 */
  maxRows?: string
  minRows?: string
  /** 数据 / 索引目录（DATA DIRECTORY / INDEX DIRECTORY='...'） */
  dataDirectory?: string
  indexDirectory?: string
  /** 分区定义（PARTITION BY ... 整段），原样拼在建表尾部 */
  partition?: string
  /*
   * Oracle 的表级选项，对应 Navicat 设计器「选项」页。
   * 一律字符串 + 留空表示不动：枚举值由主进程按白名单校验后才拼进 DDL。
   */
  /** LOGGING / NOLOGGING */
  logging?: string
  /** COMPRESS / NOCOMPRESS（可带 FOR OLTP 等后缀，见 oracleOptionBits） */
  compress?: string
  /** CACHE / NOCACHE */
  cache?: string
  /** ENABLE / DISABLE ROW MOVEMENT */
  rowMovement?: string
  /** 与递归并行：PARALLEL n（留空 = 不动，0 = NOPARALLEL） */
  parallel?: string
}

/** 读回来的一整份附属对象（编辑表时用来回填 + 算差异） */
export interface TableObjects {
  indexes: TableIndexDef[]
  constraints: TableConstraintDef[]
  rules: TableSqlDef[]
  triggers: TableSqlDef[]
  options: TableOptionsDef
  comment?: string
  /** 这家库/这个账号读不到某些对象时的说明，界面原样显示 */
  note?: string
}

/**
 * 结构化 DDL 请求：渲染层只描述"要做什么"，具体语句由主进程按数据库种类生成。
 * 这样标识符转义、各家语法差异都收在主进程一处，界面层不用关心。
 */
/**
 * 建库表单的候选值与默认值。
 *
 * 各家字段差得远：PG 系有所有者 / 模板 / 编码 / 排序规则 / 表空间，
 * MySQL 只有字符集 / 排序规则。所以这里全做成可选数组，
 * 界面有什么渲染什么 —— 拿不到的项（比如权限不够查不到表空间）就退化成正文本框，
 * 不让一个查不到的字典把整个建库流程卡死。
 */
export interface DatabaseOptions {
  /** 这家数据库到底能不能用 SQL 建库。false 时界面只显示原因，不给表单 */
  supported: boolean
  reason?: string
  owners?: string[]
  /**
   * 可以当模板的库。
   *
   * PG 的规则是「`datistemplate` 或是允许连接的普通库」，所以这份列表里既有
   * template0 / template1，也有业务库 —— 口径对齐 Navicat，它把实例上全部库都列出来。
   * 哪些是真正的模板库见 builtinTemplates，界面靠它分组和提示风险。
   */
  templates?: string[]
  /** templates 里带 `datistemplate` 标记的那些（template0 / template1 之类） */
  builtinTemplates?: string[]
  encodings?: string[]
  charsets?: string[]
  collations?: string[]
  tablespaces?: string[]
  /*
   * SQL Server 专属：Navicat 的常规页后三项、文件页的目录都要有候选值，
   * 拿不到（老版本 / 权限不足）时界面退化成手填，不拦流程。
   */
  /** 兼容级别候选（90 / 100 / … / 160） */
  compatLevels?: number[]
  /** 恢复模式候选：FULL / SIMPLE / BULK_LOGGED */
  recoveries?: string[]
  /** 限制访问候选：MULTI_USER / SINGLE_USER / RESTRICTED_USER */
  accesses?: string[]
  /** 已存在的文件组（新库默认继承 model 库的 PRIMARY） */
  filegroups?: string[]
  /** 预填值：默认跟着当前库走，用户改不改都行 */
  defaults?: {
    owner?: string
    template?: string
    encoding?: string
    collation?: string
    ctype?: string
    tablespace?: string
    charset?: string
    /** SQL Server：实例默认数据目录（InstanceDefaultDataPath） */
    dataPath?: string
    /** SQL Server：实例默认日志目录（InstanceDefaultLogPath） */
    logPath?: string
    /** SQL Server：model 库的恢复模式 */
    recovery?: string
    /** SQL Server：model 库的兼容级别 */
    compatLevel?: number
  }
}

/**
 * SQL Server 建库时的单个数据/日志文件（Navicat「文件」页的一行）。
 *
 * SQL Server 的 CREATE DATABASE 靠 ON / LOG ON 子句描述文件，
 * 单位必须写 MB —— 不写单位会被当成"页数"，64 就变成 512KB。
 */
export interface DatabaseFileOp {
  /** ROWS = 数据文件（.ndf/.mdf），LOG = 日志文件（.ldf） */
  type: 'ROWS' | 'LOG'
  /** 逻辑名 */
  name: string
  /** 所属文件组，日志文件为空 */
  filegroup?: string
  /** 物理路径（含文件名） */
  path?: string
  sizeMB?: number
  growthMB?: number
  /** 最大大小；unlimited 为 true 时写 UNLIMITED */
  maxMB?: number
  unlimited?: boolean
}

/** SQL Server 的文件组（Navicat「文件组」页的一行；PRIMARY 恒存在） */
export interface DatabaseGroupOp {
  name: string
  readOnly?: boolean
  isDefault?: boolean
  /** 文件流文件组走另一张表，建库语句里是 FILESTREAM 子句 */
  isFileStream?: boolean
}

/**
 * 建库的选项。界面只管填，具体语句由主进程按数据库种类拼 ——
 * 同一个表单在 MySQL 上出 `CHARACTER SET`，在 PG 上出 `ENCODING`，
 * 渲染层不用知道这些差别。
 */
export interface CreateDatabaseOp {
  op: 'createDatabase'
  name: string
  /** MySQL 的字符集（PG 系不用这个，用 encoding） */
  charset?: string
  /** MySQL 的排序规则 / PG 系的 LC_COLLATE */
  collate?: string
  /** PG 系的编码 */
  encoding?: string
  owner?: string
  template?: string
  /** PG 系的 LC_CTYPE */
  ctype?: string
  tablespace?: string
  connectionLimit?: number
  /** 默认 true；显式给 false 才拼 ALLOW_CONNECTIONS = false */
  allowConnections?: boolean
  isTemplate?: boolean
  /** MySQL 8.0.16+ 的 DEFAULT ENCRYPTION，不选就不拼这一句 */
  encryption?: 'Y' | 'N'
  /*
   * SQL Server 专属字段，对应 Navicat「新建数据库」的常规页后三项 +
   * 文件组页 + 文件页 + 高级页。其它库忽略。
   */
  /** 恢复模式：FULL / SIMPLE / BULK_LOGGED */
  recovery?: string
  /** 兼容级别：90 / 100 / 110 / 120 / 130 / 140 / 150 / 160 */
  compatLevel?: number
  /** 库只读（ALTER DATABASE … SET READ_ONLY） */
  readOnly?: boolean
  /** 限制访问：MULTI_USER / SINGLE_USER / RESTRICTED_USER */
  access?: string
  /** 数据/日志文件（文件页那张表） */
  files?: DatabaseFileOp[]
  /** 文件组（文件组页那张表，PRIMARY 一定在） */
  filegroups?: DatabaseGroupOp[]
  /** 库注释（Navicat Edit Database 的 Comment 页）：建完库再补一句 COMMENT ON DATABASE */
  comment?: string
  /**
   * 建完库要顺手装上的扩展（Navicat 新建库对话框的「扩展」页）。
   *
   * 不拼进 CREATE DATABASE 那条语句里 —— PG 不允许 CREATE DATABASE 和
   * CREATE EXTENSION 同事务，而且扩展必须装在**新库**里，当前会话连不到。
   * 建库成功后由调用方连到新库逐个装（走 driver.installExtension）。
   */
  extensions?: string[]
}

/** 界面提交时用的形状：去掉 op，由提交处补上 */
export type CreateDatabaseInput = Omit<CreateDatabaseOp, 'op'>

/**
 * 库的属性（「编辑数据库」表单回填）。
 *
 * 各家能改的项差得很远，所以这里是"能读到什么给什么"：
 *   · MySQL / MariaDB —— 字符集 + 排序规则（`ALTER DATABASE … CHARACTER SET`）
 *   · PG / 金仓       —— 所有者 / 表空间 / 连接上限 / 允许连接 / 模板标记 / 注释
 *   · SQL Server      —— 排序规则 / 恢复模式 / 兼容级别 / 访问限制 / 只读 / 注释
 * 编码、字符分类、模板这三样在 PG 里建完就改不了（要新建一个库再迁），
 * 所以**不进这个结构**，编辑页也没有对应的格子 —— 摆上去只会误导。
 */
export interface DatabaseInfo {
  name: string
  charset?: string
  collate?: string
  owner?: string
  tablespace?: string
  connectionLimit?: number
  allowConnections?: boolean
  isTemplate?: boolean
  comment?: string
  recovery?: string
  compatLevel?: number
  /** 访问限制：MULTI_USER / SINGLE_USER / RESTRICTED_USER */
  access?: string
  readOnly?: boolean
  /** 读不到时的说明（界面在页头显示一行，不至于整页空白） */
  note?: string
}

/**
 * 改库：和 `alterSchema` 一样是"给什么改什么"——字段为 undefined 就是不碰这一项。
 *
 * 不传 name 的新值：库名走单独的「重命名」入口（`renameObject`），
 * 因为不同库的改名语句差异太大（PG 不能改、MySQL 要 RENAME DATABASE 已废弃）。
 */
export interface AlterDatabaseOp {
  op: 'alterDatabase'
  name: string
  charset?: string
  collate?: string
  owner?: string
  tablespace?: string
  connectionLimit?: number
  allowConnections?: boolean
  isTemplate?: boolean
  comment?: string
  recovery?: string
  compatLevel?: number
  access?: string
  readOnly?: boolean
}

/** 界面提交时用的形状：去掉 op，由提交处补上 */
export type AlterDatabaseInput = Omit<AlterDatabaseOp, 'op'>

/**
 * MySQL 的库 / 表级权限（Navicat「权限」页那张表的一行）。
 *
 * 一行 = 一个 GRANT 目标 + 一组权限：`table` 留空就是整库（`db.*`），
 * 填了就是单表（`db.tbl`）。Navicat 那一页的列是 数据库 / 名称 + 一排权限勾。
 */
export interface UserDbPriv {
  /** 库名；'*' = 所有库（ON *.* 的服务器级写法不走这里） */
  database: string
  /** 表 / 视图名；空 = 整个库 */
  table?: string
  privileges: string[]
}

/**
 * 新建用户。
 *
 * 各家"用户"的性质并不一样，字段因此分成三组：
 *   - 都有的：用户名、密码。
 *   - MySQL 特有：host（账号是 `user@host`，不是单一个名字）。
 *   - 达梦 / Oracle：默认表空间（不指定就落到实例默认表空间，容量迟早撑爆）。
 *   - SQL Server：默认架构。它的用户是**库级**主体，登录名才是实例级 ——
 *     一次建用户会同时发 CREATE LOGIN 和 CREATE USER，见 db-manager。
 */
export interface CreateUserOp {
  op: 'createUser'
  /** SQL Server 的库级用户要落到具体库；其它家用户是实例级，忽略这一项 */
  database?: string
  name: string
  password?: string
  /** MySQL 的 host，空 = '%' */
  host?: string
  /** PG 系：能不能登录（false 就是纯权限组） */
  canLogin?: boolean
  superuser?: boolean
  createDb?: boolean
  createRole?: boolean
  /** PG 系：-1 = 不限 */
  connectionLimit?: number
  /** PG 系：角色备注（COMMENT ON ROLE） */
  comment?: string
  /** 达梦 / Oracle：默认表空间 */
  defaultTablespace?: string
  /** SQL Server：默认架构，空 = dbo */
  defaultSchema?: string
  /** Oracle：建完顺手 GRANT CONNECT（不授权的话建出来的账号登不进去） */
  grantConnect?: boolean
  /**
   * Oracle：在默认表空间上给不限配额（QUOTA UNLIMITED）。
   *
   * 不给配额的话账号能登录、但建不了表 —— Oracle 的表空间配额是"能不能写数据"的
   * 开关，不是登录权限的开关。界面上是个默认勾上的复选框，不是暗箱。
   */
  quotaUnlimited?: boolean
  /**
   * 建完之后顺手授予的角色。
   *
   * 达梦最典型：新建用户不带 DBA / RESOURCE 的话，连建表都会被挡回来 ——
   * 把这层做成勾选，比"建完是个空账号"清楚。
   */
  grantRoles?: string[]

  /* ---------------- 下面这一组照 Navicat 「新建用户」的配置项补齐 ---------------- */

  /** MySQL：认证插件，空 = 服务端默认（MySQL 8 是 caching_sha2_password） */
  authPlugin?: string
  /** MySQL：资源限制，0 / 不填 = 不限制（对应 mysql.user 的 max_* 四列） */
  maxQuestions?: number
  maxUpdates?: number
  maxConnections?: number
  maxUserConnections?: number
  /**
   * MySQL：口令过期策略（Navicat 常规页最后一栏）。
   *
   * DEFAULT = 跟着全局 default_password_lifetime 走，不写子句；
   * NEVER = PASSWORD EXPIRE NEVER（mysql.user.password_lifetime = 0）；
   * INTERVAL = PASSWORD EXPIRE INTERVAL n DAY（n 见 passwordExpireDays）。
   */
  passwordExpirePolicy?: 'DEFAULT' | 'NEVER' | 'INTERVAL'
  /** MySQL：INTERVAL 模式下的天数 */
  passwordExpireDays?: number
  /**
   * MySQL：REQUIRE 子句（Navicat 高级页的 SSL 分组）。
   *
   * 空 = 不要求（默认）；ANY = REQUIRE SSL；X509 = REQUIRE X509；
   * SPECIFIED = REQUIRE ISSUER / SUBJECT / CIPHER 里填了几项就拼几项。
   */
  sslType?: string
  sslIssuer?: string
  sslSubject?: string
  sslCipher?: string
  /** MySQL：库 / 表级权限（Navicat「权限」页那张表） */
  dbPrivs?: UserDbPriv[]
  /** PG 系：账号有效期（'YYYY-MM-DD HH:mm:ss'）；空 / 'infinity' = 永不过期 */
  validUntil?: string
  /** Oracle：默认临时表空间 */
  defaultTempTablespace?: string
  /** Oracle：概要文件（Navicat 常规页叫「配置文件」），空 = DEFAULT */
  profile?: string
  /**
   * Oracle：验证方式（Navicat 常规页「验证」）。
   * PASSWORD = IDENTIFIED BY <pwd>；EXTERNAL = IDENTIFIED EXTERNALLY（操作系统认证）；
   * GLOBAL = IDENTIFIED GLOBALLY（目录服务认证）。后两者不写密码。
   * 不传按 PASSWORD 处理。
   */
  authMode?: 'PASSWORD' | 'EXTERNAL' | 'GLOBAL'
  /** Oracle：建完就锁上（ACCOUNT LOCK）；不勾 = 未锁定 */
  accountLocked?: boolean
  /** Oracle：口令立即过期，首次登录必须改（PASSWORD EXPIRE） */
  passwordExpire?: boolean
  /**
   * Oracle：带 WITH ADMIN OPTION 的角色名单（Navicat「成员属于」页「管理选项」列）。
   * 是 grantRoles 的子集，倒过来写会被忽略 —— 没授的角色谈不上"管理选项"。
   */
  roleAdmin?: string[]
  /**
   * Oracle：带 WITH ADMIN OPTION 的系统权限（Navicat「服务器权限」页 WithGrantOption 列）。
   * 是 sysPrivileges 的子集。
   */
  sysPrivWithGrant?: string[]

  /* ---------------- Oracle「新建用户」的配额 / 授权细项 ---------------- */

  /**
   * Oracle：在默认表空间上给多少配额（MB）。
   *
   * 和 quotaUnlimited 二选一：勾了"不限"就不该再带具体数字 —— 两句 QUOTA
   * 都发出去，后一句会静默覆盖前一句，界面上看不出到底生效了哪条。
   */
  quotaSizeMB?: number
  /** Oracle / 达梦：授角色时带 WITH ADMIN OPTION（被授者可以继续转授） */
  grantAdminOption?: boolean
  /**
   * Oracle：额外授予的系统权限（GRANT CREATE TABLE TO u 这类）。
   *
   * 角色那层管不到细项：CONNECT 只带 CREATE SESSION，建表要 RESOURCE 或者
   * 单独授 CREATE TABLE。Navicat 的「服务器权限」页就是列这个。
   */
  sysPrivileges?: string[]
  /**
   * Oracle：表空间配额，**可以给多个表空间**（QUOTA 128M ON TS_A QUOTA UNLIMITED ON TS_B）。
   *
   * 给了这个数组就忽略上面 quotaUnlimited / quotaSizeMB 那一对 —— 那两个是
   * "只有一个默认表空间"时的快捷写法，这里是完整形态。
   */
  quotas?: UserQuotaSpec[]
  /**
   * Oracle：默认角色（DEFAULT ROLE）。
   *
   * 不传 = 不动；传空数组 = DEFAULT ROLE NONE（所有角色都不默认生效，要 SET ROLE 才用）；
   * 传 ['ALL'] 之外的具体名单 = DEFAULT ROLE r1, r2。
   * 注意 DEFAULT ROLE 只能点已授过的角色，所以拼语句时必须排在 GRANT 之后。
   */
  defaultRoles?: string[]
  /** Oracle：对象级权限（GRANT SELECT ON owner.tbl TO u） */
  objectPrivs?: ObjectPrivSpec[]
  /** SQL Server：绑定的登录名。给了就只建库用户，不再建登录名 */
  loginName?: string
}

/** 一个表空间上的配额（Oracle） */
export interface UserQuotaSpec {
  tablespace: string
  /** true = QUOTA UNLIMITED ON ts */
  unlimited?: boolean
  /**
   * 配额数值，单位由下面的 unit 决定（不传 unit 时按 MB）；unlimited 为真时忽略。
   * 字段名沿用 sizeMB 是为了兼容老数据 —— 新界面里它是"数字"，配 unit 一起看。
   */
  sizeMB?: number
  /**
   * Navicat「配额」页的单位：K / M / G。
   * 主进程拼 QUOTA 时直接拿它，不折成 M：128K 折成 0M 会把配额静默清零，
   * 而 DBA_TS_QUOTAS 里读回来是字节数，换算是整数时必然丢精度。
   */
  unit?: 'K' | 'M' | 'G'
}

/**
 * 一条对象级授权（Oracle / 达梦）。
 *
 * owner 留空 = 用当前连接用户的模式；GRANT 语句里 owner 是必需的一段标识符，
 * 所以界面要求写成 `模式.对象` 或者由调用方补 owner。
 */
export interface ObjectPrivSpec {
  /** 对象所属模式 */
  owner?: string
  /** 对象名（表 / 视图 / 序列 / 存储过程…） */
  object: string
  /** 对象类型，只用于界面回显（DBA_TAB_PRIVS 里没有类型列） */
  objectType?: string
  /** SELECT / INSERT / UPDATE / DELETE / ALTER / EXECUTE / INDEX / REFERENCES … */
  privileges: string[]
  /** WITH GRANT OPTION：被授者能继续转授 */
  withGrantOption?: boolean
}

export type CreateUserInput = Omit<CreateUserOp, 'op'>

/**
 * 新建表空间。
 *
 * PG 系与达梦 / Oracle 的差别不只是语法，连"表空间存在哪"都不同：
 *   - PG / 金仓：LOCATION 是**服务器上的一个空目录**，表空间会自己往里放文件；
 *   - 达梦 / Oracle：DATAFILE 是**一个数据文件路径**，大小、自动扩展都写在文件上。
 * 所以界面按 kind 换标签，语句也各拼一套。
 */
export interface CreateTablespaceOp {
  op: 'createTablespace'
  database?: string
  name: string
  /** PG：目录；达梦 / Oracle：数据文件路径 */
  location: string
  /** 初始大小 MB（达梦 / Oracle） */
  sizeMB?: number
  /** 自动扩展（达梦 / Oracle / MySQL）；false 就是定长 */
  autoExtend?: boolean
  /** 每次扩展多少 MB */
  nextMB?: number
  /** 扩展上限 MB；不填 = UNLIMITED */
  maxMB?: number
  /** PG 系：OWNER */
  owner?: string
  /**
   * 多数据文件（达梦 / Oracle）。
   *
   * Navicat 的表空间属性是一张"数据文件"列表，新建时就能一次加好几个。
   * 给了这个数组就忽略上面单文件那一组字段（location / sizeMB / …）。
   */
  files?: TablespaceFileSpec[]
  /** MySQL：存储引擎，空 = InnoDB（通用表空间只支持 InnoDB / NDB） */
  engine?: string
  /** 注释：PG / 达梦 / Oracle 走 COMMENT ON TABLESPACE；MySQL 没有这个东西 */
  comment?: string

  /* ------------------- Oracle「存储」页（Navicat 表空间属性第二页） ------------------- */
  /** BIGFILE / SMALLFILE，空 = 不写（按库默认 smallfile） */
  fileType?: 'BIGFILE' | 'SMALLFILE'
  /** BLOCKSIZE，只能取库的 db_block_size 的整数倍（8K 库就是 8192） */
  blockSize?: number
  /** DEFAULT TABLE COMPRESS FOR …：NONE 写成 NOCOMPRESS */
  tableCompression?: string
  /** SEGMENT SPACE MANAGEMENT MANUAL（不勾 = AUTO） */
  manualSegment?: boolean
  /** EXTENT MANAGEMENT LOCAL / DICTIONARY，空 = 不写（Oracle 10g 之后只能 LOCAL） */
  extentManagement?: 'LOCAL' | 'DICTIONARY'
  /** 区管理 = LOCAL 且写了具体值 → UNIFORM SIZE n；不写 = AUTOALLOCATE */
  uniformSizeKB?: number

  /* ------------------- Oracle「高级」页（Navicat 表空间属性第三页） ------------------- */
  logging?: 'LOGGING' | 'NOLOGGING'
  forceLogging?: boolean
  /** 建完立刻脱机 */
  offline?: boolean
  flashback?: 'ON' | 'OFF'
  encrypted?: boolean
  /** 加密算法：AES128 / AES192 / AES256（默认 AES128） */
  encryptionAlgorithm?: string
}

/** 表空间里的一个数据文件 */
export interface TablespaceFileSpec {
  path: string
  sizeMB?: number
  autoExtend?: boolean
  /** 每次扩展 MB */
  nextMB?: number
  /** 扩展上限 MB；空 = UNLIMITED */
  maxMB?: number
}

export type CreateTablespaceInput = Omit<CreateTablespaceOp, 'op'>

/**
 * 用户的当前属性（编辑表单回填用）。
 *
 * 口令**不读**：没有任何一家能取回明文哈希以外的东西，能取到哈希也没有意义，
 * 而且把口令摘要搬到界面上是多余的风险。密码框在编辑态一律留空 = 不改。
 */
export interface UserInfo {
  name: string
  /** MySQL 的 host 段 */
  host?: string
  canLogin?: boolean
  superuser?: boolean
  createDb?: boolean
  createRole?: boolean
  /** PG 系：-1 = 不限 */
  connectionLimit?: number
  comment?: string
  defaultTablespace?: string
  /** SQL Server：default_schema_name */
  defaultSchema?: string
  /** 已授予的角色名。编辑时只显示可增删的那部分，不含 PUBLIC 这类内置 */
  roles?: string[]
  /** Oracle：默认表空间是否不限配额 */
  quotaUnlimited?: boolean
  /* ---------------- Navicat 那几项的回读值 ---------------- */
  /** MySQL：plugins 列 */
  authPlugin?: string
  maxQuestions?: number
  maxUpdates?: number
  maxConnections?: number
  maxUserConnections?: number
  /** MySQL：口令过期策略（password_lifetime = 0 → NEVER，> 0 → INTERVAL） */
  passwordExpirePolicy?: 'DEFAULT' | 'NEVER' | 'INTERVAL'
  passwordExpireDays?: number
  /** MySQL：REQUIRE 子句回读（ssl_type / x509_issuer / x509_subject / ssl_cipher） */
  sslType?: string
  sslIssuer?: string
  sslSubject?: string
  sslCipher?: string
  /** MySQL：库 / 表级权限（SHOW GRANTS 里 ON db.* / db.tbl 的那几行） */
  dbPrivs?: UserDbPriv[]
  /** PG 系：rolvaliduntil；读不到 / infinity 时为空 */
  validUntil?: string
  /** Oracle：default_temporary_tablespace */
  defaultTempTablespace?: string
  /** Oracle：profile */
  profile?: string
  /** Oracle：account_status（OPEN / LOCKED / EXPIRED …） */
  accountStatus?: string
  /** Oracle：验证方式（DBA_USERS.AUTHENTICATION_TYPE，PASSWORD / EXTERNAL / GLOBAL） */
  authMode?: 'PASSWORD' | 'EXTERNAL' | 'GLOBAL'
  /** SQL Server：这个库用户绑的登录名 */
  loginName?: string
  /** 读不到时给一句原因，界面显示"这里读不到"，不是空白 */
  note?: string
  /* ---------------- Oracle：编辑态回读的授权细节 ---------------- */
  /** 已授的系统权限（DBA_SYS_PRIVS），编辑时按差集收回 / 补授 */
  sysPrivileges?: string[]
  /** 其中带 ADMIN_OPTION=YES 的系统权限（「服务器权限」页 WithGrantOption 列） */
  sysPrivWithGrant?: string[]
  /** 已授角色里带 ADMIN_OPTION=YES 的（「成员属于」页「管理选项」列） */
  roleAdmin?: string[]
  /** 各表空间上的配额（DBA_TS_QUOTAS，含 max_bytes = -1 的不限项） */
  quotas?: UserQuotaSpec[]
  /** 默认角色清单；空 = 没有显式设过（Oracle 默认全部角色生效） */
  defaultRoles?: string[]
  /** 已授的对象级权限（DBA_TAB_PRIVS，按对象聚合） */
  objectPrivs?: ObjectPrivSpec[]
}

/**
 * 编辑用户。
 *
 * 逐项"给了才改"：undefined = 碰都不碰。统一按全量提交会让"只想改密码"
 * 顺手把默认表空间清空 —— 这类误伤在库上不好回滚。
 */
export interface AlterUserOp {
  op: 'alterUser'
  database?: string
  /** 原用户名（定位用，改完不改名） */
  name: string
  /** MySQL 的 host 段（定位用） */
  host?: string
  /** 留空 = 不改口令 */
  password?: string
  defaultTablespace?: string
  defaultSchema?: string
  canLogin?: boolean
  superuser?: boolean
  createDb?: boolean
  createRole?: boolean
  connectionLimit?: number
  /** 传空串 = 清空备注 */
  comment?: string
  /** 与 revokeRoles 一起构成"最终该有哪几个角色"的差集，前端算好传上来 */
  grantRoles?: string[]
  revokeRoles?: string[]
  quotaUnlimited?: boolean
  /* ---------------- 与新建同一套配置项（给了才改） ---------------- */
  authPlugin?: string
  maxQuestions?: number
  maxUpdates?: number
  maxConnections?: number
  maxUserConnections?: number
  /** MySQL：口令过期策略；INTERVAL 时配 passwordExpireDays */
  passwordExpirePolicy?: 'DEFAULT' | 'NEVER' | 'INTERVAL'
  passwordExpireDays?: number
  /** MySQL：REQUIRE SSL 组（空串 = 清掉 REQUIRE 子句） */
  sslType?: string
  sslIssuer?: string
  sslSubject?: string
  sslCipher?: string
  /** MySQL：要新授 / 改授权的库表权限 */
  dbPrivs?: UserDbPriv[]
  /** MySQL：要收回的库表权限（privileges 逐条 REVOKE） */
  revokeDbPrivs?: UserDbPriv[]
  validUntil?: string
  defaultTempTablespace?: string
  profile?: string
  /** Oracle：验证方式改了才传（IDENTIFIED BY / EXTERNALLY / GLOBALLY） */
  authMode?: 'PASSWORD' | 'EXTERNAL' | 'GLOBAL'
  /** 传 true = ACCOUNT LOCK，false = ACCOUNT UNLOCK */
  accountLocked?: boolean
  /** true = PASSWORD EXPIRE（强制下次登录改口令） */
  passwordExpire?: boolean
  /** Oracle：默认表空间配额（MB）；配合 quotaUnlimited 二选一 */
  quotaSizeMB?: number
  /** Oracle：最终带 WITH ADMIN OPTION 的角色（和 grantRoles 一起给，前端算好差集） */
  roleAdmin?: string[]
  /** Oracle：最终带 WITH ADMIN OPTION 的系统权限（和 sysPrivileges 一起给） */
  sysPrivWithGrant?: string[]
  /** Oracle / 达梦：授角色时带 WITH ADMIN OPTION */
  grantAdminOption?: boolean
  /** Oracle：这一组系统权限是**最终该有**的，保存时按差集 GRANT / REVOKE */
  sysPrivileges?: string[]
  /** Oracle：要从这个账号收回的系统权限（差集里少掉的那部分） */
  revokeSysPrivileges?: string[]
  /** Oracle：表空间配额（最终状态；sizeMB = 0 的那条会被拼成 QUOTA 0M = 收回配额） */
  quotas?: UserQuotaSpec[]
  /** Oracle：默认角色最终状态；空数组 = DEFAULT ROLE NONE */
  defaultRoles?: string[]
  /** Oracle：要新授 / 改授权的对象权限 */
  objectPrivs?: ObjectPrivSpec[]
  /** Oracle：要收回的对象权限（privileges 里逐条 REVOKE） */
  revokeObjectPrivs?: ObjectPrivSpec[]
  /** SQL Server：把库用户改成绑另一个登录名 */
  loginName?: string
}

export type AlterUserInput = Omit<AlterUserOp, 'op'>

/** 删除用户。危险动作，界面必须二次确认 */
export interface DropUserOp {
  op: 'dropUser'
  database?: string
  name: string
  host?: string
}

/**
 * 编辑表空间。
 *
 * 四家能改的东西不一样，所以字段全是可选的：
 *   - PG / 金仓：只能改名、换所有者（大小由文件系统决定，没有 DDL 可调）；
 *   - MySQL：只能改名；
 *   - 达梦 / Oracle：改名 + 扩数据文件（RESIZE / AUTOEXTEND）。
 */
export interface AlterTablespaceOp {
  op: 'alterTablespace'
  database?: string
  /** 改之前叫什么（定位用） */
  name: string
  newName?: string
  /** PG 系：OWNER TO */
  owner?: string
  /** 达梦 / Oracle：把主数据文件改成这个大小（MB） */
  sizeMB?: number
  autoExtend?: boolean
  nextMB?: number
  /** -1 或空 = 不限 */
  maxMB?: number
  /** 达梦 / Oracle：要改的数据文件路径（编辑时从树上带过来） */
  datafile?: string
}

export type AlterTablespaceInput = Omit<AlterTablespaceOp, 'op'>

/** 删除表空间 */
export interface DropTablespaceOp {
  op: 'dropTablespace'
  database?: string
  name: string
  /** Oracle 要删干净得带 INCLUDING CONTENTS AND DATAFILES */
  includingContents?: boolean
}

/* ------------------------------------------------ SQL Server 文件组 */

/**
 * SQL Server 的文件组 —— 它是唯一没有"表空间"这一层的关系库，
 * 最接近的对应物是 FILEGROUP：一个逻辑容器，里面放 0..n 个数据文件。
 */
export interface FilegroupInfo {
  name: string
  /** ROWS / FILESTREAM / MEMORY_OPTIMIZED_DATA … */
  type?: string
  /** 是否是 PRIMARY */
  isDefault?: boolean
  /** 只读文件组（有文件的话不能删） */
  isReadOnly?: boolean
  files: DataFileInfo[]
}

export interface DataFileInfo {
  name: string
  /** 物理路径 */
  path?: string
  sizeMB?: number
  /** 自增 MB */
  growthMB?: number
  /** -1 = 不限 */
  maxMB?: number
}

/** 新建文件组 */
export interface CreateFilegroupOp {
  op: 'createFilegroup'
  database: string
  name: string
  /** 顺手加一个数据文件（SQL Server 的文件组不挂文件时不能存表） */
  file?: {
    name: string
    path: string
    sizeMB?: number
    growthMB?: number
    maxMB?: number
  }
  /** 只读文件组（Navicat 文件组页的「只读」）：建完补一句 MODIFY FILEGROUP … READONLY */
  readOnly?: boolean
  /** 设为默认文件组：之后建表不指定文件组就落到这里 */
  isDefault?: boolean
}

export type CreateFilegroupInput = Omit<CreateFilegroupOp, 'op'>

/** 往已有文件组里加数据文件 */
export interface AddFileOp {
  op: 'addFile'
  database: string
  filegroup: string
  name: string
  path: string
  sizeMB?: number
  growthMB?: number
  maxMB?: number
}

export type AddFileInput = Omit<AddFileOp, 'op'>

export type DdlOp =
  | CreateDatabaseOp
  | AlterDatabaseOp
  | CreateUserOp
  | AlterUserOp
  | DropUserOp
  /*
   * Oracle 角色的整页保存（Navicat 角色属性：常规 / 成员属于 / 成员 / 服务器权限 / 权限）。
   * 一页里可能同时有建角色、授角色、授系统权限、授对象权限，所以打包成一个 op，
   * 由主进程拼成一串 GRANT / REVOKE，预览和执行走同一份代码。
   */
  | ({ op: 'oracleRole' } & OracleRoleInput)
  | CreateTablespaceOp
  | AlterTablespaceOp
  | DropTablespaceOp
  | CreateFilegroupOp
  | AddFileOp
  | { op: 'dropFilegroup'; database: string; name: string; /** 由主进程查出来补上：删除文件组前要先 REMOVE FILE */ files?: string[] }
  | { op: 'dropDatabase'; name: string }
  | {
      op: 'createSchema'
      database: string
      name: string
      /** 所有者（PG 系：`AUTHORIZATION "role"`）。留空 = 当前用户 */
      owner?: string
      /** 模式注释：建完再补一条 `COMMENT ON SCHEMA` */
      comment?: string
    }
  | {
      /**
       * 编辑已有模式（改名 / 换所有者 / 改注释）。
       *
       * 三样都是"给什么改什么"：字段为 undefined 就是不碰这一项，
       * 这和建表那套"全量提交最终值"不同 —— 模式只有三个属性，
       * 缺省即不改比"必须传全"更不容易误伤。
       */
      op: 'alterSchema'
      database: string
      /** 改之前叫什么（定位用） */
      name: string
      /** 改了名才传 */
      newName?: string
      owner?: string
      /** 传空串 = 清空注释，undefined = 不动 */
      comment?: string
    }
  | { op: 'dropSchema'; database: string; name: string; cascade?: boolean }
  | {
      op: 'createTable'
      database?: string
      schema: string
      name: string
      columns: ColumnDef[]
      comment?: string
      /** 建表后紧接着创建的附属对象，顺序：索引 → 约束 → 规则 → 触发器 */
      indexes?: TableIndexDef[]
      constraints?: TableConstraintDef[]
      rules?: TableSqlDef[]
      triggers?: TableSqlDef[]
      options?: TableOptionsDef
    }
  | {
      /**
       * 编辑已有的表：附属于它的对象怎么变。
       *
       * 只给"要删的名单"和"要建的清单"，不给改 —— 索引、约束、规则、触发器
       * 都没有原地修改这回事，改了就是另一条语句。界面按名字+定义做对比，
       * 把变化翻译成这两份清单，主进程只负责拼语句。
       */
      op: 'tableObjects'
      database?: string
      schema: string
      name: string
      dropIndexes?: string[]
      dropConstraints?: string[]
      dropRules?: string[]
      dropTriggers?: string[]
      addIndexes?: TableIndexDef[]
      addConstraints?: TableConstraintDef[]
      addRules?: TableSqlDef[]
      addTriggers?: TableSqlDef[]
      /** 表级选项 / 注释的最终值；undefined = 这一项不动 */
      options?: TableOptionsDef
      /** 打开时读到的那份选项：UNLOGGED / 所有者这类"改不改"要跟它比 */
      prevOptions?: TableOptionsDef
      /** 原来那套存储参数（清空时用来点名 RESET，数据库不会自己猜） */
      resetStorage?: string
      comment?: string
    }
  | {
      op: 'dropTable'
      database?: string
      schema: string
      name: string
      relKind?: string
      cascade?: boolean
    }
  | { op: 'truncateTable'; database?: string; schema: string; name: string }
  /**
   * 清空表 —— 和「截断表」是**两件事**，Navicat 的右键菜单里就是并列两项：
   * 清空表发 DELETE（可回滚、会触发触发器），截断表发 TRUNCATE（不可回滚、重置高水位）。
   * 之前只有一个 truncateTable 顶着「清空表」的名字，删错了没法回滚。
   */
  | { op: 'clearTable'; database?: string; schema: string; name: string }
  /**
   * 复制表：结构和数据 / 仅结构。
   *
   * 统一走 CTAS（CREATE TABLE … AS SELECT），这也是 Navicat 生成的那一条。
   * 注意 CTAS 只带列定义和 NOT NULL，索引 / 主键 / 外键 / 注释**不会**跟过去，
   * 各家的 DDL 复制都这样，不是漏写。
   */
  | {
      op: 'copyTable'
      database?: string
      schema: string
      name: string
      /** 新表名（同 schema 内） */
      target: string
      /** true = 结构和数据；false = 仅结构 */
      withData: boolean
    }
  /**
   * 表维护 —— 对齐 Navicat「维护」子菜单里的四项。
   *
   * Oracle 系是表级存储属性：`ENABLE/DISABLE TABLE LOCK`（表锁）、
   * `ENABLE/DISABLE ROW MOVEMENT`（行移动，分区表 shrink 时要用）。
   * 其他库没有对应开关，驱动直接抛「该数据库不支持」。
   */
  | {
      op: 'tableMaintenance'
      database?: string
      schema: string
      name: string
      /** 有值才发对应语句；undefined = 不动 */
      tableLock?: boolean
      rowMovement?: boolean
    }
  | {
      op: 'createView'
      database?: string
      schema: string
      name: string
      query: string
      /**
       * Navicat 视图设计器「高级」页的四项（对齐 Navicat 18 MySQL/MariaDB 实拍）。
       * 都只对 MySQL/MariaDB 有效，其它库忽略。空串 = 不写进 DDL（让服务端用默认）。
       */
      /** ALGORITHM = UNDEFINED / MERGE / TEMPTABLE */
      algorithm?: string
      /** DEFINER = 'user'@'host'，Navicat 让用户手填或下拉选 */
      definer?: string
      /** SQL SECURITY = DEFINER / INVOKER */
      security?: string
      /** WITH [CASCADED | LOCAL] CHECK OPTION（MySQL 与 PG 系都支持） */
      checkOption?: string
      /**
       * PG / 金仓视图「高级」页的两项（对齐 Navicat 18 视图设计器）：
       * 所有者走 `ALTER VIEW … OWNER TO`，安全屏障是视图 reloption
       * （`WITH (security_barrier = true)`，写在 VIEW 名字之后、AS 之前）。
       */
      owner?: string
      securityBarrier?: boolean
      /** 视图注释：PG 系 / Oracle / 达梦走 COMMENT ON VIEW，MySQL / SQL Server 不发 */
      comment?: string
      /** true = CREATE OR REPLACE VIEW（编辑已有视图时用） */
      replace?: boolean
    }
  /**
   * 实体化（物化）视图。
   *
   * 单独一条 op 而不是给 createView 加个开关：PG / Oracle / 达梦都不支持
   * `CREATE OR REPLACE MATERIALIZED VIEW`，改定义只能先 DROP 再 CREATE，
   * 语义和"替换视图"完全不同 —— 混在 createView 里迟早有人把 replace 传进来，
   * 然后收到一句 `syntax error at or near "REPLACE"`。
   */
  | {
      op: 'createMatview'
      database?: string
      schema: string
      name: string
      query: string
      /** true = 编辑已有实体化视图：先 DROP MATERIALIZED VIEW 再建 */
      replace?: boolean
      /**
       * PG / 金仓专属：
       *   · owner      → ALTER MATERIALIZED VIEW … OWNER TO
       *   · tablespace → CREATE … TABLESPACE …（Oracle 的表空间进不了这条语句）
       *   · withData   → 末尾的 WITH DATA / WITH NO DATA，默认 WITH DATA
       */
      owner?: string
      tablespace?: string
      withData?: boolean
      /**
       * Oracle / 达梦专属的刷新策略：
       *   · refresh     = FAST / COMPLETE / FORCE
       *   · refreshMode = ON DEMAND / ON COMMIT
       * 留空 = 不写，让服务端用默认（COMPLETE ON DEMAND）。
       */
      refresh?: string
      refreshMode?: string
      /** 注释：PG / 金仓 / Oracle 走 COMMENT ON MATERIALIZED VIEW */
      comment?: string
    }
  /** 刷新实体化视图（REFRESH MATERIALIZED VIEW）：WITH NO DATA 建出来的空壳要靠它才能查 */
  | {
      op: 'refreshMatview'
      database?: string
      schema: string
      name: string
    }
  | { op: 'alterTable'; database?: string; schema: string; name: string; ops: AlterOp[] }
  /**
   * 改主键 —— 含删除主键（`columns` 为空）。
   *
   * 主键是**表级约束**，不是列的属性：不存在「ALTER COLUMN … PRIMARY KEY」，
   * 只能 `DROP CONSTRAINT` + `ADD PRIMARY KEY`。所以单独一条 op，不和列的
   * modify 混在一起 —— 混在 MODIFY 里 MySQL 直接报错，PG 那边则会顺手把
   * 类型 / NOT NULL / 默认值整列重写一遍，只改主键却动了其它东西。
   */
  | {
      op: 'primaryKey'
      database?: string
      schema: string
      name: string
      /** 新的主键列，按表单里的字段顺序；空数组 = 删掉主键 */
      columns: string[]
      /** 原来是不是主键列。空/缺省 = 原来没有主键，只发 ADD */
      prevColumns?: string[]
      /**
       * 旧主键约束名，只有 PG 系 / 达梦要（它们必须按名字 DROP）。
       * 前端拿不到这个名字，执行 / 预览前由主进程现查一次补上。
       */
      prevName?: string
    }

export interface TableInfo {  schema: string
  name: string
  /** table / view / matview / foreign table …，界面上给不同图标 */
  kind: string
  comment?: string
}

/**
 * 表信息（Navicat 表右键的「数据字典」）。
 *
 * 字段全是"查得到就填、查不到就空"：这些数来自各家的统计视图，
 * 没 ANALYZE 过的表 NUM_ROWS 就是空，不该因此让整个面板报错。
 */
export interface TableStats {
  schema: string
  name: string
  kind: string
  /** 统计行数（Oracle num_rows / PG reltuples / MySQL TABLE_ROWS），未经 ANALYZE 时不准 */
  rows?: number
  /** 占用空间（字节） */
  sizeBytes?: number
  indexCount?: number
  triggerCount?: number
  columnCount?: number
  comment?: string
  /** 存储引擎 / 表空间 */
  engine?: string
  owner?: string
  createdAt?: string
  updatedAt?: string
  /** 最近一次统计时间 */
  analyzedAt?: string
}

/* ------------------------------------------------ 库级对象：表空间 */

/**
 * 表空间里的一个数据文件（达梦 / Oracle 这一系）。
 *
 * 表空间是"库"直属的存储单元：建表时写的 `TABLESPACE x` 决定数据落在哪个
 * 数据文件里，所以它在树上是**库**的子节点，跟"模式"平级，不是模式的子节点。
 */
export interface TablespaceFile {
  path: string
  sizeMB?: number
  autoExtend?: boolean
  /** 自动扩展上限（MB），-1 表示不限制 */
  maxMB?: number
}

export interface TablespaceInfo {
  name: string
  /** V$TABLESPACE.TYPE$ 的转写：SYSTEM / TEMP / NORMAL … */
  type?: string
  sizeMB?: number
  usedMB?: number
  files: TablespaceFile[]
}

/* ------------------------------------------------ 管理器列表（用户 / 角色 / 表空间） */

/**
 * 「用户」列表的一行 —— 对齐 Navicat 用户页的列。
 *
 * admin 对应表头那个"权限管理员"复选框：Oracle 里就是有没有被授予 DBA，
 * 不给这个字段就只能显示一列空白。
 */
export interface UserRow {
  name: string
  admin?: boolean
  userId?: number
  /** OPEN / LOCKED / EXPIRED(GRACE) … 原样给，不翻译 */
  status?: string
  lockDate?: string
  expireDate?: string
  defaultTablespace?: string
  temporaryTablespace?: string
  profile?: string
  created?: string
}

/** 「角色」列表的一行：验证方式就是 Navicat 那一列（NOT IDENTIFIED / PASSWORD …） */
export interface RoleRow {
  name: string
  authentication?: string
  admin?: boolean
}

/** 「表空间」列表的一行：状态 / 类型 / 大小 / 使用率 / 区管理 / 段空间管理 / 日志 */
export interface TablespaceRow {
  name: string
  status?: string
  type?: string
  sizeMB?: number
  usedPct?: number
  extentManagement?: string
  segmentManagement?: string
  logging?: string
}

/* ------------------------------------------------ 序列 / 类型 / 触发器 */

/**
 * 树里"按名字列出来"的非表对象。
 *
 * 前三个（序列 / 类型 / 触发器）有属性页；后四个（同义词 / 包 / 存储过程 / 事件）
 * 目前只做"列出来 + 复制名称"，没有属性页 —— 它们的定义体是整段源码，
 * 走的是 sourceTab 那条路，不是属性表。
 */
export type ObjectKind =
  | 'sequence'
  | 'type'
  | 'trigger'
  | 'synonym'
  | 'package'
  | 'procedure'
  | 'event'

/** 删除非表对象的载荷：函数名和 ObjectKind 不在一个联合里（函数走源码页） */
export interface DropObjectOp {
  database?: string
  schema: string
  name: string
  objectKind: ObjectKind | 'function'
}

/** 要编辑源码的对象：视图 / 函数（这俩的内容是一段 SQL，不是一串属性表） */
export interface SourceTarget {
  /**
   * 定义体本身就是一段可直接编辑的 SQL 的对象。
   *
   * view / function 早就有；package / procedure / event 是后补的：
   * Oracle 的包、MySQL 的存储过程和事件、SQL Server 的存储过程都属于这一类，
   * 它们的定义既拆不成表单，也没有独立的属性页可看。
   */
  objectKind:
    | 'view'
    | 'matview'
    | 'function'
    | 'package'
    | 'procedure'
    | 'event'
    /*
     * 后三个是 Oracle 专用的源码对象：类型、触发器、同义词。
     * 它们的定义同样是整段 SQL（类型 / 触发器在 DBA_SOURCE，同义词在 DBA_SYNONYMS），
     * 原来只有属性表单的入口，而 Oracle 那边表单读不出来 —— 现在一起走这条源码路。
     */
    | 'type'
    | 'trigger'
    | 'synonym'
  database?: string
  schema: string
  name: string
}

export interface SourceBody {
  /** 可直接编辑保存的整段语句 */
  sql: string
  /** 附带说明（有多个重载时提示编辑的是哪一份之类） */
  note?: string
}

/* ------------------------------------------------------------------ 角色 */

/**
 * 一个数据库角色（登录账号）。
 *
 * PG / 金仓里「用户」和「角色」是同一个东西，只是一位带 LOGIN；
 * MySQL 拆成 用户名 + 主机两段，所以多一个 host。
 * 达梦能读到用户清单，但改属性要 DM 自己的一套语法，这里只读。
 */
export interface RoleInfo {
  name: string
  /** MySQL 的 host；PG / 金仓为空 */
  host?: string
  /** PG 的 oid（Role ID 那一列）；拿不到就是空 */
  oid?: number
  canLogin: boolean
  superuser: boolean
  createDb: boolean
  createRole: boolean
  inherit: boolean
  replication: boolean
  bypassRls: boolean
  /** -1 = 不限 */
  connectionLimit: number
  /** 到期时间（ISO 串）；空串 = 永不过期 */
  validUntil?: string
  comment: string
  /** 所属角色：把它当成这些角色的成员 */
  memberOf?: string[]
  /** MySQL 的账号锁定 / 密码过期，别的库恒 false */
  locked?: boolean
  passwordExpired?: boolean
  /** Oracle：DBA_ROLES.AUTHENTICATION_TYPE，通常是 NONE / PASSWORD / GLOBAL */
  authentication?: string
}

/**
 * Oracle 角色明细（Navicat 角色属性后四页要的数据）。
 *
 * Oracle 的角色是"权限的容器"：既能属于别的角色，也能有自己的成员，
 * 这四张表正好对应「成员属于 / 成员 / 服务器权限 / 权限」四页。
 */
export interface RoleDetail {
  name: string
  authentication?: string
  /** 它属于哪些角色（DBA_ROLE_PRIVS.GRANTEE = 本角色） */
  roles: { name: string; admin: boolean; defaultRole: boolean }[]
  /** 谁是它的成员（DBA_ROLE_PRIVS.GRANTED_ROLE = 本角色），用户和角色都能当成员 */
  members: { name: string; admin: boolean }[]
  /** 系统权限 */
  sysPrivs: { name: string; admin: boolean }[]
  /** 对象权限 */
  objPrivs: { owner: string; object: string; privilege: string; grantable: boolean }[]
}

/** 保存 Oracle 角色时提交的差集：给了哪一项就动哪一项 */
export interface OracleRoleInput {
  /** 原角色名（为空 = 新建） */
  original?: string
  name: string
  /** 新建时要不要设口令（IDENTIFIED BY） */
  password?: string
  /** 成员属于：授 / 收 */
  addRoles?: { name: string; admin?: boolean }[]
  dropRoles?: string[]
  /** 成员：授 / 收 */
  addMembers?: { name: string; admin?: boolean }[]
  dropMembers?: string[]
  /** 系统权限 */
  addSysPrivs?: { name: string; admin?: boolean }[]
  dropSysPrivs?: string[]
  /** 对象权限 */
  grantObjPrivs?: { owner: string; object: string; privilege: string; grantable?: boolean }[]
  revokeObjPrivs?: { owner: string; object: string; privilege: string }[]
}

/** 新建 / 修改角色时提交的内容。密码为空表示"不改" */
export interface RoleInput extends RoleInfo {
  password?: string
}

/** 权限面板的一层：库 / 模式 / 表 */
export type RoleGrantKind = 'database' | 'schema' | 'table'

/**
 * 权限面板里的一行：一个对象 + 该角色在它上面已经拥有的权限。
 *
 * 这些值来自 `has_*_privilege`，也就是「实际能不能做」（含从成员角色继承来的）；
 * 直接写在对象 ACL 上的那一份没有单独区分 —— 权限面板是用来快速开关的，
 * 不是用来审计 ACL 原件的。
 */
export interface RoleGrantRow {
  /** 对象名：库名 / 模式名 / 表名 */
  object: string
  /** kind=table 时它属于哪个模式 */
  schema?: string
  /** 已拥有的权限，比如 ['CONNECT','CREATE'] */
  privs: string[]
}

/** 权限面板提交的一处改动：这个对象上要加哪些、要去掉哪些 */
export interface RoleGrantChange {
  kind: RoleGrantKind
  object: string
  schema?: string
  grant: string[]
  revoke: string[]
}

/**
 * 「权限总览」的一行：一个角色 + 它在**某个库**上的库级权限。
 *
 * 和 RoleGrantRow 是同一个数据的两个切面：
 *   - RoleGrantRow：「一个角色 × 多个库 / 模式 / 表」，用来看某人能碰什么；
 *   - 它：「一个库 × 所有角色」，用来看这个库上谁能连、谁能建。
 * 后者就是 Navicat 的 Privilege Manager 那页。
 */
export interface DbRolePrivRow {
  /** 角色名；`PUBLIC` 是伪角色（pg_roles 里没有它，只能从库的 ACL 上读） */
  role: string
  /** 超级用户：库级权限恒有，界面上不给勾，勾了也撤不掉 */
  superuser: boolean
  /** 已拥有的权限，比如 ['CONNECT','TEMPORARY'] */
  privs: string[]
}

/** 「权限总览」提交的一处改动：这个角色在这个库上要加哪些、去掉哪些 */
export interface DbRolePrivChange {
  role: string
  grant: string[]
  revoke: string[]
}

/** 模式（schema）的属性，来源是数据字典；读不到时字段留空 */
export interface SchemaInfo {
  name: string
  /** 所有者（PG 系：`pg_get_userbyid(nspowner)`） */
  owner?: string
  comment?: string
  /** 读取失败的原因（界面据此显示"这里读不到"而不是空白） */
  note?: string
}

/** 序列的完整属性，对着 DBeaver 的 Sequences 属性页一一对应 */
export interface SequenceInfo {
  name: string
  schema: string
  owner?: string
  increment: number
  /** 当前值。取不到（没权限 / 达梦）就是 null，界面显示成空而不是 0 */
  current: number | null
  start: number
  min: number
  max: number
  cache: number
  cycled: boolean
  /** `OWNED BY 表.列` */
  ownedBy?: { table: string; column: string }
  /**
   * 能不能改。缺省 = 能改（PG / 金仓 / 达梦 / MariaDB）。
   * Oracle / SQL Server 的序列能读字典，但改 DDL 的方言没在这套表单里实现，只读展示。
   */
  editable?: boolean
}

/**
 * 自定义类型。
 *
 * 只认三种能改的：枚举、复合、域。PG 还有 range / base type，
 * 改它们的语法各自一套，碰上了只展示不提供编辑（form 里写原名）。
 */
export interface TypeInfo {
  name: string
  schema: string
  /** enum / composite / domain / range / collection（达梦集合类型）/ base */
  form: string
  /** form = enum */
  labels?: string[]
  /** form = composite */
  attribs?: { name: string; type: string }[]
  /** form = domain */
  baseType?: string
  notNull?: boolean
  defaultExpr?: string
  /**
   * 能不能改。缺省 = 能改（PG / 金仓）。
   * 达梦的对象类型只能看：字典表读得全，改语法没在真机上验证过。
   */
  editable?: boolean
}

/** 触发器属性。字段名基本是 SQL 关键字直译，省得来回翻译 */
export interface TriggerInfo {
  name: string
  schema: string
  table: string
  enabled: boolean
  /** BEFORE / AFTER / INSTEAD OF */
  timing: string
  /** ROW / STATEMENT（MySQL 恒为 ROW） */
  level: string
  /** insert / update / delete / truncate，小写 */
  events: string[]
  /** UPDATE OF 后面那串列名 */
  updateColumns?: string[]
  /** WHEN 条件，原文 */
  when?: string
  functionSchema?: string
  functionName?: string
  /** EXECUTE FUNCTION 的参数原文 */
  args?: string
  /**
   * MySQL 的触发器体（BEGIN … END）。
   * PG 系没有这一段 —— 逻辑在函数里，触发器只是"什么时候调它"。
   */
  body?: string
  /** 数据库给的原始定义，编辑器在下方只读展示，方便对照 */
  definition?: string
  /** MySQL 的 DEFINER：重建触发器时要原样带着，否则权限会变 */
  definer?: string
  /** 这类库能不能整条改；false = 只读（只有表单，没保存按钮） */
  editable?: boolean
}

/**
 * 字段属性区几个下拉的候选。
 *
 * 全部来自数据库自己，不在这里维护手写清单：类型名取自 `pg_type` / 数据字典，
 * 几何子类型让 PostGIS 自己认一遍，SRID 取 `spatial_ref_sys`。库里没这一层
 * （MySQL 的 geometry 是光名字、达梦没装空间包）就给空数组，界面退回手输。
 */
export interface ColumnPicks {
  collations: string[]
  /**
   * 当前库的默认排序规则（如 utf8mb4_general_ci）。
   * 系统库（information_schema 等）的表/列字典里没有字符集信息，
   * 界面要靠它兜底，否则列属性区只能显示「跟随表默认（库默认）」这种占位。
   */
  defaultCollation?: string
  /** 用户自定义类型（域 / 枚举 / 复合 / 范围） */
  types: string[]
  /** 可当列类型用的类型名，不带长度参数 */
  columnTypes: string[]
  /** 几何子类型（`POINT` / `MULTIPOLYGON` …），按库里 PostGIS 认的那批来 */
  geomTypes?: string[]
  /**
   * 本库已在用的 SRID（带坐标系名）。只做初始候选 ——
   * `spatial_ref_sys` 有八千多行，全量拉一次要几百 KB，选的时候再按关键字远程搜。
   */
  geomSrids?: GeomSridOption[]
}

/** 坐标系列表的一项。`name` 取 `srtext` 里的第一段名字，取不到就是空串 */
export interface GeomSridOption {
  /** 字符串形式，直接当 `<el-option>` 的 value 用 */
  srid: string
  name: string
}

export interface ColumnInfo extends ColumnMeta {
  defaultValue?: string
  comment?: string
  /**
   * 自增 / 标识列。
   *
   * 必须从数据字典读回来：设计器只认这份快照，读不到就成了"这列没有自增"，
   * 用户随便改一下这一列的注释再保存，AUTO_INCREMENT 就没了 —— 而主键上
   * 少一个自增，下一次插入就会因为主键为空直接失败。
   */
  autoIncrement?: boolean
  /**
   * 空间列的 SRID。
   *
   * PostgreSQL 那块能从 `format_type` 里读出来（`geometry(Point,4527)`），
   * MySQL 不行 —— `column_type` 只有裸的 `point`，SRID 单独放在
   * `information_schema.columns.srs_id`（8.0 才有）。地图要知道这个数，
   * 才能判断要不要 ST_Transform、以及转不了时该不该提示。
   */
  srid?: number
  /** 显式指定的排序规则；空 = 跟类型默认一致（见 ColumnDef.collation） */
  collation?: string
  /** 用户自定义类型名（domain / enum / composite / range） */
  virtualType?: string
  /** 生成列的表达式（MySQL `generation_expression`）；空 = 普通列 */
  generated?: string
  /** 生成列的存储方式：true = STORED */
  generatedStored?: boolean
  /** MySQL 的 BINARY 属性（由 `*_bin` 排序规则推出来） */
  binary?: boolean
  /** Oracle：BYTE / CHAR（ALL_TAB_COLUMNS.CHAR_USED 映射） */
  unit?: string
  /** Oracle：不可见列 */
  invisible?: boolean
}

/**
 * 一列外键指向哪里。
 *
 * 只记「这个值必须来自哪张表的哪一列」，不记约束名 ——
 * 行内编辑只关心去哪找候选值，界面上没人需要知道 `cyfzx_cylxdm_fkey`。
 */
export interface ForeignKeyInfo {
  /** 本表里的列名（跟结果集的列名对齐） */
  column: string
  refSchema: string
  refTable: string
  refColumn: string
}

/**
 * 这个关系（表 / 视图）能不能直接 update。
 *
 * 表当然能。视图得分情况：简单视图（单表、不含聚合 / distinct / 窗口函数）
 * PG 自己就会翻译成对基表的写；复杂视图只能靠 **INSTEAD OF 触发器** 把
 * update 转给基表 —— 这在国内业务库里非常常见（视图配触发器当写入口，
 * 顺带写审计日志或做字段映射），所以不能一刀切"视图只读"。
 */
export interface RelationAccess {
  /** table / view / matview / foreign / …，跟 TableInfo.kind 一个口径 */
  kind: string
  /** 可以直接 update 这个关系 */
  updatable: boolean
  /** 靠 INSTEAD OF 触发器才可写 —— 视图本身不可自动更新 */
  viaTrigger: boolean
}

/**
 * 行内改一个格子的请求。
 *
 * 定位一行的方式有两种：
 * - 有主键：`keyColumns` + `keyValues`，精确且快；
 * - 没有主键（无主键的表、带 INSTEAD OF 触发器的视图）：改用 `matchRow`，
 *   把整行的值都拿去当 where 条件。这时服务端会先数一次匹配行数，超过 1 行就拒绝
 *   —— `update t set c = v where c2 = x` 一旦 c2 不唯一会一次改掉几百行，
 *   而界面只显示改了一格。
 *
 * `column` 可以是主键列：where 用 `keyValues` 里的旧值，新值走 set。
 */
export interface CellUpdate {
  database?: string
  schema: string
  table: string
  /** 主键列；空数组 = 走 matchRow 定位 */
  keyColumns: string[]
  keyValues: Cell[]
  /**
   * 没有主键时用来定位整行的列值（界面看到的那一行）。
   * 服务端会剔掉不可比较的列（json / 二进制 / 几何）再用剩下的拼 where。
   */
  matchRow?: { column: string; value: Cell }[]
  column: string
  value: Cell
  /**
   * 二进制列的新字节（base64），来自「导入文件」。
   *
   * 给了它就**不用 `value`**：主进程按各家的十六进制字面量语法写
   * （PG `decode('..','hex')`、MySQL `x'..'`、达梦 `hextoraw('..')`）。
   * `value` 那边只是给界面看的摘要文字（`0x0a1b…（共 12 字节）`），
   * 既不能当文本写进去，也不能拿它跟原值比"改没改"。
   */
  bin?: string
  /**
   * 这一列的类型（`int8[]` / `text[]` / `numeric` …），只用来判断"值该按数组字面量写"。
   *
   * 界面本来就有列元数据，顺手带下来是一次 IPC 冗余；不给的话主进程得为了
   * 一个类型再查一遍系统表。**可选** —— 缺了按标量处理，行为跟以前完全一样。
   */
  dataType?: string
}

/**
 * 取一格几何的文本。
 *
 * 定位方式与 update / delete 完全一致（有主键按主键，没有就整行乐观锁），
 * 只是不去写，只读那一行那一列 —— 所以直接复用同一套字段名。
 */
export interface GeomValueRequest {
  database?: string
  schema: string
  table: string
  /** 主键列；空数组 = 走 matchRow 整行定位 */
  keyColumns: string[]
  keyValues: Cell[]
  matchRow?: { column: string; value: Cell }[]
  /** 要读的几何列名 */
  column: string
}

export interface GeomValueResult {
  /** 纯 WKT（`ST_AsText`，不带 `SRID=…;` 前缀）；几何本身是 null 时这里也是 null */
  text: string | null
  /** 文本的 UTF-8 字节数，面板上用来解释"为什么这一格要等一下" */
  bytes: number
  /** 花在数据库上的毫秒（不含 IPC 与渲染） */
  ms: number
}

/**
 * 取 / 存某一格的二进制内容。
 *
 * 定位方式与 update / delete 完全一致（有主键按主键，没有就整行乐观锁），
 * 字段名也照抄 —— 界面上"导出文件"其实就是把那一行那一列原样读出来写盘。
 */
export interface ByteValueRequest {
  database?: string
  schema: string
  table: string
  /** 主键列；空数组 = 走 matchRow 整行定位 */
  keyColumns: string[]
  keyValues: Cell[]
  matchRow?: { column: string; value: Cell }[]
  /** 要读的二进制列名 */
  column: string
}

export interface ByteValueResult {
  /** 十六进制（小写，无 `0x` 前缀）；这一格是 NULL 时返回 null */
  hex: string | null
  /** 真实字节数（不是十六进制串的长度） */
  bytes: number
  /** 花在数据库上的毫秒 */
  ms: number
}

/**
 * 新增一行：只带用户真正填过的列。
 *
 * 没填的列**不能**放进 `values` —— 语句里不出现这一列，库才会用默认值、
 * 自增序列、触发器赋值。把整行（未填的写 NULL）都塞进去，自增主键会直接报
 * "null value in column id violates not-null"，列的默认值也会被冲成 NULL。
 */
export interface RowInsert {
  database?: string
  schema: string
  table: string
  /** `bin` 同 CellUpdate：二进制列走它，`value` 只留给界面显示 */
  values: { column: string; value: Cell; bin?: string; dataType?: string }[]
}

/** 删一行：定位方式与 update 完全一致（有主键按主键，没有就整行乐观锁） */
export interface RowDelete {
  database?: string
  schema: string
  table: string
  keyColumns: string[]
  keyValues: Cell[]
  matchRow?: { column: string; value: Cell }[]
}

/** 一次 ✓ 里的全部改动：改格子 / 删行 / 加行，主进程装进同一个事务 */
export interface RowChanges {
  edits?: CellUpdate[]
  inserts?: RowInsert[]
  deletes?: RowDelete[]
}

/** 各类改动实际影响的行数 */
export interface RowChangeResult {
  edited: number
  inserted: number
  deleted: number
}

/* ------------------------------------------------------------ 库级导出 / 导入 */

/**
 * 导出内容：只结构、只数据、还是两样都要。
 *
 * 跟 Navicat「导出数据库」那三个二级项一一对应，不做更多花样 ——
 * 想导得更细（只导某几张表、只要某几列）那是 SQL 编辑器该干的活。
 */
export type DumpMode = 'structure' | 'data' | 'both'

/**
 * 库级导出的两种落盘形态。
 *
 * sql  —— 纯文本，能直接打开看、能改两句、喂给 psql / mysql 客户端也认；
 * dump —— 自己的归档容器（见 modules/archive.ts）：头里带元信息、正文 gzip，
 *         体积小一个量级，且能验出文件被截断 / 传坏。
 * 两份内容语义完全一样，dump 解开还是同一份 SQL。
 */
export type DumpFormat = 'sql' | 'dump'

/** dump 归档头里的元信息。导入前拿来给用户确认"这份是什么" */
export interface DumpArchiveMeta {
  /** 容器版本 */
  v: number
  app: string
  kind: DbKind
  database?: string
  schema: string
  mode: DumpMode
  tables: number
  rows: number
  views: number
  /** 导出时刻，人看的字符串 */
  exportedAt: string
  /** 解压后的字节数，用来校验头与正文是不是一套 */
  sqlBytes?: number
}

export interface DumpRequest {
  /** 导出哪个库；PG 系是连接上绑的库，MySQL 是库名本身 */
  database?: string
  /** 导出哪个模式；MySQL 传库名（它没有独立的模式层） */
  schema: string
  mode: DumpMode
  /** 进度任务的 id：有它才有进度、暂停、取消（由渲染进程生成，见 io-task.ts） */
  taskId?: string
  /** 导出落点（导出前就选好）；给了就不再回传 sql 内容，见 TableIoRequest.savePath */
  savePath?: string
  /** 落盘形态，默认 sql */
  format?: DumpFormat
}

export interface DumpResult {
  /** 整份 .sql 文本（format=dump 时是空串，内容在 base64 里） */
  sql: string
  /** 建议的文件名，形如 `gis_20261116_180500.sql` / `.dump` */
  fileName: string
  tables: number
  rows: number
  views: number
  /** 跳过的对象 / 读不全的部分，界面原样列出来 */
  warnings: string[]
  durationMs: number
  /** format=dump 时的归档内容（base64）。主进程已按 savePath 落盘，这里通常是空串 */
  base64?: string
  format?: DumpFormat
  /** 落盘后的文件字节数（没给 savePath 就没有）。面板上的「传输」一栏用它 */
  bytes?: number
}

/** 用户挑中的脚本文件：dump 已经在主进程解开了，这里一律是能直接执行的 SQL 文本 */
export interface ScriptFile {
  path: string
  content: string
  format: DumpFormat
  /** 只有 format=dump 才有：导自哪个库、什么模式、多少行 */
  meta?: DumpArchiveMeta
}

export interface ImportRequest {
  database?: string
  /** 导入前把 search_path（PG）/ 当前库（MySQL）指到这里 */
  schema: string
  sql: string
  taskId?: string
}

/** 库内查找（Navicat「在数据库中查找」）的载荷 */
export interface FindInDbRequest {
  database?: string
  schema: string
  text: string
  /** 单张表最多带回多少条命中 */
  limit?: number
  /** data=跨字符列搜数据（默认）；structure=搜表名/字段名/注释 */
  mode?: 'data' | 'structure'
}

/** 会话 / 锁监控（Navicat「工具 → 服务器监控」） */
export interface DbMonitorRequest {
  database?: string
  schema: string
  view: 'sessions' | 'locks' | 'kill'
  /** kill 时的会话标识：可能是 pid，也可能是 Oracle 的 'sid,serial#' */
  sid?: string
}

export interface ImportResult {
  /** 脚本里一共有多少条语句 */
  total: number
  executed: number
  /** 失败语句的序号（从 1 开始），没错就是 undefined */
  failedAt?: number
  error?: string
  durationMs: number
}

/* ------------------------------------------------------------- 单表导入 / 导出 */

/** 单表导出 / 导入的作用对象 */
export interface TableIoRequest {
  database?: string
  /** MySQL 传库名（它没有独立的模式层） */
  schema: string
  table: string
  taskId?: string
  /**
   * 导出落到哪个文件。用户在导出**之前**就用 pickSave 选好了，
   * 主进程导出完直接写进去 —— 内容不再回传给渲染进程（几百 MB 走一遍
   * 结构化克隆纯属白烧内存），所以回传里对应的内容字段会是空串。
   * 导入方向不用这个字段。
   */
  savePath?: string
}

export interface TableDumpRequest extends TableIoRequest {
  mode: DumpMode
}

export interface CsvExportResult {
  csv: string
  fileName: string
  rows: number
  columns: number
  warnings: string[]
  /** 落盘后的文件字节数（没给 savePath 就没有） */
  bytes?: number
}

/** 单表 Excel 导出结果：base64 是 xlsx 工作簿字节 */
export interface XlsxExportResult {
  fileName: string
  base64: string
  rows: number
  columns: number
  warnings: string[]
  /** 落盘后的文件字节数（没给 savePath 就没有） */
  bytes?: number
}

export interface ShpExportResult {
  /** zip 的 base64 —— IPC 传二进制容易被 structured clone 改形，统一走 base64 */
  base64: string
  fileName: string
  features: number
  /** 点 / 线 / 面，界面上直接说人话 */
  shapeType: string
  warnings: string[]
  /** 落盘后的 zip 字节数（没给 savePath 就没有） */
  bytes?: number
}

/* --------------------------------------------------- 导入导出的进度 / 控制 */

/**
 * 一条语句（或一步操作）的回执。
 *
 * `key` 是同一行日志的身份：开始执行和跑完各发一次，前端按 key 覆盖成一行。
 * 快的语句两次更新会落在同一个批次里，最后只发"完成"那一条。
 */
export interface IoStmt {
  key: string
  /** 第几条 / 第几行（从 1 开始） */
  index?: number
  total?: number
  /** SQL 原文；过长会被主进程截断（cut = true） */
  sql?: string
  cut?: boolean
  /** 不是 SQL 的一步（导出时的一句话） */
  label?: string
  /** undefined = 还在跑 */
  ok?: boolean
  error?: string
  rows?: number
  ms?: number
}

export interface IoProgress {
  phase?: 'prepare' | 'read' | 'write' | 'finish'
  done?: number
  total?: number
  text?: string
}

export type IoEndResult = 'ok' | 'error' | 'cancelled'
export type IoAction = 'pause' | 'resume' | 'cancel'

/** 主进程 → 渲染进程的进度事件（走 `io:event` 频道） */
export interface IoEvent {
  taskId: string
  kind: 'progress' | 'stmt' | 'end'
  // kind = progress
  phase?: IoProgress['phase']
  done?: number
  total?: number
  text?: string
  // kind = stmt
  items?: IoStmt[]
  // kind = end
  result?: IoEndResult
  message?: string
  durationMs?: number
}

export interface TableImportResult {
  /** 文件里一共有多少行数据（不含表头） */
  total: number
  inserted: number
  /** 失败时停在哪一行（从 1 开始）；没错就是 undefined */
  failedAt?: number
  error?: string
  warnings: string[]
  durationMs: number
}

/* --------------------------------------------------------------- 库结构快照 */

/**
 * 整个库的结构快照，给 SQL 编辑器的表名 / 列名补全用：
 * `schema → 表名 → 列名[]`（列按定义顺序）。
 *
 * 为什么不是 `TableInfo[]` 那种扁平列表：补全要回答的是"这个名字属于哪张表、
 * 有哪些字段"，嵌套结构查一次就是 O(1)，扁平列表每次都得起索引。
 *
 * MySQL 没有 schema 层，这里用库名当第一层，结构保持一致。
 */
export type DbSchema = Record<string, Record<string, string[]>>

/* ------------------------------------------------------------------- 设置项 */

export interface AppInfo {
  version: string
  platform: string
  electron: string
  node: string
  chrome: string
  /** 各驱动的可用情况 —— dmdb 是可选依赖，没装上要能看出来 */
  drivers: { kind: DbKind; available: boolean; version?: string; reason?: string }[]
}

/* ------------------------------------------------------------------ Redis */

/**
 * 树上一个 key 节点要显示的信息。
 *
 * `ttl` 按 Redis 原义：>=0 剩余秒数，-1 永久，-2 key 已不存在。
 */
export interface RedisKeyInfo {
  key: string
  type: string
  ttl: number
}

/**
 * 一次 SCAN 的结果。
 *
 * `cursor` 不是页码，是 Redis 自己维护的游标 —— 只能原样带回去继续扫，
 * 不能自己加减，它内部是哈希表的桶位。
 */
export interface RedisKeyPage {
  keys: RedisKeyInfo[]
  cursor: string
  /** 因为攒够了 limit 而提前停下（不是扫完了） */
  more?: boolean
}

/**
 * Redis 写入载荷。value 统一按 string 传（node-redis 自己会存成字符串），
 * hash/zset 用 rows 传多值；ops 是「在 value 视图里改某一行」时的细粒度动作。
 */
export interface RedisWriteOp {
  db: string
  key: string
  /** string 的值；put 时必填 */
  value?: string
  /** hash 的 field/value、list 的 value、zset 的 member/score，按 type 解释 */
  rows?: Cell[][]
  /** 过期秒数：-1 = 永久（PERSIST），0 = 不改 */
  ttl?: number
  /** 新建时用的类型；不传按 string */
  type?: 'string' | 'hash' | 'list' | 'set' | 'zset'
}

/** 一个 key 展开成表格的样子，结果区直接吃 */
export interface RedisValue {
  key: string
  type: string
  ttl: number
  columns: string[]
  rows: Cell[][]
  /** 元素太多只取了一部分 */
  truncated?: boolean
  /** string 类型的原文，够短才给（太长说明已经截断，改回去会毁数据） */
  text?: string
}

/**
 * 库总览里的一行：一个 key + 它的值**预览**。
 *
 * 刻意只给预览（string 前 160 字符、集合前几个元素）：
 * 一个库动辄几十万 key，每个 hash 都 HGETALL 会把主进程和界面一起拖死。
 * 想看完整值就双击树上的 key，那是另一条路。
 */
export interface RedisKvPreview {
  key: string
  type: string
  value: string
  /** 值没显示全（被截断，或者集合里还有更多元素） */
  truncated?: boolean
}

export interface RedisKvPage {
  rows: RedisKvPreview[]
  /** SCAN 游标，原样带回可接着扫 */
  cursor: string
  /** 还有没扫完的 key（不是扫到底了） */
  more?: boolean
}

/* ------------------------------------------------------------- 扩展（PG 系） */

/**
 * 一个扩展。
 *
 * `version` 是**可安装的默认版本**（PG 的 `default_version`），
 * `installedVersion` 只有已安装的才有值 —— 两个不一样就说明有升级可用。
 */
export interface ExtensionItem {
  name: string
  version: string
  /** 已安装的版本；未安装时为空 */
  installedVersion?: string
  comment?: string
}

/**
 * 扩展管理的全量快照。
 *
 * `supported` 单独给出来，是为了把「这家数据库没有扩展这回事」和
 * 「有，但当前账号读不到目录表」分开 —— 后者要报权限原因，前者只说明不支持。
 */
export interface ExtensionList {
  /** 还没装的 */
  available: ExtensionItem[]
  /** 已经装上的 */
  installed: ExtensionItem[]
  supported: boolean
  reason?: string
}

/* --------------------------------------------------------------- 对外 API */

export interface ThDbApi {
  config: {
    load: () => Promise<AppConfig>
    save: (config: AppConfig) => Promise<void>
    /** 导出不含密码的连接清单，方便团队内共享 */
    exportConfig: () => Promise<string | null>
    importConfig: () => Promise<AppConfig | null>
    path: () => Promise<string>
  }
  theme: {
    set: (theme: 'light' | 'dark') => Promise<void>
  }
  conn: {
    /** 只试连，不留会话。返回服务端版本串 */
    test: (config: ConnectionConfig) => Promise<string>
    open: (config: ConnectionConfig) => Promise<SessionInfo>
    close: (sessionId: string) => Promise<void>
  }
  db: {
    databases: (sessionId: string) => Promise<string[]>
    schemas: (sessionId: string, database?: string) => Promise<string[]>
    /**
     * 库级对象：表空间 / 用户 / 角色。
     *
     * 达梦把这三类和"模式"并列挂在库下面（官方管理工具左树就是这么分的），
     * 不支持的库（PG 没有用户清单这一层、MySQL 的角色是服务端级的）返回空数组，
     * 树上就不长这几个节点。
     */
    tablespaces: (sessionId: string, database?: string) => Promise<TablespaceInfo[]>
    users: (sessionId: string, database?: string) => Promise<string[]>
    /**
     * 用户列表页的整行数据（Navicat「用户」标签页那几列）。
     * 不实现 / 无权限时返回空数组，界面给"读不到"的说明。
     */
    userRows: (sessionId: string, database?: string) => Promise<UserRow[]>
    /** 角色列表页的整行数据（名称 / 验证 / 权限管理员） */
    roleRows: (sessionId: string, database?: string) => Promise<RoleRow[]>
    /** 单个角色明细；不支持的库返回空壳（roles/members/sysPrivs/objPrivs 全空） */
    roleInfo: (sessionId: string, role: string) => Promise<RoleDetail>
    /** 全部系统权限名（服务器权限页的候选） */
    systemPrivileges: (sessionId: string) => Promise<string[]>
    /** 表空间列表页的整行数据（状态 / 类型 / 大小 / 使用率 / 区管理 …） */
    tablespaceRows: (sessionId: string, database?: string) => Promise<TablespaceRow[]>
    /**
     * 角色名。
     *
     * 不叫 `roles` 是因为下面"角色维护"那一组已经占了 `db.roles`（返回 RoleInfo[]，
     * 达梦那份其实列的是 DBA_USERS）—— 名字撞了会让角色维护页拿到一堆字符串。
     */
    roleNames: (sessionId: string, database?: string) => Promise<string[]>
    /** SQL Server 的文件组；其余数据库返回空数组 */
    filegroups: (sessionId: string, database?: string) => Promise<FilegroupInfo[]>
    /** 概要文件名（Oracle / 达梦）；其余数据库返回空数组 */
    profiles: (sessionId: string, database?: string) => Promise<string[]>
    /** 单个用户的属性（编辑用户表单回填；不含口令） */
    userInfo: (
      sessionId: string,
      database: string | undefined,
      name: string,
      host?: string
    ) => Promise<UserInfo>
    tables: (sessionId: string, database: string | undefined, schema: string) => Promise<TableInfo[]>
    columns: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      table: string
    ) => Promise<ColumnInfo[]>
    /**
     * 某个模式下的函数名，给资源树的「函数」分类节点用。
     *
     * 和下面的 `functions` 区别：`functions` 是整库清单（给编辑器补全，
     * 不过滤不分组），这个是按模式收窄、重载去重后的"这个模式下有什么"。
     */
    routines: (
      sessionId: string,
      database: string | undefined,
      schema: string
    ) => Promise<string[]>
    /** 本表的外键列指向哪里，给行内编辑的下拉候选值用。查不到返回空数组 */
    foreignKeys: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      table: string
    ) => Promise<ForeignKeyInfo[]>
    /**
     * 这个关系是不是可写的（表恒可写，视图要看是否可更新 / 有没有 INSTEAD OF 触发器）。
     * 界面据此决定双击能不能进编辑态。
     */
    access: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      table: string
    ) => Promise<RelationAccess>
    /**
     * 行内改一个格子。
     *
     * 按主键定位，视图无主键时按整行定位；影响行数为 0 会抛错，避免"以为改成了"。
     */
    updateCell: (sessionId: string, upd: CellUpdate) => Promise<QueryResult>
    /**
     * 读一格几何的真实文本。
     *
     * 「查看数据」的列表里几何列只有占位，真坐标在这一步才取 ——
     * 一次一行一列，几万点的面也就是一次点击的等待。
     */
    readGeom: (sessionId: string, req: GeomValueRequest) => Promise<GeomValueResult>
    /**
     * 把一格二进制内容存成文件（主进程弹保存框 + 写盘）。
     *
     * 内容不过 IPC：几十 MB 的 blob 转 base64 来回两趟纯属白烧内存，
     * 落盘也在主进程做，失败能第一时间报给用户。
     */
    saveBytes: (
      sessionId: string,
      req: ByteValueRequest,
      defaultName: string
    ) => Promise<{ path: string | null; bytes: number }>
    /**
     * 批量提交行内改动：一个事务里把 N 条 update 一起执行，要么全进、要么全不进。
     *
     * 界面上「点 √ 才写库」走的就是这条 —— 改十个格子只打一次库，
     * 中途撞了约束也不会留下改了一半的数据。
     */
    applyEdits: (sessionId: string, edits: CellUpdate[]) => Promise<{ applied: number }>
    /**
     * 一次 √ 的全部改动：改格子 + 删行 + 加行，同一个事务。
     *
     * 增删改本来就是一个动作的几半：删掉一行再插一行（或者改完主键才发现重了）
     * 必须一起成或一起败，分成几个 IPC 就会留下"改进去一半"的中间态。
     */
    applyChanges: (sessionId: string, changes: RowChanges) => Promise<RowChangeResult>
    /**
     * 把一个库（PG 系是模式，MySQL 是库）导成一份 .sql 文本。
     *
     * 只回文本、不落盘：放哪儿由用户在那个「另存为」对话框里决定，
     * 主进程不替他挑路径，也就不用关心"导到一半写文件失败"的回滚。
     */
    dump: (sessionId: string, req: DumpRequest) => Promise<DumpResult>
    /**
     * 把一份 .sql 脚本里的语句逐条执行。
     *
     * 遇错即停（不是像编辑器那样一路跑到底）：导入到一半撞上语法错，
     * 继续往下跑只会把更多数据带偏，停下来告诉用户第几条错了更有用。
     */
    importSql: (sessionId: string, req: ImportRequest) => Promise<ImportResult>
    /**
     * 导出单张表的 .sql。
     *
     * 和 `dump` 是同一条管线，只是把范围收窄到一张表：库级的序列 / 枚举 / 函数 / 视图
     * 不带（这张表自己拥有的序列除外），因此不会"导一张表顺带把半个模式带走"。
     */
    dumpTable: (sessionId: string, req: TableDumpRequest) => Promise<DumpResult>
    /** 单表导出 CSV：表头 + 数据，几何列按 WKT 文本写，能原样导回来 */
    exportTableCsv: (sessionId: string, req: TableIoRequest) => Promise<CsvExportResult>
    /** 单表导出 Excel（xlsx）：与 CSV 同一套列值规则，数字列在 Excel 里仍是数字 */
    exportTableXlsx: (sessionId: string, req: TableIoRequest) => Promise<XlsxExportResult>
    /** 单表导出 Shapefile（zip 包，内含 shp/shx/dbf/prj/cpg），坐标统一成 WGS84 */
    exportTableShp: (sessionId: string, req: TableIoRequest) => Promise<ShpExportResult>
    /** 单表导入 CSV：整份文件一个事务，第几行出错就整体回滚 */
    importTableCsv: (
      sessionId: string,
      req: TableIoRequest,
      content: string
    ) => Promise<TableImportResult>
    /** 单表导入 Excel：只读第一张工作表，表头对列名，整份文件一个事务 */
    importTableXlsx: (
      sessionId: string,
      req: TableIoRequest,
      base64: string
    ) => Promise<TableImportResult>
    /** 单表导入 Shapefile 压缩包；路径由主进程读，二进制不经过渲染进程 */
    importTableShp: (
      sessionId: string,
      req: TableIoRequest,
      path: string
    ) => Promise<TableImportResult>
    /**
     * 建库表单要用的候选值（所有者 / 模板 / 编码 / 字符集 …）。
     *
     * 和 extensions 一个套路：不支持就返 `supported: false` + 原因，
     * 不抛错 —— 达梦那种"库只能由 dminit 创建"的情况要在界面上讲清楚，
     * 而不是弹一个红条。
     */
    databaseOptions: (sessionId: string) => Promise<DatabaseOptions>
    /**
     * 一个库的当前属性（「编辑数据库」回填）。
     *
     * 驱动没实现或读不到字典时回一份只带 name + note 的壳，不抛错 ——
     * 界面据此显示"这个库读不到属性"，而不是整个标签打不开。
     */
    databaseInfo: (sessionId: string, name: string) => Promise<DatabaseInfo>
    /**
     * 列出可安装 / 已安装的扩展。
     *
     * 只有 PG 系有这个概念；其余数据库返回 `supported: false` 而不是抛错 ——
     * 界面上那是"这里没有这功能"，不是"出错了"。
     */
    extensions: (sessionId: string, database: string | undefined) => Promise<ExtensionList>
    /** 装一个扩展（create extension）。失败原因原样抛给界面 */
    extensionInstall: (
      sessionId: string,
      database: string | undefined,
      name: string
    ) => Promise<void>
    /** 卸一个扩展（drop extension，不 cascade） */
    extensionRemove: (
      sessionId: string,
      database: string | undefined,
      name: string
    ) => Promise<void>
    /** 切换"接下来 SQL 跑在哪个库"，返回 false 表示该库种类不支持 */
    use: (sessionId: string, database: string) => Promise<boolean>
    /**
     * 切换当前模式（PG 的 search_path / 达梦的 set schema）。
     * 返回 false = 这类库没有模式概念（MySQL），界面据此禁用下拉。
     */
    useSchema: (sessionId: string, schema: string) => Promise<boolean>
    current: (sessionId: string) => Promise<string>
    /** 重命名数据库 / 模式 / 表，直接执行 DDL。不支持的组合会抛带说明的错误 */
    rename: (sessionId: string, target: RenameTarget) => Promise<void>
    /** 删除函数 / 过程 / 包 / 事件 / 序列 / 类型 / 触发器 / 同义词 */
    dropObject: (sessionId: string, op: DropObjectOp) => Promise<void>
    /** 结构化 DDL：新建/删除库、模式、表、视图，以及表结构变更 */
    ddl: (sessionId: string, op: DdlOp) => Promise<void>
    /**
     * 只生成 SQL、不执行 —— 给设计器的「SQL 预览」标签页用。
     *
     * 单独走一趟主进程，而不是在前端拼一份"差不多"的语句：预览和真正执行的
     * 必须是同一个函数生成的，否则预览看得好好的、保存时语法错，比不给预览更糟。
     * 生成失败（缺字段、这家库不支持）不抛错，返回 error 让界面就地显示。
     */
    ddlPreview: (sessionId: string, op: DdlOp) => Promise<{ sql: string[]; error?: string }>
    /**
     * 模式的属性（所有者 / 注释），「编辑模式」表单回填用。
     *
     * 读不到的时候不抛错，回一份带 note 的壳 —— 界面显示"这里读不到"，
     * 用户至少还能改名，而不是整个标签打不开。
     */
    schemaInfo: (
      sessionId: string,
      database: string | undefined,
      schema: string
    ) => Promise<SchemaInfo>
    /**
     * 字段属性区几个下拉的候选：排序规则 + 用户自定义类型（域 / 枚举 / 复合 / 范围）
     * + 本库可用的列类型。
     *
     * 两家都没有"查不到的候选"这种说法 —— 读不到就给空数组，界面那边仍然
     * 允许手输，不能因为少个下拉选项就打不开设计器。
     */
    columnPicks: (
      sessionId: string,
      database: string | undefined,
      schema: string
    ) => Promise<ColumnPicks>
    /**
     * 按关键字搜坐标系（`spatial_ref_sys`）。
     *
     * 空串返回本库已在用的那几个；否则按 SRID 前缀 + 坐标系名模糊匹配，
     * `limit` 默认 50 —— 八千多行一次全给界面，el-select 会卡成 PPT。
     */
    geomSrids: (
      sessionId: string,
      database: string | undefined,
      query: string,
      limit?: number
    ) => Promise<GeomSridOption[]>
    /**
     * 表上挂着的索引 / 唯一 / 检查 / 外键 / 排除 / 规则 / 触发器 / 选项。
     * 编辑表结构时回填各个标签页，保存时按名字对比算增删。
     */
    tableObjects: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      table: string
    ) => Promise<TableObjects>
    /**
     * 表信息：行数 / 大小 / 索引数 / 注释 / 时间戳，供「数据字典」面板显示。
     * 查不到统计信息的库返回只有名字的骨架，不抛错。
     */
    tableStats: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      table: string
    ) => Promise<TableStats>
    /**
     * MongoDB：一页文档。
     *
     * 单独一条通道而不是复用 query —— MongoDB 没有 SQL，结果也不是"定列表格"，
     * 塞进 QueryResult 的二维数组只会把字段差异压成一堆空单元格。
     */
    mongoDocuments: (
      sessionId: string,
      database: string,
      collection: string,
      opts?: MongoDocQuery
    ) => Promise<DocPage>
    /** MongoDB：集合上的索引，对应 Navicat 的「索引」标签页 */
    mongoIndexes: (
      sessionId: string,
      database: string,
      collection: string
    ) => Promise<MongoIndexInfo[]>
    /** MongoDB：集合的统计信息（文档数 / 平均对象大小 / 存储大小） */
    mongoStats: (sessionId: string, database: string, collection: string) => Promise<DocStats>
    /** MongoDB：删除集合（索引随之消失） */
    mongoDropCollection: (sessionId: string, database: string, collection: string) => Promise<void>
    /** MongoDB：清空集合，只删文档、保留集合与索引，返回删掉的条数 */
    mongoClearCollection: (
      sessionId: string,
      database: string,
      collection: string
    ) => Promise<number>
    /** MongoDB：system.js 里的函数名（Navicat 树里的「函数」） */
    mongoFunctions: (sessionId: string, database: string) => Promise<string[]>
    /** MongoDB：新增一条文档，返回新文档的 _id（EJSON 文本） */
    mongoInsert: (sessionId: string, op: MongoWriteOp) => Promise<string>
    /** MongoDB：整条替换（保留 _id），返回是否命中 */
    mongoReplace: (sessionId: string, op: MongoWriteOp) => Promise<boolean>
    /** MongoDB：按 _id 批量删除，返回删掉的条数 */
    mongoDelete: (sessionId: string, database: string, collection: string, ids: string[]) => Promise<number>
    /** MongoDB：新建集合 */
    mongoCreateCollection: (sessionId: string, database: string, name: string) => Promise<void>
    /** MongoDB：重命名集合 */
    mongoRenameCollection: (
      sessionId: string,
      database: string,
      from: string,
      to: string
    ) => Promise<void>
    /** MongoDB：复制集合（$out 到新集合） */
    mongoCopyCollection: (
      sessionId: string,
      database: string,
      from: string,
      to: string
    ) => Promise<void>
    /** MongoDB：建索引 */
    mongoCreateIndex: (sessionId: string, op: MongoWriteOp) => Promise<string>
    /** MongoDB：删索引 */
    mongoDropIndex: (sessionId: string, database: string, collection: string, name: string) => Promise<void>
    /**
     * MongoDB：导出集合 / 整库。
     *
     * 和关系库的导出一样，落点在调用前就由用户选好（`req.path`）——
     * 主进程只负责把内容写进去，不往渲染进程回传几十 MB 文本。
     */
    mongoExport: (sessionId: string, req: MongoIoRequest) => Promise<MongoIoResult>
    /** MongoDB：导入集合 / 整库（`truncate` 为真时先清空目标集合） */
    mongoImport: (sessionId: string, req: MongoIoRequest) => Promise<MongoIoResult>
    /** MongoDB：system.js 里某个函数的源码（只读；5.0 起服务端不再执行） */
    mongoFunction: (sessionId: string, database: string, name: string) => Promise<string>
    /** MongoDB：某个库上的账号清单（admin 库能列出全部） */
    mongoUsers: (sessionId: string, database: string) => Promise<MongoUserInfo[]>
    /** MongoDB：新建账号 / 改口令 / 重设角色 */
    mongoSaveUser: (sessionId: string, op: MongoUserOp) => Promise<void>
    /** MongoDB：删除账号 */
    mongoDropUser: (sessionId: string, database: string, name: string) => Promise<void>
    /** MongoDB 集合级权限（自定义角色） */
    mongoCollectionGrants: (sessionId: string, database: string, user: string) => Promise<MongoCollectionGrant[]>
    mongoSaveCollectionGrant: (sessionId: string, database: string, user: string, grant: MongoCollectionGrant) => Promise<string>
    mongoDropCollectionGrant: (sessionId: string, database: string, user: string, grant: MongoCollectionGrant) => Promise<void>
    /**
     * MongoDB：执行聚合管道。
     *
     * 结果复用 DocPage 的形状（文档 + 字段并集），界面上就是同一张文档表；
     * 聚合结果没有稳定的 `_id` 定位，所以 `ids` 恒为空数组，只读不编辑。
     */
    mongoAggregate: (
      sessionId: string,
      database: string,
      collection: string,
      pipeline: string,
      limit?: number
    ) => Promise<DocPage>
    /** MongoDB runCommand（集合 / 库的维护入口） */
    mongoCommand: (sessionId: string, database: string, command: string) => Promise<QueryResult>

    /* -------------------------------------------- Elasticsearch */
    /** ES：探测版本（6/7/8/9 分流用），连接时驱动已存，这里给界面显示 */
    esVersion: (sessionId: string) => Promise<EsVersion>
    /** ES：`_cat/indices` 列表 */
    esIndices: (sessionId: string) => Promise<EsIndexInfo[]>
    /** ES：别名 / 数据流名字（给树单列一类节点） */
    esAliases: (sessionId: string) => Promise<{ aliases: string[]; dataStreams: string[] }>
    /** ES：某个索引的字段映射（拍平成点号路径） */
    esMapping: (sessionId: string, index: string) => Promise<EsFieldInfo[]>
    /** ES：建索引（settings + mappings 都是 JSON 文本） */
    esCreateIndex: (sessionId: string, op: EsIndexOp) => Promise<void>
    /** ES：删索引 */
    esDeleteIndex: (sessionId: string, name: string) => Promise<void>
    /** ES：改映射（给已有索引加字段） */
    esPutMapping: (sessionId: string, op: EsIndexOp) => Promise<void>
    /** ES：读索引 settings（已摊平、去过只读项，可直接回写） */
    esSettings: (sessionId: string, index: string) => Promise<string>
    /** ES：索引当前 mapping 的原始 JSON（改映射用，参数完整，6.x 已剥掉 type 层） */
    esMappings: (sessionId: string, index: string) => Promise<string>
    /** ES：改索引 settings（副本数 / refresh_interval 这类 dynamic 项） */
    esPutSettings: (sessionId: string, op: EsIndexOp) => Promise<void>
    /**
     * ES：把一个字段从所有文档的 `_source` 里移除（不是删 mapping 定义 —— ES 做不到）。
     * 返回被更新的文档数。
     */
    esRemoveField: (sessionId: string, index: string, field: string) => Promise<number>
    /** ES：refresh / flush，让刚写进去的文档立即可查 */
    esRefresh: (sessionId: string, index: string) => Promise<void>
    /** ES：原生 DSL 搜索（hits 表格 + 聚合树） */
    esSearch: (sessionId: string, q: EsQuery) => Promise<EsSearchResult>
    /**
     * ES：按 API 发请求（`_search` 之外的 `_count` / `_update_by_query` /
     * `_delete_by_query` / `_doc`）。返回格式化后的原文 JSON。
     */
    esApi: (sessionId: string, q: EsApiQuery) => Promise<EsApiResult>
    /** ES：新增 / 整条替换文档，返回 _id */
    esPutDoc: (sessionId: string, op: EsDocWrite) => Promise<string>
    /** ES：按 id 读一条文档的原文 */
    esGetDoc: (sessionId: string, index: string, id: string) => Promise<string>
    /** ES：按 id 删文档 */
    esDeleteDoc: (sessionId: string, index: string, id: string) => Promise<void>

    /** 在数据库中查找：跨所有字符列搜文本 */
    findInDatabase: (sessionId: string, req: FindInDbRequest) => Promise<QueryResult>
    /** 会话 / 锁监控：按库类型查系统表 */
    monitor: (sessionId: string, req: DbMonitorRequest) => Promise<QueryResult>
    /** 空间数据增强：GeoJSON 导出 / 几何校验 / 空间索引 / 坐标转换脚本 */
    geojsonExport: (sessionId: string, req: TableIoRequest, savePath?: string) => Promise<{
      fileName: string
      base64: string
      rows: number
      warnings: string[]
    }>
    geomCheck: (sessionId: string, req: TableIoRequest) => Promise<QueryResult>
    geomIndexes: (sessionId: string, req: TableIoRequest) => Promise<QueryResult>
    geomTransformSql: (sessionId: string, req: TableIoRequest, toSrid: number) => Promise<{ statement: string }>
    /**
     * 当前库能用的函数名清单，供 SQL 编辑器自动补全。
     *
     * 从系统表现查（pg_proc / mysql.help_topic / all_objects），不是内置的静态表 ——
     * 函数集跟数据库版本、装了哪些扩展都有关，写死的表迟早过期。
     * 查不到的库返回空数组，不抛错：补全少一半总比整块功能报错强。
     */
    functions: (sessionId: string) => Promise<string[]>
    /**
     * 当前库的表 / 列结构快照，供表名与列名补全。
     *
     * 和 `tables` / `columns` 的区别：那两个是"点开某个节点才查一层"，
     * 这个是**整库一次拉完**，因为补全时必须知道任意表的字段，
     * 没法等用户展开树。所以它只在连上 / 切库时各跑一次，结果缓存复用。
     */
    structure: (sessionId: string) => Promise<DbSchema>
    /**
     * 序列 / 类型 / 触发器清单。
     *
     * 不支持的库返回空数组而不是抛错：MySQL 没有序列和自定义类型，
     * 树上那个分类节点本来就该是"没有东西"，不该是一条红色报错。
     */
    objects: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      kind: ObjectKind
    ) => Promise<string[]>
    sequenceInfo: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      name: string
    ) => Promise<SequenceInfo>
    typeInfo: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      name: string
    ) => Promise<TypeInfo>
    triggerInfo: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      name: string
    ) => Promise<TriggerInfo>
    /**
     * 保存序列。`original` 有值 = 改的是这个名字（改名靠 DROP + CREATE），
     * 没有 = 新建。
     */
    saveSequence: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: SequenceInfo,
      original?: string
    ) => Promise<void>
    saveType: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: TypeInfo,
      original?: string
    ) => Promise<void>
    saveTrigger: (
      sessionId: string,
      database: string | undefined,
      schema: string,
      data: TriggerInfo,
      original?: string
    ) => Promise<void>
    /**
     * 视图 / 函数的源码（双击树上的节点进编辑器）。
     *
     * 返回的是「可以直接编辑保存的整段语句」：视图给 `CREATE OR REPLACE VIEW … AS
     * <select>`，函数给 `pg_get_functiondef` 那一段原文。渲染层不做方言判断。
     */
    objectSource: (sessionId: string, target: SourceTarget) => Promise<SourceBody>
    /** 保存视图 / 函数源码：把编辑器里那段原样发回来执行 */
    saveObjectSource: (sessionId: string, target: SourceTarget, sql: string) => Promise<void>
    /** 序列 / 触发器表单要用的候选：本模式的表名与函数名 */
    objectOptions: (
      sessionId: string,
      database: string | undefined,
      schema: string
    ) => Promise<{ tables: string[]; functions: string[] }>

    /* ---------------------------------------------------------- 角色维护 */
    /** 连接上的全部角色（PG 里就是全部用户）；Redis 抛错 */
    roles: (sessionId: string) => Promise<RoleInfo[]>
    /**
     * 权限面板的一层。
     *
     * PG 的角色权限是「集群级（库）+ 每库级（模式、表）」两层：
     * 库那层任何连接都能查；模式和表必须落到目标库，所以这里要 database。
     */
    roleGrants: (
      sessionId: string,
      role: string,
      kind: RoleGrantKind,
      database?: string,
      schema?: string
    ) => Promise<RoleGrantRow[]>
    /** 新建（original 为空）/ 修改角色 */
    saveRole: (sessionId: string, data: RoleInput, original?: string) => Promise<void>
    dropRole: (sessionId: string, role: string) => Promise<void>
    /** 把权限面板里的改动一次性落库（逐条 GRANT / REVOKE） */
    saveRoleGrants: (
      sessionId: string,
      role: string,
      changes: RoleGrantChange[]
    ) => Promise<void>
    /**
     * 权限总览：一个库上所有角色的库级权限。
     *
     * 与 roleGrants 的 database 层相比，这个一次查完（一条 SQL 用 cross join
     * 展开），不用按角色跑 N 遍；缺的那行 PUBLIC 单独从库的 ACL 上取。
     */
    dbRolePrivileges: (sessionId: string, database: string) => Promise<DbRolePrivRow[]>
    /**
     * 权限总览的保存：一批角色 × 库级权限的增删，整批一个事务。
     *
     * 不做成逐角色调用 saveRoleGrants：勾了十几行再点保存，
     * 中间有一条失败就会留下一半写进去的状态。
     */
    saveDbRolePrivileges: (
      sessionId: string,
      database: string,
      changes: DbRolePrivChange[]
    ) => Promise<void>
  }
  sql: {
    execute: (sessionId: string, sql: string, maxRows?: number) => Promise<ExecuteResult>
    cancel: (sessionId: string) => Promise<boolean>
  }
  /**
   * Redis 专属通道。
   *
   * 不塞进 `db.*` 是因为语义差太远：那边全是"库 / 模式 / 表 / 列"，
   * Redis 只有 key。混在一起以后每加一个功能都得先判断"这个 kind 支持吗"。
   */
  redis: {
    /** 扫一批 key（SCAN，不会阻塞实例）。cursor 原样带回来继续扫 */
    keys: (
      sessionId: string,
      db: string,
      cursor?: string,
      pattern?: string,
      limit?: number
    ) => Promise<RedisKeyPage>
    /** 把一个 key 摊平成表格 */
    value: (sessionId: string, db: string, key: string) => Promise<RedisValue>
    /** 整个库的 key → 值预览（双击树上的库用这个） */
    kv: (
      sessionId: string,
      db: string,
      cursor?: string,
      pattern?: string,
      limit?: number
    ) => Promise<RedisKvPage>
    /** 删 key，返回真正删掉的个数 */
    del: (sessionId: string, db: string, keys: string[]) => Promise<number>
    /** 写 key / 覆盖复杂类型的值 / 改 TTL */
    put: (sessionId: string, op: RedisWriteOp) => Promise<void>
    /** 改名；目标已存在会报错，不会覆盖 */
    rename: (sessionId: string, db: string, from: string, to: string) => Promise<void>
    /** 单独改 TTL，-1 表示永久 */
    expire: (sessionId: string, db: string, key: string, seconds: number) => Promise<void>
  }
  app: {
    info: () => Promise<AppInfo>
    /** 首屏画完了 —— 主进程等到这个信号才显示窗口，避免"先一块底色、再冒出界面" */
    painted: () => void
  }
  /** 检查更新：拉取 latest.json、下载校验、拉起安装程序 */
  update: {
    check: (feed: string) => Promise<UpdateCheckResult>
    /** null = 用户取消下载，不是错误 */
    download: (asset: UpdateAsset) => Promise<{ path: string } | null>
    cancel: () => void
    install: (filePath: string) => Promise<string>
    onProgress: (cb: (p: UpdateProgress) => void) => () => void
  }
  /**
   * 导入 / 导出的任务通道。
   *
   * 事件是单向推送（io:event），控制是反向调用（io:control）。
   * 返回的退订函数用来在面板卸载时摘掉监听。
   */
  io: {
    control: (taskId: string, action: IoAction) => Promise<boolean>
    onEvent: (cb: (ev: IoEvent) => void) => () => void
  }
  dialog: {
    /**
     * 只弹「另存为」，拿路径**不写盘**。
     *
     * 导出现拆成两步：先定路径、再导数据。一次几万行 / 几百张表的导出，跑完
     * 才弹框的话，用户要是随手点了取消，前面几分钟就白跑了；而且大导出跑完
     * 人往往已经走开，框弹在后面还容易以为是卡住。
     */
    pickSave: (
      title: string,
      defaultName: string,
      filterName: string,
      ext: string
    ) => Promise<string | null>
    /** 把结果集存成 CSV，返回落盘路径（用户取消返回 null） */
    saveCsv: (defaultName: string, content: string) => Promise<string | null>
    /**
     * 挑一个文件按字节读进来（二进制列「导入文件」用）。
     *
     * 返回 base64 而不是文本：图片 / 压缩包 / PDF 走一遍 UTF-8 解码就废了。
     * 上限 32 MB —— 再大的东西应该用专门的上传工具，而不是塞进一格 blob。
     */
    openBinary: () => Promise<{ path: string; name: string; size: number; base64: string } | null>
    /** 把一段 base64 存成文件（导入后想"另存一份"时用），返回落盘路径 */
    saveBinary: (defaultName: string, base64: string) => Promise<string | null>
    /**
     * 挑一个脚本读进来（用户取消返回 null）。
     *
     * allowDump 为真时，选择框里也能挑 .dump：主进程按文件头自动识别、解压成 SQL，
     * 调用方拿到的一律是能直接执行的文本，格式差异不透出去。
     * 单表导入传 false —— 一份整库归档塞进一张表没有意义。
     */
    openScript: (allowDump?: boolean) => Promise<ScriptFile | null>
    /** 选一个要导入的 CSV，直接带回文本内容（编码问题在主进程里处理） */
    openCsv: () => Promise<{ path: string; content: string } | null>
    /** 选一个要导入的 Excel，带回 base64（xlsx 是二进制 zip，不能当文本读） */
    openXlsx: () => Promise<{ path: string; base64: string } | null>
    /** 选一个 Shapefile 压缩包：只回路径，几百 MB 的包不适合塞进 IPC */
    openShp: () => Promise<{ path: string } | null>
    /**
     * 通用「选一个文件、只要路径」。连接配置里 SSL 证书 / 密钥、初始查询脚本
     * 那些「...」按钮用。只读路径，不读文件内容。
     */
    pickFile: (title: string, filterName?: string, ext?: string) => Promise<string | null>
    /** 在系统文件管理器里定位到某个文件 */
    reveal: (path: string) => Promise<void>
  }
  clipboard: {
    write: (text: string) => Promise<void>
    /**
     * 读剪贴板纯文本。
     *
     * 为什么也得走主进程：应用是 file:// 加载的，不算安全上下文，
     * `navigator.clipboard.readText()` 会被 Chromium 直接拒掉（写也一样）。
     * 主进程的 `clipboard` 模块没有这个限制。
     */
    read: () => Promise<string>
  }
}

declare global {
  interface Window {
    api: ThDbApi
  }
}

/* -------------------------------------------------- SQL 代码段 / 执行历史 */

/**
 * 一条可复用的 SQL 代码段。
 *
 * 和 SavedQuery 的区别：SavedQuery 挂在连接 / 库 / 模式底下，是"某个库上的查询"；
 * 代码段是纯文本工具，不挑连接 —— 写脚本时先存、以后换台机器接着用。
 */
export interface SqlSnippet {
  id: string
  name: string
  /** 自由分组名，空值按「未分组」处理（不另建 group 表，用户想怎么分就怎么分） */
  group: string
  sql: string
  /** 可选助记键，纯展示用，不绑定全局快捷键 —— 后者会和编辑器的按键冲突 */
  shortcut?: string
  updatedAt: number
}

/**
 * 一次用户主动执行 SQL 的记录。
 *
 * 只记编辑器里点「执行」/ 按 Ctrl+Enter 的那一次；EXPLAIN、表维护、导入导出
 * 这些内部 SQL 不算。历史的作用是"回看当时跑了什么、把 SQL 再捞回来"，
 * 所以按时间倒序存，超过 200 条丢最旧的一条。
 */
export interface QueryHistoryItem {
  id: string
  sql: string
  /** 发起执行时标签挂的连接；连接后来被删了也要能显示名字，所以存快照 */
  connId: string
  connName: string
  dbKind: DbKind
  database?: string
  schema?: string
  /** 开始时刻（毫秒时间戳），列表按它倒序显示 */
  startedAt: number
  durationMs: number
  success: boolean
  /** 返回行数（有结果集时） */
  rowCount?: number
  /** 影响行数（INSERT / UPDATE / DELETE 时） */
  affectedRows?: number
  error?: string
}
