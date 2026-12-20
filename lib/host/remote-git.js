/**
 * 远程工作区的 Git 支持：在服务器上跑 git，结果映射回本地镜像路径。
 *
 * 为什么不下载仓库在本地跑：镜像目录可能很大、也可能不是完整仓库；
 * 直接在远端执行 `git -C <remoteRoot> ...` 最省事，且和用户的服务器状态一致。
 *
 * 路径约定：
 *   - status 用 `--relative`，输出相对 remoteRoot 的路径，正好对应本地 mirrorRoot
 *   - diff 用 `HEAD:./<rel>`（相对当前目录）拿 HEAD 内容
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { relative as rpathRelative, normalize as rpathNormalize, basename as rpathBasename } from 'node:path/posix'
import { join as ljoin } from 'node:path'

import { remoteExec } from './remote-fs.js'

const GIT_TIMEOUT = 25000

/**
 * 只读远端操作的前缀（与 lib/host/git.js 的 READONLY_SAFE 同一条理由）：
 * safe.directory=* 让远端 git 跳过「目录属主不同」的保护。
 * 只给只读命令用 —— 写命令在属主不同的仓库里执行 .git/hooks 等于给仓库属主一条提权路径。
 */
const READONLY_SAFE = ['-c', 'safe.directory=*']

/** 把 info 的「工作目录」下移 gitDir 层，其余映射逻辑保持不变 */
export function withGitDir(info, gitDir) {
  const rel = typeof gitDir === 'string' ? gitDir.trim().replace(/^[/\\]+/, '') : ''
  if (!rel) return info
  // gitDir 来自客户端：`..` 会把 remoteRoot 顶出工作区，`.`/空段只会制造歧义。
  // 这里的每一段都必须是普通目录名，越界直接拒绝（不发命令）。
  const segments = rel.split(/[/\\]+/).filter(Boolean)
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    const error = new Error('gitDir 越出了远程工作区')
    error.code = 'bad-argument'
    throw error
  }
  return {
    ...info,
    remoteRoot: `${info.remoteRoot.replace(/\/+$/, '')}/${rel}`,
    mirrorRoot: ljoin(info.mirrorRoot, ...rel.split('/'))
  }
}

/** 在远程工作区里找仓库目录（相对 remoteRoot） */
export async function remoteFindRepos(info, maxDepth = 3) {
  const result = await remoteExec(
    info,
    `find ${q(info.remoteRoot)} -maxdepth ${maxDepth} -name .git -prune -print 2>/dev/null | head -30`,
    25000
  )
  const base = info.remoteRoot.replace(/\/+$/, '')
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((gitPath) => {
      const dir = gitPath.replace(/\/\.git$/, '')
      if (dir === base) return ''
      return dir.startsWith(`${base}/`) ? dir.slice(base.length + 1) : null
    })
    .filter((item) => item !== null)
}

/* ─────────────────────── 多仓库扫描（远端会话） ─────────────────────── */

const SCAN_MAX_REPOS = 50
/** find 的深度上限：仓库目录最远第 3 层，它的 .git 就在第 4 层 */
const SCAN_FIND_DEPTH = 4
/** 候选上限：find 命中再多也只规范化这么多个，免得 shell 循环把预算吃光 */
const SCAN_MAX_CANDIDATES = 200
const SCAN_BUDGET_MS = 10000
/** 远端比本地多一跳 SSH（建连 + 传输），预算之外再留 5s；扫描本身仍按 10s 计 */
const SCAN_TIMEOUT_MS = SCAN_BUDGET_MS + 5000
/** 与 lib/host/git.js 的 SCAN_SKIP 同一套：这些重目录不下探（.git 另由 -prune 处理） */
const SCAN_SKIP = ['node_modules', 'vendor', 'dist', 'build', '.cache', 'target']

/** 扫描失败落一条诊断（`dsh web` 没有 console，看日志文件是唯一途径）；写不进去也不影响返回值 */
function logScanFailure(detail) {
  try {
    appendFileSync(
      ljoin(homedir(), '.dsh', 'code-space-remote.log'),
      `${new Date().toISOString()} git/repos 远端扫描失败：${detail}\n`
    )
  } catch {
    /* 日志文件不可写：返回空列表就够了，不能让请求 500 */
  }
}

