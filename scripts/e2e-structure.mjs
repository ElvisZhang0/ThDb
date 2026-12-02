#!/usr/bin/env node
/**
 * 结构维护功能的端到端实测（真实库，真 DDL）。
 *
 * 关键点：这里没有"复制一份 SQL 生成逻辑"来测 —— 而是把
 * `electron/modules/db-manager.ts` 现场用 esbuild 编出来直接调用，
 * 和界面上点按钮走的是同一份代码。
 *
 * 用法（密码从环境变量进，不落盘）：
 *   THDB_HOST=172.30.10.206 THDB_PORT=5432 THDB_USER=landrevive \
 *   THDB_DB=landrevive_qz THDB_PASSWORD=**** node scripts/e2e-structure.mjs
 *   或 pnpm test:e2e
 *
 * 密码存在 ThDb 配置里是 Electron safeStorage 加密的，外部工具解不开；
 * 要重跑时用 ThDb 界面里"编辑连接"临时看一眼，或者写个 Electron 探针
 * （复用 `app.setPath('userData', %APPDATA%/thbd)` 后调 safeStorage.decryptString）。
 *
 * 会在目标实例上新建 `rest` 实验库，最后留下 workspace.sample_city + v_city。
 * 每次开跑会先把旧的 rest 库删掉重建，所以别把它指向有真实数据的库。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const esbuildPath = createRequire(import.meta.resolve('vite')).resolve('esbuild')
const { build } = await import(pathToFileURL(esbuildPath).href)

/**
 * 编译产物要落在项目内：放 os.tmpdir() 的话，Node 从临时目录往上找不到
 * node_modules，`import 'pg'` 会直接 ERR_MODULE_NOT_FOUND。
 */
const tmpDir = path.join(root, '.workbuddy/tmp')
fs.mkdirSync(tmpDir, { recursive: true })
const outFile = path.join(tmpDir, `dbmgr-${Date.now()}.mjs`)
await build({
  entryPoints: [path.join(root, 'electron/modules/db-manager.ts')],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  external: ['pg', 'mysql2', 'dmdb'],
  logLevel: 'silent'
})

const db = await import(pathToFileURL(outFile).href)

/* ------------------------------------------------------------- 小工具 */

const C = {
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  dim: (s) => `\x1b[90m${s}\x1b[0m`,
  b: (s) => `\x1b[1m${s}\x1b[0m`
}
let pass = 0
let fail = 0
const failures = []

function step(n, title) {
  console.log(`\n${C.b(`[${n}] ${title}`)}`)
}

async function expectOk(n, title, fn) {
  step(n, title)
  try {
    await fn()
    pass++
    console.log(C.ok('  ✔ 通过'))
  } catch (e) {
    fail++
    failures.push(`${title}: ${e.message}`)
    console.log(C.bad(`  ✘ 失败 — ${e.message}`))
  }
}

async function expectFail(n, title, fn, wantText) {
  step(n, title)
  try {
    await fn()
    fail++
    failures.push(`${title}: 期望报错但成功了`)
    console.log(C.bad('  ✘ 期望报错，实际成功了'))
  } catch (e) {
    const hit = !wantText || e.message.includes(wantText)
    if (hit) {
      pass++
      console.log(C.ok(`  ✔ 按预期被拦下：${e.message}`))
    } else {
      fail++
      failures.push(`${title}: 报错文案不含「${wantText}」→ ${e.message}`)
      console.log(C.bad(`  ✘ 报错文案不对：${e.message}`))
    }
  }
}

/** db.execute 返回的是多语句结果包，取第一条的 rows */
const one = (r) => r.results[0] ?? { rows: [], columns: [], rowCount: 0 }

const cfg = {
  id: 'e2e',
  name: '206-e2e',
  kind: 'postgres',
  host: process.env.THDB_HOST,
  port: Number(process.env.THDB_PORT),
  user: process.env.THDB_USER,
  password: process.env.THDB_PASSWORD,
  database: process.env.THDB_DB
}

/* --------------------------------------------------------------- 主流程 */

console.log(C.b('ThBD 结构维护 · 端到端实测'))
console.log(C.dim(`目标 ${cfg.host}:${cfg.port}/${cfg.database}  as ${cfg.user}`))

