/**
 * 编辑器工作区：模型、标签、保存、脏标记。
 *
 * 核心设计：**一个 Monaco 实例 + 每个文件一个 ITextModel**。
 *   - 切标签只 setModel，撤销栈 / 光标 / 内容天然按文件隔离；
 *   - 未保存内容存活在模型里，切走再回来不会重读磁盘；
 *   - 关闭标签才 dispose 模型。
 *
 * 这就是不依赖 dock、也不需要任何补丁的「多标签」实现。
 */

import { folder } from '../../../kernel/folder'
import { api, type Entry, type ReadResult } from '../../../kernel/transport'
import { DRAFT_MAX_ENTRY, getDraft, putDraft, removeDraft } from '../drafts'
import { layout } from '../../../kernel/layout'
import { statusInfo } from '../../../kernel/status'
import { problemsStore, type Problem } from '../problems'
import { DEFAULT_EDITOR_FONT, prefs } from '../../../kernel/prefs'
import { isDark } from '../../../kernel/theme'
import { repoTargetForPath } from '../../git/git'
import { loadMonaco } from './loader'
import { defineThemes, syncTheme, themeName } from './theme'

export type DiffSide = { path: string; name: string; text: string; mtimeMs?: number }

export type WorkspaceTab = {
  key: string
  path: string
  name: string
  dirty: boolean
  readOnly: boolean
  size: number
  truncated: boolean
  /** file = 可编辑标签；diff = 只读对比标签 */
  kind: 'file' | 'diff'
  /** 预览标签：单击打开，被下一次预览打开替换（像 VS Code） */
  preview?: boolean
  diff?: { left: DiffSide; right: DiffSide }
  /**
   * 打开期间磁盘上的版本变了、但标签是脏的：只记下来，不覆盖用户内容。
   * 干净标签会直接重载，不会留下这个标记。
   */
  externalChange?: { size: number; mtimeMs: number; deleted?: boolean; dir?: boolean }
}

export type WorkspaceStatus = {
  phase: 'idle' | 'loading' | 'ready' | 'error'
  message: string | null
}

export type SecondaryPane = { key: string; path: string; name: string }

type Snapshot = {
  tabs: WorkspaceTab[]
  active: string | null
  status: WorkspaceStatus
  editorReady: boolean
  secondary: SecondaryPane | null
  /** 一句话的临时反馈（几秒后自动消失），用于「已重新加载」这类不必打断编辑的结果 */
  notice: string | null
}

const EXT_LANGUAGE: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json',
  css: 'css', scss: 'scss', less: 'less',
  html: 'html', htm: 'html', vue: 'html', svelte: 'html',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  py: 'python', pyw: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell',
  ps1: 'powershell', psm1: 'powershell', bat: 'bat', cmd: 'bat',
  yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', conf: 'ini', env: 'ini', properties: 'ini',
  c: 'cpp', h: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', cs: 'csharp',
  java: 'java', kt: 'kotlin', go: 'go', rs: 'rust', rb: 'ruby', php: 'php',
  sql: 'sql', lua: 'lua', r: 'r', swift: 'swift', dart: 'dart', scala: 'scala',
  xml: 'xml', svg: 'xml', csproj: 'xml', plist: 'xml',
  dockerfile: 'dockerfile', gitignore: 'plaintext', diff: 'diff', patch: 'diff',
  txt: 'plaintext', log: 'plaintext', csv: 'plaintext'
}

function keyOf(path: string) {
  return path.toLowerCase()
}

function languageOf(name: string): string {
  const lower = name.toLowerCase()
  if (lower === 'dockerfile') return 'dockerfile'
  if (lower === '.gitignore' || lower === '.gitattributes' || lower === '.editorconfig') return 'plaintext'
  if (lower === 'makefile') return 'plaintext'
  const at = lower.lastIndexOf('.')
  if (at === -1) return 'plaintext'
  return EXT_LANGUAGE[lower.slice(at + 1)] ?? 'plaintext'
}

function readCss(name: string, fallback: string): string {
  try {
    return getComputedStyle(document.body).getPropertyValue(name).trim() || fallback
  } catch {
    return fallback
  }
}

function editorFontSize(): number {
  const size = prefs.getSnapshot().editorFontSize
  if (Number.isFinite(size) && size >= 8 && size <= 32) return size
  const raw = readCss('--dsf-editor-font-size', '')
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) && value >= 8 && value <= 32 ? value : 13
}

/** 编辑器字体：用户在设置里选的值优先，未设置时用 DSH 的代码字体变量 */
function editorFontFamily(): string {
  const chosen = prefs.getSnapshot().editorFontFamily
  if (chosen && chosen.trim()) return chosen
  return readCss('--dsv-mono', DEFAULT_EDITOR_FONT)
}

/** 与「编辑器细节设置」相关的 Monaco 选项（创建与改动时共用同一份） */
function editorPrefOptions() {
  const snapshot = prefs.getSnapshot()
  return {
    fontSize: editorFontSize(),
    fontFamily: editorFontFamily(),
    wordWrap: snapshot.editorWordWrap ? ('on' as const) : ('off' as const),
    tabSize: snapshot.editorTabSize,
    lineNumbers: snapshot.editorLineNumbers ? ('on' as const) : ('off' as const)
  }
}

let monacoRef: any = null
let editor: any = null
let container: HTMLElement | null = null
let diffEditor: any = null
let diffContainer: HTMLElement | null = null

const models = new Map<string, any>()
const savedVersion = new Map<string, number>()
/** diff 标签的两个模型（关闭标签时一起 dispose） */
const diffModels = new Map<string, { original: any; modified: any }>()
/** 每个模型基于的磁盘版本（判断草稿是否与磁盘冲突） */
const baseInfo = new Map<string, { size: number; mtimeMs: number }>()
const draftTimers = new Map<string, number>()
/** 正在把磁盘内容写回模型的 key：这段时间的内容事件不是用户编辑 */
const applyingDisk = new Set<string>()
/** 一次磁盘检查只跑一份，焦点事件与轮询撞在一起时不重复发请求 */
let syncRun: Promise<void> | null = null
/**
 * 检查失败（文件被删、权限不够）之后的下次探测时间。
 * 轮询 3 秒一轮，宿主每个失败都记一条日志，不退避就等于刷日志。
 */
const retryAfter = new Map<string, number>()
/** 连续失败次数，用来把退避从 3 秒拉到 30 秒 */
const probeFailures = new Map<string, number>()
/**
 * 上次确认超大（>2 MiB）的磁盘版本，形如 `{size, mtimeMs}`。
 * 与 baseInfo 分开：baseInfo 是「模型内容基于哪一版磁盘」的草稿基准，超大文件不推进它；
 * 这张表只回答「这个超大版本已经读/提示过了吗」，用来避免每轮重读 2 MiB。
 */
const oversizeSeen = new Map<string, { size: number; mtimeMs: number }>()
let noticeTimer: number | null = null
/** 用户操作提示的静默期截止时间：这段时间内的后台提示一律丢弃（issue #11 第 4 条） */
let noticeHoldUntil = 0

const TABS_KEY = 'dsv:tabs.v1'

let tabs: WorkspaceTab[] = []
let cursor = { line: 1, column: 1 }
/** 标签被整体倒掉时自增：正在跑的 restoreTabs 据此停手 */
let restoreToken = 0

/** 把当前编辑器状态同步到内核状态栏 */
function pushStatus() {
  const tab = active ? tabOf(active) : undefined
  const model = active ? models.get(active) : undefined
  statusInfo.set({
    line: cursor.line,
    column: cursor.column,
    language: tab ? languageOf(tab.name) : '',
    eol: model ? (model.getEOL() === '\r\n' ? 'CRLF' : 'LF') : ''
  })
}
let active: string | null = null
let status: WorkspaceStatus = { phase: 'idle', message: null }
let notice: string | null = null
let editorReady = false
let secondary: SecondaryPane | null = null
let editor2: any = null
let secondaryContainer: HTMLElement | null = null

const listeners = new Set<() => void>()
let snapshot: Snapshot = { tabs, active, status, editorReady, secondary: null, notice: null }

/** 把各模型上的诊断同步到「问题」面板 */
function publishProblems() {
  if (!monacoRef) return
  const list: Problem[] = []
  for (const [key, model] of models) {
    const tab = tabOf(key)
    const markers = monacoRef.editor.getModelMarkers({ resource: model.uri }) ?? []
    for (const marker of markers) {
      if (!marker.message) continue
      const severity: Problem['severity'] =
        marker.severity === 8 ? 'error' : marker.severity === 4 ? 'warning' : marker.severity === 2 ? 'info' : 'hint'
      list.push({
        path: tab?.path ?? model.uri.fsPath,
        name: tab?.name ?? model.uri.fsPath.split(/[\\/]/).pop() ?? '',
        line: marker.startLineNumber,
        column: marker.startColumn,
        severity,
        message: marker.message,
        source: marker.source ?? ''
      })
    }
  }
  list.sort((a, b) => (a.severity === b.severity ? a.line - b.line : a.severity < b.severity ? -1 : 1))
  problemsStore.set(list)
}

