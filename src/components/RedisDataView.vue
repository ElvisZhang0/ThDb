<script setup lang="ts">
/**
 * Redis 数据浏览（对齐 Navicat 的 Redis 视图）。
 *
 * 上下两栏：上面是 key 列表（按冒号分层、可展开收起），下面是选中 key 的详情表单
 * （键名 / 类型 / 值 / TTL 都可编辑，保存写回 Redis）。
 *
 * 为什么单独做组件、而不是塞进 ResultGrid：
 * ResultGrid 是「关系表的二维行列 + 单元格编辑」，Redis 的 key 树、整键覆盖写、
 * TTL 下拉、多行值文本全都跟它无关。硬塞进去要给那个 4600 行的组件再加一套
 * 只有 Redis 才走的分支，早晚把表格带坏。独立组件自己管自己的数据和状态。
 *
 * 写语义：复杂类型（hash/list/set/zset）保存时是**整键覆盖**（DEL + 重写），
 * 和 Navicat 一致；后端 redisPut 就是这么实现的。界面上会明确提示这一点。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useAppStore } from '../stores/app'
import type { RedisKvPreview, RedisValue, RedisWriteOp } from '../../electron/types'
import { copyText, openContextMenu, type MenuEntry } from '../utils/contextMenu'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  connId: string
  /** 逻辑库序号，如 '0' / 'db3' */
  db: string
  /** 单 key 标签：进来就选中这个 key；库概览标签为空 */
  key?: string
}>()

const store = useAppStore()

/* ---------------------------------------------------------------- 数据 */

/** 后端一次 SCAN 最多给 300 个，够了就停；cursor 非 0 表示还有 */
const PAGE_LIMIT = 300
const rows = ref<RedisKvPreview[]>([])
const cursor = ref('0')
const more = ref(false)
const loading = ref(false)
const loadError = ref('')
/** 列表读完后记一次时间，Navicat 那条「上次更新时间」 */
const loadedAt = ref<Date | null>(null)

async function loadList(reset = true): Promise<void> {
  if (!props.connId) return
  loading.value = true
  loadError.value = ''
  try {
    // 后端 MATCH 是 glob，传「model」只会精确匹配 key=model，不是「包含」。
    // 所以后端一律扫 '*'，关键字在 shown 里做 includes 过滤。
    const page = await store.withSid(props.connId, (sid) =>
      window.api.redis.kv(sid, props.db, reset ? '0' : cursor.value, '*', PAGE_LIMIT)
    )
    rows.value = reset ? page.rows : [...rows.value, ...page.rows]
    cursor.value = page.cursor
    more.value = !!page.more
    loadedAt.value = new Date()
  } catch (err) {
    loadError.value = (err as Error).message
  } finally {
    loading.value = false
  }
}

/** 一直 SCAN 到游标归零。几万 key 的库会多花几秒，所以按钮上写清楚 */
async function loadAll(): Promise<void> {
  if (!props.connId) return
  loading.value = true
  loadError.value = ''
  try {
    const acc: RedisKvPreview[] = []
    let cur = '0'
    do {
      const page = await store.withSid(props.connId, (sid) =>
        window.api.redis.kv(sid, props.db, cur, '*', PAGE_LIMIT)
      )
      acc.push(...page.rows)
      cur = page.cursor
      if (!page.more || cur === '0' || !page.rows.length) break
    } while (true)
    rows.value = acc
    cursor.value = cur
    more.value = cur !== '0'
    loadedAt.value = new Date()
  } catch (err) {
    loadError.value = (err as Error).message
  } finally {
    loading.value = false
  }
}

/* ---------------------------------------------------------------- 过滤 */

const pattern = ref('')
const typeFilter = ref('')
const TYPE_OPTIONS = ['string', 'hash', 'list', 'set', 'zset', 'stream']
const shown = computed(() => {
  const kw = pattern.value.trim().toLowerCase()
  const t = typeFilter.value
  return rows.value.filter(
    (r) => (!t || r.type === t) && (!kw || r.key.toLowerCase().includes(kw))
  )
})

/**
 * 搜索就是本地过滤 —— shown 已经对 pattern 做 includes 了，没必要再 SCAN 一遍。
 * 但如果还有 key 没拉回来（more），提醒一句，免得用户以为"搜不到 = 库里没有"。
 */
function applySearch(): void {
  if (more.value && !shown.value.length && pattern.value.trim()) {
    ElMessage.info('只在已加载的 key 里搜索；点「获取全部」可搜整个库')
  }
}

