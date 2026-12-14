<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import EditorFrame from './EditorFrame.vue'
import JsonPreview from './JsonPreview.vue'
import { useAppStore } from '../stores/app'

/**
 * Elasticsearch 索引设计器。
 *
 * 新建和编辑共用一张表单，靠 `name` 区分：
 *  · 新建：填 settings / mappings，发 PUT /{index}；
 *  · 编辑：读回当前的 settings 和**原始** mapping，保存时分别发
 *    PUT /{index}/_settings 和 PUT /{index}/_mapping。
 *
 * 为什么不复用 `mappingOf` 的拍平结果来回填：那是 `点号路径 + type` 的清单，
 * 只够看不够改 —— 回写会把 analyzer / format / fields(multi-field) 全丢掉，
 * ES 对"同名字段换了定义"直接报错。所以改映射走 `esMappings` 拿原文。
 *
 * Mappings 有两种视图，随时切：
 *  · **字段表**（默认）：一行一个字段，填名字 / 挑类型 / 参数随便写点 JSON，
 *    跟建表填列一个手感。名字写 `user.name` 就自动变成嵌套；
 *  · **JSON**：原始定义。analyzer、dynamic、multi-field 这些深水区只能在这儿改。
 *
 * 字段表刻意只做"浅层可配 + 参数兜底"：ES 的 mapping 选项太多（analyzer /
 * normalizer / fields / copy_to / null_value…），全表单化会长成一张填不完的表；
 * 第三列给个 JSON 片段，需要什么写什么，一眼就知道自己在配什么。
 *
 * 编辑态是"只加不改"：已存在的字段整行锁死（ES 不允许改已有字段类型），
 * 新加的行写进原 mapping 的 properties 里，其余部分原样带回去。
 */
const props = defineProps<{
  connId: string
  /** 有值 = 编辑已有索引的映射；空 = 新建 */
  name?: string
}>()

const emit = defineEmits<{ close: [] }>()

const store = useAppStore()

const indexName = ref(props.name ?? '')
const settings = ref('{\n  "number_of_shards": 1,\n  "number_of_replicas": 1\n}')
/** 载入时的 settings 原文：没改就别发 PUT（省一次无意义的集群状态变更） */
const settingsBase = ref('')
const mappings = ref('{\n  "properties": {}\n}')
const version = ref('')
const loading = ref(false)
const saving = ref(false)
const err = ref('')

const isEdit = computed(() => !!props.name)
const settingsDirty = computed(() => isEdit.value && settings.value !== settingsBase.value)

/* ------------------------------------------------------------ 字段表 */

interface FieldRow {
  /** 字段名；含点号表示嵌套（`user.name`） */
  name: string
  type: string
  /** 额外参数的 JSON 片段，空 = 只要 type */
  params: string
  /** 已存在的字段：只读（ES 改不了已有字段的类型） */
  locked: boolean
}

/**
 * 类型下拉的候选。按 ES 实际用得到的分组排：文本 / 数值 / 日期 / 地理 / 结构。
 * 没有全能列表 —— `alias`、`join` 这些属于"要用的人自己知道类型名"，
 * 走 JSON 视图写就行，塞进下拉只会让常用类型更难找。
 */
const TYPES = [
  'text',
  'keyword',
  'integer',
  'long',
  'short',
  'byte',
  'double',
  'float',
  'half_float',
  'scaled_float',
  'boolean',
  'date',
  'date_nanos',
  'ip',
  'geo_point',
  'geo_shape',
  'object',
  'nested',
  'binary',
  'wildcard',
  'flattened',
  'dense_vector'
]

const mode = ref<'table' | 'json'>('table')
const rows = ref<FieldRow[]>([{ name: '', type: 'keyword', params: '', locked: false }])
const rowErr = ref('')

/** 参数列的占位提示。放脚本里而不是模板里：模板属性内要嵌 JSON 的双引号，转义很难看 */
const PARAM_PH = '留空用默认，如 {"analyzer":"ik_max_word"}'

function addRow(): void {
  rows.value.push({ name: '', type: 'keyword', params: '', locked: false })
}

