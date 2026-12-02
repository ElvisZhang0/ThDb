import type { SourceTarget } from '../../electron/types'

/**
 * 源码标签上"这是什么东西"的那两个字。
 *
 * 标签标题只有对象名（`emp_mgmt`、`p_calc`），光看名字分不出是视图、函数还是包；
 * 标签栏和抬头都得把类型写出来，否则一排标签里混着 `v_x` / `f_y` / `pkg_z`
 * 只能靠猜。
 */
const LABELS: Record<SourceTarget['objectKind'], string> = {
  view: '视图',
  matview: '实体化视图',
  function: '函数',
  package: '包',
  procedure: '存储过程',
  event: '事件',
  type: '类型',
  trigger: '触发器',
  synonym: '同义词'
}

export function sourceKindText(kind?: SourceTarget['objectKind']): string {
  return kind ? (LABELS[kind] ?? '视图') : '视图'
}