/**
 * 一次检查可能同时改好几个模型：`publish` 是全量重渲染 + 写 localStorage + 扫所有模型 markers，
 * 攒到检查结束再发一次就够，不必每个文件发一遍。
 *
 * 攒批期间 `publish` 是 no-op，而 `api.stat` / `api.read` 没有超时（远程 SFTP 也可能不回调），
 * 所以必须设上界：否则一个挂住的请求会让整个工作台 UI 停更，直到它自己结束。
 */
let deferredPublish = 0
let publishPending = false
let deferTimer: number | null = null
const DEFER_MAX_MS = 5000

function flushDeferredPublish() {
  if (deferTimer !== null) {
    window.clearTimeout(deferTimer)
    deferTimer = null
  }
  deferredPublish = 0
  if (!publishPending) return
  publishPending = false
  publish()
}

function beginDefer() {
  deferredPublish += 1
  if (deferTimer !== null) return
  // 看门狗：超时就强制放开 publish，宁可多渲染一次，也不能让 UI 永久停更
  deferTimer = window.setTimeout(() => {
    deferTimer = null
    if (deferredPublish > 0) flushDeferredPublish()
  }, DEFER_MAX_MS)
}

function endDefer() {
  deferredPublish = Math.max(0, deferredPublish - 1)
  if (deferredPublish === 0) flushDeferredPublish()
}

function publish() {
  if (deferredPublish > 0) {
    publishPending = true
    return
  }
  snapshot = { tabs: tabs.slice(), active, status: { ...status }, editorReady, secondary, notice }
  publishProblems()
  persistTabs()
  for (const listener of listeners) listener()
}

/** 记住打开的标签（只存路径，内容从磁盘/草稿恢复；对比标签不持久化） */
function persistTabs() {
  try {
    const fileTabs = tabs.filter((tab) => tab.kind === 'file')
    const list = fileTabs.slice(0, 20).map((tab) => ({ path: tab.path, name: tab.name }))
    const activeTab = active ? tabOf(active) : undefined
    localStorage.setItem(
      TABS_KEY,
      JSON.stringify({ v: 1, tabs: list, active: activeTab && activeTab.kind === 'file' ? activeTab.path : null })
    )
  } catch {
    /* ignore */
  }
}

/** 内容变化后延迟写草稿，避免每敲一个字都落一次盘 */
function scheduleDraft(key: string) {
  const existing = draftTimers.get(key)
  if (existing) window.clearTimeout(existing)
  const timer = window.setTimeout(() => {
    draftTimers.delete(key)
    const model = models.get(key)
    const tab = tabOf(key)
    if (!model || !tab) return
    if (!tab.dirty) {
      removeDraft(key)
      return
    }
    const base = baseInfo.get(key)
    putDraft(key, {
      text: model.getValue(),
      at: Date.now(),
      size: base?.size ?? 0,
      mtimeMs: base?.mtimeMs ?? 0
    })
  }, 1200)
  draftTimers.set(key, timer)
}

function cancelDraftTimer(key: string) {
  const timer = draftTimers.get(key)
  if (timer) window.clearTimeout(timer)
  draftTimers.delete(key)
}

/** 标签关掉后把按 key 记的辅助状态一起清掉，别留给同一个文件的下一次打开 */
function forgetKey(key: string) {
  removeDraft(key)
  forgetKeyKeepDraft(key)
}

/**
 * 与 `forgetKey` 相同，但保留草稿：草稿按绝对路径存（`dsv:drafts.v1`），
 * 切换 Folder 后重新打开同一个目录还能接回来。
 */
function forgetKeyKeepDraft(key: string) {
  cancelDraftTimer(key)
  retryAfter.delete(key)
  probeFailures.delete(key)
  oversizeSeen.delete(key)
}

/**
 * 一次「倒标签」的结果。
 *
 * `dirtyClosed` 只统计**内容已写进草稿**的未保存标签；`kept` 是「本该关掉、但内容装不进草稿
 * 所以留在原处」的个数。调用方要靠这两个数如实报告，别把没保存的算成已保留。
 */
type DropResult = { closed: number; dirtyClosed: number; kept: number }

/**
 * 倒掉满足条件的标签并回收模型。
 *
 * `keepDrafts` 时把防抖窗口里还没落盘的草稿先补写一次，再按 `forgetKeyKeepDraft` 收尾，
 * 这样「关闭标签」不会顺手把草稿清掉。
 */
function dropTabs(shouldDrop: (tab: WorkspaceTab) => boolean, options: { keepDrafts?: boolean } = {}): DropResult {
  // 无条件自增：`?folder=` 那次换根常常发生在 restoreTabs 还在读盘时，此时标签栏还是空的，
  // 「一条都不用关」也要让恢复队列里的旧目录标签作废，否则它们会被继续灌进新 Root。
  restoreToken += 1

  const dropped = tabs.filter(shouldDrop)
  if (dropped.length === 0) return { closed: 0, dirtyClosed: 0, kept: 0 }

  let dirtyClosed = 0
  let kept = 0
  const dropping = new Set<string>()
  for (const tab of dropped) {
    const model = models.get(tab.key)
    if (options.keepDrafts && tab.dirty && model) {
      const base = baseInfo.get(tab.key)
      const stored = putDraft(tab.key, {
        text: model.getValue(),
        at: Date.now(),
        size: base?.size ?? 0,
        mtimeMs: base?.mtimeMs ?? 0
      })
      if (!stored) {
        // 超过单条预算或存储写不进去：这份内容没有第二处副本，标签留在原处
        kept += 1
        continue
      }
      dirtyClosed += 1
    }
    dropping.add(tab.key)
  }

  // 分屏不能继续握着要销毁的模型（没被关掉的那栏不动）
  if (secondary && dropping.has(secondary.key)) detachSecondaryModel(secondary.key)

  for (const key of dropping) {
    try {
      models.get(key)?.dispose()
    } catch {
      /* ignore */
    }
    const pair = diffModels.get(key)
    if (pair) {
      try {
        pair.original?.dispose()
        pair.modified?.dispose()
      } catch {
        /* ignore */
      }
      diffModels.delete(key)
    }
    models.delete(key)
    savedVersion.delete(key)
    baseInfo.delete(key)
    if (options.keepDrafts) forgetKeyKeepDraft(key)
    else forgetKey(key)
  }

  tabs = tabs.filter((tab) => !dropping.has(tab.key))
  active = active && !dropping.has(active) ? active : (tabs[tabs.length - 1]?.key ?? null)
  syncEditor()
  publish()
  return { closed: dropping.size, dirtyClosed, kept }
}

/** 路径归一：分隔符统一成 `/`、去掉尾部分隔符（Windows 与 Unix 写法才比得动） */
function normalizePathKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * 标签是否落在 `rootKey` 之下。
 *
 * @param key 标签 key（小写绝对路径，见 `keyOf`）。
 * @param rootKey 当前 Root 的 key（同样是小写绝对路径）。
 */
function isUnderRoot(key: string, rootKey: string): boolean {
  const base = normalizePathKey(rootKey)
  // 根就是 `/` 或 `C:/`：所有绝对路径都在它下面
  if (!base) return true
  const target = normalizePathKey(key)
  return target === base || target.startsWith(`${base}/`)
}

/** 打开文件时把上次没保存的草稿接回来 */
function restoreDraft(key: string, model: any, file: { path: string; text: string; size: number; mtimeMs?: number }) {
  const draft = getDraft(key)
  if (!draft) return false
  if (draft.text === file.text) {
    removeDraft(key)
    return false
  }

  const sameBase = draft.size === file.size && draft.mtimeMs === (file.mtimeMs ?? 0)
  if (!sameBase) {
    const name = file.path.split(/[\\/]/).pop() ?? file.path
    if (!window.confirm(`${name} 在磁盘上已被修改，是否恢复上次未保存的草稿？`)) {
      removeDraft(key)
      return false
    }
  }

  model.setValue(draft.text)
  return true
}

function setStatus(phase: WorkspaceStatus['phase'], message: string | null) {
  if (status.phase === phase && status.message === message) return
  status = { ...status, phase, message }
  publish()
}

/**
 * 销毁某个文件的模型之前，先把右侧分屏与它的绑定解开。
 *
 * `secondary` 只记模型 key，`syncSecondary()` 靠它去 `models` 里取模型；模型删了却不清分屏，
 * 编辑器就一直握着一个已销毁的模型，表现是分屏静默空白、而标题还挂着那个文件名。
 *
 * 与公开的 `detachSecondary()` 不同：那个拆的是编辑器容器，这个只解一个模型的绑定。
 * 必须在 `dispose()` **之前**调用，且调用方负责随后的 `publish()`。
 */
function detachSecondaryModel(key: string) {
  if (!secondary || secondary.key !== key) return
  secondary = null
  try {
    editor2?.setModel(null)
  } catch {
    /* ignore */
  }
}

/** 提示来源：用户的显式操作有短暂优先权，不该被后台检查的提示立刻顶掉（issue #11 第 4 条） */
type NoticeOrigin = 'user' | 'background'
/** 用户操作提示的静默期：覆盖一次后台轮询（3s）并留出余量 */
const NOTICE_HOLD_MS = 4000

