<script setup lang="ts">
/**
 * 结构维护编辑器的统一外壳。
 *
 * 标签页本身已经写着对象名和所在库（`QY_3329 @landrevive_qz.gis`），
 * 面板里再画一行「标题 + 名字」就是同一句话说两遍，还白占 36px。
 * 照 Navicat 的做法改成：内容区最上面**只有一条工具条** ——
 * 左边是这个编辑器的动作（保存 / 新建 / 删除…），右边是关闭；
 * 下面直接进内容，底部只在需要时给一条状态说明。
 *
 * 动作按钮由各编辑器通过 `#bar` 塞进来，按钮样式在这里统一（`:slotted`）：
 * 表设计、对象、角色、数据库四处的新增与编辑，位置和长相就都一样了。
 */
import UiIcon from './UiIcon.vue'

/**
 * flush：内容区不留内边距，直贴窗口边缘。
 * 表单类编辑器（对象属性、角色维护）需要那 14px 呼吸感，但表设计器是一整张
 * 通栏网格 —— 留着内边距，网格左右就比上面那条页签缩进 14px，四周露出
 * 一圈 --bg 的暗缝，看着像三块空白。网格类编辑器传 flush，自己管内边距。
 */
const { flush = false } = defineProps<{ flush?: boolean }>()

const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <section class="ed-frame">
    <header class="ef-bar">
      <slot name="bar" />
      <span class="ef-sp" />
      <button class="ef-close" title="关闭标签" @mousedown.prevent @click="emit('close')">
        <UiIcon name="close" />
      </button>
    </header>

    <div class="ef-body" :class="{ flush }"><slot /></div>

    <footer v-if="$slots.footer" class="ef-foot"><slot name="footer" /></footer>
  </section>
</template>

<style scoped>
.ed-frame {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  /* 表单区用面板白（浅色主题 #ffffff），和上面工具条 --bg-elev 同一档，
     整块编辑区一眼看过去是干净的白色，不再是一大片浅蓝灰。
     用变量而非写死 #fff：深色主题下 --bg-panel 是深色面板色，不会白得刺眼。 */
  background: var(--bg-panel);
}

/* 工具条：和结果区、过滤条同一套高度与底色，标签切过去时视觉上没有断层 */
.ef-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 36px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
}
/*
  右侧的弹性余量：把关闭按钮顶到最右，注意**不能用 flex:1 去抢空间**。
  各编辑器塞进来的 .tb 本身就是 flex:1（它内部还要靠 .sp 把表名输入框推到右端），
  两个 flex:1 撞在一起会把空白平分成两半 —— .tb 只长到半路，表名输入框就停在
  离关闭按钮一百多像素的地方，看着像没对齐。
  改成「固定 8px + margin-left:auto」：有 .tb 时它吃掉全部余量、这里退化成一条
  8px 的缝；没有 .tb 的编辑器（按钮直接排）则靠 auto 外边距把关闭按钮推到最右。
*/
.ef-sp {
  flex: 0 0 auto;
  width: 8px;
  margin-left: auto;
}
.ef-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
  outline: none;
}
.ef-close:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.ef-close:focus,
.ef-close:focus-visible {
  outline: none;
}

/*
  slot 里的工具条 / 按钮：各编辑器只要写 `class="tb"` 和 `class="tbtn"`，
  不必各自再定义一遍，几处编辑器的按钮才会真的长得一样。
  （表设计和角色维护自带同款样式，命中两份也没冲突。）
*/
:slotted(.tb) {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
  height: 34px;
}
:slotted(.sp) {
  flex: 1;
}
:slotted(.tsep) {
  width: 1px;
  height: 14px;
  margin: 0 4px;
  background: var(--border);
}
:slotted(.tbtn) {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
}
:slotted(.tbtn:hover:not(:disabled)) {
  background: var(--bg-hover);
}
:slotted(.tbtn.save) {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
}
:slotted(.tbtn.save:hover:not(:disabled)) {
  background: var(--accent-soft);
}
:slotted(.tbtn.add .el-icon) {
  color: var(--accent);
}
:slotted(.tbtn.drop .el-icon) {
  color: var(--danger);
}
:slotted(.tbtn:disabled) {
  opacity: 0.4;
  cursor: default;
}
:slotted(.tbtn:focus),
:slotted(.tbtn:focus-visible) {
  outline: none;
}
:slotted(.tbtn .el-icon) {
  font-size: 14px;
}

/* 内容区自己滚，工具条和底部按钮固定在原地 */
.ef-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: auto;
  padding: 10px 14px;
}
/* 网格类编辑器（表设计）用：内容通栏，四周不留框 —— 留了就会在网格左右
   各露出 14px、底部露出 10px 的 --bg 暗缝 */
.ef-body.flush {
  padding: 0;
}

.ef-foot {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 8px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg-elev);
}
</style>
