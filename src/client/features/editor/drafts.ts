/**
 * 未保存草稿（hot exit 的地基）。
 *
 * 存在 localStorage（`dsv:drafts.v1`）——插件被卸载时不会误删其它插件的存储，
 * 重装后草稿还在。每条带上「这份草稿是基于哪个磁盘版本」的 size/mtime，
 * 用来判断打开时磁盘有没有被动过。
 *
 * 预算：单条 512 KB、总量 4 MB，超了按时间淘汰最旧的。
 */

const KEY = 'dsv:drafts.v1'
/** 单条草稿的上限；超过它的内容 putDraft 会拒收（调用方据此不关标签） */
export const DRAFT_MAX_ENTRY = 512 * 1024
const MAX_TOTAL = 4 * 1024 * 1024

export type Draft = {
  text: string
  at: number
  /** 草稿基于的磁盘文件大小 */
  size: number
  /** 草稿基于的磁盘文件 mtime */
  mtimeMs: number
}

type Store = Record<string, Draft>

function read(): Store {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Store) : {}
  } catch {
    return {}
  }
}

/** 写入整份草稿表；配额满/存储不可用时返回 false（调用方据此决定能不能丢内容） */
function write(store: Store): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(store))
    return true
  } catch {
    // 配额满了：这条草稿没落盘，调用方不能当成「已保留」
    return false
  }
}

/** 按时间保留最近的，直到总量回到预算内 */
function trim(store: Store): Store {
  const entries = Object.entries(store).sort((a, b) => b[1].at - a[1].at)
  const next: Store = {}
  let total = 0
  for (const [key, draft] of entries) {
    total += draft.text.length
    if (total > MAX_TOTAL) continue
    next[key] = draft
  }
  return next
}

export function getDraft(key: string): Draft | undefined {
  return read()[key]
}

/**
 * 存一条草稿。
 *
 * @param key 文件 key（小写绝对路径，见 workspace 的 `keyOf`）。
 * @param draft 内容与它基于的磁盘版本。
 * @returns 是否真的落盘：单条超过 512 KB 或存储写入失败时为 false，
 *   调用方（关闭标签/切换 Root）据此决定不能丢这份内容。
 */
export function putDraft(key: string, draft: Draft): boolean {
  if (draft.text.length > DRAFT_MAX_ENTRY) return false
  const store = read()
  store[key] = draft
  return write(trim(store))
}

export function removeDraft(key: string) {
  const store = read()
  if (store[key]) {
    delete store[key]
    write(store)
  }
}

export function clearDrafts() {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* ignore */
  }
}

export function draftCount(): number {
  return Object.keys(read()).length
}