/** 临时提示：改完几秒后自己消失，不占状态机、也不挡编辑 */
function setNotice(text: string | null, origin: NoticeOrigin = 'background') {
  // 实测「已取消保存全部」会在约 2s 后被后台的「磁盘已变更」覆盖：用户的直接反馈先占住一段时间
  if (origin === 'background' && Date.now() < noticeHoldUntil) return
  if (text !== null && origin === 'user') noticeHoldUntil = Date.now() + NOTICE_HOLD_MS
  if (noticeTimer) {
    window.clearTimeout(noticeTimer)
    noticeTimer = null
  }
  if (notice !== text) {
    notice = text
    publish()
  }
  if (text !== null) {
    noticeTimer = window.setTimeout(() => {
      noticeTimer = null
      if (notice === null) return
      notice = null
      publish()
    }, 5000)
  }
}

/** 无条件关闭（脏检查由调用方负责）；不会为空活动标签做兜底 */
function forceClose(key: string) {
  const tab = tabOf(key)
  if (!tab) return
  const index = tabs.findIndex((item) => item.key === key)
  // 预览标签被替换时会走到这里：分屏里可能正显示同一个文件
  detachSecondaryModel(key)
  try {
    models.get(key)?.dispose()
  } catch {
    /* ignore */
  }
  const pair = diffModels.get(key)
  if (pair) {
    try {
      pair.original?.dispose()
      pair.modified?.dispose()
    } catch {
      /* ignore */
    }
    diffModels.delete(key)
  }
  models.delete(key)
  savedVersion.delete(key)
  baseInfo.delete(key)
  forgetKey(key)
  tabs = tabs.filter((item) => item.key !== key)
  if (active === key) {
    const next = tabs[Math.min(index, tabs.length - 1)]
    active = next ? next.key : null
  }
  syncEditor()
  publish()
}

function tabOf(key: string) {
  return tabs.find((tab) => tab.key === key)
}

function currentModel() {
  return active ? models.get(active) : undefined
}

/**
 * 从 diff 标签切回文件标签时，编辑器容器在 React 提交前还是 display:none，
 * 这时 focus() 会被浏览器静默忽略 —— 表现就是「行还在、光标没了」。
 * 所以 layout + focus 一律推迟到下一个宏任务（React 已提交、容器已可见）。
 */
function focusEditorSoon() {
  window.setTimeout(() => {
    const target = editor
    if (!target) return
    const tab = active ? tabOf(active) : undefined
    if (tab?.kind === 'diff') return
    try {
      target.layout()
      target.focus()
    } catch {
      /* 编辑器可能已销毁 */
    }
  }, 0)
}

/** 让编辑器显示当前活动模型（标签切换 / 首次挂载都走这里） */
function syncEditor() {
  const tab = active ? tabOf(active) : undefined

  // diff 标签：普通编辑器不动，只切对比编辑器
  if (tab?.kind === 'diff') {
    const pair = diffModels.get(tab.key)
    if (diffEditor && pair) {
      diffEditor.setModel(pair)
      window.setTimeout(() => {
        try {
          diffEditor.layout()
        } catch {
          /* ignore */
        }
      }, 0)
    }
    return
  }

  if (!editor) return
  const model = currentModel()
  if (model) {
    if (editor.getModel() !== model) editor.setModel(model)
    editor.updateOptions({ readOnly: tab?.readOnly === true })
    const position = editor.getPosition?.()
    if (position) cursor = { line: position.lineNumber, column: position.column }
    pushStatus()
    focusEditorSoon()
  } else {
    editor.setModel(null)
  }
}

/** 创建（或复用）对比编辑器 */
/** 让右侧分屏显示 secondary 指向的模型 */
function syncSecondary() {
  if (!editor2) return
  const model = secondary ? models.get(secondary.key) : null
  try {
    if (editor2.getModel() !== model) editor2.setModel(model ?? null)
  } catch {
    /* ignore */
  }
  for (const delay of [0, 60, 200]) {
    window.setTimeout(() => {
      try {
        editor2?.layout()
      } catch {
        /* ignore */
      }
    }, delay)
  }
}

function ensureDiffEditor() {
  if (diffEditor || !diffContainer || !monacoRef) return diffEditor
  diffEditor = monacoRef.editor.createDiffEditor(diffContainer, {
    theme: themeName(),
    automaticLayout: true,
    readOnly: true,
    originalEditable: false,
    renderSideBySide: true,
    enableSplitViewResizing: true,
    renderOverviewRuler: false,
    scrollBeyondLastLine: false,
    ...editorPrefOptions(),
    minimap: { enabled: false },
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false }
  })
  return diffEditor
}

function refreshDirty(key: string) {
  const model = models.get(key)
  const tab = tabOf(key)
  if (!model || !tab) return
  const dirty = model.getAlternativeVersionId() !== savedVersion.get(key)
  if (dirty !== tab.dirty) {
    tabs = tabs.map((item) => (item.key === key ? { ...item, dirty } : item))
    publish()
  }
}

/** 模型与标签的绑定只做一次：内容变化 → 脏标记 + 草稿 */
function trackModel(key: string, model: any) {
  model.onDidChangeContent(() => {
    // 磁盘内容写回模型不是用户编辑：这时候算脏会把刚对齐的标签又标脏
    if (applyingDisk.has(key)) return
    refreshDirty(key)
    scheduleDraft(key)
  })
}

/** 记录正在显示该模型的编辑器（主编辑器 / 右侧分屏）的位置与滚动 */
function viewStateOf(model: any) {
  const views: any[] = []
  if (editor && editor.getModel?.() === model) views.push(editor)
  if (editor2 && editor2.getModel?.() === model) views.push(editor2)
  return views.map((view) => ({ view, position: view.getPosition?.() ?? null, scrollTop: view.getScrollTop?.() ?? 0 }))
}

/**
 * 把位置与滚动放回去。
 * setValue 会把行数变少，光标行号可能越界，所以先按新模型夹一次；
 * 布局在写回后才稳定，再补一帧避免落到文档开头。
 */
function restoreViewState(saved: ReturnType<typeof viewStateOf>, model: any) {
  const apply = () => {
    for (const entry of saved) {
      try {
        if (entry.position) {
          const line = Math.min(entry.position.lineNumber, model.getLineCount())
          const column = Math.min(entry.position.column, model.getLineMaxColumn(line))
          entry.view.setPosition({ lineNumber: line, column })
        }
        entry.view.setScrollTop(entry.scrollTop)
      } catch {
        /* 编辑器可能已销毁 */
      }
    }
  }
  apply()
  requestAnimationFrame(apply)
}

/**
 * 用磁盘内容替换模型：版本基线归零、草稿清掉，标签回到干净状态。
 *
 * `setValue` 会清掉这个文件的撤销历史（Monaco 固有行为）：重载后 Ctrl+Z 回不到重载前的内容。
 * 冲突路径就是为了避免这一点才只标记、不覆盖。
 *
 * @returns 内容是否真的变了；只有元数据变了的 `touch` 不碰模型
 */
function applyDiskText(key: string, text: string, file: { size: number; mtimeMs: number }): boolean {
  const model = models.get(key)
  const tab = tabOf(key)
  if (!model || !tab || model.isDisposed?.()) return false
  const saved = viewStateOf(model)
  const replaced = model.getValue() !== text
  if (replaced) {
    // 守卫负责让这次写回不算用户编辑（setValue 同步触发 onDidChangeContent）；
    // savedVersion 在之后重设是第二道保险，防止别的监听器先算一次脏
    applyingDisk.add(key)
    try {
      model.setValue(text)
    } finally {
      applyingDisk.delete(key)
    }
  }
  savedVersion.set(key, model.getAlternativeVersionId())
  baseInfo.set(key, { size: file.size, mtimeMs: file.mtimeMs })
  removeDraft(key)
  cancelDraftTimer(key)
  retryAfter.delete(key)
  probeFailures.delete(key)
  oversizeSeen.delete(key)
  tabs = tabs.map((item) =>
    item.key === key
      ? { ...item, dirty: false, size: file.size, truncated: false, readOnly: false, externalChange: undefined }
      : item
  )
  if (replaced) restoreViewState(saved, model)
  publish()
  return replaced
}

/**
 * 脏标签遇到外部改动：只留痕，用户内容一个字都不动。
 * 提示由调用方聚合（一轮里可能有多个文件同时变），这里只负责状态。
 *
 * @returns 是否是新标记：已经标过的冲突不该每轮重新弹提示
 */
function markConflict(key: string, info: { size: number; mtimeMs: number; deleted?: boolean; dir?: boolean }): boolean {
  const tab = tabOf(key)
  if (!tab || tab.kind !== 'file') return false
  const same =
    tab.externalChange !== undefined &&
    tab.externalChange.size === info.size &&
    tab.externalChange.mtimeMs === info.mtimeMs &&
    tab.externalChange.deleted === info.deleted &&
    tab.externalChange.dir === info.dir
  // 每轮轮询都会走到这里：状态没变就不要重渲染，也不要重写 localStorage
  if (same) return false
  tabs = tabs.map((item) => (item.key === key ? { ...item, externalChange: { ...info } } : item))
  publish()
  return true
}

/**
 * 一次检查的结果。
 * `notice` 只装特殊情况的一句话；`fresh` 表示这次是新发现（冲突是否首次标记），
 * 调用方只对 fresh 的结果发提示，否则同一句提示会每轮重置计时器、永不消失。
 */
type DiskCheck = { result: 'unchanged' | 'reloaded' | 'conflict' | 'error'; notice?: string; fresh?: boolean }

/**
 * `force` 越过失败退避（用户点开文件 = 明确要看现在的磁盘内容）；
 * `followUp` 只用于「在途那轮结束后补跑一次」，避免 checkTab 自我递归。
 */
