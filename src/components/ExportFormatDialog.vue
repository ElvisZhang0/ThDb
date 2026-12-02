<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DumpFormat, DumpMode } from '../../electron/types'

/**
 * 导出格式选择。
 *
 * 放在「选保存路径」之前：先定格式才知道默认扩展名是 .sql 还是 .dump，
 * 反过来的话用户选完路径、填了名字，再回头改格式就得重选一遍。
 *
 * 两项都是"同一个 SQL 文本的两种装法"，语义完全一致 —— 所以这里不解释
 * 数据会被怎样处理，只解释文件长什么样、适合给谁：
 *   sql  —— 给人和别的客户端（psql / mysql / Navicat）；
 *   dump —— 给本工具自己，图的是小和能验出损坏。
 */
const props = defineProps<{
  modelValue: boolean
  /** 导出的对象名（库 / 模式），让人确认自己在导哪一个 */
  target: string
  mode: DumpMode
  /** 最近一次导出的行数，没有就不显示 */
  rows?: number
}>()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  submit: [format: DumpFormat]
  /** 对话框真的关掉了（无论确定还是取消）。调用方据此把没兑现的等待收成 null */
  closed: []
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

const pick = ref<DumpFormat>('sql')

// 每次打开都回到默认项：上一次选了 dump，不代表这次还要 dump
watch(
  () => props.modelValue,
  (v) => {
    if (v) pick.value = 'sql'
  }
)

const modeText = computed(() =>
  props.mode === 'structure' ? '只导出结构' : props.mode === 'data' ? '只导出数据' : '结构和数据'
)

function ok(): void {
  visible.value = false
  emit('submit', pick.value)
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="导出数据库"
    width="452px"
    :close-on-click-modal="false"
    class="fmt-dlg"
    @closed="emit('closed')"
  >
    <div class="fmt-sub">
      <span class="who">{{ target || '当前库' }}</span>
      <span class="sep">·</span>
      <span>{{ modeText }}</span>
      <span v-if="rows" class="sep">·</span>
      <span v-if="rows">{{ rows.toLocaleString() }} 行</span>
    </div>

    <div class="fmt-list">
      <button
        class="fmt"
        :class="{ on: pick === 'sql' }"
        type="button"
        @click="pick = 'sql'"
        @dblclick="ok"
      >
        <span class="radio" />
        <span class="body">
          <span class="name">SQL 脚本<code>.sql</code></span>
          <span class="desc">
            纯文本。能直接打开看、改两句，也能喂给 psql / mysql 客户端 ——
            换台机器、换个工具都认。
          </span>
        </span>
      </button>

      <button
        class="fmt"
        :class="{ on: pick === 'dump' }"
        type="button"
        @click="pick = 'dump'"
        @dblclick="ok"
      >
        <span class="radio" />
        <span class="body">
          <span class="name">DUMP 归档<code>.dump</code></span>
          <span class="desc">
            压缩归档，体积通常只有 SQL 的十分之一左右，头里带元信息、正文带校验 ——
            文件被截断或传坏时会直接报错，而不是执行到一半才发现少半张表。
            <em>只能导回本工具。</em>
          </span>
        </span>
      </button>
    </div>

    <template #footer>
      <div class="fmt-foot">
        <span class="tip">下一步选保存位置</span>
        <button class="fmt-btn" type="button" @click="visible = false">取消</button>
        <button class="fmt-btn primary" type="button" @click="ok">选择保存位置…</button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.fmt-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: -6px 0 12px;
  color: var(--text-dim);
  font-size: 12px;
}
.fmt-sub .who {
  color: var(--text);
  font-weight: 600;
}
.fmt-sub .sep {
  color: var(--text-faint);
}

.fmt-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.fmt {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-panel);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.12s, background 0.12s;
}
.fmt:hover {
  background: var(--bg-hover);
}
.fmt.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.radio {
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  margin-top: 3px;
  border: 1px solid var(--border-strong, var(--border));
  border-radius: 50%;
  background: var(--bg-elev);
  transition: border-color 0.12s, box-shadow 0.12s;
}
.fmt.on .radio {
  border-color: var(--accent);
  /* 内圈用 inset 阴影画，省一层 DOM */
  box-shadow: inset 0 0 0 3px var(--bg-elev), inset 0 0 0 8px var(--accent);
}

.body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.name {
  display: flex;
  align-items: baseline;
  gap: 6px;
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
}
.name code {
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 400;
}
.desc {
  color: var(--text-dim);
  font-size: 11.5px;
  line-height: 1.6;
}
.desc em {
  color: var(--text-faint);
  font-style: normal;
}

.fmt-foot {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fmt-foot .tip {
  margin-right: auto;
  color: var(--text-faint);
  font-size: 11.5px;
}
/* 和进度弹框底部那组按钮同一套：el-button 的品牌蓝/绿会在这两个自定义面板之间显眼地不一致 */
.fmt-btn {
  height: 28px;
  padding: 0 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text-dim);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}
.fmt-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.fmt-btn.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.fmt-btn.primary:hover {
  filter: brightness(1.08);
  color: #fff;
}
</style>
