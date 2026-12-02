import { ElMessageBox } from 'element-plus'
import type { WorkspaceTab } from '../stores/app'

/**
 * 关标签前问一句：这份定义改过还没存。
 *
 * 为什么单独抽出来：关标签有两个入口（标签上的 × / 右键「关闭」，
 * 以及 Ctrl + W），两边都得问同一句话。写两份的话迟早有一份忘了改，
 * 而"忘掉的那一份"正好就是用户快捷关闭的那条路。
 *
 * 只拦"改过没存"的定义标签：
 * - 查询标签的草稿本来就是随手的，问一次嫌烦；
 * - 没改过的定义没有可丢的东西；
 * - 批量关闭（关闭其它 / 右侧 / 全部）不拦 —— 那是明确表达的批量意图。
 */
export async function canCloseTab(tab: WorkspaceTab | null | undefined): Promise<boolean> {
  if (!tab) return true
  if (tab.kind !== 'source') return true
  if (tab.sql === (tab.origin ?? '')) return true
  try {
    await ElMessageBox.confirm(
      `「${tab.title}」的定义改过还没保存，关掉就没了。`,
      '还没保存',
      { type: 'warning', confirmButtonText: '仍然关闭', cancelButtonText: '继续编辑' }
    )
    return true
  } catch {
    return false
  }
}