type CheckOptions = { force?: boolean; followUp?: boolean }

/**
 * 同一个 key 同时只跑一份检查：`openEntry` 的显式检查与后台那一轮可能撞在一起，
 * 两份 stat/read 都通过身份校验后各写一次 `setValue`，旧响应后到就会闪回上一版。
 */
const inflightChecks = new Map<string, Promise<DiskCheck>>()

function checkTab(key: string, options: CheckOptions = {}): Promise<DiskCheck> {
  const running = inflightChecks.get(key)
  if (running) {
    // 显式点开文件带的 force 不能被在途那轮吞掉：那一轮可能正处在失败退避里，
    // 直接复用它等于把 force 丢掉（issue #11 N5）。等它收尾后补一次强制检查。
    if (!options.force || options.followUp) return running
    return running.then(
      () => checkTab(key, { force: true, followUp: true }),
      () => checkTab(key, { force: true, followUp: true })
    )
  }
  const run = runCheckTab(key, options).finally(() => {
    // 补跑的强制检查可能已经登记成新的在途任务：只清理自己那一份
    if (inflightChecks.get(key) === run) inflightChecks.delete(key)
  })
  inflightChecks.set(key, run)
  return run
}

/**
 * 检查一个 file 标签的磁盘版本。
 *
 * 干净标签直接重载 —— 用户没有要保留的内容；脏标签只记冲突，内容一律不覆盖。
 * 删除 / 换成目录也走冲突这条路：内容可能还得救，保存即重建文件。
 *
 * 已知限制：远程工作区的 mtime 只有秒级（宿主 remote-fs 用秒 × 1000），
 * 同一秒内、大小不变的两次写入判定不出来。
 */
async function runCheckTab(key: string, options: CheckOptions = {}): Promise<DiskCheck> {
  const tab = tabOf(key)
  const model = models.get(key)
  if (!tab || tab.kind !== 'file' || !model) return { result: 'unchanged' }
  const path = tab.path
  const name = tab.name
  // 上一轮失败过：退避期内连 stat 都不发（宿主每个失败都记日志）。
  // 用户主动点开这个文件时用 force 越过退避：那是一次明确的「给我看现在的内容」
  const waitUntil = retryAfter.get(key)
  if (!options.force && waitUntil !== undefined && Date.now() < waitUntil) return { result: 'unchanged' }

  let size = 0
  let mtimeMs = 0
  try {
    const stat = await api.stat(path)
    if (stat.dir) {
      // 这个位置已经不是那个文件了：按「没了」处理，别让标签继续显示旧内容
      const fresh = markConflict(key, { size: 0, mtimeMs: 0, deleted: true, dir: true })
      return { result: 'conflict', fresh, notice: fresh ? `${name} 已被换成了目录，编辑器里的内容保持不动` : undefined }
    }
    size = stat.size
    mtimeMs = stat.mtimeMs
    retryAfter.delete(key)
    probeFailures.delete(key)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ENOENT') {
      const failures = (probeFailures.get(key) ?? 0) + 1
      probeFailures.set(key, failures)
      // 3s → 6s → 12s → 24s → 封顶 30s：删掉的文件不必每 3 秒问一次
      retryAfter.set(key, Date.now() + Math.min(30000, 3000 * 2 ** (failures - 1)))
      const fresh = markConflict(key, { size: 0, mtimeMs: 0, deleted: true })
      return { result: 'conflict', fresh }
    }
    // API 挂了 / EACCES / 403：自动刷新事实上已经停了，提示一次，之后只计数；恢复时清零
    const failures = (probeFailures.get(key) ?? 0) + 1
    probeFailures.set(key, failures)
    retryAfter.set(key, Date.now() + 30000)
    if (failures === 1) {
      return { result: 'error', notice: `无法检查 ${name} 的磁盘变更，自动刷新暂时不可用` }
    }
    return { result: 'error' }
  }

  // stat 期间标签可能被关掉、模型可能已销毁：Monaco 的版本号 getter 会 assert，读之前必须校验
  if (models.get(key) !== model || model.isDisposed?.() || !tabOf(key)) return { result: 'unchanged' }

  // 「磁盘回到模型基线」必须排在超大文件短路之前（issue #11 N6）：这一步只比两个数字、没有 IO，
  // 放前面才能保证「超大 + 冲突态 + 磁盘回退」时冲突标记一定被清掉。
  const base = baseInfo.get(key)
  if (sameVersion(base, { size, mtimeMs })) {
    // 磁盘又回到模型基于的版本（外部改动被撤销、被删的文件又回来了）：冲突标记不再成立
    if (tabOf(key)?.externalChange) {
      tabs = tabs.map((item) => (item.key === key ? { ...item, externalChange: undefined } : item))
      publish()
    }
    return { result: 'unchanged' }
  }

  // 上一个确认超大的磁盘版本还是这一份：连 2 MiB 都不必再读一遍
  const oversize = oversizeSeen.get(key)
  if (sameVersion(oversize, { size, mtimeMs })) return { result: 'unchanged' }

  if (model.getAlternativeVersionId() !== savedVersion.get(key)) {
    return { result: 'conflict', fresh: markConflict(key, { size, mtimeMs }) }
  }

  let file: ReadResult
  try {
    file = await api.read(path)
  } catch (error) {
    const failures = (probeFailures.get(key) ?? 0) + 1
    probeFailures.set(key, failures)
    retryAfter.set(key, Date.now() + 30000)
    if (failures === 1) return { result: 'error', notice: `读取 ${name} 的磁盘内容失败，自动刷新暂时不可用` }
    return { result: 'error' }
  }
  // read 期间标签可能被关掉、模型可能已销毁，用户也可能重新开始编辑：都不该覆盖
  const current = models.get(key)
  if (!current || current !== model || current.isDisposed?.() || !tabOf(key)) return { result: 'unchanged' }
  if (current.getAlternativeVersionId() !== savedVersion.get(key)) {
    return { result: 'conflict', fresh: markConflict(key, { size: file.size, mtimeMs: file.mtimeMs ?? mtimeMs }) }
  }
  if (file.binary) {
    const fresh = markConflict(key, { size: file.size, mtimeMs: file.mtimeMs ?? mtimeMs })
    return {
      result: 'conflict',
      fresh,
      notice: fresh ? `${name} 现在是二进制文件，编辑器里的内容保持不动` : undefined
    }
  }
  if (file.truncated) {
    // 截断文本只是前 2 MiB：灌进模型会静默毁掉用户看到的完整内容。
    // baseInfo 是草稿基准，这里不推进它（模型内容没跟着变）；记下这个磁盘版本，
    // 下一轮在 read 之前就能短路掉，不必每 3 秒重传 2 MiB
    const version = { size: file.size, mtimeMs: file.mtimeMs ?? mtimeMs }
    const first = oversizeSeen.get(key)?.size !== version.size || oversizeSeen.get(key)?.mtimeMs !== version.mtimeMs
    oversizeSeen.set(key, version)
    tabs = tabs.map((item) => (item.key === key ? { ...item, size: file.size, truncated: true, readOnly: true } : item))
    publish()
    return { result: 'unchanged', notice: first ? `${name} 超过 2 MiB，已截断，磁盘改动不会自动重载` : undefined }
  }
  const replaced = applyDiskText(key, file.text, { size: file.size, mtimeMs: file.mtimeMs ?? mtimeMs })
  return replaced ? { result: 'reloaded' } : { result: 'unchanged' }
}

/** 一轮最多同时问几个文件：远程一次 stat 就是一次 SFTP 往返，串行会吃满整个轮询周期 */
const CHECK_BATCH = 4

/** 逐个检查已打开的 file 标签；同一时刻只跑一份 */
async function checkOpenTabs(): Promise<void> {
  // 快照按检查开始时的标签集合走；检查中新增的标签由下一轮接上
  const keys = tabs.filter((tab) => tab.kind === 'file').map((tab) => tab.key)
  const reloaded: string[] = []
  const conflicts: string[] = []
  let firstNotice: string | null = null

  // 有界并发 + 一轮一次 publish：一批里可能同时改好几个模型
  beginDefer()
  try {
    for (let index = 0; index < keys.length; index += CHECK_BATCH) {
      const batch = keys.slice(index, index + CHECK_BATCH)
      const checked = await Promise.all(
        batch.map(async (key) => {
          if (!tabOf(key)) return null
          try {
            return { key, check: await checkTab(key) }
          } catch (error) {
            // 一个 key 出问题不能打断整轮，更不能变成 unhandled rejection
            console.error('[dsh-vscode-ide] 检查磁盘变更失败', key, error)
            retryAfter.set(key, Date.now() + 30000)
            return null
          }
        })
      )
      for (const item of checked) {
        if (!item) continue
        const name = tabOf(item.key)?.name
        if (item.check.notice && !firstNotice) firstNotice = item.check.notice
        if (item.check.result === 'reloaded' && name) reloaded.push(name)
        if (item.check.result === 'conflict' && name && item.check.fresh !== false) conflicts.push(name)
      }
    }
  } finally {
    endDefer()
  }

  // 一轮只发一句：多条提示互相覆盖，用户最后只看到其中一条
  if (firstNotice) {
    setNotice(firstNotice)
    return
  }
  if (reloaded.length === 1) setNotice(`已重新加载 ${reloaded[0]}`)
  else if (reloaded.length > 1) setNotice(`已重新加载 ${reloaded.length} 个文件`)
  else if (conflicts.length === 1) setNotice(`${conflicts[0]} 在磁盘上已变更，保存前会再次确认`)
  else if (conflicts.length > 1) setNotice(`${conflicts.length} 个文件在磁盘上已变更，保存前会再次确认`)
}

