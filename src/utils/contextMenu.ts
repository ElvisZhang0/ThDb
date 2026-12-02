import { reactive } from 'vue'

/**
 * 全应用统一的右键菜单。
 *
 * ── 为什么要有一套全局的 ──────────────────────────────────────────
 * Electron 不带原生右键菜单（Chromium 的默认菜单被拿掉了），所以任何地方
 * 想右键都得自己画。之前结果表、SQL 编辑器、资源树各画过一份，结果同一张
 * 界面上三套菜单的间距、圆角、字号都不一样，而且**输入框里连复制粘贴都没有**
 * —— 那是全应用最常用的一组右键动作。
 *
 * 现在收成一份：谁需要右键菜单就往这里 push 一组条目（openContextMenu），
 * 没人接管的右键由本模块给出默认项（buildDefaultMenu）：
 *   · 可编辑（input / textarea / contenteditable）→ 剪切 / 复制 / 粘贴 / 全选
 *   · 可查看（.selectable、[data-ctx-text] 或已有选区）→ 复制 / 全选
 * 其余地方（工具栏、空白背景）不出菜单 —— 弹一个全是灰项的菜单比没有更烦人。
 */

export interface MenuItem {
  label: string
  /** 右键时追加在文字右边的浅色说明（「未选中」「整页」这类），不参与点击 */
  hint?: string
  danger?: boolean
  disabled?: boolean
  action: () => void | Promise<void>
}

export interface MenuSeparator {
  separator: true
}

export type MenuEntry = MenuItem | MenuSeparator

export function isSeparator(e: MenuEntry): e is MenuSeparator {
  return (e as MenuSeparator).separator === true
}

/**
 * 全局唯一的一份菜单状态。
 *
 * `seq` 每次打开都 +1：菜单可能连续两次出现在同一个坐标（右键到同一个格子上），
 * 只盯着 x / y 的 watch 不会触发，于是菜单位置和内容都不刷新。用序号当 key 最省事。
 */
export const ctxMenu = reactive({
  open: false,
  x: 0,
  y: 0,
  seq: 0,
  items: [] as MenuEntry[]
})

/**
 * 打开菜单。
 *
 * 注意这里会 `preventDefault`（挡掉后续的默认行为），但**不** `stopPropagation`：
 * 调用方大多在冒泡阶段收到 contextmenu，若在这里掐断，资源树 / 编辑器那些
 * 「右键别处就把自己的菜单关掉」的捕获监听反而收不到，会出现两个菜单同时挂着。
 */
export function openContextMenu(e: MouseEvent, items: MenuEntry[]): void {
  const list = items.filter(Boolean)
  if (!list.length) return
  e.preventDefault()
  handledEvent = e
  ctxMenu.items = list
  ctxMenu.x = e.clientX
  ctxMenu.y = e.clientY
  ctxMenu.seq += 1
  ctxMenu.open = true
}

/**
 * 这个事件是不是已经被某个组件接管了。
 *
 * 为什么不能只看 `e.defaultPrevented`：`preventDefault()` 对不可取消的事件
 * （`cancelable: false`，脚本合成的、部分触摸板 / 辅助工具发出来的）是空操作，
 * 标记永远落不下去，于是组件自己的菜单会被默认菜单盖掉。拿事件对象本身做标记，
 * 与可取消性无关，稳。
 */
let handledEvent: MouseEvent | null = null

export function wasHandled(e: MouseEvent): boolean {
  return handledEvent === e
}

export function closeContextMenu(): void {
  ctxMenu.open = false
}

/* ------------------------------------------------------------------ 剪贴板 */

/**
 * 复制：走主进程。
 *
 * `document.execCommand('copy')` 也能用，但它依赖"当前有 DOM 选区"——
 * 表格里的复制是拿数据拼出来的字符串，跟页面选区没关系。
 */
export async function copyText(text: string): Promise<void> {
  if (!text) return
  await window.api.clipboard.write(text)
}

export async function readClipboard(): Promise<string> {
  try {
    return (await window.api.clipboard.read()) ?? ''
  } catch {
    // 剪贴板里放的是图片 / 富文本时 read 可能抛，退化成"没东西可粘"就好
    return ''
  }
}

/** 页面上真正被选中的那一段（可能为空串） */
export function selectedText(): string {
  return window.getSelection()?.toString() ?? ''
}

/* -------------------------------------------------------------- 输入控件 */

/** input / textarea 里哪些 type 才有"一段文本"可言：checkbox、file、color 上没有复制粘贴 */
const TEXT_TYPES = new Set([
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
  'date',
  'datetime-local',
  'month',
  'time',
  'week'
])

export function isTextControl(el: unknown): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLInputElement) return TEXT_TYPES.has(el.type.toLowerCase())
  return false
}

