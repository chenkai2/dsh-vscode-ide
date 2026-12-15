/**
 * Folder：Code Space 正在看的那个目录（Root 的唯一事实来源）。
 *
 * Root 三级来源，优先级固定为 `?folder=`（只在首次 attach 读一次）> 按会话记住的上次
 * 手动打开 > 会话 cwd。可用根都打不开时 `root` 为 null，界面照旧渲染空态。
 *
 * 记住的路径只按会话存在 localStorage；`?folder=` 一次性生效，既不写记忆也不写 URL。
 * 打开 Folder 不登记、不切换 DSH 的 Workspace（docs/adr/0002）。
 */

import { api, setRootProvider, type RootInfo } from './transport'

export type FolderSource = 'link' | 'remembered' | 'session'

export type FolderState = {
  root: string | null
  source: FolderSource | null
  sessionCwd: string | null
  /** `?folder=` 带来的值，只用于本次加载 */
  linkRoot: string | null
  /** `root` 为空表示失败不在某个具体路径上（例如整个会话都没有工作区） */
  error: { root: string; reason: string } | null
  ready: boolean
}

export type FolderSwitch = {
  root: string | null
  previous: string | null
  source: FolderSource | null
  epoch: number
}

const KEY = 'dsv:folder.v1'
const SCHEMA_VERSION = 1

type FolderMemory = { version: number; bySession: Record<string, string> }

function readMemory(): FolderMemory {
  const empty: FolderMemory = { version: SCHEMA_VERSION, bySession: {} }
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return empty
    const parsed = JSON.parse(raw) as Partial<FolderMemory>
    if (!parsed || parsed.version !== SCHEMA_VERSION || !parsed.bySession || typeof parsed.bySession !== 'object') {
      // 认不出的数据直接丢弃：这里只存路径，没有值得迁移的历史
      return empty
    }
    const bySession: Record<string, string> = {}
    for (const [id, value] of Object.entries(parsed.bySession)) {
      if (typeof value === 'string' && value.startsWith('/')) bySession[id] = value
    }
    return { version: SCHEMA_VERSION, bySession }
  } catch {
    /* 存储不可用（隐私模式/配额）时按没有记忆处理 */
    return empty
  }
}

function writeMemory(memory: FolderMemory) {
  try {
    localStorage.setItem(KEY, JSON.stringify(memory))
  } catch {
    /* 写不进去只是下次不记得，不影响本次 */
  }
}

function rememberedFor(sessionId: string | null): string | null {
  if (!sessionId) return null
  const value = readMemory().bySession[sessionId]
  return typeof value === 'string' && value ? value : null
}

function remember(sessionId: string | null, root: string) {
  if (!sessionId) return
  const memory = readMemory()
  memory.bySession[sessionId] = root
  writeMemory(memory)
}

/** 只读一次 location.search：只认 `folder`，其余参数一概忽略 */
function linkFromLocation(): string | null {
  try {
    const value = new URLSearchParams(window.location.search).get('folder')
    const trimmed = typeof value === 'string' ? value.trim() : ''
    return trimmed ? trimmed : null
  } catch {
    return null
  }
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/')
}

/** 失败原因 → 给人看的一句话；认不出的原因原样透出，别让用户看到空文案 */
export function describeFolderReason(reason: string): string {
  switch (reason) {
    case 'not-absolute':
      return '必须是绝对路径'
    case 'enoent':
      return '目录不存在'
    case 'not-a-directory':
      return '不是目录'
    case 'no-workspace':
      return '当前会话没有工作区：请先在 DSH 里打开一个会话'
    default:
      return reason || '未知错误'
  }
}

function reasonOf(cause: unknown): string {
  const error = cause as { code?: string; reason?: string } | null
  if (error && typeof error.reason === 'string' && error.reason) return error.reason
  if (error && typeof error.code === 'string' && error.code) return error.code
  return 'unknown'
}

let state: FolderState = {
  root: null,
  source: null,
  sessionCwd: null,
  linkRoot: null,
  error: null,
  ready: false
}

/** 最近一次成功解析的宿主信息（远程徽标等）；解析失败时保留上一次 */
let info: RootInfo | null = null
let attached: string | null = null
let linkRead = false
/** 每次发起解析/打开都自增：旧请求回来时直接丢弃，避免慢响应盖掉新结果 */
let token = 0
let epoch = 0

const listeners = new Set<() => void>()
const switchListeners = new Set<(signal: FolderSwitch) => void>()

function emit() {
  for (const listener of listeners) listener()
}

function commit(next: FolderState) {
  const previous = state
  const switched = previous.root !== next.root
  state = next
  if (!switched) {
    emit()
    return
  }
  epoch += 1
  emit()
  const signal: FolderSwitch = { root: next.root, previous: previous.root, source: next.source, epoch }
  for (const listener of switchListeners) {
    try {
      listener(signal)
    } catch (error) {
      // 一个订阅者抛错不能让其他订阅者（以及 tabs 关闭）跟着丢
      console.warn('[dsh-vscode-ide] folder 切换订阅者失败', error)
    }
  }
}

