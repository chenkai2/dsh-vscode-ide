/**
 * Git 状态：一个工作区里可能有多个仓库（工作区根本身是仓库，或者若干子目录各自是仓库）。
 *
 * 每个仓库有自己的状态（分支 / 改动 / 提交 / busy / 错误），面板按仓库分组渲染。
 * 「主仓库」= 工作区根那个仓库（没有就用第一个），Graph、状态栏、命令面板都挂在它上面。
 *
 * 仓库发现优先问宿主的 `git/repos`；宿主还没这个接口时退回单仓库模式
 * （只针对工作区根调一次 `git/status`），行为与旧版一致。
 */

import { api, type GitTarget } from '../../kernel/transport'
import { registry } from '../../kernel/registry'
import { statusInfo } from '../../kernel/status'

export type GitChange = {
  path: string
  absPath: string
  code: string
  staged: boolean
  from?: string
}

export type Commit = {
  hash: string
  full?: string
  author: string
  when: string
  subject: string
  parents?: string[]
  refs: string
}

export type RepoPhase = 'idle' | 'loading' | 'ready' | 'error'

/** 单个仓库的读取结果；失败时保留宿主的 code 与原文 message */
export type RepoStatus = {
  phase: RepoPhase
  message: string | null
  code: string | null
  root: string | null
  branch: string | null
  ahead: number
  behind: number
  changes: GitChange[]
  commits: Commit[]
  updatedAt: number
  busy: boolean
  note: string | null
}

/** 一个仓库（扫描到的或用户钉住的），`key` 是规范化后的绝对路径 */
export type GitRepo = {
  key: string
  root: string
  name: string
  pinned: boolean
  status: RepoStatus
}

/** `git/repos` 的可用性：宿主没有该接口时是 `unsupported` */
export type ScanPhase = 'idle' | 'scanning' | 'ok' | 'unsupported' | 'error'

export type GitState = {
  /** 主仓库的 phase / message / code（列表里每个仓库另有自己的一份） */
  phase: RepoPhase
  message: string | null
  code: string | null
  root: string | null
  branch: string | null
  ahead: number
  behind: number
  changes: GitChange[]
  commits: Commit[]
  updatedAt: number
  busy: boolean
  note: string | null
  repos: GitRepo[]
  /** 只有一个仓库、且它就是工作区根：沿用单仓库观感，不加分组折叠层 */
  single: boolean
  primaryKey: string | null
  scan: ScanPhase
  scanMessage: string | null
  truncated: boolean
  /** 当前工作区根下钉住的仓库绝对路径 */
  pinned: string[]
  workspace: string | null
  remote: boolean
}

const PINNED_KEY = 'dsv:git.pinned.v1'
/** 旧的单仓库选择（相对工作区根的目录），只用于首次迁移成「钉住」 */
const LEGACY_ROOT_KEY = 'dsv:git.root.v1'
/** 同时最多拉几个仓库的状态，避免几十个仓库把宿主打满 */
const STATUS_CONCURRENCY = 4

const REMOTE_OUTSIDE = '远程工作区只支持工作区内的仓库'

/** 这些 code 是宿主的真话（例如所有权校验失败附带的 safe.directory 命令），原样展示 */
const TRUTH_CODES = new Set(['git-missing', 'git-dubious-ownership', 'git-failed', 'no-repo'])
/** 宿主没有 `git/repos` 时的错误 code（各实现叫法不同，都按「接口不存在」处理） */
const UNSUPPORTED_CODES = new Set(['unknown-api', 'unknown-method', 'unsupported', 'not-found', 'no-such-api'])

function emptyStatus(): RepoStatus {
  return {
    phase: 'idle',
    message: null,
    code: null,
    root: null,
    branch: null,
    ahead: 0,
    behind: 0,
    changes: [],
    commits: [],
    updatedAt: 0,
    busy: false,
    note: null
  }
}

function emptyState(): GitState {
  return {
    phase: 'idle',
    message: null,
    code: null,
    root: null,
    branch: null,
    ahead: 0,
    behind: 0,
    changes: [],
    commits: [],
    updatedAt: 0,
    busy: false,
    note: null,
    repos: [],
    single: true,
    primaryKey: null,
    scan: 'idle',
    scanMessage: null,
    truncated: false,
    pinned: [],
    workspace: null,
    remote: false
  }
}

