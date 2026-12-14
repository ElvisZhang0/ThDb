<script setup lang="ts">
/**
 * 连接节点上的数据库品牌图标。
 *
 * 为什么单独一个组件，而不是继续往 DbIcon 里加分支：DbIcon 的根元素是 <svg>，
 * 里面只能放手写的图形；品牌图标是外部 SVG 资源，根元素得是 <span>/<img>，两者
 * 装不进同一个组件。而且 DbIcon 的配色逻辑（currentColor + 主题变量）对位图式
 * 资源也不适用。
 *
 * ── 配色原则：**未连接单色、已连接品牌色**，单色档的明暗随主题反相 ──────
 * 图标本身就是连接状态的一部分，两个档位：
 *   · **未连接**（父组件挂 `.off`）→ 单色徽标：
 *       - 浅色主题：**灰底 + 白图形**（#3a4250 一档的深灰，白侧栏上压得住）；
 *       - 深色主题：**反过来 —— 白底 + 深灰图形**（深侧栏上浅色块才立得起来，
 *         深灰底会整个糊进 #161a23）。
 *   · **已连接** → 品牌原色（PG 蓝 / MySQL 青 / Redis 红 / 金仓红 K ……），
 *     靠颜色一眼认出这是哪家的库。
 * 单色的"反相"和"灰⇄彩"的切换全部收在下面两组 `.off` 规则里，父组件只负责挂类名。
 *
 * 已连接档在深色主题下还有两处补偿（不涉及颜色，只保可读）：
 *   · plate 族 → 补一圈 1px 白色内描边。MariaDB 的 #003545 跟 #161a23 侧栏几乎
 *     同亮度，靠这道边把方块轮廓勾出来。
 *   · glyph 族 → 垫一张纯白小片，彩色字形落在白片上原样可读（否则达梦的
 *     #0000D0 在 #161a23 上跟没画一样）。
 *
 * 两条纪律：
 *   1. 不要用 filter 给"已连接"档去色 —— 那是未连接档的事；
 *   2. 任何一条规则都不要再叠 opacity。压暗/变灰已经由 `.off` 的配色本身表达，
 *      再乘一层（.82 × .6 ≈ .49）会把底板和白图形一起推成浅灰，糊成一团。
 *
 * 资源来源：
 *   PostgreSQL   devicon（MIT）postgresql-plain —— 官方大象，纯品牌蓝 #336791
 *   MySQL        devicon（MIT）mysql-original —— 官方海豚，加了青蓝底 + 描边（见下）
 *   KingbaseES   官网 favicon（kingbase.com.cn），红色 K 标，去了白底
 *   达梦 DM       官网 favicon（dameng.com），蓝红标志，去了白底并裁掉空白边
 *
 * MySQL 那个必须特殊处理：它的原始图形是细线稿海豚，14px 下淡成一片模糊的蓝线，
 * 什么也认不出。所以在外面垫了一块官方青蓝 #00758F 的圆角方块，并把海豚描边
 * 加粗到 stroke-width 5（128 视框里），让线稿之间的空隙被填满 —— 视觉上成了
 * "实心白海豚压在色块上"，14px 才立得住。试过 2（还是空心的）和 10（鳍糊掉）。
 */
import pg from '../assets/db/postgresql.svg'
import mysql from '../assets/db/mysql.svg'
import mariadb from '../assets/db/mariadb.svg'
import kingbase from '../assets/db/kingbase.svg'
import dameng from '../assets/db/dameng.svg'
import redis from '../assets/db/redis.svg'
import mssql from '../assets/db/mssql.svg'
import oracle from '../assets/db/oracle.svg'
import mongodb from '../assets/db/mongodb.svg'
import elasticsearch from '../assets/db/elasticsearch.svg'

const props = withDefaults(
  defineProps<{
    /** 驱动种类，跟 ConnectionConfig.kind 一致 */
    kind: string
    size?: number
  }>(),
  { size: 16 }
)

const SRC: Record<string, string> = {
  postgres: pg,
  mysql,
  mariadb,
  kingbase,
  dm: dameng,
  mssql,
  oracle,
  redis,
  mongodb,
  elasticsearch
}

/** 自带整块底板的那四个；其余都是透明底字形，得由 CSS 垫底板 */
const PLATE = new Set(['postgres', 'mysql', 'mariadb', 'redis'])

