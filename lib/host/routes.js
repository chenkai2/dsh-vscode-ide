/**
 * 路由装配：/dsh-vscode-ide/*
 *
 *   GET  /dsh-vscode-ide/health        宿主存活 + 运行信息（探针用）
 *   GET  /dsh-vscode-ide/assets/*      静态资源（探针 worker；Phase 1 起放 Monaco）
 *   POST /dsh-vscode-ide/api/info      { sessionId } → 版本与工作目录
 *   GET  /dsh-vscode-ide/api/roots     ?sessionId=&root= → 解析基准（方便直接用 URL 打开）
 *   POST /dsh-vscode-ide/api/roots     { sessionId, root? } → { cwd, source, sessionCwd, remote, remoteRoot }
 *   POST /dsh-vscode-ide/api/list      { sessionId, root?, path }
 *   POST /dsh-vscode-ide/api/read      { sessionId, root?, path }
 *   POST /dsh-vscode-ide/api/stat      { sessionId, root?, path }
 *   POST /dsh-vscode-ide/api/write     { sessionId, root?, path, text, bom? }
 *   POST /dsh-vscode-ide/api/git/repos { sessionId, root? } → { repos: [{ root, name, gitDir? }], truncated, remote }
 *
 * 除 info / probe / theme / icons / term 的 write|resize|close 外，每个 api/* 都可带 `root`
 * 指定解析基准（客户端打开的 Folder）；不带就回落会话 cwd。root 只校验绝对路径/存在/是目录，
 * 不做白名单，见 docs/adr/0001-client-supplied-root.md。不需要基准的接口在闸口之前返回，
 * 根坏掉时它们仍然可用（终端必须能关）。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { fail, ok, readJson, sendJson } from './http.js'
import { guard } from './security.js'
import { importIconTheme, importTheme } from './custom-assets.js'
import { replaceContent, searchContent } from './search.js'
import { createEntry, listDir, moveEntry, readText, removeEntry, renameEntry, revealEntry, resolveRequestRoot, searchFiles, statPath, workspaceCwd, writeText } from './fsapi.js'
import { listDir as remoteList, rebaseRemote, readText as remoteRead, searchContent as remoteSearchContent, searchFiles as remoteSearch, statPath as remoteStat, writeText as remoteWrite } from './remote-fs.js'
import {
  commit as gitCommit,
  commitFile as gitCommitFile,
  commitInfo as gitCommitInfo,
  checkoutRef as gitCheckout,
  createBranch as gitCreateBranch,
  fetchRemote as gitFetch,
  findRepos,
  pull as gitPull,
  revertCommit as gitRevert,
  discard as gitDiscard,
  headContent,
  log as gitLog,
  push as gitPush,
  scanRepos,
  stage as gitStage,
  stageAll as gitStageAll,
  status as gitStatus,
  unstage as gitUnstage,
  unstageAll as gitUnstageAll
} from './git.js'
import { attachStream, closeSession, openLocal, openSession, remoteMetaForCwd, resizeSession, writeSession } from './terminal.js'
import {
  remoteCommit,
  remoteCommitFile,
  remoteCommitInfo,
  remoteCheckoutRef,
  remoteCreateBranch,
  remoteFetch,
  remoteFindRepos,
  remotePull,
  remoteRevertCommit,
  remoteScanRepos,
  withGitDir,
  remoteDiscard,
  remoteHeadContent,
  remoteLog,
  remotePush,
  remoteStage,
  remoteStageAll,
  remoteStatus,
  remoteUnstage,
  remoteUnstageAll
} from './remote-git.js'
import { serveAsset } from './static.js'

export const PREFIX = '/dsh-vscode-ide'

/** 工作区内的 Git 目录（相对路径 → 绝对路径，越界拒绝） */
function localGitCwd(root, gitDir) {
  if (typeof gitDir !== 'string' || !gitDir.trim()) return root
  const target = resolve(root, gitDir.trim())
  const rel = relative(root, target)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Git 目录必须位于工作区内')
  return target
}

