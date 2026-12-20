/**
 * 源代码管理面板（VS Code 风格）：一个工作区里的所有 Git 仓库分组显示。
 *
 *   ⎇ 找到 2 个仓库                          [↻] [⋯]
 *   ┌────────────────────────────────────────────────────┐
 *   │ ▾ api.shop.sc.weibo.com  ⎇ main  ↑1 ↓0      [3] [⤴] │
 *   │    提交信息（Ctrl+Enter 提交）                        │
 *   │    [     ✓ 提交 (1)     ][▾]                        │
 *   │    ▾ 已暂存的更改 (1)                         [ − ]  │
 *   │    ▾ 更改 (2)                                 [ ＋ ]  │
 *   │ ▸ shop.sc.weibo.com      ⎇ master            [0]    │
 *   └────────────────────────────────────────────────────┘
 *
 * 每个仓库各管各的：自己的提交信息、自己的提交按钮、自己的暂存/丢弃/对比。
 * 只有一个仓库且就是工作区根时退回单仓库布局（不加分组折叠层）。
 *
 * 右键单行：打开对比 / 暂存 / 放弃更改 / 复制路径。
 * 所有写操作都在宿主侧用固定参数的 git 命令完成（不经 shell）。
 */

import * as React from 'react'

import { h } from '../../h'
import { FileIcon } from '../explorer/FileIcon'
import { registry } from '../../kernel/registry'
import { api } from '../../kernel/transport'
import { git, normalizePath, repoTarget, type GitChange, type GitRepo, type RepoStatus } from './git'
import { gitRootDialog } from './rootDialog'

function dirOf(path: string): string {
  const at = path.lastIndexOf('/')
  return at === -1 ? '' : path.slice(0, at)
}

function baseOf(path: string): string {
  return path.split('/').pop() ?? path
}

/**
 * 仓库的定位文字：本地是绝对路径，远端是服务器上的绝对路径（扫描给的 `repos[].root`）。
 *
 * 钉住但扫描没给路径时退回工作区内的相对路径 —— 不能拿镜像形状的本地路径冒充远端路径。
 */
function repoTooltip(repo: GitRepo, remote: boolean): string {
  if (!remote) return repo.root
  if (repo.root) return `服务器路径：${repo.root}`
  return `工作区内路径：${repo.gitDir || '.'}（服务器绝对路径未知）`
}

/** 远端分组头上的副标题：服务器绝对路径（太长由 CSS 截断，完整路径在 title 里） */
function repoPathLabel(repo: GitRepo, remote: boolean): string {
  if (!remote) return ''
  return repo.root || (repo.gitDir || '')
}

function codeHint(code: string): string {
  if (code === 'M') return '已修改'
  if (code === 'A') return '已新增'
  if (code === 'D') return '已删除'
  if (code === 'R') return '已重命名'
  if (code === 'C') return '已复制'
  if (code === 'U') return '未跟踪'
  return code
}

type MenuState = { x: number; y: number; change: GitChange; staged: boolean; repoKey: string }

type Commit = {
  hash: string
  full?: string
  author: string
  when: string
  subject: string
  parents?: string[]
  refs: string
}