/** 把点号路径写进 properties 树；返回错误文案（重复 / 路径撞上叶子节点） */
function setPath(
  node: Record<string, unknown>,
  path: string[],
  def: Record<string, unknown>
): string | null {
  let cur = node
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]
    const next = cur[seg]
    if (next !== undefined && (typeof next !== 'object' || next === null)) {
      return `「${path.slice(0, i + 1).join('.')}」已经是字段，不能再往下挂子字段`
    }
    if (next === undefined) cur[seg] = { properties: {} }
    const node = cur[seg] as { properties?: Record<string, unknown> }
    // 手写的 object 可能只有 type 没有 properties，补一层再往下走
    if (!node.properties) node.properties = {}
    cur = node.properties
  }
  const leaf = path[path.length - 1]
  if (cur[leaf] !== undefined) return `字段「${path.join('.')}」重复`
  cur[leaf] = def
  return null
}

/**
 * 字段表 → mapping JSON。
 *
 * 新建：整份重建（表格就是全部内容）。
 * 编辑：以现有原始 JSON 为底，只把**未锁定**的新行写进去 —— 已存在字段的
 * analyzer / format / fields 一个字节都不碰，这才是"只加不改"。
 */
function buildMapping(): string {
  let base: Record<string, unknown> = { properties: {} }
  if (isEdit.value) {
    try {
      base = JSON.parse(mappings.value) as Record<string, unknown>
    } catch {
      throw new Error('当前 Mappings JSON 解析不了，先在 JSON 视图里修好')
    }
    if (!base.properties || typeof base.properties !== 'object') base.properties = {}
  }
  // 注意别叫 props：整个组件的 defineProps 就叫这个名字，混在一起很难读
  const tree = base.properties as Record<string, unknown>
  for (const r of rows.value) {
    if (r.locked) continue
    const name = r.name.trim()
    if (!name) continue
    let extra: Record<string, unknown> = {}
    if (r.params.trim()) {
      try {
        const parsed = JSON.parse(r.params) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not an object')
        }
        extra = parsed as Record<string, unknown>
      } catch {
        throw new Error(`字段「${name}」的参数不是合法的 JSON 对象`)
      }
    }
    const bad = setPath(tree, name.split('.').filter(Boolean), { type: r.type, ...extra })
    if (bad) throw new Error(bad)
  }
  return JSON.stringify(base, null, 2)
}

/** 表格改动落到 mappings 文本上；出错就停在字段表，不让用户带着错去保存 */
function applyTable(): boolean {
  try {
    mappings.value = buildMapping()
    rowErr.value = ''
    return true
  } catch (e) {
    rowErr.value = (e as Error).message
    return false
  }
}

function toJson(): void {
  if (applyTable()) mode.value = 'json'
}

function toTable(): void {
  /*
   * JSON → 字段表只在新建时做整份解析。编辑态不回灌：那边表格的职责是
   * "在原文基础上加字段"，把原文拍平成行再拼回去，就等于用残缺定义覆盖
   * （analyzer / format / multi-field 全丢），正是这套代码一直想避开的事。
   */
  if (!isEdit.value) {
    try {
      const parsed = JSON.parse(mappings.value) as { properties?: Record<string, unknown> }
      const list: FieldRow[] = []
      const walk = (props: Record<string, unknown>, prefix: string): void => {
        for (const [k, v] of Object.entries(props)) {
          if (!v || typeof v !== 'object') continue
          const d = v as { type?: string; properties?: Record<string, unknown> }
          const path = prefix ? `${prefix}.${k}` : k
          if (d.properties) {
            walk(d.properties, path)
            continue
          }
          list.push({ name: path, type: d.type ?? 'object', params: '', locked: false })
        }
      }
      walk(parsed.properties ?? {}, '')
      rows.value = list.length ? list : [{ name: '', type: 'keyword', params: '', locked: false }]
    } catch {
      // JSON 还没写对：留在 JSON 视图让用户先修，表格这边保持原样
      return
    }
  }
  mode.value = 'table'
}

onMounted(() => {
  void load()
})

