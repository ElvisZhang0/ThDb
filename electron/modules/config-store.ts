import { app, safeStorage } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AppConfig, ConnectionConfig, QueryHistoryItem } from '../types'

/**
 * 执行历史最多留多少条。
 *
 * 这不是"设大点更好"的东西：每次执行都会整份配置重写一遍，历史攒到几千条时
 * 一次查询就要序列化几 MB 的 JSON，而它唯一的作用是回看最近跑过的 SQL。
 * 200 条够翻一阵子，代价恒定。
 */
const MAX_QUERY_HISTORY = 200

const DEFAULT_CONFIG: AppConfig = {
  connections: [],
  settings: {
    theme: 'dark',
    fontSize: 13,
    runOnEnter: false,
    // 空串代表"用户还没填过"，第一次选天地图底图时会弹框要
    tdtKey: '',
    snippets: [],
    queryHistory: []
  }
}

/**
 * 已经从设置里拿掉的项。
 *
 * 老配置文件里还留着 `maxRows` / `mapLimit`，加载时剔掉、保存时不再写回 ——
 * 否则这两个键会跟着配置一直漂下去，将来有人再读到会以为还有这个开关。
 *
 * `closeToTray` 是中途出现过又撤掉的开关（关窗收托盘改成固定行为）。已经存成
 * `false` 的配置必须剔掉，否则用户手改配置文件关掉它也不会生效，反而更难排查。
 */
const RETIRED_SETTINGS = ['maxRows', 'mapLimit', 'closeToTray'] as const

/**
 * 配置文件落在 userData 目录，不跟随安装目录，卸载重装不丢。
 *
 * 密码用 Electron safeStorage 加密（Windows 走 DPAPI，macOS 走 Keychain，Linux 走
 * libsecret/kwallet）后 base64 存盘，磁盘上看不到明文。safeStorage 不可用时
 * （Linux 无 keyring 是常见情况）退化成 `raw:` 前缀的明文 —— 并在日志里留痕，
 * 界面上不提示，因为绝大多数用户也没别的选择。
 */
export class ConfigStore {
  private filePath: string
  private cache: AppConfig | null = null

  constructor() {
    this.filePath = path.join(app.getPath('userData'), 'thbd-config.json')
  }

  get path(): string {
    return this.filePath
  }

  /** 剔掉已经从设置里拿掉的键（老配置文件会带过来），见 RETIRED_SETTINGS */
  private pruneSettings(settings: AppConfig['settings']): AppConfig['settings'] {
    const out: Record<string, unknown> = { ...settings }
    for (const k of RETIRED_SETTINGS) delete out[k]
    // 剥完还是同一个 settings 对象，只是少了那几个键 —— 断言不可避，键名是常量
    return out as unknown as AppConfig['settings']
  }