/** `/a//b/./c/../d/` → `/a/b/d`；Windows 盘符路径按字面保留 */
export function normalizePath(value: string): string {
  const raw = String(value ?? '').replace(/\\/g, '/').trim()
  if (!raw) return ''
  const absolute = raw.startsWith('/')
  const parts: string[] = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!absolute) parts.push('..')
      continue
    }
    parts.push(part)
  }
  return `${absolute ? '/' : ''}${parts.join('/')}` || (absolute ? '/' : '')
}

function baseName(value: string): string {
  const clean = normalizePath(value)
  const at = clean.lastIndexOf('/')
  return at <= 0 ? clean.slice(at + 1) || clean : clean.slice(at + 1)
}

function isSamePath(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false
  return normalizePath(left) === normalizePath(right)
}

/** 相对路径按工作区根补成绝对路径；已经是绝对路径的原样规范化 */
export function toAbsolute(cwd: string, value: string): string {
  const raw = String(value ?? '').replace(/\\/g, '/').trim()
  if (!raw) return normalizePath(cwd)
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return normalizePath(raw)
  return normalizePath(`${normalizePath(cwd)}/${raw}`)
}

/** `abs` 相对 `root` 的路径；在外面返回 null，相等返回 '' */
function relativeInside(root: string, abs: string): string | null {
  const base = normalizePath(root)
  const target = normalizePath(abs)
  if (!base || !target) return null
  if (target === base) return ''
  return target.startsWith(`${base}/`) ? target.slice(base.length + 1) : null
}

type ApiLikeError = { code?: string; message?: string }

/**
 * 把异常翻译成「面板上能直接读的真话」。
 *
 * 关键：宿主的 code 说了什么就显示什么（`git-dubious-ownership` 会带 safe.directory 命令），
 * 不再把所有失败都改写成「不是 Git 仓库」。只有确实拿不到仓库、也没有 code 时，
 * 才按 git 的 not a git repository 老文案兜底。
 */
export function describeGitError(error: unknown): { code: string | null; message: string } {
  const value = error as ApiLikeError | undefined
  const code = typeof value?.code === 'string' && value.code ? value.code : null
  const raw = (error instanceof Error ? error.message : String(error ?? '')).trim()
  if (code === 'no-repo') return { code, message: raw || '当前目录不是 Git 仓库' }
  if (code && TRUTH_CODES.has(code)) return { code, message: raw || 'Git 状态读取失败' }
  if (/^HTTP \d{3}$/.test(raw)) return { code, message: `宿主没有返回错误详情（${raw}）` }
  if (/not a git repository/i.test(raw) || /不是 Git 仓库/.test(raw)) {
    return { code: code ?? 'no-repo', message: raw }
  }
  return { code, message: raw || 'Git 状态读取失败' }
}

function unsupportedReposApi(error: unknown): boolean {
  const value = error as ApiLikeError | undefined
  const code = typeof value?.code === 'string' ? value.code : ''
  if (code && UNSUPPORTED_CODES.has(code)) return true
  const raw = (error instanceof Error ? error.message : String(error ?? '')).trim()
  return /^HTTP (400|404|405)$/.test(raw)
}

function errorText(error: unknown): string {
  return describeGitError(error).message
}

function loadPinned(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(PINNED_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, string[]>) : {}
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function savePinned(cwd: string, list: string[]): void {
  const all = loadPinned()
  if (list.length > 0) all[cwd] = list
  else delete all[cwd]
  try {
    localStorage.setItem(PINNED_KEY, JSON.stringify(all))
  } catch {
    /* ignore */
  }
}

function readPinned(cwd: string | null): string[] {
  if (!cwd) return []
  const list = loadPinned()[cwd]
  return Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item).map(normalizePath) : []
}

