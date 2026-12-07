# Changelog

All notable changes to `self-evolving-workflow` are documented in this file.

## [0.12.0] - 2026-12-07

### 中文说明

- **Orca 插件托管契约、Harvest 流式进度与可选批量比对（PR #5）**：为本地面板服务端新增宿主令牌（`--token`）、`/api/v1/health` 能力契约、只读代码图谱总览接口与旧版 `closeouts` 表兼容读取；为 `evolve kb harvest` 增加 `stderr` 阶段进度流（保持纯 JSON `stdout`）、`--timeout-ms` 超时覆盖、瞬态错误重试（`TimeoutError` / `429` / `502` / `504`）以及默认关闭、按需开启的小批量 Wiki 比对（`--batch-compare` / `batchCompare` / `AGENT_MEMORY_COMPARE_BATCH`），格式异常时自动回退单条比对。
- **Windows Antigravity `entries` 模式受管清单修复（PR #4）**：在 `evolve skill link --host agy` 的默认 `--mode entries` 模式下自动维护 `.agents/skills.json`（`src/install/link-manifest.ts`），解决 Windows 上 AGY 跳过子目录 NTFS Junction 的发现问题，支持已有自定义清单无损合并、Git 跟踪清单保护及多 Worktree 共享 `.git/info/exclude` 联动。
- **模糊记忆相关 Skill、规则提示词与 L1 抽取优化**：同步升级 `ew-knowledge`（`v0.4.0`）、`ew-knowledge-curate`（`v0.2.0`）、`rules/AGENTS.md` 与项目 `AGENTS.md`，补全模糊记忆 `[FUZZY]` 下钻（`--within` / `--members`）、读后升温、非冲突冷记忆折叠与 `kb consolidate` / `kb topics` 规范；在 L1 工程抽取 Prompt 与解析器中支持可选动态 `topic` / `tags` 透传。
- **验证**：`npm test`（含 `npm run build` 与全量 `test/*.test.mjs`）`201/201` 通过（0 失败 / 0 跳过）、`npm run test:ew-layout` 通过、`node dist/workflow-cli.js skill validate --all` `32/32` 通过、`npm pack --dry-run` `621` 个文件（打包 `7.6 MB` / 解包 `17.0 MB`）。

### English Summary