function refBadges(refs: string): Array<{ label: string; kind: 'branch' | 'remote' | 'tag' | 'ref' }> {
  return refs
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((raw) => {
      if (raw.startsWith('HEAD -> ')) return { label: raw.slice('HEAD -> '.length), kind: 'branch' as const }
      if (raw.startsWith('tag: ')) return { label: raw.slice(5), kind: 'tag' as const }
      if (/^[^/]+\//.test(raw)) return { label: raw, kind: 'remote' as const }
      return { label: raw, kind: 'ref' as const }
    })
}

type CommitDetail = {
  files: Array<{ status: string; path: string }>
  error?: string
}

function LaneTrack({ lanes, dot }: { lanes: LaneRow; dot: boolean }) {
  const width = lanes.count * 10 + 2
  return h(
    'div',
    { className: 'dsv-scm-lane-track', style: { width: `${width}px` } },
    lanes.occupied.map((active, index) =>
      active
        ? h('span', {
            key: `lane-${index}`,
            className: 'dsv-scm-lane',
            style: { left: `${index * 10 + 5}px`, background: LANE_COLORS[index % LANE_COLORS.length] }
          })
        : null
    ),
    lanes.links.length > 0
      ? h(
          'svg',
          {
            key: 'links',
            className: 'dsv-scm-lane-curves',
            width,
            height: '100%',
            viewBox: `0 0 ${width} 26`,
            preserveAspectRatio: 'none',
            'shape-rendering': 'geometricPrecision'
          },
          lanes.links.map((link, index) =>
            h('path', {
              key: `link-${index}`,
              d: `M ${link.from * 10 + 6} 13 Q ${link.from * 10 + 6} 26 ${link.to * 10 + 6} 26`,
              fill: 'none',
              stroke: LANE_COLORS[link.to % LANE_COLORS.length],
              'stroke-width': 2,
              'stroke-opacity': 0.75
            })
          )
        )
      : null,
    dot
      ? h('span', {
          key: 'dot',
          className: 'dsv-scm-dot',
          style: { left: `${lanes.dot * 10 + 2}px`, background: LANE_COLORS[lanes.dot % LANE_COLORS.length] }
        })
      : null
  )
}

const LANE_COLORS = ['#61afef', '#98c379', '#e5c07b', '#c678dd', '#56b6c2', '#e06c75']

type LaneRow = { dot: number; count: number; occupied: boolean[]; links: Array<{ from: number; to: number }> }

/** 简单的多车道布局：每个活跃分支一条竖线，提交落在自己的车道上 */
function buildLanes(commits: Commit[]): LaneRow[] {
  const lanes: Array<string | null> = []
  const rows: LaneRow[] = []
  for (const commit of commits) {
    // 关键：parents 是完整 hash（%P），提交列表里是短 hash（%h），
    // 必须用完整 hash 做车道匹配，否则线性历史会被误判成一条条新分支
    const key = commit.full ?? commit.hash
    const links: Array<{ from: number; to: number }> = []
    let lane = lanes.indexOf(key)
    if (lane < 0) {
      lane = lanes.findIndex((value) => value === null)
      if (lane < 0) {
        lane = lanes.length
        lanes.push(null)
      }
    }
    lanes[lane] = key
    const parents = (commit.parents ?? []).filter(Boolean)
    lanes[lane] = parents[0] ?? null
    for (const parent of parents.slice(1)) {
      if (lanes.includes(parent)) continue
      let slot = lanes.findIndex((value, index) => value === null && index !== lane)
      if (slot < 0) {
        slot = lanes.length
        lanes.push(null)
      }
      lanes[slot] = parent
      links.push({ from: lane, to: slot })
    }
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
    rows.push({ dot: lane, count: Math.max(1, lanes.length), occupied: lanes.map((value) => value !== null), links })
  }
  return rows
}

function GraphRow({
  commit,
  lanes,
  expanded,
  detail,
  busy,
  onToggle,
  onOpenFile,
  onHover,
  onLeave,
  onMenu
}: {
  commit: Commit
  lanes: LaneRow
  expanded: boolean
  detail?: CommitDetail
  busy: boolean
  onToggle: () => void
  onOpenFile: (path: string) => void
  onHover: (event: React.MouseEvent, commit: Commit) => void
  onLeave: () => void
  onMenu: (event: React.MouseEvent, commit: Commit) => void
}) {
  return h(
    'div',
    { className: 'dsv-scm-commit-item' },
    h(
      'div',
      {
        className: 'dsv-scm-graph-row',
        'data-active': expanded ? 'true' : 'false',
        onClick: onToggle,
        onMouseEnter: (event: React.MouseEvent) => onHover(event, commit),
        onContextMenu: (event: React.MouseEvent) => onMenu(event, commit),
        onMouseLeave: onLeave,
        title: '点击查看这次提交改了哪些文件'
      },
      h(LaneTrack, { lanes, dot: true }),
      h('span', { className: 'dsv-scm-graph-subject' }, commit.subject),
      h('span', { className: 'dsv-scm-graph-author' }, commit.author),
      refBadges(commit.refs).map((badge) =>
        h('span', { key: badge.label, className: 'dsv-scm-ref', 'data-kind': badge.kind }, badge.label)
      ),
      h('span', { className: 'dsv-scm-commit-toggle' }, expanded ? '▾' : '▸')
    ),
    expanded
      ? h(
          'div',
          { className: 'dsv-scm-commit-files' },
          h(LaneTrack, { lanes, dot: false }),
          busy
            ? h('div', { className: 'dsv-scm-hint' }, '读取提交内容…')
            : detail?.error
              ? h('div', { className: 'dsv-scm-hint' }, detail.error)
              : (detail?.files ?? []).length === 0
                ? h('div', { className: 'dsv-scm-hint' }, '这次提交没有文件变更（或尚未加载）')
                : detail!.files.map((file) =>
                    h(
                      'div',
                      {
                        key: file.path,
                        className: 'dsv-scm-commit-file',
                        onClick: (event: React.MouseEvent) => {
                          event.stopPropagation()
                          onOpenFile(file.path)
                        },
                        title: `${file.path}（点击查看这次提交的改动）`
                      },
                      h(FileIcon, { name: baseOf(file.path), dir: false, expanded: false }),
                      h('span', { className: 'dsv-scm-name' }, baseOf(file.path)),
                      h('span', { className: 'dsv-scm-dir' }, dirOf(file.path)),
                      h('span', { className: 'dsv-scm-spacer' }),
                      h('span', { className: 'dsv-scm-status', 'data-code': file.status }, file.status)
                    )
                  )
        )
      : null
  )
}

function Row({
  change,
  busy,
  staged,
  onOpen,
  onToggleStage,
  onMenu
}: {
  change: GitChange
  busy: boolean
  staged: boolean
  onOpen: () => void
  onToggleStage: () => void
  onMenu: (event: React.MouseEvent) => void
}) {
  return h(
    'div',
    {
      className: 'dsv-scm-row',
      title: `${change.path}\n${codeHint(change.code)}（右键更多操作）`,
      onClick: onOpen,
      onContextMenu: onMenu
    },
    h(FileIcon, { name: baseOf(change.path), dir: false, expanded: false }),
    h('span', { className: 'dsv-scm-name' }, baseOf(change.path)),
    h('span', { className: 'dsv-scm-dir' }, dirOf(change.path)),
    h('span', { className: 'dsv-scm-spacer' }),
    h('span', { className: 'dsv-scm-status', 'data-code': change.code }, change.code),
    h(
      'button',
      {
        className: 'dsv-scm-row-action',
        title: staged ? '取消暂存' : '暂存更改',
        disabled: busy,
        onClick: (event: React.MouseEvent) => {
          event.stopPropagation()
          onToggleStage()
        }
      },
      staged ? '−' : '＋'
    )
  )
}

function Section({
  title,
  count,
  collapsed,
  onToggle,
  actionTitle,
  actionLabel,
  onAction,
  disabled
}: {
  title: string
  count: number
  collapsed: boolean
  onToggle: () => void
  actionTitle: string
  actionLabel: string
  onAction: () => void
  disabled: boolean
}) {
  return h(
    'div',
    { className: 'dsv-scm-section-head' },
    h('button', { className: 'dsv-scm-section-toggle', onClick: onToggle, title: collapsed ? '展开' : '折叠' }, collapsed ? '▸' : '▾'),
    h('span', { className: 'dsv-scm-section-title', onClick: onToggle }, title),
    h('span', { className: 'dsv-scm-count' }, String(count)),
    h('span', { className: 'dsv-scm-spacer' }),
    h('button', { className: 'dsv-scm-section-action', title: actionTitle, disabled, onClick: onAction }, actionLabel)
  )
}

/** 一个仓库的提交区：独立 message + 独立提交按钮（不再有跨仓库的「全部提交」） */
function CommitBox({
  repo,
  message,
  dropdownOpen,
  multi,
  onMessage,
  onSubmit,
  onSubmitAll,
  onSubmitAndPush,
  onToggleDropdown,
  onCloseDropdown
}: {
  repo: GitRepo
  message: string
  dropdownOpen: boolean
  multi: boolean
  onMessage: (value: string) => void
  onSubmit: () => void
  onSubmitAll: () => void
  onSubmitAndPush: () => void
  onToggleDropdown: () => void
  onCloseDropdown: () => void
}) {
  const busy = repo.status.busy
  const staged = repo.status.changes.filter((change) => change.staged).length
  const canCommit = staged > 0 && message.trim().length > 0 && !busy
  const hasMessage = message.trim().length > 0 && !busy
  return h(
    'div',
    { className: 'dsv-scm-commit-item' },
    h('textarea', {
      className: 'dsv-scm-message',
      rows: 2,
      placeholder: multi ? `提交信息（只提交到 ${repo.name}，Ctrl+Enter）` : '提交信息（Ctrl+Enter 提交）',
      value: message,
      disabled: busy,
      onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onMessage(event.target.value),
      onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          onSubmit()
        }
      }
    }),
    h(
      'div',
      { className: 'dsv-scm-commit-row' },
      h(
        'button',
        {
          className: 'dsv-scm-commit-btn',
          disabled: !canCommit,
          title: staged === 0 ? '先暂存要提交的文件' : message.trim() ? '提交已暂存的更改（Ctrl+Enter）' : '先写提交信息',
          onClick: onSubmit
        },
        busy ? '处理中…' : `✓ 提交${staged > 0 ? ` (${staged})` : ''}`
      ),
      h(
        'button',
        {
          className: 'dsv-scm-commit-caret',
          title: '更多提交方式（都只影响这个仓库）',
          disabled: busy,
          onClick: (event: React.MouseEvent) => {
            event.stopPropagation()
            onToggleDropdown()
          }
        },
        '▾'
      )
    ),
    dropdownOpen
      ? h(
          'div',
          { className: 'dsv-scm-dropdown', onPointerDown: (event: React.PointerEvent) => event.stopPropagation() },
          h('button', { disabled: !canCommit, onClick: () => { onCloseDropdown(); onSubmit() } }, '提交已暂存的更改'),
          h(
            'button',
            { disabled: !hasMessage, onClick: () => { onCloseDropdown(); onSubmitAll() } },
            multi ? `暂存 ${repo.name} 全部并提交` : '提交全部更改（先全部暂存）'
          ),
          h('button', { disabled: !hasMessage, onClick: () => { onCloseDropdown(); onSubmitAndPush() } }, '提交并推送')
        )
      : null,
    repo.status.note ? h('div', { className: 'dsv-scm-note', title: repo.status.note }, repo.status.note) : null
  )
}

