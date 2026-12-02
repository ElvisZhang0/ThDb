<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Delete, DocumentChecked, Loading, Plus } from '@element-plus/icons-vue'
import EditorFrame from './EditorFrame.vue'
import { useAppStore } from '../stores/app'
import type {
  DbKind,
  ObjectKind,
  SequenceInfo,
  TriggerInfo,
  TypeInfo
} from '../../electron/types'
import { isMysqlLike } from '../../electron/types'

/**
 * 序列 / 类型 / 触发器 的属性编辑器（双击树上的节点进来）。
 *
 * 字段是照着 DBeaver 的属性页对齐的：用户从那边过来，找得到「Increment」
 * 「Owned By Table」这些东西，不用重新学一遍。
 *
 * 保存策略：每个字段都往上抬给主进程，由主进程按方言拼 DDL —— 渲染层不认识
 * `ALTER SEQUENCE … NO CYCLE` 和 `NOCYCLE` 的差别，也不该认识。
 *
 * 拿的是"连接"而不是"会话"：属性页可能开着好一会儿，中途服务端把连接掐了，
 * 存 sessionId 就会在点保存那一刻过期。每次读/写都经 `store.withSid` 现取。
 */
const props = defineProps<{
  modelValue: boolean
  kind: DbKind
  connId: string
  database?: string
  schema: string
  objectKind: ObjectKind
  /** 有值 = 编辑这个对象 */
  name?: string
}>()

const store = useAppStore()

const emit = defineEmits<{
  'update:modelValue': [v: boolean]
  /** 请求关闭标签（× / 取消 / 读取失败） */
  close: []
  /** 带上存下来的名字：外层据此刷新树 */
  saved: [name: string]
}>()

const loading = ref(false)
const saving = ref(false)

/* --------------------------------------------------------------- 序列 */

const seq = reactive<SequenceInfo>({
  name: '',
  schema: '',
  owner: '',
  increment: 1,
  current: null,
  start: 1,
  min: 1,
  max: 9223372036854775807,
  cache: 1,
  cycled: false
})
/**
 * 打开时读到的当前值。
 *
 * 保存时只在这个值被**改过**的情况下才发 setval —— 否则每改一次增量就把序列
 * 拨回打开时的那个数，别人这期间取走的号会被重复发出去。
 */
const loadedCurrent = ref<number | null>(null)
const ownedTable = ref('')
const ownedColumn = ref('')
const ownedColumns = ref<string[]>([])

/* --------------------------------------------------------------- 类型 */

const typ = reactive<TypeInfo>({ name: '', schema: '', form: 'enum', labels: [], attribs: [] })
const baseType = ref('')
const notNull = ref(false)
const defaultExpr = ref('')
const isNew = computed(() => !props.name)

/* ----------------------------------------------------------- 触发器 */

const trg = reactive<TriggerInfo>({
  name: '',
  schema: '',
  table: '',
  enabled: true,
  timing: 'BEFORE',
  level: 'ROW',
  events: ['insert'],
  updateColumns: [],
  when: '',
  functionName: '',
  functionSchema: '',
  args: '',
  body: ''
})
const tableColumns = ref<string[]>([])

/** Navicat 风格的内页签：常规 + 原定义（读得到定义时才给第二页） */
type Tab = 'general' | 'definition'
const tab = ref<Tab>('general')
const hasDefinition = computed(() => !!trg.definition)

/* ------------------------------------------------------------ 候选值 */

const tables = ref<string[]>([])
const functions = ref<string[]>([])

/** 达梦的触发器只能看：字典表够读定义，但重建语法没有真机验证过。
 *  达梦的对象类型同理（`typeInfo` 会带 `editable: false` 回来）。 */
const readOnly = computed(
  () =>
    (props.objectKind === 'trigger' && trg.editable === false) ||
    (props.objectKind === 'type' && typ.editable === false) ||
    (props.objectKind === 'sequence' && seq.editable === false)
)

const FORM_LABEL: Record<string, string> = {
  enum: '枚举',
  composite: '复合',
  domain: '域',
  range: '范围（只读）',
  collection: '集合（只读）',
  base: '基础类型（只读）'
}