/** 写盘前的一次新鲜磁盘探测：missing 与 unknown 必须分开，处理方式不同 */
type DiskProbe = { kind: 'file'; size: number; mtimeMs: number } | { kind: 'missing' } | { kind: 'unknown'; message: string }

async function probeDisk(path: string): Promise<DiskProbe> {
  try {
    const stat = await api.stat(path)
    // 被换成目录 = 这个位置已经不是那个文件了
    if (stat.dir) return { kind: 'missing' }
    return { kind: 'file', size: stat.size, mtimeMs: stat.mtimeMs }
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unknown', message: error instanceof Error ? error.message : String(error) }
  }
}

/** 宿主错误码 → 人话；未知码保留原文，至少不把 `is a directory` 直接甩给用户 */
function errorText(error: unknown): string {
  const code = (error as { code?: string }).code
  if (code === 'is-dir') return '这个位置现在是一个目录'
  if (code === 'too-large') return '文件太大，宿主拒绝了这次写入'
  if (code === 'ENOENT') return '文件已不在磁盘上'
  if (code === 'outside') return '路径不在工作区内'
  return error instanceof Error ? error.message : String(error)
}

/** 用户主动放弃自己的修改，按磁盘内容重开这个标签 */
async function reloadTabFromDisk(key: string): Promise<boolean> {
  const tab = tabOf(key)
  const model = models.get(key)
  if (!tab || tab.kind !== 'file' || !model) return false
  if (model.getAlternativeVersionId() !== savedVersion.get(key)) {
    if (!window.confirm(`重新加载 ${tab.name} 会丢弃未保存的修改，确定继续？`)) return false
  }
  try {
    const file = await api.read(tab.path)
    if (file.binary) {
      setStatus('error', `${tab.name} 是二进制文件，编辑器只处理文本`)
      return false
    }
    if (file.truncated) {
      // 也用于「保存触发的更新」：措辞对两种入口都成立
      setStatus('error', `${tab.name} 超过 2 MiB，已截断，无法按磁盘内容更新`)
      return false
    }
    applyDiskText(key, file.text, { size: file.size, mtimeMs: file.mtimeMs ?? 0 })
    setStatus('ready', null)
    setNotice(`已重新加载 ${tab.name}`, 'user')
    return true
  } catch (error) {
    // 删除态不从 TabBar 提供入口，但命令面板和右键菜单仍可能走到这里：给一句人话
    const code = (error as { code?: string }).code
    if (code === 'ENOENT') {
      setStatus('error', `${tab.name} 已不在磁盘上，无法重新加载`)
      return false
    }
    if (code === 'is-dir') {
      setStatus('error', `${tab.name} 现在是一个目录，无法重新加载`)
      return false
    }
    setStatus('error', `重新加载失败：${errorText(error)}`)
    return false
  }
}

/** 批量保存的聚合确认可能停留很久：超过这个年龄的探测结果不能当作「写盘前的现状」（issue #11 N4） */
const PROBE_MAX_AGE_MS = 5000

/**
 * 保存一个标签（模块内部实现，公共入口只有 `workspace.save` / `workspace.saveAll`）。
 *
 * 写盘前一定先 `stat` 一次：`tab.externalChange` 只由后台检查写入，而检查最多 3s 一次、
 * 关窗或退避期间完全不跑 —— 只信这个标记，外部改动后立刻 Ctrl+S 仍会静默覆盖。
 * 标记降级为 UI 提示，闸门是这次真实的 stat。
 *
 * 已知残留：stat 与 write 之间仍有毫秒级窗口，外部写入撞进去仍会被覆盖。彻底消除需要
 * 宿主提供 compare-and-swap（写时带 expected size/mtime，不一致回 409），而本 issue 限定
 * 不新增后端 API；写后回读只能发现冲突、无法回滚，还要多一次远程往返，不划算。
 *
 * @param options.confirm 是否弹覆盖确认（`saveAll` 在外面聚合问过一次，这里传 false）
 * @param options.probe 复用调用方刚做过的探测，避免批量保存对每个文件探两次
 * @param options.probedAt 那次探测的时间戳；超过 `PROBE_MAX_AGE_MS` 就不再复用它
 * @param options.confirmed 该文件是否已在聚合确认里被用户点名同意覆盖
 * @returns 是否写盘成功（干净标签按磁盘重载也算成功）
 */
async function saveTab(
  key: string,
  options: { confirm: boolean; probe?: DiskProbe; probedAt?: number; confirmed?: boolean }
): Promise<boolean> {
  const model = models.get(key)
  const tab = tabOf(key)
  if (!model || !tab) return false
  if (tab.readOnly) {
    // 只读标签（超过 2 MiB 被截断）按保存不能静默无操作，否则用户以为存上了
    setNotice(`${tab.name} 是只读标签（超过 2 MiB 已截断），不会写回`, 'user')
    return false
  }

  // 探测结果过期（用户在聚合确认弹窗上停留太久）就重探一次：写盘闸门只认「此刻」的磁盘状态
  const stale = options.probedAt !== undefined && Date.now() - options.probedAt > PROBE_MAX_AGE_MS
  const probe = options.probe && !stale ? options.probe : await probeDisk(tab.path)
  if (probe.kind === 'unknown') {
    setStatus('error', `无法确认磁盘版本，已取消保存：${probe.message}`)
    return false
  }
  const base = baseInfo.get(key)
  const changed = diskChanged(base, probe)
  // 没有可信 mtime 时，别说成「已被外部修改」——我们其实不知道
  const unknownVersion = probe.kind === 'file' && ((base?.mtimeMs ?? 0) <= 0 || probe.mtimeMs <= 0)
  // 聚合确认用的是过期探测，而这个文件在等待期间又被改过、又不在用户确认过的名单里：
  // 宁可跳过并说明，也不按「已经确认」静默覆盖（issue #11 N4）
  if (changed && !options.confirm && stale && !options.confirmed) {
    setNotice(`${tab.name} 在确认之后又被修改，本次跳过`, 'user')
    return false
  }
  if (!changed && !tab.dirty) return false

  // 文件已经不在：只有脏标签才有「重建」的意义，干净标签按保存不该复活被删掉的文件
  if (probe.kind === 'missing' && !tab.dirty) {
    setStatus('error', `${tab.name} 已不在磁盘上，无法保存`)
    return false
  }
  // 干净标签没有内容要保存：磁盘变了就按磁盘重载，别把打开时的旧内容写回去覆盖它
  if (!tab.dirty && probe.kind === 'file' && changed) {
    return reloadTabFromDisk(key)
  }
  // 删除 / 换成目录时仍然写盘：这是「用编辑器里的内容重建文件」的显式动作
  if (changed && options.confirm) {
    const message =
      probe.kind === 'missing'
        ? `${tab.name} 已不在磁盘上（可能被删除或换成了目录），继续保存会重新创建它。确定保存？`
        : unknownVersion
          ? `${tab.name} 的磁盘版本无法确认是否被改过（拿不到修改时间），继续保存可能覆盖外部改动。确定保存？`
          : `${tab.name} 在磁盘上已被外部修改，继续保存会覆盖这些改动（也可以先「从磁盘重新加载」放弃自己的修改）。确定覆盖？`
    if (!window.confirm(message)) {
      setNotice('已取消保存：磁盘内容与打开时不同', 'user')
      return false
    }
  }

  setStatus('loading', '保存中…')
  try {
    const result = await api.write(tab.path, model.getValue())
    savedVersion.set(key, model.getAlternativeVersionId())
    baseInfo.set(key, { size: result.size, mtimeMs: result.mtimeMs })
    removeDraft(key)
    // 写成功说明文件在（或被重新创建），失败退避立即作废
    retryAfter.delete(key)
    probeFailures.delete(key)
    oversizeSeen.delete(key)
    tabs = tabs.map((item) =>
      item.key === key ? { ...item, dirty: false, size: result.size, externalChange: undefined } : item
    )
    setStatus('ready', `已保存 ${tab.name}`)
    publish()
    return true
  } catch (error) {
    setStatus('error', `保存失败：${errorText(error)}`)
    return false
  }
}

/**
 * 两个「磁盘版本」是否相同。
 *
 * 远程工作区的 read 拿不到 mtime 时宿主会回 0（旧宿主），而 stat 是服务端整秒 × 1000：
 * 拿 0 跟真实值做 `===` 永远不成立，量级上等于「每轮都算变了」—— 每 3 秒重读整个文件。
 * 任一侧未知（<= 0）时只信 size，与 CHANGELOG 的远程已知限制同一口径。
 */
function sameVersion(
  a: { size: number; mtimeMs: number } | undefined,
  b: { size: number; mtimeMs: number } | undefined
): boolean {
  if (!a || !b) return false
  if (a.size !== b.size) return false
  if (a.mtimeMs <= 0 || b.mtimeMs <= 0) return true
  return a.mtimeMs === b.mtimeMs
}

