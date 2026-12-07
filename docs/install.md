# 安装与升级指南

本文档说明如何安装 **Self-Evolving Workflow**（`evolve` CLI 与工作流 Skill 包）、查看安装记录，以及执行增量升级与旧包清理。

## 环境要求

- **Node.js**：`>= 22.16.0`
- **Git**：用于固定 Run 绑定的 Skill 提交版本

---

## 1. 安装 CLI

### 从 npm 安装

```sh
npm install -g self-evolving-workflow
evolve --help
```

### 从本地源码构建并链接

```sh
npm ci
npm run build
npm link
evolve --help
```

> **从旧包 `evolve-agent-memory` 迁移**：先执行 `npm uninstall -g evolve-agent-memory`；改用统一的 `evolve` 入口；现有 Wiki、记忆库与代码图谱仍可读取。

---

## 2. 安装工作流 Skill

在项目 Git 根目录执行 `evolve skill install` 可交互选择安装范围、目标 CLI 宿主与 Skill，也可通过参数非交互安装：

| 范围与宿主 | 命令 | Skill 安装位置 | Agent 安装位置 | 引导文件 |
| --- | --- | --- | --- | --- |
| 当前项目（团队隔离，推荐） | `evolve skill install --scope project --host evolve --yes` | `.evolve/skills/` | `.evolve/agents/`（`.md`） | `AGENTS.md` |
| 当前项目（默认 / 无宿主参数） | `evolve skill install --scope project --yes` | `.agents/skills/` | `.agents/agents/`（`.md`） | `AGENTS.md` |
| 当前项目（Antigravity） | `evolve skill install --scope project --host agy --yes` | `.agents/skills/` | `.agents/agents/`（`.md`） | `AGENTS.md` |
| 当前项目（Codex CLI） | `evolve skill install --scope project --host codex --yes` | `.codex/skills/` | `.codex/agents/`（`.toml`） | `AGENTS.md` |
| 当前项目（Claude Code） | `evolve skill install --scope project --host claude --yes` | `.claude/skills/` | `.claude/agents/`（`.md`） | `CLAUDE.md` |
| 当前项目（全部宿主） | `evolve skill install --scope project --host all --yes` | `.codex/skills/`、`.claude/skills/`、`.agents/skills/` | 对应各宿主 `agents/` | `AGENTS.md`、`CLAUDE.md` |
| Codex CLI（用户级） | `evolve skill install --scope user --host codex --yes` | `~/.codex/skills/` | `~/.codex/agents/`（`.toml`） | `~/.codex/AGENTS.md` |
| Claude Code（用户级） | `evolve skill install --scope user --host claude --yes` | `~/.claude/skills/` | `~/.claude/agents/`（`.md`） | `~/.claude/CLAUDE.md` |
| Antigravity（用户级） | `evolve skill install --scope user --host agy --yes` | `~/.gemini/config/skills/` | `~/.gemini/config/agents/`（`.md`） | `~/.gemini/AGENTS.md` |
| 全部宿主（用户级） | `evolve skill install --scope user --host all --yes` | 上述 3 个用户级目录 | 对应各宿主 `agents/` | 对应 3 份用户引导 |

### 常用安装变体

- **仅安装指定 Skill**：追加 `--skill <名称>`（可多次传入，例如 `--skill ew-impeccable`）。
- **仅安装 Skill 包、不写入引导文件**：

  ```sh
  evolve skill install [包名...] [--host codex|claude|agy|all]
  ```

