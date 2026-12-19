/**
 * 应用内目录浏览：宿主没有系统选择器（远程访问 / 反向代理部署）时用它代替
 * `uiWorkspace.pickDirectory()`。
 *
 * 直接复用「添加工作区」那套 `DirectoryFlow`（它本来就带 local browse 降级），渲染到
 * 一个临时容器里，选完/取消后卸载并把结果交回调用方。
 */

import { createRoot } from 'react-dom/client'

import { h } from '../../h'
import { DirectoryFlow, type LocalBrowse } from '../remote/DirectoryFlow'

type BrowseOptions = {
  /** 系统选择器（宿主合成 browse 能力时不可用，传进来只为让流程里那条路还能显示） */
  pick?: () => Promise<string | null>
  /** 应用内浏览原语；没有它就无法浏览，直接返回 null */
  browseLocal?: LocalBrowse
}

/**
 * 弹一次应用内目录浏览。
 *
 * @param options 宿主提供的浏览原语（必需）与系统选择器（可选）。
 * @returns 选中的绝对路径；取消或没有浏览能力时返回 null。
 */
export function pickViaBrowse(options: BrowseOptions): Promise<string | null> {
  const browseLocal = options.browseLocal
  if (!browseLocal) return Promise.resolve(null)

  return new Promise<string | null>((resolve) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    let settled = false

    const close = (value: string | null) => {
      if (settled) return
      settled = true
      try {
        root.unmount()
      } catch {
        /* 卸载失败不影响结果 */
      }
      host.remove()
      resolve(value)
    }

    root.render(
      h(DirectoryFlow, {
        open: true,
        busy: false,
        pick: options.pick,
        browseLocal,
        onPicked: (path: string) => close(path),
        onCancel: () => close(null),
        onError: (message: string) => console.warn('[dsh-vscode-ide] 目录浏览失败', message)
      })
    )
  })
}
