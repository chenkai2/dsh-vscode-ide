/**
 * 目录选择器：本机解析到系统那个「打开文件夹」对话框，浏览器/无桌面壳时回落到宿主
 * `uiWorkspace`。用户取消时统一返回 null。
 *
 * 桌面壳注入的 `__DSH_DIRECTORY_PICKER__` 优先于宿主服务，这一点由宿主自己决定；
 * 本模块只挑一个能用的。DSH「添加工作区」的目录流程（`features/remote/DirectoryFlow`）
 * 也走这里，避免两套入口各自实现一遍。
 */

import { dshService } from '../../kernel/dshContext'

/** 宿主 `uiWorkspace` 里本流程用到的原语 */
export type DirectoryPickerHost = {
  pickDirectory?: () => Promise<string | null>
}

type DesktopPicker = { pick?: () => Promise<string | null> }

/**
 * 弹一次目录选择。
 *
 * @param host 宿主 `uiWorkspace`；远程流程会把自己 inject 到的那一份传进来，
 *   不传时按当前根 ctx 现取（`dshService('uiWorkspace')`）。
 * @returns 选中的绝对路径；用户取消或没有可用选择器时返回 null。
 */
export function pickDirectory(
  host: DirectoryPickerHost | undefined = dshService<DirectoryPickerHost>('uiWorkspace')
): Promise<string | null> {
  const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: DesktopPicker }).__DSH_DIRECTORY_PICKER__
  if (desktop && typeof desktop.pick === 'function') return desktop.pick()
  if (host && typeof host.pickDirectory === 'function') return host.pickDirectory()
  // 两条路都没有时按钮会「点了没反应」：留一条线索，别让人怀疑是事件没接上
  console.warn('[dsh-vscode-ide] 没有可用的目录选择器：__DSH_DIRECTORY_PICKER__ 与 uiWorkspace 都不可用')
  return Promise.resolve(null)
}
