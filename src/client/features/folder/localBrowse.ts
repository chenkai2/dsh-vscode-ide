/**
 * 宿主「应用内浏览」原语的适配：把 `uiWorkspace.listDirectory` 包成 `DirectoryFlow` 认识的形状。
 *
 * 单独成模块是为了避开循环依赖：`remote/register` 与 `folder/picker` 都要用它，而前者已经
 * import 了后者（`pickDirectory`）。
 */

import type { LocalBrowse } from '../remote/DirectoryFlow'

/** `uiWorkspace` 里本适配用到的最小面 */
export type ListDirectoryHost = {
  listDirectory?: (path?: string) => Promise<unknown>
}

type Listing = {
  path?: unknown
  crumbs?: Array<{ path?: unknown }>
  entries?: Array<{ name?: unknown; path?: unknown }>
}

/**
 * 把 uiWorkspace 的列目录原语适配成「宿主应用内浏览」。
 *
 * 宿主合成 native 后端时 `listDirectory` 依旧存在、只是以 `directory-picker/unavailable`
 * 拒绝，由 `DirectoryFlow` 据此退回系统选择器。
 *
 * @param host 宿主 `uiWorkspace`（或任何提供 `listDirectory` 的实例）。
 * @returns 适配对象；宿主没有该能力时返回 undefined。
 */
export function toLocalBrowse(host: ListDirectoryHost | undefined): LocalBrowse | undefined {
  if (!host || typeof host.listDirectory !== 'function') return undefined
  // 类方法不带绑定：先 bind 再交出去，否则调用时 this 丢失。
  const listDirectory = host.listDirectory.bind(host)
  return {
    list: async (path) => {
      const listing = (await listDirectory(path)) as Listing | undefined
      const crumbs = Array.isArray(listing?.crumbs) ? listing.crumbs : []
      const index = listing?.path ? crumbs.findIndex((crumb) => crumb.path === listing.path) : -1
      return {
        path: String(listing?.path ?? ''),
        ...(index > 0 ? { parent: String(crumbs[index - 1]?.path ?? '') } : {}),
        // 不隐藏点目录：服务器上的 home（/root）常常只有 .cache/.config 这类目录，
        // 过滤后列表会空成「没有子目录」，反而挡住选择；远程标签页同样不过滤。
        entries: (listing?.entries ?? []).map((entry) => ({
          name: String(entry.name ?? ''),
          path: String(entry.path ?? ''),
          type: 'directory' as const
        }))
      }
    }
  }
}
