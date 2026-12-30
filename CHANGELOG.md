# Changelog

All notable changes to this project are documented here.
Format loosely follows [Keep a Changelog](https://keepachangelog.com/); versions are semver.

Per-release cadence: feature work lands on `main` without version bumps; the version and the git tag are created
only when a release is actually published. Intermediate iterations are collapsed into the release they belong to.
Unreleased entries accumulate under `## Unreleased` and are folded into the version they ship with.

Version format: `MAJOR.MINOR.PATCH` where **PATCH starts at 10** (10, 11, 12 … 99) and always has two digits.
When patch reaches 99 the minor is bumped and patch restarts at 10 (`1.1.99` → `1.2.10`).

## 1.1.24 — 2026.12.27

### Changed

- 适配 DeepSeek Harness 0.4.x：`engines.dsh` 放宽到 `>=0.1.3-alpha.2 <0.5.0-0`（原 `<0.4.0-0` 把 0.4.0-rc.1 判为不兼容，插件会被跳过）
- 合入上游 1.1.18（2026.12.28）：同为支持 DSH 0.4.0-rc.1 把 `engines.dsh` 上界放宽到 `<0.5.0-0`，
  与本版 1.1.24 的改动一致，无额外代码差异
- 合入上游 1.1.17：`remote-ssh` 为 0.2.2-rc.2 之前的宿主补回「只注入 `connection`」的回落；
  启动时不再探测远程连接（`RemoteProbe` 移除，打开「远程」面板时才拉取配置）；
  重启后恢复标签页改为等 sessionId 就绪再读文件（避免启动时 `api/read` 409）

## 1.1.23 — 2026.12.20

### Fixed

- 远端扫描超时只放弃本地等待、远端 `find`/`git` 仍在跑并留下孤儿进程，且把「没扫完」报成「没有仓库」：
  扫描脚本加 12s 硬上限 watchdog（进程组自检后才 kill），超时会关闭 channel、保留已找到的仓库并标 `truncated`；
  没有仓库但 `truncated` 时界面说「扫描失败或超时」，不再说「仓库太多」
- 扫描的 watchdog 子进程继承了 SSH channel 的 stdout，导致**成功的扫描也要等满 12 秒**并留下孤儿 `sleep`：
  后台子 shell 改为 `>/dev/null 2>&1`，退出时连它的 `sleep` 一起收（实测 12.1s → 0.3s）
- 「有候选目录但一个都没解析成仓库」（git 不可用 / 属主不同 / 仓库损坏）现在也标 `truncated`，
  与「工作区确实没有仓库」可区分
- 远端空清单时面板不再同时显示「远端没有返回仓库清单」与「扫描失败或超时」两句互相矛盾的解释
- 同一仓库被钉了多条（钉住子目录后又钉了仓库根）时，取消一次即可全清（原来 📌 要点两次）
- 扫描 watchdog 的退出清理改为先收它的 `sleep` 再收子 shell（否则每次成功扫描留一个 12s 的孤儿进程）；
  `mktemp` 兜底路径改用 `$RANDOM`（BSD `date` 不支持 `+%N`）
- 扫描状态新增「真正扫到的仓库数」，面板据此区分「扫描失败/超时」与「仓库太多」——之前把兜底占位仓库
  算进了数量，失败时反而提示「仓库太多」
- 关闭工作区后，在飞的扫描不再把上一个工作区的仓库画回来（`rescan` 也参与 workspace epoch）
- 全折叠时主仓库不再占轮转名额（每轮固定「主仓库 + 5 个折叠仓库」）；放弃更改的完成提示改为
  真实计数「已还原 N 个 · 删除 M 个」；钉住对话框不再对同一仓库重复列出「扫描到」一行
- 越界 `gitDir` 由 500 改为 **400 `bad-argument`**（`withGitDir` / `ref` / `branch` 三类参数错误一并修）
- 远端缺 `git` / `find` 时静默返回空清单、日志零记录：脚本开头 `command -v` 守卫（退出码 4/5/6）+ 结尾
  `@@stat cand/ok` 统计，`cand>0 && ok=0` 也会落日志
- 嵌套仓库语义本地/远端相反：统一为「命中仓库即不再往该仓库内部下探」（submodule 不再被当成独立仓库重复提交）
- **既有安全缺陷**：远端 `git/discard` 的 `untracked` 只挡前导 `..`，`x/../../victim.txt` 能删到工作区之外；
  现在逐段校验 + 规范化前缀校验，并按远端实际结果计数（`rm -f` 恒 0 导致 `removed` 不可信）
- SSH 断开时 `git/repos` 因先做远端 root 校验而 500，降级分支不可达：`root === sessionCwd` 时跳过该校验
  （该值来自会话本身），其它 root 仍校验
- 切换远端工作区后显示上一工作区的分支与改动、新工作区首个状态请求被吞掉：加 workspace epoch，`attach` 换根时
  作废在途请求，`fetchRepo` 在 await 前后比对代次
- 本地钉住「仓库里的子目录」后 📌 永远取消不掉（adopt 改了仓库 key 却没回写钉子）：保留 `pinKey` 并把钉子合回
  同一仓库，`unpin` 按解析后的身份比较
- >10 个仓库时轮询整体失效（全部折叠后连主仓库都不刷新）：改为「主仓库每轮 + 展开项 + 折叠组轮转切片」
- 编辑器「与 HEAD 比较」按文件所属仓库取 target（多仓库工作区根不是仓库时不再直接报错）
- 删掉已成死分支的 `unsupported` 文案，补 `outside` / `bad-argument` 的说明；远端根标签不再把相对路径写成 `/app`

### Added

- 远端工作区的源码管理也支持多仓库：宿主在远端一次 SSH 内 `find` + `git rev-parse` 规范化，返回
  `{root, name, gitDir}`；客户端按 `{root: 工作区根, gitDir}` 寻址，不再把远端绝对路径当 `root` 回传。
  扫描规则与本地一致（3 层内、跳过依赖目录、50 个上限），远端预算放宽到 10 秒，超时保留已找到的结果
- 远端「钉住仓库」：可以钉扫描漏掉的仓库（仅限工作区内），按 `gitDir` 去重，旧格式（本地绝对路径数组）
  自动迁移；远端根取不到时旧钉子保留、下次重扫再换算

### Fixed

- 远端 `gitDir` 越界：宿主 `withGitDir` 现在拒绝含 `..` 的路径（客户端也会拒，但宿主是最后一道门）
- 刚 `git init` 的空仓库在远端会让整条 `git/status` 报错（`rev-parse --abbrev-ref HEAD` 无兜底），
  现在与本地一样退成 `HEAD`
- 远端只读命令补 `-c safe.directory=*`，与本地一致的「读得到、写不放行」边界

## 1.1.22 — 2026.12.20

### Added

- 源码管理支持**一个工作区里多个 Git 仓库**：`git/repos` 在根下最多扫 3 层（跳过 `node_modules`、
  `vendor`、`dist`、`build`、`.cache`、`target` 与符号链接，上限 50 个仓库 / 5 秒），每个仓库一个分组，
  各自独立的分支、改动数、提交框与推送；折叠的分组不轮询，可见的每 5 秒刷新，并发上限 4。
  「选择仓库目录…」改为**钉住**某个仓库（存 `dsv:git.pinned.v1`，按工作区根分开），与扫描结果按 realpath 去重；
  旧的 `dsv:git.root.v1` 自动迁移成一条钉住项
- 仓库扫描不可用时（`git/repos` 404，或远端会话）自动退回单仓库模式，不弹窗、只 warn 一次

### Fixed

- 服务器上仓库属主与 DSH 运行账号不同时，git 拒绝访问（`detected dubious ownership`），插件把这句翻成
  「不是 Git 仓库」，面板还会多挂一个 `HTTP 502`。现在只读操作带 `-c safe.directory=*` 可以正常查看；
  写操作**不**自动放行（`.git/hooks` 会以 DSH 账号执行），返回 `git-dubious-ownership` 并给出可直接粘贴的
  `git config --global --add safe.directory <path>`
- git 错误按 `git-missing` / `git-dubious-ownership` / `git-failed` / `no-repo` 分类显示（中英文 git 输出都认），
  面板不再把所有失败都说成「不是 Git 仓库」
- `lib/host/routes.js` 缺 4 个 import，导致「检出提交」「创建分支」必定 500（ReferenceError）

## 1.1.21 — 2026.12.20

### Changed

- 拿不到宿主准入时的告警同时写 `~/.dsh/code-space-remote.log`：`dsh web` 默认没有 console exporter，
  `logger.warn` 只进内存环形缓冲，stdout 与日志文件都看不到，这条线索正好是排查「远程面板为什么 403」用的
- `trustedHosts` 采样补一档：启动参数为空时读 `connection` 实例上的 `trustedHosts`（即 config 生效后的列表），
  与宿主载体栅栏同源，不新增信任面

## 1.1.20 — 2026.12.20

### Fixed

- 部署用 `cordis.patch.yml` 的 `connection.config.trustedHosts` 配可信域时，`/remote-ssh/api/*`
  一律 403 `untrusted host`：宿主准入的兜底一直在静默失效 —— `ctx.inject(['connection'])` 不够，
  cordis 会在 `connection.admit()` 内部解析嵌套服务时抛 `without inject`，被 `catch` 吞成 null，
  于是只看得到 `--trusted-host`。改为同时 inject `connection.authentication`，并在拿不到宿主准入时
  打一次告警说明「只按 `--trusted-host` 判定」
- 内置远程层在解析不到 `@deepseek-ai/dsh-tools` 的机器上整层挂载失败（路由 404）：声明工具的能力改为
  可选，缺这个包时跳过模型工具注册，路由与面板照常可用

## 1.1.19 — 2026.12.20

### Changed

- 启动时不再探测远程连接：`listProfiles` 改由打开「远程」面板时触发（反向代理部署上该接口返回 403，
  每次加载都在控制台留一条无意义的错误）

### Fixed

- 加载时 `api/roots` 的 409（`no-workspace`）：还没有会话时不再请求会话根——`folder.resolve()`
  跳过「会话回落」这一档，终端面板的轮询也等会话出现后再开始

## 1.1.18 — 2026.12.20

### Fixed

- 「打开文件夹」在反向代理 / 远程访问部署下仍然打不开：宿主编译的选择器后端是 `browse` 时
  `uiWorkspace.pickDirectory()` 必然被拒（`directoryPicker.pick needs the native capability`）。
  现在读页面上 `__DSH_DIRECTORY_PICKER_BACKEND__` 的 `kind`，`browse` 直接走应用内目录浏览
  （复用「添加工作区」那套 `DirectoryFlow`），`native` 失败也按同一个错误特征退回浏览，不再把内部
  capability 错误抛给用户；`__dsv.probe()` 的 `features.folder.picker` 会显示当前后端

## 1.1.17 — 2026.12.20

### Fixed

- 「打开文件夹」点了没反应、控制台报「没有可用的目录选择器」：插件根 ctx 只 inject 了 `uiSession`，
  `dshService('uiWorkspace')` 取不到服务。改为按远程流程的同一套办法在运行时
  `dshInject(['slots','uiWorkspace'])` 拿实例并交给挑选器；`__dsv.probe()` 的 `features.folder.picker`
  会显示最终走的是桌面桥还是 `uiWorkspace`

## 1.1.16 — 2026.12.19

### Changed

- 合入上游 1.1.15 / 1.1.16：发布元数据仍指向自己的 scope 与仓库（`@chenkai114/dsh-vscode-ide` / `chenkai2`），
  与上游同名包互不影响
- 支持 DSH 0.3.0-rc.2：`engines.dsh` 上界从 `<0.3.0-0` 放宽到 `<0.4.0-0`（下界不变）。对照 0.3.0 的升级指南核过：
  我们用的插槽（`sidebar.panellist` / `settings.section` / `conversation.session.header.actions` /
  两处 `directoryFlow`）都还在；`connection.admit()` 仍是 `/api` 网关用的同一道准入（内部改为
  `isTrustedRequest` + 认证服务）；`webStartup` / `webRuntime` 已移除，信任判定自动走 `admit` 回落；
  `webServer.register` 新默认 `auth: 'required'`，我们沿用默认 —— 从 DSH 页面发起的同源请求带 Peer，不受影响
- 客户端按 React 19 编译：`react` / `react-dom` 的 peer 范围改为 `^18.2.0 || ^19.3.1`，
  `@types/react` / `@types/react-dom` 升到 19.3（DSH 0.2.3-alpha.2 起提供 React 19，不再支持 18）。
  代码没有用 React 19 移除的 API，`tsc` 与构建通过

### Fixed

- 侧栏入口不再触发 `layout.selectPanel: main panel "dsv.launcher" is not registered`：本插件是自绘窗口，
  没有 main 槽位，而 0.3.0 的侧栏会把每一行都当成主面板去选中。入口按钮改为拦住冒泡；入口位置设为
  「会话顶部」或「关闭」时不再注册侧栏那一行（此前会留下一个点了就报错的空行）（#15，chenkai2）

## 1.1.15 — 2026.12.17

### Changed

- 包名改为 `@chenkai114/dsh-vscode-ide`（自己维护的 scope）。上游 `dsh-vscode-ide` 归 `dshcodespace`，
  同名包无法由本仓库发布，两者是独立的包；`install.mjs` 与冒烟断言改为从 `package.json` 读名字
- Root 不再只来自会话 cwd：任意 `api/*` 请求可携带 `root`，宿主按「绝对路径 / 存在 / 是目录 / `realpath`」
  校验后以它为解析基准，**不做路径白名单**（ADR-0001）；不带 `root` 的请求仍回落到会话 cwd
- 切换 Root 时若还有未保存的改动会先确认；切换完成后关闭全部标签页
- 打不开的路径（不存在 / 没权限 / 是文件）只在顶部红条提示，并按下一级来源降级，URL 参数保留

### Added

- GitHub Actions 发布工作流（`.github/workflows/publish.yml`）：npm Trusted Publishing（OIDC，无需 token），
  由 GitHub Release 或手动触发；带 `release:check`（只允许前进一步，防止空号）与 `prepublishOnly` 本地发布护栏
- `?folder=<绝对路径>` 直达：带这个参数的 URL 打开 Code Space 时自动指向该目录。优先级为 `?folder=` >
  上次手动打开（按会话记忆）> 会话工作区；参数只对本次加载有效、不写入记忆，只认 `folder` 这个名字
- **Open Folder**：资源管理器标题栏与命令面板各一个入口，复用 DSH 的目录选择器（本机是系统对话框）；
  单根、替换语义，打开的目录不会登记成 DSH 工作区（ADR-0002）
- 没有会话时也能用 `?folder=` 打开工作台浏览与编辑文件；本地终端、Git、内容搜索同样可用，只有 SSH 终端需要远程工作区

## 1.1.14 — 2026.12.11

### Fixed

- 编辑器热加载的四个跟进项（#11）：
  1. 「保存全部」的聚合确认若停留超过 5 秒，写盘前会重新探测磁盘；等待期间又被改过、且不在确认名单里的文件
     改为跳过并提示，不再按过期的探测结果静默覆盖；
  2. 点开文件时带的强制检查不再被在途的那一轮吞掉——撞上时排队补跑一次，失败退避期里点开也能立刻刷新；
  3. 超大文件（> 2 MiB）的「磁盘回到基线」判断移到 oversize 短路之前，冲突标记不会因短路而残留；
  4. 「已取消保存 / 已取消保存全部」这类用户操作的提示获得 4 秒静默期，不再被后台轮询的「磁盘已变更」
     在约 2 秒后顶掉。

- 右侧分屏在「预览标签被替换」后静默空白：预览替换走 `forceClose`，它销毁了模型却没有松开分屏，
  `secondary` 仍指向一个已销毁模型（标题还挂着文件名，编辑器已空）。现在 `close` / `forceClose` /
  `closeAll` 共用同一处松开逻辑（#9）
- 编辑器：已打开的文件在磁盘上被外部改动（`git checkout` / `git pull` / 别的编辑器或 agent 写盘）后
  不再需要关掉标签重开。窗口重新获得焦点、页面重新可见、从速览恢复以及 3 秒一次的低频轮询都会比对
  `stat` 的 `{size, mtimeMs}`：干净标签直接按磁盘内容重载（保持光标与滚动、清掉草稿），脏标签只记冲突、
  绝不覆盖用户内容（#8）
- 脏标签遇到外部改动时，标签上标出「磁盘已变更」并提供「重新加载」入口（右键菜单与命令面板同样可用）；
  这类标签保存前必须先确认，不会静默把旧内容写回去覆盖外部修改（#8）
- 保存前的冲突判定不依赖后台检查留下的标记：每次保存都会重新 `stat` 一次磁盘版本，所以后台轮询还没跑到
  （页面不可见、窗口关闭、退避期内）时按 Ctrl+S 也不会静默覆盖外部改动（#8）
- 「保存全部」按真实写盘结果计数，冲突文件聚合成一次确认，取消的不会再被算成「已保存 N 个文件」
- 自动刷新失败（宿主 API 不可用、`EACCES`、403 等）时给一次「自动刷新暂时不可用」的提示，不再无声失效；
  工作台窗口关闭后也不再继续轮询磁盘
- 已删除 / 被换成目录的文件不再提供点下去必然失败的「重新加载」入口，提示文案也不再直接抛 Node 原始错误；
  只有**脏**标签保存会重新创建文件（干净标签按保存不再复活被 `git rm` 掉的文件），内容始终保留
- 保存前会重新 `stat` 磁盘版本，所以「磁盘没变」时干净标签按 Ctrl+S **完全不写盘**（不再无谓刷新 mtime）；
  只读标签（超过 2 MiB 已截断）按保存会明确提示「不会写回」，不再静默无操作
- 按磁盘内容重载会清掉该文件的撤销历史（Monaco 固有行为）：后台重载、手动重新加载、以及干净标签按
  Ctrl+S 触发的重载都是如此，Ctrl+Z / 重做回不到重载前的内容；内容其实没变（`touch` / `git checkout`
  到同一份内容）时不重写模型，撤销栈不受影响
- 文件被删除后不再每轮轮询都去 `stat`：按 3s → 6s → 12s → 24s → 封顶 30s 退避，内容留在标签里，
  脏标签保存即重新创建文件（#8）
- 超过 2 MiB 的只读标签只按磁盘版本记账，不再每轮重读 2 MiB（本地与远程一致，远程不再每 3 秒传一次
  2 MiB）；「已截断」的提示也只出一次
- 保存前的版本核对比轮询更保守：拿不到 `mtime` 时一律要求确认（轮询那边只是多重读一次，能自愈），
  避免「新客户端 + 旧宿主」这类组合在远程工作区静默覆盖外部改动
- 远程工作区的 `read` / `write` 现在回填服务端真实 `mtime`（各多一次 SFTP `stat`，相对整文件传输可忽略）；
  此前 `read` 固定返回 0、`write` 返回本机 `Date.now()`，与 `stat` 的服务端时间永不相等，导致远程
  「磁盘没变」这个判定恒为假 —— 每个干净标签每 3 秒整文件重读一次，脏标签每次 Ctrl+S 都弹覆盖确认
- 干净标签在磁盘变了时按 Ctrl+S 会按磁盘内容重载，而不是把打开时的旧内容写回去覆盖外部修改
- 冲突提示不再每轮重复弹出（只在新发现冲突时提示一次）；「保存全部」复用探测结果，远程不再对每个文件
  探两次磁盘；`is a directory` / `too large` 之类的宿主错误码也翻成了中文提示
- 后台检查挂住时（`stat`/`read` 没有超时）不会再把工作台 UI 的刷新永久压住：攒批刷新最多 5 秒就会强制放行

### Known limits

- 远程工作区的 `mtime` 只有秒级（宿主按秒 × 1000 返回），同一秒内、大小不变的两次写入可能漏检；
  本地工作区是毫秒级
- 拿不到 `mtime` 时（旧宿主、或读完到取时间之间文件被删）版本比较退化成只比 `size`：
  此时同一大小的改动检测不到，会等下一次真正改变大小时才同步；保存前会先要求确认一次
  （「无法确认是否被改过」），避免在不知道磁盘状态时静默覆盖
- 保存前的磁盘校验与写盘之间仍有毫秒级窗口，外部写入撞进这个窗口仍可能被覆盖。彻底消除需要宿主支持
  compare-and-swap（写入时带 expected size/mtime，不一致就返回冲突），而本 issue 限定不新增后端 API

## 1.1.13 — 2026.11.22

### Fixed

- 「添加工作区」默认落在**本地目录**，并且只在切到「远程目录」时才请求连接列表：远端 API 不可用
  或很慢的部署（远程访问 / 反向代理 + 只配了 `connection.trustedHosts` 的机器）不会再被一个用不到的
  请求拖住 8 秒，也不会把「读取连接列表失败」显示在本地目录页
- 首次打开对话框仍会发一次 `listProfiles`：`mode` 的初始值还是 `remote`，打开时触发的效果会先看到
  这一帧的值。初始值改成 `local` 后与上面的描述一致
- 本地与远端的错误分开记录，只在各自的标签页显示；远端失败提供「重试」，切回本地即消失
- 应用内目录浏览不再隐藏点目录：服务器上的 home（`/root`）常常只有 `.cache`/`.config`/`.npm`，
  过滤后会空成「没有子目录」，反而挡住选择
- 深色主题下对话框白底白字：背景用了不存在的令牌 `--dsw-alias-bg-l1`，退化成了 `#fff`。改用
  `--dsw-alias-bg-layer-1`（输入框用 `--dsw-alias-bg-base`），与 DSH 的深色主题一致
- 远程目录在「用 `connection` 配置可信域」的部署上一律 403 `untrusted host`：宿主半边的信任判定只采样
  启动参数（`webStartup`/`webRuntime.trustedHosts`），看不到 `cordis.patch.yml` 里的
  `connection.config.trustedHosts`。现在改为回落到宿主自己的准入（`connection.admit`，`/api` 网关用的
  同一个 fence），只把 403 源站拒绝当成不可信；`x-requested-with` 仍强制，插件自己的凭据模型不变（#5）

### Build

- `package-lock.json` 与 `package.json` 重新同步：此前 4 个直接依赖（`@deepseek-ai/cosmokit`、
  `@deepseek-ai/schemastery`、`@homebridge/node-pty-prebuilt-multiarch`、`yaml`）不在锁文件里，
  `npm ci` 直接 EUSAGE，CI 全红

## 1.1.12 — 2026.11.14

### Fixed

- “添加工作区”的本地目录不再在宿主没有系统选择器时失败：远程访问 / 反向代理部署下 DSH 合成的是应用内浏览
  （`directoryPicker` 能力为 `browse`），旧行为把 `directoryPicker.pick needs the native capability` 直接抛在
  对话框里。现在该标签页会先探测宿主合成的通路：能列目录就渲染应用内目录浏览器（宿主路径、上一级、进入子目录、
  “使用此目录”），系统选择器可用时保持原有按钮与行为
- 目录列表不再滚不动：对话框挂在侧栏/会话的 DOM 里，DSH 侧栏的滚动手势（`scroll-handoff`）会
  `preventDefault` 并滚动自己的滚动区，把列表的原生滚动一起吞掉。现在对话框在本层截住 `wheel`
  （原生监听，早于祖先），并给列表加 `overscroll-behavior: contain`，滚动回到列表本身

### Changed

- 左侧栏入口新增「与导航行一致」样式并作为默认：16px 线条图标 + 文字、透明底、悬停才出浅底，
  打开时只做轻微标记；原来的高亮蓝色按钮保留为可选项，不再是一上来就抢注意力（#3）
- 会话顶部（「对话 / 轨迹」那一排右侧、和「标准模式」同排）新增一个轻量胶囊入口（#3）
- 设置页新增「入口位置」与「入口样式」：位置可选 左侧栏 + 会话顶部（默认）/ 仅左侧栏 / 仅会话顶部 /
  不显示；样式可选 与导航行一致（默认）/ 高亮按钮（1.1.11 及以前）。选「不显示」时仍可用
  `Ctrl+Alt+I` 或命令面板打开

## 1.1.11 — 2026.11.05

### Fixed

- Deleting a file or folder that is already gone no longer fails with a raw `ENOENT`: the host treats a missing
  target as already deleted, and the explorer refreshes the parent folder either way
- A session whose working directory has been deleted or renamed now reports "workspace folder does not exist"
  instead of a bare `ENOENT`

### Changed

- `engines.dsh` now states the supported range explicitly (`>=0.1.3-alpha.2 <0.3.0-0`): DSH 0.2.x, including the
  current prereleases, is covered and 0.3 is not
- README: npm is the primary install path now that `dsh-vscode-ide` is published; the GitHub Release package
  remains as an alternative

## 1.1.10 — 2026.11.01

### Added

- **Content search** as a floating panel (`Ctrl+Alt+Shift+F`, or “在文件中搜索” in the command palette):
  whole-workspace search, results grouped per file with line numbers, click to jump to the line,
  `Aa` / `ab` / `.*` toggles for case sensitivity, whole word and regex; closed with `Esc` or a click outside
- Host search engine: `git grep` inside Git repositories, bounded filesystem walk elsewhere
  (skips `node_modules`/`.git`/build dirs, binary files and files over 1 MB; 500-result cap)
- Remote (SFTP) workspaces report a clear “not supported yet” message instead of hanging
- Editor appearance settings, applied live without reopening tabs: font size (10–24 px), word wrap,
  line numbers, tab width (1–8)
- Kernel API `registerOverlay` for global floating layers that follow the window's lifetime
- **Manual SSH connections**: the “＋SSH” button opens a dialog for host / port / user / key path (or password),
  so the terminal works on first install without a pre-configured `dsh-remote-ssh` workspace.
  Saved hosts live in `localStorage: dsv:ssh.hosts.v1` (no passwords); missing key paths fall back to
  `~/.ssh/id_ed25519`, `id_ecdsa`, `id_rsa`
- Source Control panel restyled after VS Code: branch row with sync/refresh icons, message box with a full-width
  commit button, collapsible “已暂存的更改 / 更改” sections with counts, colour-coded status letters, dim directory
  paths and per-row stage/unstage actions
- Smart “＋SSH”: connects straight away when the session is a remote workspace or exactly one host is remembered;
  the dialog (host list + form) only appears when there are several hosts or none. The `▾` button always opens it
- Graph now draws **connection lanes** (SVG): each active branch is a coloured vertical line, commits sit on their
  lane, so merges/parallel branches read as connected lines. Removed the per-row separator lines and the boxed
  expand arrow (plain small caret); hover info card and click-to-expand behaviour stay
- Source Control **file type icons** (shared Material sprite) in change rows, and a **Graph section**: recent commits
  with author, relative time, and ref badges for the current branch, remotes and tags, plus refresh / fetch / pull /
  push buttons. `git/pull` and `git/fetch` are new host routes (local and remote). The Graph area has a draggable
  top edge (double-click resets to 220px) and its height is remembered in `localStorage: dsv:git.graph.v1`.
  Hovering a commit shows a fixed info card (author, relative time, subject, hash, ref badges); clicking a commit
  expands its changed files, and clicking a file opens the commit's before/after diff in Monaco
  (new `git/commit-info` and `git/commit-file` routes, local and remote)
- Source Control context menu: open diff, stage/unstage, **discard changes** (restores tracked files and deletes
  untracked ones behind a confirmation), copy relative path — backed by a new `git/discard` host route
- Commit dropdown: commit staged / commit all (stage everything first) / commit and push
- Sidebar view tabs can carry an icon; Explorer (`▤`) and Source Control (`⎇`) now show one
- Window: **minimize button in the title bar** (same behaviour as peek — hides the window, `Ctrl+Alt+Q` returns).
  The status-bar “✕ 关闭” button was removed; closing stays available via the title-bar ✕, `Esc`, and the
  sidebar launcher
- **Terminal panel position**: the panel now sits **under the editor inside the editor column** (VS Code style — the
  file tree keeps full height). Drag the divider to resize; drag it all the way down and the panel snaps to a single
  thin strip of ~10px (header included), which can be clicked, double-clicked or dragged back up; Dragging up is capped by the
  editor column height, so the terminal can cover the whole column and the editor shrinks to a strip. A header button
  switches to a right-side dock when preferred; height and width are remembered per dock
- **Replace all** in the search panel (`⇄` toggles the replace box, confirmation shows the match/file counts);
  backing host route `replace/content` reuses the search index and writes each file atomically
- **Per-workspace Git root**: the branch row now has a `⋯` menu (“change repository folder…” / “clear selection,
  back to the workspace root”) so a chosen folder can always be changed or removed afterwards
- **Per-workspace Git root** (initial): when the workspace root is not a repository, “选择仓库目录…” scans for `.git`
  folders (depth ≤ 3) and lets you pick one, or type a relative path; the choice is remembered per workspace in
  `localStorage: dsv:git.root.v1`. Works for local and remote workspaces (remote scan uses `find` over SSH)
- **Remote Git**: on SFTP workspaces the Git panel now works — `status / log / show / stage / unstage /
  commit / push / discard` run on the server over the existing SSH connection (`lib/host/remote-git.js`),
  paths are mapped back to the local mirror so diffs still open in Monaco

- **Terminal right-click menu** — copy (selection), paste, select all, clear (sends `Ctrl+L` so the shell really clears),
  rename session, close session; the menu follows the cursor and acts on the terminal under the pointer
- **Path-aware search filters** — the search panel's `⋯` row takes include / exclude globs (e.g. `src/**/*.ts`,
  `**/*.min.js`), applied to both the `git grep` and filesystem-walk backends
