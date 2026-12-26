# 配置与参考

dsh-mcp-adapter 的技术参考：全部配置键、`/mcp` 命令、System One 决策层、存储与卸载语义、已知边界。事实与远端 `main` 分支一致（核实日期 2026-12-22）。

## 配置

`dsh-mcp-adapter` entry 的 `config:` 块按 `src/index.ts`（+ `src/jev/config.ts`）里的 schema 校验。**全部十二个键都声明为 volatile**（dsh 0.1.7 settings 契约）：都会出现在插件设置页（entry `dsh-mcp-adapter`）里，在设置页修改**无需重启插件**——折叠边界、目录与分发在下一次使用时立即读取新值。唯一例外是 `storageDir`：存储位置本身在插件启动时读一次。

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `prefix` | `"mcp__"` | 要折叠的工具名前缀。非空、仅限工具名字符（`[A-Za-z0-9_-]{1,64}`） |
| `keep` | `[]` | 保持原生进 prompt 的名字模式（锚定 `*` 通配）。高频工具保留一等座 schema——对应 pi-mcp-adapter 的 direct 模式 |
| `servers` | `[]` | server 名白名单。空（默认）折叠所有匹配前缀的工具；非空时折叠 / 目录 / 分发只对列出的 server 生效——三处共用同一份名单 |
| `descriptionLimit` | `200` | `mcp_list` 目录里每条工具描述的最大字符数 |
| `storageDir` | `""` | 门闩存储目录覆盖；空 = `<dsh home>/storages/mcp-adapter`（插件启动时读一次，改后需重启插件生效） |
| `jevEnabled` | `false` | System One 总开关——**默认关闭**：false 表示任何环节都不发对外决策请求；调用统计照常累积 |
| `jevBackend` | `"zen"` | 决策后端：`zen`（opencode-zen 免费档）/ `native`（typesafe 直连）/ `openrouter`。各自需要自己的 API key（`JEV_ZEN_API_KEY` / `TYPESAFE_API_KEY` / `OPENROUTER_API_KEY`，或 macOS 钥匙串） |
| `jevModel` | `""` | 钉死的模型 id；空 = 调用时解析后端默认（`jev-1.13-free` / `jev-1.13.0` / `typesafe/jev-1.13`）——升级是一次有意为之的动作 |
| `jevTimeoutMs` | `3000` | 单次请求超时（毫秒）；只试一次、不重试——下一次节奏就是重试 |
| `jevSecretFile` | `""` | 出站密钥闸的额外字面量密钥清单（`JEV_SECRET_FILE` 语义）；换路径即热更清单 |
| `jevLayaFallback` | `false` | **默认关闭**：每次决策请求同时打一发本地 laya；其答案只作对比记录，仅在主后端失败时降级接管 |
| `jevLayaUrl` | `"http://127.0.0.1:8000/v1/systemone"` | 陪跑用的本地 laya-serve 端点 |

示例：

```yaml
config:
  keep:
    - mcp__fs__read_file
    - mcp__github__*
  servers:
    - fs
    - github
```

**信任边界。** 默认所有匹配 `prefix` 的工具都会被折叠——前缀只是命名约定而非安全边界，第三方插件恰好用 `mcp__*` 注册的工具同样会折叠。若只信任官方 client 的 server，请在 `servers` 里显式列出；其余保持原生（仍可直调，只是不走 meta-tool）。

## 两个元工具

- **`mcp_list`** — 按 server 分组的紧凑目录：名字 + 截断描述，不含 schema。传 `tool` 按需展开单个工具的完整 schema；传 `server` 过滤；传 `query` 返回相关性精排的子集（先做词法预筛——对工具名与描述，确定性、无网络——再做可选的决策后端重排）；传 `verbose` 全量内联。无参调用就是完整目录，且不会发起任何决策请求。query 的答案会说明总共命中多少工具，并指回未过滤目录。
- **`mcp_call`** — 按 `{ tool, arguments }` 把调用分发到仍然注册着的定义上，运行上下文原样透传。只接受匹配 `prefix` 的工具（配置了 `servers` 时还须在白名单内）——不可能被用来绕过其它工具自己的 pre-execute 管线。`output.render` 委托给被分发的子工具，其 `finalizeContent` 以同一个执行对象转发——带图结果仍会投影为持久附件引用。