const info = await db.openSession(cfg)
const sid = info.sessionId
console.log(C.dim(`会话已建立（${info.serverVersion}），sessionId=${sid}`))

const R = 'rest' // 实验库
const S = 'demo' // 实验模式

/* 收尾时把上次跑剩的 rest 库清掉，保证从零开始 */
await db
  .runDdl(sid, { op: 'dropDatabase', name: R })
  .then(() => console.log(C.dim(`(清理上次遗留的 ${R} 库)`)))
  .catch(() => {})

await expectOk(1, `新建数据库 ${R}`, () => db.runDdl(sid, { op: 'createDatabase', name: R }))

/* 结构 DDL 走 queryIn(database) 能跨库，但"查询 / 写入数据"只能在当前活跃库上跑，
   所以先切过去 —— 这也是界面上点一下库节点会发生的事。 */
step('1.5', `切换当前库到 ${R}`)
if (await db.useDatabase(sid, R)) {
  pass++
  console.log(C.ok('  ✔ 通过'))
} else {
  fail++
  failures.push('切换当前库失败')
  console.log(C.bad('  ✘ 失败'))
}

await expectOk(2, `在 ${R} 里新建模式 ${S}`, () =>
  db.runDdl(sid, { op: 'createSchema', database: R, name: S })
)

await expectOk(3, `建表 ${S}.t_user（主键 / 非空 / 默认值 / 列注释 / 表注释）`, () =>
  db.runDdl(sid, {
    op: 'createTable',
    database: R,
    schema: S,
    name: 't_user',
    comment: '用户表（ThBD 实测）',
    columns: [
      { name: 'id', type: 'bigserial', primaryKey: true, nullable: false, comment: '主键' },
      { name: 'name', type: 'varchar(32)', nullable: false, comment: '姓名' },
      { name: 'age', type: 'int', nullable: true, comment: '年龄' },
      { name: 'created_at', type: 'timestamptz', nullable: false, defaultValue: 'now()' }
    ]
  })
)

await expectOk(4, '写入两行数据（证明建出来的表能真用）', async () => {
  await db.execute(sid, `INSERT INTO ${S}.t_user (name, age) VALUES ('张三', 28), ('李四', 35)`, 0)
})

await expectOk(5, `改表结构 ${S}.t_user：加 email / name 扩到 64 / 删 age`, () =>
  db.runDdl(sid, {
    op: 'alterTable',
    database: R,
    schema: S,
    name: 't_user',
    ops: [
      { op: 'add', column: { name: 'email', type: 'varchar(120)', comment: '邮箱' } },
      { op: 'modify', name: 'name', column: { name: 'name', type: 'varchar(64)', nullable: false } },
      { op: 'drop', name: 'age' }
    ]
  })
)

await expectOk(6, `建视图 ${S}.v_user`, () =>
  db.runDdl(sid, {
    op: 'createView',
    database: R,
    schema: S,
    name: 'v_user',
    query: `SELECT id, name, email FROM ${S}.t_user WHERE id > 0`
  })
)

await expectOk(7, `重命名表 ${S}.t_user → ${S}.t_member`, () =>
  db.renameObject(sid, {
    kind: 'table',
    database: R,
    schema: S,
    relKind: 'table',
    oldName: 't_user',
    newName: 't_member'
  })
)

await expectOk(8, `重命名视图 ${S}.v_user → ${S}.v_member（走 ALTER VIEW 而不是 ALTER TABLE）`, () =>
  db.renameObject(sid, {
    kind: 'table',
    database: R,
    schema: S,
    relKind: 'view',
    oldName: 'v_user',
    newName: 'v_member'
  })
)

await expectOk(9, `重命名模式 ${S} → workspace`, () =>
  db.renameObject(sid, { kind: 'schema', database: R, oldName: 'demo', newName: 'workspace' })
)

/* 到这里 demo 已改名成 workspace，后面的对象都在 workspace 下 */
const S2 = 'workspace'