async function load(): Promise<void> {
  loading.value = true
  err.value = ''
  try {
    const ver = await store.withSid(props.connId, (sid) => window.api.db.esVersion(sid))
    version.value = ver.number
    if (isEdit.value) {
      // 三件事一起等：原始 mapping（JSON 视图 + 回写的底）、字段清单（字段表只读行）、settings
      const [rawMappings, list, rawSettings] = await store.withSid(props.connId, async (sid) => [
        await window.api.db.esMappings(sid, props.name!),
        await window.api.db.esMapping(sid, props.name!),
        await window.api.db.esSettings(sid, props.name!)
      ])
      mappings.value = rawMappings
      rows.value = list.map((f) => ({
        name: f.name,
        type: f.type,
        params: '',
        locked: true
      }))
      settings.value = rawSettings
      settingsBase.value = rawSettings
    }
  } catch (e) {
    err.value = (e as Error).message
  } finally {
    loading.value = false
  }
}

async function save(): Promise<void> {
  if (!indexName.value.trim()) {
    ElMessage.warning('索引名不能为空')
    return
  }
  /*
   * 当前在字段表视图：先把表格落成 mapping 文本。出错就停在这儿（rowErr 已经
   * 挂在表格上方），别让用户带着"字段名重复"这类问题去发请求 —— ES 报回来的
   * 是 mapper_parsing_exception，跟表格里填错的东西对不上号。
   */
  if (mode.value === 'table' && !applyTable()) {
    ElMessage.warning(rowErr.value)
    return
  }
  saving.value = true
  err.value = ''
  try {
    if (!isEdit.value) {
      await store.withSid(props.connId, (sid) =>
        window.api.db.esCreateIndex(sid, {
          name: indexName.value.trim(),
          settings: settings.value,
          mappings: mappings.value
        })
      )
      ElMessage.success('索引已创建')
      emit('close')
      return
    }

    // 编辑：先映射后 settings。两步分开报错，别把"映射改错了"说成"设置失败"
    const changed: string[] = []
    if (mappings.value.trim()) {
      await store.withSid(props.connId, (sid) =>
        window.api.db.esPutMapping(sid, { name: props.name!, mappings: mappings.value })
      )
      changed.push('映射')
    }
    if (settingsDirty.value && settings.value.trim()) {
      await store.withSid(props.connId, (sid) =>
        window.api.db.esPutSettings(sid, { name: props.name!, settings: settings.value })
      )
      changed.push('设置')
    }
    ElMessage.success(changed.length ? `${changed.join(' / ')}已更新` : '没有变化')
    emit('close')
  } catch (e) {
    err.value = (e as Error).message
    ElMessage.error(err.value)
  } finally {
    saving.value = false
  }
}

/**
 * 删字段行。
 *
 * 未锁定 = 刚在表格里加、还没提交的：直接从表格里去掉，什么都不发给 ES。
 * 已锁定 = 索引里真实存在的字段：**ES 删不掉 mapping 定义**（官方无此能力），
 * 这里退一步做"清数据"—— 用 `_update_by_query` 把它从每条文档的 `_source` 里抹掉。
 * 所以三步走：先数命中多少条（预览）→ 让用户看清影响范围 → 再执行。
 * mapping 里的定义会留着，要彻底移除只能重建索引，这点必须在确认框里说清楚。
 */
