/**
 * 编辑器 feature 的注册入口：主区视图、打开文件 / 打开 diff 的服务实现、
 * 文档状态汇报、主题与布局联动。
 */

import * as React from 'react'

import { h } from '../../h'
import { layout } from '../../kernel/layout'
import { prefs } from '../../kernel/prefs'
import { registry } from '../../kernel/registry'
import { registerCommand } from '../../kernel/commands'
import { getSessionId } from '../../kernel/transport'
import { sessionStore } from '../../kernel/session'
import { registerEditorCommands } from './commands'
import { CSS } from './styles'
import { ProblemsOverlay } from './ProblemsOverlay'
import { problemsPanel, problemsStore } from './problems'
import { EditorView } from './EditorView'
import { monacoProbe } from './probe'
import { workspace } from './monaco/workspace'
import { watchDiskChanges } from './watch'

function TabsStatus() {
  const snap = React.useSyncExternalStore(workspace.subscribe, workspace.getSnapshot)
  if (snap.tabs.length === 0) return null
  return h('span', null, `${snap.tabs.length} 个标签`)
}

export function registerEditorFeature(): () => void {
  const disposers: Array<() => void> = []

  disposers.push(registry.addStyles(CSS))
  disposers.push(registerEditorCommands())

  disposers.push(
    registry.registerOverlay({
      apiVersion: 1,
      id: 'problems-overlay',
      component: ProblemsOverlay
    })
  )

  disposers.push(
    registerCommand({
      id: 'problems.open',
      title: '查看：问题',
      category: '视图',
      keybinding: 'Ctrl+Alt+Shift+M',
      run: () => {
        layout.open()
        problemsPanel.toggle()
      }
    })
  )

  disposers.push(
    registry.registerView({
      apiVersion: 1,
      id: 'editor',
      title: '编辑器',
      region: 'main',
      order: 10,
      component: EditorView
    })
  )

  // 标题栏「!」等外部入口：注册时挂好，避免依赖先执行命令
  ;(window as unknown as { __dsvOpenProblems?: () => void }).__dsvOpenProblems = () => {
    layout.open()
    problemsPanel.toggle()
  }
  disposers.push(() => {
    delete (window as unknown as { __dsvOpenProblems?: () => void }).__dsvOpenProblems
  })

  registry.setFileOpener((path, options) => {
    void workspace.openPath(path, options?.name).then(() => {
      if (options?.line) workspace.revealLine(options.line)
    })
  })
  registry.setDiffOpener((left, right) => {
    void workspace.openDiff(left, right)
  })

  const syncDocument = () => {
    const snap = workspace.getSnapshot()
    const active = snap.tabs.find((tab) => tab.key === snap.active)
    registry.setDocumentState({
      activePath: active?.path ?? null,
      dirtyCount: snap.tabs.filter((tab) => tab.dirty).length,
      tabCount: snap.tabs.length,
      problemCount: problemsStore.getSnapshot().filter((item) => item.severity === 'error' || item.severity === 'warning').length
    })
  }
  disposers.push(workspace.subscribe(syncDocument))
  disposers.push(problemsStore.subscribe(syncDocument))
  syncDocument()

  const relayout = () => workspace.relayout()
  window.addEventListener('resize', relayout)
  disposers.push(() => window.removeEventListener('resize', relayout))
  disposers.push(layout.subscribe(relayout))

  // 从速览回来：窗口重新可见后补布局 + 抢回编辑器焦点
  const onResumed = () => workspace.resume()
  window.addEventListener('dsv:resumed', onResumed)
  disposers.push(() => window.removeEventListener('dsv:resumed', onResumed))

  // 磁盘上的外部改动：焦点 / 可见性 / 速览恢复 + 低频轮询
  disposers.push(watchDiskChanges())

  disposers.push(registry.subscribeTheme(() => workspace.syncTheme()))

  // 设置里改编辑器外观（字体/字号/换行/Tab/行号）时，已打开的编辑器就地更新
  disposers.push(prefs.subscribe(() => workspace.syncEditorOptions()))

  disposers.push(registry.registerProbe('monaco', monacoProbe))

  disposers.push(
    registry.registerStatusItem({
      apiVersion: 1,
      id: 'editor.tabs',
      order: 10,
      render: () => h(TabsStatus, null)
    })
  )

  // 恢复上次打开的标签（含未保存草稿）：窗口真正打开的那一刻才恢复
  let restored = false
  const tryRestore = () => {
    if (restored || !layout.getSnapshot().open) return
    // 重启前窗口是开着的（layout.open 持久化在 localStorage）时，这里在模块加载阶段就会跑到，
    // 比 App effect 里的 connectSession() 更早 —— 这时 sessionId 还是空串，restoreTabs 的
    // api/read 会被宿主以 409 no-workspace 拒绝（界面只剩一条「打开失败」）。
    // 等 sessionId 同步好（sessionStore.subscribe 会再触发）之后才恢复，别让 restored 提前置 true。
    if (!getSessionId()) return
    restored = true
    void workspace.restoreTabs()
  }
  disposers.push(layout.subscribe(tryRestore))
  disposers.push(sessionStore.subscribe(tryRestore))
  tryRestore()

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }
}
