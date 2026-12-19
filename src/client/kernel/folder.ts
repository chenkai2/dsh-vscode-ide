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

/**
 * 这次换根是谁发起的：
 *   - `open`：用户选了目录（Open Folder）；
 *   - `link`：`?folder=` 首次生效，或会话未变时解析改掉了 root；
 *   - `session`：跟随 DSH 会话切换。
 */
export type SwitchReason = 'open' | 'link' | 'session'

/** 守卫看到的换根请求：只有在两个目录之间换时才出现（两端都非空且不同） */
export type SwitchRequest = { root: string; previous: string; reason: SwitchReason }

export type FolderSwitch = {
  root: string | null
  previous: string | null
  source: FolderSource | null
  reason: SwitchReason
  epoch: number
}

/**
 * 换根前的否决钩子：返回 false（或抛错）就放弃这次切换。
 *
 * 换根会清掉编辑器标签，所以「有未保存改动要不要继续」必须在 `root` 提交**之前**问，
 * `onSwitch` 太晚了 —— 那时标签已经被清掉。
 */
export type SwitchGuard = (next: SwitchRequest) => boolean | Promise<boolean>

/**
 * `openFolder` 的结果：`ok` 已切换 / `vetoed` 被守卫否决 / `failed` 校验失败（`error` 已写）。
 * 三值分开是因为「用户取消」不能和「目录打不开」共用一条失败日志。
 */
export type OpenFolderResult = 'ok' | 'vetoed' | 'failed'

const KEY = 'dsv:folder.v1'
const SCHEMA_VERSION = 1

/**
 * `pending`：会话还没挂上时用户选的目录，等第一个 sessionId 出现后迁移进 `bySession`。
 * 单独一个字段，不占 `bySession` 的真实会话键空间（也不受 `forget(sessionId)` 影响）。
 *
 * TTL 从「选择那一刻」起算，到期即放弃这次选择并回落到会话 cwd。也就是说：选完就把页面关掉、
 * 隔天再开会话时不该被它顶掉；反过来，页面一直开着但过了 10 分钟才点进会话，那次选择也已经作废。
 */
type FolderMemory = { version: number; bySession: Record<string, string>; pending?: { path: string; at: number } }

/** 待认领位最多活 10 分钟：选完目录就关掉页面，隔天再开会话时不该被它顶掉会话 cwd */
const PENDING_TTL_MS = 10 * 60 * 1000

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
    const rawPending = parsed.pending as unknown
    const pendingPath = rawPending && typeof rawPending === 'object' && typeof (rawPending as { path?: unknown }).path === 'string' ? (rawPending as { path: string }).path : ''
    const pendingAt = rawPending && typeof rawPending === 'object' && typeof (rawPending as { at?: unknown }).at === 'number' ? (rawPending as { at: number }).at : 0
    const fresh = pendingPath && isAbsolutePath(pendingPath) && Date.now() - pendingAt < PENDING_TTL_MS
    const pending = fresh ? { path: pendingPath, at: pendingAt } : undefined
    return { version: SCHEMA_VERSION, bySession, pending }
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
  const memory = readMemory()
  if (!sessionId) {
    // 会话还没挂上：先存待认领位。否则 attach 之后那次 resolve 会按「无记忆」回落会话 cwd，
    // 把用户刚选的目录顶掉（既没切换也没记住）。
    memory.pending = { path: root, at: Date.now() }
    writeMemory(memory)
    return
  }
  memory.bySession[sessionId] = root
  // 更新的选择已经落到真实会话上，旧的待认领值不再有资格顶替它
  delete memory.pending
  writeMemory(memory)
}

/**
 * 认领 attach 之前选的目录：迁移到真实 sessionId 并清掉 pending，只认领一次。
 *
 * @param sessionId 刚挂上的会话。
 * @returns 是否发生了迁移。
 */
