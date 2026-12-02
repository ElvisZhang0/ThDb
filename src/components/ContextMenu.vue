<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import {
  buildDefaultMenu,
  closeContextMenu,
  ctxMenu,
  isSeparator,
  openContextMenu,
  wasHandled,
  type MenuItem
} from '../utils/contextMenu'

/**
 * 全应用唯一的一份右键菜单渲染器（见 utils/contextMenu.ts 的说明）。
 *
 * 挂在根组件里一份就够了：菜单本身 Teleport 到 body，任何页面层级
 * （包括 el-dialog 那种自己 teleport 出去的浮层）右键都能用同一套样式。
 */
const box = ref<HTMLDivElement | null>(null)
const pos = ref({ x: 0, y: 0 })

/**
 * 先按鼠标点摆出来，下一帧量到真实尺寸再往里收。
 *
 * 不能拿写死的宽高往里缩：菜单项数量是会变的（可编辑处 5 项、只读处 2 项、
 * 表格里 6 项还带两个分隔线），估错就直接挂到窗口外面去。
 */
watch(
  () => ctxMenu.seq,
  async () => {
    if (!ctxMenu.open) return
    pos.value = { x: ctxMenu.x, y: ctxMenu.y }
    await nextTick()
    const r = box.value?.getBoundingClientRect()
    if (!r || !ctxMenu.open) return
    const pad = 6
    let { x, y } = pos.value
    if (x + r.width > window.innerWidth - pad) x = Math.max(pad, x - r.width)
    if (y + r.height > window.innerHeight - pad) y = Math.max(pad, y - r.height)
    pos.value = { x, y }
  }
)

async function run(item: MenuItem): Promise<void> {
  if (item.disabled) return
  // 先收菜单再执行：动作里可能要弹确认框 / 发请求，菜单挂在上面会挡住新弹窗
  closeContextMenu()
  try {
    await item.action()
  } catch (err) {
    ElMessage.error((err as Error)?.message ?? '操作失败')
  }
}

/**
 * 全局默认右键。
 *
 * 监听放在冒泡阶段，并且先问两件事：这个事件是不是已经被某个组件接管了
 * （`wasHandled`），或者已经被 preventDefault 过。结果表、资源树、编辑器
 * 给的都是更具体的菜单（复制单元格 / 删除 key / 执行选中片段），
 * 这里再叠一层只会变成两个菜单互相盖。
 */
function onDocContextMenu(e: MouseEvent): void {
  if (e.defaultPrevented || wasHandled(e)) return
  const items = buildDefaultMenu(e.target)
  if (!items.length) return
  openContextMenu(e, items)
}

/** 点别处就收。用 mousedown 不用 click：右键只发 mousedown，没有 click */
function onDocMouseDown(e: MouseEvent): void {
  if (!ctxMenu.open) return
  if (box.value?.contains(e.target as Node)) return
  closeContextMenu()
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && ctxMenu.open) {
    closeContextMenu()
    e.stopPropagation()
  }
}

function onBlur(): void {
  closeContextMenu()
}

onMounted(() => {
  document.addEventListener('contextmenu', onDocContextMenu)
  document.addEventListener('mousedown', onDocMouseDown)
  document.addEventListener('keydown', onKey, true)
  // 滚动 / 改窗口大小之后菜单会飘在错误的位置，直接收掉最省事
  window.addEventListener('resize', closeContextMenu)
  window.addEventListener('scroll', closeContextMenu, true)
  window.addEventListener('blur', onBlur)
})

onBeforeUnmount(() => {
  document.removeEventListener('contextmenu', onDocContextMenu)
  document.removeEventListener('mousedown', onDocMouseDown)
  document.removeEventListener('keydown', onKey, true)
  window.removeEventListener('resize', closeContextMenu)
  window.removeEventListener('scroll', closeContextMenu, true)
  window.removeEventListener('blur', onBlur)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="ctxMenu.open"
      ref="box"
      class="ctx"
      :style="{ left: pos.x + 'px', top: pos.y + 'px' }"
      @mousedown.prevent.stop
      @contextmenu.prevent.stop
    >
      <template v-for="(it, i) in ctxMenu.items" :key="i">
        <div v-if="isSeparator(it)" class="ctx-sep" />
        <button
          v-else
          class="ctx-item"
          :class="{ danger: it.danger }"
          :disabled="it.disabled"
          @click="run(it)"
        >
          <span class="ctx-label">{{ it.label }}</span>
          <span v-if="it.hint" class="ctx-hint">{{ it.hint }}</span>
        </button>
      </template>
    </div>
  </Teleport>
</template>

<style scoped>
.ctx {
  position: fixed;
  /* 比 el-dialog / el-message-box 都高：弹窗里右键也必须在弹窗之上 */
  z-index: 5000;
  min-width: 176px;
  max-width: 320px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: var(--shadow-pop);
  /* 菜单本身不该被选中 —— 拖选菜单文字是纯粹的误操作 */
  -webkit-user-select: none;
  user-select: none;
}
.ctx-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 5px 9px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
}
.ctx-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ctx-item:hover:not(:disabled) {
  background: var(--bg-hover);
}
.ctx-item:disabled {
  opacity: 0.42;
  cursor: default;
}
.ctx-item.danger {
  color: var(--danger);
}
.ctx-item.danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
}
/* 「未选中」这类说明靠右，宽度不够时宁可截断也不挤掉左侧的主文字 */
.ctx-hint {
  margin-left: auto;
  flex: none;
  color: var(--text-faint);
  font-size: 10.5px;
}
.ctx-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--border-soft);
}
</style>