/** 宿主旧版没有 sessionCwd：只能沿用调用方此前知道的会话 cwd */
function sessionCwdFrom(value: RootInfo, fallback: string | null): string | null {
  if (typeof value.sessionCwd === 'string') return value.sessionCwd || null
  return fallback
}

type Candidate = { root: string | null; source: FolderSource }

export const folder = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  getSnapshot(): FolderState {
    return state
  },
  /** 最近一次成功解析的宿主信息；`remote` 之类的展示字段从这里读 */
  getInfo(): RootInfo | null {
    return info
  },
  getEpoch(): number {
    return epoch
  },
  /**
   * 切换通知：`root` 真的变了才触发（首次从无到有也算，`previous` 为 null）。
   * 抛错的订阅者只影响它自己。
   */
  onSwitch(listener: (signal: FolderSwitch) => void): () => void {
    switchListeners.add(listener)
    return () => {
      switchListeners.delete(listener)
    }
  },

  /** 记录当前会话并按新会话重读记忆；`?folder=` 只在首次调用时读 */
  attach(sessionId: string | null): void {
    const session = sessionId || null
    const link = linkRead ? state.linkRoot : linkFromLocation()
    linkRead = true
    if (session === attached && link === state.linkRoot) return
    const switched = session !== attached
    attached = session
    // 换会话后旧会话的 cwd 不再可信；root 先留着，等 resolve 给出新结果再换
    commit({ ...state, linkRoot: link, sessionCwd: switched ? null : state.sessionCwd })
  },

  /** 按优先级逐档校验候选根，把第一个可用的落成 Root */
  async resolve(): Promise<void> {
    const mine = ++token
    const candidates: Candidate[] = []
    if (state.linkRoot) candidates.push({ root: state.linkRoot, source: 'link' })
    const remembered = rememberedFor(attached)
    if (remembered && remembered !== state.linkRoot) candidates.push({ root: remembered, source: 'remembered' })
    // 第三档交给宿主回落：显式传 null 才能拿到会话 cwd（省略 root 会被当成"沿用当前根"）
    candidates.push({ root: null, source: 'session' })

    let failure: FolderState['error'] = null
    for (const candidate of candidates) {
      if (candidate.root && !isAbsolutePath(candidate.root)) {
        failure = failure ?? { root: candidate.root, reason: 'not-absolute' }
        continue
      }
      try {
        const value = await api.roots(candidate.root === null ? { root: null } : { root: candidate.root })
        if (mine !== token) return
        info = value
        const root = typeof value.cwd === 'string' && value.cwd ? value.cwd : null
        commit({
          root,
          source: root ? candidate.source : null,
          sessionCwd: sessionCwdFrom(value, candidate.source === 'session' ? root : state.sessionCwd),
          linkRoot: state.linkRoot,
          error: failure,
          ready: true
        })
        return
      } catch (cause) {
        if (mine !== token) return
        failure = failure ?? { root: candidate.root ?? '', reason: reasonOf(cause) }
      }
    }

    if (mine !== token) return
    commit({ ...state, root: null, source: null, sessionCwd: null, error: failure, ready: true })
  },

  /**
   * Open Folder：校验通过后按会话记住并切换。返回 false 时 `error` 说明原因，
   * 当前 Root 保持不变（打不开就不要把用户已经打开的目录弄丢）。
   */
  async openFolder(abs: string): Promise<boolean> {
    const wanted = typeof abs === 'string' ? abs.trim() : ''
    const mine = ++token
    if (!wanted || !isAbsolutePath(wanted)) {
      commit({ ...state, error: { root: wanted || abs, reason: 'not-absolute' }, ready: true })
      return false
    }
    try {
      const value = await api.roots({ root: wanted })
      if (mine !== token) return false
      const root = typeof value.cwd === 'string' && value.cwd ? value.cwd : null
      if (!root) {
        commit({ ...state, error: { root: wanted, reason: 'enoent' }, ready: true })
        return false
      }
      info = value
      remember(attached, root)
      // 手动打开之后，本次链接不再参与优先级，否则刷新会回到链接里的目录
      commit({
        root,
        source: 'remembered',
        sessionCwd: sessionCwdFrom(value, state.sessionCwd),
        linkRoot: null,
        error: null,
        ready: true
      })
      return true
    } catch (cause) {
      if (mine !== token) return false
      commit({ ...state, error: { root: wanted, reason: reasonOf(cause) }, ready: true })
      return false
    }
  },

  /** 忘掉某个会话记住的目录；当前打开的目录不因此改变，下次解析才回落 */
  forget(sessionId?: string): void {
    const id = sessionId ?? attached
    if (!id) return
    const memory = readMemory()
    if (!(id in memory.bySession)) return
    delete memory.bySession[id]
    writeMemory(memory)
  }
}

// 所有 api/* 请求默认带上当前 Root；显式给了 `root` 的请求（例如校验候选根）不被覆盖
setRootProvider(() => state.root)
