/**
 * Git 只读集成（宿主半边）。
 *
 * 仓库检测 / 工作区状态 / 取 HEAD 版本内容（给 diff 用）/ 多仓库扫描。
 * 一律用 `execFile('git', [...])`，不经 shell，参数固定，路径先做仓库内校验。
 *
 * 失败一律落在 error.code 上，前端按它选文案：
 *   - git-missing              PATH 里没有 git
 *   - git-dubious-ownership    git 拒绝访问属主不同的仓库（含一条可直接粘贴的 safe.directory 命令）
 *   - git-failed               其它非零退出（message 带 stderr 前 300 字）
 *   - no-repo                  只有 git 明确回 `not a git repository` 时才是这个
 *
 * 只读操作统一加 `-c safe.directory=*`：属主不同的仓库也能读（服务器上 DSH 常常不是仓库属主）。
 * 写操作（stage/unstage/discard/commit/checkout/branch/pull/fetch/push/revert）不加：
 * 在属主不同的仓库里那些命令会让 `.git/hooks/*` 以 DSH 的账号执行，等于给仓库属主一条提权路径。
 */

import { execFile } from 'node:child_process'
import { readdir, realpath, stat, unlink } from 'node:fs/promises'
import { promisify } from 'node:util'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

const run = promisify(execFile)

const GIT_TIMEOUT = 20000
const MAX_BUFFER = 16 * 1024 * 1024

/** 只读操作的前缀：safe.directory=* 让 git 跳过「目录属主不同」的保护（只读不会执行仓库里的代码） */
const READONLY_SAFE = ['-c', 'safe.directory=*']

// git 的报错跟着 locale 走（这台机器 LANG=zh_CN.UTF-8 时是「检测到可疑的仓库所有权」），
// 所以两种语言都认；`safe.directory` 是 git 提示里原样输出的命令，不受翻译影响。
const DUBIOUS_RE = /dubious ownership|safe\.directory|可疑的仓库所有权|可疑的所有权/i
const NOT_A_REPO_RE = /not a git repository|不是 ?git ?仓库/i

function gitError(code, message) {
  return Object.assign(new Error(message), { code })
}

/** 参数里的子命令名（用于拼 message），跳过 -c/-C 这类带值的开关 */
function subcommandOf(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    return arg
  }
  return 'git'
}

/**
 * 把 git 的失败翻成 error.code。
 * 这里判断的是 git 自己的 stderr，所以「属主不同」不会再被当成「不是仓库」。
 */
function classifyFailure(error, { args, cwd, repoRoot, timeout }) {
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
  const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
  // stderr 优先（git 的致命错误都在这里）；只有 stdout 时取最后一行
  // （`git commit` 把「无文件要提交」写在 stdout，第一行只是「位于分支 xxx」）
  const stdoutTail = stdout.split('\n').filter((line) => line.trim()).slice(-1)[0] ?? ''
  const detail = stderr || stdoutTail || String(error?.message ?? '').trim()
  const command = subcommandOf(args)
  const firstLine = detail.split('\n')[0].slice(0, 300)

  if (error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message ?? ''))) {
    return gitError('git-missing', '找不到 git 可执行文件（PATH 里没有 git）：这台机器可能没有安装 git')
  }

  if (DUBIOUS_RE.test(detail)) {
    const dir = repoRoot || cwd
    return gitError(
      'git-dubious-ownership',
      `Git 拒绝访问 ${dir}：这个目录的属主与运行 DSH 的账号不同。执行 \`git config --global --add safe.directory ${dir}\` 后重试` +
        '（写操作不会自动放行：那会让 .git/hooks 以 DSH 的账号执行）'
    )
  }

  if (NOT_A_REPO_RE.test(detail)) {
    // 只有 git 自己说「不是仓库」才走这里；文案不带 stderr（两边的意思完全重复，还会带 locale 前缀）
    return gitError('no-repo', '当前工作区不是 Git 仓库')
  }

  const head = error?.killed ? `git ${command} 超时（>${Math.round((timeout ?? GIT_TIMEOUT) / 1000)}s）` : `git ${command} 失败`
  if (firstLine) return gitError('git-failed', `${head}：${firstLine}`)
  return gitError('git-failed', `${head}（退出码 ${error?.code ?? 'unknown'}）`)
}

/**
 * 跑一次 git。
 * @param {string} cwd 工作目录
 * @param {string[]} args git 参数
 * @param {{ safe?: boolean, timeout?: number, repoRoot?: string }} [options] safe 只给只读操作；
 *   repoRoot 只用于把「属主不同」的报错指到仓库根
 * @returns {Promise<string>} stdout
 */