- **Editor tabs** — preview tabs (italic) replaced on single click, pinned on double click, drag to reorder,
  right-click menu: close / close others / close to the right / close saved; `workspace.moveTab` etc.
- **Breadcrumbs** above the editor — every segment is clickable: a directory opens its sibling list (and can be
  drilled into) and the file segment reopens the file; the split pane has its own breadcrumb bar
- **Status bar** — Git branch with `↑ahead ↓behind`, `Ln x, Col y`, language id and line endings, alongside the
  existing session / version chips
- **Explorer file operations** — right-click menu: new file / new folder / rename / delete (with confirmation) /
  copy path / reveal in OS; backed by `fs/create|delete|rename|reveal` host routes (local only)
- **Drag to move in the explorer** — drop a file or folder onto any row (that row's directory) or the empty area
  (workspace root); self/descendant and overwrite moves are rejected, the tree auto-scrolls near its edges via
  `requestAnimationFrame`, and a cursor-following chip plus row outline show the destination
- **Explorer keyboard navigation** — `↑`/`↓` move the selection through visible rows, `Enter` opens a file or
  toggles a folder, `F2` renames, `Delete` deletes; the selected row is highlighted
- **Problems panel** — `Ctrl+Alt+Shift+M` (or the titlebar `⚠` badge) opens a floating list of Monaco diagnostics
  grouped by file with severity icons and line/column; clicking an entry jumps to it. The badge shows the live
  error/warning count, turns amber when non-zero and stays subdued otherwise
- **Split editor** — “open in split pane” in the explorer context menu shows a second file on the right; both
  panes share the same `ITextModel` (edits and undo history stay in sync), the right pane has its own tab row,
  breadcrumb bar and close button
- **Split terminal** — `⫽` splits the terminal panel into two side-by-side sessions (the right one is cycled with
  another click, `⫽✕` closes it); terminals are not re-created, so buffers and running commands survive
- **SSH session safety hints** — SSH tabs carry a `远程` badge, and opening an SSH terminal from a **local**
  workspace shows a one-time banner explaining that commands run on the remote host while the workspace stays local
  (the workspace kind is re-probed on every session change and every 1.5s, so switching workspaces updates it)
- **Terminal font family** setting (defaults to Maple Mono NF CN with Nerd Font fallbacks), applied live to open
  and new terminals
- **Git graph / commit actions** — branch tooltip shows ahead/behind; commits have a context menu (copy short and
  full hash, checkout, create branch, revert), backed by `git/checkout|branch|revert` routes for local and remote
  workspaces

- **Theme picker & multiple imported themes** — the editor theme is now a single dropdown (Follow DSH / One Dark Pro /
  every imported VS Code theme) instead of side-by-side buttons, and “import theme” moved into the same
  Appearance group as the picker; imported themes are stored as a list (`localStorage: dsv:themes.customs.v1`,
  migrating the old single-theme key) and same-name imports replace the previous entry
- **Settings typography** — the Code Space settings section uses Microsoft YaHei throughout instead of
  mixing DSH's UI, input and monospace fonts

### Fixed

- Source Control now shows the real reason (including the remote case) instead of a generic
  “当前工作区不是 Git 仓库”, and offers a hint on how to fix it
- **React #310 (“Rendered more hooks than during the previous render”)** could blank the workbench: the sidebar
  width hook sat after the window's early return, and the terminal panel's context-menu effect sat after its own
  early return; both moved above the returns. Every view is also wrapped in a small error boundary, so a broken
  panel shows a red message and a retry button instead of taking the whole window down
- Breadcrumb directory segments did nothing on click (the menu was closed before reading the previous state)
- Terminal right-click menu looked like a row of default buttons pinned under the panel: a missing `}` in
  `styles.ts` made the CSS parser swallow all following rules, including the menu's `position: fixed`
- The titlebar `⚠` badge was not amber and its count wrapped to a second line: a generic
  `.dsv-titlebar-actions button` rule won on specificity, and the button was fixed-width
- `Esc` closed the whole workbench even when an overlay was open; overlays/dialogs now consume it first, and
  the “escape hatch” only closes the window when nothing else is showing
- Keyboard shortcuts are dispatched explicitly in `app.tsx`, so the problems panel needed its own branch
  (registering `keybinding` alone does not bind anything)
- Split editor: the second Monaco instance was created while its container had zero height (blank, uneditable);
  it now waits for a real size, and the pane was moved to its own column so its tab row lines up with the left one
- Opening a file that only existed as a model (created by the split pane) changed the content but left the old tab
  title and breadcrumbs; such files now get a tab before activation
- Terminal “clear” used xterm's viewport clear and was immediately repainted by the shell; it now sends `Ctrl+L`

### Changed

- **Dark-theme contrast pass**: brighter shell text palette (`fg` / `fgDim` / `fgFaint` in One Dark), no more
  low-opacity metadata text, brighter placeholders, directory paths and counts in the Git panel, tab labels,
  panel titles and search hints — matching VS Code’s readability on dark backgrounds

- `openFile` accepts an optional `line`, so any feature can jump to a position
- Monaco indentation detection is disabled so the configured tab width actually takes effect

## 1.0.0 — first public release

The first release that is meant to be installed by people other than the author.

### Workbench shell

- Independent floating window mounted on `document.body`; DSH slots are used only for the entry points
- Drag, 8-way resize, maximize, geometry persisted in `localStorage: dsv:layout.v1`
- Maximize keeps a 44px strip at the top so DSH's own title bar and window buttons stay reachable
- Left sidebar entry **Code Space** toggles the window (a reliable way out when the window is off-screen)
- **Peek** (`Ctrl+Alt+Q`) hides the window without unmounting it, so editor models, scroll and cursor survive
- Draggable floating button as a mouse equivalent of peek; position persisted
- High-contrast window outline and floating button (visible on dark backgrounds)

### Editor

- Monaco 0.53, pre-bundled as ESM and loaded on demand (workers served from the plugin host)
- One `ITextModel` per file; tabs keep undo stack, cursor and unsaved content
- Save via temp file + atomic rename, dirty markers, close confirmation
- Hot exit: unsaved buffers persisted to `localStorage: dsv:drafts.v1`, restored after restart
- Find & replace, quick open (`Ctrl+Alt+P`), command palette (`Ctrl+Alt+Shift+P`)
- Diff views: against disk, against `HEAD`, or between two files
- Editor font family is configurable (defaults to Maple Mono NF CN Light, with a migration from the old mixed CJK stack)

### Explorer

- Lazy-loading file tree bound to the active session workspace
- Remote workspaces automatically switch to **SFTP** (path mapping local mirror ↔ remote root)
- Material Icon Theme sprites built at build time and lazily fetched; user icon themes can be imported

### Git

- Branch, ahead/behind, change list with staged/unstaged groups
- Per-file stage/unstage, stage all, commit, push (auto `-u origin <branch>` when no upstream is configured)

### Terminals

- SSH terminal over `ssh2` (vendored pure-JS dependencies), NDJSON over HTTP streaming instead of WebSocket
- Multiple sessions, resizable bottom panel, connection metadata reused from `dsh-remote-ssh`
- Local PowerShell console (pipe based, not a PTY): output pane + input line, ↑↓ history, `Ctrl+L` clear
- Terminal font size setting (10–20px), applied to open terminals immediately

### Theming

- One theme object drives both the editor (`rules` + `colors`) and the shell (`--dsv-*` variables)
- Built-in: follow DSH, One Dark Pro
- Import any VS Code theme JSON from a local path (host reads the file, validation + colour filtering)

### Kernel / extensibility

- `kernel/` + `features/` + `dsh/` layering with an enforced import boundary (`scripts/check-boundary.mjs`)
- Public contract `ctx.vscodeIde` (views, status items, commands, open file) with `apiVersion` negotiation
- Command palette, settings section, environment probe (`__dsv.probe()`)

### Known limits

- Local console is not a PTY: full-screen programs (`vim`, `top`, `htop`) don't work
- Git panel works on local workspaces only; remote workspaces show a notice
- No content search yet (file-name quick open only)
- No `.vsix` / extension host / LSP / TextMate grammars

## 0.17.0 – 0.19.0

- Editor font setting with candidate list and instant apply
- Peek mode and floating toggle button
- Window outline and floating button reworked for dark backgrounds
- Settings page rebuilt into grouped cards (appearance / extensions / diagnostics)

## 0.10.0 – 0.16.0

- Kernel extraction: `kernel/` no longer imports any feature; styles and commands moved into features
- One Dark Pro theme (editor + shell) and theme import
- Material Icon Theme sprite pipeline and icon theme import
- Remote workspace file access moved to SFTP
- Local PowerShell console with UTF-8 safe transport (base64 command envelope)

## 0.1.0 – 0.9.0

- Floating shell, sidebar entry and settings section
- File tree, Monaco editor, tabs, save, find/replace
- Quick open, command palette, drafts (hot exit), diff
- Git read-only, then stage/unstage/commit/push
- SSH terminal (xterm.js) with vendored `ssh2`