const TIMINGS = computed(() =>
  isMysqlLike(props.kind) ? ['BEFORE', 'AFTER'] : ['BEFORE', 'AFTER', 'INSTEAD OF']
)
const ALL_EVENTS = computed(() =>
  isMysqlLike(props.kind)
    ? ['insert', 'update', 'delete']
    : ['insert', 'update', 'delete', 'truncate']
)

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return
    loading.value = true
    try {
      // 整段加载共用一个会话：中途被重连的话，"候选项"和"对象详情"会来自两个会话
      await store.withSid(props.connId, async (sid) => {
        const [opts] = await Promise.all([
          window.api.db.objectOptions(sid, props.database, props.schema)
        ])
        tables.value = opts.tables
        functions.value = opts.functions

        if (props.objectKind === 'sequence') {
          Object.assign(seq, {
            name: props.name ?? '',
            schema: props.schema,
            owner: '',
            increment: 1,
            current: null,
            start: 1,
            min: 1,
            max: 9223372036854775807,
            cache: 1,
            cycled: false
          })
          ownedTable.value = ''
          ownedColumn.value = ''
          ownedColumns.value = []
          if (props.name) {
            const info = await window.api.db.sequenceInfo(
              sid,
              props.database,
              props.schema,
              props.name
            )
            Object.assign(seq, info)
            loadedCurrent.value = info.current
            ownedTable.value = info.ownedBy?.table ?? ''
            ownedColumn.value = info.ownedBy?.column ?? ''
            if (ownedTable.value) await loadColumns(sid, ownedTable.value)
          }
        } else if (props.objectKind === 'type') {
          Object.assign(typ, {
            name: props.name ?? '',
            schema: props.schema,
            form: 'enum',
            labels: [],
            attribs: []
          })
          baseType.value = 'text'
          notNull.value = false
          defaultExpr.value = ''
          if (props.name) {
            const info = await window.api.db.typeInfo(
              sid,
              props.database,
              props.schema,
              props.name
            )
            Object.assign(typ, info)
            typ.labels = [...(info.labels ?? [])]
            typ.attribs = (info.attribs ?? []).map((a) => ({ ...a }))
            baseType.value = info.baseType ?? 'text'
            notNull.value = !!info.notNull
            defaultExpr.value = info.defaultExpr ?? ''
          }
          // 只读展示（达梦对象类型）不要塞一个空行占位：那个空行是给"新建"用的
          if (typ.editable !== false) {
            if (!typ.labels?.length) typ.labels = ['']
            if (!typ.attribs?.length) typ.attribs = [{ name: '', type: '' }]
          }
        } else {
          Object.assign(trg, {
            name: props.name ?? '',
            schema: props.schema,
            table: '',
            enabled: true,
            timing: 'BEFORE',
            level: 'ROW',
            events: ['insert'],
            updateColumns: [],
            when: '',
            functionName: '',
            functionSchema: '',
            args: '',
            body: '',
            editable: true
          })
          tableColumns.value = []
          if (props.name) {
            const info = await window.api.db.triggerInfo(
              sid,
              props.database,
              props.schema,
              props.name
            )
            Object.assign(trg, info)
            trg.events = [...info.events]
            trg.updateColumns = [...(info.updateColumns ?? [])]
            if (info.table) await loadColumns(sid, info.table)
          }
        }
      })
    } catch (err) {
      ElMessage.error(msgOf(err))
      emit("close")
    } finally {
      loading.value = false
    }
  },
  // 标签模式下组件随标签挂载，modelValue 一直是 true，没有 false→true 的跳变
  { immediate: true }
)

/**
 * 过 IPC 前必须把 reactive 拍平成普通对象。
 *
 * `{ ...reactive }` 只拍平第一层：labels / attribs / events 这些数组还是 Proxy，
 * structured clone 不认 Proxy，会直接抛 "An object could not be cloned."。
 * 这一句看着多余，删掉就是"点保存没反应 + 一句看不懂的英文"。
 */
function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

function msgOf(err: unknown): string {
  return (err as Error).message
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
}