/** 一个仓库的变更列表：已暂存 / 更改 两组，动作只作用于本仓库 */
function ChangeList({
  repo,
  collapsed,
  onToggle,
  onOpen,
  onToggleStage,
  onMenu,
  emptyInline
}: {
  repo: GitRepo
  collapsed: { staged: boolean; unstaged: boolean }
  onToggle: (key: 'staged' | 'unstaged') => void
  onOpen: (change: GitChange) => void
  onToggleStage: (change: GitChange, staged: boolean) => void
  onMenu: (event: React.MouseEvent, change: GitChange, staged: boolean) => void
  emptyInline: boolean
}) {
  const status = repo.status
  const busy = status.busy
  const staged = status.changes.filter((change) => change.staged)
  const unstaged = status.changes.filter((change) => !change.staged)
  const empty =
    status.phase === 'ready' && status.changes.length === 0
      ? emptyInline
        ? h('div', { className: 'dsv-scm-repo-empty' }, '没有未提交的变更')
        : h('div', { className: 'dsv-scm-empty' }, h('span', { className: 'dsv-scm-empty-icon' }, '✓'), '没有未提交的变更')
      : null
  return h(
    'div',
    { className: 'dsv-tree dsv-scm-list' },
    empty,
    staged.length > 0
      ? h(
          React.Fragment,
          null,
          h(Section, {
            title: '已暂存的更改',
            count: staged.length,
            collapsed: collapsed.staged,
            onToggle: () => onToggle('staged'),
            actionTitle: '本仓库全部取消暂存',
            actionLabel: '−',
            onAction: () => void git.unstageAll(repo.key),
            disabled: busy
          }),
          staged.length > 500 ? h('div', { className: 'dsv-tree-note' }, `仅显示前 500 条（共 ${staged.length} 条）`) : null,
          collapsed.staged
            ? null
            : staged
                .slice(0, 500)
                .map((change) =>
                  h(Row, {
                    key: `s:${change.path}`,
                    change,
                    busy,
                    staged: true,
                    onOpen: () => onOpen(change),
                    onToggleStage: () => onToggleStage(change, true),
                    onMenu: (event: React.MouseEvent) => onMenu(event, change, true)
                  })
                )
        )
      : null,
    unstaged.length > 0
      ? h(
          React.Fragment,
          null,
          h(Section, {
            title: '更改',
            count: unstaged.length,
            collapsed: collapsed.unstaged,
            onToggle: () => onToggle('unstaged'),
            actionTitle: '本仓库全部暂存',
            actionLabel: '＋',
            onAction: () => void git.stageAll(repo.key),
            disabled: busy
          }),
          unstaged.length > 500 ? h('div', { className: 'dsv-tree-note' }, `仅显示前 500 条（共 ${unstaged.length} 条）`) : null,
          collapsed.unstaged
            ? null
            : unstaged
                .slice(0, 500)
                .map((change) =>
                  h(Row, {
                    key: `u:${change.path}`,
                    change,
                    busy,
                    staged: false,
                    onOpen: () => onOpen(change),
                    onToggleStage: () => onToggleStage(change, false),
                    onMenu: (event: React.MouseEvent) => onMenu(event, change, false)
                  })
                )
        )
      : null
  )
}

/** 错误/占位块的标题：按宿主的 code 说真话，绝不把所有失败都叫「不是 Git 仓库」 */
function statusTitle(status: RepoStatus, remote: boolean): string {
  switch (status.code) {
    case 'git-dubious-ownership':
      return 'Git 拒绝访问这个仓库（所有权校验未通过）'
    case 'git-missing':
      return '找不到 Git 可执行文件'
    case 'git-failed':
      return 'Git 命令执行失败'
    case 'unsupported':
      return '这个仓库在当前模式下不可用'
    case 'bad-root':
      return '这个目录打不开'
    case 'no-repo':
      return remote ? '当前远程目录不是 Git 仓库' : '当前目录不是 Git 仓库'
    default:
      return 'Git 状态读取失败'
  }
}