await expectOk(10, '查 information_schema 验收：表 / 视图 / 列 都对得上', async () => {
  const r = await db.execute(
    sid,
    `SELECT c.relname, c.relkind,
            (SELECT string_agg(a.attname, ',' ORDER BY a.attnum)
               FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = '${S2}' AND c.relname IN ('t_member','v_member') ORDER BY 1`,
    50
  )
  for (const row of one(r).rows) console.log(C.dim(`     ${row[0]} (${row[1]}) → ${row[2]}`))
  const names = one(r).rows.map((x) => x[0])
  if (!names.includes('t_member')) throw new Error('没找到 t_member')
  if (!names.includes('v_member')) throw new Error('没找到 v_member')
  const cols = String(one(r).rows.find((x) => x[0] === 't_member')[2]).split(',')
  if (cols.includes('age')) throw new Error('age 列没删掉')
  if (!cols.includes('email')) throw new Error('email 列没加上')
})

await expectOk(11, '视图能正常查询（改名后定义没坏）', async () => {
  const r = await db.execute(sid, `SELECT * FROM ${S2}.v_member`, 10)
  console.log(C.dim(`     视图返回 ${one(r).rows.length} 行`))
  if (!one(r).rows.length) throw new Error('视图查不到数据，定义可能已被改名破坏')
})

await expectOk(12, '清空表（TRUNCATE）', () =>
  db.runDdl(sid, { op: 'truncateTable', database: R, schema: S2, name: 't_member' })
)

await expectOk(13, '验证 TRUNCATE 后表里是 0 行', async () => {
  const r = await db.execute(sid, `SELECT count(*) FROM ${S2}.t_member`, 5)
  const n = Number(one(r).rows[0][0])
  console.log(C.dim(`     count = ${n}`))
  if (n !== 0) throw new Error(`清空失败，还有 ${n} 行`)
})

await expectOk(14, '删除视图（DROP VIEW，不是 DROP TABLE）', () =>
  db.runDdl(sid, { op: 'dropTable', database: R, schema: S2, name: 'v_member', relKind: 'view' })
)

await expectOk(15, '删除表', () =>
  db.runDdl(sid, { op: 'dropTable', database: R, schema: S2, name: 't_member', relKind: 'table' })
)

await expectOk(16, '建一个临时模式再级联删除（DROP SCHEMA CASCADE）', async () => {
  await db.runDdl(sid, { op: 'createSchema', database: R, name: 'sch_tmp' })
  await db.runDdl(sid, {
    op: 'createTable',
    database: R,
    schema: 'sch_tmp',
    name: 'x',
    columns: [{ name: 'id', type: 'int' }]
  })
  await db.runDdl(sid, { op: 'dropSchema', database: R, name: 'sch_tmp', cascade: true })
})

/* ---- 反向用例：应该被拦下的操作 ---- */

await expectFail(
  17,
  '重命名"当前正在连接的库" → 产品层提前拦下，不把 SQL 发出去',
  async () => {
    // 先切回原库，模拟用户右键自己脚下的那个库
    await db.useDatabase(sid, cfg.database)
    await db.renameObject(sid, { kind: 'database', oldName: cfg.database, newName: 'xxx' })
  },
  '不能重命名当前正在连接的数据库'
)

await db.useDatabase(sid, R) // 切回实验库，后面还要往里写数据

await expectFail(
  '17.5',
  '改别的库、但本会话还挂着它的连接 → 显示数据库原文',
  () => db.renameObject(sid, { kind: 'database', oldName: cfg.database, newName: 'xxx' }),
  'currently open database'
)

await expectFail(
  18,
  '建表但一个字段都不给 → 应该报错',
  () => db.runDdl(sid, { op: 'createTable', database: R, schema: S2, name: 'bad', columns: [] }),
  '至少要有一个字段'
)

await expectFail(
  19,
  '视图定义为空 → 应该报错',
  () =>
    db.runDdl(sid, { op: 'createView', database: R, schema: S2, name: 'bad_v', query: '   ' }),
  '视图定义不能为空'
)

await expectFail(
  20,
  '删一个不存在的表 → 显示数据库原文',
  () =>
    db.runDdl(sid, {
      op: 'dropTable',
      database: R,
      schema: S2,
      name: 'no_such_table_xyz',
      relKind: 'table'
    })
)