/* ---------------------------------------------------------------- 分组树 */

/**
 * 把扁平 key 按冒号切成树。
 *
 * 中间节点是「分组」（带计数），叶子是真实 key。和 Navicat 的展示一致：
 * `modelCause:DK_GYYD:...` 会先看到 modelCause (n)，点开再看到下一层。
 * 没有冒号的 key 直接当叶子，不凭空造一层分组。
 */
interface GroupNode {
  id: string
  label: string
  kind: 'group' | 'key'
  prefix: string
  count: number
  key?: string
  row?: RedisKvPreview
  children: GroupNode[]
}

const expanded = ref<Set<string>>(new Set())
const flatMode = ref(false)

function buildTree(list: RedisKvPreview[]): GroupNode[] {
  const root: GroupNode[] = []
  const groups = new Map<string, GroupNode>()
  for (const row of list) {
    // 连续冒号（modelSimulation::DK_...）会产生空段，空段不该单独占一层
    // —— 展开后只看到「▶ (n)」没人知道那是什么。跳过空段，最后一段仍是 key。
    const segs = row.key.split(':').filter((s) => s.length > 0)
    if (!segs.length) continue
    let level = root
    let prefix = ''
    segs.forEach((seg, i) => {
      const last = i === segs.length - 1
      prefix = prefix ? prefix + ':' + seg : seg
      if (last) {
        level.push({
          id: 'k:' + row.key,
          label: seg,
          kind: 'key',
          prefix,
          count: 1,
          key: row.key,
          row,
          children: []
        })
        return
      }
      let g = groups.get(prefix)
      if (!g) {
        g = {
          id: 'g:' + prefix,
          label: seg,
          kind: 'group',
          prefix,
          count: 0,
          children: []
        }
        groups.set(prefix, g)
        level.push(g)
      }
      g.count++
      level = g.children
    })
  }
  return root
}

const tree = computed(() => (flatMode.value ? [] : buildTree(shown.value)))

/** 深度优先摊平成可见行（只含展开的分组） */
const visibleRows = computed(() => {
  if (flatMode.value) {
    return shown.value.map((row) => ({
      node: {
        id: 'k:' + row.key,
        label: row.key,
        kind: 'key' as const,
        prefix: row.key,
        count: 1,
        key: row.key,
        row,
        children: []
      } satisfies GroupNode,
      depth: 0
    }))
  }
  const out: { node: GroupNode; depth: number }[] = []
  const walk = (nodes: GroupNode[], depth: number): void => {
    for (const n of nodes) {
      out.push({ node: n, depth })
      if (n.kind === 'group' && expanded.value.has(n.id)) walk(n.children, depth + 1)
    }
  }
  walk(tree.value, 0)
  return out
})

function toggleGroup(node: GroupNode): void {
  const next = new Set(expanded.value)
  if (next.has(node.id)) next.delete(node.id)
  else next.add(node.id)
  expanded.value = next
}

function expandAll(): void {
  const next = new Set<string>()
  const walk = (nodes: GroupNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'group') {
        next.add(n.id)
        walk(n.children)
      }
    }
  }
  walk(tree.value)
  expanded.value = next
}

function collapseAll(): void {
  expanded.value = new Set()
}

/** 展开/收起是同一个按钮的两档：只要还有分组展开着，点一下就全收起 */
const anyExpanded = computed(() => expanded.value.size > 0)
function toggleExpandAll(): void {
  if (anyExpanded.value) collapseAll()
  else expandAll()
}

/* ---------------------------------------------------------------- 详情表单 */

const selectedKey = ref('')
const detail = ref<RedisValue | null>(null)
const detailLoading = ref(false)
const detailError = ref('')
/** 值编辑框的内容。string 用原文；复杂类型用可编辑的多行文本（见下方 formatRows） */
const editValue = ref('')
/** 复杂类型的行编辑：[原始字段, 可编辑值] 的二维表 */
const editRows = ref<string[][]>([])
const editTtl = ref('')
const editKeyName = ref('')
const detailDirty = ref(false)
const saving = ref(false)

const isString = computed(() => detail.value?.type === 'string')
const isStream = computed(() => detail.value?.type === 'stream')
const isCollection = computed(
  () => !isString.value && !isStream.value && !!detail.value
)

function ttlToInput(ttl: number): string {
  return ttl === -1 ? '' : String(ttl)
}