/** 远端根规范化：去掉尾部斜杠（'/' 本身保留） */
function normalizeRemoteBase(root) {
  const normalized = rpathNormalize(root)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

/** 仓库物理路径 → 相对基根的 gitDir（顶层为 ''）；在基根之外返回 null */
function gitDirOf(base, top) {
  if (top === base) return ''
  const prefix = base === '/' ? '/' : `${base}/`
  return top.startsWith(prefix) ? top.slice(prefix.length) : null
}

/**
 * 一次 SSH 里做完「找候选 + 规范化」：
 *   - `-prune -print` 一次遍历同时剪掉重目录与 .git，且不跟符号链接（find 默认行为）
 *   - `-name .git` 目录/文件都算（worktree、submodule 的 .git 是文件）
 *   - 每个候选跑一次 `rev-parse --show-toplevel`（带 safe.directory=*，与只读命令一致），
 *     拿回来的路径已经是物理路径，所以直接用它做去重键
 *   - 第一行回 `@@base <pwd -P>`：git 的 --show-toplevel 会解开符号链接（服务器上 /home/u → /data/u
 *     很常见），而 remoteRoot 可能正是符号链接形式；有了物理基根才能把物理路径映射回 gitDir
 *   - 预算用 `date +%s` 在循环里自己判（不依赖 `timeout`：macOS 的 sh 没有它），超时就打
 *     `@@budget` 再收手 —— 这样已经拿到的仓库不丢，只把 truncated 置真
 */
function scanCommand(base) {
  const skip = SCAN_SKIP.map((name) => `-name ${q(name)}`).join(' -o ')
  const safe = READONLY_SAFE.map(q).join(' ')
  const budget = Math.round(SCAN_BUDGET_MS / 1000)
  // 注意：while 的循环体不能和管道混在一次 join(' | ') 里（`do | dir=...` 是语法错误），
  // 所以整条命令按行拼，只有 find|grep|head 这一段是管道
  return [
    `cd ${q(base)} || exit 3`,
    `printf '@@base %s\\n' "$(pwd -P)"`,
    `deadline=$(( $(date +%s) + ${budget} ))`,
    `find . -maxdepth ${SCAN_FIND_DEPTH} \\( ${skip} -o -name .git \\) -prune -print 2>/dev/null | grep -E '/\\.git$' | head -n ${SCAN_MAX_CANDIDATES} | while IFS= read -r candidate; do`,
    'if [ "$(date +%s)" -ge "$deadline" ]; then printf \'@@budget\\n\'; break; fi',
    'dir=${candidate%/.git}',
    `top=$(git ${safe} -C "$dir" rev-parse --show-toplevel 2>/dev/null) || continue`,
    'if [ -n "$top" ]; then printf \'%s\\n\' "$top"; fi',
    'done'
  ].join('\n')
}

/**
 * 远端工作区的多仓库扫描，返回坐标与本地同构的仓库清单。
 *
 * 与本地 scanRepos 的差异只有坐标：远端所有 git 接口按「相对 remoteRoot 的 gitDir」寻址，
 * 所以每条都带 gitDir（顶层仓库为 ''），root 只作展示用的远端绝对路径。
 *
 * 失败（SSH 断/超时/命令非零退出）一律退化成空清单并记日志：整个请求不能 500，
 * 客户端收到空清单会退回单仓库（git/candidates + git/status）。
 *
 * @param {object} info 远端视图（remote-fs.js 的 remoteInfo/rebaseRemote 返回值，需要 remoteRoot）
 * @returns {Promise<{ repos: Array<{ root: string, name: string, gitDir: string }>, truncated: boolean }>}
 */
export async function remoteScanRepos(info) {
  const base = info && typeof info.remoteRoot === 'string' ? normalizeRemoteBase(info.remoteRoot) : ''
  if (!base) {
    logScanFailure('没有 remoteRoot')
    return { repos: [], truncated: false }
  }

  let result
  try {
    result = await remoteExec(info, scanCommand(base), SCAN_TIMEOUT_MS)
  } catch (error) {
    logScanFailure(`SSH 执行失败：${(error && error.message) || error}`)
    return { repos: [], truncated: false }
  }
  if (result.code !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().split('\n')[0]
    logScanFailure(`扫描命令退出码 ${result.code}${detail ? `：${detail.slice(0, 300)}` : ''}`)
    return { repos: [], truncated: false }
  }

  const lines = String(result.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  // 物理基根没回来（远端 sh 太老/被垫掉）就退回逻辑基根：常见情况下两者一致
  const marker = lines.length > 0 && lines[0].startsWith('@@base ') ? lines.shift().slice('@@base '.length).trim() : ''
  const physicalBase = marker ? normalizeRemoteBase(marker) : base
  // 远端自己报的「预算用完」：已经拿到的仓库照样返回，只是标 truncated
  const budgetHit = lines.includes('@@budget')
  const candidates = lines.filter((line) => line !== '@@budget')

  const repos = []
  const seen = new Set()
  let truncated = budgetHit || candidates.length >= SCAN_MAX_CANDIDATES
  for (const top of candidates) {
    const gitDir = gitDirOf(physicalBase, top)
    // 仓库根不在工作区内（例如 remoteRoot 只是个仓库里的子目录）：远端坐标表达不了，跳过
    if (gitDir === null) continue
    if (seen.has(top)) continue
    seen.add(top)
    // root 用「逻辑基根 + gitDir」拼：客户端只拿它展示，寻址一律靠 gitDir，
    // 所以这里保持 remoteRoot 的原样写法（符号链接形式），与 listDir 给的路径同一坐标
    const root = gitDir ? `${base}/${gitDir}`.replace(/\/{2,}/g, '/') : base
    repos.push({ root, name: rpathBasename(root) || root, gitDir })
    if (repos.length >= SCAN_MAX_REPOS) {
      truncated = true
      break
    }
  }
  return { repos, truncated }
}


function q(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/**
 * 跑一次远端 git。
 * @param {object} info 远端视图（remote-fs.js 的 remoteInfo/rebaseRemote 返回值）
 * @param {string[]} args git 参数
 * @param {number} [timeout] 毫秒
 * @param {{ safe?: boolean }} [options] safe 只给只读操作：带上 safe.directory=*
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function runRaw(info, args, timeout = GIT_TIMEOUT, options = {}) {
  const prefix = options.safe === true ? READONLY_SAFE : []
  // 逐段 shell 引用：safe.directory=* 里的 * 留着不引会被远端 shell 当 glob
  const command = ['git', ...prefix.map(q), '-C', q(info.remoteRoot), ...args.map(q)].join(' ')
  return remoteExec(info, command, timeout)
}

async function gitOrThrow(info, args, options = {}) {
  const result = await runRaw(info, args, GIT_TIMEOUT, options)
  if (result.code !== 0) {
    const message = (result.stderr || result.stdout || '').trim().split('\n')[0] || 'git 执行失败'
    throw Object.assign(new Error(message), { code: 'git' })
  }
  return result.stdout
}

/** 仓库根（远端绝对路径）；不在仓库里返回 null */
async function repoRootRemote(info) {
  const result = await runRaw(info, ['rev-parse', '--show-toplevel'], GIT_TIMEOUT, { safe: true })
  if (result.code !== 0) return null
  const root = result.stdout.trim()
  return root || null
}

async function requireRepo(info) {
  const root = await repoRootRemote(info)
  if (!root) throw Object.assign(new Error('当前远程工作区不是 Git 仓库'), { code: 'no-repo' })
  return root
}

function parsePorcelain(out) {
  const parts = out.split('\0')
  const items = []
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index]
    if (!entry || entry.length < 4) continue
    const indexStatus = entry[0]
    const worktreeStatus = entry[1]
    const filePath = entry.slice(3)
    let from
    if (indexStatus === 'R' || indexStatus === 'C') {
      from = parts[index + 1]
      index += 1
    }
    const staged = indexStatus !== ' ' && indexStatus !== '?'
    const code =
      indexStatus === '?' && worktreeStatus === '?'
        ? 'U'
        : indexStatus !== ' '
          ? indexStatus
          : worktreeStatus
    items.push({ path: filePath, from, code, staged })
  }
  return items
}

function toLocalPath(info, relPath) {
  return relPath ? ljoin(info.mirrorRoot, ...relPath.split('/')) : info.mirrorRoot
}

export async function remoteStatus(info) {
  const root = await requireRepo(info)
  // 刚 git init 的仓库没有 HEAD 提交，rev-parse 会退非零；与本地 status 一致地退成 'HEAD'，
  // 否则多仓库清单里只要有一个空仓库，它的 git/status 整条就 500
  let branch = 'HEAD'
  try {
    branch = (await gitOrThrow(info, ['rev-parse', '--abbrev-ref', 'HEAD'], { safe: true })).trim() || 'HEAD'
  } catch {
    /* 空仓库没有 HEAD：保持默认 */
  }
  // porcelain 里的路径相对仓库根；remoteRoot 可能只是仓库里的一个子目录
  const prefix = (await gitOrThrow(info, ['rev-parse', '--show-prefix'], { safe: true })).trim()
  let ahead = 0
  let behind = 0
  try {
    const counts = (await gitOrThrow(info, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], { safe: true })).trim()
    const [left, right] = counts.split(/\s+/).map((value) => Number(value) || 0)
    ahead = left
    behind = right
  } catch {
    /* 没有上游分支：保持 0/0 */
  }
  const out = await gitOrThrow(info, ['status', '--porcelain', '-z'], { safe: true })
  const changes = []
  for (const item of parsePorcelain(out)) {
    const rel = prefix ? (item.path.startsWith(prefix) ? item.path.slice(prefix.length) : null) : item.path
    if (rel === null) continue
    // rename/copy 的原路径同样是仓库根相对，按同一前缀剥；剥不出来就不带 from
    const from = prefix ? (item.from && item.from.startsWith(prefix) ? item.from.slice(prefix.length) : undefined) : item.from
    changes.push({
      path: rel,
      absPath: toLocalPath(info, rel),
      code: item.code,
      staged: item.staged,
      from
    })
  }
  return { root: info.mirrorRoot, repoRoot: root, branch, ahead, behind, changes: changes.slice(0, 2000) }
}

