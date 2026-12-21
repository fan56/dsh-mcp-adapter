### 觉得有用？[去 GitHub 点个 Star](https://github.com/fan56/dsh-mcp-adapter/stargazers) · 关注作者[小红书主页](https://xhslink.cn/o/Qf1iWPJZiM)

![功能预览](preview.zh.svg)

面向 DeepSeek Harness (dsh) 的省 token MCP 适配器：每一条 `mcp__*` 工具 schema 被折叠出装配后的 prompt，原位换上两个恒定元工具——常驻 prompt 成本 O(1)，不管你挂多少 server、多少工具。

## 亮点

- **常驻成本 O(1)。** `mcp_list`（紧凑目录：按需展开单个 schema、按 server 过滤、`query` 拿精排子集）与 `mcp_call`（把 `{ tool, arguments }` 走管线分发）取代每工具 schema。工具列表恒定，对 KV 前缀缓存更友好。
- **高频工具保持原生。** `keep` 模式（`*` 通配）让高频工具保留一等座 schema。
- **一个 server 一键管住。** `/mcp disable <id>` 把一个 server 从 prompt、目录与分发里折叠出去；`/mcp enable <id>` 用同一个稳定 id 复原。id（1..99）跨重启保持不变、永不回收。
- **处处故障放行。** 元工具缺失 → 官方全量直通，绝不让工具变得不可发现；决策后端不可达只是降级回词法行为。
- **图片仍是附件。** 带图的 `mcp_call` 结果投影为持久附件引用，不把 base64 塞进上下文。
- **调参不用重启。** 全部十二个配置键都是 volatile——在插件设置页改完，下一次使用即生效。
- **决策层可选，默认关闭。** `jevEnabled: false` 时插件不做任何一次对外决策调用。本地调用统计常开；keep 建议每 20 次调用出一批，经 `/mcp suggest` 只读查看。每个出站请求体先过内置密钥闸（JWT、各家 provider key、GitHub/Slack/AWS 令牌、PEM 块），命中即在出进程前中止。
- **连接层不动。** transport、重连、重同步全是上游的；工具仍注册着，TUI 渲染与 `tools.restrict()` 照常工作。

## 安装

保留你的 `@deepseek-ai/dsh-mcp-client` 配置行，把本插件加在同处（插件自带 bundle patch）：

```bash
dsh plugin --profile <name> add @aiwayds/dsh-mcp-adapter
```

或直接从 git：

```bash
dsh plugin --profile <name> add github:fan56/dsh-mcp-adapter
```

零配置即可用——默认就把所有 `mcp__*` 工具折叠起来。

## 开启

| 步骤 | 做什么 |
|---|---|
| 验证 | 跑 `/mcp`——尾部健康行显示 `folding ACTIVE — folded N, kept M · ~X chars of schema out of prompt` |
| 高频工具 | 在设置页或 `config:` 块里加 `keep` 模式 |
| 关停某 server | `/mcp disable <id>`，之后 `/mcp enable <id>` 复原 |

完整的 `/mcp` 命令参考、完整配置表、System One 决策层（调用统计、keep 建议、密钥闸、laya 对比）与已知边界见 GitHub 文档：[configuration.zh.md](https://github.com/fan56/dsh-mcp-adapter/blob/main/docs/configuration.zh.md)。
