#!/usr/bin/env node
/**
 * SQL 切分与值拍平的单元测试。
 *
 * 为什么单独测这两个函数：它们是整个工具里唯一"纯逻辑但不显眼"的地方 ——
 * 切错一句 SQL，用户会看到一堆莫名其妙的语法错，而且很难联想到是分号解析的锅。
 * 用 esbuild 现场把 TS 编成 ESM 再 import，不引测试框架（vitest 要再装一堆东西）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * esbuild 是 vite 的依赖，pnpm 不会把它提升到顶层，直接 `import('esbuild')` 找不到。
 * 从 vite 自己的解析上下文里要绝对路径。
 */
const { createRequire } = await import('node:module')
const esbuildPath = createRequire(import.meta.resolve('vite')).resolve('esbuild')
const { build } = await import(pathToFileURL(esbuildPath).href)

const entry = path.join(root, 'electron/modules/drivers/shared.ts')
const outFile = path.join(os.tmpdir(), `thbd-shared-${Date.now()}.mjs`)
await build({
  entryPoints: [entry],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent'
})

const { splitStatements, toCell, statementVerb, explainError } = await import(
  pathToFileURL(outFile).href
)

let pass = 0
let fail = 0

function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${b}`)
  }
}

console.log('splitStatements')

eq('两条简单语句', splitStatements('select 1; select 2;'), ['select 1', 'select 2'])
eq('末尾没有分号也算一条', splitStatements('select 1'), ['select 1'])
eq('字符串里的分号不切', splitStatements("select ';' as x"), ["select ';' as x"])
eq('双引号标识符里的分号不切', splitStatements('select "a;b" from t'), ['select "a;b" from t'])
eq('反引号标识符里的分号不切', splitStatements('select `a;b` from t'), ['select `a;b` from t'])
eq('单引号转义（两个单引号）', splitStatements("select 'it''s; ok'"), ["select 'it''s; ok'"])
eq('反斜杠转义（MySQL）', splitStatements("select 'a\\';b'"), ["select 'a\\';b'"])
eq('行注释里的分号不切', splitStatements('-- a;b\nselect 1'), ['-- a;b\nselect 1'])
eq('# 注释里的分号不切', splitStatements('# a;b\nselect 1'), ['# a;b\nselect 1'])
eq('块注释里的分号不切', splitStatements('/* a;b */ select 1'), ['/* a;b */ select 1'])
eq('PG 美元引用里的分号不切', splitStatements('create function f() as $$ begin a; b; end $$ language plpgsql'), [
  'create function f() as $$ begin a; b; end $$ language plpgsql'
])
eq('带标签的美元引用', splitStatements('do $body$ begin x; end $body$'), ['do $body$ begin x; end $body$'])
eq('只有空语句', splitStatements(';;;'), [])
eq('只有注释', splitStatements('-- nothing here'), [])
eq('空串', splitStatements('   '), [])
eq(
  'DDL 后的 DML 不被吞',
  splitStatements('create table t(a int); insert into t values (1);'),
  ['create table t(a int)', 'insert into t values (1)']
)
eq(
  '注释紧贴语句不切碎',
  splitStatements('select 1; -- 结尾注释\n'),
  ['select 1']
)

console.log('toCell')

eq('null 保持 null', toCell(null), null)
eq('undefined 当 null', toCell(undefined), null)
eq('字符串原样', toCell('abc'), 'abc')
eq('数字原样', toCell(42.5), 42.5)
eq('布尔原样', toCell(false), false)
eq('大整数转字符串保精度', toCell(9007199254740993n), '9007199254740993')
eq('安全整数仍是数字', toCell(7n), 7)
eq('日期带毫秒才显示毫秒', toCell(new Date(2026, 10, 10, 14, 23, 1)), '2026-11-10 14:23:01')
eq('对象转 JSON', toCell({ a: 1 }), '{"a":1}')
eq('短 Buffer 转 0x', toCell(Buffer.from([0x0a, 0x1b])), '0x0a 1b')

console.log('statementVerb')
eq('取首词并大写', statementVerb('  select * from t'), 'SELECT')
eq('insert', statementVerb('insert into t values(1)'), 'INSERT')

console.log('explainError')
eq(
  'ECONNREFUSED 原样返回，不翻译',
  explainError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }),
  'connect ECONNREFUSED'
)
eq(
  'pg 的 detail 会带上',
  explainError({ message: 'duplicate key', detail: 'Key (id)=(1) already exists.' }).includes('Key (id)'),
  true
)

/* 列类型清单的过滤规则：纯逻辑，跟 SQL 切分一样"错了很难往这儿想"，一并测 */
const ctFile = path.join(os.tmpdir(), `thbd-coltypes-${Date.now()}.mjs`)
await build({
  entryPoints: [path.join(root, 'src/utils/columnTypes.ts')],
  outfile: ctFile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent'
})
const {
  searchTypes,
  typeOptions,
  defaultColumnType,
  splitType,
  joinType,
  bareOptions,
  defaultArgs
} = await import(pathToFileURL(ctFile).href)

console.log('searchTypes')
eq('空查询给全表', searchTypes('postgres', '').length, typeOptions('postgres').length)
eq(
  'var 命中 varchar 与 varbit',
  searchTypes('postgres', 'var').map((o) => o.value),
  ['varchar(255)', 'varchar(64)', 'varbit']
)
eq(
  '中文别名能搜到整数',
  searchTypes('postgres', '整数').map((o) => o.value),
  ['integer', 'bigint', 'smallint', 'serial', 'bigserial']
)
eq('大小写不敏感', searchTypes('postgres', 'JSONB').map((o) => o.value), ['jsonb'])
eq('搜不到就是空', searchTypes('postgres', 'zzz'), [])
eq('每家库的清单不串', searchTypes('mysql', 'timestamptz'), [])
eq('MySQL 默认整数类型', defaultColumnType('mysql'), 'int')
eq('达梦默认整数类型', defaultColumnType('dm'), 'INT')

console.log('splitType / joinType')
eq('varchar(255) 拆三格', splitType('varchar(255)'), { base: 'varchar', length: '255', scale: '' })
eq('numeric 带小数点', splitType('numeric(10,2)'), { base: 'numeric', length: '10', scale: '2' })
eq('无参数原样当基类型', splitType('double precision'), {
  base: 'double precision',
  length: '',
  scale: ''
})
// enum / geometry 拆开拼不回去，整体留作基类型，长度那两格锁掉
eq('enum 不拆', splitType("enum('a','b')").base, "enum('a','b')")
eq('geometry 带点不拆', splitType('geometry(Point,4326)').base, 'geometry(Point,4326)')
eq('拼回 varchar', joinType('varchar', '64', ''), 'varchar(64)')
eq('拼回 numeric', joinType('numeric', '10', '2'), 'numeric(10,2)')
eq('长度空就不带括号', joinType('text', '', ''), 'text')
eq('往返不变形', joinType(...Object.values(splitType('numeric(10,2)'))), 'numeric(10,2)')
// PG 读回来的是规范名，显示要缩成下拉清单里的短名，否则下拉里找不到当前项
eq('character varying 归一成 varchar', splitType('character varying(255)'), {
  base: 'varchar',
  length: '255',
  scale: ''
})
eq('character 归一成 char', splitType('character(10)').base, 'char')
eq('括号夹在中间的时间戳', splitType('timestamp(6) with time zone'), {
  base: 'timestamptz',
  length: '6',
  scale: ''
})
eq('不带精度的带时区时间戳', splitType('timestamp with time zone').base, 'timestamptz')

console.log('bareOptions / defaultArgs')
// 下拉里 varchar(255) 与 varchar(64) 是同一个类型，只能出一项
eq(
  'bare 去重后只剩一个 varchar',
  bareOptions('postgres').filter((o) => o.value === 'varchar').length,
  1
)
eq('bare 不再带参数', bareOptions('postgres').some((o) => o.value.includes('(')), false)
eq('varchar 的默认长度', defaultArgs('postgres', 'varchar'), '255')
eq('numeric 的默认精度', defaultArgs('postgres', 'numeric'), '10,2')
eq('integer 没有参数', defaultArgs('postgres', 'integer'), '')
eq('bare 过滤也按基类型', searchTypes('postgres', 'var', true).map((o) => o.value), [
  'varchar',
  'varbit'
])
// 合并同基类型时不能把后一项的关键词丢掉，否则「布尔」搜不到 tinyint
eq(
  'bare 合并保留后一项的关键词',
  (bareOptions('mysql').find((o) => o.value === 'tinyint')?.kw ?? []).includes('bool'),
  true
)
eq('达梦 VARCHAR 也只出一项', bareOptions('dm').filter((o) => o.value === 'VARCHAR').length, 1)
eq('达梦 VARCHAR 的默认长度', defaultArgs('dm', 'VARCHAR'), '50')

/* 列差异：自增也算列定义的一部分，不然改个注释就会把 AUTO_INCREMENT 抹掉 */
const tpFile = path.join(os.tmpdir(), `thbd-tableplan-${Date.now()}.mjs`)
await build({
  entryPoints: [path.join(root, 'src/utils/tablePlan.ts')],
  outfile: tpFile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent'
})
const { diffColumns } = await import(pathToFileURL(tpFile).href)

console.log('diffColumns')
const col = (over) => ({
  name: 'id',
  type: 'int',
  nullable: false,
  primaryKey: true,
  autoIncrement: true,
  ...over
})
eq('自增取消要发 ALTER', diffColumns([col({})], [col({ autoIncrement: false })]).map((o) => o.op), [
  'modify'
])
// modify 必须把旧定义带上：主进程靠它判断「是改了类型还是只改了注释」，
// 达梦只改注释不能发 MODIFY（那会把整列重定义一遍）
eq(
  'modify 带上一版定义',
  diffColumns([col({ comment: '' })], [col({ comment: '主键' })])[0].prev?.comment,
  ''
)
eq('完全没改就什么都不发', diffColumns([col({})], [col({})]).length, 0)
eq('加列', diffColumns([], [col({})]).map((o) => o.op), ['add'])

fs.rmSync(outFile, { force: true })
fs.rmSync(ctFile, { force: true })

console.log('')
console.log(fail === 0 ? `✓ 全部通过（${pass} 项）` : `✗ ${fail} 项失败 / 共 ${pass + fail} 项`)
process.exit(fail === 0 ? 0 : 1)
