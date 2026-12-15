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

/**
 * 换根前的否决钩子：返回 false（或抛错）就放弃这次切换。
 *
 * 换根会清掉编辑器标签，所以「有未保存改动要不要继续」必须在 `root` 提交**之前**问，
 * `onSwitch` 太晚了 —— 那时标签已经被清掉。
 */
export type SwitchGuard = (next: { root: string | null; previous: string | null }) => boolean | Promise<boolean>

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
      if (typeof value === 'string' && isAbsolutePath(value)) bySession[id] = value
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

/**
 * 绝对路径判定：POSIX `/x`、盘符 `C:\x` / `C:/x`、UNC `\\server\share\x`。
 *
 * 宿主用 node 的 `path.isAbsolute` 复核，这里只需不把合法形态判成相对。只认 `/` 开头
 * 会让 Windows 上 `C:\Users\x` 被判成相对路径 —— Open Folder 与 `?folder=` 直接不可用，
 * 记忆里的路径也会在读取时被丢弃。
 */
function isAbsolutePath(value: string): boolean {
  if (value.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (/^\\\\[^\\/]+[\\/][^\\/]+/.test(value)) return true
  return false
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
    case 'outside-remote-workspace':
      return '不在当前远程工作区内：请先新建指向该目录的远程工作区'
    case 'outside':
      return '路径越出了当前目录'
    case 'remote':
      return '远程连接失败：请检查 SSH 是否可用'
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
const guards = new Set<SwitchGuard>()

function emit() {
  for (const listener of listeners) listener()
}

/**
 * 决定这次换根是否放行。
 *
 * 只在「一个目录换到另一个目录」时问：`previous` 为 null 是首次解析（没有旧目录可丢），
 * `root` 为 null 是解析失败（没有新目录可切、标签也不动），两者都不涉及清掉正在打开的标签。
 * 多个守卫按注册顺序执行、全部通过才放行；抛错按否决处理。
 */
async function beforeSwitch(next: { root: string | null; previous: string | null }): Promise<boolean> {
  if (!next.previous || !next.root || next.previous === next.root) return true
  for (const guard of guards) {
    try {
      if (!(await guard(next))) return false
    } catch (error) {
      console.warn('[dsh-vscode-ide] folder 换根守卫抛错，按否决处理', error)
      return false
    }
  }
  return true
}

/**
 * 落盘一次状态并广播换根。
 *
 * 不变量：**任何改变 root 的路径都必须先过 `beforeSwitch`**。订阅者（features）收到信号后会关闭
 * 全部标签并标注旧终端，那是不可逆的；`resolve()` 与 `openFolder()` 两处调用点已经 await 过守卫，
 * 新增第三条换根路径时同样要接上，否则未保存的标签会被静默清掉。
 */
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

  /**
   * 注册换根前的否决钩子（例如「有未保存改动，仍要切换吗」）。
   * 多个守卫全部通过才切换；返回的注销函数把它移除。
   */
  setBeforeSwitch(guard: SwitchGuard): () => void {
    guards.add(guard)
    return () => {
      guards.delete(guard)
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
        const root = typeof value.cwd === 'string' && value.cwd ? value.cwd : null
        // 被否决就整次放弃：root/source/error 原样保留，也不降级到下一档（那等于绕过用户）
        if (!(await beforeSwitch({ root, previous: state.root }))) return
        if (mine !== token) return
        info = value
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
      // 否决时连 error 都不写：用户的选择是「先不换」，不该在界面上变成一次失败
      if (!(await beforeSwitch({ root, previous: state.root }))) return false
      if (mine !== token) return false
      info = value
      remember(attached, root)
      // 手动打开后，本次加载内的后续 resolve 不再让链接压过记忆；刷新属于新的加载，
      // 链接会重新生效（见 GLOSSARY「Link Folder」）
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

  /**
   * 忘掉某个会话记住的目录；当前打开的目录不因此改变，下次解析才回落。
   * 暂无 UI 入口，供后续命令使用（`__dsv` 命令面板接线前不要以为没人调就是死代码）。
   */
  forget(sessionId?: string): void {
    const id = sessionId ?? attached
    if (!id) return
    const memory = readMemory()
    if (!(id in memory.bySession)) return
    delete memory.bySession[id]
    writeMemory(memory)
  }
}

/*
 * 只在 Root 与会话 cwd 不同时才给 api/* 注入 root：宿主收到 root 会多一次 realpath/stat
 * （远端工作区每个请求多一个 SFTP 往返）。默认场景（用户没换过目录）两者相同，注入就是白花钱；
 * 会话 cwd 未知（旧宿主）时按「不同」处理，宁可多带也不能让请求落回错的目录。
 * 显式给了 `root` 的请求（例如校验候选根）不受这里影响。
 */
setRootProvider(() => (state.root && state.root !== state.sessionCwd ? state.root : null))