/** 把详情行的「展示用」文本填进可编辑缓冲 */
function fillDetail(v: RedisValue): void {
  detail.value = v
  editKeyName.value = v.key
  editTtl.value = ttlToInput(v.ttl)
  if (v.type === 'string') {
    editValue.value = v.text ?? (v.rows[0]?.[0] != null ? String(v.rows[0][0]) : '')
    editRows.value = []
  } else {
    editValue.value = ''
    editRows.value = v.rows.map((r) => r.map((c) => (c == null ? '' : String(c))))
  }
  detailDirty.value = false
}

async function selectKey(key: string): Promise<void> {
  if (!props.connId) return
  selectedKey.value = key
  detailLoading.value = true
  detailError.value = ''
  try {
    const v = await store.withSid(props.connId, (sid) =>
      window.api.redis.value(sid, props.db, key)
    )
    fillDetail(v)
  } catch (err) {
    detail.value = null
    detailError.value = (err as Error).message
  } finally {
    detailLoading.value = false
  }
}

watch(
  () => [props.connId, props.db, props.key],
  () => {
    void loadList(true)
    if (props.key) void selectKey(props.key)
  }
)

function markDirty(): void {
  detailDirty.value = true
}

/** 类型变了才需要重选：这里类型只读，改名 / 改值 / 改 TTL 都标脏 */
watch([editKeyName, editTtl], () => {
  if (detail.value) markDirty()
})

/* ---------------------------------------------------------------- 写回 */

async function saveDetail(): Promise<void> {
  const v = detail.value
  if (!v || !props.connId || saving.value) return
  if (isStream.value) {
    ElMessage.warning('stream 类型暂不支持写回，只能查看')
    return
  }
  if (v.truncated) {
    ElMessage.error('这个值被截断了，保存会把截断后的内容写回去、毁掉原文。请通过其它工具编辑')
    return
  }

  // 先改名，后续 put/expire 都用新名字 —— 不然改名之后值写到旧 key 上去了
  const newName = editKeyName.value.trim()
  if (!newName) {
    ElMessage.warning('键名不能为空')
    return
  }
  saving.value = true
  try {
    if (newName !== v.key) {
      await store.withSid(props.connId, (sid) =>
        window.api.redis.rename(sid, props.db, v.key, newName)
      )
    }
    const finalKey = newName
    let changed = false
    if (isString.value) {
      if (editValue.value !== (v.text ?? '')) changed = true
    } else if (isCollection.value) {
      // 整键覆盖：用 rows 是否和读回来的原文一致来判断要不要写
      const orig = v.rows.map((r) => r.map((c) => (c == null ? '' : String(c))))
      changed = JSON.stringify(editRows.value) !== JSON.stringify(orig)
    }
    if (changed) {
      const op: RedisWriteOp = {
        db: props.db,
        key: finalKey,
        type: v.type as RedisWriteOp['type']
      }
      if (isString.value) op.value = editValue.value
      else op.rows = editRows.value.map((r) => [...r])
      await store.withSid(props.connId, (sid) => window.api.redis.put(sid, op))
    }
    const ttlInput = editTtl.value.trim()
    const wantTtl = ttlInput === '' ? -1 : Number(ttlInput)
    if (ttlInput && (!Number.isInteger(wantTtl) || wantTtl < 0)) {
      throw new Error('TTL 请输入非负整数秒数，留空表示永不过期')
    }
    if (wantTtl !== v.ttl) {
      await store.withSid(props.connId, (sid) =>
        window.api.redis.expire(sid, props.db, finalKey, wantTtl)
      )
    }
    ElMessage.success(`已保存「${finalKey}」`)
    selectedKey.value = finalKey
    await selectKey(finalKey)
    await loadList(true)
    detailDirty.value = false
  } catch (err) {
    ElMessage.error((err as Error).message)
  } finally {
    saving.value = false
  }
}

function revertDetail(): void {
  if (detail.value) fillDetail(detail.value)
}

/* ---------------------------------------------------------------- 列表动作 */

async function deleteKey(key: string): Promise<void> {
  try {
    await ElMessageBox.confirm(`删除 key「${key}」？删除后无法恢复。`, '删除 Redis key', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      confirmButtonClass: 'el-button--danger'
    })
  } catch {
    return
  }
  try {
    await store.withSid(props.connId, (sid) => window.api.redis.del(sid, props.db, [key]))
    ElMessage.success('已删除')
    if (selectedKey.value === key) {
      detail.value = null
      selectedKey.value = ''
    }
    await loadList(true)
  } catch (err) {
    ElMessage.error((err as Error).message)
  }
}

