/**
 * 目录选择器：本机解析到系统那个「打开文件夹」对话框，浏览器/无桌面壳时回落到宿主
 * `uiWorkspace`。用户取消时统一返回 null。
 *
 * 桌面壳注入的 `__DSH_DIRECTORY_PICKER__` 优先于宿主服务，这一点由宿主自己决定；
 * 本模块只挑一个能用的。DSH「添加工作区」的目录流程（`features/remote/DirectoryFlow`）
 * 也走这里，避免两套入口各自实现一遍。
 */

import { dshService } from '../../kernel/dshContext'
import { pickViaBrowse } from './browsePicker'
import { toLocalBrowse } from './localBrowse'

/** 宿主 `uiWorkspace` 里本流程用到的原语 */
export type DirectoryPickerHost = {
  pickDirectory?: () => Promise<string | null>
  listDirectory?: (path?: string) => Promise<unknown>
}

type DesktopPicker = { pick?: () => Promise<string | null> }

/**
 * 运行时 inject 拿到的 `uiWorkspace` 实例。
 *
 * 插件根 ctx 只 inject 了 `uiSession`，`dshService('uiWorkspace')` 取不到；所以由
 * `features/folder/register.ts` 用 `dshInject(['slots','uiWorkspace'])` 拿到实例后存在这里，
 * 让「资源管理器按钮」这类不带参数的调用点也能用上。
 */
let injectedHost: DirectoryPickerHost | undefined

/**
 * 选择器的可用性快照（只读，不会弹对话框）。
 *
 * 报「没有可用的目录选择器」时先看这个：`desktop` 为桌面壳桥，`uiWorkspace` 为宿主服务。
 *
 * @returns 两条路各自是否可用，以及最终会用哪一条。
 */
export function describePicker(): {
  desktop: boolean
  uiWorkspace: boolean
  backend: 'native' | 'browse' | 'unknown'
  source: 'desktop' | 'uiWorkspace' | 'none'
} {
  const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: DesktopPicker }).__DSH_DIRECTORY_PICKER__
  const hasDesktop = Boolean(desktop && typeof desktop.pick === 'function')
  const service = injectedHost ?? dshService<DirectoryPickerHost>('uiWorkspace')
  const hasService = Boolean(service && typeof service.pickDirectory === 'function')
  return {
    desktop: hasDesktop,
    uiWorkspace: hasService,
    backend: backendKind(),
    source: hasDesktop ? 'desktop' : hasService ? 'uiWorkspace' : 'none'
  }
}

/** 记下运行时 inject 到的 `uiWorkspace`（传 undefined 表示清空） */
export function setPickerHost(host: DirectoryPickerHost | undefined) {
  injectedHost = host
}

/**
 * 弹一次目录选择。
 *
 * @param host 宿主 `uiWorkspace`；远程流程会把自己 inject 到的那一份传进来，
 *   不传时按当前根 ctx 现取（`dshService('uiWorkspace')`）。
 * @returns 选中的绝对路径；用户取消或没有可用选择器时返回 null。
 */
export async function pickDirectory(host?: DirectoryPickerHost): Promise<string | null> {
  const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: DesktopPicker }).__DSH_DIRECTORY_PICKER__
  if (desktop && typeof desktop.pick === 'function') return desktop.pick()

  const service = host ?? injectedHost ?? dshService<DirectoryPickerHost>('uiWorkspace')
  if (!service) {
    // 两条路都没有时按钮会「点了没反应」：留一条线索，别让人怀疑是事件没接上
    console.warn('[dsh-vscode-ide] 没有可用的目录选择器：__DSH_DIRECTORY_PICKER__ 与 uiWorkspace 都不可用')
    return null
  }

  // 反向代理 / 远程访问部署下宿主合成的是 browse 能力，`pickDirectory` 必然被拒；
  // 这种情况直接走应用内浏览，别把内部的 capability 错误丢给用户。
  const browseLocal = toLocalBrowse(service as Parameters<typeof toLocalBrowse>[0])
  if (backendKind() === 'browse' && browseLocal) {
    return pickViaBrowse({ browseLocal, pick: service.pickDirectory?.bind(service) })
  }

  if (typeof service.pickDirectory === 'function') {
    try {
      return await service.pickDirectory()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (browseLocal && /needs the (native|browse) capability|directory-picker\/unavailable/.test(message)) {
        // 系统选择器用不了：退回应用内浏览，而不是把异常抛给按钮
        return pickViaBrowse({ browseLocal, pick: service.pickDirectory?.bind(service) })
      }
      throw error
    }
  }

  if (browseLocal) return pickViaBrowse({ browseLocal })
  console.warn('[dsh-vscode-ide] 没有可用的目录选择器：__DSH_DIRECTORY_PICKER__ 与 uiWorkspace 都不可用')
  return null
}

/**
 * 宿主声明的选择器后端（`native` / `browse`）。
 *
 * 由 `@deepseek-ai/dsh-host-directory-picker-auto` 在页面上注入；取不到时按 `native` 处理，
 * 让 `pickDirectory` 先试一次，失败再退回应用内浏览。
 */
function backendKind(): 'native' | 'browse' | 'unknown' {
  try {
    // 宿主把广告值放在页面全局里，形状是 `{ kind: 'native' | 'browse' }`；也容忍裸字符串
    const value = (globalThis as unknown as { __DSH_DIRECTORY_PICKER_BACKEND__?: unknown }).__DSH_DIRECTORY_PICKER_BACKEND__
    const kind = typeof value === 'string' ? value : (value as { kind?: unknown } | null)?.kind
    return kind === 'native' || kind === 'browse' ? kind : 'unknown'
  } catch {
    return 'unknown'
  }
}