export async function remoteLog(info, limit = 20) {
  const count = Math.min(Math.max(Number(limit) || 20, 1), 100)
  const out = await gitOrThrow(
    info,
    ['log', `-${count}`, '--topo-order', '--pretty=format:%H%x09%h%x09%an%x09%ar%x09%s%x09%P%x09%D'],
    { safe: true }
  )
  const commits = out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [full, hash, author, when, subject, parents, refs] = line.split('\t')
      return { hash, author, when, subject, refs: refs ?? '', full, parents: (parents ?? '').split(' ').filter(Boolean) }
    })
  return { root: info.mirrorRoot, commits }
}

/** HEAD 里的文件内容（相对当前目录，`HEAD:./path`） */
export async function remoteHeadContent(info, localPath) {
  const remotePath = info.toRemote(localPath)
  const rel = rpathRelative(info.remoteRoot, remotePath)
  if (!rel || rel.startsWith('..')) {
    return { root: info.mirrorRoot, rel: '', text: '', exists: false }
  }
  try {
    const text = await gitOrThrow(info, ['show', `HEAD:./${rel}`], { safe: true })
    return { root: info.mirrorRoot, rel, text, exists: true }
  } catch {
    return { root: info.mirrorRoot, rel, text: '', exists: false }
  }
}