async function renameKey(key: string): Promise<void> {
  let to = ''
  try {
    const a = await ElMessageBox.prompt(`把「${key}」改成：`, '重命名 key', {
      confirmButtonText: '改名',
      cancelButtonText: '取消',
      inputValue: key
    })
    to = a.value?.trim() ?? ''
  } catch {
    return
  }
  if (!to || to === key) return
  try {
    await store.withSid(props.connId, (sid) => window.api.redis.rename(sid, props.db, key, to))
    ElMessage.success(`已改名为「${to}」`)
    if (selectedKey.value === key) selectedKey.value = to
    await loadList(true)
  } catch (err) {
    ElMessage.error((err as Error).message)
  }
}

function onRowContext(e: MouseEvent, row: RedisKvPreview): void {
  const items: MenuEntry[] = [
    { label: '查看完整内容', action: () => void selectKey(row.key) },
    { label: '复制 key 名', action: () => void copyText(row.key) },
    { separator: true },
    { label: '重命名 key…', action: () => void renameKey(row.key) },
    { label: '删除 key', danger: true, action: () => void deleteKey(row.key) }
  ]
  openContextMenu(e, items)
}

onMounted(() => {
  void loadList(true)
  if (props.key) void selectKey(props.key)
})
</script>

<template>
  <div class="redis-view">
    <!-- 上半：key 列表 -->
    <section class="keys-pane">
      <div class="bar">
        <el-select v-model="typeFilter" size="small" class="type-sel" placeholder="所有类型" clearable>
          <el-option label="所有类型" value="" />
          <el-option v-for="t in TYPE_OPTIONS" :key="t" :label="t" :value="t" />
        </el-select>
        <el-input
          v-model="pattern"
          size="small"
          class="find-inp"
          placeholder="键包含"
          clearable
          @keyup.enter="applySearch"
        >
          <template #prefix><UiIcon name="tune" :size="14" /></template>
        </el-input>
        <button type="button" class="tbtn" :disabled="loading" @click="applySearch">搜索</button>
        <span class="bar-sep" />
        <!--
          两个图标按钮，各自是一组互斥动作的切换：
          · 树形 ⇄ 展平：图标画「点下去会变成的形态」，title 写动作
          · 展开 ⇄ 收起：照树节点的惯例，收起态显示 ▶（点下去展开），
            展开态显示 ▼（点下去收起）。不用 + / − —— 那两个图标在这套
            界面里专门表示「新增 / 删除」，跟展开完全两码事，放一起会误读。
            展平模式下没有分组，按钮禁用。
        -->
        <button
          type="button"
          class="tbtn icon-btn"
          :title="flatMode ? '切回树形分组' : '展平 key（不分组）'"
          @click="flatMode = !flatMode"
        >
          <UiIcon :name="flatMode ? 'tree' : 'list'" />
        </button>
        <!-- 两组动作之间隔一条竖线：两个纯图标按钮紧贴时会被看成一个复合图标。
             展平模式下没有分组，展开/收起按钮连分隔线一起收掉 —— 留一个灰按钮
             既按不动、又和旁边的视图按钮挤在一起，纯属干扰。 -->
        <template v-if="!flatMode">
          <span class="bar-sep" />
          <button
            type="button"
            class="tbtn icon-btn"
            :disabled="!tree.length"
            :title="anyExpanded ? '收起全部分组' : '展开全部分组'"
            @click="toggleExpandAll"
          >
            <UiIcon :name="anyExpanded ? 'caret-down' : 'caret-right'" />
          </button>
        </template>
        <span class="grow" />
        <span class="updated" v-if="loadedAt">
          上次更新时间 {{ loadedAt.toLocaleTimeString() }}
        </span>
        <button type="button" class="tbtn" :disabled="loading" @click="loadList(true)">
          <UiIcon name="refresh" :size="14" /> 刷新
        </button>
      </div>

      <!--
        注意：容器不能带 .grid。.grid 自带三列模板，套在列表上会把每一行都当成
        一个网格项塞进第一列 —— 右侧两列全空、行高被拉伸。列模板只给表头和每一行。
        树形缩进也只加在键单元格内部：加在行上会改变该行的列宽，各行列线就错开了。
        表头必须和行在同一个滚动容器里并吸顶：放外面时容器有滚动条、表头没有，
        两者宽度差一个滚动条，列线就会错开几个像素。
      -->
      <div class="list">
        <div class="grid head">
          <span>键</span>
          <span>类型</span>
          <span>值</span>
        </div>
        <div
          v-for="vn in visibleRows"
          :key="vn.node.id"
          class="grid row"
          :class="{ sel: vn.node.kind === 'key' && vn.node.key === selectedKey }"
          @click="vn.node.kind === 'group' ? toggleGroup(vn.node) : selectKey(vn.node.key!)"
          @dblclick="vn.node.kind === 'key' ? selectKey(vn.node.key!) : undefined"
          @contextmenu.prevent="vn.node.row && onRowContext($event, vn.node.row)"
        >
          <span class="key-cell" :style="{ paddingLeft: 8 + vn.depth * 16 + 'px' }">
            <template v-if="vn.node.kind === 'group'">
              <span class="caret" :class="{ open: expanded.has(vn.node.id) }">▶</span>
              <span class="gname">{{ vn.node.label }}</span>
              <span class="gcount">({{ vn.node.count }})</span>
            </template>
            <template v-else>
              <span class="caret blank" />
              <span class="kname">{{ vn.node.key }}</span>
            </template>
          </span>
          <span>{{ vn.node.row?.type ?? '' }}</span>
          <span class="val-preview">{{ vn.node.row?.value ?? '' }}</span>
        </div>
        <div v-if="!visibleRows.length && !loading" class="empty">
          {{ loadError || '没有匹配的 key' }}
        </div>
      </div>
      <div class="footbar">
        <button type="button" class="tbtn" :disabled="loading || !more" @click="loadList(false)">
          获取更多
        </button>
        <button type="button" class="tbtn" :disabled="loading" @click="loadAll">获取全部</button>
        <span class="grow" />
        <span class="cnt">{{ shown.length }} 个键{{ more ? '+' : '（已获取所有键）' }}</span>
      </div>
    </section>

    <!-- 下半：详情表单 -->
    <section class="detail-pane">
      <template v-if="detail">
        <div class="detail-bar">
          <span class="dt">{{ detail.type }}</span>
          <!--
            超长 key 名必须能收缩：flex item 默认 min-width:auto，
            一长串不换行的字符会把整条 bar 撑出面板，详情区就冒出横向滚动条。
            让它吃掉剩余宽度、超出省略，完整名字放 title 里。
          -->
          <span class="dt detail-key" :title="detail.key">{{ detail.key }}</span>
          <span class="grow" />
          <button type="button" class="tbtn" :disabled="!detailDirty || saving" @click="revertDetail">
            放弃
          </button>
          <button type="button" class="tbtn primary" :disabled="saving" @click="saveDetail">
            {{ saving ? '保存中…' : '保存' }}
          </button>
        </div>
        <div class="form">
          <label>键名称</label>
          <el-input v-model="editKeyName" size="small" @input="markDirty" />
          <label>类型</label>
          <el-select :model-value="detail.type" size="small" disabled>
            <el-option :label="detail.type" :value="detail.type" />
          </el-select>
          <label>值</label>
          <div class="value-box" :class="{ mono: isString }">
            <el-input
              v-if="isString"
              v-model="editValue"
              type="textarea"
              :rows="9"
              resize="vertical"
              spellcheck="false"
              @input="markDirty"
            />
            <table v-else-if="isCollection" class="rows-table">
              <thead>
                <tr><th>#</th><th v-for="(h, hi) in detail.columns" :key="hi">{{ h }}</th></tr>
              </thead>
              <tbody>
                <tr v-for="(r, ri) in editRows" :key="ri">
                  <td class="num">{{ ri + 1 }}</td>
                  <td v-for="(c, ci) in r" :key="ci">
                    <el-input v-model="editRows[ri][ci]" size="small" @input="markDirty" />
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-else class="readonly">stream 类型暂不支持编辑，只能查看</div>
          </div>
          <p v-if="isCollection" class="hint">
            保存时按整键覆盖写回（先删后建），不是逐条增删改 —— 和 Navicat 的行为一致
          </p>
          <label>TTL</label>
          <el-input
            v-model="editTtl"
            size="small"
            placeholder="留空 = 永不过期"
            @input="markDirty"
          >
            <template #suffix><span class="unit">秒</span></template>
          </el-input>
        </div>
      </template>
      <div v-else class="detail-empty">
        {{ detailError || '选择上面的一个 key，查看并编辑它的内容' }}
      </div>
    </section>
  </div>
