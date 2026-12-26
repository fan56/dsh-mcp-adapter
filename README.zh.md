<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-mcp-adapter 图标">

  # dsh-mcp-adapter

  **面向 [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) 的省 token MCP 适配器——把每一条 `mcp__*` 工具 schema 折出提示词，换上两个恒定元工具，常驻成本 O(1)，不管你挂多少 server。**

  [![npm version](https://img.shields.io/npm/v/@aiwayds/dsh-mcp-adapter.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-mcp-adapter)
  [![requires dsh](https://img.shields.io/badge/dsh%20peer-%3E%3D0.3.0--rc.1-2A7BFF.svg)](https://github.com/deepseek-ai/deepseek-harness)

  [English](README.md) | 简体中文
</div>

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-mcp-adapter/stargazers">去 GitHub 点个 Star</a><br>关注作者<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书主页</a></h3>
</div>

## 问题

官方 `@deepseek-ai/dsh-mcp-client` 把发现的每个 MCP 工具都原生注册进工具表（`mcp__<server>__<tool>`），于是**每次请求都要为每个工具的完整 JSON Schema 付费**——几个 server、几十个工具，每条消息就是数千 token，无论模型是否真的调用它们。

## 你会得到什么

- **常驻 prompt 成本 O(1)。** 每个匹配的工具 schema 被折叠出装配后的 prompt，原位换上两个恒定元工具。折叠按每次 prompt 装配进行，server 重同步与重启都不会搅动工具列表——恒定列表对 KV 前缀缓存也更友好。
- **`mcp_list`——按需发现。** 紧凑目录（工具名 + 截断描述，不含 schema）：传 `tool` 展开单个工具的完整 schema，传 `server` 过滤，传 `query` 拿相关性精排的子集，`verbose` 全量。
- **`mcp_call`——走管线的分发。** 把 `{ tool, arguments }` 打到仍然注册着的定义上。带图结果仍会投影为持久附件引用，而不是把 base64 塞进上下文。
- **高频工具保持原生。** `keep` 模式（`*` 通配）让高频工具保留一等座 schema——对应 pi-mcp-adapter 的 direct 模式。
- **一个 server 一键管住。** `/mcp disable <id>` 把一个 server 从 prompt、目录与分发里整体折叠出去（keep 与白名单豁免一并覆盖）；`/mcp enable <id>` 用同一个 stable id 复原。id 跨重启保持不变、永不回收。
- **处处故障放行。** 元工具缺失 → 官方全量直通，绝不让工具变得不可发现。只会降级，不会坏。
- **调参不用重启。** 全部十二个配置键都声明为 volatile：在插件设置页（entry `dsh-mcp-adapter`）改完，下一次使用即生效。
- **决策层可选，默认关闭。** System One（`jev*`）键提供本地调用统计、keep 建议与更聪明的检索——`jevEnabled: false` 时插件不做任何一次对外决策调用。每个出站请求体先过内置密钥闸（JWT、各家 provider key、GitHub/Slack/AWS 令牌、PEM 块），命中即在出进程前中止。
- **连接层不动。** transport、重连、重同步全是上游（`dsh-mcp-client`）的；工具仍注册在 `ctx.tools` 里，TUI 渲染与 `tools.restrict()` 照常工作。

## 安装

保留（或新增）你在 `cordis.patch.yml` 里的 `@deepseek-ai/dsh-mcp-client` 配置行，然后把本插件加在同处——插件自带 bundle patch，以稳定 id `dsh-mcp-adapter` 挂载：

```yaml
- insert:
    - id: dsh-mcp-adapter
      name: '@aiwayds/dsh-mcp-adapter'
      config: {}
```

**从 npm**

```bash
dsh plugin --profile <name> add @aiwayds/dsh-mcp-adapter
```

**从 git**

```bash
dsh plugin --profile <name> add github:fan56/dsh-mcp-adapter
```

零配置即可用——默认就把所有 `mcp__*` 工具折叠起来。

## 开启

| 步骤 | 做什么 |
|---|---|
| 安装 | 上面的命令；bundle patch 会把适配器挂到你的 `dsh-mcp-client` 配置行旁边 |
| 验证 | 跑 `/mcp`——尾部健康行显示 `folding ACTIVE — folded N, kept M · ~X chars of schema out of prompt` |
| 高频工具 | 加 `keep` 模式（设置页或 `config:` 块），让它们保留一等座 schema |
| 关停某 server | `/mcp disable <id>`，之后 `/mcp enable <id>` 复原 |
| 调参 | 十二个键全在插件设置页，改动即时生效 |

## 更多细节

- **完整配置表、`/mcp` 命令参考、System One 决策层、隐私说明、卸载保留状态与已知边界**——[简体中文](docs/configuration.zh.md) · [English](docs/configuration.md)
- **设计依据与上游参考**——[DESIGN.md](DESIGN.md)
- **致谢**——元工具的核心理念来自 [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter) 与作者 [@nicobailon](https://github.com/nicobailon)；本仓库是它在 dsh 上的 prompt-side 移植，复用官方连接层而不重造连接。

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-mcp-adapter/stargazers">去 GitHub 点个 Star</a><br>关注作者<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书主页</a></h3>
</div>

---

本项目基于 [Apache 2.0-NC 许可证](./LICENSE) 发布（标识：LicenseRef-Apache-2.0-NC；NC 指 No Claude，不是 Non-Commercial）。该许可证为 source-available 许可，不是 OSI 认可的开源许可证。许可证文本取自 [try-works/apachenc](https://github.com/try-works/apachenc)，仅删去了其中可选的自动化代理提示段。Copyright 2026 fan56。