- **团队隔离布局与本机软链接（`evolve skill link`）**：当团队其他成员未安装 Evolve，或项目 `.claude/skills/`、`.agents/skills/` 已存在自定义 Skill 时，推荐用 `--host evolve` 安装到 `.evolve/skills/` 与 `.evolve/agents/`（`AGENTS.md` 受管规则已内置无 CLI 静默激活守卫），本地按需建立受管子项软链接：

  ```sh
  evolve skill link --host agy                  # 默认 --mode entries：逐项链接并写入 .git/info/exclude，与已有 skill 共存
  evolve skill link --host agy --install-hook   # 同时安装本机 Git post-checkout/post-merge hook（新 worktree / pull 自动补链）
  evolve skill link --all-worktrees             # 按本机已保存偏好一次同步所有活跃 worktree
  evolve skill link status                      # 查看链接、断链硬链接与 exclude 状态
  evolve skill link remove --host agy           # 移除受管链接并清理 exclude（保留公司原有文件与 .evolve/ 源文件）
  evolve skill link hook status|remove          # 查看或移除本机 Git hook（若仓库配置了 core.hooksPath 如 husky 则保持不动）
  ```

  - 未入 Git 且与当前源或 `install-manifest.json` 哈希一致的安装残留会自动无损替换为软链接；已被 Git 跟踪或内容不同的同名路径始终保留并报告 `conflict`。
  - Windows 未开启 Developer Mode 时，`skills/*` 子目录使用免权限 Junction 正常链接，`agents/*.md` 文件软链接遇 `EPERM` 默认跳过；如需启用硬链接可显式传入 `--agent-fallback hardlink`（注意：源文件原子更新或 `git pull` 会导致硬链接断链成过期副本，需重跑 `evolve skill link` 或 `evolve update` 刷新；外观与普通文件无异且不可跨盘符）。
  - `--host agy` 在 `entries` 模式下还会自动维护受管的 `.agents/skills.json`（指向 `.evolve/skills` 并写入 `.git/info/exclude`），使 Antigravity（AGY）在 Windows 等不跟随子目录 Junction/Symlink 的环境下直接加载 `.evolve/skills/`，同时与 `.agents/skills/` 中已有的普通目录 Skill 共存合并；若仓库已有未跟踪自定义条目则无损合并、移除时仅清理受管项，已被 Git 跟踪的 `.agents/skills.json` 始终保持只读。
  - 执行 `evolve update` 更新 `.evolve/` 后会自动刷新当前 worktree 已存在的受管宿主链接；`evolve skill status` 也会自动忽略这些受管软链接与硬链接。
- **项目级提交到 Git**：按项目安装后，请将已安装的 Skill/Agent 目录（`.evolve/skills/`、`.agents/skills/`、`.codex/skills/` 或 `.claude/skills/` 及其同级 `agents/`）与 `AGENTS.md` / `CLAUDE.md` 提交到 Git，以便 Evolve 将 Run 绑定到固定 Git 提交版本。（旧版已安装在项目根目录 `skills/` 的仓库仍可被 `evolve skill status` 与 `evolve update` 自动识别并升级。）
- **忽略本地运行时产物**：索引、数据库与过程文件统一保存在项目根目录的 `.evolve/` 下；使用 `.evolve/skills/` 隔离布局提交进 Git 时，可在 `.gitignore` 中忽略 `.evolve/*` 并放行 `!.evolve/skills/` 与 `!.evolve/agents/`（否则可直接忽略 `/.evolve/`）。

---

## 3. 作为原生插件安装（Claude Code · Codex · Antigravity）

除直接拷贝松散的 `skills/` 目录外，本仓库也内置三平台插件与 Marketplace 清单，并可通过 `evolve skill install --plugin` 生成或安装隔离的宿主插件包。

> **同步安装 `evolve` CLI**：Claude Code、Codex 与 Antigravity 的原生 `plugin install` 出于安全边界不会自动执行 `npm install -g` 或 `postinstall`。若先安装宿主插件，请确保全局已安装 CLI：`npm install -g self-evolving-workflow`（引导规则也会提示检查 `evolve --version`）。

### 方式 A：通过 `evolve` CLI 一键安装或导出插件包

```sh
# 1. 项目级：为全部宿主生成插件包并写入 Marketplace / 引导文件
evolve skill install --plugin --scope project --host all --yes

# 2. 用户级：安装到全局宿主插件目录（支持 codex / claude / agy / all）
evolve skill install --plugin --scope user --host all --yes

# 3. 检查与升级已安装插件包
evolve skill status --plugin --scope project --host all
evolve skill install --plugin --scope project --host all --upgrade --yes

# 4. 仅导出干净的独立插件包（不修改项目 AGENTS.md / CLAUDE.md）
evolve skill install --plugin --path ./dist-plugin --yes
evolve skill install --plugin --host all --path ./dist-plugins --yes
```