function statusHint(status: RepoStatus, remote: boolean): string {
  switch (status.code) {
    case 'git-dubious-ownership':
      return '按上面提示把仓库目录加进 safe.directory 后重试（那是宿主与仓库目录的所有权不一致，不是路径写错）。'
    case 'git-missing':
      return '宿主进程需要能执行 git：装好 Git（或让 PATH 里能找到它）后再刷新。'
    case 'git-failed':
      return '可以钉住另一个目录再试；详细报错见宿主日志。'
    case 'unsupported':
      return '远程工作区只支持工作区内的仓库：把钉子换成工作区里的目录。'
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

/** 单个仓库的错误块；message 原样展示（含宿主的 safe.directory 命令） */
function RepoErrorBlock({
  status,
  remote,
  compact,
  onPin
}: {
  status: RepoStatus
  remote: boolean
  compact: boolean
  onPin: () => void
}) {
  return h(
    'div',
    { className: compact ? 'dsv-scm-repo-error' : 'dsv-scm-empty' },
    compact ? null : h('span', { className: 'dsv-scm-empty-icon' }, '⎇'),
    h('div', { className: 'dsv-scm-error-head' }, statusTitle(status, remote)),
    status.message ? h('div', { className: 'dsv-scm-error-message' }, status.message) : null,
    h('div', { className: 'dsv-scm-error-hint' }, statusHint(status, remote)),
    status.code ? h('div', { className: 'dsv-scm-error-code' }, status.code) : null,
    compact
      ? null
      : h('button', { className: 'dsv-scm-root-btn', title: '选择并钉住一个仓库目录', onClick: onPin }, '选择仓库目录…')
  )
}

/** 一个仓库分组：标题（仓库名 / 分支 / 改动数）+ 折叠 + 独立提交区 */
function RepoGroup({
  repo,
  expanded,
  message,
  collapsed,
  dropdownOpen,
  remote,
  onToggleExpanded,
  onMessage,
  onSubmit,
  onSubmitAll,
  onSubmitAndPush,
  onToggleDropdown,
  onCloseDropdown,
  onToggleSection,
  onOpen,
  onToggleStage,
  onMenu,
  onPush,
  onUnpin
}: {
  repo: GitRepo
  expanded: boolean
  message: string
  collapsed: { staged: boolean; unstaged: boolean }
  dropdownOpen: boolean
  remote: boolean
  onToggleExpanded: () => void
  onMessage: (value: string) => void
  onSubmit: () => void
  onSubmitAll: () => void
  onSubmitAndPush: () => void
  onToggleDropdown: () => void
  onCloseDropdown: () => void
  onToggleSection: (key: 'staged' | 'unstaged') => void
  onOpen: (change: GitChange) => void
  onToggleStage: (change: GitChange, staged: boolean) => void
  onMenu: (event: React.MouseEvent, change: GitChange, staged: boolean) => void
  onPush: () => void
  onUnpin: () => void
}) {
  const status = repo.status
  const changes = status.changes.length
  const busy = status.busy
  const branch = status.phase === 'error' ? '读取失败' : status.branch ?? (status.phase === 'loading' ? '…' : '未命名分支')
  const sync = (status.ahead || status.behind) && status.phase === 'ready' ? `↑${status.ahead} ↓${status.behind}` : ''
  return h(
    'div',
    { className: 'dsv-scm-repo', 'data-expanded': expanded ? 'true' : 'false' },
    h(
      'div',
      { className: 'dsv-scm-repo-head' },
      h(
        'button',
        { className: 'dsv-scm-section-toggle', title: expanded ? '折叠这个仓库' : '展开这个仓库', onClick: onToggleExpanded },
        expanded ? '▾' : '▸'
      ),
      h('span', { className: 'dsv-scm-repo-name', title: repoTooltip(repo, remote), onClick: onToggleExpanded }, repo.name),
      repoPathLabel(repo, remote)
        ? h('span', { className: 'dsv-scm-repo-path', title: repoTooltip(repo, remote) }, repoPathLabel(repo, remote))
        : null,
      repo.pinned
        ? h('button', { className: 'dsv-scm-pin', 'data-on': 'true', title: '已钉住（点击取消钉住）', onClick: onUnpin }, '📌')
        : null,
      h('span', { className: 'dsv-scm-repo-branch', title: repoTooltip(repo, remote) }, `⎇ ${branch}`),
      sync ? h('span', { className: 'dsv-scm-sync' }, sync) : null,
      h('span', { className: 'dsv-scm-spacer' }),
      h('span', { className: 'dsv-scm-count', title: '改动数（含已暂存）' }, String(changes)),
      h(
        'button',
        {
          className: 'dsv-scm-icon-btn',
          title: status.ahead > 0 ? `推送 ${status.ahead} 个提交` : '推送到远端',
          disabled: busy || status.phase !== 'ready',
          onClick: (event: React.MouseEvent) => {
            event.stopPropagation()
            onPush()
          }
        },
        '⤴'
      )
    ),
    expanded
      ? h(
          'div',
          { className: 'dsv-scm-repo-body' },
          status.phase === 'error'
            ? h(RepoErrorBlock, { status, remote, compact: true, onPin: () => gitRootDialog.open() })
            : h(
                React.Fragment,
                null,
                h(CommitBox, {
                  repo,
                  message,
                  dropdownOpen,
                  multi: true,
                  onMessage,
                  onSubmit,
                  onSubmitAll,
                  onSubmitAndPush,
                  onToggleDropdown,
                  onCloseDropdown
                }),
                h(ChangeList, {
                  repo,
                  collapsed,
                  onToggle: onToggleSection,
                  onOpen,
                  onToggleStage,
                  onMenu,
                  emptyInline: true
                })
              )
        )
      : null
  )
}

export function SourceControl({ cwd, remote }: { cwd: string | null; remote?: boolean }) {
  const snap = React.useSyncExternalStore(git.subscribe, git.getSnapshot)
  const [messages, setMessages] = React.useState<Record<string, string>>({})
  const [expandedMap, setExpandedMap] = React.useState<Record<string, boolean>>({})
  const [collapsedMap, setCollapsedMap] = React.useState<Record<string, { staged: boolean; unstaged: boolean }>>({})
  const [menu, setMenu] = React.useState<MenuState | null>(null)
  const [commitDropdown, setCommitDropdown] = React.useState<string | null>(null)
  const [rootMenu, setRootMenu] = React.useState(false)
  const [graphCollapsed, setGraphCollapsed] = React.useState(false)
  const [tip, setTip] = React.useState<{ commit: Commit; x: number; y: number } | null>(null)
  const [commitMenu, setCommitMenu] = React.useState<{ x: number; y: number; commit: Commit } | null>(null)
  const [branchFor, setBranchFor] = React.useState<Commit | null>(null)
  const [branchName, setBranchName] = React.useState('')
  const [openCommit, setOpenCommit] = React.useState<string | null>(null)
  const [commitDetails, setCommitDetails] = React.useState<Record<string, CommitDetail>>({})
  const [commitBusy, setCommitBusy] = React.useState<string | null>(null)
  const [graphHeight, setGraphHeight] = React.useState(() => {
    try {
      const raw = localStorage.getItem('dsv:git.graph.v1')
      const value = raw ? Number(JSON.parse(raw).height) : NaN
      if (Number.isFinite(value) && value >= 80) return Math.min(value, 640)
    } catch {
      /* ignore */
    }
    return 220
  })

  React.useEffect(() => {
    git.attach(cwd, Boolean(remote))
  }, [cwd, remote])

  // 切工作区时清掉上一个工作区的分组折叠 / 提交信息残留
  React.useEffect(() => {
    setMessages({})
    setExpandedMap({})
    setCollapsedMap({})
    setOpenCommit(null)
    setCommitDetails({})
  }, [cwd])

  // 点别处关掉右键菜单 / 提交下拉
  React.useEffect(() => {
    if (!menu && commitDropdown === null && !rootMenu) return
    const close = () => {
      setMenu(null)
      setCommitDropdown(null)
      setRootMenu(false)
    }
    const timer = window.setTimeout(() => {
      window.addEventListener('pointerdown', close)
      window.addEventListener('blur', close)
    }, 0)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('blur', close)
    }
  }, [menu, commitDropdown, rootMenu])

  const repos = snap.repos
  const primary = repos.find((repo) => repo.key === snap.primaryKey) ?? repos[0] ?? null
  const multi = !snap.single && repos.length > 0
  /** 单仓库模式下仓库不在工作区根：显示它自己的路径（远端显示服务器上的绝对路径） */
  const rootShown = !multi && primary !== null && (remote ? primary.gitDir !== '' : normalizePath(primary.root) !== normalizePath(cwd ?? ''))
  const rootLabel = remote ? primary?.root || (primary?.gitDir ? `/${primary.gitDir}` : '') : snap.root

  /** 仓库多时（>10）默认只展开有改动的，其余折叠 */
  const defaultExpanded = React.useCallback(
    (repo: GitRepo) => (repos.length > 10 ? repo.status.changes.length > 0 : true),
    [repos.length]
  )
  const isExpanded = React.useCallback(
    (repo: GitRepo) => expandedMap[repo.key] ?? defaultExpanded(repo),
    [expandedMap, defaultExpanded]
  )

  // 5 秒轮询只刷「可见」（展开着）的仓库；用 ref 让定时器不随每次渲染重建
  const visibleRef = React.useRef<string[]>([])
  visibleRef.current = repos.filter((repo) => isExpanded(repo)).map((repo) => repo.key)
  React.useEffect(() => {
    if (!cwd) return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const keys = visibleRef.current
      if (keys.length > 0) void git.refreshRepos(keys)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [cwd])

  const collapsedFor = (repo: GitRepo) => collapsedMap[repo.key] ?? { staged: false, unstaged: false }
  const messageFor = (repo: GitRepo) => messages[repo.key] ?? ''
  const setMessageFor = (repo: GitRepo, value: string) => setMessages((previous) => ({ ...previous, [repo.key]: value }))

  const submit = async (repo: GitRepo) => {
    const text = messageFor(repo).trim()
    const staged = repo.status.changes.filter((change) => change.staged).length
    if (!text || staged === 0 || repo.status.busy) return
    setCommitDropdown(null)
    await git.commit(text, repo.key)
    setMessages((previous) => ({ ...previous, [repo.key]: '' }))
  }

  const submitAll = async (repo: GitRepo) => {
    const text = messageFor(repo).trim()
    if (!text || repo.status.busy) return
    setCommitDropdown(null)
    await git.commitAll(text, repo.key)
    setMessages((previous) => ({ ...previous, [repo.key]: '' }))
  }

  const submitAndPush = async (repo: GitRepo) => {
    const text = messageFor(repo).trim()
    if (!text || repo.status.busy) return
    setCommitDropdown(null)
    await git.commitAndPush(text, repo.key)
    setMessages((previous) => ({ ...previous, [repo.key]: '' }))
  }

  const toggleSection = (repo: GitRepo, key: 'staged' | 'unstaged') =>
    setCollapsedMap((previous) => {
      const current = previous[repo.key] ?? { staged: false, unstaged: false }
      return { ...previous, [repo.key]: { ...current, [key]: !current[key] } }
    })

  const lanes = React.useMemo(() => buildLanes(snap.commits), [snap.commits])

  const toggleCommit = async (hash: string) => {
    if (openCommit === hash) {
      setOpenCommit(null)
      return
    }
    setOpenCommit(hash)
    if (commitDetails[hash]) return
    setCommitBusy(hash)
    try {
      const target = repoTarget(snap.primaryKey ?? '')
      const info = await api.gitCommitInfo(hash, target ?? {})
      setCommitDetails((previous) => ({ ...previous, [hash]: { files: info.files ?? [] } }))
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setCommitDetails((previous) => ({ ...previous, [hash]: { files: [], error: message } }))
    } finally {
      setCommitBusy(null)
    }
  }

  const fullRef = (commit: Commit) => commit.full ?? commit.hash

  const runCommitAction = async (label: string, action: () => Promise<unknown>) => {
    await git.run(label, action, snap.primaryKey)
  }

  const openCommitFile = async (hash: string, filePath: string) => {
    try {
      const target = repoTarget(snap.primaryKey ?? '')
      const result = await api.gitCommitFile(hash, filePath, target ?? {})
      const name = baseOf(filePath)
      registry.openDiff(
        { path: filePath, name: `${name} · ${hash}^`, text: result.left },
        { path: filePath, name: `${name} · ${hash}`, text: result.right }
      )
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      window.alert(`打开提交对比失败：${message}`)
    }
  }

  const beginGraphResize = (event: React.PointerEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    // 注意：React 合成事件的 currentTarget 在回调结束后会变成 null，
    // 必须在这里先抓住 DOM 节点，不能在 onMove 里再读
    const handle = event.currentTarget as HTMLElement
    const startY = event.clientY
    const startHeight = graphHeight
    const onMove = (moveEvent: PointerEvent) => {
      const panel = handle.closest('.dsv-panel') as HTMLElement | null
      const maxHeight = Math.max(120, (panel?.clientHeight ?? window.innerHeight) * 0.7)
      const next = Math.min(Math.max(startHeight + (startY - moveEvent.clientY), 80), maxHeight)
      setGraphHeight(next)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      setGraphHeight((current) => {
        try {
          localStorage.setItem('dsv:git.graph.v1', JSON.stringify({ height: current }))
        } catch {
          /* ignore */
        }
        return current
      })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const openMenu = (repo: GitRepo, event: React.MouseEvent, change: GitChange, stagedRow: boolean) => {
    event.preventDefault()
    event.stopPropagation()
    setCommitDropdown(null)
    setMenu({ x: event.clientX, y: event.clientY, change, staged: stagedRow, repoKey: repo.key })
  }

  const toggleStage = (repo: GitRepo, change: GitChange, staged: boolean) => {
    if (staged) void git.unstage([change.absPath], repo.key)
    else void git.stage([change.absPath], repo.key)
  }

  const discard = (repo: GitRepo, change: GitChange) => {
    const untracked = change.code === 'U'
    const what = untracked ? '删除未跟踪文件' : '放弃这条更改（还原到上次提交的版本）'
    if (!window.confirm(`确定要${what}？\n\n${repo.name}/${change.path}\n\n此操作不可撤销。`)) return
    void git.discard(untracked ? [] : [change.absPath], untracked ? [change.path] : [], repo.key)
  }

  const copyPath = (change: GitChange) => {
    void navigator.clipboard?.writeText(change.path).catch(() => undefined)
  }

  const changeTotals = repos.reduce((total, repo) => total + repo.status.changes.length, 0)

  return h(
    'div',
    { className: 'dsv-panel' },

    /* 分支条 / 仓库总览 */
    h(
      'div',
      { className: 'dsv-scm-branch' },
      multi
        ? h(
            React.Fragment,
            null,
            h('span', { className: 'dsv-scm-branch-name' }, '源代码管理'),
            h(
              'span',
              { className: 'dsv-scm-repos-summary', title: '工作区里扫到的仓库数（含钉住的）' },
              `找到 ${repos.length} 个仓库`
            ),
            changeTotals > 0 ? h('span', { className: 'dsv-scm-sync', title: '所有仓库的改动总数' }, `${changeTotals} 处改动`) : null
          )
        : h(
            'span',
            {
              className: 'dsv-scm-branch-name',
              title: snap.branch
                ? `${snap.branch}${snap.ahead || snap.behind ? ` · 领先 ${snap.ahead} 个提交 / 落后 ${snap.behind} 个提交` : ' · 与上游一致'}`
                : '未知分支'
            },
            snap.branch ? `⎇ ${snap.branch}` : '源代码管理'
          ),
      rootShown && rootLabel
        ? h('span', { className: 'dsv-scm-root', title: `仓库根：${rootLabel}` }, ` · ${rootLabel}`)
        : null,
      !multi && (snap.ahead || snap.behind) ? h('span', { className: 'dsv-scm-sync', title: '本地领先 / 落后远端' }, `↑${snap.ahead} ↓${snap.behind}`) : null,
      remote ? h('span', { className: 'dsv-scm-sync', title: '命令在服务器上执行' }, '远程') : null,
      h('span', { className: 'dsv-scm-spacer' }),
      !multi
        ? h(
            'button',
            {
              className: 'dsv-scm-icon-btn',
              title: snap.ahead > 0 ? `推送 ${snap.ahead} 个提交` : '推送到远端',
              disabled: snap.busy,
              onClick: () => void git.push()
            },
            '⤴'
          )
        : null,
      h(
        'button',
        { className: 'dsv-scm-icon-btn', title: '刷新 Git 状态（全部仓库）', onClick: () => void git.refresh() },
        '↻'
      ),
      h(
        'button',
        {
          className: 'dsv-scm-icon-btn',
          title: '仓库设置（钉住仓库目录 / 重新扫描）',
          onClick: (event: React.MouseEvent) => {
            event.stopPropagation()
            setRootMenu((previous) => !previous)
          }
        },
        '⋯'
      ),
      rootMenu
        ? h(
            'div',
            { className: 'dsv-scm-dropdown dsv-scm-more', onPointerDown: (event: React.PointerEvent) => event.stopPropagation() },
            h(
              'div',
              { className: 'dsv-scm-menu-info' },
              multi
                ? `找到 ${repos.length} 个仓库 · ${changeTotals} 处改动`
                : snap.branch
                  ? `分支 ${snap.branch}`
                  : '未命名分支',
              !multi && (snap.ahead || snap.behind) ? ` · 领先 ${snap.ahead} / 落后 ${snap.behind}` : '',
              snap.root ? ` · ${snap.root}` : ''
            ),
            h(
              'button',
              { title: '选择并钉住一个仓库目录', onClick: () => { setRootMenu(false); gitRootDialog.open() } },
              '选择仓库目录…'
            ),
            h('button', { onClick: () => { setRootMenu(false); void git.rescan() } }, '重新扫描仓库'),
            h('button', { onClick: () => { setRootMenu(false); void git.refresh() } }, '刷新全部状态')
          )
        : null
    ),

    /* 扫描告警：git/repos 失败但还能读到单仓库状态时说清楚为什么只有一个 */
    snap.scan === 'error' && snap.scanMessage
      ? h('div', { className: 'dsv-scm-scan-note', title: snap.scanMessage }, `仓库扫描失败：${snap.scanMessage}`)
      : null,
    snap.scan === 'empty'
      ? h(
          'div',
          { className: 'dsv-scm-scan-note', title: '宿主尚未支持远端仓库扫描，或 SSH 已断开' },
          '远端没有返回仓库清单：按单仓库模式工作'
        )
      : null,
    snap.truncated ? h('div', { className: 'dsv-scm-scan-note' }, '仓库太多，宿主只返回了一部分；可以钉住关心的仓库。') : null,

    /* 没有工作区 */
    !cwd
      ? h(
          'div',
          { className: 'dsv-scm-empty' },
          h('span', { className: 'dsv-scm-empty-icon' }, '⎇'),
          h('div', null, '没有打开的工作区'),
          h('div', { className: 'dsv-scm-hint' }, '先在 DSH 里打开一个会话或文件夹。')
        )
      : null,

    /* 多仓库：按仓库分组 */
    multi
      ? repos.map((repo) =>
          h(RepoGroup, {
            key: repo.key,
            repo,
            expanded: isExpanded(repo),
            message: messageFor(repo),
            collapsed: collapsedFor(repo),
            dropdownOpen: commitDropdown === repo.key,
            remote: Boolean(remote),
            onToggleExpanded: () => setExpandedMap((previous) => ({ ...previous, [repo.key]: !isExpanded(repo) })),
            onMessage: (value: string) => setMessageFor(repo, value),
            onSubmit: () => void submit(repo),
            onSubmitAll: () => void submitAll(repo),
            onSubmitAndPush: () => void submitAndPush(repo),
            onToggleDropdown: () => {
              setMenu(null)
              setRootMenu(false)
              setCommitDropdown((previous: string | null) => (previous === repo.key ? null : repo.key))
            },
            onCloseDropdown: () => setCommitDropdown(null),
            onToggleSection: (key: 'staged' | 'unstaged') => toggleSection(repo, key),
            onOpen: (change: GitChange) => void git.openChange(change, repo.key),
            onToggleStage: (change: GitChange, staged: boolean) => toggleStage(repo, change, staged),
            onMenu: (event: React.MouseEvent, change: GitChange, staged: boolean) => openMenu(repo, event, change, staged),
            onPush: () => void git.push(repo.key),
            onUnpin: () => void git.unpin(repo.key)
          })
        )

    /* 单仓库：保持原样（没有额外分组层） */
    : primary
      ? h(
          React.Fragment,
          null,
          primary.status.phase === 'error'
            ? h(RepoErrorBlock, {
                status: primary.status,
                remote: Boolean(remote),
                compact: false,
                onPin: () => gitRootDialog.open()
              })
            : h(
                React.Fragment,
                null,
                h(CommitBox, {
                  repo: primary,
                  message: messageFor(primary),
                  dropdownOpen: commitDropdown === primary.key,
                  multi: false,
                  onMessage: (value: string) => setMessageFor(primary, value),
                  onSubmit: () => void submit(primary),
                  onSubmitAll: () => void submitAll(primary),
                  onSubmitAndPush: () => void submitAndPush(primary),
                  onToggleDropdown: () => {
                    setMenu(null)
                    setRootMenu(false)
                    setCommitDropdown((previous: string | null) => (previous === primary.key ? null : primary.key))
                  },
                  onCloseDropdown: () => setCommitDropdown(null)
                }),
                h(ChangeList, {
                  repo: primary,
                  collapsed: collapsedFor(primary),
                  onToggle: (key: 'staged' | 'unstaged') => toggleSection(primary, key),
                  onOpen: (change: GitChange) => void git.openChange(change, primary.key),
                  onToggleStage: (change: GitChange, staged: boolean) => toggleStage(primary, change, staged),
                  onMenu: (event: React.MouseEvent, change: GitChange, staged: boolean) => openMenu(primary, event, change, staged),
                  emptyInline: false
                })
              )
        )
      : null,

    /* Graph：主仓库的最近提交（多仓库时标题带上仓库名） */
    primary
      ? h(
          React.Fragment,
          null,
          graphCollapsed
            ? null
            : h('div', {
                className: 'dsv-scm-graph-resize',
                onPointerDown: beginGraphResize,
                onDoubleClick: () => setGraphHeight(220),
                title: '拖动调整 Graph 高度（双击恢复默认）'
              }),
          h(
            'div',
            { className: 'dsv-scm-section-head' },
            h(
              'button',
              { className: 'dsv-scm-section-toggle', onClick: () => setGraphCollapsed((previous) => !previous), title: graphCollapsed ? '展开' : '折叠' },
              graphCollapsed ? '▸' : '▾'
            ),
            h(
              'span',
              { className: 'dsv-scm-section-title', onClick: () => setGraphCollapsed((previous) => !previous) },
              multi ? `Graph · ${primary.name}` : 'Graph'
            ),
            h('span', { className: 'dsv-scm-count' }, String(snap.commits.length)),
            h('span', { className: 'dsv-scm-spacer' }),
            h('button', { className: 'dsv-scm-icon-btn', title: '刷新', onClick: () => void git.refreshRepo(primary.key) }, '↻'),
            h('button', { className: 'dsv-scm-icon-btn', title: '获取远端（fetch）', disabled: snap.busy, onClick: () => void git.fetch(primary.key) }, '⤓'),
            h('button', { className: 'dsv-scm-icon-btn', title: '拉取（pull）', disabled: snap.busy, onClick: () => void git.pull(primary.key) }, '↓'),
            h('button', { className: 'dsv-scm-icon-btn', title: '推送（push）', disabled: snap.busy, onClick: () => void git.push(primary.key) }, '↑')
          ),
          graphCollapsed
            ? null
            : h(
                'div',
                { className: 'dsv-scm-graph', style: { height: `${graphHeight}px` } },
                snap.commits.map((commit, index) =>
                  h(GraphRow, {
                    key: commit.hash,
                    commit,
                    lanes: lanes[index] ?? { dot: 0, count: 1, occupied: [true], links: [] },
                    expanded: openCommit === commit.hash,
                    detail: commitDetails[commit.hash],
                    busy: commitBusy === commit.hash,
                    onToggle: () => void toggleCommit(commit.hash),
                    onOpenFile: (filePath: string) => void openCommitFile(commit.hash, filePath),
                    onHover: (event: React.MouseEvent, hovered: Commit) => {
                      const width = 320
                      const x = Math.min(event.clientX + 14, window.innerWidth - width - 12)
                      setTip({ commit: hovered, x: Math.max(8, x), y: Math.min(event.clientY + 12, window.innerHeight - 160) })
                    },
                    onLeave: () => setTip(null),
                    onMenu: (event: React.MouseEvent, hovered: Commit) => {
                      event.preventDefault()
                      setCommitMenu({ x: event.clientX, y: event.clientY, commit: hovered })
                    }
                  })
                )
              )
        )
      : null,

    /* 提交悬停信息卡 */
    tip
      ? h(
          'div',
          { className: 'dsv-scm-tip', style: { left: `${tip.x}px`, top: `${tip.y}px` } },
          h(
            'div',
            { className: 'dsv-scm-tip-head' },
            h('span', { className: 'dsv-scm-tip-author' }, `👤 ${tip.commit.author}`),
            h('span', { className: 'dsv-scm-tip-when' }, `· ${tip.commit.when}`)
          ),
          h('div', { className: 'dsv-scm-tip-subject' }, tip.commit.subject),
          h(
            'div',
            { className: 'dsv-scm-tip-meta' },
            h('span', { className: 'dsv-scm-tip-hash' }, tip.commit.hash),
            refBadges(tip.commit.refs).map((badge) =>
              h('span', { key: `tip:${badge.label}`, className: 'dsv-scm-ref', 'data-kind': badge.kind }, badge.label)
            )
          )
        )
      : null,

    /* 提交右键菜单 */
    commitMenu
      ? h(
          'div',
          {
            className: 'dsv-scm-commit-menu',
            style: { left: `${commitMenu.x}px`, top: `${commitMenu.y}px` },
            onPointerDown: (event: React.PointerEvent) => event.stopPropagation()
          },
          h(
            'button',
            {
              className: 'dsv-scm-commit-menu-item',
              onClick: () => {
                void navigator.clipboard?.writeText(commitMenu.commit.hash).catch(() => undefined)
                setCommitMenu(null)
              }
            },
            `复制短 hash（${commitMenu.commit.hash}）`
          ),
          h(
            'button',
            {
              className: 'dsv-scm-commit-menu-item',
              onClick: () => {
                void navigator.clipboard?.writeText(fullRef(commitMenu.commit)).catch(() => undefined)
                setCommitMenu(null)
              }
            },
            '复制完整 hash'
          ),
          h(
            'button',
            {
              className: 'dsv-scm-commit-menu-item',
              onClick: () => {
                const commit = commitMenu.commit
                setCommitMenu(null)
                if (!window.confirm(`检出提交 ${commit.hash}？工作区会切换到该提交（detached HEAD）。`)) return
                void runCommitAction('检出提交', () => api.gitCheckout(fullRef(commit), repoTarget(snap.primaryKey ?? '') ?? {}))
              }
            },
            '检出此提交…'
          ),
          h(
            'button',
            {
              className: 'dsv-scm-commit-menu-item',
              onClick: () => {
                setBranchFor(commitMenu.commit)
                setBranchName(``)
                setCommitMenu(null)
              }
            },
            '从此提交建分支…'
          ),
          h(
            'button',
            {
              className: 'dsv-scm-commit-menu-item',
              'data-danger': 'true',
              onClick: () => {
                const commit = commitMenu.commit
                setCommitMenu(null)
                if (!window.confirm(`撤销提交 ${commit.hash}「${commit.subject}」？\n会生成一条反向提交，已推送的内容需要再推一次。`)) return
                void runCommitAction('撤销提交', () => api.gitRevert(fullRef(commit), repoTarget(snap.primaryKey ?? '') ?? {}))
              }
            },
            '撤销此提交…'
          )
        )
      : null,

    /* 新建分支对话框 */
    branchFor
      ? h(
          'div',
          { className: 'dsv-scm-dialog-backdrop', onPointerDown: () => setBranchFor(null) },
          h(
            'div',
            { className: 'dsv-scm-dialog', onPointerDown: (event: React.PointerEvent) => event.stopPropagation() },
            h('div', { className: 'dsv-scm-dialog-title' }, `从 ${branchFor.hash} 创建分支`),
            h('input', {
              className: 'dsv-scm-dialog-input',
              value: branchName,
              autoFocus: true,
              placeholder: '分支名，例如 feature/graph',
              onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                setBranchName((event.target as HTMLInputElement).value),
              onKeyDown: (event: React.KeyboardEvent) => {
                if (event.key === 'Escape') setBranchFor(null)
                if (event.key === 'Enter' && branchName.trim()) {
                  const commit = branchFor
                  const name = branchName.trim()
                  setBranchFor(null)
                  setBranchName('')
                  void runCommitAction('创建分支', () => api.gitCreateBranch(name, fullRef(commit), repoTarget(snap.primaryKey ?? '') ?? {}))
                }
              }
            }),
            h(
              'div',
              { className: 'dsv-scm-dialog-actions' },
              h('button', { className: 'dsv-scm-dialog-btn', onClick: () => setBranchFor(null) }, '取消'),
              h(
                'button',
                {
                  className: 'dsv-scm-dialog-btn',
                  'data-primary': 'true',
                  disabled: !branchName.trim(),
                  onClick: () => {
                    const commit = branchFor
                    const name = branchName.trim()
                    setBranchFor(null)
                    setBranchName('')
                    void runCommitAction('创建分支', () => api.gitCreateBranch(name, fullRef(commit), repoTarget(snap.primaryKey ?? '') ?? {}))
                  }
                },
                '创建'
              )
            )
          )
        )
      : null,

    /* 右键菜单 */
    menu
      ? h(
          'div',
          {
            className: 'dsv-scm-menu',
            style: { left: `${menu.x}px`, top: `${menu.y}px` },
            onPointerDown: (event: React.PointerEvent) => event.stopPropagation()
          },
          h('button', { onClick: () => { setMenu(null); void git.openChange(menu.change, menu.repoKey) } }, '打开对比'),
          h(
            'button',
            {
              onClick: () => {
                const repo = repos.find((item) => item.key === menu.repoKey)
                setMenu(null)
                if (repo) toggleStage(repo, menu.change, menu.staged)
              }
            },
            menu.staged ? '取消暂存' : '暂存更改'
          ),
          h(
            'button',
            {
              onClick: () => {
                const repo = repos.find((item) => item.key === menu.repoKey)
                setMenu(null)
                if (repo) discard(repo, menu.change)
              }
            },
            '放弃更改…'
          ),
          h('button', { onClick: () => { setMenu(null); copyPath(menu.change) } }, '复制相对路径')
        )
      : null
  )
}