管线细节：按子工具名（`mcp__server__tool`）匹配的 pre-execute / guard / post-execute 阶段不会在折叠调用上触发——注册表只会看到外层的 `mcp_call`。要管控 MCP 使用（审批、策略），请 guard **`mcp_call` 本身**。

## `/mcp` 命令

本插件在平台 `commands` 服务上注册一条斜杠命令——软依赖：宿主没有命令服务时，折叠与两个元工具照常工作（只记一条日志警告，代价是没有 `/mcp`）。

| 形态 | 输出 |
| --- | --- |
| `/mcp` 或 `/mcp list` | 树形总览——每行 server 带稳定 `[<id>]`；disabled 的标 `⏸ disabled` 且不列工具；尾部附折叠健康行 |
| `/mcp list <name>` | 匹配某 server → 该 server 全部工具（disabled 的附加 `⏸` 说明行）；匹配完整工具名 → 完整描述 + 完整 input schema |
| `/mcp config` | 当前生效的 `prefix` / `keep` / `servers` / `descriptionLimit` 及各自命中清单，外加持久 enable/disable 台账、七个 `jev*` 设置与已记录的调用统计 |
| `/mcp suggest` | 当前这批 keep 建议：每行给出概率、档位、调用证据与对应的 `keep` 片段，外加已记录总量。只读——不向 `keep`、`prefix` 或门闩写任何东西 |
| `/mcp disable <id>` | 把一个 server 整体闩上：工具强制折叠出 prompt（keep 与 `servers` 豁免一并覆盖）、从目录消失、`mcp_call` 拒绝并给 `/mcp enable <id>` 指引 |
| `/mcp enable <id>` | 用同一个稳定 id 复原 |

其余形态一律回复用法说明。树形视图里的描述按一行截断（`TREE_DESCRIPTION_LIMIT = 100` 字符）；可配置的 `descriptionLimit` 仍是目录类数据（`mcp_list`、`/mcp config`）的上限。输出超过 400 行（`MCP_OUTPUT_LINE_LIMIT`）会被截断，并提示用 `/mcp list <server>` 收窄。

### 稳定 server id

`/mcp` 观测到的每个 server 都分到一个稳定数字 id（1..99，最小空闲优先，`MCP_SERVER_ID_LIMIT = 99`），持久化到插件自己的门闩文件 `<dsh home>/storages/mcp-adapter/gate.json`（机器态——刻意用文件而非设置页字段）。id 跨重启、跨 re-sync 空窗保持不变，且永不回收——一个 id 永远指同一个 server。99 个用尽时 `/mcp` 视图明确标注（`id space exhausted (99/99): N server(s) beyond the cap cannot be gated`，受影响的分组行带标记）。

### disable 是门闩式开关，不是真断连

官方 client 不提供断连 API，工具仍留在注册表里、连接照常运行——门闩只把它请出 prompt、目录与分发。三层门闩共用同一个判定函数，彼此之间以及与 `/mcp` 的展示永远不会口径不一。enable/disable 经门闩文件持久化（tmp+rename 原子写；文档损坏时启动告警一次并退化为全启，下一次分配写会自动修复）。若存储位置完全不可写，其余功能照常，只有 toggle 回持久化报错。

一条真实边界：门闩生效在 prompt 侧（目录/分发层）；记得完整工具名的模型仍可能原生直调 `mcp__server__tool` 成功——需要硬性拦截时，配合管线 guard 或 `tools.restrict()`。

### 折叠健康行

元工具存活且至少折叠一个工具时，总览尾部健康行为 `meta-tools: mcp_list/mcp_call live · folding ACTIVE — folded N, kept M · ~X chars of schema out of prompt`。X 是被折叠 schema 的 JSON 字符数，刻意不换算成 token。在 provider-owned 宿主上（dsh ≥ 0.2.2-rc.1，工具声明在 waterfall 之后追加）健康行为 `folding UNAVAILABLE — this host keeps tool declarations provider-owned (dsh >= 0.2.2-rc.1); mcp_list/mcp_call keep working, full schemas are passing through`。其余情况降级为 fail-open（或无可折叠）提示。