各宿主插件安装位置与后续启用命令如下：

| 宿主 | 范围 | 插件目录 | 清单 / 启用方式 |
| --- | --- | --- | --- |
| **Antigravity (AGY)** | 项目级 | `.agents/plugins/self-evolving-workflow/` | 内置 `plugin.json` + `rules/AGENTS.md`，工作区自动发现 |
| **Antigravity (AGY)** | 用户级 | `~/.gemini/config/plugins/self-evolving-workflow/` | 全局插件目录自动发现，可用 `agy plugin validate` 校验 |
| **Claude Code** | 项目级 | `.claude/plugins/self-evolving-workflow/` | `.claude/plugins/.claude-plugin/marketplace.json`；可执行 `claude plugin marketplace add ./.claude/plugins` 与 `claude plugin install self-evolving-workflow@self-evolving-workflow --scope project` |
| **Claude Code** | 用户级 | `~/.claude/plugins/local/self-evolving-workflow/` | `~/.claude/plugins/local/.claude-plugin/marketplace.json`；可执行 `claude plugin marketplace add ~/.claude/plugins/local` 与 `claude plugin install self-evolving-workflow@self-evolving-workflow --scope user` |
| **Codex** | 项目级 | `.codex/plugins/self-evolving-workflow/` | 自动合并写入 `.agents/plugins/marketplace.json`；可执行 `codex plugin marketplace add .` 与 `codex plugin add self-evolving-workflow@self-evolving-workflow` |
| **Codex** | 用户级 | `~/.agents/plugins/self-evolving-workflow/` | 自动合并写入 `~/.agents/plugins/marketplace.json`（Codex 隐式发现）；可执行 `codex plugin add self-evolving-workflow@self-evolving-workflow` |

### 方式 B：直接从本仓库或 GitHub 安装

仓库根目录已包含三平台插件与 Marketplace 清单：

- **Claude Code**：`.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json`
  ```sh
  claude plugin marketplace add catlog22/self-evolving-workflow
  claude plugin install self-evolving-workflow@self-evolving-workflow --scope user
  ```
- **Codex**：`.agents/plugins/marketplace.json` + `.codex-plugin/plugin.json`
  ```sh
  codex plugin marketplace add catlog22/self-evolving-workflow
  codex plugin add self-evolving-workflow@self-evolving-workflow
  ```
- **Antigravity (AGY)**：`.antigravity-plugin/plugin.json` + `rules/AGENTS.md` + `assets/logo.svg`
  ```sh
  agy plugin install <path-to-exported-plugin-or-repo>
  ```

---

## 4. 安装记录、状态检查与升级清理

安装器会自动记录每个目标目录的已安装 Skill 版本与内容摘要（SHA-256）：

- **项目级安装清单**：`<project-root>/.evolve/install-manifest.json`
- **用户级安装清单**：`~/.evolve/install-manifest.json`

### 查看当前安装状态

```sh
# 查看当前项目下各已配置宿主的状态
evolve skill status --scope project

# 查看用户级全部宿主的安装状态
evolve skill status --scope user --host all

# 仅针对项目目录检查
evolve skill status --host all
```

每个 Skill 会返回以下状态之一：`up_to_date`（与当前发布包一致）、`outdated`（本地副本已过期或有变更）、`locally_modified`（包含本地自进化学习记录、`project_sync` 同步、更高本地版本或三方基线分歧）、`not_installed`（尚未安装）或 `retired`（已改名或退役的历史 Evolve 包）。

### 一键快速安装与自动更新（`evolve update` / `evolve skill update`）

