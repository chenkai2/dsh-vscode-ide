# Code Space（dsh-vscode-ide）

Code Space 是 DSH Web 里的浮层工作台：文件树、编辑器、终端、Git、SSH 都在里面。这份词汇表固定「打开的是哪个目录」这件事的说法，避免 Folder / Root / Workspace 三个词互相顶替。

## Language

**Folder**：
用户在 Code Space 里正在看的那个目录，一个工作台同时只有一个。
_Avoid_：项目、目录树、工作区

**Root**：
Folder 的绝对路径，是 Code Space 内所有路径解析的基准。
_Avoid_：cwd、根路径（文档里写 Root）

**Workspace**：
DSH 会话自带的工作目录，决定对话里工具读写的目录；与 Folder 相互独立。
_Avoid_：用 workspace 指 Code Space 打开的目录

**Open Folder**：
用户主动选择并打开一个 Folder 的动作，以及触发它的入口。
_Avoid_：切换目录、打开项目

**Link Folder**：
URL 上 `?folder=<绝对路径>` 带来的那一个 Folder，只对这次页面加载有效、不写入记忆。
_Avoid_：深链目录、URL 目录

**Remembered Folder**：
上一次由用户手动打开、并按会话记住的 Folder；没有时回落到该会话的 Workspace。
_Avoid_：默认目录、上次路径