const src = (): string => SRC[props.kind] ?? ''
const variant = (): 'plate' | 'glyph' => (PLATE.has(props.kind) ? 'plate' : 'glyph')
</script>

<template>
  <span
    v-if="src()"
    class="db-brand"
    :class="`db-brand--${variant()}`"
    :style="{ width: `${size}px`, height: `${size}px` }"
  >
    <img :src="src()" :width="size" :height="size" alt="" draggable="false" />
  </span>
</template>

<style scoped>
.db-brand {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  /* 3.5px 是资源里 rx=14/64 那一档的圆角，和徽标底板对齐看不出来 */
  border-radius: 3.5px;
  overflow: hidden;
}
.db-brand img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}

/* 透明底字形：浅色主题下不垫东西，直接贴彩色 logo（和 Navicat 一致）；
   1px 内缩是给深色主题那张白片留的边距，浅浅一圈看不出来 */
.db-brand--glyph {
  padding: 1px;
}

/* ── 深色主题（已连接档的可读性补偿）──────────────────────────────── */
/* 近黑底板（MariaDB #003545）跟 #161a23 侧栏亮度几乎持平，补一圈 1px 内描边把
   轮廓勾出来。颜色不动 —— 这条是"描边"，不是"调色"；未连接档在深色主题下是
   白底，本身就有轮廓，不用这圈边 */
:root[data-theme='dark'] .db-brand--plate:not(.off) {
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.18);
}
/* 彩色字形直接落在深色侧栏上会脏（达梦 #0000D0 基本看不见），垫成白贴纸：
   字形保持品牌色，底板提供对比 */
:root[data-theme='dark'] .db-brand--glyph:not(.off) {
  background: #fff;
}

/* ── 未连接：单色徽标（浅色主题 = 灰底白图形）─────────────────────── */
/*
 * `.off` 是父组件按 `store.open[connId]` 挂上来的连接状态（ExplorerTree / App 的
 * 连接下拉）。这里做两件事：把品牌色收掉，换成一枚中性单色徽标；已连接则完全不走
 * 这些规则，保持品牌原色。
 *
 * plate 族：四块底板本来深浅不一（灰度 43–95），只 grayscale 会留下一排从黑到中灰
 * 的深色块。contrast(2) 把暗端压到 0、PG / MySQL 那一档压到 #3e 左右 —— 正好和
 * 字形族的 #3a4250 落在同一档；白色图形 255 会被推过上限再裁回 255，仍是纯白。
 *
 * glyph 族：它们没有底板，得由 CSS 给一块中性灰，再用 brightness(0) invert(1)
 * 把彩色字形压成白色剪影。
 *
 * 这一档**不要再用 opacity 压暗**了：单色徽标本身就是"未连接"的语义，再压一层
 * 只会把底板和白图形一起推成浅灰，回到"灰底浅灰图形"那个糊掉的老问题。
 */
.db-brand--plate.off img {
  filter: grayscale(1) contrast(2);
}
.db-brand--glyph.off {
  background: #3a4250;
}
.db-brand--glyph.off img {
  filter: grayscale(1) brightness(0) invert(1);
}

/* ── 未连接 · 深色主题：底色和图形**反过来**（浅底 + 深图形）──────────
 * 深色侧栏上"深灰底 + 白图形"跟没连接时的低存在感正好撞车 —— 一块 #3e 的方块
 * 压在 #161a23 上只剩一团糊影。这里整体翻转：
 *   plate：grayscale → invert（底板翻浅、白图形翻黑），brightness(1.9) 把四块深浅
 *          不一的底板一起顶到纯白，跟字形族那张白片对齐。
 *   glyph：白片不变，字形由白剪影改成纯黑（brightness(0)）。
 * 这样两个主题的语义是同一套：**白色图形 = 彩色底；深色图形 = 浅色底**，
 * 只是明暗反相，未连接一律单色、已连接一律品牌色。 */
:root[data-theme='dark'] .db-brand--plate.off img {
  filter: grayscale(1) invert(1) brightness(1.9);
}
:root[data-theme='dark'] .db-brand--glyph.off {
  background: #fff;
}
:root[data-theme='dark'] .db-brand--glyph.off img {
  filter: grayscale(1) brightness(0);
}
</style>
