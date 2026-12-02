import type { ConnectionConfig } from '../../electron/types'

/**
 * 连接的一行位置描述，`user@host:port/db`。
 *
 * 抽出来是因为两处要长得**一模一样**：左侧连接树和编辑器头部的连接下拉。
 * 各自写一份的话，改一处另一处就悄悄漂了 —— 用户看到的就是"同一台机器
 * 在两处写着不同的地址"。
 *
 * 两条规则：
 * - 空用户名不留孤零零的 `@`（Redis 就是没有用户名的，只显示地址）；
 * - Redis 的 `database` 是库序号（0…15），不是库名，跟在地址后面会误导，
 *   所以这类库只给 host:port。
 */
export function connMetaText(c: ConnectionConfig | null | undefined): string {
  if (!c) return ''
  const addr = `${c.host}:${c.port}`
  if (c.kind === 'redis') return addr
  const auth = c.user ? `${c.user}@` : ''
  return `${auth}${addr}${c.database ? `/${c.database}` : ''}`
}
