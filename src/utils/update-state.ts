import { reactive } from 'vue'
import { DEFAULT_UPDATE_FEED } from '../../electron/types'
import type { UpdateAsset, UpdateCheckResult, UpdateProgress } from '../../electron/types'

/**
 * 检查更新的界面状态。
 *
 * 放在模块级而不是组件里：关于弹窗的按钮要显示"有新版本"红点，状态栏要显示
 * 后台下载进度，更新弹窗要显示完整结果 —— 三处必须看同一份数据。
 * 这点状态不值得单开一个 Pinia store。
 */

/** 把 Electron 的调用壳剥掉：`Error invoking remote method 'update:check': Error: xxx` → `xxx` */
function cleanError(err: unknown): string {
  return String(err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

/** IPC 传参不能带 Vue 的响应式 Proxy，先摊成普通对象 */
function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

/**
 * 字节数 → 人类可读。**永远带单位**。
 *
 * 之前有个 `withUnit=false` 的开关，用于"省掉重复单位"，结果界面上出现
 * "561 / 89.0" 这种既不知道量级也不知道单位的写法。单位是这几个数字唯一的
 * 意义来源，没有正当的省略场景，索性去掉这个参数。
 */
export function formatSize(n: number): string {
  if (!n || n < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  const text = i === 0 ? String(Math.round(v)) : v.toFixed(v >= 100 ? 0 : 1)
  return `${text} ${units[i]}`
}

export function formatSpeed(bytesPerSec: number): string {
  return bytesPerSec > 0 ? `${formatSize(bytesPerSec)}/s` : '—'
}

/** 给界面看的"当前更新源"文案：具体走哪条要等 result.feed 回来才知道 */
export function feedLabel(custom: string | undefined | null): string {
  const c = (custom || '').trim()
  return c || DEFAULT_UPDATE_FEED
}

export const updateState = reactive({
  checking: false,
  /** 最近一次检查结果；null = 还没查过 */
  result: null as UpdateCheckResult | null,
  downloading: false,
  /** 下载在后台继续：关掉弹窗不中断，下完只提示、不自动安装 */
  background: false,
  installing: false,
  /** 安装程序已起来：应用退出前那一秒禁用按钮，防止连点起两个安装进程 */
  launched: false,
  progress: { transferred: 0, total: 0, percent: 0, speed: 0 } as UpdateProgress,
  filePath: '',
  message: '',
  error: ''
})

function resetProgressOnly(): void {
  updateState.progress = { transferred: 0, total: 0, percent: 0, speed: 0 }
  updateState.filePath = ''
  updateState.message = ''
}

export function resetDownload(): void {
  updateState.downloading = false
  updateState.background = false
  updateState.installing = false
  updateState.launched = false
  resetProgressOnly()
  updateState.error = ''
}

/**
 * 一次检查。`force` 只在用户明确点「重新检查」时传 true ——
 * 正在后台下载或包已下好时重查会丢掉进度和 filePath，等于逼用户再下一遍。
 */
export async function runCheck(feed: string, force = false): Promise<UpdateCheckResult | null> {
  if (updateState.checking) return updateState.result
  if (!force && (updateState.downloading || updateState.filePath)) return updateState.result
  updateState.checking = true
  updateState.error = ''
  updateState.message = ''
  resetDownload()
  try {
    updateState.result = await window.api.update.check((feed || '').trim())
  } catch (err) {
    updateState.result = { current: '', hasUpdate: false, error: cleanError(err) }
  } finally {
    updateState.checking = false
  }
  return updateState.result
}

/** 下载当前平台那个包。返回本地路径；null = 取消或失败（原因写进 error） */
export async function runDownload(background = false): Promise<string | null> {
  const asset = updateState.result?.asset as UpdateAsset | undefined
  if (!asset || updateState.downloading) return null
  updateState.downloading = true
  updateState.background = background
  updateState.error = ''
  resetProgressOnly()
  const off = window.api.update.onProgress((p) => {
    updateState.progress = p
  })
  try {
    const res = await window.api.update.download(plain(asset))
    if (!res) return null
    updateState.filePath = res.path
    return res.path
  } catch (err) {
    updateState.error = cleanError(err)
    return null
  } finally {
    off()
    updateState.downloading = false
  }
}

/** 启动安装程序（包已下好时单独调用） */
export async function runInstall(): Promise<void> {
  if (!updateState.filePath || updateState.installing || updateState.launched) return
  updateState.installing = true
  updateState.error = ''
  // 渲染层拿不到 process.platform，也不为它单开 IPC —— install 返回的话会讲清楚各平台怎么做
  updateState.message = '正在启动安装程序…'
  try {
    updateState.message = await window.api.update.install(updateState.filePath)
    updateState.launched = true
  } catch (err) {
    updateState.error = cleanError(err)
  } finally {
    updateState.installing = false
  }
}

/** 一键升级：下载 → 校验 → 拉起安装程序 */
export async function runUpgrade(): Promise<void> {
  const path = updateState.filePath || (await runDownload(false))
  if (!path) return
  // 下载途中被转后台：不能在用户没看着的时候让应用自己退出
  if (updateState.background) return
  await runInstall()
}

export async function runBackgroundDownload(): Promise<boolean> {
  if (updateState.filePath) return true
  return !!(await runDownload(true))
}

/** 把正在进行的下载转入后台：不取消、不重下，只是不再自动安装 */
export function toBackground(): void {
  if (!updateState.downloading) return
  updateState.background = true
  updateState.message = '已转入后台下载，关掉这个窗口也会继续'
}

export function cancelDownload(): void {
  window.api.update.cancel()
}
