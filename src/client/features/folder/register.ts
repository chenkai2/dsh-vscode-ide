/**
 * 「打开文件夹」接线。
 *
 * 入口两处（资源管理器标题栏按钮、命令面板 `workbench.openFolder`）都走 `openFolderFlow`；
 * 切换完成信号来自 `kernel/folder` 的 `onSwitch`，那里带着切换前的 Root，
 * 所以「清空标签」与「标注旧终端」只在这一处收口，不用每个入口各做一遍。
 */

import { setOpenFolderAction } from '../../kernel/core-commands'
import { folder } from '../../kernel/folder'
import { applyFolderSwitch, openFolderFlow } from './flow'

/** 挂上命令面板那一份命令的动作，并订阅切换完成信号；返回清理函数 */
export function installFolderFeature(): () => void {
  const disposers: Array<() => void> = [
    // 命令留在内核（它不认识 feature），动作由这里注入
    setOpenFolderAction(openFolderFlow),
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
