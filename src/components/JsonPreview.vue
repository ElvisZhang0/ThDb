<script setup lang="ts">
/**
 * JSON 单元格的只读预览。
 *
 * 为什么不直接用 `<pre>` + 高亮 span：JSON 列动辄几千行，`pre` 一次性把全文
 * 挂成 DOM 会把界面拖垮（几何 WKT 已经踩过一次，见 ResultGrid 的 wktChunks）。
 * CodeMirror 自带视口渲染 —— 只画看得见的行，滚动时回收，几 MB 的 JSON 也不卡；
 * 而且行号、折叠、括号匹配、明暗主题都能跟 SQL 编辑器用同一套，不用另画一套 UI。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorState, Compartment } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLineGutter,
  keymap,
  lineNumbers
} from '@codemirror/view'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { json } from '@codemirror/lang-json'
import { oneDark } from '@codemirror/theme-one-dark'
import { copyText, openContextMenu, readClipboard } from '../utils/contextMenu'

const props = defineProps<{
  /** 已经由 prettyJson() 排好版的文本 */
  value: string
  dark: boolean
  fontSize: number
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

function themeOf(dark: boolean) {
  return dark ? [oneDark, neutralTheme, readOnlyTheme] : [neutralTheme, readOnlyTheme]
}

function fontTheme(px: number) {
  return EditorView.theme({ '&': { fontSize: `${px}px` } })
}

function buildState(): EditorState {
  return EditorState.create({
    doc: props.value,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      drawSelection(),
      foldGutter({ openText: '▾', closedText: '▸' }),
      indentOnInput(),
      bracketMatching(),
      json(),
      // 只读：Editable 为 false 时 CodeMirror 不接管键盘输入，但仍能选中复制、
      // 用鼠标拖选。history 留着是为了 Ctrl+Z 在只读态不会有奇怪反应。
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap]),
      themeSlot.of(themeOf(props.dark)),
      fontSlot.of(fontTheme(props.fontSize)),
      EditorView.domEventHandlers({
        // 右键交给全应用共用的菜单（含"复制选中内容 / 全选"）
        contextmenu: (e) => {
          openContextMenu(e as MouseEvent, [])
          return true
        }
      })
    ]
  })
}

/** 选中一段就复制选中，没选中就复制全文 */
function copyAll(): void {
  if (!view) return
  const sel = view.state.selection.main
  const text = sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to)
  void copyText(text)
}

function selectAll(): void {
  if (!view) return
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
  view.focus()
}

async function pasteStub(): Promise<void> {
  // 只读预览不该有粘贴入口；留空是为了让右键菜单里的粘贴项不报未实现
  await readClipboard()
}

onMounted(() => {
  if (!host.value) return
  view = new EditorView({ state: buildState(), parent: host.value })
})

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

/** 外部换了单元格：整篇替换。预览态不编辑，所以不用担心光标位置被弹回 */
watch(
  () => props.value,
  (next) => {
    if (!view) return
    const cur = view.state.doc.toString()
    if (cur === next) return
    view.dispatch({ changes: { from: 0, to: cur.length, insert: next }, selection: { anchor: 0 } })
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

defineExpose({ copyAll, selectAll, pasteStub })
</script>

<template>
  <!--
    data-ctx-text 让全局右键菜单认出"这块是可复制的文本"。
    菜单项由 contextMenu 的 viewMenu 统一给（复制 / 全选），这里不另画一套。
  -->
  <div ref="host" class="json-preview" data-ctx-text />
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
