/**
 * Git 状态：一个工作区里可能有多个仓库（工作区根本身是仓库，或者若干子目录各自是仓库）。
 *
 * 每个仓库自带一份「调用目标」（`GitRepo.target`）：
 *   - 本地：`{ root: <仓库绝对路径>, gitDir: '' }`；
 *   - 远端：`{ root: <工作区根>, gitDir: <相对工作区根的路径> }`。
 * 远端 git 接口按 `gitDir` 寻址，`root` 必须是本地可见的工作区根；把服务器上的绝对路径
 * 当 `root` 传会被宿主按本地路径校验拒掉（400）。所有 git 调用都走 `target`，
 * 调用点不再自己拼 `root` / `gitDir`。
 *
 * 身份（`key`）也随模式不同：本地是规范化后的仓库绝对路径，远端是 `gitDir`
 * —— 顶层仓库是 `''`，它与 `'a'` 是两个不同仓库，所以判断「有没有 key」只能比 null。
 * 由于远端的 key 只在工作区内唯一，切工作区时 `workspaceEpoch` 前进，上一个工作区在飞的
 * status 一律作废；钉住仓库内子目录被改写成仓库根时，原始钉子值留在 `pinKey` 上。
 *
 * 「主仓库」= 工作区根那个仓库（没有就用第一个），Graph、状态栏、命令面板都挂在它上面。
 *
 * 仓库发现优先问宿主的 `git/repos`；宿主还没有这个接口（或还没实现远端扫描）时退回单仓库
 * 模式（只针对工作区根调一次 `git/status`），行为与旧版一致。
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

/**
 * 一个仓库的调用目标：每次 git 调用都直接用它。
 *
 * 本地 `gitDir` 恒为 `''`；远端 `gitDir` 为相对工作区根的路径（顶层仓库也是 `''`）。
 */
export type RepoCallTarget = { root: string; gitDir: string }

/** 一个仓库（扫描到的或用户钉住的） */
export type GitRepo = {
  /** 去重键：本地 = 规范化后的仓库绝对路径；远端 = `gitDir`（顶层仓库是 ''） */
  key: string
  /** 展示用路径：本地 = 仓库绝对路径；远端 = 服务器上的绝对路径（扫描没给时为空串） */
  root: string
  /** 相对工作区根的路径；本地恒为 ''，远端顶层仓库也是 '' */
  gitDir: string
  name: string
  pinned: boolean
  /**
   * 钉子里的原始值（本地是用户钉的绝对路径，远端是 gitDir），只在它和 `key` 不同时存在。
   *
   * 钉住的是仓库里的子目录时，`adoptRepoRoot` 会把 `key` 改到宿主确认的仓库根：取消钉住必须按
   * 这个原始值匹配存盘的钉子，否则那条钉子永远取消不掉。
   */
  pinKey?: string
  /** 这个仓库的调用目标（位置参数只在内存里拼一次） */
  target: RepoCallTarget
  status: RepoStatus
}

/**
 * 钉住项（按工作区根存盘）。
 *
 * `gitDir` 为 `null` 表示本地仓库、`key` 是它的绝对路径；否则是远端仓库、`key` 是 gitDir
 * （`''` = 工作区根，必须能和「没有钉住」区分开）。
 */
export type PinnedRepo = { key: string; label: string; gitDir: string | null }

/** 钉住的结果：成功 / 不在工作区内 / 现在判断不了（远端根还没取到） */
export type PinOutcome = 'ok' | 'outside' | 'unavailable'

/** `git/repos` 的可用性：宿主没有该接口时是 `unsupported`，远端还没实现扫描时是 `empty` */
export type ScanPhase = 'idle' | 'scanning' | 'ok' | 'unsupported' | 'empty' | 'error'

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
  /** 扫描真正发现的仓库数（不含兜底占位与钉住项），用于区分「扫描失败」与「仓库太多」 */
  discovered: number
  /** 当前工作区根下钉住的仓库 */
  pinned: PinnedRepo[]
  workspace: string | null
  remote: boolean
}

