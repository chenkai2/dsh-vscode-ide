/**
 * 「钉住仓库目录」对话框。
 *
 * 语义从「单仓库换个 Git 目录」改成「往仓库列表里钉一个仓库」：
 *   - 钉住的仓库与自动扫描的结果合并（同一个仓库只出现一次）；
 *   - 钉住项按工作区根存进 localStorage（`dsv:git.pinned.v1`），换工作区互不影响；
 *     本地存仓库绝对路径，远端工作区存相对工作区根的 gitDir（顶层仓库是 `''`）；
 *   - 任何一个都能取消钉住，扫描得到的仓库不钉也在列表里。
 */

import * as React from 'react'

import { h } from '../../h'
import { api } from '../../kernel/transport'
import { git, normalizeGitDir, toAbsolute, type GitRepo, type PinnedRepo } from './git'
import { scanNote } from './panel'
import { gitRootDialog } from './rootDialog'

export function GitRootDialog({ cwd, remote }: { cwd: string | null; remote?: boolean }) {
  const open = React.useSyncExternalStore(gitRootDialog.subscribe, gitRootDialog.getSnapshot)
  const snapshot = React.useSyncExternalStore(git.subscribe, git.getSnapshot)
  const [candidates, setCandidates] = React.useState<string[]>([])
  const [manual, setManual] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  /** 正在钉住 / 取消钉住的那一行；期间禁掉所有钉子按钮（写存储是跨 await 的读-改-写） */
  const [pending, setPending] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!open) return
    setError(null)
    setBusy(true)
    // 候选目录是工作区里的相对路径（远端就是 gitDir，'' 表示工作区根）
    void api
      .gitCandidates()
      .then((result) => setCandidates(result.repos))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }, [open])

  if (!open) return null

  const pinned: PinnedRepo[] = snapshot.pinned
  const repos: GitRepo[] = snapshot.repos
  /** 候选目录的身份：本地补成绝对路径，远端就是 gitDir（只允许工作区内） */
  const keyOf = (value: string): string | null => {
    if (!remote) return toAbsolute(cwd ?? '', value)
    return normalizeGitDir(value)
  }
  const isPinned = (key: string) => pinned.some((item) => item.key === key)
  /** 钉住失败的说明：分「不在工作区里」与「远端暂时取不到工作区根」两种 */
  const pinProblem = (outcome: 'outside' | 'unavailable') =>
    outcome === 'unavailable'
      ? '远端暂时取不到工作区根（SSH 可能已断开）：钉不住，稍后重试。'
      : remote
        ? '只能钉住工作区内的仓库：填工作区里的相对路径。'
        : '这个路径钉不住，检查一下是不是存在的目录。'
  /** 钉住 / 取消钉住：远端只接受工作区内的路径，被拒时把原因写在对话框里 */
  const toggle = async (key: string) => {
    if (pending !== null) return
    setError(null)
    setPending(key)
    try {
      if (isPinned(key)) {
        await git.unpin(key)
        return
      }
      const outcome = await git.pin(key)
      if (outcome !== 'ok') setError(pinProblem(outcome))
    } finally {
      setPending(null)
    }
  }
  const apply = async (value: string) => {
    if (!cwd || !value.trim() || pending !== null) return
    setError(null)
    setPending(value.trim())
    try {
      const outcome = await git.pin(value.trim())
      if (outcome === 'ok') setManual('')
      else setError(pinProblem(outcome))
    } finally {
      setPending(null)
    }
  }

  const rows: Array<{ key: string; label: string; title: string; note: string }> = []
  for (const entry of pinned) {
    // 钉子能对上仓库时展示仓库自己的路径：钉的是仓库内子目录时 key 已被 adopt 成仓库根，
    // 只能按 pinKey 对上
    const known = repos.find((repo) => repo.key === entry.key || repo.pinKey === entry.key)
    rows.push({
      key: entry.key,
      label: known?.root || entry.label,
      title: remote ? entry.gitDir === '' ? '工作区根' : `工作区内路径：${entry.gitDir}` : entry.key,
      note: '已钉住'
    })
  }
  // 已钉住的仓库在候选里也要跳过：钉的是仓库内子目录时，仓库根会被 adopt 成它的 key，
  // 只比 row.key 会让同一个仓库既显示「已钉住」又显示「扫描到」，还能再钉一次
  const claimed = new Set(pinned.map((entry) => repos.find((repo) => repo.key === entry.key || repo.pinKey === entry.key)?.key ?? entry.key))
  for (const item of candidates) {
    const key = keyOf(item)
    if (key === null) continue
    if (claimed.has(key)) continue
    if (rows.some((row) => row.key === key)) continue
    rows.push({
      key,
      label: item || '工作区根目录',
      title: remote ? (item ? `工作区内路径：${item}` : '工作区根') : key,
      note: '扫描到'
    })
  }

  return h(
    'div',
    { className: 'dsv-gitroot-dialog', 'data-dsv-gitroot-dialog': 'true' },
    h(
      'div',
      { className: 'dsv-gitroot-head' },
      h('span', null, '钉住仓库目录'),
      h('span', { style: { flex: 1 } }),
      h('button', { className: 'dsv-mini-btn', title: '关闭', onClick: () => gitRootDialog.close() }, '✕')
    ),
    h(
      'div',
      { className: 'dsv-gitroot-hint' },
      remote
        ? '当前是远程工作区：只能钉住工作区里的目录，Git 命令仍会在服务器上执行。'
        : '工作区里扫到的仓库会自动列出；钉住的仓库会与扫描结果合并，换工作区互不影响。'
    ),
    snapshot.scan === 'unsupported'
      ? h('div', { className: 'dsv-gitroot-hint' }, '宿主还没有 git/repos：现在只能手动钉住目录（其余行为与单仓库模式一致）。')
      : null,
    snapshot.scan === 'empty'
      ? h('div', { className: 'dsv-gitroot-hint' }, '远端没有返回仓库清单（宿主尚未支持远端扫描，或 SSH 已断开）：现在按单仓库工作，仍可手动钉住工作区里的目录。')
      : null,
    snapshot.scan === 'empty'
      ? null
      : (() => {
          const note = scanNote(snapshot.discovered, snapshot.truncated)
          return note === null ? null : h('div', { className: 'dsv-gitroot-hint' }, note)
        })(),
    busy
      ? h('div', { className: 'dsv-gitroot-hint' }, '正在扫描…')
      : rows.length === 0
        ? h('div', { className: 'dsv-gitroot-hint' }, '没有扫描到 Git 仓库（.git）。可以在下面手动填一个目录。')
        : h(
            'div',
            { className: 'dsv-gitroot-list' },
            rows.map((row) =>
              h(
                'div',
                {
                  key: row.key || './',
                  className: 'dsv-gitroot-item',
                  'data-active': isPinned(row.key) ? 'true' : 'false',
                  title: row.title
                },
                h('span', { className: 'dsv-gitroot-item-icon' }, '⎇'),
                h('span', { className: 'dsv-gitroot-item-name' }, row.label),
                h('span', { style: { flex: 1 } }),
                h(
                  'button',
                  {
                    className: 'dsv-gitroot-item-btn',
                    'data-on': isPinned(row.key) ? 'true' : 'false',
                    title: isPinned(row.key) ? '取消钉住' : '钉住这个仓库',
                    disabled: pending !== null,
                    onClick: () => void toggle(row.key)
                  },
                  pending === row.key ? '处理中…' : isPinned(row.key) ? '取消钉住' : '钉住'
                )
              )
            )
          ),
    h(
      'div',
      { className: 'dsv-gitroot-manual' },
      h('input', {
        className: 'dsv-gitroot-input',
        value: manual,
        spellCheck: false,
        placeholder: remote ? '相对工作区根的路径（如 api）' : '相对工作区根的路径（如 app），或仓库的绝对路径',
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => setManual(event.target.value),
        onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void apply(manual)
          }
        }
      })
    ),
    error ? h('div', { className: 'dsv-gitroot-error' }, error) : null,
    h(
      'div',
      { className: 'dsv-gitroot-actions' },
      h(
        'button',
        {
          onClick: () => {
            setCandidates([])
            setBusy(true)
            void git.rescan().finally(() => setBusy(false))
          }
        },
        '重新扫描'
      ),
      h(
        'button',
        { className: 'dsv-gitroot-primary', disabled: !manual.trim() || pending !== null, onClick: () => void apply(manual) },
        '钉住这个目录'
      ),
      h('button', { onClick: () => gitRootDialog.close() }, '关闭')
    )
  )
}
