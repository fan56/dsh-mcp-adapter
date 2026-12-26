# Changelog

All notable changes to this project will be documented in this file.

## Unreleased

### Added

- **npm packaged upgrade regression test** (`test/packaged-upgrade.test.mjs`) — installs the published baseline release and upgrades it to the locally packed tarball, asserting the published manifest carries no `preinstall`/`install`/`postinstall` hook, that the upgrade emits no pnpm 11 unapproved-build report, and that the bundle patch and plugin entry still ship — the npm upgrade path regression for pnpm 11 `strictDepBuilds` (see dsh-subagent-registry#10).

### Changed

- Switch license from Apache-2.0 to Apache 2.0-NC (source-available, No Claude exclusion; see LICENSE).

## 0.8.7 (2026-12-23)

### Fixed

- Align `src/ui-surface.ts` with `@aiwayds/dsh-ui-protocol` v1 (`registerStatus`/`registerPanel`/`updatePanel`/`openPanel`, `type: 'tabs' | 'kv' | 'table' | 'text'`, `SurfaceTone`).

## 0.8.6 (2026-12-23)

### Added

- **Optional Tier-A `ctx.uiSurface` integration for `dsh-opentui`**: added zero-dependency `src/ui-surface.ts` registering status pill `status` and 2-tab panel `overview` (`Servers & Tools` / `Policy & Usage`), `/mcp ui|panel` with overview fallback, `forPlugin('@aiwayds/dsh-mcp-adapter')` namespace isolation, and Cordis 4-safe property lookup.

## 0.8.3 (2026-12-15)

### Changed
- **0.3.0-rc.2 wave**: devDependencies exact pins `0.3.0-rc.1` -> `0.3.0-rc.2`; peer ranges unchanged; CI/release host pins and canary PIN moved to `0.3.0-rc.2`; lockfile regenerated from origin/main for the rc.2 closure. Zero runtime/code changes.


## 0.7.2 (2026-10-26)

### Fixed
- Every `@deepseek-ai` peer is now optional (`peerDependenciesMeta.optional: true`) — npm-class profile installs auto-resolve hard peers from the stable tower, and those exact-pinned copies shadow the host closure so the host pre-flight gate disables the plugin rows (the 10-26 cron 0.6.0 failure class, first seen 10-19). Surfaced by the new peer-meta audit in fan56/dsh-subagent-registry's weekly `e2e install`. No code change.

## 0.8.1 (2026-11-13)

### Changed

- **Ride the dsh 0.2.2-rc.2 host closure.** devDeps `@deepseek-ai/dsh-*` exact pins moved `0.2.2-rc.1` → `0.2.2-rc.2` (lockfile advanced); the dev-only `@deepseek-ai/cordis` (`4.1.0`) and `@deepseek-ai/schemastery` (`3.19.0`) pins already match what the rc.2 closure ships (`~4.1.0` / `~3.19.0`) — zero action there. Peer floors (`^4.0.4` / `^3.18.4` / `>=0.2.0-rc.2`) untouched. ci.yml and publish.yml already resolve the host newest-of(latest/next) at runtime with the prerelease-aware node comparator — zero action. Mechanical dependency ride, no source changes.

- Add Apache-2.0 LICENSE file (package.json previously declared MIT without license text)

- **Ride the dsh 0.2.2-rc.1 host closure.** devDeps `@deepseek-ai/dsh-*` exact pins moved `0.2.1-rc.5` → `0.2.2-rc.1`; the dev-only `@deepseek-ai/cordis` pin moved `4.0.5` → `4.1.0` and `@deepseek-ai/schemastery` `3.18.4` → `3.19.0` (the 0.2.2-rc.1 closure ships those). Peer floors (`^4.0.4` / `^3.18.4` / `>=0.2.0-rc.2`) untouched — the closure's own `evaluatePluginCompatibility` returns PASS (no unmet requirement) for this manifest on runtime `0.2.2-rc.1`, and no `0.2.2`-only API is used.

### Fixed

- **The published package no longer carries an install lifecycle hook — `postinstall` became `prepare` — so pnpm 11 updates stop failing with `ERR_PNPM_IGNORED_BUILDS` (see fan56/dsh-subagent-registry#10).** pnpm 11 defaults to `strictDepBuilds`: an install of a dependency declaring an unapproved `preinstall`/`install`/`postinstall` exits non-zero, and the dsh host plugin manager rolls the update back. npm and pnpm never run `prepare` for registry dependencies, and pnpm's gate set is exactly those three install hooks, so the published manifest is now hook-free while the dev closure linking keeps running from the root `prepare` hook (`npm run link-closure` stays the manual entry; CI's explicit `node scripts/link-dsh-closure.mjs` step is unaffected). `scripts/smoke-boot.mjs` also packs with `--ignore-scripts` so the hook's log line cannot corrupt the tarball filename it parses.
- **The closure linker's stand-down guard also exits when `INIT_CWD` is set and is not the repo root** — npm runs `prepare` inside a throwaway clone when installing a git dependency, and a root install invoked from a subdirectory resolves here with an `INIT_CWD` elsewhere. `INIT_CWD` equal to the repo root (a normal root install) and an unset `INIT_CWD` (a direct `node scripts/link-dsh-closure.mjs` call) still link; a `realpathSync` failure exits 0.
- **dsh 0.2.2-rc.1 made tool declarations provider-owned — the prompt-fold seam moved out from under the plugin.** The `system-prompt/assemble` waterfall now transforms a tools-less `PromptPresentation` (sections/contexts/variables only); the host collects tool schemas from `systemPrompt.tools()` providers and appends them AFTER the waterfall, so a listener that rewrites `assembly.tools` cannot work there (and the previous code broke compile against the new `d.ts`, at runtime risking a TypeError on the missing `tools` property). The waterfall listener now feature-detects: presentations that carry `tools` (hosts up to 0.2.1-rc.x) fold exactly as before — same-reference passthrough preserved when nothing folds; tools-less presentations (dsh >= 0.2.2-rc.1) pass through untouched and the fold is reported honestly instead of silently dying. Meta-tools, catalog, dispatch, gating, usage, jev seams and `/mcp` are unaffected — they live entirely in the tools service.
- `/mcp` folding health gains a fourth state: on a provider-owned host the overview footer now reads `folding UNAVAILABLE — this host keeps tool declarations provider-owned (dsh >= 0.2.2-rc.1); mcp_list/mcp_call keep working, full schemas are passing through` instead of `folding ACTIVE — folded N` computed from schemas the host never rewrites. Until the first waterfall observation in a process the historical rendering stands (unchanged for existing hosts).

### Changed (CI)

- publish.yml resolved the newest of `latest`/`next` with `sort -V`, the recorded trap comparator: it ranks `0.2.1-rc.2` ABOVE `0.2.1` and would let an older rc win once a stable lands on `latest`. Replaced with the same prerelease-aware node comparator ci.yml has used since the 0.2.1 migration (verified: `0.2.2-rc.1` > `0.2.1`, `0.2.1` > `0.2.1-rc.2`, `0.2.2` > `0.2.2-rc.1`). ci.yml already conformed — zero action. Review hardening follows the sibling repos: the rc segments compare NUMERICALLY per dot segment (`rc.10` > `rc.2` — the string compare would pick the OLDER rc once an index reaches two digits; latent only, `latest` has always been a stable).

### Tests

- +5: the tools-less waterfall passthrough (same-reference contract), the `unavailable` health state, its fail-open precedence, the byte-identical unknown-carrier rendering, and the UNAVAILABLE footer sentence. 317 tests pass / 0 fail against the 0.2.2-rc.1 closure; real-host boot smoke PASS on both host lines (`0.2.2-rc.1` scratch closure and the live `0.2.1-rc.5`).
- rc.2 ride re-verification: 317 tests pass / 0 fail against the 0.2.2-rc.2 scratch closure; real-host boot smoke PASS on the scratch `0.2.2-rc.2` host (composed, 25s boot window survived, removal restored the stock tree).

## [0.7.1] - 2026-10-18

### Fixed

- **Fresh `npm install` of the published tarball resolves again** — the upstream 0.2.1-rc.1 companion wave (2026-10-16/17: `cordis-plugin-loader@1.0.6`, `schemastery@3.18.5`, both non-prerelease) floats into rc.2-based consumer trees via cordis's `^1.0.3` loader range and clashes with the exact `3.18.4`/`4.0.4` peers — npm ERESOLVE, the published package was uninstallable since 10-17. Peer ranges widen to `^4.0.4` / `^3.18.4` (devDeps stay pinned exact).

### Changed

- **0.2.1 wave verification**: devDeps `@deepseek-ai/dsh-*` exact pins moved `0.2.0-rc.2` → `0.2.1-rc.2`; the dev-only `@deepseek-ai/cordis` pin moved `4.0.4` → `4.0.5` (the rc.2 host closure ships cordis 4.0.5, and the rc.2 packages peer-demand `~4.0.5`); peer floors (`^4.0.4` / `^3.18.4` / `>=0.2.0-rc.2`) untouched. Added the family-standard `.npmrc` (`legacy-peer-deps=true`, same as dsh-topics-memory/dsh-vault) — the exact-pin tower's cross-package peer ranges are unsatisfiable under strict npm peer resolution. CI dsh install restored to newest-of(latest/next) runtime resolution (reverting the 2026-10-17 pin); publish.yml already resolves at runtime. Zero source changes — 312 tests pass / 0 fail against the 0.2.1-rc.2 closure, real-host smoke boot PASS.

## [0.7.0] - 2026-09-29

### Changed

- **Raise dsh host floor to 0.2.0-rc.2**：六个 peer 地板（`dsh-commands`/`dsh-llm`/`dsh-scope`/`dsh-system-prompt`/`dsh-tools`/`dsh-util-values`）抬 `>=0.2.0-rc.2`，dev 钉 exact `0.2.0-rc.2`，lockfile 对 registry.npmjs.org 全量重生成；`@deepseek-ai/cordis` 4.0.4 / `@deepseek-ai/schemastery` 3.18.4 钉版保持不动。零源码改动——0.2.0 为消化波（tests 312 pass / 0 fail）。

## [0.6.0] - 2026-09-27

### Added

- **Optional System One (jev) decision layer — default off.** Seven new volatile settings in the `Config` schema (`jevEnabled` `false`, `jevBackend` `"zen"` | `"native"` | `"openrouter"`, `jevModel` `""`, `jevTimeoutMs` `3000`, `jevSecretFile` `""`, `jevLayaFallback` `false`, `jevLayaUrl` `"http://127.0.0.1:8000/v1/systemone"`), all read per use so the settings page hot-reloads them. With the master switch off the plugin makes zero decision calls and folds, catalogs and dispatches exactly as before.
  - Self-evolution: every finished `mcp_call` dispatch (successes and failures alike) is counted per tool into `usage.json` beside `gate.json` — recorded whether or not jev is enabled. Every 20 total calls, one fire-and-forget background batch asks the backend, in a single batched request, which of the currently folded tools that were actually called earn a place in every prompt; the rows land in `suggestions.json`, and a failed round leaves the previous batch untouched. `/mcp suggest` renders the batch (probability, band, usage evidence, the exact `keep` fragment) plus the recorded totals — display only: nothing is ever written to `keep`, `prefix` or the server gate, and applying a suggestion is a manual paste.
  - `mcp_list` gains an optional `query`: a deterministic lexical prefilter over tool names and descriptions, then an optional rerank of the shortlist. The answer is a ranked subset that states how many tools matched in total; a no-argument call is still the full catalog and makes no decision call.
  - `mcp_call`'s unknown-tool branch keeps its original error sentence and appends a `Did you mean: "…"?` tail from a lexical near-miss pass (edit distance, then shared name tokens), optionally reranked; the tail always states its provenance.
  - Telemetry for every decision call, including failures, lands in `decisions.jsonl` in the same directory. The complete outbound request body is scanned by a built-in secret gate (plus any literals in `jevSecretFile`) and a hit aborts the call before it leaves the process.
  - Fail-open throughout: disabled, unreachable, timed-out and unparseable answers all degrade to the pre-seam lexical behavior, so a backend outage is indistinguishable from the switch being off.

- Tests (`node --test`, no framework, per the repo rule): `jev-config`, `jev-client`, `jev-dual`, `jev-gate`, `jev-log`, `jev-wiring`, `usage-store`, `usage-suggest`, `mcp-list-query`, `mcp-did-you-mean`.

### Changed

- README (en/zh): new "Self-evolution (System One)" / "自我进化（System One 决策层）" section (usage accounting, the 20-call suggestion batch, `/mcp suggest`, the two model-facing search seams, fail-open, privacy), the seven `jev*` settings in the config tables with their defaults, the `mcp_list {query}` subset view and the did-you-mean tail, plus `/mcp suggest` and the extended `/mcp config` rows in the command tables.

## [0.5.0] - 2026-09-24

### Changed

- **迁移 dsh 0.1.7 settings 体系**（`SettingsScope` import 硬破坏）。`SettingsScope`/`register(ns, schema)` 用法删除：插件配置改按 0.1.7 模板以模块级 `Config` schema 声明（声明即注册，ns = profile entry id `dsh-mcp-adapter`），`prefix`/`keep`/`servers`/`descriptionLimit`/新增 `storageDir` 五键全部 `.volatile()`——设置页可编辑且**免重启热生效**（volatile-only 写入不重挂插件）；`apply` 相应改为经 volatile 引用每次使用时现读（waterfall / 两个元工具 / `/mcp` 命令均不再 apply 期捕获旧值），`createMcpCallTool` 的 `prefix`/`servers` 参数放宽为接受 thunk。

- **门闩状态（serverIds/disabled）迁出 settings，改插件自有文件存储**：机器态按迁移模板不得标 volatile（会进设置页且高频写抖动 revision），改为 `<dsh home>/storages/mcp-adapter/gate.json`（`DSH_HOME` 或 `~/.dsh`，与 dsh-cron/dsh-vault 同一 home 口径）——apply 期同步读一次建内存镜像，写穿（tmp+rename 原子落盘，写成功后才推进镜像，失败保持原状）。读取永不再抛错；损坏文档启动时告警一次并退化为全启（fail-open 契约不变），下一次分配写会自动重写修复。配置键 `storageDir` 可覆盖存储目录（apply 期读一次，改后需重启插件生效）。

- **旧值承接**：entry id 保持 `dsh-mcp-adapter` 不变——旧 profile patch 里该 entry `config:` 段的 prefix/keep/servers 配置继续生效；但旧 settings.yaml 的 `mcp-adapter:` 段（旧 settings 门闩状态）在 0.1.7 一次性导入时因段名 ≠ entry id 被宿主静默丢弃（原文保留在 `settings.yaml.imported`；自动承接见下条）。

- **旧 settings 门闩状态一次性自动承接（0.1.5→0.1.7 升级无感知）**：`createFileGateStore` 在 fresh gate（无 gate.json）时一次性读取 `<home>/settings.yaml.imported`（兜底 `settings.yaml`）的 `mcp-adapter:` 段（纯函数提取器 `legacyGateSection`/`legacyGateCandidate`：块状 map/序列与单行引号流式 JSON 两形态都收，折叠/残缺值保守跳过），过既有 `normalizeServerGate` 消毒后作为初始状态**立即原子写 gate.json**（tmp+rename 同步姿势，id 与 disabled 从升级首刻可见），并落一次性审计档 `<home>/storages/mcp-adapter/legacy-import.json`（`{at, outcome, source, …}`，outcome 含 imported/no-op/no-legacy/no-section）——marker 已在则整个承接跳过（幂等防复活）；承接不到东西不落 gate.json；gate.json 已在则完全不介入（既有用户启动零变化）；吸收失败只 warn 不写 marker 下次 boot 重试。`createFileGateStore` 加可选第三参 `{info, home}`（`home` 由 apply 传 `resolveDshHome()`；不传则不读 dir 之外任何文件——既有两参调用与测试零影响）。apply 期 info 行如 `mcp-adapter: legacy settings import (settings.yaml.imported → mcp-adapter/gate.json): serverIds=2, disabled=1`。测试 +15（`legacy-gate-import.test.mjs`：解析器纯函数 8 例 + scratch-home 承接 7 例）；apply 相关测试文件以 scratch `DSH_HOME` 隔离。

- **依赖钉点**：新增 peerDependencies（宿主兼容预检据此拦截旧宿主装载）——`dsh-commands`/`dsh-llm`/`dsh-scope`/`dsh-system-prompt`/`dsh-tools`/`dsh-util-values` 地板 `>=0.1.7-rc.1`；`@deepseek-ai/cordis` `4.0.4`、`@deepseek-ai/schemastery` `3.18.4`（volatile 支持随此线，4.0.2/3.18.2 已被其他仓实证不可用，标记 optional）。devDeps 同步钉 exact，新增 `postinstall` 闭包重挂（防止 npm 把 @deepseek-ai/* 装成第二份本地副本破坏 cordis declare-module 合并）。

- **BREAKING 导出面**：删 `SERVER_ID_REGISTRY_SCHEMA`（settings 注册校验随体系消失，文件读取由 `normalizeServerGate` 全权消毒）、`MCP_ADAPTER_SETTINGS_NAMESPACE` 改名 `MCP_ADAPTER_STORAGE_DIRNAME`、`AdapterConfig` 字段类型从裸值改为 volatile 引用（`VolatileRef<T>`）；新增导出 `VolatileRef`、`GateStore`、`GateWarn`、`createFileGateStore`、`resolveDshHome`、`resolveGateDir`。

- 其余面核对零改动：dsh-tools `ToolDefinition` 仅新增可选 `projectContent`（加法）；连接层复用官方 dsh-mcp-client（SDK v2 上游消化）；`mcp__` 折叠与 `mcp_list`/`mcp_call` 元工具机制不变；未触碰 dsh-llm ContentBlock/ToolSchema（`ToolSchema` 仅加可选 `deferLoading`）、消息源 kind（本插件不创建消息）、dsh-scope/dsh-system-prompt 面。

- Plugin Manager 展示元数据：新增 icon.svg 与 locale/{en,zh}.json（`meta.title`/`meta.description`，官方 readPluginMeta 约定），package.json 声明 `icon` 并将两者入包。

## [0.4.2] - 2026-09-11

### Changed
- README (en/zh) declares the dsh support floor as `>= 0.1.5-rc.2` (docs-only — the package declares no `@deepseek-ai/*` dependencies, so the manifest and the shipped artifact are unchanged)
- Release policy: prerelease tags publish on side dist-tags and never move `latest`

## [0.4.1] - 2026-09-05

### Changed
- Clean-uninstall documentation + an uninstall leg in the boot smoke asserting removal reconciles the profile tree back to stock: a README (en/zh) Uninstall section (`dsh plugin --profile <name> remove @aiwayds/dsh-mcp-adapter` — the host splices the bundles entry and drops the patch layer; the `mcp-adapter:` section in `~/.dsh/settings.yaml` deliberately stays so stable server ids survive a reinstall, delete it to purge and let ids re-allocate)

## [0.4.0] - 2026-09-03

### Changed
- **BREAKING — dsh host floor `>= 0.1.2-alpha.3`, rc-line support dropped**
  - dsh-settings removed the `settingsNamespace()` runtime helper: the `mcp-adapter` gate-state namespace is a plain literal now (type-level brand check via `SettingsNamespaceInput` + host-side runtime validation); only the `SettingsScope` type is imported
  - `JsonValue` no longer re-exports from the `@deepseek-ai/dsh-tools` root — it is imported from the alpha split package `@deepseek-ai/dsh-util-values` (type-only; the shipped artifact is unchanged)
- CI/publish rides the dsh RC/stable line: the host closure resolves at runtime to the newest of the `latest`/`next` dist-tags — the retired `@alpha` dist-tag is no longer followed (policy 2026-09-03)
- dsh host floor re-declared as `>= 0.1.2-rc.1`; the alpha line is no longer a supported target
- README (en/zh) declares RC/stable-only support (CI and releases resolve the newest `latest`/`next` dist-tag at runtime; the alpha line is no longer supported)

### Added
- Boot smoke (`npm run smoke`, `scripts/smoke-boot.mjs`): mounts the packed plugin into a scratch dsh profile and boots it with the real dsh CLI (runtime proof that the plain-literal settings namespace registers); CI installs the host from the rolling rc/stable line (see Changed) and gains a daily schedule

## [0.2.2] - 2026-08-29

### Changed
- npm metadata-only release: add keywords (dsh, dsh-plugin, deepseek-harness, mcp, meta-tools, token-saving) for registry discoverability; no code changes