状态是**二态语义**：server 出现在列表里 = 它的工具在本 scope 可见——不可见不代表未启用（可能正在重连退避）；官方 client 不暴露连接状态。

## System One 决策层（可选，默认关闭）

一个可选决策层：`jevEnabled: false` 时插件任何地方都不发对外决策请求，行为与接入前完全一致。打开后只发生三件事，且三件都是建议性的。

**调用统计（常开，永不走网络）。** 每一次走完的 `mcp_call` 分发（成功与失败都算）按工具计数（`calls`、`errors`、首次/最近使用时间），落进门闩目录里与 `gate.json` 并排的 `usage.json`。统计与 `jevEnabled` 无关——事后打开开关，此前攒下的计数直接复用。

**keep 建议。** 每累计 20 次调用（越过 20、40、60……，`SUGGEST_BATCH_EVERY = 20`）触发一次后台批量提问：问决策后端，当前**处于折叠态**、且确实被调用过的工具里，哪些值得常驻每一条 prompt。触发它的那次分发早就返回了，这些活没人 await。答案写入 `suggestions.json`；这一轮失败则原样保留上一批。`/mcp suggest` 渲染当前这批建议——概率、档位、调用证据、以及该行对应的 `keep` 片段。视图自己会写明：`display only — nothing was written to keep, prefix, or the server gate.` **本插件永不修改你的配置**——任何决策路径都不会自行写入 `keep`、`prefix` 或门闩。

**模型侧检索。** 同一个后端，除了被计数器调用，也服务两处缝：

- `mcp_list { "query": "..." }` — 子集视图：先词法预筛，可选重排（见上）。
- `mcp_call` 打到未注册的工具名 — 报错保留原句，末尾追加 `Did you mean: "…"?`：先按词法近似排序（编辑距离优先，其次共享名字 token），可选再重排。末尾始终标注排序来源（`lexical` 或 `jev reranked`），没排过序的猜测不会被当成排过序的。

**故障放行。** 后端不可达、超时或给不出可用答案，与开关关闭不可区分——每条决策路径都退回它原本的词法行为；建议那一轮失败，代价仅是这一批没有更新。

### 隐私

计数、建议与决策日志（`decisions.jsonl`）都不出本机——它们是门闩目录里的文件。打开 `jevEnabled` 后，工具名、描述的前 200 字符（空白归一后）、调用计数以及模型的 query 文本**会**作为问题上下文发给决策后端。每个出站请求体先过内置密钥闸——13 条规则：JWT、OpenRouter/Anthropic/OpenAI key、GitHub token 与 PAT、GitLab token、Slack token、AWS access 与临时 key、Google API key、PEM 私钥块——外加你在 `jevSecretFile` 里列的字面量；命中即在出进程前中止这次调用。发往哪里由 `jevBackend` 决定：`zen`（opencode-zen 免费档，默认）、`native`（typesafe 直连）或 `openrouter`。

### 别把本地 laya 当后端——暂时不建议

**`jevLayaFallback` 保持关闭。** 仓库自带的对 laya 0.3.20 的实测：免费档 `zen` 头对头，在本插件三条缝上（真实 MCP 目录、经 `jevAskDual` 并行）：

| 缝 | zen（免费档） | laya 0.3.20 | 纯词法 |
| --- | --- | --- | --- |
| keep 建议（12 工具批量 noul） | AUC **1.000**——高频 0.71 / 边界 0.48 / 该折叠 0.11 | AUC **0.333**，比随机还差：概率全挤在 51–55% | — |
| `mcp_list {query}` 排序（10 问） | **8/10** | 4/10——把 `read_file` 排到 SQL `query` 之下 | 6/10 |
| did-you-mean 重排（6 错拼） | 5/6 | 4/6 | 5/6 |
| 中文 query 语义兜底（5 问） | **5/5** | 1/5——不管问什么都锚在同一个工具上 | 0（词法零命中） |