`evolve update`（等价别名 `evolve skill update`）基于**当前本机已安装 CLI 内置发布包**以非交互模式运行（内置 `--upgrade --prune --yes` 语义），不会主动联网替换 CLI 本体；若需先升级 CLI，请执行 `npm install -g self-evolving-workflow@latest`。

运行时会自动扫描当前项目级与用户级已包含 Evolve 文件或清单记录的 Skill 目录和宿主原生插件，完成增量更新、退役清理与受管软链接刷新（包含其余活跃 worktree 及已安装的自动同步 Git Hook）；若尚未检测到任何已有安装，则默认执行用户级全宿主（`codex` / `claude` / `agy`）快速安装：

```sh
# 先更新全局 CLI 本体（如需要新版内置包），再同步项目与用户级资产
npm install -g self-evolving-workflow@latest
evolve update
evolve skill update

# 仅快速安装或更新指定范围 / 宿主 / 插件（支持单包更新，插件更新保留其余已装 Skill）
evolve update --scope project --host all
evolve update --scope user --host agy
evolve update --plugin --scope project --host all
```

> **本地自进化保护机制**：`evolve update` 与 `evolve skill upgrade` 会自动跳过并保留存在本地自进化痕迹的 Skill（含 `<!-- evolve:learning:... -->` / `references/learnings/`、已应用的 `skill apply` 提交、本地语义化版本高于内置包、通过 `evolve skill sync` 标记为 `project_sync` 的项目覆盖，以及跨 CLI 升级发生的三方基线分歧），同时保留通过 `evolve skill sync` 同步的自定义项目 Skill 不受 `--prune` 删除；如需强制以官方内置包覆盖本地修改，请显式传入 `--force`。

### 同步项目本地/自进化 Skill（`evolve skill sync`）

在完成 `/workflow-evolve` 补丁或新增自定义 Skill 后，可执行 `evolve skill sync`（自动探测 `skills/`、`.evolve/skills/`、`.agents/skills/` 等项目源目录），将更新同步至已配置的宿主目录、写入 `project_sync` 来源标记，并自动刷新受管软链接：

```sh
evolve skill sync
evolve skill sync --scope user --host all
```

### 升级已有 Skill 与清理退役旧包

默认 `evolve skill install` 会跳过已存在 `SKILL.md` 的目录，避免覆盖本地文件。需要升级或清理时使用 `evolve update` 或 `--upgrade` / `--prune` / `--force`：

```sh
# 项目级增量升级（仅替换内容不一致的 Skill 并补装缺失包，支持失败自动回滚）
evolve skill install --scope project --host agy --upgrade --yes

# 用户级全宿主升级并清理已退役旧包（如历史 team-swarm）
evolve skill install --scope user --host all --upgrade --prune --yes

# 升级指定 Skill 包
evolve skill upgrade --host all --prune

# 强制覆盖重装所有选中 Skill（即使内容哈希相同）
evolve skill install --scope project --host agy --force --yes
```

> `--prune` 仅会删除安装清单中记录的已退役 Evolve Skill 及已知历史旧包（如 `team-swarm`），不会删除用户自行编写的自定义 Skill 或经 `evolve skill sync` 同步的 `project_sync` Skill。

---

## 5. 验证安装与首轮 Run

写入一条工作记忆并执行上下文检索，确认 CLI 与 `.evolve/` 存储工作正常：

```sh
evolve kb add --kind episodic "发布前运行回归测试。" --id quickstart-regression --type work_method --session quickstart
evolve search "回归测试" --mode context --session quickstart
```

确认返回的 `episodic` 中包含 `quickstart-regression` 后，即可让代码助手跑通首轮闭环：

> 读取项目的 `AGENTS.md`（或 `CLAUDE.md`）与对应宿主目录下的 `skills/ew-orchestrate/SKILL.md`，使用 `ew-companion` 开一轮 Evolve Run，验证刚写入的回归测试记忆能被检索，并完成 Session。

常用会话恢复命令：

- `evolve session list`
- `evolve session get --session <id>`
- `evolve run get <run-id> --session <id>`
- `evolve run read artifact <run-id> <alias> --session <id>`
