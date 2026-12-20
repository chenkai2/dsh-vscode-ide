/**
 * 宿主 API 客户端。
 *
 * 所有请求都走相对路径 `/dsh-vscode-ide/api/*`：DSH 页面无论是
 * `http://127.0.0.1:<port>` 还是 Electron 的 `dsh-app://` 自定义协议，
 * 相对路径都会被它自己的协议处理器转给本地服务（探针会验证这一点）。
 */

export const BASE = '/dsh-vscode-ide'

export type Entry = {
  name: string
  path: string
  dir: boolean
  link?: boolean
  size: number
  mtimeMs: number
}

export type Listing = { path: string; entries: Entry[] }

/** `api/roots` 的返回：请求根生效时 `cwd` 是请求根，否则回落到会话 cwd */
export type RootInfo = {
  cwd: string
  /** 这次 cwd 是请求带来的还是会话回落（宿主旧版没有该字段） */
  source?: 'request' | 'session'
  /** 会话自带的工作区；请求根生效时它与会话 cwd 不同 */
  sessionCwd?: string | null
  remote?: boolean
  remoteRoot?: string | null
}

export type ReadResult = {
  path: string
  size: number
  mtimeMs: number
  binary: boolean
  truncated: boolean
  bom?: boolean
  text: string
  lines: number
  eol: 'lf' | 'crlf'
}

let sessionId = ''

export function setSessionId(id: string | undefined) {
  sessionId = id || ''
}

export function getSessionId() {
  return sessionId
}

type ApiError = Error & { code?: string; reason?: string }

/**
 * 单次 Git 调用的定位参数。
 *
 * 两种用法：
 *   - `{ root: '<仓库绝对路径>', gitDir: '' }`：针对某个具体仓库（多仓库面板走这条）；
 *   - `{ gitDir: '<相对工作区根的目录>' }`：针对工作区内的子目录（单仓库 / 远程工作区）。
 * `root` 缺省时由请求基准（工作区根）补上。
 */
export type GitTarget = { gitDir?: string; root?: string }

/** 把 GitTarget 转成请求体：`root` 为空时省略，交给 transport 的基准注入 */
function gitArgs(target: GitTarget): Record<string, unknown> {
  const body: Record<string, unknown> = { gitDir: target.gitDir ?? '' }
  if (target.root) body.root = target.root
  return body
}

/**
 * 当前 Root 由 folder store 注入（不直接 import，避免 transport ↔ folder 循环依赖）。
 * 所有请求默认带上它；payload 显式给了 `root`（含 null）时不覆盖。
 */
let rootProvider: () => string | null = () => null

export function setRootProvider(provider: (() => string | null) | null) {
  rootProvider = provider ?? (() => null)
}

export async function call<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
  const payload: Record<string, unknown> = { sessionId, ...body }
  if (payload.root === undefined) {
    const root = rootProvider()
    if (root) payload.root = root
  }
  const response = await fetch(`${BASE}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  })

  let reply: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string; reason?: string } } | null = null
  try {
    reply = await response.json()
  } catch {
    /* 非 JSON 响应（例如 404 页面），下面统一报错 */
  }

  if (!response.ok || !reply || reply.ok !== true) {
    const error = new Error(reply?.error?.message || `HTTP ${response.status}`) as ApiError
    error.code = reply?.error?.code
    error.reason = reply?.error?.reason
    throw error
  }
  return reply.value as T
}

/** GET 健康检查：不走 session，用来判断宿主半边是否挂上 */
export async function health(timeoutMs = 4000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${BASE}/health`, { signal: controller.signal })
    const payload = await response.json()
    return payload as { ok: boolean; value?: Record<string, unknown> }
  } finally {
    clearTimeout(timer)
  }
}

