/**
 * 源代码管理面板的纯逻辑：错误文案、根标签、5 秒轮询的仓库集合。
 *
 * 单独放在这里（而不是放进 `SourceControl.tsx`）是为了能被自测脚本直接 import —— 组件文件带着
 * React 依赖，Node 里跑不起来。
 */

import type { GitRepo, RepoStatus } from './git'

/** 面板轮询间隔 */
export const POLL_INTERVAL_MS = 5000
/** 折叠着的仓库每轮最多探测几个（按轮转切片，保证每个迟早轮到） */
export const POLL_COLLAPSED_PER_TICK = 5

/** 扫描被截断时的说明：**真正扫到**的仓库数为 0 时是失败/超时，否则才是「太多」 */
export function scanNote(discovered: number, truncated: boolean): string | null {
  if (!truncated) return null
  return discovered === 0
    ? '没有扫到仓库：扫描失败或超时，可以重试，或直接钉住仓库目录。'
    : '扫描没跑完（超时或仓库太多），只返回了一部分；可以钉住关心的仓库。'
}

/** 错误/占位块的标题：按宿主的 code 说真话，绝不把所有失败都叫「不是 Git 仓库」 */
export function statusTitle(status: RepoStatus, remote: boolean): string {
  switch (status.code) {
    case 'git-dubious-ownership':
      return 'Git 拒绝访问这个仓库（所有权校验未通过）'
    case 'git-missing':
      return '找不到 Git 可执行文件'
    case 'git-failed':
      return 'Git 命令执行失败'
    case 'outside':
      return '这个仓库不在工作区内'
    case 'bad-argument':
      return 'Git 请求的参数不合法'
    case 'bad-root':
      return '这个目录打不开'
    case 'no-repo':
      return remote ? '当前远程目录不是 Git 仓库' : '当前目录不是 Git 仓库'
    default:
      return 'Git 状态读取失败'
  }
}

/** 标题下面那句「怎么办」；`outside` / `bad-argument` 是宿主现在真的会发的 code */
export function statusHint(status: RepoStatus, remote: boolean): string {
  switch (status.code) {
    case 'git-dubious-ownership':
      return '按上面提示把仓库目录加进 safe.directory 后重试（那是宿主与仓库目录的所有权不一致，不是路径写错）。'
    case 'git-missing':
      return '宿主进程需要能执行 git：装好 Git（或让 PATH 里能找到它）后再刷新。'
    case 'git-failed':
      return '可以钉住另一个目录再试；详细报错见宿主日志。'
    case 'outside':
      return remote
        ? '宿主只允许在远程工作区里执行 Git：把钉子改成工作区里的目录（相对路径或服务器上工作区内的绝对路径）。'
        : '宿主只允许在工作区内执行 Git：把钉子改成工作区里的目录。'
    case 'bad-argument':
      return '宿主拒绝了这次请求：检查仓库路径（远端只接受工作区内路径，不能含 ..）、分支名或提交号是不是写错了。'
    case 'bad-root':
      return '目录可能被删除或改过名，重新钉住一次即可。'
    case 'no-repo':
      return remote
        ? '把工作区指到仓库根目录，或钉住服务器上某个子目录作为仓库。'
        : '可以钉住工作区里某个子目录作为仓库，或把工作区切到仓库根目录。'
    default:
      return '宿主没有给出可读的错误：可能是宿主接口没起好，或代理层出错了。'
  }
}

/**
 * 单仓库模式下分支条上的根标签。
 *
 * 远端没有服务器绝对路径（钉住但扫描没给）时只能显示工作区内路径：用与 `repoTooltip` 一致的
 * 「工作区内路径：…」措辞，不能拼成 `/api` 这种看起来像绝对路径的样子。
 *
 * @param repo 主仓库；没有时返回 `fallback`
 * @param remote 是否远端工作区
 * @param fallback 本地模式下的兜底（状态里的仓库根）
 */
export function rootLabelFor(repo: GitRepo | null, remote: boolean, fallback: string | null): string {
  if (!repo) return fallback ?? ''
  if (!remote) return repo.root
  if (repo.root) return repo.root
  return repo.gitDir ? `工作区内路径：${repo.gitDir}` : ''
}

/** 一轮轮询的输入 */
export type PollInput = {
  repos: GitRepo[]
  primaryKey: string | null
  /** 现在是否展开着（展开的仓库每次都要刷） */
  expanded: (repo: GitRepo) => boolean
  /** 上一轮结束时轮转到的位置 */
  cursor: number
}

/**
 * 一轮轮询要刷新的仓库：主仓库 + 所有展开的仓库 + 折叠仓库的轮转切片。
 *
 * 主仓库必须每轮都在：Graph、状态栏、命令面板都挂在它上面。折叠着的按 `POLL_COLLAPSED_PER_TICK`
 * 轮转，几十个仓库也能在有限轮次内全覆盖 —— 不能按「有没有改动」决定探不探，否则首次全折叠时
 * 永远发现不了后出现的改动。
 */
export function pollTargets(input: PollInput): { keys: string[]; cursor: number } {
  const keys: string[] = []
  const push = (key: string) => {
    if (!keys.includes(key)) keys.push(key)
  }
  if (input.primaryKey !== null) push(input.primaryKey)
  const folded: string[] = []
  for (const repo of input.repos) {
    // 主仓库已经在集合里：再进轮转切片只会白占一个名额（它每轮都会探）
    if (repo.key === input.primaryKey) continue
    if (input.expanded(repo)) push(repo.key)
    else folded.push(repo.key)
  }
  if (folded.length <= POLL_COLLAPSED_PER_TICK) {
    for (const key of folded) push(key)
    return { keys, cursor: 0 }
  }
  const start = input.cursor % folded.length
  for (let index = 0; index < POLL_COLLAPSED_PER_TICK; index += 1) push(folded[(start + index) % folded.length])
  return { keys, cursor: (start + POLL_COLLAPSED_PER_TICK) % folded.length }
}