await expectFail(
  21,
  '建一张重名的表 → 显示数据库原文',
  () =>
    db.runDdl(sid, {
      op: 'createTable',
      database: R,
      schema: S2,
      name: 'dup',
      columns: [{ name: 'id', type: 'int' }]
    }).then(() =>
      db.runDdl(sid, {
        op: 'createTable',
        database: R,
        schema: S2,
        name: 'dup',
        columns: [{ name: 'id', type: 'int' }]
      })
    )
)

/* ---- 收尾：留下一个能看的成果物 ---- */

await expectOk(22, `收尾：清掉测试残留，在 ${S2} 里留一张成品表 + 一个视图`, async () => {
  // 第 21 步的重名表第一条是建成功的，这里收拾掉，别在库里留垃圾
  await db.runDdl(sid, { op: 'dropTable', database: R, schema: S2, name: 'dup', relKind: 'table' })
  await db.runDdl(sid, {
    op: 'createTable',
    database: R,
    schema: S2,
    name: 'sample_city',
    comment: 'ThBD 结构维护实测成果表',
    columns: [
      { name: 'id', type: 'serial', primaryKey: true, nullable: false },
      { name: 'city', type: 'varchar(40)', nullable: false, comment: '城市' },
      { name: 'pop', type: 'numeric(12,2)', comment: '常住人口(万)' },
      { name: 'updated_at', type: 'timestamptz', defaultValue: 'now()' }
    ]
  })
  await db.execute(
    sid,
    `INSERT INTO ${S2}.sample_city (city, pop) VALUES ('马鞍山', 216.5), ('南京', 949.7), ('合肥', 963.4)`,
    0
  )
  await db.runDdl(sid, {
    op: 'createView',
    database: R,
    schema: S2,
    name: 'v_city',
    query: `SELECT city, pop FROM ${S2}.sample_city ORDER BY pop DESC`
  })
})

await expectOk(23, '多语句混合执行：3 成功 1 失败，且失败保留数据库原文（不翻译）', async () => {
  const r = await db.execute(
    sid,
    `select 1 as n;
create table ${S2}.t_ok1 (id int);
create table nosuch_schema.t_bad (id int);
create table ${S2}.t_ok2 (id int);`,
    10
  )
  const ok = r.results.filter((x) => !x.error).length
  const bad = r.results.filter((x) => x.error)
  console.log(C.dim(`     成功 ${ok} / 失败 ${bad.length}`))
  if (r.results.length !== 4) throw new Error(`应该拆出 4 条语句，实际 ${r.results.length}`)
  if (ok !== 3 || bad.length !== 1) throw new Error(`期望 3 成功 1 失败，实际 ${ok}/${bad.length}`)
  if (!r.results[3] || r.results[3].error) throw new Error('第 4 条没被执行 —— 还在"遇错即停"')
  const msg = bad[0].error
  console.log(C.dim(`     原文：${msg.split('\n')[0]}`))
  if (/不存在/.test(msg)) throw new Error('错误被翻译成中文了，应该保留原文')
  if (!/does not exist/i.test(msg)) throw new Error('失败原因里没有数据库原文')
  await db.runDdl(sid, { op: 'dropTable', database: R, schema: S2, name: 't_ok1', relKind: 'table' })
  await db.runDdl(sid, { op: 'dropTable', database: R, schema: S2, name: 't_ok2', relKind: 'table' })
})

const final = await db.execute(
  sid,
  `SELECT n.nspname || '.' || c.relname AS obj,
          CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' ELSE c.relkind::text END AS kind
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = '${S2}' ORDER BY 1`,
  50
)
console.log(C.b(`\n${R} 库最终内容：`))
for (const row of one(final).rows) console.log(C.dim(`  ${row[1].padEnd(6)} ${row[0]}`))

await db.closeSession(sid)

/* ------------------------------------------------------------- 汇总 */

console.log(`\n${C.b('结果：')} 通过 ${C.ok(pass)} / 失败 ${fail ? C.bad(fail) : 0}`)
if (failures.length) {
  console.log(C.bad('\n失败明细：'))
  for (const f of failures) console.log(C.bad('  · ' + f))
}
fs.rmSync(outFile, { force: true })
process.exit(fail ? 1 : 0)
