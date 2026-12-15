/**
 * 「打开文件夹」流程：资源管理器标题栏与命令面板共用同一份。
 *
 * 未保存改动的确认装在**切换前守卫**里（`folder.setBeforeSwitch`）：内核在每次换根提交之前
 * 调用它，手动打开与会话切换都经过，所以确认只有这一处。挑选目录仍在确认之前 —— 与 VS Code
 * 一致：用户在挑选器里取消时，不该先被问一次要不要丢弃改动。
 */

import { describeFolderReason, folder, type FolderSwitch, type SwitchGuard } from '../../kernel/folder'
import { workspace } from '../editor/monaco/workspace'
import { terminal } from '../terminal/terminal'
import { COPY } from './copy'
import { pickDirectory } from './picker'

/** 挑选器最长等多久：桌面壳的窗口被吞掉时不至于让按钮永久失效 */
const PICK_TIMEOUT_MS = 60_000

/** 打开流程正在跑：防连点叠出两个系统对话框 */
let opening = false

/**
 * 把「未保存改动确认」装进内核的切换前守卫。
 *
 * 内核只在真的换根时调用守卫（`previous`/`root` 为空或两者相同都不问），返回 false 就放弃
 * 这次换根、原 Root 与原标签都不动 —— 手动打开和点侧栏切会话走的是同一条。
 *
 * @returns 注销守卫的清理函数。
 */
export function installSwitchGuard(): () => void {
  const guard: SwitchGuard = () => confirmDirtyTabs()
  return folder.setBeforeSwitch(guard)
}

/**
 * 内核放行一次换根之后的收尾：清空标签（草稿保留）、把切换前就开着的终端标注原目录。
 *
 * 放行之前内核已经过了守卫（见 `installSwitchGuard`），所以这里不再确认。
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
  // 旧终端不关闭：只在标签上记住它启动时所在的目录
  terminal.markOriginRoot(signal.previous)
  workspace.discardAll()
}

/**
 * 打开一个用户挑的目录作为当前 Folder。
 *
 * 未保存改动由切换前守卫确认，这里不再问第二遍；挑选器取消、守卫里选取消、切换失败时
 * 都保持现状。
 */
export async function openFolderFlow(): Promise<void> {
  // 连点按钮/重复执行命令时不叠出两个系统对话框
  if (opening) return
  opening = true
  try {
    const path = await pickQuietly()
    if (!path) return

    const opened = await folder.openFolder(path)
    if (opened) return
    const error = folder.getSnapshot().error
    // 没有 error 说明是守卫里点了取消（内核不把它当失败）：保持现状，不报错
    if (error) console.warn(COPY.failed(path), describeFolderReason(error.reason))
  } finally {
    opening = false
  }
}

/** 有未保存标签就确认一次；返回 false 表示放弃这次换根 */
function confirmDirtyTabs(): boolean {
  const dirty = dirtyTabCount()
  if (dirty === 0) return true
  return window.confirm(COPY.unsavedConfirm(dirty))
}

function dirtyTabCount(): number {
  return workspace.getSnapshot().tabs.filter((tab) => tab.dirty).length
}

/**
 * 挑选器会抛（桌面壳拒绝、宿主服务异常）：按「用户没选」处理，
 * 否则按钮的 `void openFolderFlow()` 会留下一个未处理的 rejection。
 */
async function pickQuietly(): Promise<string | null> {
  try {
    return await withPickTimeout(pickDirectory(), PICK_TIMEOUT_MS)
  } catch (error) {
    console.warn('[dsh-vscode-ide] 目录选择器失败', error)
    return null
  }
}

/**
 * 挑选器既不 resolve 也不 reject 时（桌面壳窗口被吞、主进程卡住）按「没有选择」超时返回：
 * 否则 `opening` 永远为 true，按钮和命令从此点了没反应。
 */
function withPickTimeout(pick: Promise<string | null>, ms: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      console.warn(COPY.pickTimeout(ms / 1000))
      resolve(null)
    }, ms)
    pick.then(
      (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        window.clearTimeout(timer)
        reject(error)
      }
    )
  })
}