function rels(info, paths) {
  return (Array.isArray(paths) ? paths : [])
    .filter((item) => typeof item === 'string' && item)
    .map((item) => {
      const remotePath = info.toRemote(item)
      return rpathRelative(info.remoteRoot, remotePath)
    })
    .filter((rel) => rel && !rel.startsWith('..'))
    .slice(0, 500)
}

export async function remoteStage(info, paths) {
  const list = rels(info, paths)
  if (list.length === 0) return { staged: 0 }
  await gitOrThrow(info, ['add', '--', ...list])
  return { staged: list.length }
}

export async function remoteUnstage(info, paths) {
  const list = rels(info, paths)
  if (list.length === 0) return { unstaged: 0 }
  try {
    await gitOrThrow(info, ['restore', '--staged', '--', ...list])
  } catch {
    await gitOrThrow(info, ['reset', 'HEAD', '--', ...list])
  }
  return { unstaged: list.length }
}

export async function remoteStageAll(info) {
  await requireRepo(info)
  await gitOrThrow(info, ['add', '-A'])
  return { ok: true }
}

export async function remoteUnstageAll(info) {
  await requireRepo(info)
  try {
    await gitOrThrow(info, ['restore', '--staged', '.'])
  } catch {
    await gitOrThrow(info, ['reset', 'HEAD', '.'])
  }
  return { ok: true }
}

export async function remoteCommit(info, message) {
  const text = typeof message === 'string' ? message.trim() : ''
  if (!text) throw Object.assign(new Error('提交信息不能为空'), { code: 'bad-argument' })
  if (text.length > 5000) throw Object.assign(new Error('提交信息过长'), { code: 'bad-argument' })
  const out = await gitOrThrow(info, ['commit', '-m', text])
  return { output: out.trim().split('\n')[0] || '已提交' }
}

