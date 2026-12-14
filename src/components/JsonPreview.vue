<script setup lang="ts">
/**
 * JSON 单元格的 CodeMirror 编辑器：只读预览 + 行内编辑两种形态。
 *
 * 为什么不直接用 `<pre>` / `<textarea>`：JSON 列动辄几千行，`pre` 一次性把全文
 * 挂成 DOM 会把界面拖垮（几何 WKT 已经踩过一次，见 ResultGrid 的 wktChunks）。
 * CodeMirror 自带视口渲染 —— 只画看得见的行，滚动时回收，几 MB 的 JSON 也不卡；
 * 行号、折叠、括号匹配、语法高亮也跟 SQL 编辑器同一套。
 *
 * 编辑态的关键约定：**界面显示 pretty 文本，对外 emit 紧凑文本**。JSON 列写库
 * 走原样字符串，若把带缩进的文本交出去，用户什么都没改也会被判成改动。所以
 * 父组件传入的永远是紧凑原文，这里自己 pretty 给人看，每次改动 compact 回去。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorState, Compartment } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type KeyBinding
} from '@codemirror/view'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { json } from '@codemirror/lang-json'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { oneDark } from '@codemirror/theme-one-dark'
import { copyText, openContextMenu, readClipboard, type MenuEntry } from '../utils/contextMenu'
import { compactJson, prettyJson } from '../utils/json'

const props = defineProps<{
  /** 紧凑原文；组件自己 pretty 后显示 */
  value: string
  dark: boolean
  fontSize: number
  /** true = 可编辑；false = 只读预览 */
  editable?: boolean
}>()

const emit = defineEmits<{
  /** 编辑态：紧凑后的文本（不是界面上带缩进的那份） */
  'update:value': [value: string]
  /** 编辑态：Esc 取消 */
  cancel: []
  /** 编辑态：Ctrl+Enter 提交 */
  commit: []
  /** 编辑态：失焦，交给父组件收进草稿 */
  blur: [event: FocusEvent]
}>()

const host = ref<HTMLDivElement | null>(null)
let view: EditorView | null = null

const themeSlot = new Compartment()
const fontSlot = new Compartment()

/** 跟 SqlEditor 的中性主题同源：底色透明、字体统一、行号弱显 */
const neutralTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', height: '100%' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    border: 'none',
    color: 'var(--text-faint)',
    paddingRight: '4px'
  },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-dim)' },
  '.cm-content': { padding: '6px 0' },
  '.cm-line': { padding: '0 10px' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'rgba(63,185,160,0.22) !important'
  }
})

/** 只读模式的主题：连光标都不画，明确告诉用户这里是看的不是改的 */
const readOnlyTheme = EditorView.theme({
  '.cm-cursor, .cm-dropCursor': { display: 'none !important' }
})

/**
 * 浅色下的语法配色。
 *
 * `json()` 只做解析不产出颜色 —— 深色那套靠 oneDark 自带的 highlighter，
 * 浅色只挂基础样式时 JSON 就是一片黑字。这里补 defaultHighlightStyle：
 * key / string / number / boolean 各给一档颜色，跟 SQL 编辑器同源。
 * fallback:true 只在不提供更具体高亮时兜底，不会覆盖 oneDark。
 */
function themeOf(dark: boolean) {
  const base = dark
    ? [oneDark, neutralTheme]
    : [neutralTheme, syntaxHighlighting(defaultHighlightStyle, { fallback: true })]
  return props.editable ? base : [...base, readOnlyTheme]
}

function fontTheme(px: number) {
  return EditorView.theme({ '&': { fontSize: `${px}px` } })
}

/** 编辑态的键位：Esc / Ctrl+Enter 交给父组件，回车照常换行（JSON 经常需要手改结构） */
const editKeys: KeyBinding[] = [
  {
    key: 'Escape',
    run: () => {
      emit('cancel')
      return true
    }
  },
  {
    key: 'Mod-Enter',
    run: () => {
      emit('commit')
      return true
    }
  }
]

/** 编辑态字符输入：把当前文档 compact 后 emit 给父组件 */
const changeListener = EditorView.updateListener.of((u) => {
  if (u.docChanged) emit('update:value', compactJson(u.state.doc.toString()))
})

