/**
 * 「打开文件夹」接线。
 *
 * 入口两处（资源管理器标题栏按钮、命令面板 `workbench.openFolder`）都走 `openFolderFlow`；
 * 未保存改动的确认装在切换前守卫里（`installSwitchGuard`），手动打开与会话切换共用同一份；
 * 切换完成信号来自 `kernel/folder` 的 `onSwitch`，那里带着切换前的 Root，
 * 所以「清空标签」与「标注旧终端」只在这一处收口，不用每个入口各做一遍。
 */

import { setOpenFolderAction } from '../../kernel/core-commands'
import { folder } from '../../kernel/folder'
import { COPY } from './copy'
import { applyFolderSwitch, installSwitchGuard, openFolderFlow } from './flow'

/** 挂上命令、切换前守卫与切换完成信号；返回清理函数 */
export function installFolderFeature(): () => void {
  const disposers: Array<() => void> = [
    // 命令留在内核（它不认识 feature）：动作与标题一起注入，文案只在 copy.ts 一处定义
    setOpenFolderAction(openFolderFlow, COPY.label),
    // 未保存改动的确认装在 root 提交之前，手动打开与会话切换都经过它
    installSwitchGuard(),
    folder.onSwitch(applyFolderSwitch)
  ]

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }
}
