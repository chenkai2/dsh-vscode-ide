/**
 * 「打开文件夹」流程：资源管理器标题栏与命令面板共用同一份。
 *
 * 未保存改动的确认装在**切换前守卫**里（`folder.setBeforeSwitch`）：内核在换根提交之前调用它，
 * 所以「打开文件夹」这条路径不再自己问一次。同一条守卫还要处理没人点过按钮的换根（会话切换）
 * —— 那种情况只放行 + 发一条非阻塞提示，见 `applyFolderSwitch`。挑选目录仍在确认之前，
 * 与 VS Code 一致：用户在挑选器里取消时，不该先被问一次要不要丢弃改动。
 */

import { describeFolderReason, folder, type FolderSwitch, type SwitchGuard, type SwitchRequest } from '../../kernel/folder'
import { layout } from '../../kernel/layout'
import { workspace } from '../editor/monaco/workspace'
import { terminal } from '../terminal/terminal'
import { COPY } from './copy'
import { pickDirectory, type DirectoryPickerHost } from './picker'

/** 挑选器最长等多久：桌面壳的窗口被吞掉时不至于让按钮永久失效 */
const PICK_TIMEOUT_MS = 60_000

/** 打开流程正在跑：防连点叠出两个系统对话框 */
let opening = false

/**
 * 最近一次见到的非空 Root。
 *
 * `root → null（解析失败）→ 新根` 这条链里，第二个信号带的 `previous` 是 `null`，
 * 真正的旧目录要靠这个记住，否则那一批旧终端永远不会被标注。
 */
let lastRoot: string | null = null

/**
 * 切换前守卫：决定这次换根要不要先问一次。
 *
 * 按来源分流（`SwitchRequest.reason`）：
 *   - `session`：DSH 已经把会话切完了，拦下来只会让 Root 卡在旧目录 —— 远端切换后旧 mirror 根
 *     失效，之后每个请求都 400 而界面毫无提示。内核 `beforeSwitch` 已经跳过这类守卫，这里
 *     再挡一次是为了让这条不变量跟着 feature 走；收尾用一条非阻塞提示说明关了哪些标签
 *     （见 `applyFolderSwitch`）；
 *   - `open` / `link`：只有这次换根真的会关掉**有未保存改动**的标签时才问（`countOutside`
 *     与实际关标签用的是同一个判据），其余情况不打扰；
 *   - 窗口没开着（`layout.open === false`）时也不弹：`window.confirm` 同步阻塞整页，而这时
 *     没有人盯着看，拦下来只会把 Root 留在旧目录。
 *
 * @returns 注销守卫的清理函数。
 */
export function installSwitchGuard(): () => void {
  const guard: SwitchGuard = (next) => allowSwitch(next)
  return folder.setBeforeSwitch(guard)
}

function allowSwitch(next: SwitchRequest): boolean {
  if (next.reason === 'session') return true
  if (!layout.getSnapshot().open) return true
  // 只有会关掉未保存内容时才值得打断；数字都报给用户（会关多少、其中多少未保存、多少会留在原处）
  const { outside, dirty, kept } = workspace.countOutside(next.root)
  if (dirty === 0) return true
  return window.confirm(COPY.unsavedConfirm(outside, dirty, kept))
}

/**
 * 内核放行一次换根之后的收尾：关掉不在新 Root 之下的标签（草稿保留；装不进草稿的留在原处）、
 * 把切换前就开着的终端标注原目录；会话驱动的换根再补一条非阻塞提示。
 *
 * 放行之前内核已经过了守卫（见 `installSwitchGuard`），所以这里不再确认。
 *
 * 判据是「标签还在不在新根下」，不是「有没有 previous」：解析失败把 Root 置空、随后又解析到
 * 另一个目录时，旧标签指向新根之外，留着只会让 Ctrl+S 撞 `outside` 403。
 *
 * @param signal 内核 `folder.onSwitch` 给的切换信息。
 */
export function applyFolderSwitch(signal: FolderSwitch): void {
  const root = signal.root
  // 暂时没有根（解析失败）：标签指向的目录还在，先别动，等下一次解析出结果
  if (!root) return

  // 旧终端不关闭：只在标签上记住它启动时所在的目录。经过一次「Root 为 null」之后
  // `previous` 已经丢了，退回上一次见到的非空根
  const origin = signal.previous ?? lastRoot
  if (origin && origin !== root) terminal.markOriginRoot(origin)
  lastRoot = root

  const { closed, dirtyClosed, kept } = workspace.discardOutside(root)
  // `kept` 是「关不掉、只能留在原处」的标签：它们在新根下保存会失败，必须说出来（否则用户要等
  // 下一次 Ctrl+S 撞 403 才知道）。会话路径 additionally 只在真的关掉了东西时提示，避免每次换根
  // 都重复同一句话；手动/链接路径只要出现 kept 就提示一次，因为那是用户刚做的动作。
  if (kept === 0 && (signal.reason !== 'session' || closed === 0)) return
  // 会话切换没人点过确认框，用一条会自己消失的提示交代清楚（含「有几个没关、为什么」）
  workspace.notify(COPY.switched({ root, closed, dirtyClosed, kept }))
}

/**
 * 打开一个用户挑的目录作为当前 Folder。
 *
 * 未保存改动由切换前守卫确认，这里不再问第二遍；挑选器取消、守卫里选取消（`vetoed`）、
 * 切换失败（`failed`）时都保持现状，失败的细节由窗口红条展示。
 */
export async function openFolderFlow(host?: DirectoryPickerHost): Promise<void> {
  // 连点按钮/重复执行命令时不叠出两个系统对话框
  if (opening) return
  opening = true
  try {
    const path = await pickQuietly(host)
    if (!path) return

    const outcome = await folder.openFolder(path)
    if (outcome === 'ok' || outcome === 'vetoed') return
    console.warn(COPY.failed(path), describeFolderReason(folder.getSnapshot().error?.reason ?? 'unknown'))
  } finally {
    opening = false
  }
}

/**
 * 挑选器会抛（桌面壳拒绝、宿主服务异常）：按「用户没选」处理，
 * 否则按钮的 `void openFolderFlow()` 会留下一个未处理的 rejection。
 */
async function pickQuietly(host?: DirectoryPickerHost): Promise<string | null> {
  try {
    return await withPickTimeout(pickDirectory(host), PICK_TIMEOUT_MS)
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