function buildState(): EditorState {
  const shown = props.editable ? prettyJson(props.value) : props.value
  return EditorState.create({
    doc: shown,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      drawSelection(),
      foldGutter({ openText: '▾', closedText: '▸' }),
      indentOnInput(),
      bracketMatching(),
      json(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      history(),
      keymap.of([...editKeys, ...defaultKeymap, ...historyKeymap, ...foldKeymap]),
      themeSlot.of(themeOf(props.dark)),
      fontSlot.of(fontTheme(props.fontSize)),
      ...(props.editable ? [changeListener] : []),
      EditorView.domEventHandlers({
        // 菜单要显式给：返回 true 会 preventDefault，挡掉 document 上的全局兜底，
        // 传空数组就真没菜单了。只读给复制/全选，编辑态再加粘贴（走 CodeMirror 事务）。
        contextmenu: (e) => {
          openContextMenu(e as MouseEvent, contextMenuItems())
          return true
        },
        focusout: (e) => {
          if (props.editable) emit('blur', e as FocusEvent)
          return false
        }
      }),
      ...(props.editable ? [] : [EditorState.readOnly.of(true), EditorView.editable.of(false)])
    ]
  })
}

/** 右键菜单：只读给复制/全选，编辑态多一项粘贴 */
function contextMenuItems(): MenuEntry[] {
  const items: MenuEntry[] = [{ label: '复制', action: copyAll }]
  if (props.editable) items.push({ label: '粘贴', action: pasteFromClipboard })
  items.push({ label: '全选', action: selectAll })
  return items
}

/** 选中一段就复制选中，没选中就复制全文 */
function copyAll(): void {
  if (!view) return
  const sel = view.state.selection.main
  const text = sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to)
  void copyText(text)
}

/** 粘贴走 CodeMirror 事务，撤销栈还能用 Ctrl+Z 退回去 */
async function pasteFromClipboard(): Promise<void> {
  if (!view || !props.editable) return
  const text = await readClipboard()
  if (!text) return
  const sel = view.state.selection.main
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: text },
    selection: { anchor: sel.from + text.length }
  })
  view.focus()
}

async function pasteStub(): Promise<void> {
  await pasteFromClipboard()
}

function selectAll(): void {
  if (!view) return
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
  view.focus()
}

function focus(): void {
  view?.focus()
}

/** 给父组件读当前紧凑值：校验失败要按原样回填时用它 */
function currentCompact(): string {
  return view ? compactJson(view.state.doc.toString()) : props.value
}

onMounted(() => {
  if (!host.value) return
  view = new EditorView({ state: buildState(), parent: host.value })
})

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

/**
 * 外部换值：比较时两边都 compact —— 编辑态里自己 emit 出去又传回来的同一份值
 * 不该把光标弹回开头。
 */
watch(
  () => props.value,
  (next) => {
    if (!view) return
    const cur = view.state.doc.toString()
    if (props.editable ? compactJson(cur) === next : cur === next) return
    const shown = props.editable ? prettyJson(next) : next
    view.dispatch({ changes: { from: 0, to: cur.length, insert: shown }, selection: { anchor: 0 } })
  }
)
watch(
  () => props.dark,
  (dark) => view?.dispatch({ effects: themeSlot.reconfigure(themeOf(dark)) })
)
watch(
  () => props.fontSize,
  (px) => view?.dispatch({ effects: fontSlot.reconfigure(fontTheme(px)) })
)

defineExpose({ copyAll, selectAll, pasteStub, focus, currentCompact })
</script>

<template>
  <!--
    data-ctx-text 让全局右键菜单认出"这块是可复制的文本"。
    菜单项由 contextMenu 的 viewMenu 统一给（复制 / 全选），这里不另画一套。
  -->
  <div ref="host" class="json-preview" :class="{ edit: editable }" data-ctx-text />
</template>

<style scoped>
/* 根节点是 `.detail-body`（横向 flex）里的一个 flex 项：只写 height:100%，
   父级是 auto 高，百分比解析不出来；宽度也没人给（flex-basis 按内容），
   于是整块缩成左上角一小片。这里自己长满：flex:1 吃掉宽度，高度对齐编辑态
   textarea 的 132px —— 进/出编辑态面板高度不跳。 */
.json-preview {
  flex: 1;
  min-width: 0;
  min-height: 0;
  height: 132px;
  overflow: hidden;
  background: var(--bg);
}
.json-preview.edit {
  background: var(--bg-elev);
  box-shadow: inset 0 0 0 1px var(--accent-line);
}
.json-preview.edit:focus-within {
  box-shadow: inset 0 0 0 1px var(--accent);
}
.json-preview :deep(.cm-editor) {
  height: 100%;
}
.json-preview :deep(.cm-scroller) {
  overflow: auto;
}
/* 滚动条跟界面主题走，别让深色下冒出一条浏览器默认的灰白条 */
.json-preview :deep(.cm-scroller::-webkit-scrollbar) {
  width: 9px;
  height: 9px;
}
.json-preview :deep(.cm-scroller::-webkit-scrollbar-thumb) {
  background: var(--scroll-thumb);
  border-radius: 5px;
}
</style>