/** 外键列 / OWNED BY 列 / UPDATE OF 列都要按表取一遍 */
async function loadColumns(sid: string, table: string): Promise<void> {
  if (!table) {
    ownedColumns.value = []
    tableColumns.value = []
    return
  }
  try {
    const cols = await window.api.db.columns(sid, props.database, props.schema, table)
    const names = cols.map((c) => c.name)
    ownedColumns.value = names
    tableColumns.value = names
  } catch {
    ownedColumns.value = []
    tableColumns.value = []
  }
}

/**
 * 下拉里换表 → 重读列。
 *
 * 这里单独再取一次会话（而不是复用打开对话框时那个）：用户可能开着属性页
 * 翻了半天才换表，期间连接早就被服务端掐了。取列失败也只是把候选清空，不弹错。
 */
async function reloadColumnsOf(table: string): Promise<void> {
  if (!table) {
    ownedColumns.value = []
    tableColumns.value = []
    return
  }
  await store
    .withSid(props.connId, (sid) => loadColumns(sid, table))
    .catch(() => {
      ownedColumns.value = []
      tableColumns.value = []
    })
}

async function onOwnedTable(v: string): Promise<void> {
  ownedColumn.value = ''
  await reloadColumnsOf(v)
}

async function onTriggerTable(v: string): Promise<void> {
  trg.updateColumns = []
  await reloadColumnsOf(v)
}

/* ------------------------------------------------------------- 行操作 */

function addLabel(): void {
  typ.labels = [...(typ.labels ?? []), '']
}
function removeLabel(i: number): void {
  typ.labels = (typ.labels ?? []).filter((_, k) => k !== i)
}
function addAttr(): void {
  typ.attribs = [...(typ.attribs ?? []), { name: '', type: '' }]
}
function removeAttr(i: number): void {
  typ.attribs = (typ.attribs ?? []).filter((_, k) => k !== i)
}

function toggleEvent(e: string, on: boolean): void {
  const set = new Set(trg.events)
  if (on) set.add(e)
  else set.delete(e)
  trg.events = ALL_EVENTS.value.filter((x) => set.has(x))
}

/* --------------------------------------------------------------- 保存 */

