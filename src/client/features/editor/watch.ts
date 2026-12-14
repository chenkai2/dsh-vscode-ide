/**
 * 磁盘同步的触发点：窗口重新获得焦点、页面重新可见、从速览恢复，外加低频轮询。
 *
 * 前三个时机覆盖「用户刚切回来」，轮询覆盖「没人操作、文件在后台被改」——
 * git checkout / git pull、别的编辑器或 agent 写盘都不会派发任何事件。
 * 轮询只在页面可见、工作台窗口打开、且确实有 file 标签时才发请求：
 * 面板常驻在 DSH 窗口里，为一个看不见的窗口反复 stat 只是白花请求。
 */

import { workspace } from './monaco/workspace'

/** 3s：足够跟上 git 操作，又不至于让远程工作区被 stat 淹没 */
const POLL_MS = 3000

/** focus / visibilitychange / dsv:resumed 经常一起到：去抖后只跑一轮 */
const DEBOUNCE_MS = 250

export function watchDiskChanges(): () => void {
  const disposers: Array<() => void> = []

  let queued: number | null = null
  const poke = () => {
    if (queued !== null) window.clearTimeout(queued)
    queued = window.setTimeout(() => {
      queued = null
      void workspace.syncOpenFiles()
    }, DEBOUNCE_MS)
  }

  // 从别的窗口切回来，是最常见的「文件刚被改过」时刻
  window.addEventListener('focus', poke)
  disposers.push(() => window.removeEventListener('focus', poke))

  const onVisibility = () => {
    if (document.visibilityState === 'visible') poke()
  }
  document.addEventListener('visibilitychange', onVisibility)
  disposers.push(() => document.removeEventListener('visibilitychange', onVisibility))

  // Window 从速览恢复时派发；不一定和 focus 同时到
  window.addEventListener('dsv:resumed', poke)
  disposers.push(() => window.removeEventListener('dsv:resumed', poke))

  const timer = window.setInterval(() => {
    if (document.visibilityState !== 'visible') return
    if (!workspace.hasFileTabs()) return
    // 窗口是否打开由 syncOpenFiles 自己判断（那里能看到 layout 状态）
    void workspace.syncOpenFiles()
  }, POLL_MS)
  disposers.push(() => window.clearInterval(timer))

  return () => {
    if (queued !== null) window.clearTimeout(queued)
    queued = null
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }
}
