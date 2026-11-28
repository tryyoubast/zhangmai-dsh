# Agent Note: WebWorker 运行时的最小 assert 与 v8 内建模块

Status: implemented

[English](2026-11-28-webworker-assert-proxy.md) | 中文

## 问题

WebWorker 镜像经由 `dsh-app-boot` 加载 `import-meta-resolve`，该包使用 `node:assert` 执行 `assert.ok` 检查，并使用 `node:v8` 查询启动快照状态。worker 的 `node:module` 已将 `assert` 识别为内建模块，但静态模块表与 bundle 代理表没有注册 `assert`；两张表也都没有注册 `v8`，因此预览启动会在模块解析时停止。

## 决策

worker 将 `assert` 和 `node:assert` 映射到同一个实现，该实现只同时以具名和默认 API 暴露 `ok`。值为真时 `ok` 返回；值为假时抛出带调用方消息的 `Error`，未提供消息时使用 `Assertion failed`。两个 `v8` 别名映射到另一个实现，该实现只提供 `startupSnapshot.isBuildingSnapshot()`，并在 Worker 中始终返回 `false`。对于每个内建模块，Vite/tsdown 代理表与 worker 加载器的静态表均指向同一个实现，`node:module.isBuiltin()` 也会识别 `v8`。

## 考虑过的替代方案

**实现完整的 Node `assert` API。** 当前镜像消费者只调用 `assert.ok`；Node API 的其余部分会增加 worker 没有需求的行为。

**实现完整的 Node `v8` API。** 镜像消费者只检查 Node 是否正在构建启动快照，而浏览器 Worker 不会执行该操作。

**修改或排除 `import-meta-resolve`。** 这会分叉依赖或其宿主组合，而不是在拥有 Node 兼容职责的 worker 运行时提供该内建模块。

## 后果

镜像加载的 `import-meta-resolve` 可以使用现有 `assert.ok` 调用和快照状态查询，其他 `node:assert` 成员及 `node:v8` API 仍不受支持。断言失败会保留调用方提供的消息，但抛出普通 `Error`，而不是 Node 的 `AssertionError`。所属 builtins-table 测试固定别名身份、默认与具名访问、成功和失败行为、快照查询以及 module-proxy 目标。