export function registerRoutes(ctx, meta) {
  const here = dirname(fileURLToPath(import.meta.url)) // <pkg>/lib/host
  const vendorDir = join(here, '..', '..', 'vendor')

  const handler = async (req, res) => {
    try {
      if (!guard(req, res, fail)) return

      const url = new URL(req.url || '/', 'http://dsv.local')
      const pathname = url.pathname

      if (pathname === PREFIX || `${pathname}/` === `${PREFIX}/`) {
        return ok(res, { ...meta, alive: true })
      }
      if (!pathname.startsWith(PREFIX + '/')) {
        return fail(res, 'not-found', 'unknown route', 404)
      }

      const rest = pathname.slice(PREFIX.length + 1)

      if (rest === 'health' || rest === 'ping') {
        return ok(res, {
          ...meta,
          alive: true,
          pid: process.pid,
          node: process.version,
          platform: process.platform,
          cwd: process.cwd(),
          uptime: Math.round(process.uptime())
        })
      }

      if (rest.startsWith('assets/')) {
        return serveAsset(req, res, vendorDir, rest.slice('assets/'.length), fail)
      }

      // 终端输出流（NDJSON）：必须走 GET + 长连接，不能套 readJson
      if (rest === 'term/stream') {
        if (req.method !== 'GET') return fail(res, 'method', 'GET only', 405)
        const id = url.searchParams.get('id') || ''
        if (!attachStream(id, req, res)) return fail(res, 'not-found', 'terminal session not found', 404)
        return
      }

      if (rest.startsWith('api/')) {
        // 只有 roots 支持 GET：它没有副作用，方便直接用 URL 打开某个 Folder
        if (req.method === 'GET' && rest === 'api/roots') {
          return await handleApi(ctx, 'roots', Object.fromEntries(url.searchParams), res, meta)
        }
        if (req.method !== 'POST') return fail(res, 'method', 'POST only', 405)
        const payload = await readJson(req)
        return await handleApi(ctx, rest.slice(4), payload, res, meta)
      }

      return fail(res, 'not-found', 'unknown route: ' + rest, 404)
    } catch (error) {
      const code = (error && error.code) || 'internal'
      const message = (error && error.message) || String(error)
      if (code === 'bad-root') {
        return sendJson(res, 400, {
          ok: false,
          error: { code, reason: (error && error.reason) || 'enoent', root: (error && error.root) ?? null, message }
        })
      }
      // bad-argument 是调用方传参不合法（越界的 gitDir、非法 ref/分支名、空提交信息……），
      // 属于 4xx；报 500 会让客户端把它当成宿主故障，也让日志里混进假告警。
      const status =
        code === 'outside'
          ? 403
          : code === 'no-workspace'
            ? 409
            : code === 'too-large'
              ? 413
              : code === 'bad-argument'
                ? 400
                : 500
      if (status === 500 && ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`[dsh-vscode-ide] ${code}: ${message}`)
      }
      return fail(res, code, message, status)
    }
  }

  return ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler })
}

