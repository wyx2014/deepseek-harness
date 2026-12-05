---
description: "配置本地滚动 JSONL 诊断日志、敏感信息精准脱敏与用户主动触发的诊断包 ZIP 导出。"
kind: "package-reference"
---

# @deepseek-ai/dsh-host-diagnostics

[English](README.md) | 中文

## 概述

提供本地结构化 JSONL 诊断日志（`host-YYYY-MM-DD.jsonl`）、敏感信息精准脱敏（`redactionVersion: 2`）、覆盖 `ERROR`/`INFO`/`WARN` 的 Cordis 日志桥接，以及通过 `ctx.diagnostics` 和 `POST /api/diagnostics.bundle` 暴露的用户主动式单档 10 MiB schema v2 诊断包 ZIP 导出能力。本包绝不执行任何静默自动上报，仅在用户或调用方显式触发时生成诊断包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 Host Cordis 组合中挂载 `@deepseek-ai/dsh-host-diagnostics`。Web 与 Desktop bundle 默认以 `diagnostics` 挂载本包，将滚动日志写入 `$DSH_HOME/logs/host`，并将临时诊断包写入 `$DSH_HOME/tmp/diagnostics`。

```yaml
- id: diagnostics
  name: '@deepseek-ai/dsh-host-diagnostics'
  config:
    logsDir: !!js dshHomePath('logs', 'host')
    tmpDir: !!js dshHomePath('tmp', 'diagnostics')
    desktopLogsDir: !!js process.env.DSH_DESKTOP_LOGS_DIR
```

保留时长、日志级别、`captureStderr` 及 10 MiB 诊断包上限等全部配置项见[配置目录](../../../docs/config-catalog.zh.md)。插件可注入或读取 `ctx.get('diagnostics')` 来写入结构化日志（`log`）、执行精准脱敏（`maskSecrets`）、向 `environment.json` 注册环境贡献者（`registerEnvironmentContributor`）、挂载额外日志源（`registerLogSource`）或采集诊断包（`collectBundle`）。当挂载 `connection` 时，本包自动注册鉴权路由 `POST /api/diagnostics.bundle`，以 `Cache-Control: no-store` 流式返回 ZIP 并在传输结束或中止后自动删除临时文件。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

`RollingJsonlWriter` 以 `0o600` 权限写入脱敏后的 UTF-8 JSONL 行，超过 `maxFileBytes` 时按日轮转并按 `retentionDays` 与 `maxTotalBytes` 清理最旧文件，并在 `DiagnosticsService` 接管早期日志器时通过 `reconfigure()` 热更新配置。`attachCordisFileExporter` 显式配置 `levels: { default: LoggerLevel.WARN }`（或 `LoggerLevel.DEBUG`）以规避 Cordis 默认 `INFO(1)` 丢弃 `WARN(2)` 的问题，并按序号去重回放启动前缓冲。`collectDiagnosticBundle` 先按 `mtime` 与 `windowHours` 预过滤日志文件，对会话 JSONL 对象执行结构化脱敏以避免破坏 JSON 转义，在单遍流式压缩内按时间从旧到新统一裁剪日志并记录 `omittedTimeRange` 以严格满足单档 10 MiB 上限，通过引用计数 single-flight 合并并发打包请求，且在导出会话时跳过大型二进制媒体原文件。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Session 日志导出](../../session-query/session-log-export/README.zh.md) — 面向终端用户的完整会话与附件导出。
- [测试策略](../../../docs/testing.zh.md) — 单元测试覆盖率与路由测试规范。

-----

<a id="model-experience"></a>
## 模型体验

无，因为本地诊断日志与用户主动触发的诊断包导出不会向模型请求贡献提示词片段、工具或消息。

#### KV 缓存影响

无；诊断日志与诊断包导出不会修改模型请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

诊断采集能力仍受以下边界限制。

- 诊断包仅在用户或调用方显式触发时生成，刻意不支持任何后台静默自动上报。
- 诊断包内的会话导出默认跳过二进制媒体与文件附件原文件，仅保留脱敏后的 JSONL 事件元信息。
- 由外部进程直接写入磁盘的日志会在打包导出时再次脱敏，而不会原地改写原始磁盘文件。

<a id="dev-note"></a>
### 开发备注

无。