async function submit(): Promise<void> {
  if (saving.value) return
  const name = (props.objectKind === 'sequence' ? seq.name : props.objectKind === 'type' ? typ.name : trg.name).trim()
  if (!name) {
    ElMessage.warning('名称不能为空')
    return
  }
  saving.value = true
  try {
    // 保存也是 DDL：会话过期了就现连一次再发，不能让"填了半天的表单"败在会话上
    await store.withSid(props.connId, async (sid) => {
      if (props.objectKind === 'sequence') {
        seq.name = name
        seq.schema = props.schema
        // 没动过当前值就别碰它（null = 不动，主进程会跳过 setval）
        if (seq.current === loadedCurrent.value) seq.current = null
        seq.ownedBy =
          ownedTable.value && ownedColumn.value
            ? { table: ownedTable.value, column: ownedColumn.value }
            : undefined
        await window.api.db.saveSequence(
          sid,
          props.database,
          props.schema,
          plain(seq),
          props.name
        )
      } else if (props.objectKind === 'type') {
        typ.name = name
        typ.schema = props.schema
        if (typ.form === 'enum') typ.labels = (typ.labels ?? []).map((x) => x.trim()).filter(Boolean)
        if (typ.form === 'composite')
          typ.attribs = (typ.attribs ?? []).filter((a) => a.name.trim() && a.type.trim())
        if (typ.form === 'domain') {
          typ.baseType = baseType.value.trim()
          typ.notNull = notNull.value
          typ.defaultExpr = defaultExpr.value.trim() || undefined
        }
        await window.api.db.saveType(sid, props.database, props.schema, plain(typ), props.name)
      } else {
        trg.name = name
        trg.schema = props.schema
        trg.functionSchema = trg.functionSchema || props.schema
        await window.api.db.saveTrigger(
          sid,
          props.database,
          props.schema,
          plain(trg),
          props.name
        )
      }
    })
    ElMessage.success('已保存')
    emit('saved', name)
    emit("close")
  } catch (err) {
    ElMessage.error(msgOf(err))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <EditorFrame @close="emit('close')">
    <!-- 动作放最上面，和表设计 / 角色维护同一位置：左边保存，右边关闭在外壳里 -->
    <template #bar>
      <div class="tb">
        <button
          v-if="!readOnly"
          class="tbtn save"
          :disabled="saving"
          title="执行差异语句"
          @click="submit"
        >
          <el-icon :class="{ 'thbd-spin': saving }"><Loading v-if="saving" /><DocumentChecked v-else /></el-icon>
          <span>{{ saving ? '保存中…' : '保存' }}</span>
        </button>
        <!-- 只读库（达梦的触发器/类型）没有可点的动作，但也把这条留着，
             免得顶栏空着让人以为按钮没渲染出来 -->
        <span v-else class="tbtn ro" title="这个库的对象在这里只能查看">只读</span>
      </div>
    </template>
    <div class="nv-tabs">
      <button class="nv-tab" :class="{ on: tab === 'general' }" @click="tab = 'general'">常规</button>
      <button
        v-if="hasDefinition"
        class="nv-tab"
        :class="{ on: tab === 'definition' }"
        @click="tab = 'definition'"
      >
        原定义
      </button>
    </div>

    <!-- 读定义时表单里是默认值 / 空值，用不透明的面板底，只留转圈和一句说明 -->
    <div
      v-loading="loading"
      element-loading-text="正在读取对象定义…"
      element-loading-background="var(--bg-panel)"
      class="body"
    >
      <div v-show="tab === 'general'">
      <!-- ---------------------------------------------------------- 序列 -->
      <el-form v-if="objectKind === 'sequence'" class="seq" label-width="132px" label-position="left">
        <el-form-item label="名称">
          <el-input v-model="seq.name" :disabled="!isNew && kind === 'dm'" placeholder="序列名" />
        </el-form-item>
        <el-form-item v-if="seq.owner" label="所有者">
          <el-input :model-value="seq.owner" disabled />
        </el-form-item>
        <el-form-item label="增量 Increment">
          <el-input-number v-model="seq.increment" :min="1" controls-position="right" class="num" />
        </el-form-item>
        <el-form-item label="当前值 Current">
          <el-input-number
            v-model="seq.current"
            :controls="false"
            class="num"
            placeholder="读不到就留空"
          />
        </el-form-item>
        <!-- Oracle 的序列没有"改起始值"这回事：CREATE 时能带 START WITH，之后只能
             RESTART 改当前值。编辑态把它藏起来，免得改了半天不生效。 -->
        <el-form-item v-if="kind !== 'oracle' || isNew" label="起始值 Start">
          <el-input-number v-model="seq.start" :controls="false" class="num" />
        </el-form-item>
        <el-form-item label="最小值 Minimum">
          <el-input-number v-model="seq.min" :controls="false" class="num" />
        </el-form-item>
        <el-form-item label="最大值 Maximum">
          <el-input-number v-model="seq.max" :controls="false" class="num" />
        </el-form-item>
        <el-form-item label="缓存 Cache">
          <el-input-number v-model="seq.cache" :min="1" controls-position="right" class="num" />
        </el-form-item>
        <el-form-item label="循环 Cycled">
          <el-checkbox v-model="seq.cycled">到最大值后从头再来</el-checkbox>
        </el-form-item>
        <!-- OWNED BY 是 PG / 金仓的私有语法；MariaDB / Oracle / MSSQL / 达梦都没有 -->
        <template v-if="kind === 'postgres' || kind === 'kingbase'">
          <el-form-item label="OWNED BY 表">
            <el-select v-model="ownedTable" clearable filterable placeholder="（没有）" @change="onOwnedTable">
              <el-option v-for="t in tables" :key="t" :label="t" :value="t" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="ownedTable" label="OWNED BY 列">
            <el-select v-model="ownedColumn" clearable filterable placeholder="（没有）">
              <el-option v-for="c in ownedColumns" :key="c" :label="c" :value="c" />
            </el-select>
          </el-form-item>
        </template>
      </el-form>

      <!-- ---------------------------------------------------------- 类型 -->
      <el-form v-else-if="objectKind === 'type'" label-width="132px" label-position="left">
        <el-form-item label="名称">
          <el-input v-model="typ.name" :disabled="readOnly" placeholder="类型名" />
        </el-form-item>
        <el-form-item label="形式">
          <el-radio-group v-if="isNew" v-model="typ.form">
            <el-radio-button value="enum">枚举</el-radio-button>
            <el-radio-button value="composite">复合</el-radio-button>
            <el-radio-button value="domain">域</el-radio-button>
          </el-radio-group>
          <!--
            已有类型不摆一排禁用按钮：EP 的按钮组禁用后选中态也跟着变灰，
            看起来像"什么都没选"。这里直接写死一行字，不给误读的机会。
          -->
          <template v-else>
            <span class="form-name">{{ FORM_LABEL[typ.form] ?? typ.form }}</span>
            <span class="note">形式建好之后改不了</span>
          </template>
        </el-form-item>

        <template v-if="typ.form === 'enum'">
          <div class="field">
            <span class="lb">枚举值</span>
            <div class="list">
              <div v-for="(_, i) in typ.labels" :key="i" class="row">
                <el-input v-model="typ.labels![i]" size="small" :disabled="readOnly" placeholder="值" />
                <button v-if="!readOnly" class="del" title="删除这个值" @click="removeLabel(i)">
                  <el-icon><Delete /></el-icon>
                </button>
              </div>
              <el-button v-if="!readOnly" size="small" :icon="Plus" @click="addLabel">
                加一个值
              </el-button>
              <p v-if="!isNew && !readOnly" class="note">
                PostgreSQL 只能追加枚举值，删不掉 —— 删要新建类型再把列迁过去
              </p>
            </div>
          </div>
        </template>

        <template v-else-if="typ.form === 'composite' || typ.form === 'collection'">
          <div class="field">
            <span class="lb">属性</span>
            <div class="list">
              <div v-for="(a, i) in typ.attribs" :key="i" class="row">
                <el-input v-model="a.name" size="small" :disabled="readOnly" placeholder="属性名" />
                <el-input
                  v-model="a.type"
                  size="small"
                  :disabled="readOnly"
                  placeholder="int4 / text / varchar(20)"
                />
                <button v-if="!readOnly" class="del" title="删除这个属性" @click="removeAttr(i)">
                  <el-icon><Delete /></el-icon>
                </button>
              </div>
              <el-button v-if="!readOnly" size="small" :icon="Plus" @click="addAttr">
                加一个属性
              </el-button>
            </div>
          </div>
        </template>

        <template v-else-if="typ.form === 'domain'">
          <el-form-item label="基类型">
            <el-input
              v-model="baseType"
              :disabled="!isNew || readOnly"
              placeholder="text / int4 / numeric(10,2)"
            />
          </el-form-item>
          <el-form-item label="NOT NULL">
            <el-checkbox v-model="notNull" :disabled="readOnly">不允许为空</el-checkbox>
          </el-form-item>
          <el-form-item label="默认值">
            <el-input v-model="defaultExpr" :disabled="readOnly" placeholder="留空 = 没有默认值" />
          </el-form-item>
        </template>

        <p v-if="readOnly" class="note block">
          这个数据库的自定义类型在这里只能查看，不能直接改 —— 改的话请用查询标签手写 DDL。
        </p>
      </el-form>

      <!-- -------------------------------------------------------- 触发器 -->
      <el-form v-else label-width="132px" label-position="left">
        <el-form-item label="启用">
          <el-switch v-model="trg.enabled" :disabled="isMysqlLike(kind)" />
          <span v-if="isMysqlLike(kind)" class="note">MySQL 不能单独启停触发器</span>
        </el-form-item>
        <el-form-item label="名称">
          <el-input v-model="trg.name" placeholder="触发器名" />
        </el-form-item>
        <el-form-item label="表名">
          <el-select v-model="trg.table" filterable placeholder="选一张表" @change="onTriggerTable">
            <el-option v-for="t in tables" :key="t" :label="t" :value="t" />
          </el-select>
        </el-form-item>

        <template v-if="!isMysqlLike(kind)">
          <el-form-item label="For Each">
            <el-radio-group v-model="trg.level">
              <el-radio-button value="ROW">ROW</el-radio-button>
              <el-radio-button value="STATEMENT">STATEMENT</el-radio-button>
            </el-radio-group>
          </el-form-item>
        </template>

        <el-form-item label="Fire">
          <el-select v-model="trg.timing" class="sel">
            <el-option v-for="t in TIMINGS" :key="t" :label="t" :value="t" />
          </el-select>
        </el-form-item>

        <el-form-item label="事件">
          <div class="events">
            <el-checkbox
              v-for="e in ALL_EVENTS"
              :key="e"
              :model-value="trg.events.includes(e)"
              @update:model-value="(v: any) => toggleEvent(e, !!v)"
            >{{ e }}</el-checkbox>
          </div>
        </el-form-item>

        <el-form-item v-if="trg.events.includes('update') && !isMysqlLike(kind)" label="Update Of">
          <el-select
            v-model="trg.updateColumns"
            multiple
            filterable
            collapse-tags
            placeholder="不选 = 任何列改动都触发"
          >
            <el-option v-for="c in tableColumns" :key="c" :label="c" :value="c" />
          </el-select>
        </el-form-item>

        <el-form-item v-if="!isMysqlLike(kind)" label="When">
          <el-input v-model="trg.when" type="textarea" :rows="2" placeholder="可选，例如 old.status is distinct from new.status" />
        </el-form-item>

        <template v-if="!isMysqlLike(kind)">
          <el-form-item label="函数">
            <el-select v-model="trg.functionName" filterable allow-create placeholder="执行哪个函数">
              <el-option v-for="f in functions" :key="f" :label="f" :value="f" />
            </el-select>
          </el-form-item>
          <el-form-item label="参数">
            <el-input v-model="trg.args" placeholder="留空 = 没有参数；多个用逗号分隔" />
          </el-form-item>
        </template>

        <el-form-item v-else label="触发器体">
          <el-input
            v-model="trg.body"
            type="textarea"
            :rows="8"
            spellcheck="false"
            class="mono"
            placeholder="BEGIN … END"
          />
        </el-form-item>

        <p v-if="readOnly" class="note block">
          这个数据库的触发器在这里只能查看，不能直接改 —— 改的话请用查询标签手写 DDL。
        </p>
      </el-form>
      </div>

      <div v-if="hasDefinition" v-show="tab === 'definition'" class="definition-pane">
        <div class="definition-head">对象当前的完整定义</div>
        <pre class="definition selectable">{{ trg.definition }}</pre>
        <p class="note block">这一页是只读的：改定义请在「常规」页里调整属性后保存。</p>
      </div>
    </div>
  </EditorFrame>
</template>

<style scoped>
.body {
  min-height: 120px;
}
/* 只读提示：占住"保存"那个位置，颜色压淡，不能点 */
.tbtn.ro {
  color: var(--text-faint);
  cursor: default;
}
/*
 * 序列表单：所有控件同一个宽度。
 *
 * 之前 el-input-number 用默认宽（带步进器的那两个更窄），el-input 撑满整行，
 * 一列下来长短参差，浅色白底上看得特别乱。统一成 220px，右边缘齐一条线。
 */
.seq :deep(.el-form-item__content) > .el-input,
.seq :deep(.el-form-item__content) > .el-input-number,
.seq :deep(.el-form-item__content) > .el-select {
  width: 220px;
}
.num {
  width: 220px;
}
.sel {
  width: 220px;
}
.note {
  margin-left: 8px;
  color: var(--text-faint);
  font-size: 11px;
}
.form-name {
  font-size: 12.5px;
  color: var(--text);
}
.note.block {
  display: block;
  margin: 4px 0 0;
  line-height: 1.7;
}
/* 和上面 el-form 的 label 对齐：132 + 8 = 140px 处开始放内容 */
.field {
  display: flex;
  gap: 8px;
  margin-bottom: 10px;
}
.lb {
  flex: none;
  width: 132px;
  padding-top: 4px;
  font-size: 12.5px;
  color: var(--text-dim);
  text-align: right;
}
.list {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
}
.row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
}
.del {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
}
.del:hover {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
}
.events {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
.definition {
  max-height: 160px;
  margin: 0;
  padding: 8px 10px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.mono :deep(.el-textarea__inner) {
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
}

/* 和 Navicat 对齐的内页签：常规 / 原定义 */
.definition-head {
  font-size: 12px;
  color: var(--text-dim);
}
.definition-pane .definition {
  flex: 1;
  max-height: none;
}
</style>