async function handleApi(ctx, method, payload, res, meta) {
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''

  if (method === 'info') {
    // info 只回答「宿主活着吗 + 版本 + 会话工作区」：不解析请求的 root，
    // 否则一个链接失效的目录会让探针里的 host.api.info 变红
    return ok(res, { ...meta, sessionId: sessionId || null, cwd: workspaceCwd(ctx, sessionId) })
  }

  // 探针结果落盘：省去复制粘贴，出问题时直接把路径给维护者
  if (method === 'probe') {
    if (!payload.result || typeof payload.result !== 'object') {
      return fail(res, 'bad-argument', 'result is required', 400)
    }
    const dir = join(tmpdir(), 'dsv-probe')
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = join(dir, `probe-${stamp}.json`)
    await writeFile(file, JSON.stringify(payload.result, null, 2), 'utf8')
    return ok(res, { path: file })
  }

  // 主题 / 图标导入：与解析基准无关，必须在 resolveRequestRoot 检查之前处理
  if (method === 'theme/import') return ok(res, await importTheme(payload.path))
  if (method === 'icons/import') return ok(res, await importIconTheme(payload.path))

  // 终端控制的三个接口不需要解析基准，也必须在闸口之前：
  // 根坏掉（被删/远端抖一下）时终端仍要能输入、能关，不能一起 400 bad-root
  if (method === 'term/write') {
    if (typeof payload.id !== 'string' || typeof payload.data !== 'string') {
      return fail(res, 'bad-argument', 'id and data are required', 400)
    }
    return ok(res, { written: writeSession(payload.id, payload.data) })
  }
  if (method === 'term/resize') return ok(res, { resized: resizeSession(payload.id, payload.cols, payload.rows) })
  if (method === 'term/close') return ok(res, { closed: closeSession(payload.id) })

  // 解析基准：请求带的 root 优先，否则回落会话 cwd；两样都没有才是「没有工作区」
  const { root, source, sessionCwd, remote: sessionRemote } = await resolveRequestRoot(ctx, sessionId, payload)
  if (!root) {
    return fail(res, 'no-workspace', '当前会话没有工作区：请先在 DSH 里打开一个会话', 409)
  }

  // 远程工作区：文件域全部走 SFTP（会话 cwd 是本地镜像，但真正的文件在服务器上）。
  // 只有 root 真的指向另一个目录才挪远端基准：root 与会话 cwd 相同时保持原行为
  // （远端搜索/仓库发现一直按工作区根，而不是会话 cwd 所在的子目录）。
  const moved = source === 'request' && sessionCwd !== root
  const remote = sessionRemote ? (moved ? rebaseRemote(sessionRemote, root) : sessionRemote) : null
  const files = remote
    ? {
        list: (path) => remoteList(remote, path),
        read: (path) => remoteRead(remote, path),
        stat: (path) => remoteStat(remote, path),
        write: (path, text, options) => remoteWrite(remote, path, text, options),
        search: (options) => remoteSearch(remote, options)
      }
    : {
        list: (path) => listDir(root, path),
        read: (path) => readText(root, path),
        stat: (path) => statPath(root, path),
        write: (path, text, options) => writeText(root, path, text, options),
        search: (options) => searchFiles(root, options)
      }

  switch (method) {
    case 'roots':
      return ok(res, {
        ...meta,
        cwd: root,
        source,
        sessionCwd,
        remote: Boolean(remote),
        remoteRoot: remote ? remote.remoteRoot : null
      })
    case 'search':
      return ok(res, await files.search(payload))
    case 'search/content': {
      if (remote) return ok(res, await remoteSearchContent(remote, payload))
      return ok(res, await searchContent(root, payload))
    }
    case 'replace/content': {
      if (remote) return fail(res, 'remote-unsupported', '远程工作区暂不支持内容替换', 409)
      return ok(res, await replaceContent(root, payload))
    }
    case 'list':
      return ok(res, await files.list(payload.path))
    case 'read':
      return ok(res, await files.read(payload.path))
    case 'stat':
      return ok(res, await files.stat(payload.path))
    case 'write': {
      if (typeof payload.text !== 'string') return fail(res, 'bad-argument', 'text is required', 400)
      return ok(res, await files.write(payload.path, payload.text, { bom: payload.bom === true }))
    }
    case 'fs/create':
      if (remote) return fail(res, 'remote-unsupported', '远程工作区暂不支持新建文件', 409)
      return ok(res, await createEntry(root, payload.path, payload.dir === true))
    case 'fs/delete':
      if (remote) return fail(res, 'remote-unsupported', '远程工作区暂不支持删除', 409)
      return ok(res, await removeEntry(root, payload.path))
    case 'fs/rename':
      if (remote) return fail(res, 'remote-unsupported', '远程工作区暂不支持重命名', 409)
      return ok(res, await renameEntry(root, payload.path, payload.name))
    case 'fs/move':
      if (remote) return fail(res, 'remote-unsupported', '远程工作区暂不支持移动文件', 409)
      return ok(res, await moveEntry(root, payload.from, payload.toDir))
    case 'fs/reveal':
      if (remote) return fail(res, 'remote-unsupported', '远程工作区无法在本地资源管理器中定位', 409)
      return ok(res, await revealEntry(root, payload.path))
    case 'theme/import':
      return ok(res, await importTheme(payload.path))
    case 'icons/import':
      return ok(res, await importIconTheme(payload.path))
    case 'git/status': {
      const gitDir = payload.gitDir
      if (remote) return ok(res, await remoteStatus(withGitDir(remote, gitDir)))
      const localCwd = localGitCwd(root, gitDir)
      const result = await gitStatus(localCwd)
      // 工作区只是仓库的一个子目录时，只保留工作区内的变更（否则会列出打不开的文件）
      result.changes = result.changes.filter((change) => {
        const rel = relative(root, change.absPath)
        return !rel.startsWith('..') && !isAbsolute(rel)
      })
      return ok(res, result)
    }
    case 'git/candidates': {
      const repos = remote ? await remoteFindRepos(remote) : await findRepos(root)
      return ok(res, { repos, remote: Boolean(remote) })
    }
    // 多仓库扫描：只列仓库位置（root/name），每个仓库的状态由前端并发调 git/status。
    // 远端多带一个 gitDir（相对 remoteRoot，顶层为 ''）：远端所有 git 接口按它寻址，
    // `repos[].root` **只用于展示**（服务器上的绝对路径），后续请求一律回传
    // `{ root: 工作区根, gitDir }`，不能把 repos[].root 当 root 用。
    // 也注意它**不等于** git/status 返回的 root：后者是本地镜像路径，
    // 服务器路径在 git/status 的 repoRoot 里。
    // 远端扫描失败（SSH 断/超时/命令失败）退化成带 truncated 的空或部分清单（不 500），
    // 客户端据此退回单仓库。
    case 'git/repos': {
      if (remote) return ok(res, { ...(await remoteScanRepos(remote)), remote: true })
      const scanned = await scanRepos(root)
      return ok(res, { ...scanned, remote: false })
    }
    case 'git/log': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remoteLog(withGitDir(remote, gitDir), payload.limit) : await gitLog(localCwd, payload.limit))
    }
    case 'git/head': {
      if (typeof payload.path !== 'string' || !payload.path) {
        return fail(res, 'bad-argument', 'path is required', 400)
      }
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(
        res,
        remote
          ? await remoteHeadContent(withGitDir(remote, gitDir), payload.path)
          : await headContent(localCwd, payload.path)
      )
    }
    case 'git/stage': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remoteStage(withGitDir(remote, gitDir), payload.paths) : await gitStage(localCwd, payload.paths))
    }
    case 'git/unstage': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(
        res,
        remote ? await remoteUnstage(withGitDir(remote, gitDir), payload.paths) : await gitUnstage(localCwd, payload.paths)
      )
    }
    case 'git/stageAll': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remoteStageAll(withGitDir(remote, gitDir)) : await gitStageAll(localCwd))
    }
    case 'git/unstageAll': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remoteUnstageAll(withGitDir(remote, gitDir)) : await gitUnstageAll(localCwd))
    }
    case 'git/commit': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(
        res,
        remote ? await remoteCommit(withGitDir(remote, gitDir), payload.message) : await gitCommit(localCwd, payload.message)
      )
    }
    case 'git/discard': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(
        res,
        remote
          ? await remoteDiscard(withGitDir(remote, gitDir), payload.paths ?? [], payload.untracked ?? [])
          : await gitDiscard(localCwd, payload.paths ?? [], payload.untracked ?? [])
      )
    }
    case 'git/commit-info': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(
        res,
        remote ? await remoteCommitInfo(withGitDir(remote, gitDir), payload.hash) : await gitCommitInfo(localCwd, payload.hash)
      )
    }
    case 'git/commit-file': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(
        res,
        remote
          ? await remoteCommitFile(withGitDir(remote, gitDir), payload.hash, payload.path)
          : await gitCommitFile(localCwd, payload.hash, payload.path)
      )
    }
    case 'git/checkout': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remoteCheckoutRef(withGitDir(remote, gitDir), payload.ref) : await gitCheckout(localCwd, payload.ref))
    }
    case 'git/branch': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(
        res,
        remote
          ? await remoteCreateBranch(withGitDir(remote, gitDir), payload.name, payload.ref)
          : await gitCreateBranch(localCwd, payload.name, payload.ref)
      )
    }
    case 'git/revert': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remoteRevertCommit(withGitDir(remote, gitDir), payload.ref) : await gitRevert(localCwd, payload.ref))
    }
    case 'git/pull': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remotePull(withGitDir(remote, gitDir)) : await gitPull(localCwd))
    }
    case 'git/fetch': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remoteFetch(withGitDir(remote, gitDir)) : await gitFetch(localCwd))
    }
    case 'git/push': {
      const gitDir = payload.gitDir
      const localCwd = remote ? null : localGitCwd(root, gitDir)
      return ok(res, remote ? await remotePush(withGitDir(remote, gitDir)) : await gitPush(localCwd))
    }
    case 'term/open':
      return ok(res, await openSession(root, { cols: payload.cols, rows: payload.rows, ssh: payload.ssh }))
    case 'ssh/info':
      // 当前会话若是远程工作区，返回它的连接参数，给「＋SSH」对话框预填
      return ok(res, (await remoteMetaForCwd(root)) ?? null)
    case 'local/open':
      return ok(res, await openLocal(root, { shell: payload.shell }))
    default:
      return fail(res, 'not-found', 'unknown api: ' + method, 404)
  }
}