async function removeRow(i: number): Promise<void> {
  const r = rows.value[i]
  if (!r) return
  if (!r.locked) {
    rows.value.splice(i, 1)
    return
  }
  if (!props.name) return
  if (r.name.includes('.')) {
    ElMessage.warning('嵌套字段暂不支持清空，请用 DSL 手写 _update_by_query')
    return
  }

  let total = 0
  try {
    const res = await store.withSid(props.connId, (sid) =>
      window.api.db.esSearch(sid, {
        index: props.name,
        body: JSON.stringify({
          size: 0,
          track_total_hits: true,
          query: { exists: { field: r.name } }
        })
      })
    )
    total = res.total
  } catch (e) {
    ElMessage.error((e as Error).message)
    return
  }
  if (!total) {
    ElMessage.info(`「${r.name}」在所有文档里都没有值，不用清`)
    return
  }

  try {
    await ElMessageBox.confirm(
      `ES 不支持删除 mapping 里的字段，只能清掉数据。\n` +
        `将把「${r.name}」从 ${total} 条文档的 _source 里移除（字段定义保留，之后如需彻底删除要重建索引）。`,
      '移除字段数据',
      { type: 'warning', confirmButtonText: '清空这些数据', cancelButtonText: '取消' }
    )
  } catch {
    return
  }

  try {
    const n = await store.withSid(props.connId, (sid) =>
      window.api.db.esRemoveField(sid, props.name!, r.name)
    )
    ElMessage.success(`已清空 ${n} 条文档里的「${r.name}」`)
    await load()
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}

function close(): void {
  emit('close')
}
</script>

<template>
  <EditorFrame @close="close">
    <template #bar>
      <button class="sbtn save" :disabled="saving" @click="save">
        <span>{{ isEdit ? '保存修改' : '创建索引' }}</span>
      </button>
      <!--
        删除索引不放在这儿：它是破坏性操作，应该跟"这个索引在哪儿"绑在一起 ——
        位置在左侧树索引节点的右键菜单（那里还有编辑索引）。窗口里只留"保存"，
        一个标签页从上到下就一条主线：改完 → 保存。
      -->
      <span v-if="version" class="ver">ES {{ version }}</span>
    </template>

    <div class="wrap">
      <div v-if="err" class="err">{{ err }}</div>
      <!--
        索引名跟输入框同一行。label 用 .inline 放开固定宽度和右对齐：
        .field label 那套 118px / text-align:right 是给竖排表单对齐字段名用的，
        放在这一行上会把"索引名"推到离左边缘一百多像素的位置，看着像居中了。
      -->
      <div class="field inline">
        <label>索引名</label>
        <el-input v-model="indexName" :disabled="isEdit" placeholder="例如：orders_2026" class="name-input" />
      </div>
      <div class="field col">
        <label>
          Settings（分片 / 副本 / 分析器…）
          <span v-if="isEdit" class="hint">
            只有 dynamic 项能改（副本数、refresh_interval…）；分片数和已存在字段的分析器要重建索引
          </span>
        </label>
        <div class="cm">
          <JsonPreview
            :value="settings"
            :dark="store.theme === 'dark'"
            :font-size="store.config.settings.fontSize"
            editable
            @update:value="settings = $event"
          />
        </div>
        <div v-if="isEdit && settingsDirty" class="hint">已改动，保存时会一起提交</div>
      </div>
      <div class="field col">
        <label>
          Mappings
          <span class="seg">
            <button :class="{ on: mode === 'table' }" @click="toTable">字段表</button>
            <button :class="{ on: mode === 'json' }" @click="toJson">JSON</button>
          </span>
          <span v-if="isEdit" class="hint">
            已存在字段不能改类型，只能加新字段；参数列可写 analyzer / format / ignore_above…
          </span>
        </label>

        <!-- 字段表：一行一个字段，名字带点号就是嵌套 -->
        <template v-if="mode === 'table'">
          <div v-if="rowErr" class="err">{{ rowErr }}</div>
          <div class="ftable">
            <div class="ftr head">
              <span>字段名</span>
              <span>类型</span>
              <span>参数（可选，JSON）</span>
              <span />
            </div>
            <div v-for="(r, i) in rows" :key="i" class="ftr">
              <el-input
                v-model="r.name"
                size="small"
                :disabled="r.locked"
                placeholder="例如 user.name（点号表示嵌套）"
              />
              <el-select v-model="r.type" size="small" :disabled="r.locked">
                <el-option v-for="t in TYPES" :key="t" :label="t" :value="t" />
              </el-select>
              <el-input
                v-model="r.params"
                size="small"
                :disabled="r.locked"
                :placeholder="r.locked ? '—' : PARAM_PH"
              />
              <button
                class="rowdel"
                :title="
                  r.locked
                    ? '清空这个字段在所有文档里的数据（mapping 定义删不掉）'
                    : '删除这一行'
                "
                @click="removeRow(i)"
              >
                ×
              </button>
            </div>
            <button class="addrow" @click="addRow">＋ 添加字段</button>
          </div>
          <div class="hint">
            参数这样写：文本分词 {"analyzer":"ik_max_word"}；关键字限长 {"ignore_above":256}；日期格式
            {"format":"yyyy-MM-dd"}。细项（multi-field、copy_to…）切到 JSON 改。
          </div>
          <div v-if="isEdit" class="hint">
            已存在字段的 × 是「清空数据」：ES 删不掉 mapping 里的字段定义，只能把值从文档里抹掉。
          </div>
        </template>

        <div v-else class="cm">
          <JsonPreview
            :value="mappings"
            :dark="store.theme === 'dark'"
            :font-size="store.config.settings.fontSize"
            editable
            @update:value="mappings = $event"
          />
        </div>
      </div>
    </div>
  </EditorFrame>
</template>

<style scoped>
.wrap { height: 100%; overflow: auto; padding: 14px; display: flex; flex-direction: column; gap: 14px; }
.field { display: flex; align-items: center; gap: 12px; }
.field.col { flex-direction: column; align-items: stretch; gap: 6px; }
.field label { flex: none; width: 118px; font-size: 12px; color: var(--text-dim); text-align: right; }
.field.col label { width: auto; text-align: left; display: flex; gap: 10px; align-items: baseline; }
.name-input { width: 320px; }
.cm { height: 240px; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
/* JsonPreview 根节点自带 height:132px（结果网格行内编辑的尺寸），不覆盖的话
   编辑器只长到 132px，240px 的框里下半截是空的 —— 同理见 EsWorkbench 的 .dlg-cm */
.cm :deep(.json-preview) { height: 100%; }
.hint { font-size: 11px; color: var(--text-faint); }

/* 视图切换：贴在 label 后面的小分段控件，跟工具条按钮同一套配色 */
.seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}
.seg button {
  height: 22px;
  padding: 0 10px;
  border: none;
  background: var(--bg-panel-2);
  color: var(--text-dim);
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
}
.seg button + button { border-left: 1px solid var(--border); }
.seg button.on { background: var(--accent-soft); color: var(--accent); }
.seg button:hover:not(.on) { color: var(--text); }

/* 字段表：四列网格，行高 30px，跟建表界面一个节奏 */
.ftable {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}
.ftr {
  display: grid;
  grid-template-columns: minmax(180px, 1.1fr) 150px minmax(200px, 1.6fr) 30px;
  gap: 6px;
  align-items: center;
  padding: 4px 8px;
}
.ftr + .ftr { border-top: 1px solid var(--border-soft); }
.ftr.head {
  padding: 6px 8px;
  background: var(--bg-panel-2);
  font-size: 11px;
  color: var(--text-dim);
}
.ftr.head span { padding-left: 2px; }
/* el-select 默认是 inline-block 且宽度按内容，落在网格里会缩成一条；
   el-input 是 100%，两者宽度不一致时整行看着就歪了 */
.ftr :deep(.el-select) { width: 100%; }
.ftr :deep(.el-input) { width: 100%; }
.rowdel {
  width: 24px;
  height: 24px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-faint);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.rowdel:hover:not(:disabled) { border-color: var(--danger); color: var(--danger); }
.rowdel:disabled { opacity: 0.3; cursor: default; }
.addrow {
  width: 100%;
  height: 28px;
  border: none;
  border-top: 1px solid var(--border-soft);
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  font-family: inherit;
  text-align: left;
  padding: 0 10px;
  cursor: pointer;
}
.addrow:hover { background: var(--bg-hover); }
.err { padding: 8px 10px; border-radius: var(--radius-sm); background: color-mix(in srgb, var(--danger) 10%, transparent); color: var(--danger); font-size: 12px; white-space: pre-wrap; }
.ver { margin-left: auto; font-size: 11px; color: var(--text-faint); }
/*
 * 工具条按钮。
 *
 * 底色不能用 --bg-elev：工具条(.ef-bar)本身就是 --bg-elev(#232936)，按钮再铺同色，
 * 就只剩 1px 边框在撑轮廓；而 --border(#252c39) 跟 #232936 只差两个色阶，
 * 两处一叠加 —— 按钮看上去就是"没有边框的一行字"。改成比工具条暗一档的
 * --bg-panel-2(#1b202b)，边框立刻读得出来。
 */
.sbtn {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel-2);
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}
.sbtn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.sbtn.save { border-color: color-mix(in srgb, var(--accent) 45%, transparent); color: var(--accent); }
.sbtn.save:hover:not(:disabled) { background: var(--accent-soft); }
.sbtn.danger:hover { border-color: var(--danger); color: var(--danger); }
.sbtn:disabled { opacity: 0.4; cursor: default; }
</style>
