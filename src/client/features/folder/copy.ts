/**
 * 「打开文件夹」的用户可见文案（单处定义）。
 *
 * 插件语言字典是 `LOCALE_NS = 'dsv'`（`src/client/index.tsx` 的 DICT），那份字典目前只登记了
 * 入口名；命令与面板文案本来就写在各自模块里。这里收成一份常量，按钮与命令面板共用同一份，
 * 改一处即可 —— 命令标题由 `setOpenFolderAction` 注入，不再在内核里另写一遍。
 */

/** 按钮与命令共用的名字：会弹对话框的动作带省略号，跟 `转到文件…` 的约定一致 */
const LABEL = '打开文件夹…'

export const COPY = {
  /** 资源管理器标题栏按钮 + 命令面板同名命令 */
  label: LABEL,
  /** 悬浮说明：点明它只改工作台展示的目录，不动对话的工作区（见 docs/adr/0002） */
  title: '选一个目录作为 Code Space 的 Folder：只影响本工作台，不切换对话的工作区',
  /** 没有 Root 时的空态：两条出路都要说，只提「打开会话」会和上面的按钮打架 */
  emptyState: `还没有 Folder：点上面的「${LABEL}」选一个目录，或在 DSH 里打开一个会话`,
  /**
   * 切换前的一次确认：两个数字都报（会关掉多少、其中多少未保存），
   * 并说清楚草稿能装下的会存进草稿、装不下的留在原处。
   */
  unsavedConfirm: (closing: number, dirty: number) =>
    `切换目录会关闭 ${closing} 个标签（其中 ${dirty} 个未保存）：未保存内容会存入草稿，超过 512 KB 的会留在原处。仍然切换？`,
  /**
   * 会话驱动换根后的非阻塞提示：DSH 那边已经切完，不该用模态去纠结果。
   *
   * 只在确实写进草稿时才说「已存入草稿」；`kept` 那些既没关也没存（草稿装不下），单独点名，
   * 不然用户会以为新目录下的标签就是它们的落点。
   */
  switched: (info: { root: string; closed: number; dirtyClosed: number; kept: number }) => {
    const parts: string[] = []
    if (info.closed > 0) {
      parts.push(
        info.dirtyClosed > 0
          ? `已切换到 ${info.root}，关闭了 ${info.closed} 个旧目录标签（其中 ${info.dirtyClosed} 个未保存，内容已存入草稿）`
          : `已切换到 ${info.root}，关闭了 ${info.closed} 个旧目录标签`
      )
    }
    if (info.kept > 0) {
      parts.push(
        `${info.kept} 个标签超过 512 KB 或草稿写入失败，已保留在原处（它们在新目录下保存会失败，请手动另存）`
      )
    }
    if (parts.length === 0) parts.push(`已切换到 ${info.root}`)
    return parts.join('；')
  },
  /** 挑选器既不返回也不报错（桌面壳窗口被吞）：按「没有选择」收场（秒数由调用方按实际超时传入） */
  pickTimeout: (seconds: number) => `目录选择器 ${seconds} 秒没有返回，已按「没有选择」处理`,
  /** 切换失败（内核拒绝、目录消失等） */
  failed: (path: string) => `打开文件夹失败：${path}`
}
