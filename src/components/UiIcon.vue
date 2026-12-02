<script setup lang="ts">
/**
 * 界面动作图标（执行 / 停止 / 设置 / 关于 / 新建 / 刷新）。
 *
 * ── 为什么不用 Element Plus 的图标 ──────────────────────────────────
 * `@element-plus/icons-vue` 的图标是 **1024 单位 viewBox + 大面积实心填充**。
 * 我们这里的用武之地是 14~16px，等于把 1024 的图形压到 16 个像素上去画：
 * 一条本来 60 单位宽的笔画压完只剩 0.94px，抗锯齿只能摊成两列半透明的灰，
 * 于是按钮上的图标看起来"发糊 + 一圈毛刺"，越小的图标越明显。
 *
 * 这是分辨率问题，不是审美问题 —— 换成 16 单位 viewBox、按真实像素画就没了。
 *
 * ── 四条硬规则（改坐标前必读）──────────────────────────────────────
 *   ① viewBox 固定 `0 0 16 16`，默认 size 也是 16，缩放比 **1:1**；
 *      调用方要更小的图标也不能传 14（0.875 倍又回到亚像素），
 *      要么用 16，要么接受糊。
 *   ② 描边一律 **1.5**（DPR=2 时正好 3 个物理像素）；
 *   ③ 直线落 `.5`（如 `M3.5 8h9`），圆角端点用 `round` —— 端点带圆角时
 *      不会出现"半格灰点"；
 *   ④ 小面积图形优先用 **实心填充**（play / stop）：16px 下描边画的三角
 *      和方块只剩两条边，中间空着，反而不如实心块一眼看清。
 *
 * 颜色一律 `currentColor` —— 图标跟着按钮的 color 走，主题切了不用改这里。
 */
type UiIconName =
  | 'plus'
  | 'minus'
  | 'refresh'
  | 'play'
  | 'pause'
  | 'stop'
  | 'tune'
  | 'info'
  | 'close'
  | 'undo'
  | 'chevron-left'
  | 'chevron-right'
  | 'chevron-down'
  | 'caret-left'
  | 'caret-right'
  | 'caret-down'
  | 'caret-first'
  | 'caret-last'
  | 'check'
  | 'wand'
  | 'ellipsis'
  | 'tree'
  | 'list'