- **Orca Plugin Host Contract, Harvest Progress & Opt-in Batch Compare (PR #5)**: Added host token support (`--token`), `/api/v1/health` capability metadata, read-only CodeGraph overview API, and resilient legacy `closeouts` schema reads in the panel server; added `stderr` progress streaming (preserving pure JSON `stdout`), `--timeout-ms`, transient retry (`TimeoutError` / `429` / `502` / `504`), and opt-in small-batch Wiki comparison (`--batch-compare` / `batchCompare` / `AGENT_MEMORY_COMPARE_BATCH`) with automatic single-item fallback.
- **Managed `.agents/skills.json` for Antigravity `entries` Mode on Windows (PR #4)**: Added `src/install/link-manifest.ts` so `evolve skill link --host agy` in `--mode entries` maintains `.agents/skills.json` declaratively alongside per-entry links, preserving custom untracked manifests, protecting Git-tracked manifests, and coordinating multi-worktree `.git/info/exclude`.
- **Skills, Rules & L1 Extraction Prompts for Fuzzy Memory**: Updated `ew-knowledge` (`v0.4.0`), `ew-knowledge-curate` (`v0.2.0`), `rules/AGENTS.md`, and `AGENTS.md` with fuzzy memory drill-down (`--within` / `--members`), promotion-on-read, non-conflicting consolidation, and `kb consolidate` / `kb topics` guidance; added optional dynamic `topic` / `tags` guidance and pass-through in L1 code extraction.
- **Verification**: `npm test` (`npm run build` + `test/*.test.mjs`) passed `201/201` (0 failed, 0 skipped), `npm run test:ew-layout` passed, `skill validate --all` passed `32/32`, and `npm pack --dry-run` produced `621` files (`7.6 MB` packed / `17.0 MB` unpacked).

## [0.11.0] - 2026-12-07

### 中文说明

- **分层记忆模型与多归属模糊记忆（`src/memory.ts`、`src/knowledge-decay.ts`）**：在 `.evolve/memory.db` 增量引入 `hot / warm / fuzzy / deep` 四层状态机、`memory_clusters` 与多对多 `memory_fuzzy_members` 关系表；非冲突冷记忆不再删除，而是下沉为 `deep` 并合成长半衰期（90 天）的 `fuzzy` 模糊记忆保留顶层轮廓索引与聚合精确字面量。
- **动态分类、双模式生成与自动触发（`src/memory-consolidate.ts`、`src/agent-memory-prompts.ts`、`src/memory-history.ts`）**：新增基于主语锚点、代码路径与语料 TF-IDF 的在线动态分类与多归属聚类；支持非 LLM 抽取式（`extractive`）与 LLM 语义精炼（`llm` / `auto` 自动降级）双模式，聚簇前自动隔离冲突记忆；在 `kb add` 与 Hook 提取写入后按阈值自动静默整理。
- **簇内下钻检索、读后升温与 CLI 扩展（`src/kb.ts`、`src/search.ts`、`src/search-format.ts`、`src/cli/kb-ops.ts`、`src/knowledge-lint.ts`、`src/knowledge-telemetry.ts`）**：顶层命中模糊记忆时展示 `[FUZZY · N members]` 与下钻提示，支持 `--within <fuzzy-id>` 簇内继续搜索、`--members` 查看成员与 `--expand-fuzzy` 自动展开；显式 `kb get` 读取或正向反馈触发 `deep → warm → hot` 阶梯升温（14 天冷却防震荡）与多归属安全的空壳归档；新增 `evolve kb consolidate`、`evolve kb topics` 及 `consolidates` / `promotes_tier` 血缘追踪。
- **验证**：新增单元测试（`test/fuzzy-memory.test.mjs`）与 160 天多主题演进模拟测试（`test/memory-simulation.test.mjs`）；`npm test`（含 `npm run build` 与全量 `test/*.test.mjs`）`192/192` 通过（0 失败 / 0 跳过）、`npm run test:ew-layout` 通过、`node dist/workflow-cli.js skill validate --all` `32/32` 通过、`npm pack --dry-run` `619` 个文件（打包 `7.6 MB` / 解包 `16.9 MB`）。

### English Summary

- **Hierarchical Memory Tiers & Multi-Parent Fuzzy Memory (`src/memory.ts`, `src/knowledge-decay.ts`)**: Added incremental SQLite schema support for `hot / warm / fuzzy / deep` tiers, `memory_clusters`, and many-to-many `memory_fuzzy_members`; non-conflicting cold memories are folded to `deep` instead of deleted, consolidated into long-half-life (90d) `fuzzy` summary memories with aggregated exact-value literals.
- **Dynamic Taxonomy, Dual-Mode Consolidation & Auto-Trigger (`src/memory-consolidate.ts`, `src/agent-memory-prompts.ts`, `src/memory-history.ts`)**: Added lead-anchor and TF-IDF dynamic classification with multi-parent clustering, conflict isolation guards, and both non-LLM (`extractive`) and LLM (`llm` / `auto` fallback) synthesis modes, plus threshold-throttled auto-consolidation on `kb add` and host hooks.
- **In-Cluster Drill-Down, Promotion-on-Read & CLI (`src/kb.ts`, `src/search.ts`, `src/search-format.ts`, `src/cli/kb-ops.ts`, `src/knowledge-lint.ts`, `src/knowledge-telemetry.ts`)**: Added `[FUZZY · N members]` drill-down hints, `--within <fuzzy-id>` scoped search, `--members`, and `--expand-fuzzy`; explicit `kb get` reads and positive feedback promote memories (`deep → warm → hot`) with a 14-day cooldown and multi-parent-safe shell archival; added `evolve kb consolidate`, `evolve kb topics`, and `consolidates` / `promotes_tier` lineage edges.
- **Verification**: Added unit tests (`test/fuzzy-memory.test.mjs`) and a 160-day lifecycle simulation (`test/memory-simulation.test.mjs`); `npm test` (`npm run build` + `test/*.test.mjs`) passed `192/192` (0 failed, 0 skipped), `npm run test:ew-layout` passed, `skill validate --all` passed `32/32`, and `npm pack --dry-run` produced `619` files (`7.6 MB` packed / `16.9 MB` unpacked).

## [0.10.0] - 2026-12-05

### 中文说明

- **Evolve Studio 控制台与 SEP-1865 MCP App（`src/mcp-app-server.ts`、`src/panel/*`、`ui/*`、`bin/evolve-mcp.mjs`）**：新增单文件自包含 Preact + TypeScript 控制台 **Evolve Studio**（`dist/app-panel.html`），同时适配 SEP-1865 MCP Apps（仅向模型暴露 3 个 `evolve_open_*` 入口，治理与会话操作工具隔离在 `visibility: ["app"]`，同步配置 `.mcp.json`、`mcp_config.json` 与宿主插件 `mcpServers`）及本地回环 HTTP 控制台（`evolve kb ui`、`evolve session ui`、`evolve kb mcp`），支持候选记忆分诊、基线 SHA 校验的 Wiki `propose -> apply` diff 审批、冲突裁决、CodeGraph 与三层会话追踪。
- **知识遥测、整理与可扩展导出（`src/knowledge-telemetry.ts`、`src/knowledge-export.ts`、`skills/ew-knowledge-curate/`、`docs/knowledge-telemetry-export.md`）**：新增 `.evolve/telemetry.db` 遥测事实表与 `evolve kb analytics` / `kb conflicts` / `kb lineage` / `kb export` 命令，支持 JSON IR、增量 Markdown 包、Notion 无头同步及 `.evolve/exporters/*.mjs` 自定义插件，并新增 `ew-knowledge-curate` Skill。
- **双轨 `ew-prototype` 与 `ew-impeccable` 协同（`skills/ew-prototype/`、`skills/ew-impeccable/`、`skills/ew-orchestrate/`、`skills/ew-odyssey/`）**：升级 `ew-prototype`（`session-mode: run`，`v0.2.0`）为 `arch` + `frontend` 双轨原型枢纽并内置离线 UI/架构数据集与纯 Node 工具（`arch-scan.mjs`、`stack-eval.mjs`、`ui-search.mjs`、`proto-commit.mjs`、`proto-preview.mjs`、`validate-tokens.cjs`），收口 `ew-impeccable` 继承上游批准的 `DESIGN.md` / `PRODUCT.md` 契约并清理冗余角色与参考文档。
- **本地自进化保护与多 Worktree 同步（`src/install/*`）**：为 `evolve update` 增加本地自进化与三方基线分歧保护（覆盖 `project_sync`、本地 learnings、已应用 replay 提交与更高本地版本）及插件局部更新防裁保护，并在更新后自动刷新其余活跃 worktree 的受管软链接与 Git Hook。
- **验证**：`npm test`（含 `npm run build` 与 `node --test test/*.test.mjs`）`185/185` 通过（0 失败 / 0 跳过）、`npm run test:ew-layout` 通过、`tsc -p ui/tsconfig.json --noEmit` 通过、`node dist/workflow-cli.js skill validate --all --working-tree` `32/32` 通过、`npm pack --dry-run` `617` 个文件（打包 `7.5 MB` / 解包 `16.8 MB`）。

### English Summary

- **Evolve Studio Workbench & SEP-1865 MCP App (`src/mcp-app-server.ts`, `src/panel/*`, `ui/*`, `bin/evolve-mcp.mjs`)**: Added the self-contained **Evolve Studio** UI (`dist/app-panel.html`) supporting both SEP-1865 MCP Apps (3 model-visible `evolve_open_*` entrypoints with CRUD/governance isolated to `visibility: ["app"]`, `.mcp.json`, `mcp_config.json`, and plugin `mcpServers`) and loopback HTTP (`evolve kb ui`, `evolve session ui`, `evolve kb mcp`) for candidate triage, baseline-SHA Wiki `propose -> apply` diffs, conflict resolution, CodeGraph inspection, and three-tier session lineage.
- **Knowledge Telemetry, Curation & Extensible Export (`src/knowledge-telemetry.ts`, `src/knowledge-export.ts`, `skills/ew-knowledge-curate/`, `docs/knowledge-telemetry-export.md`)**: Added `.evolve/telemetry.db` tracking and `evolve kb analytics`, `kb conflicts`, `kb lineage`, and `kb export` (`json`, `markdown`, headless `notion`, and custom `.evolve/exporters/*.mjs` plugins), together with the new `ew-knowledge-curate` Skill.
- **Dual-Track `ew-prototype` & `ew-impeccable` Contract Alignment (`skills/ew-prototype/`, `skills/ew-impeccable/`, `skills/ew-orchestrate/`, `skills/ew-odyssey/`)**: Upgraded `ew-prototype` (`session-mode: run`, `v0.2.0`) with `arch` and `frontend` playbooks, offline datasets, and pure Node tools (`arch-scan.mjs`, `stack-eval.mjs`, `ui-search.mjs`, `proto-commit.mjs`, `proto-preview.mjs`, `validate-tokens.cjs`), while scoping `ew-impeccable` to inherit approved `DESIGN.md` / `PRODUCT.md` contracts and pruning redundant roles/playbooks.
- **Local Evolution Protection & Multi-Worktree Link Sync (`src/install/*`)**: Added `detectLocalSkillEvolution` and 3-way divergence guards to `evolve update`, preserved full Skill sets on partial plugin updates and plugin learnings, and extended post-update refresh to secondary active worktrees and managed Git hooks.
- **Verification**: `npm test` (`npm run build` + `test/*.test.mjs`) passed `185/185` (0 failed, 0 skipped), `npm run test:ew-layout` passed, `tsc -p ui/tsconfig.json --noEmit` passed, `skill validate --all --working-tree` passed `32/32`, and `npm pack --dry-run` produced `617` files (`7.5 MB` packed / `16.8 MB` unpacked).

## [0.9.2] - 2026-12-03

### 中文说明

- **Antigravity `/swarm` 宿主适配器升级**：更新 `skills/ew-swarm/references/host-adapters.md`，补全首轮创建与延迟板面工具规则、`open_board` 输出、小写成员名映射与 `tasks` 分片批量派发、`narrator` / `monitor` 共存与 `[done]` 结束信号、`channels` 分区、**blind-scorer 禁发 `self_score` 的板面隔离**、`swarm_wait{since}` 游标等待、`#seq` 引用、`fork` 边界、`swarm{action:"model"}` 原地配额切换及跨轮 `kill` 前落地策略。
- **跨宿主通用 `ew-swarm` 编排与 Worker Brief 契约优化**：升级 `team-coordination.md`、`swarm-protocol.md`、`roles/coordinator/*` 与 `agents/team-worker.md`，明确 Coordinator 只编排判断不亲自探索/评分、按独立分支数精简 `n_ants`、优先推荐可验证评分、为 `ant`/`scorer`/`analyst` 补全自包含稀疏指针载荷（`role_read_cmd`、`output_path`、`workspace_mode`、`knowledge_reads_path`、`must_not_touch`、`done_criteria`），并为 Phase 0–4 增加 `Done when` 检查条件。
- **Skill 元数据与角色规范对齐**：清理 `skills/ew-swarm/SKILL.md` 在 `disable-model-invocation: true` 下残留的 `Triggers on ...` 描述并将 Skill 版本更新至 `0.6.1`，同步对齐 `ant` / `scorer` / `analyst` 角色边界与 `swarm-config-template.json` 的跨宿主工具提示。
- **验证**：通过 `npm test`（含 `npm run build` 与全量 `test/*.test.mjs`）、`npm run test:ew-layout`、`python -B skills/ew-swarm/scripts/test_aco.py`（97/97）、`node dist/workflow-cli.js skill validate --all`（31/31）及 `npm pack --dry-run`（`400` 个文件，打包 `5.7 MB` / 解包 `8.9 MB`）校验。

### English Summary

- **Antigravity `/swarm` Host Adapter Upgrade**: Updated `skills/ew-swarm/references/host-adapters.md` with Turn-1 delayed board tool handling, `open_board` output, lowercase handle mapping and `tasks` sharded batch dispatch, `narrator` / `monitor` coexistence and `[done]` termination posts, `channels` isolation, **blind-scorer board hygiene (keeping `self_score` off shared channels)**, `swarm_wait{since}` cursor discipline, `#seq` pointers, `fork` constraints, in-place `swarm{action:"model"}` quota switching, and workspace landing before `kill`.
- **Harness-Neutral Orchestration & Self-Contained Briefs**: Upgraded `team-coordination.md`, `swarm-protocol.md`, `roles/coordinator/*`, and `agents/team-worker.md` to enforce coordinator-worker separation, lean branch-matched `n_ants` sizing, verified-first scoring, complete sparse-pointer payloads (`role_read_cmd`, `output_path`, `workspace_mode`, `knowledge_reads_path`, `must_not_touch`, `done_criteria`), and checkable `Done when` criteria across Phases 0–4.
- **Skill Metadata & Role Spec Alignment**: Stripped `Triggers on ...` from `skills/ew-swarm/SKILL.md` (`disable-model-invocation: true`), bumped the Skill version to `0.6.1`, aligned `ant` / `scorer` / `analyst` boundaries, and neutralized `tools_hint` in `swarm-config-template.json`.
- **Verification**: Verified with `npm test` (`npm run build` + `test/*.test.mjs`), `npm run test:ew-layout`, `python -B skills/ew-swarm/scripts/test_aco.py` (`97/97`), `node dist/workflow-cli.js skill validate --all` (`31/31`), and `npm pack --dry-run` (`400` files, `5.7 MB` packed / `8.9 MB` unpacked).

## [0.9.1] - 2026-12-03

### 中文说明

- **隔离安装布局与按子项受管链接（PR #2）**：新增 `--host evolve`（`.evolve/skills` 与 `.evolve/agents`）与 `evolve skill link [apply|status|remove|hook]`，支持逐项链接、`.git/info/exclude` 局部排除、混合宿主防误覆写、`--agent-fallback hardlink` 断链识别、`--all-worktrees` 及本地 `post-checkout` / `post-merge` Git Hook 自动同步，并在受管 `AGENTS.md` 内置无 `evolve` CLI 静默激活守卫。
- **项目级默认安装路径切换为 `.agents/`**：`--scope project` 省略 `--host` 时默认写入 `.agents/skills/`、`.agents/agents/`（`.md`）与 `AGENTS.md`（保留已有旧版 `skills/` 仓库的状态检测与升级兼容），同步修复 `ew-impeccable` 的 `impeccable.mjs` 对多宿主安装路径的 Hook/Context/Doctor 解析。
- **测试夹具与回放提速（PR #3）**：在 `src/skill-replay.ts` 引入 `BlobCache` 与单次 `git rev-parse` 优化，为自动刷新注入 `EVOLVE_SKIP_CODEGRAPH_REFRESH=1`，并在 `test/evolve-workflow-support.mjs` 引入夹具模板缓存。
- **文档与仓库门面精简优化**：更新 `docs/install.md` 并重构 `README.md` 首屏结构，突出核心能力、3 步快速开始、可折叠安装方式及全部 8 个工作流 Skill。
- **验证**：`npm test` 全部 `171/171` 通过（0 失败 / 0 跳过）、`npm run test:ew-layout` 通过、`node dist/workflow-cli.js skill validate --all` `31/31` 通过、`npm pack --dry-run` `400` 个文件（打包 `5.7 MB` / 解包 `8.8 MB`）。

### English Summary

- **Isolated Layout & Managed Per-Entry Skill Links (PR #2)**: Added `--host evolve` (`.evolve/skills` + `.evolve/agents`) and `evolve skill link [apply|status|remove|hook]` with per-entry linking, `.git/info/exclude` isolation, mixed-host protection, `--agent-fallback hardlink` detach detection, `--all-worktrees` & local `post-checkout`/`post-merge` hooks, plus a silent CLI-availability guard in managed `AGENTS.md`.
- **Default Project Install Target Switched to `.agents/`**: Omitting `--host` in `--scope project` now defaults to `.agents/skills/`, `.agents/agents/` (`.md`), and `AGENTS.md` while keeping detection/upgrade compatibility for existing legacy `skills/` installs; fixed `skills/ew-impeccable/scripts/impeccable.mjs` to resolve multi-host EW install paths for `hooks`, `context`, `doctor`, and `pin`.
- **Replay & Test Fixture Speedup (PR #3)**: Added `BlobCache` and single `git rev-parse` in `src/skill-replay.ts`, `EVOLVE_SKIP_CODEGRAPH_REFRESH=1` across auto-refresh paths, and cached fixture templates in `test/evolve-workflow-support.mjs`.
- **Docs & README Redesign**: Updated `docs/install.md` and streamlined `README.md` with a centered hero, capability table, 3-step quick start, collapsible advanced install options, and all 8 shipped workflow Skills.
- **Verification**: `npm test` passed `171/171` (0 failed, 0 skipped), `npm run test:ew-layout` passed, `skill validate --all` passed `31/31`, and `npm pack --dry-run` produced `400` files (`5.7 MB` packed / `8.8 MB` unpacked).

## [0.9.0] - 2026-12-03

### 中文说明

- **Git 批读取、惰性分发与测试提速**：[src/workflow-skills.ts](src/workflow-skills.ts) 引入 `git ls-tree` 缓存与 `git cat-file --batch` 批读取，[src/upstream/tokenize.ts](src/upstream/tokenize.ts) 将 Jieba 词典改为惰性加载，配合 `src/cli/*` 动态导入优化，使 `skill validate ew-orchestrate` 从 `11,354 ms` 降至 `710 ms`（`16.0x`），全量 `npm test` 从 `1,081,433 ms` 提速至约 `214s`（`5.04x`）；新增 `skill validate --working-tree` 严格漂移门禁。
- **核心模块深度解耦与环形依赖消除**：打破 `wiki.ts` / `wiki-ingest.ts` / `wiki-change.ts` 三角循环依赖；将原千行级大文件（`workflow-install`、`workflow-runtime`、`memory-history`、`knowledge-cli`、`workflow-cli`）拆分为 `src/install/*`、`src/runtime/*`（含只读解耦 [src/runtime/session-queries.ts](src/runtime/session-queries.ts)）、`src/history/*`、`src/cli/*` 与 [src/upstream/llm.ts](src/upstream/llm.ts)，保持对外导出与启动性能不变。
- **全链路安全、SQLite 事务与 Windows 可靠性加固**：支持直接 Node 执行 npm JS shim（`shell: false`）、校验外部 CLI ID/Worktree 参数/HTTP Host 与 CSRF、`memoryModelSettings` 凭证外泄防护；[src/common.ts](src/common.ts) 增加 SQLite 嵌套 `SAVEPOINT` 支持，统一锁重试与 `writeJsonAtomic` / `writeTextAtomic` 原子写入，修复 `kb doctor`、`not_applicable` 反馈、语义游标与损坏作业/提醒文件隔离。
- **工作流规格、脚本与打包测试完善**：补全全部 8 个 `ew-odyssey` `prepare/odyssey-*.md` 的 `required_links`，清理不存在的 `evolve capabilities` 引用并统一 `ew-companion` 边界及可重定位路径；加固 `ew-swarm` Python 控制器数值排序/UTF-8/脚本根路径约束与 `workflow-evolve` / `ew-impeccable` 脚本安全；将 `test/ew-layout.test.mjs` 收编进 `npm test`，移动 `@types/emscripten` 至 `devDependencies` 并同步全部插件清单。
- **验证**：`npm test` 全部 `167/167` 通过（0 失败 / 0 跳过）、`npm run test:ew-layout` 通过、`skill validate --all` `31/31` 通过、`python -B skills/ew-swarm/scripts/test_aco.py` `97/97` 通过、`npm pack --dry-run` `394` 个文件（解包 `8.7 MB`）。

### English Summary

- **Git Batch Caching, Lazy CLI Dispatch & Test Speedup**: Added `git ls-tree` caching and `git cat-file --batch` streaming in `src/workflow-skills.ts`, lazy Jieba dictionary initialization in `src/upstream/tokenize.ts`, and lazy CLI subcommand loading across `src/cli/*`, speeding up `skill validate ew-orchestrate` by `16.0x` (`11,354 ms` -> `710 ms`) and full `npm test` by `5.04x` (`1,081,433 ms` -> ~`214s`), alongside a new `--working-tree` drift check in `skill validate`.
- **Deep Module Decomposition & Cycle Removal**: Broke the 3-way circular dependency across `wiki*` modules and decomposed 4 oversized modules (`workflow-install`, `workflow-runtime`, `memory-history`, `knowledge-cli` + `workflow-cli`) into cohesive `src/install/*`, `src/runtime/*`, `src/history/*`, `src/cli/*`, and `src/upstream/llm.ts` packages while preserving public exports.
- **Security, SQLite Transaction & Windows Reliability Hardening**: Unwrapped npm JS shims to `shell: false`, validated external session/model/worktree/skill IDs and HTTP Host/CORS headers, blocked project `baseUrl` API key exfiltration, added nested SQLite `SAVEPOINT` support in `src/common.ts`, centralized retryable locks and atomic writes, and isolated corrupt hook/reminder/retrospective records plus `kb doctor` / `not_applicable` accuracy.
- **Workflow Specs, Scripts, Metadata & Tests**: Added `required_links` across all 8 `ew-odyssey` prepare specs, removed phantom `evolve capabilities` references, made cross-package links relocatable, hardened `ew-swarm`, `workflow-evolve`, and `ew-impeccable` scripts, integrated `test/ew-layout.test.mjs` into `npm test`, moved `@types/emscripten` to `devDependencies`, and synced `.antigravity-plugin/plugin.json`.
- **Verification**: `npm test` passed `167/167` (0 failed, 0 skipped), `npm run test:ew-layout` passed, `skill validate --all` `31/31` passed, `python -B skills/ew-swarm/scripts/test_aco.py` `97/97` passed, `npm pack --dry-run` 394 files (8.7 MB unpacked).

## [0.8.3] - 2026-12-02

### 中文说明

- **Windows 安装与同步瞬态锁重试（PR #1，@zhao-wuyan）**：在 [src/workflow-install.ts](src/workflow-install.ts) 新增 `renameWithRetry`（仅在 `win32` 对 `EPERM` / `EBUSY` / `EACCES` 做有界指数退避 `[25, 50, 100, 200, 400]` ms 重试），提取公共 `replacePathAtomic` 统一 Skill/Agent/Plugin 安装与 `syncProjectSkills` 的原子替换逻辑，并为 `rmSync` 清理调用补充 `{ maxRetries: 5, retryDelay: 50 }`，同时在 `test/evolve-workflow.test.mjs` 新增对应单元测试。
- **移除 `release-gate` 非发布示例包并沉淀发版记忆**：删除 `skills/release-gate`、`skills/.npmignore`、相关排除白名单与 `release-gate-flow` 示例脚本/夹具（保留通用 `skill-evolution` 回归），同步更新文档与 `entries/release-guide` Wiki，并将项目标准 npm / GitHub Release 发布流程保存到项目 `episodic` 记忆（`project-release-workflow`）。
- **验证**：`npm run build` 通过、全部 `16` 个测试文件 `161/161` 通过（148/148 其余套件 + `test/evolve-workflow.test.mjs` 13/13，其中 `memory-hook-fixes.test.mjs` 并发超时项单独复跑 `9/9` 通过）、`npm run test:ew-layout` 通过、`skill validate --all` `31/31` 通过、`npm pack --dry-run` `354` 个文件（8.7 MB）。

### English Summary

- **Transient Windows Lock Retry for Skill/Agent/Plugin Install Rename (PR #1, @zhao-wuyan)**: Added bounded exponential backoff `renameWithRetry` (`[25, 50, 100, 200, 400]` ms on `win32` for `EPERM` / `EBUSY` / `EACCES`) and shared `replacePathAtomic` in `src/workflow-install.ts` across skill/agent/plugin install, `syncProjectSkills`, and atomic manifest writes, added `{ maxRetries: 5, retryDelay: 50 }` on `rmSync` cleanups, and covered all branches with unit tests in `test/evolve-workflow.test.mjs`.
- **Remove `release-gate` Non-Shipped Skill & Persist Release Workflow in Memory**: Removed `skills/release-gate`, `skills/.npmignore`, `nonShippedSkills` exclusions, and `release-gate-flow` test fixtures (keeping `test/skill-evolution.test.mjs`), updated docs and `entries/release-guide` Wiki, and persisted the standard npm/GitHub release workflow in `episodic` memory (`project-release-workflow`).
- **Verification**: `npm run build` passed; all 16 test files passed (`161/161`, with `memory-hook-fixes.test.mjs` verified `9/9` standalone after a parallel contention timeout); `npm run test:ew-layout` passed; `skill validate --all` `31/31` passed; `npm pack --dry-run` 354 files (8.7 MB unpacked).

## [0.8.2] - 2026-12-02

### 中文说明

- **记忆生命周期（`active` / `superseded` / `archived`）与取代链路**：新增 `MemoryLifecycleStatus`、`status` 与 `superseded_by` 列（兼容只读/历史库延迟检查），默认检索、列表与 Exact 匹配过滤已取代或归档记录（支持 `--status deprecated|all` 追溯），并在 `kb add` / `kb update` 打通 `--status` 与 `--supersedes`。
- **反馈驱动衰减与检索降权闭环**：扩展 `computeDecayFactor` 与 `applyBoundedExploration`，使 `kb feedback` 的 `ineffective` / `conflict` 统计持久化至 `memory_usage` 与 `wiki_usage`，加速负向记录衰减并在 RRF 融合、Exact 排序与探索提权中进行惩罚/屏蔽。
- **全量冲突/包含与膨胀 Lint 治理**：`kb lint` 移除 300 条记忆截断上限，新增 `bloated_memory`（`>8,000` P2 / `>32,000` P1）、`subset_duplicate`、`needs_review` 与 `apps|packages` 代码锚点；`knowledge-conflict` 补齐预计算特征剪枝、分句级 `opposite_stance` 与对齐一致的 `subset_containment` 检测；`extractMemoryInputs` 新增按 `AGENT_MEMORY_MAX_PROMPT_CHARS`（默认 `18,000`）分块裁剪，避免小上下文模型收尾溢出。
- **验证**：`npm run build` 通过、16 个测试文件 160/160 通过、`npm run test:ew-layout` 通过、`npm run test:release-gate-flow` 通过、`skill validate --all` 32/32 通过、`npm pack --dry-run` 354 个文件（8.7 MB）。

### English Summary

- **Episodic Memory Lifecycle (`active` / `superseded` / `archived`)**: Added `MemoryLifecycleStatus`, `status`, and `superseded_by` columns with read-only legacy DB compatibility, filtered default search/list/exact queries to `active` records (preserving `--status deprecated|all`), and wired `--status` / `--supersedes` in `kb add` and `kb update`.
- **Feedback-Driven Decay & Search Demotion Loop**: Extended `computeDecayFactor` and `applyBoundedExploration` with persisted `helpful_count`, `ineffective_count`, and `conflict_count` across `memory_usage` and `wiki_usage`, accelerating decay and demoting penalized/contested entries in RRF, exact search, and exploration slots.
- **Full-Corpus Conflict/Containment Lint & Prompt Chunking**: Removed the 300-record cap in `kb lint`, added `bloated_memory`, `subset_duplicate`, negative-feedback `needs_review`, and `apps|packages` repo anchors; added precomputed pruning, clause-level `opposite_stance`, and step-1 `subset_containment` in `knowledge-conflict`; added `AGENT_MEMORY_MAX_PROMPT_CHARS` (default `18,000`) chunking in `extractMemoryInputs`.
- **Verification**: `npm run build` passed; all 16 test files passed (`160/160`); `npm run test:ew-layout` passed; `npm run test:release-gate-flow` passed; `skill validate --all` `32/32` passed; `npm pack --dry-run` 354 files (8.7 MB unpacked).

## [0.8.1] - 2026-12-01

### 中文说明

- **外部 OpenAI 兼容 API 配置扩展与凭证隔离**：扩展 `evolve kb config`（交互式 TUI、`-` 清空字段、脱敏预览及 `--reasoning-effort` / `--temperature` / `--max-tokens` / `--top-p` / `--clear-model`，拒绝明文 `--api-key`）、`config.json` 与 `AGENT_MEMORY_LLM_*` 环境变量（支持 `apiKey`、`reasoningEffort`、`temperature`、`maxTokens`、`topP`、`extraBody`），在切换 `baseUrl` 时隔离不同端点的凭证与模型私有参数，并增强 `kb doctor` 与模型请求转发。
- **CodeGraph 大库保护与未建库延期退避**：新增 `CodeGraph.shouldDeferInitialAutoBuild()` 与 `CodeIndexDeferredError`，使 `CodeGraph.refresh()` 复用自动刷新阈值与锁退避保护；修复纯数字 `codegraph.lock` PID 解析，新增 15 秒长阶段进度心跳，并在混合检索（`unifiedSearch` / `search`）与 `--liftoff-only` 预检中优雅降级。
- **Windows 测试清理修复**：将 `test/knowledge-pipeline.test.mjs` 临时目录清理从同步 `rmSync` 改为异步 `fs/promises.rm`，确保正确等待已分离 worker 退出并避免 `EBUSY`。
- **验证**：`npm test` 156/156 通过、`npm run test:ew-layout` 通过、`npm run test:release-gate-flow` 通过（`candidate_passed: true`、`rollback: verified`）、`skill validate --all` 32/32 通过、`npm pack --dry-run` 354 个文件（8.6 MB）。

### English Summary

- **Extended External OpenAI-Compatible API Config & Endpoint Isolation**: Added `apiKey`, `reasoningEffort`, `temperature`, `maxTokens`, `topP`, and `extraBody` support across interactive `evolve kb config` TUI (with `-` field clearing, secret redaction, `--reasoning-effort`/`--temperature`/`--max-tokens`/`--top-p`/`--clear-model`, and no plaintext `--api-key`), `config.json`, `AGENT_MEMORY_LLM_*` env vars, `kb doctor`, and model requests, isolating credentials and model-specific parameters when switching `baseUrl`.
- **CodeGraph Protection & Uninitialized Repo Deferral**: Added `CodeGraph.shouldDeferInitialAutoBuild()` and `CodeIndexDeferredError`, routed `CodeGraph.refresh()` through auto-refresh threshold/lock safeguards, fixed decimal PID parsing in `codegraph.lock`, added a 15s progress heartbeat for long indexing phases, and degraded gracefully in mixed search and `--liftoff-only` prechecks.
- **Windows Test Cleanup Fix**: Switched `test/knowledge-pipeline.test.mjs` temp fixture cleanup from `rmSync` to `fs/promises.rm` so retries wait cleanly for detached workers on Windows.
- **Verification**: `npm test` 156/156 passed; `npm run test:ew-layout` passed; `npm run test:release-gate-flow` passed (`candidate_passed: true`, `rollback: verified`); `skill validate --all` 32/32 passed; `npm pack --dry-run` 354 files (8.6 MB unpacked).

## [0.8.0] - 2026-11-28

### 中文说明

- **一键快速安装与自动更新（`evolve update` / `evolve skill update`）**：默认以非交互模式（`--upgrade --prune --yes`）自动扫描并更新项目级与用户级已安装的 Skill 目录及宿主原生插件，同时清理已退役旧包；若尚未检测到任何安装，则默认快速安装到用户级全部宿主（`codex` / `claude` / `agy`），并补充对应集成与工作流测试及文档。
- **`ew-skill-design` 自进化闭环设计指南（v0.8.0）**：新增 `references/self-evolving-loop.md`，定义面向高变异性/高频回归领域的双层自进化架构——数据层（按需 `playbooks/<domain>/` + `evolve kb` 记忆的预检检索、分层验证与去重沉淀）与流程层（`>= 2` 重复盲区才触发的受控升级提案），并同步更新包契约与静态校验清单。
- **发布流程规范化**：更新项目发布指南 Wiki（`wiki/entries/release-guide.md`），统一后续版本发布说明为精简中英文双语格式。
- **验证**：`npm test` 152/152 通过、`npm run test:ew-layout` 通过、`skill validate --all` 32/32 通过、`npm pack --dry-run` 354 个文件（8.6 MB）。

### English Summary

- **One-Command Quick Install & Auto-Update (`evolve update` / `evolve skill update`)**: Added non-interactive auto-update (`--upgrade --prune --yes` by default) that detects and upgrades installed project/user Skill directories and native host plugins while pruning retired packages, falling back to a user-level quick install across `codex`, `claude`, and `agy` when no existing installation is found, with accompanying docs and tests.
- **Self-Evolving Loop Design Guide in `ew-skill-design` (v0.8.0)**: Added `references/self-evolving-loop.md` specifying a dual-layer architecture separating per-run data-layer evolution (`playbooks/<domain>/` + `evolve kb` episodic memory) from governed process-layer upgrades (`>= 2` repeated blind spots), and updated package contract and validation checklists.
- **Release Process Standardization**: Updated `wiki/entries/release-guide.md` to standardize concise bilingual (ZH/EN) release notes for subsequent releases.
- **Verification**: `npm test` 152/152 passed; `npm run test:ew-layout` passed; `skill validate --all` 32/32 passed; `npm pack --dry-run` 354 files (8.6 MB unpacked).

## [0.7.0] - 2026-11-24

### Highlights

- **Unified Search Fixes, CodeGraph Protection & Chinese Cross-Source Ranking (`src/kb.ts`, `src/search.ts`, `src/knowledge-cli.ts`, `src/code.ts`, `src/wiki-tokens.ts`, `src/wiki.ts`, `src/upstream/tokenize.ts`)**:
  - Fixed `.workflow/repository.json` / `.evolve/repository.json` auto-detection suppressing episodic memories in `evolve search` (`merged`), `evolve kb search`, and `evolve kb list`, and crashing `evolve search --from code` unless `--repository` is explicitly supplied.
  - Added default internal directory isolation (`.evolve/`, `.agent-memory/`, `.workflow/`) in `CodeGraph.search()` and idempotent `.git/info/exclude` management on `build`/`sync`, plus read-only snapshot opening (`openReadOnlyGraph()`) and `autoRefresh` safeguards (`AUTO_REFRESH_MAX_DB_BYTES`, `AUTO_REFRESH_MAX_FILES`, `AUTO_REFRESH_MAX_DIRTY_PATHS`) for large or heavily dirty repositories while preserving incomplete-build recovery.
  - Fixed Chinese stop-word filtering in `tokenizeWiki()` (with `tok:v2` index fingerprint bump) and `buildFtsQuery()`, added scale-invariant multi-concept query coverage weighting in `merged` RRF fusion, and tightened bounded exploration `minRelevanceRatio` to `0.65`.
- **Durable Native Session Closeout Outbox, Version-Bound Feedback & Knowledge Diagnostics (`src/native-closeout.ts`, `src/storage-migration.ts`, `src/workflow-runtime.ts`, `src/knowledge-reads.ts`, `src/closeout.ts`, `src/memory-config.ts`, `src/history-signals.ts`, `src/knowledge-cli.ts`, `src/workflow-cli.ts`)**:
  - Made `evolve session complete` atomically freeze sealed Run reports, artifacts, decisions, and session memories into a durable `native_closeouts` outbox and dispatch background extraction; added `evolve kb closeouts`, `evolve kb harvest pending`, and classified candidates (`constraint`, `workflow_issue`, `deterministic_check`).
  - Added `evolve kb feedback` (bound to exact consumed read hashes without fabricated feedback), `evolve kb doctor`, `evolve kb migrate-storage`, and `evolve --version` / `-V`.
  - Decoupled the semantic LLM cursor in `src/history-signals.ts` so unchanged failed entries retry cleanly and unread history backfills when `--llm` is enabled.
- **Unified Managed Instructions & Strengthened Knowledge Gate (`rules/AGENTS.md`, `AGENTS.md`, `src/workflow-install.ts`, `skills/`, `wiki/entries/release-guide.md`)**:
  - Rendered managed host instructions from single-source `rules/AGENTS.md` and refreshed instructions during Skill/Plugin installs; explicitly restored `git`/release/maintenance and mid-conversation scope-change triggers in Knowledge Gate instructions.
  - Streamlined closeout and memory recording directives across `ew-knowledge`, `ew-orchestrate`, `ew-odyssey`, and `workflow-evolve`, and added the project release guide Wiki entry (`wiki/entries/release-guide.md`).

### Verification

- `npm run build`: passed
- `npm test` (`node --test test/*.test.mjs`): 151/151 passed
- `npm run test:ew-layout`: passed
- `node dist/workflow-cli.js skill validate --all`: 32/32 passed
- `npm pack --dry-run`: 353 files, 8.6 MB unpacked

## [0.6.0] - 2026-11-24

### Highlights

- **Incremental Cross-Host Signal Collection & Run History Search (`src/history-signals.ts`, `src/memory-history.ts`, `src/memory-reminders.ts`, `src/search-format.ts`, `src/knowledge-cli.ts`, `src/workflow-cli.ts`)**:
  - Added `evolve history collect|list|search|show` to incrementally index and search Codex, Claude Code, and Antigravity (`agy`) execution histories (`byte_offset` cursors in `.evolve/history-signals.db` skip unchanged transcripts and re-scan only new bytes).
  - Unified four signal sources (`transcript`, `memory`, `wiki`, and opt-in incremental `--llm`) with tool call/result/error parsing, noise-filtered `detectEntrySignals()`, `--role` parity across `--source signals|all`, and compact output rendering.
- **Agent-Executed `workflow-evolve` & Strengthened Skill Packaging/Sync (`skills/workflow-evolve/SKILL.md`, `skills/ew-skill-design/SKILL.md`, `src/workflow-skills.ts`, `src/workflow-install.ts`, `src/retrospective.ts`, `src/skill-design.ts`, `src/skill-replay.ts`, `src/closeout.ts`)**:
  - Streamlined `workflow-evolve` (`v0.5.0`) to an Agent-driven 4-step loop (`Collect -> Four-Way Triage & Strategy -> Execute Modify/Create -> Validate & Close`), keeping `evolve-loop.mjs` as an optional offline replay harness.
  - Added deterministic `evolve session review --no-llm` aggregation (covering `.evolve/runs/<session>/<run>/outputs/retrospective.json` and `memory.db`), `evolve skill sync` for project-local Skill distribution to host directories, project Skill discovery in `skill workflows`, `skill validate --all` scoping to committed project packages with `#heading` / `agents/openai.yaml` / `session-mode` checks, CRLF-tolerant `skill-replay` verification, optional `--skill` in `kb candidates route`, and `candidate_routes` tracking in `closeout.db`.
- **CodeGraph Lock & Dependency Update (`package.json`, `src/code.ts`, `test/unified-search.test.mjs`)**:
  - Updated `@colbymchenry/codegraph` to `1.6.4` and recognized `LockUnavailableError` in `isCodeLockError()` so mixed search gracefully degrades when the index is rebuilding.

### Verification

- `npm run build`: passed
- `npm run test:ew-layout`: passed
- `node dist/workflow-cli.js skill validate --all`: 32/32 passed
- `test/history-signals.test.mjs`, `test/evolve-workflow.test.mjs`, `test/integration.test.mjs`, and 12 unit/lifecycle suites: 142/142 passed
- `npm pack --dry-run`: 349 files, 8.5 MB unpacked

## [0.5.0] - 2026-11-24

### Highlights

- **Asymptotic Knowledge Decay, Usage Tracking & Bounded Exploration (`src/knowledge-decay.ts`, `src/memory.ts`, `src/wiki.ts`, `src/kb.ts`, `src/search.ts`)**:
  - Added bounded exponential time decay (`floor = 0.3`, type-specific half-lives `constraint: 180d`, `reference: 60d`, `episodic: 30d`, quantized to whole days) with logarithmic consumption rejuvenation (`read_count`) so frequently opened knowledge resists forgetting while search exposure (`search_hits`) alone never inflates rank.
  - Added persistent `memory_usage` and `wiki_usage` tables that track `content_hash`, `content_changed_at`, `search_hits`, and `read_count` across `wiki.build()` rebuilds (cleaning deleted pages on full rebuilds) while keeping explicit `readOnly` queries side-effect-free.
  - Added `applyBoundedExploration()` for non-paginated top-K search results (`limit >= 4`) to surface under-exposed relevant candidates without breaking multi-page pagination coverage.
- **Zero-LLM Heuristic Conflict Detection & Governed Resolution (`src/knowledge-conflict.ts`, `src/closeout.ts`, `src/wiki-entry.ts`, `src/wiki-change.ts`, `src/search-format.ts`)**:
  - Implemented bilingual (`en`/`zh`) normative stance detection (`detectStance()`) and non-ordinal value divergence checks (`classifyKnowledgeRelation()`, `findHeuristicConflicts()`, `findCorpusConflicts()`) with scope-overlap filtering.
  - Wired heuristic conflict checks into `KnowledgeStore.add()`, `harvestCompletion()` (`compareReferences()`), and `proposeWikiChange()` / `Wiki` ranking (`confidence: 'contested'` and `needs_review` penalties plus `[CONTESTED]` / `[NEEDS_REVIEW]` badges in compact and JSON outputs).
- **Read-Only Knowledge Audit Command & Closed-Loop Tests (`src/knowledge-lint.ts`, `src/knowledge-cli.ts`, `test/knowledge-lifecycle.test.mjs`, `test/knowledge-closed-loop.test.mjs`)**:
  - Added `evolve kb lint [--scope project|global|local] [--format compact]` to report freshness distributions, potential conflicts, exact duplicates, `needs_review`/`contested` entries, broken `[[wikilink]]`s, orphan pages, missing repository path anchors, and exposure concentration (`P0`/`P1`/`P2`).
  - Added unit and 6 end-to-end closed-loop tests covering storage, search, decay, conflict discovery, governed retirement/deletion, and post-cleanup verification.

### Verification

- `npm run build`: passed
- `npm test` (`node --test test/*.test.mjs`): 138/138 passed
- `npm run test:ew-layout`: passed
- `npm run test:release-gate-flow`: passed (`candidate_passed: true`, `rollback: verified`)
- `npm pack --dry-run`: 347 files, 8.5 MB unpacked

## [0.4.0] - 2026-11-24

### Highlights

- **Multi-Host Plugin & Marketplace Support (`.claude-plugin/`, `.codex-plugin/`, `.antigravity-plugin/`, `.agents/plugins/marketplace.json`)**:
  - Added repository-level plugin and marketplace manifests plus shared `rules/AGENTS.md` and `assets/logo.svg` for Claude Code, Codex, and Antigravity (`agy`), and included them in `package.json` `files`.
  - Extended `evolve skill install|upgrade|status` in `src/workflow-install.ts` and `src/workflow-cli.ts` with `--plugin` and `--path <dir>` to install project/user plugins, upsert Codex `.agents/plugins/marketplace.json` while preserving existing entries, emit Claude local marketplace manifests, render host-specific agent definitions (`.toml` for Codex, `.md` for Claude/AGY), and export standalone universal or per-host plugin bundles excluding `release-gate`.
  - Added project-scoped plugin `skills/` directories to `projectSkillRoots` in `src/workflow-skills.ts` so committed plugin installations bind cleanly to `evolve skill validate` and Runs.
  - Updated `README.md` and `docs/install.md` with multi-host plugin installation, Marketplace commands, and global CLI (`npm install -g self-evolving-workflow`) guidance.
- **Deferred Closeout & Session-Scoped Reminder Hygiene (`src/memory-history.ts`, `src/memory-reminders.ts`, `AGENTS.md`, `skills/`)**:
  - Filtered active session IDs in `buildSessionStartNotice()` and updated hook notices, `AGENTS.md`, `ew-impeccable`, `ew-odyssey`, and `ew-orchestrate` step workflows to defer `kb harvest` until explicit closeout or `evolve session complete`.

### Verification

- `npm run build`: passed
- `npm test` (`node --test test/*.test.mjs`): 125/125 passed
- `npm run test:ew-layout`: passed
- `npm run test:release-gate-flow`: passed (`candidate_passed: true`, `rollback: verified`)
- `npm pack --dry-run`: 341 files, 8.4 MB unpacked

## [0.3.1] - 2026-11-23

### Highlights

- **Sequential Run IDs & Lazy Run Directories (`src/workflow-runtime.ts`)**:
  - Replaced `run-<uuid>` generation in `WorkflowStore.next()` with Session-scoped sequential IDs (`run-001`, `run-002`, ...) via `nextRunId()`, preserving compatibility with historical `run-<uuid>` records and skipping existing/orphan directories.
  - Made `run_dir/outputs/` creation lazy in `next()` and `brief()` (pre-created only when `produces` declares a `required: true` slot), and automatically cleaned up empty `cancelled` Run directories that have no files or `knowledge_reads`.
  - Added `skill_entry_path` to Run packets so hosts can read bound Skill entry documents directly.
- **Streamlined Run State Progression & CLI Ergonomics (`src/workflow-runtime.ts`, `src/workflow-cli.ts`)**:
  - Decoupled `evolve run read skill` from blocking `run complete` (`readProof` missing links remain informational in `skill_reads`), keeping `run read skill` as an optional pinned-commit reader.
  - Made `--actor` (defaulting to `EVOLVE_ACTOR` or `'agent'`) and `--expected-orchestration-revision` / `--expected-run-revision` optional in single-coordinator flows while keeping strict `REVISION_CONFLICT` checks whenever revision fences are supplied, and ensured omitted `--request-id` + omitted revision mutations do not collide in the `requests` idempotency cache.
  - Added `evolve run complete --next` to seal the current Run and immediately dispatch the next pending Run in one CLI call.
- **Converged Session Thresholds & Topic Reuse (`skills/ew-orchestrate/`)**:
  - Tightened `END` vs `ew-companion` thresholds in `SKILL.md`, `ew-orchestrate.md`, `planning.md`, `companion-route.md`, `orchestrator-run-loop.md`, `auto-policy.md`, `goal.md`, and `steps/ew-companion/SKILL.md`: zero-deliverable-mutation diagnostics/probes and trivial 1-turn tweaks route to `END`; multi-turn topic work reuses `open` Topic Sessions via `session step add` and defers `session complete` until topic wrap-up.

### Verification

- `npm run build`: passed
- `npm test` (`node --test test/*.test.mjs`): 124/124 passed
- `npm run test:ew-layout`: passed
- `npm run test:release-gate-flow`: passed (`candidate_passed: true`, `rollback: verified`)

## [0.3.0] - 2026-11-22

### Highlights

- **Compact Search & Provenance Receipts (`src/search-format.ts`, `src/knowledge-reads.ts`, `src/knowledge-cli.ts`)**:
  - Updated `evolve search` / `evolve kb search` to emit compact JSON by default (plus `--format compact` terse plain text and `--verbose` for full fields), with collision-safe short prefix IDs, `300`-char inline bodies, and `snippet` + `truncated: true` for longer entries.
  - Added `q-N` query receipts (`q-N:idx`) and batch `evolve kb get <id|q-N:idx>...` / `--pick <n,...>` resolution, automatically linking `from_search_id` when reusing `--reads`.
  - Refined `search` two-stage path filtering and stripped numeric-pollution tokens for cleaner agent-facing queries.
- **CodeGraph Resilience & Node 22+ Liftoff (`src/code.ts`, `src/workflow-cli.ts`)**:
  - Added automatic `--liftoff-only` relaunch on Node `>= 22` for WASM CodeGraph indexing/syncing (`code build|sync`, `search` unindexed local code, `session open|create`), plus stderr progress reporting.
  - Added `CodeIndexLockedError`, `evolve-write.lock` / `evolve-build.json` incomplete-build detection and recovery, read-lock graceful degradation, prefix-based symbol resolution, and clean Git snapshot incremental sync.
- **New `ew-prototype` Skill & `ew-odyssey` `arch` Mode**:
  - Added top-level `skills/ew-prototype/` (`prototype` alias, `session-mode: none`) for throwaway logic/state HTML demos and multi-variant UI exploration before folding into production.
  - Added `--mode arch` (`odyssey-arch.md`, `prepare/odyssey-arch.md`) to `skills/ew-odyssey` for iterative module deepening, seam decoupling, and boundary hardening.
- **Visual Reports, Agent Usage Spec & Skill Package Hardening**:
  - Added `skills/ew-orchestrate/references/visual-report.md` (`--visual` HTML/Mermaid inspection standard) and `skills/ew-orchestrate/references/agent-usage.md` (subagent / swarm / `evolve agent` delegation spec + dedicated `evolve agent --help`).
  - Enforced strict YAML frontmatter parsing (`strict: true`, `uniqueKeys: true`) in `src/workflow-skills.ts` and refreshed managed instructions and Skill packages (`AGENTS.md`, `agents/`, `skills/`, `workflows/index.json`).

### Verification

- `npm run build`: passed
- `npm test` (`node --test test/*.test.mjs`): 123/123 passed
- `npm run test:ew-layout`: passed
- `npm run test:release-gate-flow`: passed (`candidate_passed: true`, `rollback: verified`)

## [0.2.0] - 2026-11-18

### Highlights

- **Unified CLI & Knowledge Store (`evolve`, `src/kb.ts`)**: Consolidated the public CLI into 7 unified command groups (`search`, `kb`, `code`, `session`, `run`, `agent`, `skill`), introduced `KnowledgeStore` unifying `episodic` memories with `reference` and `constraint` Wiki entries, and added file locking, background hook job queuing, and evolution reminders (`src/memory-file-lock.ts`, `src/memory-hook-jobs.ts`, `src/memory-reminders.ts`).
- **Multi-Host Agent Orchestrator (`./orchestrator`, `agents/`)**: Added `src/orchestrator.ts` (`src/orchestrator/*`) with `AgentManager`, `ProviderRegistry`, `AgentSessionStore`, `WorktreeManager`, and provider adapters for `codex`, `claude`, `agy`, and custom CLIs. Exported `./orchestrator` in `package.json` and bundled `agents/*.md` role definitions in the package.
- **Skill Package Upgrades & Learning Governance**:
  - Renamed `skills/team-swarm` to `skills/ew-swarm` with `host-adapters.md` and `team-coordination.md`.
  - Upgraded bundled `ew-impeccable` to upstream `4.9.2` (engine `0.1.25`) via `scripts/impeccable.mjs` and removed legacy Node detector scripts.
  - Added `src/skill-learnings.ts` (`skill learnings`, `skill retire`) and `skill design` chain support for usage tracking, bloat detection, and governed consolidation.
- **Install & Upgrade Documentation**: Added `docs/install.md` covering multi-host project/user installation, `evolve skill status`, `--upgrade`, `--prune`, and refreshed `README.md`.

### Breaking Changes

- Removed the legacy `agent-memory` bin entry (`src/cli.ts`), `src/workflow-mcp.ts`, and `skills/workflow-evolve/scripts/memory-codex-mcp.mjs` in favor of the unified `evolve` CLI.

### Verification

- `npm run build`: passed
- `npm test` (`node --test test/*.test.mjs`): 115/115 passed
- `node test/ew-layout.mjs`: passed
- `npm run test:release-gate-flow`: passed (`candidate_passed: true`, `rollback: verified`)

## [0.1.5] - 2026-11-16

- **Antigravity (`agy`) User-Scope Install Path**: Updated `evolve install --scope user --host agy` to install skills into `~/.gemini/config/skills/` and rules into `~/.gemini/AGENTS.md` (keeping project-level `.agents/` unchanged).
- **Packaging Fix**: Normalized `bin` paths in `package.json` via `npm pkg fix` to eliminate `npm publish` warnings.
- **Docs & Regression Coverage**: Updated `README.md` and added user-scope `--host agy` test coverage in `test/integration.test.mjs`.

## [0.1.4] - 2026-11-16

- **Standalone `ew-knowledge` Skill**: Extracted top-level `ew-knowledge` to replace the legacy `workflow-closeout` stub while keeping CLI aliases for backward compatibility.
- **Complete 15-Step Orchestration in `ew-orchestrate`**: Migrated 9 steps (`ew-init`, `ew-grill`, `ew-blueprint`, `ew-roadmap`, `ew-verify`, `ew-test`, `ew-auto-test`, `ew-debug`, `ew-retrospective`) alongside `ew-companion`, `ew-brainstorm`, `ew-analyze`, `ew-plan`, `ew-execute`, and `ew-review`.
- **Long-Chain Continuity & Routing Safeguards**: Added `BoundaryContract`, `SessionGoal[]`, `SessionAmendment[]` (`CHG-NNN`), `SessionPolicy`, `outputs/priors.json` generation, `report.md` frontmatter validation, and `session list --status --query`.
- **Homepage & Skill Package Polish**: Upgraded `README.md` quickstart and overview, and unified all workflow Skill packages.

## [0.1.0] - 2026-11-15

- Initial release of `self-evolving-workflow`.
