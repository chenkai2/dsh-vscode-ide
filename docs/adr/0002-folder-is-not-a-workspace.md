# Folder 不是 Workspace

## Status

accepted (2026-12-15)

## Context

有了 Open Folder 与 `?folder=` 之后，最省事的实现是把选中的目录登记成 DSH 工作区、把会话切过去，这样 Root 依旧等于会话 cwd，ADR-0001 那条放宽就不必发生。

但「打开一个目录看一眼」是常态：分享一个 `?folder=` 链接、翻一下部署机上的 `/data1/...`，都不应该改变对话的上下文。

## Decision

Code Space 的 Folder 与 DSH 的 Workspace 是两个概念：

- 打开 Folder **不创建、不切换**会话的 Workspace；
- 侧栏的 Workspace 列表里**不会**出现只被 Code Space 打开过的目录；
- 反过来，会话切换时 Folder 保持不变（按会话记住的上次选择回落）。

术语见 `GLOSSARY.md`。

## Consequences

同一屏上可能同时存在两个不同的目录：对话的工具在会话 Workspace 里跑，Code Space 展示另一个 Folder。这是刻意的，不是 bug；需要时用户自己走 DSH 的添加入口把目录变成 Workspace。