</template>

<style scoped>
.redis-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  font-size: 12px;
}
.keys-pane {
  display: flex;
  flex-direction: column;
  flex: 1 1 55%;
  min-height: 160px;
  border-bottom: 1px solid var(--border);
}
.detail-pane {
  flex: 1 1 45%;
  min-height: 180px;
  /* 只留纵向滚动：表单是 minmax(0,1fr) 栅格，本来就不该横向溢出；
     真出现横向条说明有 flex/文本没收缩（如 key 名），藏起来只会掩盖问题，
     所以既修 key 名也在这里兜底，避免整块面板被拖动。 */
  overflow-x: hidden;
  overflow-y: auto;
}
.bar,
.detail-bar,
.footbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--border-soft);
  flex: 0 0 auto;
}
.footbar {
  border-bottom: none;
  border-top: 1px solid var(--border-soft);
}
.grow { flex: 1; }
.type-sel { width: 110px; }
.find-inp { width: 180px; }
.bar-sep { width: 1px; height: 16px; background: var(--border); margin: 0 2px; }
.updated, .cnt { color: var(--text-faint); }
.tbtn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--bg-panel);
  color: var(--text);
  cursor: pointer;
  white-space: nowrap;
}
.tbtn:hover:not(:disabled) { background: var(--bg-hover); }
.tbtn:disabled { opacity: .45; cursor: default; }
/* 纯图标按钮：宽度固定，图标居中，跟旁边的文字按钮等高 */
.icon-btn { width: 26px; padding: 0; justify-content: center; }
.tbtn.on { border-color: var(--accent); color: var(--accent); }
.tbtn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.dt { color: var(--text-faint); }
.dt:first-child { color: var(--accent); font-weight: 600; }
/* key 名可以很长（几百字符）；不设 min-width:0 它就撑破整条 bar → 详情区横向滚动 */
.detail-key { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.grid { display: grid; grid-template-columns: minmax(220px, 1fr) 80px minmax(200px, 1.4fr); }
.grid > * {
  position: relative;
  min-width: 0;
  padding: 3px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 竖线用独立伪元素，跟格子是 span / div、有没有圆角都无关 */
.grid > *::after {
  content: '';
  position: absolute;
  top: 0; right: 0; bottom: 0;
  width: 1px;
  background: var(--border);
  pointer-events: none;
}
.grid.head {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border);
  font-weight: 600;
}
/* 列表容器只是一块滚动区，列模板在 .grid.head / .grid.row 上，别加 .grid */
.list { display: block; flex: 1 1 auto; overflow: auto; min-height: 0; }
.grid.row { cursor: pointer; border-bottom: 1px solid var(--border-soft); }
.grid.row:hover { background: var(--bg-hover); }
.grid.row.sel { background: var(--accent-soft); }
.key-cell { display: flex; align-items: center; gap: 4px; }
.caret { display: inline-block; width: 12px; color: var(--chevron); font-size: 9px; transition: transform .12s; }
.caret.open { transform: rotate(90deg); }
.caret.blank { visibility: hidden; }
.gname { color: var(--text); font-weight: 600; }
.gcount, .val-preview { color: var(--text-faint); }
.val-preview { font-family: var(--font-mono, monospace); }
.empty { padding: 16px; color: var(--text-faint); }

.form {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  gap: 8px;
  align-items: start;
  padding: 10px 12px;
}
.form > label { line-height: 26px; color: var(--text-faint); }
.value-box {
  border: 1px solid var(--border);
  border-radius: 3px;
  padding: 4px;
  min-height: 80px;
}
.value-box.mono { font-family: var(--font-mono, monospace); }
.value-box :deep(.el-textarea__inner) {
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  line-height: 1.5;
  min-height: 150px;
  /* 序列化 JSON 是一长串没有空格的字符，textarea 默认不会断行 → 底部横向滚动。
     break-all 强制按字符折行，横向就不滚了；纵向仍可滚。 */
  word-break: break-all;
  overflow-x: hidden;
}
.rows-table { width: 100%; border-collapse: collapse; }
.rows-table th, .rows-table td {
  border: 1px solid var(--border-soft);
  padding: 2px 4px;
  text-align: left;
}
.rows-table th { background: var(--bg-panel); color: var(--text-faint); }
.rows-table td.num { width: 32px; text-align: center; color: var(--text-faint); }
.readonly { padding: 10px; color: var(--text-faint); }
.hint { grid-column: 2; margin: -2px 0 0; color: var(--text-faint); }
.unit { color: var(--text-faint); }
.detail-empty { padding: 24px; color: var(--text-faint); text-align: center; }
</style>
