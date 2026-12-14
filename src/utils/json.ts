/**
 * JSON 文本的展示级格式化。
 *
 * **为什么不用 `JSON.parse` + `JSON.stringify(x, null, 2)`**：
 * 数据库里 JSON 列常装坐标 / 金额 / 大整数，`parse` 会把它们读成 IEEE754 的
 * number，再 `stringify` 出去末位就被改了 —— `4527.1234567890123` 可能变成
 * `4527.123456789012`。预览是把值给人核对的，改一个数字就等于说谎。
 *
 * 这里做的是**词法级重排**：逐个 token 扫过去，字符串 / 数字 / true false null
 * 原样搬运，只在结构符号（{ } [ ] , :）处插入换行和缩进。值本身一个字节都不动，
 * 所以精度、转义写法（`\uXXXX` vs 原字符）、数字格式（1e3 vs 1000）全部保留。
 *
 * 顺带的好处：不合法的 JSON（截断的、注释结尾的）也能排出个大概形状给人看，
 * 不会像 parse 那样直接抛错变成一片空白。
 */

/** 缩进宽度，跟 SQL 编辑器的 tabWidth 保持一致 */
const STEP = '  '

/**
 * 把一段 JSON 文本重排成多行。
 *
 * @param raw 数据库返回的 JSON 文本（驱动已把对象 stringify 成字符串）
 * @returns 缩进后的文本；输入是空 / 纯空白时原样返回
 */
export function prettyJson(raw: string): string {
  if (!raw || !raw.trim()) return raw

  const out: string[] = []
  let depth = 0
  let i = 0
  const n = raw.length

  /** 当前缩进 —— 用 Array 而不是 repeat，避免超大 depth 时构造超长串 */
  const pad = () => STEP.repeat(depth)

  while (i < n) {
    const ch = raw[i]

    // ① 字符串：整段搬运，包括里面的转义和看起来像标点的字符。
    //    转义里的 \" 必须跳过，否则会把字符串内的引号当成结束符，
    //    后面的 `,` `{` 就被误判成结构符号，排出来的缩进全错。
    if (ch === '"') {
      let j = i + 1
      while (j < n) {
        if (raw[j] === '\\') {
          j += 2 // 反斜杠 + 被转义的那个字符，一起跳过
          continue
        }
        if (raw[j] === '"') {
          j++
          break
        }
        j++
      }
      out.push(raw.slice(i, j))
      i = j
      continue
    }

    // ② 开括号：先写符号，再换行缩进。
    //    但空对象 / 空数组（{ } 中间只有空白）不换行，免得排成三行。
    if (ch === '{' || ch === '[') {
      out.push(ch)
      const close = ch === '{' ? '}' : ']'
      let k = i + 1
      while (k < n && /\s/.test(raw[k])) k++
      if (raw[k] === close) {
        // 空容器：闭合时直接接在后面
      } else {
        depth++
        out.push('\n' + pad())
      }
      i++
      continue
    }

    // ③ 闭括号：先回退缩进，再写符号。
    //    空容器的开括号后面没加缩进，这里也不该多退一格。
    if (ch === '}' || ch === ']') {
      const prev = out[out.length - 1]
      const emptyContainer = prev === '{' || prev === '['
      if (!emptyContainer) {
        depth = Math.max(0, depth - 1)
        out.push('\n' + pad())
      }
      out.push(ch)
      i++
      continue
    }

    // ④ 逗号：换行 + 当前缩进
    if (ch === ',') {
      out.push(',\n' + pad())
      i++
      continue
    }

    // ⑤ 冒号：后面留一个空格
    if (ch === ':') {
      out.push(': ')
      i++
      continue
    }

    // ⑥ 空白：原文里的空白全部丢掉，缩进由上面统一算
    if (/\s/.test(ch)) {
      i++
      continue
    }

    // ⑦ 其余（数字 / true / false / null / 非法字符）：读到下一个结构符或空白为止，
    //    整段原样搬运 —— 数字精度就靠这一句保住。
    let j = i
    while (j < n && !/[\s,{}\[\]]/.test(raw[j])) j++
    if (j === i) j++ // 理论上到不了，兜底防止死循环
    out.push(raw.slice(i, j))
    i = j
  }

  return out.join('')
}

/**
 * 把 prettyJson 排出来的多行文本压回紧凑单行 —— 词法级，字符串内部原样保留。
 *
 * 为什么需要它：JSON 列写库走的是「原样字符串」（parseCell 对 json 类型直接
 * 返回文本），如果编辑态把带缩进的 pretty 文本交出去，用户什么都没改也会被
 * 判成改动，点 ✓ 就把一串缩进写进库。所以编辑器只把 pretty 文本给人看，
 * 对外一律 emit 紧凑文本，保证 dirty 判断 / 草稿 / 写库看到的还是原来的形状。
 *
 * 跟 prettyJson 一样不用 JSON.parse：逐个 token 扫，字符串（含转义）整段搬运，
 * 字符串外的空白全删。数字、true/false/null、转义写法一个字节不动。
 */
export function compactJson(raw: string): string {
  const out: string[] = []
  let i = 0
  const n = raw.length

  while (i < n) {
    const ch = raw[i]
    // 字符串：整段搬运，包括内部的空格和换行（它们是值的一部分，不能删）
    if (ch === '"') {
      let j = i + 1
      while (j < n) {
        if (raw[j] === '\\') {
          j += 2
          continue
        }
        if (raw[j] === '"') {
          j++
          break
        }
        j++
      }
      out.push(raw.slice(i, j))
      i = j
      continue
    }
    // 字符串外的空白：prettyJson 加的缩进和换行，全删
    if (/\s/.test(ch)) {
      i++
      continue
    }
    // 结构符和裸值（数字 / true / false / null）：单个字符原样搬运。
    // 不用像 prettyJson 那样整段读，紧凑输出只要逐字符拼接就够。
    out.push(ch)
    i++
  }

  return out.join('')
}

/**
 * 这一列是不是 JSON 类型。
 *
 * 四类库的类型名：PG/金仓 `json` `jsonb`；MySQL `json`；达梦走 Oracle 同构，
 * 没有原生 JSON 类型（一般用 CLOB 存），所以只认前三类。
 *
 * 用 `^` 锚定 + `\b` 收尾：`json` 不匹配 `jsonb`（b 是单词字符），
 * 但要单独列出 `jsonb`；也不能匹配到 `myjson` 这种自定义类型。
 */
export function isJsonType(t: string | undefined): boolean {
  return !!t && /^(json|jsonb)\b/i.test(t.trim())
}