export const api = {
  info: () => call<{ name: string; version: string; cwd: string | null }>('info'),
  /** 不传 `root` 用当前 Root；`{ root: null }` 明确要求回落到会话 cwd */
  roots: (options: { root?: string | null } = {}) => call<RootInfo>('roots', options),
  list: (path: string) => call<Listing>('list', { path }),
  read: (path: string) => call<ReadResult>('read', { path }),
  createEntry: (path: string, dir: boolean) => call<{ path: string; dir: boolean }>('fs/create', { path, dir }),
  deleteEntry: (path: string) => call<{ path: string }>('fs/delete', { path }),
  renameEntry: (path: string, name: string) => call<{ path: string; name: string }>('fs/rename', { path, name }),
  moveEntry: (from: string, toDir: string) => call<{ path: string; moved: boolean }>('fs/move', { from, toDir }),
  revealEntry: (path: string) => call<{ path: string }>('fs/reveal', { path }),
  stat: (path: string) => call<{ path: string; dir: boolean; size: number; mtimeMs: number }>('stat', { path }),
  search: (options: { query?: string; limit?: number } = {}) =>
    call<{ files: Array<{ path: string; rel: string; name: string }>; truncated: boolean; root: string }>('search', options),
  /** 全文替换（先搜索定位文件，再逐文件原子写） */
  replaceContent: (options: { query: string; replacement: string; regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean }) =>
    call<{ engine: 'git' | 'walk' | 'remote'; filesChanged: number; replaced: number; filesScanned: number; truncated: boolean }>(
      'replace/content',
      options
    ),
  /** 全局内容搜索（Git 仓库走 git grep，其余遍历） */
  searchContent: (options: { query: string; regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean }) =>
    call<{
      engine: 'git' | 'walk'
      root: string
      truncated: boolean
      elapsedMs: number
      scanned?: number
      matches: Array<{ path: string; rel: string; line: number; text: string }>
    }>('search/content', options),
  write: (path: string, text: string, bom = false) => call<{ path: string; size: number; mtimeMs: number }>('write', { path, text, bom }),
  /** 在工作区里扫描 Git 仓库目录（相对路径，'' 表示工作区根） */
  gitCandidates: (target: GitTarget = {}) => call<{ repos: string[]; remote: boolean }>('git/candidates', gitArgs(target)),
  /**
   * 工作区里所有 Git 仓库。
   *
   * 本地：每项只有 `root`（仓库绝对路径）与可选的 `name`，`remote` 为 false；
   * 远端：`remote` 为 true，每项额外带 `gitDir`（相对工作区根的路径，顶层仓库是 `''`），
   * 此时 `root` 是服务器上的绝对路径、只作展示 —— 后续调用必须回传
   * `{ root: <工作区根>, gitDir }`，不能把 `repos[].root` 当 `root`。
   *
   * 宿主 `git/repos` 落地前会返回 400/404 或 `unknown-api`，调用方据此退回单仓库模式；
   * 远端扫描还没实现时返回 `{ repos: [], remote: true }`，同样退回单仓库模式。
   */
  gitRepos: (root: string) =>
    call<{ repos: Array<{ root: string; name?: string; gitDir?: string }>; truncated?: boolean; remote?: boolean }>('git/repos', {
      root
    }),
  gitStatus: (target: GitTarget = {}) =>
    call<{
      root: string
      /** 远端仓库在服务器上的绝对路径（宿主可能不给；只作展示） */
      repoRoot?: string
      branch: string
      ahead: number
      behind: number
      changes: Array<{ path: string; absPath: string; code: string; staged: boolean; from?: string }>
    }>('git/status', gitArgs(target)),
  gitLog: (limit = 20, target: GitTarget = {}) =>
    call<{
      root: string
      commits: Array<{ hash: string; full: string; author: string; when: string; subject: string; parents: string[]; refs: string }>
    }>('git/log', { limit, ...gitArgs(target) }),
  gitHead: (path: string, target: GitTarget = {}) =>
    call<{ root: string; rel: string; text: string; exists: boolean }>('git/head', { path, ...gitArgs(target) }),
  gitStage: (paths: string[], target: GitTarget = {}) =>
    call<{ staged: number }>('git/stage', { paths, ...gitArgs(target) }),
  gitUnstage: (paths: string[], target: GitTarget = {}) =>
    call<{ unstaged: number }>('git/unstage', { paths, ...gitArgs(target) }),
  gitStageAll: (target: GitTarget = {}) => call<{ ok: boolean }>('git/stageAll', gitArgs(target)),
  gitUnstageAll: (target: GitTarget = {}) => call<{ ok: boolean }>('git/unstageAll', gitArgs(target)),
  gitDiscard: (paths: string[], untracked: string[] = [], target: GitTarget = {}) =>
    call<{ restored: number; removed: number }>('git/discard', { paths, untracked, ...gitArgs(target) }),
  gitCommit: (message: string, target: GitTarget = {}) =>
    call<{ output: string }>('git/commit', { message, ...gitArgs(target) }),
  gitCommitInfo: (hash: string, target: GitTarget = {}) =>
    call<{ hash: string; author: string; when: string; subject: string; refs: string; files: Array<{ status: string; path: string }> }>(
      'git/commit-info',
      { hash, ...gitArgs(target) }
    ),
  gitCommitFile: (hash: string, path: string, target: GitTarget = {}) =>
    call<{ left: string; right: string; rel: string }>('git/commit-file', { hash, path, ...gitArgs(target) }),
  gitCheckout: (ref: string, target: GitTarget = {}) =>
    call<{ output: string }>('git/checkout', { ref, ...gitArgs(target) }),
  gitCreateBranch: (name: string, ref: string, target: GitTarget = {}) =>
    call<{ output: string }>('git/branch', { name, ref, ...gitArgs(target) }),
  gitRevert: (ref: string, target: GitTarget = {}) =>
    call<{ output: string }>('git/revert', { ref, ...gitArgs(target) }),
  gitPull: (target: GitTarget = {}) => call<{ output: string }>('git/pull', gitArgs(target)),
  gitFetch: (target: GitTarget = {}) => call<{ output: string }>('git/fetch', gitArgs(target)),
  gitPush: (target: GitTarget = {}) => call<{ output: string }>('git/push', gitArgs(target)),
  /** 新建 SSH 终端；ssh 省略时用当前远程工作区的元数据 */
  termOpen: (
    cols: number,
    rows: number,
    ssh?: { host: string; port?: number; user: string; keyPath?: string; password?: string; passphrase?: string }
  ) => call<{ id: string; label: string }>('term/open', { cols, rows, ssh }),
  /** 当前会话若是远程工作区，返回预填用的连接参数 */
  sshInfo: () =>
    call<{ host: string; port: number; user: string; keyPath?: string; remotePath?: string } | null>('ssh/info', {}),
  localOpen: () => call<{ id: string; label: string; shell: string }>('local/open', {}),
  termWrite: (id: string, data: string) => call<{ written: boolean }>('term/write', { id, data }),
  termResize: (id: string, cols: number, rows: number) => call<{ resized: boolean }>('term/resize', { id, cols, rows }),
  termClose: (id: string) => call<{ closed: boolean }>('term/close', { id }),
  /** 导入本地 VS Code 主题 JSON（宿主读文件） */
  importTheme: (path: string) =>
    call<{ name: string; path: string; type: 'dark' | 'light'; colors: Record<string, string>; rules: Array<{ token: string; foreground?: string; fontStyle?: string }> }>(
      'theme/import',
      { path }
    ),
  /** 导入本地 VS Code 图标主题（宿主读 JSON + SVG，返回合成好的 sprite） */
  importIcons: (path: string) =>
    call<{
      name: string
      path: string
      icons: number
      missing: number
      sprite: string
      mapping: {
        fileNames: Record<string, string>
        fileExtensions: Record<string, string>
        folderNames: Record<string, string>
        folderNamesExpanded: Record<string, string>
        defaults: { file: string; folder: string; folderExpanded: string }
      }
    }>('icons/import', { path }),
  /** 把探针结果落到宿主临时目录，返回文件路径（免去复制粘贴） */
  saveProbe: (result: unknown) => call<{ path: string }>('probe', { result })
}
