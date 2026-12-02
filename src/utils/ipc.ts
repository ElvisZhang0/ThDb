/**
 * 把 Vue 的响应式数据脱壳成能过 IPC 的纯数据。
 *
 * **为什么不能只 `{ ...obj }`**：Vue 3 的 `reactive` 是 Proxy，而且嵌套对象
 * 也各自是 Proxy。浅展开只换了最外层，`cfg.ssh` / `cfg.http` / `cfg.dbList`
 * 拿到手还是 Proxy。Electron 的 IPC 走结构化克隆（跟 structuredClone 同一套
 * V8 实现），碰到 Proxy 直接抛：
 *
 *     An object could not be cloned.
 *
 * 这个报错在主进程侧抛出，前端只能看到一句干巴巴的英文，很容易被误判成
 * “连接失败”。
 *
 * **为什么用 JSON 往返**：这里经手的数据全是 string / number / boolean /
 * 数组 / 普通对象（连接配置、DDL 载荷、查询结果），没有 Date、Map、Set、
 * 函数、循环引用，JSON 是够用的深拷贝。`toRaw` 只脱最外层，手写递归还得
 * 处理数组和 undefined，不如一行 JSON 稳。
 *
 * 唯一的副作用：值为 `undefined` 的键会在克隆后消失。对配置类数据无所谓 ——
 * 读取侧本来就按“缺省即空”处理（见 config-store 的 normalize）。
 */
export function toPlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