/** 旧版只有「一个 Git 目录」的相对路径；首次进入时迁移成钉住项 */
function migrateLegacyRoot(cwd: string | null): void {
  if (!cwd) return
  if (readPinned(cwd).length > 0) return
  let legacy = ''
  try {
    const raw = localStorage.getItem(LEGACY_ROOT_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {}
    const value = parsed && typeof parsed === 'object' ? parsed[cwd] : ''
    legacy = typeof value === 'string' ? value.trim() : ''
  } catch {
    return
  }
  if (!legacy) return
  savePinned(cwd, [toAbsolute(cwd, legacy)])
}

let state: GitState = emptyState()
let workspaceCwd: string | null = null
let workspaceRemote = false
let warnedUnsupported = false
/** 扫描代次：切根 / 钉住触发的新扫描会作废正在跑的那次（避免旧结果覆盖新结果） */
let scanGeneration = 0

const listeners = new Set<() => void>()
const inflight = new Map<string, Promise<void>>()

function notify(): void {
  for (const listener of listeners) listener()
}

/** 主仓库信息镜像到顶层字段（Graph / 状态栏 / 命令面板只认这一份） */
function derive(next: GitState): GitState {
  const primary = next.repos.find((repo) => repo.key === next.primaryKey) ?? next.repos[0] ?? null
  const status = primary?.status
  return {
    ...next,
    primaryKey: primary?.key ?? null,
    phase: status?.phase ?? 'idle',
    message: status?.message ?? null,
    code: status?.code ?? null,
    root: status?.root ?? primary?.root ?? null,
    branch: status?.branch ?? null,
    ahead: status?.ahead ?? 0,
    behind: status?.behind ?? 0,
    changes: status?.changes ?? [],
    commits: status?.commits ?? [],
    updatedAt: status?.updatedAt ?? 0,
    busy: status?.busy ?? false,
    note: status?.note ?? null
  }
}

function publish(patch: Partial<GitState>): void {
  state = derive({ ...state, ...patch })
  notify()
}

function repoByKey(key: string | null | undefined): GitRepo | null {
  if (!key) return null
  return state.repos.find((repo) => repo.key === key) ?? null
}

function patchRepo(key: string, update: (status: RepoStatus) => RepoStatus): void {
  if (!state.repos.some((repo) => repo.key === key)) return
  publish({ repos: state.repos.map((repo) => (repo.key === key ? { ...repo, status: update(repo.status) } : repo)) })
}

/**
 * 宿主确认的仓库根与请求路径不同时（钉住的是仓库里的子目录）把条目改到真实仓库根。
 * @returns 后续读取结果应该落在哪个 key 上
 */
function adoptRepoRoot(oldKey: string, root: string): string {
  const key = normalizePath(root)
  if (!key || key === oldKey) return oldKey
  const repos = state.repos
    .map((repo) => (repo.key === oldKey ? { ...repo, key, root, name: baseName(root) } : repo))
    .filter((repo, index, list) => list.findIndex((item) => item.key === repo.key) === index)
  publish({
    repos,
    primaryKey: state.primaryKey === oldKey ? key : state.primaryKey
  })
  return key
}

/** 单次调用该仓库的定位参数；远程工作区只认工作区内的相对目录 */
function targetFor(repo: GitRepo): GitTarget | null {
  if (!workspaceRemote) return { root: repo.root, gitDir: '' }
  const rel = workspaceCwd ? relativeInside(workspaceCwd, repo.root) : null
  if (rel === null) return null
  return { gitDir: rel }
}

async function fetchRepo(key: string): Promise<void> {
  const repo = repoByKey(key)
  if (!repo) return
  const running = inflight.get(key)
  if (running) return running
  const target = targetFor(repo)
  if (!target) {
    patchRepo(key, (status) => ({ ...status, phase: 'error', code: 'unsupported', message: REMOTE_OUTSIDE }))
    return
  }
  const withLog = key === state.primaryKey
  patchRepo(key, (status) => ({ ...status, phase: 'loading' }))
  const task = (async () => {
    let landing = key
    try {
      const status = await api.gitStatus(target)
      const canonical = normalizePath(typeof status.root === 'string' ? status.root : '')
      if (canonical && canonical !== key) landing = adoptRepoRoot(key, canonical)
      const log = withLog ? await api.gitLog(20, target).catch(() => ({ root: '', commits: [] })) : null
      const ahead = Number(status.ahead) || 0
      const behind = Number(status.behind) || 0
      patchRepo(landing, (previous) => ({
        ...previous,
        phase: 'ready',
        message: null,
        code: null,
        root: typeof status.root === 'string' && status.root ? status.root : previous.root,
        branch: typeof status.branch === 'string' ? status.branch : null,
        ahead,
        behind,
        changes: Array.isArray(status.changes) ? status.changes : [],
        commits: log ? log.commits ?? [] : previous.commits,
        updatedAt: Date.now()
      }))
      if (landing === state.primaryKey) {
        statusInfo.set({ branch: typeof status.branch === 'string' ? status.branch : null, ahead, behind })
      }
    } catch (error) {
      const described = describeGitError(error)
      patchRepo(landing, (previous) => ({
        ...previous,
        phase: 'error',
        message: described.message,
        code: described.code,
        root: null,
        branch: null,
        ahead: 0,
        behind: 0,
        changes: [],
        commits: []
      }))
      if (landing === state.primaryKey) statusInfo.set({ branch: null, ahead: 0, behind: 0 })
    }
  })()
  inflight.set(key, task)
  try {
    await task
  } finally {
    inflight.delete(key)
  }
}

/** 分批并发：同时最多 STATUS_CONCURRENCY 个状态请求 */
async function fetchMany(keys: string[]): Promise<void> {
  for (let index = 0; index < keys.length; index += STATUS_CONCURRENCY) {
    await Promise.all(keys.slice(index, index + STATUS_CONCURRENCY).map((key) => fetchRepo(key)))
  }
}

function commitOutput(result: unknown, label: string): string {
  const value = result as { output?: string } | undefined
  return value && typeof value.output === 'string' && value.output.trim() ? value.output : `${label}完成`
}

async function runFor(key: string | null, label: string, action: () => Promise<unknown>): Promise<void> {
  const repo = repoByKey(key)
  if (!repo || repo.status.busy) return
  patchRepo(repo.key, (status) => ({ ...status, busy: true, note: null }))
  try {
    const result = await action()
    patchRepo(repo.key, (status) => ({ ...status, busy: false, note: commitOutput(result, label) }))
    await fetchRepo(repo.key)
  } catch (error) {
    patchRepo(repo.key, (status) => ({ ...status, busy: false, note: `${label}失败：${errorText(error)}` }))
  }
}

function primaryOr(key?: string | null): string | null {
  return key ?? state.primaryKey
}

/** 针对某个仓库跑一个写操作：先解析它的定位参数，再交给 runFor 统一收尾 */
function actionFor(
  key: string | null | undefined,
  label: string,
  build: (target: GitTarget) => Promise<unknown>
): Promise<void> {
  const repo = repoByKey(primaryOr(key))
  if (!repo) return Promise.resolve()
  const target = targetFor(repo)
  if (!target) {
    patchRepo(repo.key, (status) => ({ ...status, note: `${label}失败：${REMOTE_OUTSIDE}` }))
    return Promise.resolve()
  }
  return runFor(repo.key, label, () => build(target))
}

export const git = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },

  getSnapshot(): GitState {
    return state
  },

  /** 绑定到工作区（切换工作区 / 远程标记变化时调用），随即重扫仓库 */
  attach(cwd: string | null, remote = false): void {
    const changed = cwd !== workspaceCwd || Boolean(remote) !== workspaceRemote
    workspaceCwd = cwd
    workspaceRemote = Boolean(remote)
    if (changed) {
      migrateLegacyRoot(cwd)
      publish({
        ...emptyState(),
        workspace: cwd,
        remote: workspaceRemote,
        pinned: readPinned(cwd)
      })
    }
    if (!cwd) {
      publish({ ...emptyState(), pinned: [] })
      return
    }
    void git.rescan()
  },

  /** 重新扫描仓库（扫描结果 + 钉住项合并），然后拉一轮状态 */
  async rescan(): Promise<void> {
    const cwd = workspaceCwd
    if (!cwd) {
      publish({ ...emptyState() })
      return
    }
    const generation = ++scanGeneration
    const pinned = readPinned(cwd)
    publish({ scan: 'scanning', scanMessage: null, pinned, phase: 'loading', message: null, code: null })

    let discovered: Array<{ root: string; name: string }> = []
    let scan: ScanPhase = 'ok'
    let scanMessage: string | null = null
    let truncated = false
    try {
      const result = await api.gitRepos(cwd)
      const list = Array.isArray(result.repos) ? result.repos : []
      discovered = list
        .map((item) => ({ root: normalizePath(item.root), name: typeof item.name === 'string' ? item.name : '' }))
        .filter((item) => Boolean(item.root))
        .map((item) => ({ root: item.root, name: item.name || baseName(item.root) }))
      truncated = Boolean(result.truncated)
    } catch (error) {
      if (unsupportedReposApi(error)) {
        scan = 'unsupported'
        if (!warnedUnsupported) {
          warnedUnsupported = true
          console.warn('[dsh-vscode-ide] 宿主没有 git/repos 接口，源代码管理退回单仓库模式')
        }
      } else {
        scan = 'error'
        scanMessage = errorText(error)
      }
    }
    if (generation !== scanGeneration) return

    // 合并扫描结果与钉住项，按规范化路径去重（钉住项优先标 pinned）
    const merged: Array<{ root: string; name: string; pinned: boolean }> = []
    for (const item of discovered) merged.push({ root: item.root, name: item.name, pinned: false })
    for (const item of pinned) {
      const root = normalizePath(item)
      if (!root) continue
      const hit = merged.find((entry) => entry.root === root)
      if (hit) {
        hit.pinned = true
        continue
      }
      merged.push({ root, name: baseName(root), pinned: true })
    }
    // 一个都没有：退回「工作区根就是仓库」的单仓库模式，由状态请求回答是否真是仓库
    if (merged.length === 0) merged.push({ root: normalizePath(cwd), name: baseName(cwd), pinned: false })

    merged.sort((left, right) => {
      const leftRoot = isSamePath(left.root, cwd) ? 0 : 1
      const rightRoot = isSamePath(right.root, cwd) ? 0 : 1
      if (leftRoot !== rightRoot) return leftRoot - rightRoot
      return left.root.localeCompare(right.root)
    })

    const previous = new Map(state.repos.map((repo) => [repo.key, repo] as const))
    const repos: GitRepo[] = merged.map((item) => {
      const old = previous.get(item.root)
      if (old) return { ...old, name: item.name, pinned: item.pinned }
      return { key: item.root, root: item.root, name: item.name, pinned: item.pinned, status: emptyStatus() }
    })

    const rootRepo = repos.find((repo) => isSamePath(repo.root, cwd)) ?? null
    const primaryKey = rootRepo?.key ?? repos[0]?.key ?? null
    // 只有一个仓库且它就在工作区根：保持单仓库观感（不加分组折叠层）
    const single = repos.length === 1 && (rootRepo !== null || scan !== 'ok')
    publish({
      repos,
      primaryKey,
      single,
      scan,
      scanMessage,
      truncated,
      pinned,
      workspace: cwd,
      remote: workspaceRemote
    })
    await fetchMany(repos.map((repo) => repo.key))
  },

  /** 刷新全部仓库（手动 ↻ / 命令面板），并发上限 4 */
  async refresh(): Promise<void> {
    if (state.repos.length === 0) {
      await git.rescan()
      return
    }
    await fetchMany(state.repos.map((repo) => repo.key))
  },

  /** 只刷一个仓库（5 秒轮询只刷可见的那些） */
  async refreshRepo(key: string): Promise<void> {
    await fetchRepo(key)
  },

  /** 刷一批仓库（面板轮询用）：仍然是每批最多 4 个并发 */
  async refreshRepos(keys: string[]): Promise<void> {
    await fetchMany(keys)
  },

  /** 钉住一个仓库（相对工作区根或绝对路径），与扫描结果合并 */
  pin(root: string): void {
    const cwd = workspaceCwd
    if (!cwd) return
    const abs = toAbsolute(cwd, root)
    if (!abs) return
    const list = readPinned(cwd)
    if (!list.some((item) => isSamePath(item, abs))) list.push(abs)
    savePinned(cwd, list)
    publish({ pinned: list })
    void git.rescan()
  },

  /** 取消钉住；同时是扫描结果里的仓库时仍会继续显示 */
  unpin(root: string): void {
    const cwd = workspaceCwd
    if (!cwd) return
    const list = readPinned(cwd).filter((item) => !isSamePath(item, root))
    savePinned(cwd, list)
    publish({ pinned: list })
    void git.rescan()
  },

  /** 打开某个变更的 diff：左 = HEAD，右 = 工作区当前内容 */
  async openChange(change: GitChange, key?: string | null): Promise<void> {
    const repo = repoByKey(primaryOr(key))
    const target = repo ? targetFor(repo) : null
    if (!repo || !target) return
    const name = change.path.split('/').pop() ?? change.path
    try {
      const head = await api.gitHead(change.absPath, target)
      let current = ''
      if (change.code !== 'D') {
        try {
          const file = await api.read(change.absPath)
          if (file.binary) {
            patchRepo(repo.key, (status) => ({ ...status, note: `${name} 是二进制文件，暂不支持对比` }))
            return
          }
          current = file.text
        } catch {
          current = ''
        }
      }
      registry.openDiff(
        { path: change.absPath, name: `${name} · HEAD`, text: head.exists ? head.text : '' },
        { path: change.absPath, name: `${name} · 工作区`, text: current }
      )
    } catch (error) {
      patchRepo(repo.key, (status) => ({ ...status, note: `对比失败：${errorText(error)}` }))
    }
  },

  /** 写操作的统一包装：置该仓库 busy、跑动作、记结果、刷新它的状态 */
  run(label: string, action: () => Promise<unknown>, key?: string | null): Promise<void> {
    return runFor(primaryOr(key), label, action)
  },

  stage(paths: string[], key?: string | null) {
    return actionFor(key, '暂存', (target) => api.gitStage(paths, target))
  },
  unstage(paths: string[], key?: string | null) {
    return actionFor(key, '取消暂存', (target) => api.gitUnstage(paths, target))
  },
  stageAll(key?: string | null) {
    return actionFor(key, '暂存全部', (target) => api.gitStageAll(target))
  },
  unstageAll(key?: string | null) {
    return actionFor(key, '取消全部暂存', (target) => api.gitUnstageAll(target))
  },
  commit(message: string, key?: string | null) {
    return actionFor(key, '提交', (target) => api.gitCommit(message, target))
  },
  /** 暂存本仓库全部后提交 */
  commitAll(message: string, key?: string | null) {
    return actionFor(key, '提交全部', async (target) => {
      await api.gitStageAll(target)
      return api.gitCommit(message, target)
    })
  },
  /** 提交并推送（只影响这一仓库） */
  commitAndPush(message: string, key?: string | null) {
    return actionFor(key, '提交并推送', async (target) => {
      const result = await api.gitCommit(message, target)
      const pushed = await api.gitPush(target)
      return { output: `${result.output} · ${pushed.output}` }
    })
  },
  /** 放弃更改：已跟踪的还原，未跟踪的删除 */
  discard(paths: string[], untracked: string[] = [], key?: string | null) {
    return actionFor(key, '放弃更改', (target) => api.gitDiscard(paths, untracked, target))
  },
  push(key?: string | null) {
    return actionFor(key, '推送', (target) => api.gitPush(target))
  },
  pull(key?: string | null) {
    return actionFor(key, '拉取', (target) => api.gitPull(target))
  },
  fetch(key?: string | null) {
    return actionFor(key, '获取远端', (target) => api.gitFetch(target))
  }
}

/**
 * 给组件用的辅助：面板里某个仓库的请求定位（diff / commit-info 这类直接调 api 的地方）。
 * @param key 仓库 key
 * @returns 定位参数；仓库不存在或远程工作区不支持时返回 null
 */
export function repoTarget(key: string): GitTarget | null {
  const repo = repoByKey(key)
  return repo ? targetFor(repo) : null
}
