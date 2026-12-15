/**
 * 「打开文件夹」流程：资源管理器标题栏与命令面板共用同一份。
 *
 * 顺序是「挑目录 → 有未保存改动再确认 → 交给内核切换」：先挑目录，
 * 用户在挑选器里取消时不会被多余地问一次未保存。
 */

import { describeFolderReason, folder, type FolderSwitch } from '../../kernel/folder'
import { workspace } from '../editor/monaco/workspace'
import { terminal } from '../terminal/terminal'
import { COPY } from './copy'
import { pickDirectory } from './picker'

/** 打开流程正在跑：防连点叠出两个系统对话框 */
let opening = false

/**
 * 一次 Root 变化之后的收尾：清空标签（草稿保留）、把切换前就开着的终端标注原目录。
 *
 * 只处理真正的「换目录」：
 *   - `previous` 为 `null` 是首次解析（刚挂载、`?folder=` 生效），那时没有旧目录，
 *     清标签只会把上次会话留在 `dsv:tabs.v1` 里等着恢复的那一排抹掉；
 *   - `root` 为 `null` 是解析失败，什么都没换成：既不该清标签，也不该给还跑在原地的
 *     终端贴一个「旧目录」标注。
 *
 * @param signal 内核 `folder.onSwitch` 给的切换信息。
 */
export function applyFolderSwitch(signal: FolderSwitch): void {
  if (!signal.previous || !signal.root) return
  workspace.discardAll()
  // 旧终端不关闭：只在标签上记住它启动时所在的目录
  terminal.markOriginRoot(signal.previous)
}

/**
 * 打开一个用户挑的目录作为当前 Folder。
 *
 * 取消挑选、在未保存确认里选取消、或切换失败时都保持现状；失败原因由 `folder` 状态
 * 与窗口红条展示（`kernel/window/Window.tsx`），这里只留一条排查线索。
 */
export async function openFolderFlow(): Promise<void> {
  // 连点按钮/重复执行命令时不叠出两个系统对话框
  if (opening) return
  opening = true
  try {
    const path = await pickQuietly()
    if (!path) return

    const dirty = workspace.getSnapshot().tabs.filter((tab) => tab.dirty).length
    if (dirty > 0 && !window.confirm(COPY.unsavedConfirm(dirty))) return

    const opened = await folder.openFolder(path)
    if (!opened) {
      console.warn(COPY.failed(path), describeFolderReason(folder.getSnapshot().error?.reason ?? 'unknown'))
    }
  } finally {
    opening = false
  }
}

/**
 * 挑选器会抛（桌面壳拒绝、宿主服务异常）：按「用户没选」处理，
 * 否则按钮的 `void openFolderFlow()` 会留下一个未处理的 rejection。
 */
async function pickQuietly(): Promise<string | null> {
  try {
    return await pickDirectory()
  } catch (error) {
    console.warn('[dsh-vscode-ide] 目录选择器失败', error)
    return null
  }
}
