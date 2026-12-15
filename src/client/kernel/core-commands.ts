/**
 * 内核命令：窗口、面板、导航这类跟具体 feature 无关的动作。
 *
 * feature 自己的命令放在各自 `register()` 里，不再集中到一处 ——
 * 这样新增/删除一个 feature 不需要回来改内核。
 */

import { api } from './transport'
import { registerCommand } from './commands'
import { loadFiles, invalidateFiles } from './files'
import { layout } from './layout'
import { palette } from './palette'
import { runProbe } from './probe'

/**
 * 「打开文件夹」的动作与标题由 folder feature 注入。
 *
 * 内核不 import feature（见 scripts/check-boundary.mjs），所以命令留在这里、实现与文案在
 * features/folder；标题也一起注入，免得同一条命令在内核与 feature 各写一份字面量。
 */
type OpenFolderAction = () => void | Promise<void>

type OpenFolderRegistration = { run: OpenFolderAction; title: string }

let openFolder: OpenFolderRegistration | null = null

/**
 * 注入「打开文件夹」的实现与命令标题。
 *
 * 命令由 `registerKernelCommands` 按这份注册生成：feature 先挂、命令后注册，所以注入总在
 * 注册之前；没注入（能力不存在）时不注册命令，不留下一条点了没反应的命令。
 *
 * @param action 打开流程。
 * @param title 命令面板里的名字（取自 features/folder 的文案表）。
 * @returns 清理函数：只清掉自己注入的那一份，晚注入的实现不会被旧清理函数抹掉。
 */
export function setOpenFolderAction(action: OpenFolderAction, title: string): () => void {
  const registration: OpenFolderRegistration = { run: action, title }
  openFolder = registration
  return () => {
    if (openFolder === registration) openFolder = null
  }
}

export function registerKernelCommands(): () => void {
  const disposers = [
    registerCommand({
      id: 'go.toFile',
      title: '转到文件…',
      category: '导航',
      keybinding: 'Ctrl+Alt+P',
      run: () => {
        void loadFiles().catch(() => undefined)
        palette.open('files')
      }
    }),
    registerCommand({
      id: 'go.commandPalette',
      title: '显示所有命令',
      category: '导航',
      keybinding: 'Ctrl+Alt+Shift+P',
      run: () => palette.open('commands')
    }),
    registerCommand({
      id: 'view.toggleMaximize',
      title: '窗口最大化 / 还原',
      category: '外观',
      run: () => layout.setMax(!layout.getSnapshot().max)
    }),
    registerCommand({
      id: 'view.resetGeometry',
      title: '重置窗口位置与大小',
      category: '外观',
      run: () => layout.resetGeometry()
    }),
    registerCommand({
      id: 'workbench.reloadWorkspace',
      title: '刷新工作区索引',
      category: '工作台',
      run: async () => {
        invalidateFiles()
        await loadFiles(true)
        await api.roots()
      }
    }),
    registerCommand({
      id: 'workbench.probe',
      title: '运行环境探针并存盘',
      category: '工作台',
      run: async () => {
        const result = await runProbe()
        console.log('[dsh-vscode-ide] probe', result)
      }
    })
  ]

  // 命令面板里的「打开文件夹」：标题与动作都来自 features/folder 的注入
  if (openFolder) {
    const registration = openFolder
    disposers.push(
      registerCommand({
        id: 'workbench.openFolder',
        title: registration.title,
        category: '工作台',
        run: () => registration.run()
      })
    )
  }

  return () => {
    for (const dispose of disposers) dispose()
  }
}