/**
 * 磁盘还是不是模型基于的那一份 —— **保存闸门专用**。
 *
 * 这里刻意保守：拿不到 mtime 也算「变了」，宁可多问一次确认。
 * 与轮询用的 sameVersion 方向相反，因为两侧代价不对称：
 * 轮询误判「变了」只是多重读一次文件、还能自愈；保存误判「没变」就是静默覆盖，
 * 正是本 issue 要消灭的情形。正常路径（两侧都有 mtime）照样是严格比较，不多问。
 */
function diskChanged(base: { size: number; mtimeMs: number } | undefined, probe: DiskProbe): boolean {
  if (probe.kind !== 'file') return true
  if (!base) return true
  if (base.size !== probe.size) return true
  if (base.mtimeMs <= 0 || probe.mtimeMs <= 0) return true
  return base.mtimeMs !== probe.mtimeMs
}

/** 单飞加载 Monaco；失败时把完整错误打到控制台，UI 只留一句可点的提示 */
let loadingPromise: Promise<any> | null = null
async function ensureMonaco(): Promise<any> {
  if (monacoRef) return monacoRef
  if (!loadingPromise) {
    setStatus('loading', '正在加载 Monaco…')
    loadingPromise = loadMonaco()
      .then((monaco) => {
        monacoRef = monaco
        return monaco
      })
      .catch((error) => {
        console.error('[dsh-vscode-ide] Monaco 加载失败', error)
        setStatus('error', 'Monaco 加载失败，点这里重试（详细原因见控制台）')
        return null
      })
      .finally(() => {
        loadingPromise = null
      })
  }
  return loadingPromise
}