async function git(cwd, args, options = {}) {
  const argv = options.safe === true ? [...READONLY_SAFE, ...args] : args
  try {
    const { stdout } = await run('git', argv, {
      cwd,
      timeout: options.timeout ?? GIT_TIMEOUT,
      maxBuffer: MAX_BUFFER,
      windowsHide: true
    })
    return stdout
  } catch (error) {
    throw classifyFailure(error, { args, cwd, repoRoot: options.repoRoot, timeout: options.timeout })
  }
}

/**
 * 当前目录所属仓库的根，失败按分类抛出（no-repo / git-dubious-ownership / git-missing / git-failed）。
 * 只读操作，带 safe.directory：属主不同也能拿到根。
 */
async function requireRepoRoot(cwd) {
  const out = await git(cwd, ['rev-parse', '--show-toplevel'], { safe: true })
  const root = out.trim()
  if (!root) throw gitError('no-repo', '当前工作区不是 Git 仓库')
  return root
}

/**
 * 当前目录所属仓库的根；任何失败（含属主不同）都返回 null。
 * 需要区分失败原因时用 status/log 之类会抛分类错误的接口。
 */
export async function repoRoot(cwd) {
  try {
    return await requireRepoRoot(cwd)
  } catch {
    return null
  }
}

function assertInside(root, target) {
  const abs = resolve(target)
  const rel = relative(root, abs)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw Object.assign(new Error('path is outside the repository'), { code: 'outside' })
  }
  return rel.split(sep).join('/')
}

function parsePorcelain(out) {
  const parts = out.split('\0')
  const items = []
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]
    if (!entry || entry.length < 4) continue
    const indexStatus = entry[0]
    const worktreeStatus = entry[1]
    const filePath = entry.slice(3)
    let from
    if (indexStatus === 'R' || indexStatus === 'C') {
      from = parts[i + 1]
      i += 1
    }
    const staged = indexStatus !== ' ' && indexStatus !== '?'
    const code =
      indexStatus === '?' && worktreeStatus === '?'
        ? 'U'
        : indexStatus !== ' '
          ? indexStatus
          : worktreeStatus
    items.push({ path: filePath, from, code, staged, index: indexStatus, worktree: worktreeStatus })
  }
  return items
}

/**
 * porcelain 的路径相对仓库根，而视图的根可能是仓库里的子目录。
 * 剥掉 `rev-parse --show-prefix` 得到的前缀才是相对视图根的路径；
 * 不在前缀之下的改动返回 null（它在视图根之外，本视图不该显示）。
 */
function toViewPath(prefix, repoRelative) {
  if (typeof repoRelative !== 'string') return undefined
  if (!prefix) return repoRelative
  return repoRelative.startsWith(prefix) ? repoRelative.slice(prefix.length) : null
}

export async function status(cwd) {
  const root = await requireRepoRoot(cwd)

  let branch = 'HEAD'
  try {
    branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { safe: true })).trim() || 'HEAD'
  } catch {
    /* 空仓库没有 HEAD，保持默认 */
  }

  let ahead = 0
  let behind = 0
  try {
    const counts = (await git(root, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], { safe: true })).trim()
    const [left, right] = counts.split(/\s+/).map(Number)
    behind = Number.isFinite(left) ? left : 0
    ahead = Number.isFinite(right) ? right : 0
  } catch {
    /* 没有上游分支时不显示 ahead/behind */
  }

  // 仓库根相对 → 视图根相对（与远端 remote-git.js 的 --show-prefix 同一套语义）
  const prefix = (await git(cwd, ['rev-parse', '--show-prefix'], { safe: true })).trim()
  // absPath 会回传给 file/head 接口，必须在与仓库根同一套（realpath）坐标里：
  // cwd 可能是 /tmp 这类符号链接路径，直接 resolve(cwd, ...) 会得到非规范路径
  const viewRoot = await realpath(cwd).catch(() => resolve(cwd))
  const raw = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { safe: true })
  const changes = []
  for (const item of parsePorcelain(raw)) {
    const path = toViewPath(prefix, item.path)
    if (path === null) continue // 改动在视图根之外
    changes.push({
      ...item,
      path,
      from: toViewPath(prefix, item.from) ?? undefined,
      absPath: resolve(viewRoot, ...path.split('/'))
    })
    if (changes.length >= 2000) break
  }

  return { root, branch, ahead, behind, changes }
}

