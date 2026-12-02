<script setup lang="ts">
/**
 * 连接树上的小图标（字形部分）。
 *
 * 注意：**连接节点不归这里画**。四种库的品牌 logo 是外部资源，走 DbBrand 组件。
 *
 * 为什么自己画 SVG 而不用图标库：图标库里没有"数据库圆柱/表/视图/主键"这一组
 * 语义刚好对上的图标，强行凑会用出一堆似是而非的形状。这里总共十几个 16×16 的
 * 图形，手写反而更整齐，也不用多引一个依赖。
 *
 * 配色分两档（参考 Navicat 的树）：
 *   ① **容器**（库 / 模式）一律中性灰 —— 容器是导航用的，不管是不是当前库
 *      都不着色，彩色化了会把下面真正的对象盖掉；
 *   ② **分类**（数据表 / 数据视图 / 函数）给实心彩色，因为它们长得一样（都是
 *      一排文件），不给颜色就只能靠读字；
 *   ③ **对象**（表 / 视图 / 字段 / 主键）回到单色线条 —— 一个模式里几百个表名，
 *      每个都是彩块的话整棵树会变成调色板。
 *
 * ── 清晰度约束（改坐标前必读）──────────────────────────────────────
 * 图标按 **16 单位 = 16px** 设计，默认 size 也是 16，缩放比 1:1。
 * 之前是 14px 渲染 16 viewBox（0.875 倍），所有竖线都落在亚像素位置，
 * 抗锯齿把 1px 的线摊成 2px 灰边，整棵树看起来发毛、有毛刺。
 *
 * 三条硬规则：
 *   ① **线条一律 1px**（原先写的 1.5）。本机实测 DPR = 1（1920×1080 / 100%），
 *      1.5px 的描边无论坐标怎么摆都必然跨两个像素：一个整像素 + 一个半透明的，
 *      于是每条边都自带一圈灰边，看起来又糊又"粗细不一"。改成 1px 之后，
 *      DPR=1 时压满一个像素；DPR=2 时正好两个像素，两种屏都干净。
 *   ② **直边坐标落在 .5 上**（y=6.5 而不是 6.05），线心压在像素中心，
 *      边缘正好落在像素边界 —— 不产生半透明的灰边。
 *   ③ **不要靠 opacity 调轻重**。半透明的线在 16px 下先是"看着更细"，
 *      然后才是"看着更淡"，而用户读到的第一个信息是粗细。要分主次就改位置或
 *      改长度，别改透明度。
 * 改任何 path 之后请对着 16px 实际渲染看一眼（scripts/menu-icon-probe.cjs
 * 会把图形按真像素渲染再 8× 最近邻放大），不要只看设计稿的放大图。
 */
type IconKind =
  | 'database'
  | 'schema'
  /* 库级对象：表空间 / 数据文件 / 用户 / 角色（达梦这类库的"库 → 四类并列"） */
  | 'tablespace'
  | 'file'
  | 'user'
  | 'role'
  | 'table'
  | 'view'
  | 'column'
  | 'key'
  | 'function'
  | 'cat-table'
  | 'cat-view'
  | 'cat-matview'
  | 'cat-function'
  | 'cat-sequence'
  | 'cat-type'
  | 'cat-trigger'
  | 'cat-procedure'
  | 'cat-package'
  | 'cat-synonym'
  | 'cat-event'
  /* 查询：本机保存的 SQL，不是库里的对象 —— 树上有分类和条目两层，各要一个形状 */
  | 'cat-query'
  | 'query'
  | 'sequence'
  | 'type'
  | 'trigger'
  | 'procedure'
  | 'package'
  | 'synonym'
  | 'event'
  /** 矢量表：按几何类型分四种，取代通用表图标 —— 树上一眼能分出点 / 线 / 面 */
  | 'vec-point'
  | 'vec-line'
  | 'vec-polygon'
  | 'vec-geom'

const props = withDefaults(
  defineProps<{
    kind: IconKind
    /** 默认 16：与 viewBox 的 16 单位 1:1，缩放比是整数，描边才不糊 */
    size?: number
  }>(),
  { size: 16 }
)