const PINNED_KEY = 'dsv:git.pinned.v1'
/** 旧的单仓库选择（相对工作区根的目录），只用于首次迁移成「钉住」 */
const LEGACY_ROOT_KEY = 'dsv:git.root.v1'
/** 同时最多拉几个仓库的状态，避免几十个仓库把宿主打满 */
const STATUS_CONCURRENCY = 4
/** 视图重新打开时，距上次扫描不到这个时间就只刷状态，不再重扫仓库 */
const RESCAN_MIN_INTERVAL = 30_000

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
    discovered: 0,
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

/**
 * 把宿主 / 用户给的远端 `gitDir` 规范成「相对工作区根」的路径。
 *
 * @param value 宿主给的 gitDir（顶层仓库是 ''）或用户填的路径
 * @returns 规范后的相对路径（'' = 工作区根）；越出工作区时返回 null
 */
export function normalizeGitDir(value: string): string | null {
  const raw = String(value ?? '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\/+/, '')
  if (!raw) return ''
  const clean = normalizePath(raw)
  if (!clean) return ''
  if (clean === '..' || clean.startsWith('../')) return null
  return clean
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

/** 存盘形态：本地 `{ root }`，远端 `{ gitDir }`（`gitDir === ''` 也是合法值） */
type StoredPin = { root?: unknown; gitDir?: unknown }

function loadPinned(): Record<string, unknown[]> {
  try {
    const raw = localStorage.getItem(PINNED_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown[]>) : {}
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 写钉住项。
 *
 * `carried` 是这次判断不了的旧值（远端根还没取到）：原样留在存储里，等下一次重扫再换算，
 * 不能因为一次 SSH 抖动就把用户钉住的仓库删掉。
 */
function savePinned(cwd: string, entries: PinnedRepo[], carried: unknown[] = []): void {
  const all = loadPinned()
  const items = [...entries.map((entry) => (entry.gitDir === null ? { root: entry.key } : { gitDir: entry.key })), ...carried]
  if (items.length > 0) all[cwd] = items
  else delete all[cwd]
  try {
    localStorage.setItem(PINNED_KEY, JSON.stringify(all))
  } catch {
    /* ignore */
  }
}

function pinnedEntry(key: string, remote: boolean): PinnedRepo {
  if (remote) return { key, label: key || './', gitDir: key }
  return { key, label: key, gitDir: null }
}

let state: GitState = emptyState()
let workspaceCwd: string | null = null
let workspaceRemote = false
/** 远端工作区根（服务器上的绝对路径），只用于把旧钉子里的绝对路径换算成 gitDir */
let remoteRootCache: { cwd: string; root: string | null } | null = null
let warnedUnsupported = false
let warnedRemoteEmpty = false
let warnedLegacyPin = false
/** 扫描代次：切根 / 钉住触发的新扫描会作废正在跑的那次（避免旧结果覆盖新结果） */
let scanGeneration = 0
/**
 * 工作区代次：切工作区（含远端标记变化）时 +1。
 *
 * 远端仓库的 `key` 是工作区相对的 `gitDir`（`''`、`'api'` 在每个远端工作区都存在），
 * 只按 `key` 分不清「上一个工作区还在飞的请求」；`fetchRepo` 在入口记住代次，回来时代次变了
 * 就整份丢弃，不再 patch 当前工作区的仓库。
 */
let workspaceEpoch = 0
/** 最近一次扫描完成的时间，用于 `attach` 决定重扫还是只刷状态 */
let lastScanAt = 0
/** 钉子原始值 → adopt 后的仓库根：重扫时把那条钉子合回同一个仓库，不再多扫一次 */
const adoptedPins = new Map<string, string>()

const listeners = new Set<() => void>()
const inflight = new Map<string, Promise<void>>()

/** 同一工作区内按仓库去重；带上代次，旧代次的收尾不会删掉新代次的在飞任务 */
function inflightSlot(key: string): string {
  return `${workspaceEpoch}\u0000${key}`
}

/**
 * 钉住项的读-改-写串行化。
 *
 * `pin` / `unpin` 都是「读存储 → 改 → 写回」，跨了 await：两次点击并发时后一次会基于旧快照
 * 写回，把前一次的改动抹掉。队列保证它们一次只跑一个。
 */
let pinQueue: Promise<unknown> = Promise.resolve()

function withPinLock<T>(task: () => Promise<T>): Promise<T> {
  const run = pinQueue.then(task, task)
  pinQueue = run.catch(() => undefined)
  return run
}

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
    // 远端的 status.root 是镜像形状的本地路径，不能拿来展示：优先用仓库自己的展示路径
    root: (next.remote ? primary?.root : status?.root ?? primary?.root) ?? null,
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

/** 查找仓库；`key` 为主仓库的 `''` 时也必须能命中，所以只比 null */
function repoByKey(key: string | null | undefined): GitRepo | null {
  if (key === null || key === undefined) return null
  return state.repos.find((repo) => repo.key === key) ?? null
}

function patchRepo(key: string, update: (status: RepoStatus) => RepoStatus): void {
  if (!state.repos.some((repo) => repo.key === key)) return
  publish({ repos: state.repos.map((repo) => (repo.key === key ? { ...repo, status: update(repo.status) } : repo)) })
}

/** 一个仓库的调用目标：本地按绝对路径，远端按工作区根 + gitDir */
function targetOf(key: string, gitDir: string): RepoCallTarget {
  return workspaceRemote ? { root: workspaceCwd ?? '', gitDir } : { root: key, gitDir: '' }
}

/**
 * 宿主确认的仓库根与请求路径不同时（钉住的是仓库里的子目录）把条目改到真实仓库根。
 *
 * 只对本地生效：远端的 `git/status` 回的是镜像形状的本地路径，跟着改会把 gitDir 身份弄丢。
 * 原来的钉子值记在 `pinKey` 上（📌 取消钉住要按它匹配），并记入 `adoptedPins` 供下次重扫合回。
 * @returns 后续读取结果应该落在哪个 key 上
 */
function adoptRepoRoot(oldKey: string, root: string): string {
  const key = normalizePath(root)
  if (!key || key === oldKey) return oldKey
  adoptedPins.set(oldKey, key)
  const target = targetOf(key, '')
  const repos: GitRepo[] = []
  for (const repo of state.repos) {
    if (repo.key === oldKey) {
      // 保留这一条自己的状态（正在 loading）：扫描同时列了仓库根时，用这条顶掉那条
      // pinKey 只在确实钉住时才有意义（否则 📌 会凭空出现，点下去也没有钉子可取消）
      const pinKey = repo.pinned ? repo.pinKey ?? oldKey : undefined
      repos.push({ ...repo, key, root, name: baseName(root), target, pinKey })
    } else if (repo.key !== key) {
      repos.push(repo)
    }
  }
  publish({
    repos,
    primaryKey: state.primaryKey === oldKey ? key : state.primaryKey
  })
  return key
}

/** 远端工作区根（服务器绝对路径）；拿不到就退化成 null，只影响旧钉子迁移与绝对路径换算 */
async function remoteRootFor(cwd: string): Promise<string | null> {
  if (remoteRootCache && remoteRootCache.cwd === cwd && remoteRootCache.root) return remoteRootCache.root
  let root: string | null = null
  try {
    const info = await api.roots({ root: cwd })
    if (typeof info.remoteRoot === 'string' && info.remoteRoot) root = info.remoteRoot
  } catch {
    /* 远端不可用（SSH 断）：只影响旧钉子迁移，单仓库模式照旧 */
  }
  // 只记成功的结果：失败要留给下一次重扫重试，否则旧钉子永远换算不了
  remoteRootCache = root ? { cwd, root } : null
  return root
}

/**
 * 钉住项的身份：本地是仓库绝对路径，远端是 gitDir（`''` = 工作区根）。
 *
 * @returns 身份字符串；本地空值或远端越界时返回 null
 */
function pinKeyOf(cwd: string | null, remote: boolean, value: string): string | null {
  const raw = String(value ?? '').trim()
  // 本地身份是绝对路径：空值就是工作区根本身（'' 只可能来自远端的顶层仓库写法）
  if (!remote) return normalizePath(raw ? toAbsolute(cwd ?? '', raw) : cwd ?? '') || null
  return normalizeGitDir(raw)
}

/**
 * 一个钉子值的解析结果。
 *
 * `undecided` 表示「现在判断不了」（远端的绝对路径需要远端根，而远端根还没取到）：
 * 调用方要把它原样留在存储里，等下一次重扫再换算，不能当成「在工作区外」丢掉。
 */
type PinResolution = { entry: PinnedRepo | null; undecided: boolean }

/**
 * 把用户 / 旧存储里的一个值解析成钉住项。
 *
 * 远端的绝对路径有两种来源：服务器上的真实路径（需要 remoteRoot 换算）和旧版按镜像根拼出来的
 * 本地路径（按工作区根换算）。两种都试，都不在则拒绝 —— 远端只允许钉工作区内的仓库。
 */
async function pinEntryFor(cwd: string, remote: boolean, value: string): Promise<PinResolution> {
  const raw = String(value ?? '').trim()
  const decided = (entry: PinnedRepo | null): PinResolution => ({ entry, undecided: false })
  if (!remote) {
    const key = pinKeyOf(cwd, false, raw)
    return decided(key ? pinnedEntry(key, false) : null)
  }
  if (!raw) return decided(pinnedEntry('', true))
  const absolute = raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)
  if (!absolute) {
    const key = normalizeGitDir(raw)
    return decided(key === null ? null : pinnedEntry(key, true))
  }
  const fromCwd = relativeInside(cwd, raw)
  if (fromCwd !== null) return decided(pinnedEntry(fromCwd, true))
  const remoteRoot = await remoteRootFor(cwd)
  // 远端根没拿到（SSH 断）：这条先不动，等下次
  if (!remoteRoot) return { entry: null, undecided: true }
  const fromRemote = relativeInside(remoteRoot, raw)
  return decided(fromRemote === null ? null : pinnedEntry(fromRemote, true))
}

/**
 * 读钉住项的结果：能用的钉子 + 这次还判断不了、要原样留着的旧值 + 存储里是否还有旧形态。
 *
 * `migrate` 表示读到的项里有非当前形态的写法（字符串 / `{ root }` / 本地的 `{ gitDir }`）：
 * 调用方在 `carried` 为空时把 `entries` 写回去，就完成了迁移。
 */
type PinnedScan = { entries: PinnedRepo[]; carried: unknown[]; migrate: boolean }

/**
 * 读钉住项，并把旧形态（字符串数组 / `{ root }` / 本地的 `{ gitDir }`）迁移成当前形态存回去。
 *
 * 迁移是读-改-写，和 `pin` / `unpin` 共用一把锁；`pin` / `unpin` 自己已经在锁内，直接用
 * `readPinned`（再调这个会自锁）。
 *
 * @param cwd 工作区根
 * @param remote 是否远端工作区
 */
async function resolvePinned(cwd: string, remote: boolean): Promise<PinnedScan> {
  return withPinLock(async () => {
    const scan = await readPinned(cwd, remote)
    // 还有判断不了的值时先不改写存储：它们下次重扫还要再换算一次
    if (scan.migrate && scan.carried.length === 0) savePinned(cwd, scan.entries)
    return scan
  })
}

/** 只读的一步：解析存储里的钉住项，不改写任何东西（写由调用方决定，见 `resolvePinned`） */
async function readPinned(cwd: string, remote: boolean): Promise<PinnedScan> {
  const raw = loadPinned()[cwd]
  if (!Array.isArray(raw) || raw.length === 0) return { entries: [], carried: [], migrate: false }
  const entries: PinnedRepo[] = []
  const carried: unknown[] = []
  const seen = new Set<string>()
  let migrate = false
  let dropped = 0

  const push = (entry: PinnedRepo) => {
    if (seen.has(entry.key)) return
    seen.add(entry.key)
    entries.push(entry)
  }

  for (const item of raw) {
    let value: string | null = null
    if (typeof item === 'string') {
      // 旧版：字符串数组（本地是绝对路径，远端是相对路径或服务器绝对路径）
      migrate = true
      value = item
    } else if (item && typeof item === 'object') {
      const record = item as StoredPin
      if (typeof record.gitDir === 'string') {
        if (remote) {
          const gitDir = normalizeGitDir(record.gitDir)
          if (gitDir === null) {
            dropped += 1
            continue
          }
          push(pinnedEntry(gitDir, true))
          continue
        }
        // 本地模式里的 { gitDir }（更早的写入 / 从远端切过来）：按相对工作区根换算成绝对路径，
        // 直接跳过会在下一次 savePinned 时把它抹掉
        migrate = true
        value = record.gitDir
      } else if (typeof record.root === 'string') {
        // 本地的当前形态；远端出现它说明是更早的写入，要换算成 { gitDir }
        migrate = migrate || remote
        value = record.root
      }
    }
    if (value === null) continue
    const resolved = await pinEntryFor(cwd, remote, value)
    if (resolved.entry) push(resolved.entry)
    else if (resolved.undecided) carried.push(item)
    else dropped += 1
  }

  if (dropped > 0 && !warnedLegacyPin) {
    warnedLegacyPin = true
    console.warn(
      remote
        ? '[dsh-vscode-ide] 有钉住的仓库不在当前工作区内，已忽略：远端工作区只能钉住工作区里的仓库'
        : '[dsh-vscode-ide] 有钉住的路径不合法，已忽略：本地钉住要写仓库的绝对路径（或相对工作区根的路径）'
    )
  }
  return { entries, carried, migrate }
}

/**
 * 旧版只有「一个 Git 目录」的相对路径；首次进入时迁移成钉住项。
 *
 * 和 `pin` / `unpin` 共用一把锁：它同样会写钉住项存储。
 */
async function migrateLegacyRoot(cwd: string, remote: boolean): Promise<void> {
  await withPinLock(async () => {
    if ((loadPinned()[cwd] ?? []).length > 0) return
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
    const resolved = await pinEntryFor(cwd, remote, legacy)
    if (resolved.entry) savePinned(cwd, [resolved.entry])
  })
}

type Discovered = { key: string; root: string; gitDir: string; name: string; pinned: boolean; pinKey?: string }

/** 把宿主 `git/repos` 的一项翻译成内部条目（远端以 gitDir 为身份，root 只作展示） */
function discoveredRepo(cwd: string, remote: boolean, item: { root?: unknown; name?: unknown; gitDir?: unknown }): Discovered | null {
  const root = typeof item.root === 'string' ? normalizePath(item.root) : ''
  const given = typeof item.name === 'string' ? item.name.trim() : ''
  if (!remote) {
    if (!root) return null
    return { key: root, root, gitDir: '', name: given || baseName(root), pinned: false }
  }
  // 远端每一项都必须带 gitDir（顶层仓库是 ''）：没有它的项按不可寻址跳过，
  // 绝不能全都落成 '' 把它们挤成同一个仓库
  if (typeof item.gitDir !== 'string') return null
  const gitDir = normalizeGitDir(item.gitDir)
  if (gitDir === null) return null
  return {
    key: gitDir,
    root,
    gitDir,
    name: given || baseName(root) || baseName(gitDir) || baseName(cwd),
    pinned: false
  }
}

async function fetchRepo(key: string): Promise<void> {
  const repo = repoByKey(key)
  if (!repo) return
  const slot = inflightSlot(key)
  const running = inflight.get(slot)
  if (running) return running
  // 入口就把代次与寻址模式记下来：await 之后它们可能已经属于另一个工作区
  const epoch = workspaceEpoch
  const remote = workspaceRemote
  const stale = () => epoch !== workspaceEpoch
  const withLog = key === state.primaryKey
  const target = repo.target
  patchRepo(key, (status) => ({ ...status, phase: 'loading' }))
  const task = (async () => {
    let landing = key
    try {
      const status = await api.gitStatus(target)
      if (stale()) return
      // 本地：钉住的可能只是仓库里的子目录，按宿主确认的仓库根改条目
      if (!remote) {
        const canonical = normalizePath(typeof status.root === 'string' ? status.root : '')
        if (canonical && canonical !== key) landing = adoptRepoRoot(key, canonical)
      }
      const log = withLog ? await api.gitLog(20, target).catch(() => ({ root: '', commits: [] })) : null
      if (stale()) return
      const ahead = Number(status.ahead) || 0
      const behind = Number(status.behind) || 0
      // 展示路径：本地用宿主确认的仓库根；远端用服务器上的绝对路径
      // （钉住但扫描漏掉的仓库靠宿主附带的 repoRoot 补上）
      const shownRoot = displayRoot(landing, status, remote)
      if (shownRoot) setRepoRoot(landing, shownRoot)
      patchRepo(landing, (previous) => ({
        ...previous,
        phase: 'ready',
        message: null,
        code: null,
        root: shownRoot || previous.root,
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
      // 旧工作区的失败不该画到新工作区的分组上
      if (stale()) return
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
  inflight.set(slot, task)
  try {
    await task
  } finally {
    inflight.delete(slot)
  }
}

/**
 * 状态回来后仓库的展示路径。
 *
 * 本地用宿主确认的仓库根；远端用扫描给的服务器绝对路径，钉住但扫描漏掉时退回宿主附带的
 * `repoRoot`（镜像形状的 `status.root` 只对应本地路径，不能当远端展示路径）。
 */
function displayRoot(key: string, status: { root?: string; repoRoot?: string }, remote: boolean): string {
  const current = repoByKey(key)?.root ?? ''
  if (!remote) return typeof status.root === 'string' && status.root ? status.root : current
  return current || (typeof status.repoRoot === 'string' ? status.repoRoot : '')
}

/** 补上仓库的展示路径（扫描漏掉、状态里才知道的远端仓库） */
function setRepoRoot(key: string, root: string): void {
  const repo = repoByKey(key)
  if (!repo || repo.root === root) return
  publish({ repos: state.repos.map((item) => (item.key === key ? { ...item, root } : item)) })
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

/** 针对某个仓库跑一个写操作：直接用它自己的调用目标 */
function actionFor(
  key: string | null | undefined,
  label: string,
  build: (target: GitTarget) => Promise<unknown>
): Promise<void> {
  const repo = repoByKey(primaryOr(key))
  if (!repo) return Promise.resolve()
  return runFor(repo.key, label, () => build(repo.target))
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
      // 代次前进：上一个工作区在飞的 status 回来时整份丢弃（远端 gitDir 身份在两个工作区重名）
      workspaceEpoch += 1
      inflight.clear()
      adoptedPins.clear()
      remoteRootCache = null
      lastScanAt = 0
      publish({
        ...emptyState(),
        workspace: cwd,
        remote: workspaceRemote
      })
    }
    if (!cwd) {
      publish({ ...emptyState(), pinned: [] })
      return
    }
    // 只是视图重开（面板开关、切标签回来）：刚扫过就只刷状态
    if (!changed && Date.now() - lastScanAt < RESCAN_MIN_INTERVAL) {
      void git.refresh()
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
    const epochAtEntry = workspaceEpoch
    publish({ scan: 'scanning', scanMessage: null, phase: 'loading', message: null, code: null })

    let discovered: Discovered[] = []
    let remote = workspaceRemote
    let scan: ScanPhase = 'ok'
    let scanMessage: string | null = null
    let truncated = false
    try {
      const result = await api.gitRepos(cwd)
      // 寻址模式以宿主为准：它说 remote 就得按 gitDir 寻址，否则 root 会被按本地路径校验
      if (result.remote === true && !remote) {
        remote = true
        workspaceRemote = true
      }
      const list = Array.isArray(result.repos) ? result.repos : []
      discovered = list
        .map((item) => discoveredRepo(cwd, remote, item))
        .filter((item): item is Discovered => item !== null)
      truncated = Boolean(result.truncated)
      if (remote && discovered.length === 0) {
        // 远端扫描还没实现或 SSH 不可用：维持单仓库模式，只提示一次
        scan = 'empty'
        if (!warnedRemoteEmpty) {
          warnedRemoteEmpty = true
          console.warn('[dsh-vscode-ide] 远端没有返回仓库清单（宿主尚未支持远端扫描，或 SSH 已断开）：源代码管理按单仓库工作')
        }
      }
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
    if (generation !== scanGeneration || epochAtEntry !== workspaceEpoch) return

    await migrateLegacyRoot(cwd, remote)
    const pinned = (await resolvePinned(cwd, remote)).entries
    if (generation !== scanGeneration || epochAtEntry !== workspaceEpoch) return

    // 已经被 adopt 到仓库根的钉子记着原始值：这次重扫要把它合回同一个仓库，
    // 否则又会多出一行、每轮多打一次 status
    for (const pinKey of [...adoptedPins.keys()]) {
      if (!pinned.some((entry) => entry.key === pinKey)) adoptedPins.delete(pinKey)
    }

    // 合并扫描结果与钉住项，按身份去重（钉住项优先标 pinned）
    const merged: Discovered[] = discovered.map((item) => ({ ...item }))
    for (const entry of pinned) {
      const adopted = adoptedPins.get(entry.key)
      const hit = merged.find((item) => item.key === entry.key) ?? (adopted ? merged.find((item) => item.key === adopted) : undefined)
      if (hit) {
        hit.pinned = true
        hit.pinKey = entry.key
        continue
      }
      merged.push(
        remote
          ? { key: entry.key, root: '', gitDir: entry.key, name: baseName(entry.key) || baseName(cwd), pinned: true, pinKey: entry.key }
          : { key: entry.key, root: entry.key, gitDir: '', name: baseName(entry.key), pinned: true, pinKey: entry.key }
      )
    }
    // 一个都没有：退回「工作区根就是仓库」的单仓库模式，由状态请求回答是否真是仓库
    if (merged.length === 0) {
      merged.push(
        remote
          ? { key: '', root: '', gitDir: '', name: baseName(cwd), pinned: false }
          : { key: normalizePath(cwd), root: normalizePath(cwd), gitDir: '', name: baseName(cwd), pinned: false }
      )
    }

    merged.sort((left, right) => {
      const rootOf = (item: Discovered) => (remote ? (item.gitDir === '' ? 0 : 1) : isSamePath(item.root, cwd) ? 0 : 1)
      const delta = rootOf(left) - rootOf(right)
      if (delta !== 0) return delta
      return left.key.localeCompare(right.key)
    })

    const previous = new Map(state.repos.map((repo) => [repo.key, repo] as const))
    const repos: GitRepo[] = merged.map((item) => {
      const target = targetOf(item.key, item.gitDir)
      const old = previous.get(item.key)
      if (!old) {
        return {
          key: item.key,
          root: item.root,
          gitDir: item.gitDir,
          name: item.name,
          pinned: item.pinned,
          pinKey: item.pinKey,
          target,
          status: emptyStatus()
        }
      }
      return {
        ...old,
        root: item.root || old.root,
        gitDir: item.gitDir,
        name: item.name || old.name,
        pinned: item.pinned,
        pinKey: item.pinKey,
        target
      }
    })

    const rootRepo = repos.find((repo) => (remote ? repo.gitDir === '' : isSamePath(repo.root, cwd))) ?? null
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
      discovered: discovered.length,
      pinned,
      workspace: cwd,
      remote
    })
    lastScanAt = Date.now()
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

  /** 只刷一个仓库（Graph 的 ↻ 这类单仓库按钮） */
  async refreshRepo(key: string): Promise<void> {
    await fetchRepo(key)
  },

  /** 刷一批仓库（面板轮询用）：仍然是每批最多 4 个并发 */
  async refreshRepos(keys: string[]): Promise<void> {
    await fetchMany(keys)
  },

  /**
   * 钉住一个仓库，与扫描结果合并。
   *
   * 本地接受相对工作区根的路径或绝对路径；远端只接受工作区内的路径（相对 gitDir，或
   * 服务器上工作区内的绝对路径），越界时不落盘。
   *
   * @param value 用户填的路径 / 宿主给的相对目录
   * @returns `ok` 钉住成功（或本来就在）；`outside` 不在工作区内（本地是路径无效）；
   *   `unavailable` 现在判断不了（远端根还没取到，通常是 SSH 断了），可以稍后重试
   */
  async pin(value: string): Promise<PinOutcome> {
    const cwd = workspaceCwd
    if (!cwd) return 'outside'
    const remote = workspaceRemote
    const epoch = workspaceEpoch
    const resolved = await pinEntryFor(cwd, remote, value)
    if (!resolved.entry) {
      if (resolved.undecided) return 'unavailable'
      if (remote) console.warn('[dsh-vscode-ide] 远端工作区只能钉住工作区内的仓库：' + value)
      return 'outside'
    }
    const entry = resolved.entry
    return withPinLock<PinOutcome>(async () => {
      // 已经在锁里：用只读的一步，再调 resolvePinned 会等自己这把锁
      const scan = await readPinned(cwd, remote)
      const entries = scan.entries
      if (!entries.some((item) => item.key === entry.key)) entries.push(entry)
      savePinned(cwd, entries, scan.carried)
      // 工作区在这期间被切走：存储按 cwd 记着就够，不要再拿它去刷当前面板
      if (epoch !== workspaceEpoch) return 'ok'
      publish({ pinned: entries })
      void git.rescan()
      return 'ok'
    })
  },

  /** 取消钉住（`key` 是仓库身份）；同时是扫描结果里的仓库时仍会继续显示 */
  async unpin(key: string): Promise<void> {
    const cwd = workspaceCwd
    if (!cwd) return
    const remote = workspaceRemote
    const epoch = workspaceEpoch
    const wanted = pinKeyOf(cwd, remote, key) ?? normalizePath(key)
    await withPinLock(async () => {
      // readPinned 对每个已存值都跑了一遍 pinEntryFor：存储里的原始写法（`{root}` / 字符串 /
      // 规范化前的路径）与身份不一定一致，必须按解析后的身份比
      const scan = await readPinned(cwd, remote)
      // 同一仓库可能被钉了不止一条（钉住仓库内子目录后又被钉了仓库根）：按「解析到的仓库身份」
      // 一起删，否则 📌 要点两次才清干净
      const repo = repoByKey(wanted) ?? state.repos.find((item) => item.key === wanted || item.pinKey === wanted)
      // 一条钉子可能钉在仓库内的子目录上（身份是子目录），another 可能钉在仓库根：只要有前缀包含关系就
      // 算同一个仓库。嵌套仓库不会被单独列出（扫描命中即不下探），所以这里不会误删别的仓库的钉子。
      const sameRepo = (itemKey: string) =>
        itemKey === wanted ||
        itemKey.startsWith(`${wanted}/`) ||
        wanted.startsWith(`${itemKey}/`) ||
        (repo !== undefined && (itemKey === repo.key || itemKey === repo.pinKey))
      const entries = scan.entries.filter((item) => !sameRepo(item.key))
      savePinned(cwd, entries, scan.carried)
      if (epoch !== workspaceEpoch) return
      publish({ pinned: entries })
      void git.rescan()
    })
  },

  /** 打开某个变更的 diff：左 = HEAD，右 = 工作区当前内容 */
  async openChange(change: GitChange, key?: string | null): Promise<void> {
    const repo = repoByKey(primaryOr(key))
    if (!repo) return
    const target = repo.target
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
    return actionFor(key, '放弃更改', async (target) => {
      const result = await api.gitDiscard(paths, untracked, target)
      // 宿主按实际结果计数（rm -f 恒 0，不可信）：有数字就说清楚还原几个、删掉几个
      const restored = typeof result?.restored === 'number' ? result.restored : null
      const removed = typeof result?.removed === 'number' ? result.removed : null
      if (restored === null && removed === null) return { output: '已放弃更改' }
      return { output: `已还原 ${restored ?? 0} 个 · 删除 ${removed ?? 0} 个` }
    })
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
 *
 * @param key 仓库身份；`null` 表示「还没有主仓库」——不能退化成 `''`，远端顶层仓库的 key
 *   本来就是 `''`，那是另一个仓库
 * @returns 调用目标；`key` 为 null 或仓库不存在时返回 null
 */
export function repoTarget(key: string | null): RepoCallTarget | null {
  const repo = repoByKey(key)
  return repo ? repo.target : null
}

/**
 * 按文件路径找它所属仓库的调用目标（取最长前缀匹配的那个仓库）。
 *
 * 本地仓库按绝对路径匹配；远端仓库按镜像路径 `<工作区根>/<gitDir>` 匹配（编辑器里的路径就是
 * 这个形状，服务器绝对路径不可见）。
 *
 * @param path 文件路径（编辑器标签的 `path`）
 * @returns 该仓库的调用目标；一个仓库都不匹配（工作区根不是仓库、文件在工作区外）时返回 null
 */
export function repoTargetForPath(path: string): RepoCallTarget | null {
  const abs = normalizePath(path)
  if (!abs) return null
  const baseOfRepo = (repo: GitRepo): string =>
    workspaceRemote ? normalizePath(`${workspaceCwd ?? ''}/${repo.gitDir}`) : normalizePath(repo.root)
  let hit: GitRepo | null = null
  let hitLength = -1
  for (const repo of state.repos) {
    const base = baseOfRepo(repo)
    if (!base) continue
    if (abs !== base && !abs.startsWith(`${base}/`)) continue
    if (base.length <= hitLength) continue
    hit = repo
    hitLength = base.length
  }
  return hit ? hit.target : null
}