  private encrypt(plain?: string): string | undefined {
    if (!plain) return undefined
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return 'enc:' + safeStorage.encryptString(plain).toString('base64')
      }
    } catch {
      /* Linux 无 keyring：降级 */
    }
    console.warn('[config] safeStorage 不可用，密码将以明文保存')
    return 'raw:' + plain
  }

  private decrypt(stored?: string): string | undefined {
    if (!stored) return undefined
    if (stored.startsWith('enc:')) {
      try {
        return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'))
      } catch {
        // 换了机器 / 换了用户账户，DPAPI 解不开旧密文 —— 当没存过密码处理，
        // 让用户重新输一次，比抛错好
        console.warn('[config] 密码解密失败，需要重新输入')
        return undefined
      }
    }
    if (stored.startsWith('raw:')) return stored.slice(4)
    return stored
  }

  load(): AppConfig {
    if (this.cache) return this.cache
    let config: AppConfig = structuredClone(DEFAULT_CONFIG)
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as AppConfig
        config = {
          connections: Array.isArray(raw.connections) ? raw.connections : [],
          settings: this.pruneSettings({ ...DEFAULT_CONFIG.settings, ...(raw.settings ?? {}) })
        }
      }
    } catch (err) {
      console.error('[config] 读取失败，回退默认配置', err)
      // 坏文件备份一份，别直接覆盖掉用户数据
      try {
        fs.copyFileSync(this.filePath, this.filePath + '.broken')
      } catch {
        /* ignore */
      }
    }
    // 渲染层写历史时会裁到 200 条，但配置也可能被手工改过 / 从旧版本带过来。
    // 在入口再兜一次底，保证不管怎么来的数据都不会无限涨下去。
    if (config.settings.queryHistory?.length) {
      const h = config.settings.queryHistory as QueryHistoryItem[]
      config.settings.queryHistory = h.slice(0, MAX_QUERY_HISTORY)
    }
    config.connections = config.connections.map((c) => {
      // 分组功能已经删了，老配置里那条 groupId 顺手清掉 ——
      // 留着的话每次存盘又会写回去，成了一个永远清不掉的孤儿字段
      const { groupId: _legacy, ...rest } = c as ConnectionConfig & { groupId?: string }
      // HTTP 页的「验证 / 代理」各有自己的密码，跟主密码 / SSH 密码一样加密落盘、
      // 读到内存再解密。老配置没有 http 字段时保持原样。
      const http = rest.http
        ? {
            ...rest.http,
            auth: { ...rest.http.auth, password: this.decrypt(rest.http.auth?.password) },
            proxy: { ...rest.http.proxy, password: this.decrypt(rest.http.proxy?.password) }
          }
        : undefined
      return {
        ...rest,
        password: this.decrypt(rest.password),
        // MySQL SSL 页的「指定密码」也是口令，跟随主 Save password 解密
        sslPassword: this.decrypt(rest.sslPassword),
        ...(http ? { http } : {})
      }
    })
    this.cache = config
    return config
  }

  save(config: AppConfig): void {
    // 落盘再裁一次：调用方（渲染进程）万一漏裁，磁盘上也不会攒出一条无限长的数组
    const settings: AppConfig['settings'] = config.settings.queryHistory?.length
      ? {
          ...config.settings,
          queryHistory: config.settings.queryHistory.slice(0, MAX_QUERY_HISTORY)
        }
      : config.settings
    const toDisk: AppConfig = {
      connections: config.connections.map((c: ConnectionConfig) => {
        // Navicat 的「Save password」：取消勾选时不把口令写到磁盘，
        // 下次打开连接要重新输。老连接没这个字段，按 true（照旧保存）处理。
        const keepPwd = c.savePassword !== false
        const ssh = c.ssh
          ? {
              ...c.ssh,
              // SSH 页也有自己的 Save password；没勾就只留内存、不落盘
              password: c.ssh.savePassword === false ? undefined : this.encrypt(c.ssh.password)
            }
          : undefined
        // HTTP 页「验证 / 代理」的密码各按自己的 Save password 决定落不落盘
        const http = c.http
          ? {
              ...c.http,
              auth: {
                ...c.http.auth,
                password:
                  c.http.auth.savePassword === false ? undefined : this.encrypt(c.http.auth.password)
              },
              proxy: {
                ...c.http.proxy,
                password:
                  c.http.proxy.savePassword === false ? undefined : this.encrypt(c.http.proxy.password)
              }
            }
          : undefined
        return {
          ...c,
          password: keepPwd ? this.encrypt(c.password) : undefined,
          sslPassword: keepPwd ? this.encrypt(c.sslPassword) : undefined,
          ...(ssh ? { ssh } : {}),
          ...(http ? { http } : {})
        }
      }),
      settings: this.pruneSettings(settings)
    }
    // 先写临时文件再 rename：写一半断电的话，配置文件不会变成半截 JSON
    const tmp = this.filePath + '.tmp'
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(toDisk, null, 2), 'utf-8')
    fs.renameSync(tmp, this.filePath)
    this.cache = config
  }

  /** 导出为不含密码的明文 JSON，方便在团队内共享连接信息 */
  exportSanitized(): string {
    const config = this.load()
    return JSON.stringify(
      {
        ...config,
        // 天地图 Key 跟域名白名单绑定，换个环境基本没用；顺带也别把别人的凭证发出去
        settings: { ...config.settings, tdtKey: '' },
        connections: config.connections.map((c) => ({
          ...c,
          password: undefined,
          sslPassword: undefined,
          ssh: c.ssh ? { ...c.ssh, password: undefined } : undefined,
          http: c.http
            ? {
                ...c.http,
                auth: { ...c.http.auth, password: undefined },
                proxy: { ...c.http.proxy, password: undefined }
              }
            : undefined
        }))
      },
      null,
      2
    )
  }
}