function claimPending(sessionId: string): boolean {
  const memory = readMemory()
  if (!memory.pending) return false
  memory.bySession[sessionId] = memory.pending.path
  delete memory.pending
  writeMemory(memory)
  return true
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
/** 上一次解析之后会话换过：下一次 resolve 是在跟随新会话，不是在换目录 */
let followSession = false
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
 *
 * `reason === 'session'` 直接放行且**不调用**守卫：会话切换在 DSH 侧已经完成、回不去，
 * 拦下来只会让旧 root 粘住新会话 —— 远端镜像根会落到新工作区之外，之后每个请求都被宿主拒绝，
 * 而否决路径不写 `error`，界面既没提示也没有入口再触发一次解析。所以这里不是「问了但忽略」。
 * 多个守卫按注册顺序执行、全部通过才放行；抛错按否决处理。
 */
async function beforeSwitch(
  next: { root: string | null; previous: string | null },
  reason: SwitchReason
): Promise<boolean> {
  if (!next.previous || !next.root || next.previous === next.root) return true
  if (reason === 'session') return true
  const request: SwitchRequest = { root: next.root, previous: next.previous, reason }
  for (const guard of guards) {
    try {
      if (!(await guard(request))) return false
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
function commit(next: FolderState, reason: SwitchReason = 'link') {
  const previous = state
  const switched = previous.root !== next.root
  state = next
  if (!switched) {
    emit()
    return
  }
  epoch += 1
  emit()
  const signal: FolderSwitch = { root: next.root, previous: previous.root, source: next.source, reason, epoch }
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
   * `reason` 说明是谁发起的：`session` 表示跟随会话切换，订阅者据此决定要不要提示用户。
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
   * 会话切换（`reason: 'session'`）不经过守卫；多个守卫全部通过才切换；返回的注销函数把它移除。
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
    // attach 之前选的目录：迁移到真实会话，后续 resolve 会把记住的它排在会话 cwd 之前
    if (switched && session) claimPending(session)
    // 会话换了**且此刻确实开着某个目录**：这次 root 变化是会话推动的，不能按「换目录」问用户。
    // 还没开目录时（首次挂载、上次解析失败）换根不涉及丢弃标签，仍按 link 处理。
    if (switched && state.root) followSession = true
    // 换会话后旧会话的 cwd 不再可信；root 先留着，等 resolve 给出新结果再换
    commit({ ...state, linkRoot: link, sessionCwd: switched ? null : state.sessionCwd })
  },

  /** 按优先级逐档校验候选根，把第一个可用的落成 Root */
  async resolve(): Promise<void> {
    const mine = ++token
    // 会话换过就是在跟随新会话（不问用户）；否则是链接/记忆或宿主抖动改的 root
    const reason: SwitchReason = followSession ? 'session' : 'link'
    const candidates: Candidate[] = []
    if (state.linkRoot) candidates.push({ root: state.linkRoot, source: 'link' })
    const remembered = rememberedFor(attached)
    if (remembered && remembered !== state.linkRoot) candidates.push({ root: remembered, source: 'remembered' })
    // 第三档交给宿主回落：显式传 null 才能拿到会话 cwd（省略 root 会被当成"沿用当前根"）。
    // 还没有会话时这一档必然被宿主以 409（no-workspace）拒掉，控制台每次加载都会红一条；
    // 此时也没有会话 cwd 可回落，直接不问。
    if (attached) candidates.push({ root: null, source: 'session' })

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
        if (!(await beforeSwitch({ root, previous: state.root }, reason))) return
        if (mine !== token) return
        followSession = false
        info = value
        commit({
          root,
          source: root ? candidate.source : null,
          sessionCwd: sessionCwdFrom(value, candidate.source === 'session' ? root : state.sessionCwd),
          linkRoot: state.linkRoot,
          error: failure,
          ready: true
        }, reason)
        return
      } catch (cause) {
        if (mine !== token) return
        failure = failure ?? { root: candidate.root ?? '', reason: reasonOf(cause) }
      }
    }

    if (mine !== token) return
    // 全档失败也算这次跟随结束：会话已经处理过，不必让下一次 resolve 继续按会话对待
    followSession = false
    commit({ ...state, root: null, source: null, sessionCwd: null, error: failure, ready: true }, reason)
  },

  /**
   * Open Folder：校验通过后按会话记住并切换。
   *
   * `failed` 时 `error` 说明原因，`vetoed` 时什么都不改（用户选择「先不换」，不该显示成失败），
   * 两种情况当前 Root 都保持不变（打不开就不要把用户已经打开的目录弄丢）。
   */
  async openFolder(abs: string): Promise<OpenFolderResult> {
    const wanted = typeof abs === 'string' ? abs.trim() : ''
    const mine = ++token
    // 用户明确选目录，接手的就不再是「跟随会话」：之后若再有解析改 root，仍要问守卫
    followSession = false
    if (!wanted || !isAbsolutePath(wanted)) {
      commit({ ...state, error: { root: wanted || abs, reason: 'not-absolute' }, ready: true }, 'open')
      return 'failed'
    }
    try {
      const value = await api.roots({ root: wanted })
      if (mine !== token) return 'failed'
      const root = typeof value.cwd === 'string' && value.cwd ? value.cwd : null
      if (!root) {
        commit({ ...state, error: { root: wanted, reason: 'enoent' }, ready: true }, 'open')
        return 'failed'
      }
      // 否决时连 error 都不写：用户的选择是「先不换」，不该在界面上变成一次失败
      if (!(await beforeSwitch({ root, previous: state.root }, 'open'))) return 'vetoed'
      if (mine !== token) return 'failed'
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
      }, 'open')
      return 'ok'
    } catch (cause) {
      if (mine !== token) return 'failed'
      commit({ ...state, error: { root: wanted, reason: reasonOf(cause) }, ready: true }, 'open')
      return 'failed'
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