export async function remoteCommitInfo(info, hash) {
  const safeHash = typeof hash === 'string' ? hash.trim() : ''
  if (!/^[0-9a-f]{4,64}$/i.test(safeHash)) {
    throw Object.assign(new Error('提交号不合法'), { code: 'bad-argument' })
  }
  const out = await gitOrThrow(
    info,
    ['show', '--name-status', '--no-renames', '--pretty=format:%h%x1f%an%x1f%ar%x1f%s%x1f%D', safeHash],
    { safe: true }
  )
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

export async function remoteCommitFile(info, hash, filePath) {
  const safeHash = typeof hash === 'string' ? hash.trim() : ''
  if (!/^[0-9a-f]{4,64}$/i.test(safeHash)) {
    throw Object.assign(new Error('提交号不合法'), { code: 'bad-argument' })
  }
  const rel = String(filePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!rel || rel.split('/').includes('..')) throw Object.assign(new Error('路径不合法'), { code: 'bad-argument' })
  const read = async (rev) => {
    try {
      return await gitOrThrow(info, ['show', `${rev}:${rel}`], { safe: true })
    } catch {
      return ''
    }
  }
  return { left: await read(`${safeHash}^`), right: await read(safeHash), rel }
}

export async function remotePull(info) {
  const out = await gitOrThrow(info, ['pull', '--ff-only'])
  return { output: out.trim().split('\n').slice(-1)[0] || '已拉取' }
}

export async function remoteFetch(info) {
  const out = await gitOrThrow(info, ['fetch', '--all', '--prune'])
  return { output: out.trim().split('\n').slice(-1)[0] || '已获取远端' }
}

export async function remotePush(info) {
  const branch = (await gitOrThrow(info, ['rev-parse', '--abbrev-ref', 'HEAD'], { safe: true })).trim()
  if (!branch || branch === 'HEAD') {
    throw Object.assign(new Error('当前处于游离 HEAD，无法推送；先切到一个分支'), { code: 'git' })
  }
  const first = await runRaw(info, ['push'])
  if (first.code === 0) return { output: first.stdout.trim().split('\n').slice(-1)[0] || '已推送' }
  const message = (first.stderr || first.stdout || '').trim()
  if (!/no configured push destination|no upstream branch|has no upstream|set-upstream/i.test(message)) {
    throw Object.assign(new Error(message.split('\n')[0] || '推送失败'), { code: 'git' })
  }
  try {
    const published = await gitOrThrow(info, ['push', '-u', 'origin', branch])
    return { output: published.trim().split('\n').slice(-1)[0] || `已发布分支 ${branch}` }
  } catch (error) {
    throw Object.assign(new Error(`推送失败：${error.message}`), { code: 'git' })
  }
}

export async function remoteDiscard(info, paths = [], untracked = []) {
  const list = rels(info, paths)
  if (list.length > 0) await gitOrThrow(info, ['checkout', '--', ...list])
  let removed = 0
  for (const rel of Array.isArray(untracked) ? untracked.slice(0, 500) : []) {
    if (typeof rel !== 'string' || !rel || rel.startsWith('..')) continue
    // 远端路径必须用 / 拼接（Windows 的 ljoin 会给出反斜杠，rm 找不到文件）
    const remotePath = `${info.remoteRoot.replace(/\/+$/, '')}/${rel.replace(/^\/+/, '')}`
    const result = await remoteExec(info, `rm -f -- ${q(remotePath)}`)
    if (result.code === 0) removed += 1
  }
  return { restored: list.length, removed }
}


function assertRemoteRef(value) {
  const ref = String(value ?? '').trim()
  if (!/^[0-9a-f]{4,64}$/i.test(ref)) {
    throw Object.assign(new Error('提交号不合法'), { code: 'bad-argument' })
  }
  return ref
}

function assertRemoteBranch(value) {
  const name = String(value ?? '').trim()
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(name) || name.startsWith('-') || name.includes('..')) {
    throw Object.assign(new Error('分支名不合法'), { code: 'bad-argument' })
  }
  return name
}

export async function remoteCheckoutRef(info, ref) {
  const out = await gitOrThrow(info, ['checkout', '--detach', assertRemoteRef(ref)])
  return { output: out.trim().split('\n').slice(-1)[0] || '已检出' }
}

export async function remoteCreateBranch(info, name, ref) {
  const branch = assertRemoteBranch(name)
  const out = await gitOrThrow(info, ['branch', branch, assertRemoteRef(ref)])
  return { output: out.trim() || `已创建分支 ${branch}` }
}

export async function remoteRevertCommit(info, ref) {
  const out = await gitOrThrow(info, ['revert', '--no-edit', assertRemoteRef(ref)])
  return { output: out.trim().split('\n').slice(-1)[0] || '已撤销提交' }
}
