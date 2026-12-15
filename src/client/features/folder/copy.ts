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
  /** 切换前的一次确认：说清楚哪些东西会留下、哪些会真的丢 */
  unsavedConfirm: (count: number) =>
    `有 ${count} 个文件未保存：切换目录会关闭这些标签（未保存内容按草稿保留，超过 512 KB 的不会保留），仍然切换？`,
  /** 会话驱动换根后的一条非阻塞提示：DSH 那边已经切完，不该用模态去纠结果 */
  switchedWithDirty: (root: string, count: number) =>
    `已切换到 ${root}，${count} 个未保存标签已关闭（草稿保留）`,
  /** 同上，但没有未保存内容：只说明关了几个旧目录的标签 */
  switched: (root: string, count: number) => `已切换到 ${root}，关闭了 ${count} 个旧目录的标签`,
  /** 挑选器既不返回也不报错（桌面壳窗口被吞）：按「没有选择」收场（秒数由调用方按实际超时传入） */
  pickTimeout: (seconds: number) => `目录选择器 ${seconds} 秒没有返回，已按「没有选择」处理`,
  /** 切换失败（内核拒绝、目录消失等） */
  failed: (path: string) => `打开文件夹失败：${path}`
}