/** 分类图标的实心色：表 / 视图同蓝（本来就是一类东西），函数用琥珀把"可调用"标出来 */
const CAT_COLOR: Record<string, string> = {
  'cat-table': '#4a90d9',
  'cat-view': '#4a90d9',
  // 物化视图：红橙，跟触发器那个红拉开一档
  'cat-matview': '#e2673c',
  'cat-function': '#e0a13c',
  // 序列 / 类型 / 触发器各给一个色相，和"表视图函数"那三个的色相拉开
  'cat-sequence': '#6366f1',
  'cat-type': '#0d9488',
  'cat-trigger': '#d9553f',
  // 存储过程 / 包 / 同义词 / 事件：四个色相都跟上面拉开，且不撞表和视图的蓝
  'cat-procedure': '#2f9e6e',
  'cat-package': '#8b5cf6',
  'cat-synonym': '#64748b',
  'cat-event': '#0284c7',
  // 查询：青绿。类型那边已经占了深青 #0d9488，这里亮一档免得两者看成同一个
  'cat-query': '#14b8a6'
}

const catColor = () => CAT_COLOR[props.kind] ?? '#4a90d9'
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 16 16"
    fill="none"
    class="db-icon"
    aria-hidden="true"
  >
    <!-- 库：圆柱。顶面椭圆 + 两条侧边 —— 16px 下中间的腰线只会糊成一团，去掉。
         不带底色：当前库不靠图标着色表示，避免整棵树出现「有的库是绿的」。 -->
    <g v-if="kind === 'database'">
      <ellipse
        cx="8"
        cy="3.5"
        rx="5.5"
        ry="2"
        stroke="currentColor"
        stroke-width="1"
        fill="none"
      />
      <path
        d="M2.5 3.5v9.5c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2V3.5"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="round"
        fill="none"
      />
    </g>

    <!-- 模式：文件夹。
         「叠起来的层」这个思路听着对（模式 = 库里的一层命名空间），但 14px 下
         试过三版都失败：三条横杠糊成一坨、两张卡片错位读成一个小方块、等距斜片
         压成菱形。这个尺寸能画清的只有方框 / 圆柱 / 文件夹这一档简单形状，所以
         回到文件夹 —— Navicat、DBeaver 对 schema 也是这么画的，看的人不用二次解释。
         分类节点已经改成实心色块，不会跟这里的线条文件夹撞。

         两点改过的：
         · **不填底色**。原来垫了 10% 的 currentColor，在菜单那种灰字里会变成一块
           比字还显眼的浅灰，读起来像"这一项被选中了"。
         · 直边全部落在 .5 上（3.5 / 5.5 / 12.5），横竖线才是 1px 实心；
           原来的圆角是 r=1.5 的弧，弧本身带抗锯齿，16px 下边缘发毛。 -->
    <g
      v-else-if="kind === 'schema'"
      stroke="currentColor"
      stroke-width="1"
      stroke-linejoin="round"
    >
      <path
        d="M2.5 3.5H6.1l1.3 2h6.1v5.9a1.1 1.1 0 0 1-1.1 1.1H3.6a1.1 1.1 0 0 1-1.1-1.1z"
        fill="none"
      />
    </g>

    <!-- 分类 · 数据表：实心蓝块 + 白色表头线和分栏线。
         三个分类统一成"实心色块 + 白色符号"，重量才一致；不然实心的函数图标
         会比虚线的视图图标重出一截，眼睛先被它吸走。
         矩形边界用整数（2 / 14），边缘才落在像素边界上，不发虚 -->
    <g v-else-if="kind === 'cat-table'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path d="M2 6.5h12" stroke="#fff" stroke-width="1" opacity=".94" />
      <path d="M6.5 6.5v7.5" stroke="#fff" stroke-width="1" opacity=".7" />
    </g>

    <!-- 分类 · 数据视图：同款蓝块，符号换成眼睛 —— 视图是"看到的东西"，不是数据本身 -->
    <g v-else-if="kind === 'cat-view'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <ellipse cx="8" cy="8" rx="4.2" ry="2.5" stroke="#fff" stroke-width="1.25" fill="none" />
      <circle cx="8" cy="8" r="1.35" fill="#fff" />
    </g>

    <!-- 分类 · 物化视图：红块 + 眼睛 + 底边实线 —— 和普通视图同形，靠"落地那条线"区分 -->
    <g v-else-if="kind === 'cat-matview'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <ellipse cx="8" cy="7.2" rx="4" ry="2.2" stroke="#fff" stroke-width="1.15" fill="none" />
      <circle cx="8" cy="7.2" r="1.15" fill="#fff" />
      <path d="M4 11.5h8" stroke="#fff" stroke-width="1.1" stroke-linecap="round" opacity=".92" />
    </g>

    <!-- 分类 · 函数：琥珀色块 + 白色 ƒ。函数"能调用"，用代码符号比文件图形直观 -->
    <g v-else-if="kind === 'cat-function'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path
        d="M10 4.8h-.55A1.35 1.35 0 0 0 8.1 6.15V12"
        stroke="#fff"
        stroke-width="1.6"
        stroke-linecap="round"
        fill="none"
      />
      <path d="M6.4 8h3" stroke="#fff" stroke-width="1.6" stroke-linecap="round" />
    </g>

    <!-- 函数（单个）：线条版 ƒ，跟分类的实心块区分"容器 vs 内容" -->
    <g v-else-if="kind === 'function'">
      <path
        d="M10.5 3.5h-.75A1.65 1.65 0 0 0 8.1 5.15v7.35"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="round"
      />
      <path d="M6 8h3.8" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
    </g>

    <!-- 分类 · 序列：靛蓝块 + 三根递增竖条。
         原来画的两个 `»` 箭头读起来像"前进 / 快进"，跟序列没什么关系；换成
         阶梯上升的三根柱子 —— 序列的本质就是 nextval 一路往上加，形意对得上。
         三根而不是两根：两根高低差在同宽下更像"粗细不一的横线"，三根才成台阶。
         柱宽 1.6 + 间距 3.4，光栅化后每根仍占满整数像素，不糊。 -->
    <g v-else-if="kind === 'cat-sequence'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path
        d="M4.7 8.6v3M8 6.8v4.8M11.3 4.8v6.8"
        stroke="#fff"
        stroke-width="1.6"
        stroke-linecap="round"
        fill="none"
      />
    </g>

    <!-- 分类 · 类型：青绿块 + 白色 T。类型就是"给一组值起个名字"，字母最直白 -->
    <g v-else-if="kind === 'cat-type'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path d="M4.6 4.9h6.8" stroke="#fff" stroke-width="1.5" stroke-linecap="round" />
      <path d="M8 4.9v6.4" stroke="#fff" stroke-width="1.5" stroke-linecap="round" />
    </g>

    <!-- 分类 · 触发器：砖红块 + 闪电。触发器是"事件到了就劈一下" -->
    <g v-else-if="kind === 'cat-trigger'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path d="M9.1 4.2 5.4 8.9h2.1l-.6 2.9 3.7-4.7H8.5z" fill="#fff" />
    </g>

    <!-- 分类 · 存储过程：绿块 + 三行"过程体"。
         不用 ƒ（那是函数），也不画箭头（那是触发器/流程），三行等长短线读作"一段可执行的过程"。 -->
    <g v-else-if="kind === 'cat-procedure'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path
        d="M4.7 5.3h4.4M4.7 8h6.6M4.7 10.7h4.4"
        stroke="#fff"
        stroke-width="1.3"
        stroke-linecap="round"
        opacity=".95"
      />
    </g>

    <!-- 分类 · 包：紫块 + 箱子。包就是"一组过程的容器"，箱子比任何代码符号都直观 -->
    <g v-else-if="kind === 'cat-package'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path d="M3.4 6.2h9.2v6.4H3.4z" stroke="#fff" stroke-width="1.2" fill="none" />
      <path
        d="M3.4 6.2 4.9 3.6h6.2l1.5 2.6"
        stroke="#fff"
        stroke-width="1.2"
        stroke-linejoin="round"
        fill="none"
      />
      <path d="M8 6.2v6.4" stroke="#fff" stroke-width="1.1" opacity=".8" />
    </g>

    <!-- 分类 · 同义词：灰块 + "指向另一个方块"的箭头 —— 别名不存数据，只是一条指向 -->
    <g v-else-if="kind === 'cat-synonym'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <rect x="3.4" y="4.2" width="3.6" height="3.6" rx=".8" stroke="#fff" stroke-width="1.1" fill="none" />
      <path d="M7.8 6h3.8" stroke="#fff" stroke-width="1.2" stroke-linecap="round" />
      <path
        d="M10.1 4.7 11.7 6l-1.6 1.3"
        stroke="#fff"
        stroke-width="1.2"
        stroke-linecap="round"
        stroke-linejoin="round"
        fill="none"
      />
      <rect x="8.9" y="9.4" width="3.6" height="3.6" rx=".8" stroke="#fff" stroke-width="1.1" fill="none" />
    </g>

    <!-- 分类 · 事件：青蓝块 + 时钟。MySQL 的事件就是"到点自己跑"，钟面最直接 -->
    <g v-else-if="kind === 'cat-event'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <circle cx="8" cy="8" r="4.2" stroke="#fff" stroke-width="1.2" fill="none" />
      <path d="M8 5.6V8l1.8 1.1" stroke="#fff" stroke-width="1.2" stroke-linecap="round" />
    </g>

    <!-- 分类 · 查询：青块 + 一张带折角的纸，纸上两道横线是 SQL 的正文。
         形状跟"表 / 视图"刻意不像 —— 它不是库里的东西，是本机的一篇文本。 -->
    <g v-else-if="kind === 'cat-query'">
      <rect x="2" y="2" width="12" height="12" rx="2" :fill="catColor()" />
      <path
        d="M5.4 4.3h2.8L11 7.1v4.6H5.4z"
        stroke="#fff"
        stroke-width="1.1"
        stroke-linejoin="round"
        fill="none"
      />
      <path d="M8.2 4.3v2.8H11" stroke="#fff" stroke-width="1.1" fill="none" />
      <path d="M6.7 8.6h3M6.7 10.3h2" stroke="#fff" stroke-width="1.1" stroke-linecap="round" />
    </g>

    <!-- 查询（单条）：同上，线条版 -->
    <g v-else-if="kind === 'query'">
      <path
        d="M3.5 2.5h5L12.5 6.5v7h-9z"
        stroke="currentColor"
        stroke-width="1"
        stroke-linejoin="round"
        fill="none"
      />
      <path d="M8.5 2.5v4h4" stroke="currentColor" stroke-width="1" fill="none" />
      <path d="M5.5 8.5h5M5.5 10.8h3.2" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
    </g>

    <!-- 序列（单个）：同款三根递增竖条，线条版 —— 跟分类的实心块只差底色。
         三根都落在 x=xx.5 上：整数坐标的 1px 竖线会被劈成两条半透明像素，
         比旁边横线浅一档，看着像"这三根比别的图标细"。 -->
    <g v-else-if="kind === 'sequence'">
      <path
        d="M4.5 8.5v3M7.5 6.5v5M10.5 4.5v7"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="round"
        fill="none"
      />
    </g>

    <!-- 类型（单个）：线条版 T。
         竖干挪到 x=7.5（整数 x 会被劈成两条半透明像素）；底座那横杠原来压了
         55% 不透明度，读起来比竖干细一截，现在跟其他线一样实心。 -->
    <g v-else-if="kind === 'type'">
      <path d="M4 3.5h8" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <path d="M7.5 3.5v9" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <path d="M5.5 12.5h4" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
    </g>

    <!-- 触发器（单个）：线条版闪电 -->
    <g v-else-if="kind === 'trigger'">
      <path
        d="M9.3 2.2 4.6 8.6h3l-.9 5.2 4.7-6.4h-3z"
        stroke="currentColor"
        stroke-width="1"
        stroke-linejoin="round"
        fill="none"
      />
    </g>

    <!-- 存储过程（单个）：线条版三行过程体 -->
    <g v-else-if="kind === 'procedure'">
      <path
        d="M4.5 5.5h4M4.5 8h7M4.5 10.5h4"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="round"
      />
    </g>

    <!-- 包（单个）：线条版箱子 -->
    <g v-else-if="kind === 'package'">
      <path
        d="M2.5 6.5h11v6h-11z"
        stroke="currentColor"
        stroke-width="1"
        stroke-linejoin="round"
        fill="none"
      />
      <path
        d="M2.5 6.5 4.3 3.5h7.4l1.8 3"
        stroke="currentColor"
        stroke-width="1"
        stroke-linejoin="round"
        fill="none"
      />
    </g>

    <!-- 同义词（单个）：线条版指向箭头 -->
    <g v-else-if="kind === 'synonym'">
      <rect x="2.5" y="4" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1" fill="none" />
      <path d="M7.8 6.2h5" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <path
        d="M10.6 4.7 12.1 6.2l-1.5 1.5"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="round"
        stroke-linejoin="round"
        fill="none"
      />
    </g>

    <!-- 事件（单个）：线条版时钟 -->
    <g v-else-if="kind === 'event'">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1" fill="none" />
      <path d="M8 4.8V8l2.2 1.4" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
    </g>

    <!-- 表：带表头分隔线和竖向分隔的矩形。
         三条线**同样粗细、同样不透明** —— 竖分隔原来是 45% 透明，在本机
         （DPR=1）渲染出来是一条浅灰细线，跟外框一比就成了"线粗细不一致"。
         它要只是"不那么抢眼"，靠位置（在表头下方、偏左）就够了，不必调透明度。 -->
    <g v-else-if="kind === 'table'">
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" stroke="currentColor" stroke-width="1" />
      <path d="M2.5 6.5h11" stroke="currentColor" stroke-width="1" />
      <path d="M6.5 6.5v7" stroke="currentColor" stroke-width="1" />
    </g>

    <!-- ── 矢量表 ────────────────────────────────────────────────────────
         不套表格外框，直接画几何图形本身 —— 16px 里"外框 + 内符号"会糊成
         一个灰块，而形状本身（点群 / 折线 / 多边形）就是最好的区分。
         这四种只有轮廓，没有底色：一个模式里几百张表，彩色块会把树变成调色板。 -->
    <!-- 点：一个空心圆。
         原来是四个小圆点拼的"点群"，16px 下四个 3px 的小块各自带抗锯齿边缘，
         合起来读成一片麻点，既不像点也不像任何确定的东西；后来改成实心大圆，
         但一颗实心球在这组"只有描边"的图形里重得像块墨。
         现在四兄弟统一成描边：点 = 空心圈、线 = 折线、面 = 空五边形，
         跟地图符号的通行画法一致（点要素就是空心圈），重量也一致。
         r=4.5 + 1.5 描边：外径 12、里孔 8 —— 16px 下圈还看得见，也没细成一根线。 -->
    <g v-else-if="kind === 'vec-point'">
      <circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1" fill="none" />
    </g>

    <g v-else-if="kind === 'vec-line'">
      <path
        d="M2.5 12 6.5 6l3.5 3.5L13.5 3.5"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="round"
        stroke-linejoin="round"
        fill="none"
      />
    </g>

    <!-- 面：空五边形，只有描边。
         原来填了 18% 的当前色当底，看着比线上的折线重一档；一棵树里几百个表名
         排在一起，凡是带底色的都像"被选中"，索性全部去掉，靠形状区分就够了。 -->
    <g v-else-if="kind === 'vec-polygon'">
      <path
        d="M8 2.5 13.5 6.5 11.4 13H4.6L2.5 6.5z"
        stroke="currentColor"
        stroke-width="1"
        stroke-linejoin="round"
        fill="none"
      />
    </g>

    <!-- 混合 / 未知（GEOMETRY、GEOMETRYCOLLECTION、一表多列不同几何）：
         小一号的面 + 右下角一个空心点 = 「这张表里有面也有点」。
         角上那点跟着点图标一起改成空心圈，否则同一棵树里"点"有两种画法。
         面缩了一号是为了给这个圈让位：圈外径 4.3，压在满尺寸五边形上会咬边，
         16px 下两颗图形的交点会糊成一坨。 -->
    <g v-else-if="kind === 'vec-geom'">
      <path
        d="M6 2.4 10.4 5.2 9.2 9.9H2.9L1.9 5.2z"
        stroke="currentColor"
        stroke-width="1"
        stroke-linejoin="round"
        fill="none"
      />
      <circle cx="11.95" cy="12.15" r="2.15" stroke="currentColor" stroke-width="1" fill="none" />
    </g>

    <!-- 表空间：叠放的两层存储。
         不画圆柱 —— 库图标已经是圆柱，16px 下两个圆柱会认错；
         两层方片读作"落盘的存储单元"，和它的子节点（数据文件）是同一套语义。 -->
    <g
      v-else-if="kind === 'tablespace'"
      stroke="currentColor"
      stroke-width="1"
      stroke-linejoin="round"
      fill="none"
    >
      <rect x="2.5" y="3.5" width="11" height="4" rx="1" />
      <rect x="2.5" y="8.5" width="11" height="4" rx="1" />
    </g>

    <!-- 数据文件：折角文档 —— 表空间在磁盘上就是这些文件 -->
    <g
      v-else-if="kind === 'file'"
      stroke="currentColor"
      stroke-width="1"
      stroke-linejoin="round"
      fill="none"
    >
      <path d="M4.5 2.5H9l2.5 2.5v8.5H4.5z" />
      <path d="M9 2.5V5h2.5" />
    </g>

    <!-- 用户：一个人形（头 + 肩），跟其它图标一样只有描边 -->
    <g
      v-else-if="kind === 'user'"
      stroke="currentColor"
      stroke-width="1"
      stroke-linecap="round"
      fill="none"
    >
      <circle cx="8" cy="5.8" r="2.4" />
      <path d="M3.5 13.5c0-2.2 2-3.7 4.5-3.7s4.5 1.5 4.5 3.7" />
    </g>

    <!-- 角色：两个人形，后面那个只露半张脸 —— 角色就是"一组用户" -->
    <g
      v-else-if="kind === 'role'"
      stroke="currentColor"
      stroke-width="1"
      stroke-linecap="round"
      fill="none"
    >
      <circle cx="6.3" cy="5.8" r="2.2" />
      <path d="M2.5 13.5c0-2 1.7-3.4 3.8-3.4s3.8 1.4 3.8 3.4" />
      <path d="M10.4 4.4a2.2 2.2 0 0 1 0 4.4" />
      <path d="M11.4 10.3c1.3.4 2.1 1.6 2.1 3.2" />
    </g>

    <!-- 视图：虚线框 + 眼睛，跟表一眼区分开。
         虚线用 1.5 描边 + 2.5/1.5 的节距，16px 下每段虚线的落点大致均整 -->
    <g v-else-if="kind === 'view'">
      <rect
        x="2.5"
        y="2.5"
        width="11"
        height="11"
        rx="1.5"
        stroke="currentColor"
        stroke-width="1"
        stroke-dasharray="2.5 1.5"
      />
      <circle cx="8" cy="8" r="2" stroke="currentColor" stroke-width="1" />
    </g>

    <!-- 列：一根竖线带个小横杠，像字段标签。竖线同样落在 x=7.5 -->
    <g v-else-if="kind === 'column'">
      <path d="M3.5 3.5h9" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
      <path d="M7.5 3.5v8.5" stroke="currentColor" stroke-width="1" stroke-linecap="round" />
    </g>

    <!-- 主键：钥匙 -->
    <g v-else>
      <circle cx="5.5" cy="10.5" r="2.5" stroke="currentColor" stroke-width="1" />
      <path
        d="M7.3 8.7 13 3M11 3h2v2"
        stroke="currentColor"
        stroke-width="1"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </g>
  </svg>
</template>

<style scoped>
.db-icon {
  flex: 0 0 auto;
  color: var(--text-dim);
}
</style>