withDefaults(
  defineProps<{
    name: UiIconName
    /** 固定 16，别传别的值（见规则①） */
    size?: number
  }>(),
  { size: 16 }
)
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 16 16"
    fill="none"
    class="ui-icon"
    aria-hidden="true"
  >
    <!-- 新建：加号。两条线在正中相交，长度对称 -->
    <g v-if="name === 'plus'" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <path d="M8 3.5v9" />
      <path d="M3.5 8h9" />
    </g>

    <!-- 删除：一根横杠。和 + 严格同一长度、同一粗细、同一条 y 中线 ——
         它们在图里永远成对出现（新增 / 删除），错 1px 就会看着一轻一重 -->
    <g v-else-if="name === 'minus'" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <path d="M3.5 8h9" />
    </g>

    <!-- 刷新：顺时针圆弧 + 右上角折线箭头。
         圆弧留 45° 缺口给箭头，别画成整圆 —— 整圆在 16px 下读成"圆圈"，
         看不出是在转 -->
    <g
      v-else-if="name === 'refresh'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M14 8a6 6 0 1 1-1.76-4.24" />
      <path d="M14 2.2v4h-4" />
    </g>

    <!-- 执行：实心三角形，指向右。三个顶点略微倒圆，避免尖角在 16px 下
         被抗锯齿啃成锯齿 -->
    <path
      v-else-if="name === 'play'"
      d="M5.6 3.8 12.9 8l-7.3 4.2z"
      fill="currentColor"
      stroke="currentColor"
      stroke-width="1.2"
      stroke-linejoin="round"
    />

    <!-- 暂停：两根实心竖条，和 play 的实心三角同一套"小而实"的画法 -->
    <g v-else-if="name === 'pause'" fill="currentColor">
      <rect x="4.4" y="3.8" width="2.6" height="8.4" rx="1" />
      <rect x="9" y="3.8" width="2.6" height="8.4" rx="1" />
    </g>

    <!-- 停止：实心圆角方块。比"圆圈打叉"更准确 —— 那是"关闭/取消"，
         这里是中断一条正在跑的语句。
         边长取 8 而不是 7：三角形视觉高度约 8.4，方块取 7 会显得比旁边小一号 -->
    <rect
      v-else-if="name === 'stop'"
      x="4"
      y="4"
      width="8"
      height="8"
      rx="1.75"
      fill="currentColor"
    />

    <!-- 设置：三行滑杆。
         齿轮（cog）在 16px 下八个齿会糊成一朵花，试过的都知道；
         滑杆只有直线 + 圆点，这个尺寸能画清，而且"调参数"的语义也对。 -->
    <g v-else-if="name === 'tune'" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <path d="M2.5 4.5h5.3" />
      <path d="M11.2 4.5h2.3" />
      <path d="M2.5 8h1.8" />
      <path d="M7.7 8h5.8" />
      <path d="M2.5 11.5h6.3" />
      <path d="M12.2 11.5h1.3" />
      <circle cx="9.5" cy="4.5" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="6" cy="8" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="11.5" r="1.5" fill="currentColor" stroke="none" />
    </g>

    <!-- 关于：圆圈 + 一点一竖。
         用描边圆圈而不是 InfoFilled 那个实心饼 —— 实心圆里再抠白字，
         16px 下白字只剩一坨，描边圆的"i"还能数清笔画 -->
    <g
      v-else-if="name === 'info'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 7.4v4.1" />
      <circle cx="8" cy="4.9" r=".95" fill="currentColor" stroke="none" />
    </g>

    <!-- 撤销 / 回退：一条向左折回的箭头（横杠拐下来，左端带箭头）。
         以前这里画的是 ×，跟旁边的「删除」是同一个形状 —— 语义却正好相反：
         它不是把东西去掉，而是把没提交的改动退回库里那一版。× 摆在删除键旁边，
         想撤销却删掉一行的概率太高了。
         不用整圈圆弧（那是刷新 ↺），也不用曲线回勾（16px 下会糊成一团钩子）：
         两条直线 + 箭头，全部落在 .5 网格上，清晰度和 + − ✓ 一致。 -->
    <g
      v-else-if="name === 'undo'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6 3 3.5 5.5 6 8" />
      <path d="M3.5 5.5h8v6" />
    </g>

    <!-- 关闭：两条斜线交于中心。
         不用文字字符「×」：字符的笔画粗细、基线、左右留白都跟着字体走，
         12px 字号下会偏上偏细，和旁边 1.5 描边的图标不是一套。
         范围取 4.5~11.5（7 单位）：× 的视觉重量比 + 重，画到 9 会显得挤住边框 -->
    <g
      v-else-if="name === 'close'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M4.5 4.5 11.5 11.5" />
      <path d="M11.5 4.5 4.5 11.5" />
    </g>

    <!-- 左右箭头：标签条溢出时的滚动键。
         以前是「‹」「›」两个字符 —— 12px 下细得像两条头皮屑，而且字符的
         斜度、长度、垂直位置都跟着字体走，和旁边 1.5 描边的图标拼不到一起。
         角度取 3.75×4.25（约 41°），比 45° 的直角箭头看着更舒展 -->
    <g
      v-else-if="name === 'chevron-left'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M9.75 4.25 5.5 8l4.25 3.75" />
    </g>
    <g
      v-else-if="name === 'chevron-right'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6.25 4.25 10.5 8l-4.25 3.75" />
    </g>

    <!-- 下拉箭头：全部标签 / 折叠菜单。
         同一条 1.5 描边，顶点落在 10.25 —— 比居中的 8 低一点，
         视觉重心才不会因为这个 V 上宽下尖而显得往上飘 -->
    <g
      v-else-if="name === 'chevron-down'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M4.25 6.5 8 10.25l3.75-3.75" />
    </g>

    <!-- 树箭头（展开三角的同款）：资源树、子菜单、分页共用一套形状。
         路径与 ExplorerTree 里手绘的展开三角**逐字节相同**（`M6.3 3.7 10.7 8 …`）
         —— 树上的三角能转 90° 变向下，这里的左右箭头就是它的不旋转版本；
         描边 1.6 也是照抄的：树那个在 14px 下比 1.5 更实一点，菜单里的
         小箭头跟着用 1.6，两处放在一屏里才不会一个"发虚"一个"发黑"。
         别改成 chevron-*（那是标签条滚动键的 41°，两套同时在屏幕上会露怯） -->
    <g
      v-else-if="name === 'caret-right'"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6.3 3.7 10.7 8l-4.4 4.3" />
    </g>
    <g
      v-else-if="name === 'caret-left'"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M9.7 3.7 5.3 8l4.4 4.3" />
    </g>
    <!-- 向下三角：caret-right 绕中心逆时针转 90°，路径逐点算出来，
         不是手写近似值 —— 跟树上的展开三角严格同一套形状 / 描边，
         放在同一屏里才不会一个粗一个细。用于「全部收起」按钮。 -->
    <g
      v-else-if="name === 'caret-down'"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M12.3 6.3 8 10.7l-4.3-4.4" />
    </g>
    <!-- 首/末页：两个 caret 并排。
         间距 1.1（右箭头顶到 10.7，左箭头从 11.8 起）—— 1.6 的描边下，
         再近就糊成一根粗线，再远就散了、看不出是"跳两格"。
         整体右移 0.4（3.8~12.4）抵掉视觉居中偏左 -->
    <g
      v-else-if="name === 'caret-last'"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.8 3.7 8.2 8l-4.4 4.3" />
      <path d="M8.9 3.7 13.3 8l-4.4 4.3" />
    </g>
    <g
      v-else-if="name === 'caret-first'"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M12.2 3.7 7.8 8l4.4 4.3" />
      <path d="M7.1 3.7 2.7 8l4.4 4.3" />
    </g>

    <!-- 保存：一个对勾。
         软盘在 16px 下只剩一个方块加两个小洞，看不出是保存；
         而"改完了、按下去就存下来"这件事，对勾是最短的一句话。
         折点取 (6.6, 11.5)：落笔在左下三分之一处，两臂比例约 1:1.9，
         比等长的 V 更像字形里的"打勾" -->
    <g
      v-else-if="name === 'check'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.5 8.4 6.6 11.5 12.5 4.8" />
    </g>

    <!-- 格式化：魔棒 + 两颗星点。
         用魔棒而不是"几行对齐的横线"：横线图标跟工具栏里常见的"列表/缩进"
         撞脸，而美化 SQL 在 Navicat / DBeaver 里都是魔棒的隐喻，一眼能认。
         棒身从左下到右上（阅读方向），星星只在右上 —— 16px 下两颗就够，
         再多会糊成一团光斑。 -->
    <g v-else-if="name === 'wand'">
      <path
        d="M3.2 12.8 10.6 5.4"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
      />
      <path
        d="M11.4 2.1 12 4.2 14.1 4.8 12 5.4 11.4 7.5 10.8 5.4 8.7 4.8 10.8 4.2z"
        fill="currentColor"
      />
      <circle cx="4.2" cy="4.1" r="1" fill="currentColor" />
    </g>

    <!-- 选择字段（Navicat 的「…」）：三个实心圆点。
         以前这里用的是文字字符「…」/「▾」—— 11px 字号下三个点糊成一条虚线，
         三角细得像头皮屑，而且两处长得还不一样。换成 16 单位 viewBox 上按真实
         像素画的三个实心圆（规则④：小图形用实心才实）。

         为什么坐标是 .5、半径是 1.5：圆心落在半像素（3.5/8.5/13.5, 8.5）、
         半径取 1.5，圆的边界就正好压在整像素网格上（x=2~5、7~10、12~15，
         y=7~10）—— 1:1 渲染时每个点占满 3×3 个完整像素，不会跨在像素中间
         被抗锯齿摊成一圈灰边。之前用 cy=8、r=1.6，边界落在 6.4/9.6 这种
         非整数上，看着就发虚，正是张萌指出的那一下。 -->
    <g v-else-if="name === 'ellipsis'" fill="currentColor">
      <circle cx="3.5" cy="8.5" r="1.5" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <circle cx="13.5" cy="8.5" r="1.5" />
    </g>

    <!-- 树形 / 展平（Redis key 视图切换）。
         树形：一条主干 + 三根分支，节点画实心圆（规则④）；
         展平：三条等长横线。两个图标都只走直线和圆，16px 下不会糊。
         按钮上显示的是「点下去会变成的形态」，title 写清楚动作。 -->
    <g
      v-else-if="name === 'tree'"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M3.5 2.5v11" />
      <path d="M3.5 5h3.5M3.5 8h3.5M3.5 11h3.5" />
      <circle cx="9.5" cy="5" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="9.5" cy="8" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="9.5" cy="11" r="1.5" fill="currentColor" stroke="none" />
    </g>
    <g v-else-if="name === 'list'" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <path d="M3.5 4.5h9M3.5 8h9M3.5 11.5h9" />
    </g>
  </svg>
</template>

<style scoped>
.ui-icon {
  display: block;
  flex: 0 0 auto;
  /* 让 16 单位的盒子永远落在整像素上，别被父级的小数宽度带偏 */
  shape-rendering: geometricPrecision;
}
</style>