/**
 * 往上找到真正承载编辑的那一层：
 * input / textarea 就是它自己；contenteditable 区域是最近的那个宿主
 * （富文本、CodeMirror 这类内容都落在这个分支）。
 */
export function editableHost(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null
  if (isTextControl(target)) return target
  const ce = target.closest('[contenteditable="true"], [contenteditable=""]')
  return ce instanceof HTMLElement ? ce : null
}

/** 控件里选中的那一段；普通元素上则取页面选区 */
export function selectionIn(el: HTMLElement): string {
  if (isTextControl(el)) {
    const s = el.selectionStart ?? 0
    const e = el.selectionEnd ?? s
    return el.value.slice(s, e)
  }
  return selectedText()
}

/**
 * 粘贴。
 *
 * 不用 `document.execCommand('paste')`：那条路要 clipboard-read 权限，
 * Chromium 在 file:// 下直接返回 false，等于点了没反应。
 * 所以读主进程的剪贴板，再自己往控件里塞。
 *
 * 塞的方式按控件分两种：
 * - input / textarea 用 `setRangeText`，替换当前选区、光标落在末尾，和系统粘贴一致；
 *   它**不派发** input 事件，Vue 的 v-model 收不到，所以手动补一个。
 * - contenteditable 用 `execCommand('insertText')`，好处是走浏览器自己的编辑命令，
 *   撤销栈还能用 Ctrl+Z 退回去。
 */
export async function pasteInto(el: HTMLElement): Promise<void> {
  const text = await readClipboard()
  if (!text) return
  el.focus()

  if (isTextControl(el)) {
    const start = el.selectionStart ?? el.value.length
    const end = el.selectionEnd ?? start
    el.setRangeText(text, start, end, 'end')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return
  }
  document.execCommand('insertText', false, text)
}

/** 剪切：先复制，再把选区删掉 */
export async function cutFrom(el: HTMLElement): Promise<void> {
  const text = selectionIn(el)
  if (!text) return
  await copyText(text)

  if (isTextControl(el)) {
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? start
    el.setRangeText('', start, end, 'end')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return
  }
  document.execCommand('delete')
}

/** 全选：控件用原生 select()，普通元素用一条覆盖它内容的 Range */
export function selectAllIn(el: HTMLElement): void {
  if (isTextControl(el)) {
    el.focus()
    el.select()
    return
  }
  const range = document.createRange()
  range.selectNodeContents(el)
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

/* ------------------------------------------------------------ 默认菜单 */

/**
 * 可编辑区域的菜单。
 *
 * 「粘贴」不看剪贴板里有没有东西 —— 剪贴板是异步读的，为了置灰某一项
 * 而每次右键都读一遍不划算；真没东西可粘时点了也不会发生任何事。
 */
function editMenu(el: HTMLElement): MenuEntry[] {
  const readonly = isTextControl(el) ? el.readOnly || el.disabled : false
  const hasSel = selectionIn(el).length > 0

  return [
    { label: '剪切', hint: hasSel ? undefined : '未选中', disabled: !hasSel || readonly, action: () => cutFrom(el) },
    { label: '复制', hint: hasSel ? undefined : '未选中', disabled: !hasSel, action: () => copyText(selectionIn(el)) },
    { label: '粘贴', disabled: readonly, action: () => pasteInto(el) },
    { separator: true },
    { label: '全选', action: () => selectAllIn(el) }
  ]
}

/**
 * 只读文本的菜单。
 *
 * `host` 是"要全选的那一块"，不一定是鼠标点到的最小节点 —— 点在 <pre> 里的
 * 某一行文字上时，全选应该覆盖整个 <pre>，而不是那一行。
 */
function viewMenu(host: HTMLElement, sel: string): MenuEntry[] {
  const text = sel || host.innerText || host.textContent || ''
  return [
    {
      label: sel ? '复制选中内容' : '复制',
      disabled: !text.trim(),
      action: () => copyText(sel || text)
    },
    { separator: true },
    { label: '全选', action: () => selectAllIn(host) }
  ]
}

/** 这些标记是"这块文字值得右键"的信号，由各组件自己打在容器上 */
const TEXT_HOST = '.selectable, [data-ctx-text]'

/**
 * 没人接管右键时，按点到的位置给一组默认项。
 * 返回空数组 = 这个地方不该弹菜单（工具栏、空白背景、只读的装饰文字）。
 */
export function buildDefaultMenu(target: EventTarget | null): MenuEntry[] {
  const el = target instanceof HTMLElement ? target : null
  if (!el) return []

  const editable = editableHost(el)
  if (editable) return editMenu(editable)

  const sel = selectedText()
  const host = el.closest(TEXT_HOST) as HTMLElement | null
  // 没有选区、也不在可复制的块里：这里没有"数据"可操作
  if (!sel && !host) return []
  return viewMenu(host ?? el, sel)
}