export const workspace = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },

  getSnapshot(): Snapshot {
    return snapshot
  },

  /** 把 Monaco 挂到一个容器上（窗口打开时调用） */
  async attach(element: HTMLElement) {
    container = element
    const monaco = await ensureMonaco()
    if (!monaco || editor) return

    defineThemes(monaco, document.body)
    editor = monaco.editor.create(element, {
      theme: themeName(),
      automaticLayout: true,
      ...editorPrefOptions(),
      minimap: { enabled: true, maxColumn: 90, renderCharacters: false },
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      cursorBlinking: 'smooth',
      cursorSmoothCaretAnimation: 'on',
      renderWhitespace: 'selection',
      detectIndentation: false,
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: true, indentation: true },
      padding: { top: 8, bottom: 8 },
      fixedOverflowWidgets: false,
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
      overviewRulerBorder: false,
      renderLineHighlight: 'line',
      wordWrap: 'off'
    } as any)

    editorReady = true
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      if (active) void workspace.save(active)
    })
    editor.onDidChangeCursorPosition((event: any) => {
      cursor = { line: event.position.lineNumber, column: event.position.column }
      pushStatus()
    })
    editor.onDidChangeModel(() => {
      const position = editor.getPosition?.()
      if (position) cursor = { line: position.lineNumber, column: position.column }
      pushStatus()
    })
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, () => {
      if (active) workspace.close(active)
    })

    syncEditor()
    monaco.editor.onDidChangeMarkers(() => publishProblems())
    publishProblems()
    setStatus('ready', null)
    publish()
  },

  /** 右侧分屏容器 */
  async attachSecondary(element: HTMLElement) {
    secondaryContainer = element
    const monaco = monacoRef ?? (await ensureMonaco())
    if (!monaco) return

    // 容器刚挂上 DOM 时高度可能还是 0，此时创建 Monaco 会得到一个"看不见"的编辑器
    const ensure = (attempt = 0) => {
      if (editor2) {
        syncSecondary()
        return
      }
      if (!element.isConnected || attempt > 20) return
      if (element.clientHeight < 40) {
        requestAnimationFrame(() => ensure(attempt + 1))
        return
      }
      editor2 = monaco.editor.create(element, {
        theme: themeName(),
        automaticLayout: true,
        ...editorPrefOptions(),
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
        overviewRulerBorder: false,
        renderLineHighlight: 'line'
      } as any)
      syncSecondary()
    }
    ensure()
  },

  detachSecondary() {
    try {
      editor2?.dispose()
    } catch {
      /* ignore */
    }
    editor2 = null
    secondaryContainer = null
  },

  /** 在右侧打开一个文件（不清空主编辑器标签） */
  async openSecondary(entry: Entry) {
    layout.open()
    const key = keyOf(entry.path)
    if (!models.has(key)) {
      try {
        const file = await api.read(entry.path)
        if (file.binary) {
          setStatus('error', `${entry.name} 是二进制文件，右侧分屏只处理文本`)
          return
        }
        const monaco = monacoRef ?? (await ensureMonaco())
        if (!monaco) return
        const model = monaco.editor.createModel(file.text, languageOf(entry.name), monaco.Uri.file(file.path))
        models.set(key, model)
        savedVersion.set(key, model.getAlternativeVersionId())
        baseInfo.set(key, { size: file.size, mtimeMs: file.mtimeMs ?? 0 })
        trackModel(key, model)
      } catch (error) {
        setStatus('error', `右侧打开失败：${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
    secondary = { key, path: entry.path, name: entry.name }
    syncSecondary()
    publish()
  },

  closeSecondary() {
    secondary = null
    try {
      editor2?.setModel(null)
    } catch {
      /* ignore */
    }
    publish()
  },

  /** 对比编辑器的容器（窗口打开时由 EditorPane 调用） */
  async attachDiff(element: HTMLElement) {
    diffContainer = element
    if (!monacoRef) return
    ensureDiffEditor()
    syncEditor()
  },

  detachDiff() {
    try {
      diffEditor?.dispose()
    } catch {
      /* ignore */
    }
    diffEditor = null
    diffContainer = null
  },

  /** 窗口关闭时销毁编辑器（模型保留，重新打开内容还在） */
  detach() {
    try {
      editor?.dispose()
    } catch {
      /* ignore */
    }
    editor = null
    container = null
    editorReady = false
    publish()
  },

  /** 设置里改了编辑器外观（字体 / 字号 / 换行 / Tab / 行号）：就地更新，不用重开标签 */
  syncEditorOptions() {
    const options = editorPrefOptions()
    try {
      editor?.updateOptions?.(options)
    } catch {
      /* ignore */
    }
    try {
      editor2?.updateOptions?.(options)
    } catch {
      /* ignore */
    }
    try {
      diffEditor?.getOriginalEditor?.()?.updateOptions?.(options)
      diffEditor?.getModifiedEditor?.()?.updateOptions?.(options)
    } catch {
      /* ignore */
    }
    const target = editor
    if (target) {
      requestAnimationFrame(() => {
        try {
          target.layout()
        } catch {
          /* ignore */
        }
      })
    }
  },

  /** 深浅色 / 内置主题切换 */
  syncTheme() {
    if (!monacoRef) return
    syncTheme(monacoRef)
    try {
      editor2?.updateOptions?.({ theme: themeName() })
    } catch {
      /* ignore */
    }
    // 主题切换后整块重排一次，避免背景层残留旧色（浅色主题下就是白块）
    const target = editor
    if (target) {
      requestAnimationFrame(() => {
        try {
          target.layout()
        } catch {
          /* ignore */
        }
      })
    }
  },

  /** 从文件树打开一个文件 */
  async openEntry(entry: Entry, options: { preview?: boolean; cancelled?: () => boolean } = {}) {
    layout.open()
    const key = keyOf(entry.path)
    if (models.has(key)) {
      // 模型可能是在右侧分屏里创建、还没进标签栏的：补一个标签再激活，
      // 否则会出现「内容切了、标题和面包屑还停在旧文件」的情况
      if (!tabOf(key)) {
        const model = models.get(key)
        const dirty = Boolean(model) && model.getAlternativeVersionId() !== savedVersion.get(key)
        const nextTab: WorkspaceTab = {
          key,
          path: entry.path,
          name: entry.name,
          dirty,
          readOnly: false,
          size: 0,
          truncated: false,
          kind: 'file',
          preview: options.preview === true && !dirty
        }
        const previewIndex = options.preview
          ? tabs.findIndex((tab) => tab.preview === true && tab.kind === 'file' && !tab.dirty)
          : -1
        if (previewIndex >= 0) {
          const replaced = tabs[previewIndex]
          if (replaced.key !== key) {
            forceClose(replaced.key)
            const insertAt = Math.min(previewIndex, tabs.length)
            tabs = [...tabs.slice(0, insertAt), nextTab, ...tabs.slice(insertAt)]
          } else {
            tabs = tabs.map((tab) => (tab.key === key ? nextTab : tab))
          }
        } else {
          tabs = [...tabs, nextTab]
        }
      }
      active = key
      syncEditor()
      publish()
      // 模型还在内存里，直接返回等于把内容冻在第一次打开的那一刻：
      // 点同一个文件也该看到磁盘上的新内容，脏标签则只会多一个冲突标记。
      // 反馈与轮询路径一致：点开也能看到「已重新加载 / 磁盘已变更」
      const check = await checkTab(key, { force: true })
      if (check.notice) setNotice(check.notice, 'user')
      else if (check.result === 'reloaded') setNotice(`已重新加载 ${entry.name}`, 'user')
      else if (check.result === 'conflict') setNotice(`${entry.name} 在磁盘上已变更，保存前会再次确认`, 'user')
      return
    }

    setStatus('loading', `读取 ${entry.name}…`)
    try {
      const file = await api.read(entry.path)
      if (file.binary) {
        setStatus('error', `${entry.name} 是二进制文件，编辑器只处理文本`)
        return
      }
      if (!monacoRef) {
        const monaco = await ensureMonaco()
        if (!monaco) {
          setStatus('error', 'Monaco 未就绪，无法打开文件（原因见控制台）')
          return
        }
      }

      // 读盘/Monaco 就绪期间 Folder 可能已经换了：那次打开作废，别把旧目录的文件塞进标签栏
      if (options.cancelled?.()) return

      const path = file.path
      const modelKey = keyOf(path)
      let model = models.get(modelKey)
      let restoredDraft = false
      if (!model) {
        model = monacoRef.editor.createModel(file.text, languageOf(entry.name), monacoRef.Uri.file(path))
        models.set(modelKey, model)
        savedVersion.set(modelKey, model.getAlternativeVersionId())
        baseInfo.set(modelKey, { size: file.size, mtimeMs: file.mtimeMs ?? 0 })
        trackModel(modelKey, model)
        // 注意：草稿是在标签创建之前接回的，那时 refreshDirty 找不到标签，
        // 所以这里的 dirty 必须直接从模型版本号算，不能写死 false
        restoredDraft = restoreDraft(modelKey, model, file)
      }

      const isDirty = model.getAlternativeVersionId() !== savedVersion.get(modelKey)

      const nextTab: WorkspaceTab = {
        key: modelKey,
        path,
        name: entry.name,
        dirty: isDirty,
        readOnly: file.truncated,
        size: file.size,
        truncated: file.truncated,
        kind: 'file',
        preview: options.preview === true && !isDirty
      }

      // 预览模式：替换掉上一个干净的预览标签（未保存的文件不替换）
      const previewIndex = options.preview
        ? tabs.findIndex((tab) => tab.preview === true && tab.kind === 'file' && !tab.dirty)
        : -1
      if (previewIndex >= 0) {
        const replaced = tabs[previewIndex]
        if (replaced.key !== modelKey) {
          // 先回收被替换的预览标签（模型/草稿/版本表），再在原位置放入新标签
          forceClose(replaced.key)
          const insertAt = Math.min(previewIndex, tabs.length)
          tabs = [...tabs.slice(0, insertAt), nextTab, ...tabs.slice(insertAt)]
        } else {
          tabs = tabs.map((tab) => (tab.key === modelKey ? nextTab : tab))
        }
      } else {
        tabs = [...tabs, nextTab]
      }
      active = modelKey
      syncEditor()
      setStatus(
        'ready',
        restoredDraft
          ? `已恢复 ${entry.name} 的未保存草稿`
          : file.truncated
            ? '文件超过 2 MiB，已截断并切换为只读'
            : null
      )
      publish()
    } catch (error) {
      setStatus('error', `打开失败：${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /** 启动时恢复上次打开的标签（窗口本来就是打开的状态才恢复） */
  async restoreTabs() {
    if (tabs.length > 0) return
    if (!layout.getSnapshot().open) return

    let saved: { v?: number; tabs?: Array<{ path?: string; name?: string }>; active?: string } | null = null
    try {
      saved = JSON.parse(localStorage.getItem(TABS_KEY) || 'null')
    } catch {
      saved = null
    }
    if (!saved || saved.v !== 1 || !Array.isArray(saved.tabs)) return

    const mine = restoreToken
    for (const item of saved.tabs.slice(0, 10)) {
      if (!item || typeof item.path !== 'string') continue
      const name = typeof item.name === 'string' ? item.name : item.path.split(/[\\/]/).pop() ?? item.path
      if (mine !== restoreToken) return
      // 恢复期间 Root 可能已经换成别的目录（例如 `?folder=` 异步解析完）：旧目录的文件不恢复，
      // 否则它们会在新根下每次保存/读盘都 403（`outside`）
      const root = folder.getSnapshot().root
      if (root && !isUnderRoot(keyOf(item.path), keyOf(root))) continue
      await workspace.openEntry({ path: item.path, name, dir: false, size: 0, mtimeMs: 0 }, { cancelled: () => mine !== restoreToken })
      // 恢复途中 Folder 换了（或被整体倒掉）：旧目录的标签不该继续往里塞
      if (mine !== restoreToken) return
    }

    if (mine !== restoreToken) return
    if (typeof saved.active === 'string') {
      const key = keyOf(saved.active)
      if (models.has(key)) {
        active = key
        syncEditor()
        publish()
      }
    }
  },

  /** 把预览标签固定下来（双击标签 / 双击文件时调用） */
  pin(key: string) {
    let changed = false
    tabs = tabs.map((tab) => {
      if (tab.key === key && tab.preview) {
        changed = true
        return { ...tab, preview: false }
      }
      return tab
    })
    if (changed) publish()
  },

  /** 拖拽排序：把 fromKey 移到 toIndex 的位置 */
  moveTab(fromKey: string, toIndex: number) {
    const from = tabs.findIndex((tab) => tab.key === fromKey)
    if (from < 0) return
    const clamped = Math.max(0, Math.min(toIndex, tabs.length - 1))
    if (clamped === from) return
    const next = tabs.slice()
    const [moved] = next.splice(from, 1)
    next.splice(clamped, 0, moved)
    tabs = next
    publish()
  },

  /** 关闭其他标签（脏文件先确认） */
  closeOthers(key: string) {
    const rest = tabs.filter((tab) => tab.key !== key)
    const dirty = rest.filter((tab) => tab.dirty)
    if (dirty.length > 0 && !window.confirm(`${dirty.length} 个其他标签有未保存的修改，确定关闭？`)) return
    for (const tab of rest) forceClose(tab.key)
  },

  /** 关闭右侧标签 */
  closeRight(key: string) {
    const index = tabs.findIndex((tab) => tab.key === key)
    if (index < 0) return
    const rest = tabs.slice(index + 1)
    const dirty = rest.filter((tab) => tab.dirty)
    if (dirty.length > 0 && !window.confirm(`${dirty.length} 个右侧标签有未保存的修改，确定关闭？`)) return
    for (const tab of rest) forceClose(tab.key)
  },

  /** 关闭所有已保存的标签（保留脏文件） */
  closeSaved() {
    for (const tab of tabs.filter((item) => !item.dirty && !item.preview)) forceClose(tab.key)
  },

  activate(key: string) {
    if (!models.has(key) && !tabOf(key)) return
    active = key
    syncEditor()
    publish()
  },

  /** 打开一个只读对比标签（Monaco createDiffEditor） */
  async openDiff(left: DiffSide, right: DiffSide) {
    layout.open()
    const monaco = await ensureMonaco()
    if (!monaco) {
      setStatus('error', 'Monaco 未就绪，无法打开对比')
      return
    }

    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const key = `diff:${id}`
    const original = monaco.editor.createModel(left.text, languageOf(left.name), monaco.Uri.parse(`dsv-diff:/${id}/left`))
    const modified = monaco.editor.createModel(right.text, languageOf(right.name), monaco.Uri.parse(`dsv-diff:/${id}/right`))
    diffModels.set(key, { original, modified })

    tabs = [
      ...tabs,
      {
        key,
        path: left.path,
        name: `${left.name} ⇄ ${right.name}`,
        dirty: false,
        readOnly: true,
        size: 0,
        truncated: false,
        kind: 'diff',
        diff: { left, right }
      }
    ]
    active = key
    ensureDiffEditor()
    syncEditor()
    setStatus('ready', null)
    publish()
  },

  /** 当前文件：未保存内容 vs Git HEAD */
  async compareWithHead() {
    const current = workspace.getSnapshot()
    const tab = current.tabs.find((item) => item.key === current.active && item.kind === 'file')
    if (!tab) {
      setStatus('error', '请先打开一个文件，再执行「与 HEAD 比较」')
      return
    }
    const model = models.get(tab.key)
    if (!model) return
    try {
      // 多仓库工作区：这个文件属于哪个仓库就用哪个仓库的调用目标（工作区根通常不是仓库）。
      // 一个仓库都对不上时退回工作区根，按宿主自己的解释来，不额外弹错。
      const target = repoTargetForPath(tab.path)
      const head = await api.gitHead(tab.path, target ?? undefined)
      await workspace.openDiff(
        { path: tab.path, name: `${tab.name} · HEAD`, text: head.exists ? head.text : '' },
        { path: tab.path, name: `${tab.name} · 未保存`, text: model.getValue() }
      )
    } catch (error) {
      setStatus('error', `对比失败：${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /** 当前文件：未保存内容 vs 磁盘内容 */
  async compareWithDisk() {
    const current = workspace.getSnapshot()
    const tab = current.tabs.find((item) => item.key === current.active && item.kind === 'file')
    if (!tab) {
      setStatus('error', '请先打开一个文件，再执行「与磁盘比较」')
      return
    }
    const model = models.get(tab.key)
    if (!model) return
    try {
      const disk = await api.read(tab.path)
      if (disk.binary) {
        setStatus('error', '二进制文件不支持对比')
        return
      }
      await workspace.openDiff(
        { path: tab.path, name: `${tab.name} · 磁盘`, text: disk.text },
        { path: tab.path, name: `${tab.name} · 未保存`, text: model.getValue() }
      )
    } catch (error) {
      setStatus('error', `对比失败：${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /** 比较两个磁盘文件 */
  async compareFiles(leftPath: string, rightPath: string) {
    try {
      const [left, right] = await Promise.all([api.read(leftPath), api.read(rightPath)])
      if (left.binary || right.binary) {
        setStatus('error', '二进制文件不支持对比')
        return
      }
      const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path
      await workspace.openDiff(
        { path: left.path, name: nameOf(left.path), text: left.text },
        { path: right.path, name: nameOf(right.path), text: right.text }
      )
    } catch (error) {
      setStatus('error', `对比失败：${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /** 保存当前标签；干净标签在磁盘变了时按磁盘重载，而不是把旧内容写回去 */
  save(key: string): Promise<boolean> {
    return saveTab(key, { confirm: true })
  },

  /**
   * 保存全部脏标签（只读标签跳过）。
   *
   * 冲突文件先探一遍磁盘、聚合成一次确认：批量保存里逐个弹窗会点不完。
   * 探测结果直接交给 `saveTab` 复用，远程工作区不会对每个文件探两次。
   * 计数按真实写盘结果统计，取消/失败的文件不能算进「已保存」。
   */
  async saveAll() {
    const dirty = tabs.filter((tab) => tab.dirty && !tab.readOnly)
    if (dirty.length === 0) return

    const probes = new Map<string, DiskProbe>()
    const probesAt = new Map<string, number>()
    const risky: string[] = []
    const riskyKeys = new Set<string>()
    for (const tab of dirty) {
      const probe = await probeDisk(tab.path)
      probes.set(tab.key, probe)
      probesAt.set(tab.key, Date.now())
      if (probe.kind === 'unknown') {
        setStatus('error', `无法确认 ${tab.name} 的磁盘版本，已取消保存全部`)
        return
      }
      if (diskChanged(baseInfo.get(tab.key), probe)) {
        risky.push(tab.name)
        riskyKeys.add(tab.key)
      }
    }
    if (risky.length > 0) {
      const ok = window.confirm(
        `${risky.length} 个文件可能已被外部修改（或无法确认版本），继续保存会覆盖/重新创建它们。确定保存全部？`
      )
      if (!ok) {
        setNotice('已取消保存全部', 'user')
        return
      }
    }

    let saved = 0
    for (const tab of dirty) {
      // 上面已聚合确认过，探测结果一并复用；probedAt 让 saveTab 能判断这份结果是否已经过期
      const ok = await saveTab(tab.key, {
        confirm: false,
        probe: probes.get(tab.key),
        probedAt: probesAt.get(tab.key),
        confirmed: riskyKeys.has(tab.key)
      })
      if (ok) saved += 1
    }
    setNotice(
      saved === dirty.length ? `已保存 ${saved} 个文件` : `已保存 ${saved} / ${dirty.length} 个文件`,
      'user'
    )
  },

  /** 关闭全部标签（有脏文件时确认一次） */
  closeAll() {
    if (tabs.length === 0) return
    const dirty = tabs.filter((tab) => tab.dirty)
    if (dirty.length > 0 && !window.confirm(`${dirty.length} 个文件有未保存的修改，确定全部关闭？`)) return
    dropTabs(() => true)
  },

  /**
   * 新 Root 之外还有几个标签、其中几个有未保存改动（只数不关）。
   *
   * 给「切换 Folder」的守卫用：它据此决定要不要先问一次、以及确认框里报哪几个数字。
   * 判据与 `discardOutside` 完全一致，所以「问不问」和「会不会真关掉东西」不会打架。
   *
   * 内容装不进草稿的标签（见 `dropTabs` 的 `kept`）不算进 `outside`/`dirty`：它们**不会**被关掉，
   * 算进来只会让确认框多报一个数字，并让用户每次换根都被问一件已经处理不了的事。
   *
   * @param root 新 Root 的绝对路径。
   * @returns `outside` 会被关掉的标签数，`dirty` 其中内容未保存的个数，`kept` 会留在原处的个数。
   */
  countOutside(root: string): { outside: number; dirty: number; kept: number } {
    const base = keyOf(root)
    let outside = 0
    let dirty = 0
    let kept = 0
    for (const tab of tabs) {
      if (isUnderRoot(tab.key, base)) continue
      // 与 putDraft 的拒收条件对齐：单条超限的脏标签关不掉，留着是唯一副本
      const model = models.get(tab.key)
      if (tab.dirty && model && model.getValue().length > DRAFT_MAX_ENTRY) {
        kept += 1
        continue
      }
      outside += 1
      if (tab.dirty) dirty += 1
    }
    return { outside, dirty, kept }
  },

  /**
   * 关掉不在 `root` 之下的标签（草稿保留）。
   *
   * 给「切换 Folder」用：新根之外的标签在新根下必然读不到也存不了（`resolveInside` 会拒），
   * 留在标签栏只会误导；新根之内的标签不动 —— 换到子目录/父目录时它们照样能用。
   * 草稿按绝对路径存（`dsv:drafts.v1`），回到旧目录还能接回来。
   *
   * 内容装不进草稿（单条超过 512 KB、配额写满）的标签**不关**：那是这份内容唯一的副本。
   *
   * @param root 新 Root 的绝对路径。
   * @returns `closed` 关掉的标签数、`dirtyClosed` 其中未保存的个数、`kept` 因草稿写不进而留下的个数。
   */
  discardOutside(root: string): { closed: number; dirtyClosed: number; kept: number } {
    const base = keyOf(root)
    return dropTabs((tab) => !isUnderRoot(tab.key, base), { keepDrafts: true })
  },

  /**
   * 顶一条临时提示（几秒后自己消失）。
   *
   * 给别的 feature 用：它们没法直接写编辑器提示条，又不该为此弹模态。
   *
   * @param text 给用户看的一句话。
   */
  notify(text: string) {
    setNotice(text, 'user')
  },

  /** 按绝对路径打开（快速打开用） */
  openPath(path: string, name?: string) {
    const fileName = name ?? path.split(/[\\/]/).pop() ?? path
    return workspace.openEntry({ path, name: fileName, dir: false, size: 0, mtimeMs: 0 })
  },

  /** 跳到指定行并居中（搜索结果用） */
  revealLine(line: number) {
    const target = editor
    if (!target) return
    const lineNumber = Math.max(1, Math.round(line))
    try {
      target.setPosition({ lineNumber, column: 1 })
      target.revealLineInCenter(lineNumber)
      target.focus()
    } catch {
      /* ignore */
    }
  },

  close(key: string) {
    const tab = tabOf(key)
    if (!tab) return
    if (tab.dirty && !window.confirm(`${tab.name} 有未保存的修改，确定关闭？`)) return
    // 确认之后再动手：取消关闭不应该把分屏清掉（那会改状态却不 publish）
    detachSecondaryModel(key)

    const index = tabs.findIndex((item) => item.key === key)
    const model = models.get(key)
    try {
      model?.dispose()
    } catch {
      /* ignore */
    }
    // diff 标签：两个对比模型一起回收
    const pair = diffModels.get(key)
    if (pair) {
      try {
        pair.original?.dispose()
        pair.modified?.dispose()
      } catch {
        /* ignore */
      }
      diffModels.delete(key)
    }
    models.delete(key)
    savedVersion.delete(key)
    baseInfo.delete(key)
    forgetKey(key)
    tabs = tabs.filter((item) => item.key !== key)

    if (active === key) {
      const next = tabs[Math.min(index, tabs.length - 1)]
      active = next ? next.key : null
    }
    syncEditor()
    publish()
  },

  /** 加载失败后手动重试（点错误提示条） */
  retry() {
    if (monacoRef) return
    if (container) void workspace.attach(container)
    else void ensureMonaco()
  },

  /** 窗口重新可见时补一次布局（display 切换后 Monaco 需要重新量尺寸） */
  relayout() {
    try {
      editor2?.layout()
    } catch {
      /* ignore */
    }
    try {
      editor?.layout()
    } catch {
      /* ignore */
    }
    try {
      diffEditor?.layout()
    } catch {
      /* ignore */
    }
  },

  /** 从速览/隐藏状态回来：补布局并抢回焦点（和切标签同一套时序问题） */
  resume() {
    workspace.relayout()
    focusEditorSoon()
  },

  /**
   * 检查所有已打开的 file 标签，磁盘变了就重载或记冲突。
   * 焦点变化、页面重新可见与轮询都调它；并发调用共用同一次检查。
   */
  async syncOpenFiles(): Promise<void> {
    if (syncRun) return syncRun
    // 窗口关掉之后 tabs/models 仍然保留（detach 只销毁 editor），但没人看得见重载结果：
    // 这时继续问磁盘，远程工作区就是在为一个关掉的窗口持续跑 SFTP
    if (!layout.getSnapshot().open) return
    syncRun = checkOpenTabs().finally(() => {
      syncRun = null
    })
    return syncRun
  },

  /** 轮询前的廉价判断：没有 file 标签就不用发请求 */
  hasFileTabs(): boolean {
    return tabs.some((tab) => tab.kind === 'file')
  },

  /** 用户主动放弃自己的修改，按磁盘内容重开这个标签 */
  async reloadFromDisk(key: string) {
    await reloadTabFromDisk(key)
  },

  isEmpty() {
    return tabs.length === 0
  },

  isDarkMode() {
    return isDark()
  }
}