laya 快约 8–10 倍（70 毫秒–1 秒 vs 0.6–6 秒），但读不出 keep 建议赖以成立的调用频次信号；目录排序缝依赖的跨语言 query 匹配是它彻底塌掉的地方。laya 自己的运行时也在警告内置 checkpoint 的置信度未校准。陪跑只当降级模式的安全网：主路失败时 laya 的答案**降级**接管——只借相对排序，绝不拿绝对分数去撞校准过的档位，那一轮的 keep 建议直接跳过。两边的判定行照旧都进 `decisions.jsonl`。

## 卸载

```sh
dsh plugin --profile <name> remove @aiwayds/dsh-mcp-adapter
```

宿主会拼接移除 `dsh.profile.bundles` 条目，插件的 patch 层随之失效。有一份状态被刻意**保留**：门闩文件 `~/.dsh/storages/mcp-adapter/gate.json`（设置 `DSH_HOME` 则以其为准）——稳定 server id 与 disabled 门闩。它按设计永不回收：重装后每个 server 仍沿用之前的 id。连这份状态也想清掉，自行删除 `storages/mcp-adapter/` 目录；重装时 id 重新分配。

从 dsh 0.1.5 升级：旧 `settings.yaml` 里的 `mcp-adapter:` 小节（0.1.7 宿主一次性导入后把文件改名为 `settings.yaml.imported`）会被**一次性自动承接**：下次插件启动时若尚无门闩文件，则从 `settings.yaml.imported`（兜底仍在的 `settings.yaml`）读取稳定 id 与 disabled 门闩，消毒后写入 `gate.json`——无需逐条 `/mcp disable <id>` 重新闩上。承接过程记录在 `storages/mcp-adapter/legacy-import.json`（该 marker 存在即永不重跑；已有 `gate.json` 则完全不介入）。profile patch 里的 `config:` 配置原样继承。

## 备注与边界

- **Code Mode**：`mode: 'code'` 下线上本来就折叠为 `run_code`，本插件天然 no-op。
- **宿主资源工具（dsh ≥ 0.1.6）**：宿主内置 `@deepseek-ai/dsh-mcp-resources`——`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`，均不带 `mcp__` 前缀。它们不进折叠路径、原生呈现；`keep` 也只会命中匹配前缀的名字。
- **加载位置**：经宿主组合加载（`cordis.patch.yml` 的 `insert`）时全局生效——所有 agent 的装配都会被折叠；经某个 agent 的 scoped context 加载则只对该 agent 生效。
- **waterfall 次序**：若某 listener 注册**早于**本插件、并在自己的 `next()` 之后补插 `mcp__*` schema，该 schema 会逃过折叠——本插件折叠的是它运行时装配结果里的内容。当前上游不存在这样的 listener。
- **server 名**是启发式提取：前缀后第一段 `__` 分隔段；官方 client 把 server 名约束在 `[A-Za-z0-9_-]{1,32}`。
- **共存**：与 [ben7am1n/dsh-mcp-proxy](https://github.com/ben7am1n/dsh-mcp-proxy) 可共存（connection-side 代理，工具名互不冲突）。
- **权衡**（与 pi-mcp-adapter 相同）：首次调用多一次发现往返；模型展开过的 schema 会占据后续上下文。

## 开发

```bash
npm install && npm run check && npm test
```

`@deepseek-ai/*` 类型由 `scripts/link-dsh-closure.mjs` 从全局 dsh 闭包软链解析（`precheck` 自动执行）——刻意排除在 `package.json` 之外，保证类型图中只存在一份 cordis 实例。完整设计依据见 [DESIGN.md](../DESIGN.md)。

---

本项目基于 [Apache 2.0-NC 许可证](../LICENSE) 发布（标识：LicenseRef-Apache-2.0-NC；NC 指 No Claude，不是 Non-Commercial）。该许可证为 source-available 许可，不是 OSI 认可的开源许可证。许可证文本取自 [try-works/apachenc](https://github.com/try-works/apachenc)，仅删去了其中可选的自动化代理提示段。Copyright 2026 fan56。