export async function log(cwd, limit = 20) {
  const root = await requireRepoRoot(cwd)
  const count = Math.min(Math.max(Number(limit) || 20, 1), 100)
  const out = await git(root, ['log', `-n${count}`, '--topo-order', '--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s%x1f%P%x1f%D%x1e'], {
    safe: true
  })
  const commits = out
    .split('\x1e')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [full, hash, author, when, subject, parents, refs] = chunk.split('\x1f')
      return { full, hash, author, when, subject, parents: (parents ?? '').split(' ').filter(Boolean), refs: refs ?? '' }
    })
  return { root, commits }
}

/**
 * 取某个文件在 HEAD 里的内容（给 diff 的左侧）。
 * 未跟踪/新增文件没有 HEAD 版本 → 返回空字符串。
 */
export async function headContent(cwd, target) {
  const root = await requireRepoRoot(cwd)
  const rel = assertInside(root, target)
  try {
    return { root, rel, text: await git(root, ['show', `HEAD:${rel}`], { safe: true }), exists: true }
  } catch {
    return { root, rel, text: '', exists: false }
  }
}

/* ─────────────────────────── 写操作 ─────────────────────────── */

/** 写操作的仓库闸口：只读地拿根，写命令本身不带 safe.directory */
async function requireRepo(cwd) {
  return requireRepoRoot(cwd)
}

function toRelPaths(root, paths) {
  if (!Array.isArray(paths) || paths.length === 0) return []
  return paths
    .filter((item) => typeof item === 'string' && item)
    .map((item) => assertInside(root, item))
    .slice(0, 500)
}

/**
 * 在给定目录下（深度 ≤ maxDepth）查找 Git 仓库目录，返回相对 root 的路径数组。
 * '' 表示 root 本身是仓库。
 */
export async function findRepos(root, maxDepth = 3) {
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'logs', 'data', 'node', 'python', 'venv', '.venv'])
  const results = []
  const queue = [{ dir: root, depth: 0 }]
  while (queue.length > 0 && results.length < 30) {
    const { dir, depth } = queue.shift()
    let isRepo = false
    try {
      const info = await stat(join(dir, '.git'))
      isRepo = Boolean(info)
    } catch {
      isRepo = false
    }
    if (isRepo) results.push(relative(root, dir).split(sep).join('/'))
    if (depth >= maxDepth) continue
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (skip.has(entry.name)) continue
      if (entry.name.startsWith('.') && entry.name !== '.github') continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return results
}

/* ─────────────────────────── 多仓库扫描 ─────────────────────────── */

const SCAN_MAX_DEPTH = 3
const SCAN_MAX_REPOS = 50
const SCAN_BUDGET_MS = 5000
/** 这些重目录不下探（.git 也在里面：命中 .git 就说明当前目录是仓库了） */
const SCAN_SKIP = new Set(['node_modules', 'vendor', '.git', 'dist', 'build', '.cache', 'target'])

