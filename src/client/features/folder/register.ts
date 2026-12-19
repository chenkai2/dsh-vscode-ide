/**
 * 「打开文件夹」接线。
 *
 * 入口两处（资源管理器标题栏按钮、命令面板 `workbench.openFolder`）都走 `openFolderFlow`；
 * 未保存改动的确认装在切换前守卫里（`installSwitchGuard`），手动打开与会话切换共用同一份；
 * 切换完成信号来自 `kernel/folder` 的 `onSwitch`，那里带着切换前的 Root，
 * 所以「清空标签」与「标注旧终端」只在这一处收口，不用每个入口各做一遍。
 */

import { dshInject, dshService } from '../../kernel/dshContext'
import { setOpenFolderAction } from '../../kernel/core-commands'
import { folder } from '../../kernel/folder'
import { registry } from '../../kernel/registry'
import { COPY } from './copy'
import { applyFolderSwitch, installSwitchGuard, openFolderFlow } from './flow'
import { describePicker, setPickerHost, type DirectoryPickerHost } from './picker'

/** 挂上命令、切换前守卫与切换完成信号；返回清理函数 */
export function installFolderFeature(): () => void {
  // 插件根 ctx 只 inject 了 uiSession，拿不到 uiWorkspace；这里按远程流程的同一套办法
  // 在运行时 inject 一次，把服务实例传给挑选器（注入回调可能晚于首批渲染，所以取用时再兜底）
  let host: DirectoryPickerHost | undefined
  const resolveHost = (): DirectoryPickerHost | undefined => host ?? dshService<DirectoryPickerHost>('uiWorkspace')
  const runOpen = (): Promise<void> => openFolderFlow(resolveHost())

  const disposers: Array<() => void> = [
    // 命令留在内核（它不认识 feature）：动作与标题一起注入，文案只在 copy.ts 一处定义
    setOpenFolderAction(runOpen, COPY.label),
    // 未保存改动的确认装在 root 提交之前，手动打开与会话切换都经过它
    installSwitchGuard(),
    folder.onSwitch(applyFolderSwitch),
    // 排障：`await __dsv.probe()` 的 features.folder 里能看到挑选器到底走哪条路
    registry.registerProbe('folder', () => ({
      root: folder.getSnapshot().root,
      source: folder.getSnapshot().source,
      picker: describePicker()
    })),
    // uiWorkspace 就绪后记下实例；inject 不可用时保持 undefined，由 resolveHost 现取
    dshInject(['slots', 'uiWorkspace'], (scope) => {
      const service = scope.uiWorkspace as DirectoryPickerHost | undefined
      if (!service) return
      host = service
      setPickerHost(service)
    })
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