/** `.git` 是目录（普通仓库）或文件（worktree / submodule）都算仓库 */
async function hasGitEntry(dir) {
  try {
    await stat(join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

/**
 * 候选目录 → 规范化的仓库根；失败返回 null。
 * 每个候选只跑一次 rev-parse（带 safe.directory：服务器上属主常常不同），
 * 失败就跳过该目录，不让它把整次扫描带崩。
 */
async function normalizeRepoRoot(dir, remaining) {
  try {
    const out = await git(dir, ['rev-parse', '--show-toplevel'], {
      safe: true,
      timeout: Math.max(500, Math.min(2000, remaining))
    })
    const top = out.trim()
    if (!top) return null
    return await realpath(top).catch(() => top)
  } catch {
    return null
  }
}

/**
 * 逐层下探找仓库（root 自身算第 0 层，最多 3 层）。
 *
 * 命中 `.git` 即记录该目录、不再往它内部下探；总数上限 50、总耗时上限 5s，
 * 任一上限触顶都置 truncated 并停手。去重按规范化后的 realpath。
 * 不返回 status：每个仓库的状态由前端并发调 `git/status` 拿，扫描只求快。
 *
 * @param {string} root 扫描起点（绝对路径）
 * @returns {Promise<{ repos: Array<{ root: string, name: string }>, truncated: boolean }>}
 */
export async function scanRepos(root) {
  const deadline = Date.now() + SCAN_BUDGET_MS
  const repos = []
  const seen = new Set()
  const queue = [{ dir: root, depth: 0 }]
  let head = 0
  let truncated = false

  while (head < queue.length) {
    if (repos.length >= SCAN_MAX_REPOS) {
      truncated = true
      break
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      truncated = true
      break
    }

    const { dir, depth } = queue[head]
    head += 1
    if (await hasGitEntry(dir)) {
      const normalized = await normalizeRepoRoot(dir, deadline - Date.now())
      if (normalized) {
        if (!seen.has(normalized)) {
          seen.add(normalized)
          repos.push({ root: normalized, name: basename(normalized) })
        }
        continue // 是仓库：不往内部下探
      }
    }
    if (depth >= SCAN_MAX_DEPTH) continue

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      // 符号链接目录一律跳过（避免环形目录把扫描拖死）
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (SCAN_SKIP.has(entry.name)) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return { repos, truncated }
}

/** git add <paths> */
export async function stage(cwd, paths) {
  const root = await requireRepo(cwd)
  const rels = toRelPaths(root, paths)
  if (rels.length === 0) return { staged: 0 }
  await git(root, ['add', '--', ...rels])
  return { staged: rels.length }
}

/** 取消暂存：优先 git restore --staged（Git ≥ 2.23），退回 git reset HEAD */
export async function unstage(cwd, paths) {
  const root = await requireRepo(cwd)
  const rels = toRelPaths(root, paths)
  if (rels.length === 0) return { unstaged: 0 }
  try {
    await git(root, ['restore', '--staged', '--', ...rels])
  } catch {
    await git(root, ['reset', 'HEAD', '--', ...rels])
  }
  return { unstaged: rels.length }
}

/** 暂存全部（含未跟踪） */
export async function stageAll(cwd) {
  const root = await requireRepo(cwd)
  await git(root, ['add', '-A'])
  return { ok: true }
}

/** 取消全部暂存 */
export async function unstageAll(cwd) {
  const root = await requireRepo(cwd)
  try {
    await git(root, ['restore', '--staged', '.'])
  } catch {
    await git(root, ['reset', 'HEAD', '.'])
  }
  return { ok: true }
}

/**
 * 放弃更改：
 *   - 已跟踪文件 → git checkout -- <path>（还原到 HEAD/暂存区版本）
 *   - 未跟踪文件 → 直接删除（VS Code 的 Discard 行为，但这里要显式传 untracked 列表）
 */
export async function discard(cwd, paths = [], untracked = []) {
  const root = await requireRepo(cwd)
  const tracked = toRelPaths(root, paths)
  if (tracked.length > 0) await git(root, ['checkout', '--', ...tracked])

  let removed = 0
  const pending = Array.isArray(untracked) ? untracked.slice(0, 500) : []
  // 与 status 的 absPath 同一套坐标（realpath），否则 assertInside 会把合法文件当成越界
  const viewRoot = pending.length > 0 ? await realpath(cwd).catch(() => resolve(cwd)) : ''
  for (const item of pending) {
    if (typeof item !== 'string' || !item) continue
    // untracked 的路径与 status 的 `path` 同源：相对视图根（cwd），不是仓库根
    const abs = resolve(viewRoot, ...item.replace(/\\/g, '/').split('/'))
    try {
      assertInside(root, abs)
      await unlink(abs)
      removed += 1
    } catch {
      /* 文件已不存在或是目录：跳过 */
    }
  }
  return { restored: tracked.length, removed }
}

/** 提交（只带 -m，不会弹编辑器） */
export async function commit(cwd, message) {
  const root = await requireRepo(cwd)
  const text = typeof message === 'string' ? message.trim() : ''
  if (!text) throw Object.assign(new Error('提交信息不能为空'), { code: 'bad-argument' })
  if (text.length > 5000) throw Object.assign(new Error('提交信息过长'), { code: 'bad-argument' })
  const output = await git(root, ['commit', '-m', text])
  const firstLine = output.trim().split('\n')[0] || '已提交'
  return { output: firstLine }
}

/** 单条提交的元信息 + 改动文件 */
export async function commitInfo(cwd, hash) {
  const root = await requireRepo(cwd)
  const safeHash = typeof hash === 'string' ? hash.trim() : ''
  if (!/^[0-9a-f]{4,64}$/i.test(safeHash)) {
    throw Object.assign(new Error('提交号不合法'), { code: 'bad-argument' })
  }
  const out = await git(root, [
    'show',
    '--name-status',
    '--no-renames',
    '--pretty=format:%h%x1f%an%x1f%ar%x1f%s%x1f%D',
    safeHash
  ], { safe: true })
  const lines = out.split('\n')
  const [shortHash, author, when, subject, refs] = (lines[0] ?? '').split('\x1f')
  const files = lines
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [status, path] = line.split('\t')
      return status && path ? { status: status[0], path } : null
    })
    .filter(Boolean)
  return { hash: shortHash ?? safeHash, author, when, subject, refs: refs ?? '', files }
}

/** 某次提交里某个文件的内容（给对比用） */
export async function commitFile(cwd, hash, filePath) {
  const root = await requireRepo(cwd)
  const safeHash = typeof hash === 'string' ? hash.trim() : ''
  if (!/^[0-9a-f]{4,64}$/i.test(safeHash)) {
    throw Object.assign(new Error('提交号不合法'), { code: 'bad-argument' })
  }
  // commitInfo 给的是相对仓库根的路径；git show <hash>:<path> 也按仓库根解析
  const rel = String(filePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!rel || rel.split('/').includes('..')) throw Object.assign(new Error('路径不合法'), { code: 'bad-argument' })
  const read = async (rev) => {
    try {
      return await git(root, ['show', `${rev}:${rel}`], { safe: true })
    } catch {
      return ''
    }
  }
  return { left: await read(`${safeHash}^`), right: await read(safeHash), rel }
}

/** 拉取当前分支（快进合并） */
export async function pull(cwd) {
  const root = await requireRepo(cwd)
  const output = await git(root, ['pull', '--ff-only'])
  return { output: output.trim().split('\n').slice(-1)[0] || '已拉取' }
}

/** 获取所有远端引用 */
export async function fetchRemote(cwd) {
  const root = await requireRepo(cwd)
  const output = await git(root, ['fetch', '--all', '--prune'])
  return { output: output.trim().split('\n').slice(-1)[0] || '已获取远端' }
}

/**
 * 推送当前分支。
 * 没有上游分支时自动「发布分支」（git push -u origin <branch>），
 * 和 VS Code 的 Publish Branch 行为一致 —— 新仓库第一次推送不需要先去终端敲命令。
 */
export async function push(cwd) {
  const root = await requireRepo(cwd)

  const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { safe: true })).trim()
  if (!branch || branch === 'HEAD') {
    throw gitError('git-failed', '当前处于游离 HEAD，无法推送；先切到一个分支')
  }

  try {
    const output = await git(root, ['push'])
    return { output: output.trim().split('\n').slice(-1)[0] || '已推送' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const noUpstream = /no configured push destination|no upstream branch|has no upstream|set-upstream/i.test(message)
    if (!noUpstream) throw error

    // 没有上游：尝试把当前分支发布到 origin
    try {
      const output = await git(root, ['push', '-u', 'origin', branch])
      return { output: output.trim().split('\n').slice(-1)[0] || `已发布分支 ${branch}` }
    } catch (retryError) {
      const retryMessage = retryError instanceof Error ? retryError.message : String(retryError)
      if (/no such remote|does not appear to be a git repository|origin/i.test(retryMessage)) {
        throw gitError('git-failed', '这个仓库还没有配置远端（origin），先执行：git remote add origin <仓库地址>')
      }
      // 保留重试失败的分类（dubious / missing 都要原样透给前端）
      const code = typeof retryError?.code === 'string' ? retryError.code : 'git-failed'
      throw gitError(code, `推送失败：${retryMessage}`)
    }
  }
}



function assertRef(value) {
  const ref = String(value ?? '').trim()
  if (!/^[0-9a-f]{4,64}$/i.test(ref)) {
    throw Object.assign(new Error('提交号不合法'), { code: 'bad-argument' })
  }
  return ref
}

function assertBranchName(value) {
  const name = String(value ?? '').trim()
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(name) || name.startsWith('-') || name.includes('..')) {
    throw Object.assign(new Error('分支名不合法'), { code: 'bad-argument' })
  }
  return name
}

/** 检出某个提交（detached HEAD） */
export async function checkoutRef(cwd, ref) {
  const root = await requireRepo(cwd)
  const out = await git(root, ['checkout', '--detach', assertRef(ref)])
  return { output: out.trim().split('\n').slice(-1)[0] || '已检出' }
}

/** 从某个提交创建分支（不切换） */
export async function createBranch(cwd, name, ref) {
  const root = await requireRepo(cwd)
  const branch = assertBranchName(name)
  const out = await git(root, ['branch', branch, assertRef(ref)])
  return { output: out.trim() || `已创建分支 ${branch}` }
}

/** 撤销某个提交（git revert，生成一条反向提交） */
export async function revertCommit(cwd, ref) {
  const root = await requireRepo(cwd)
  const out = await git(root, ['revert', '--no-edit', assertRef(ref)])
  return { output: out.trim().split('\n').slice(-1)[0] || '已撤销提交' }
}
