# 知识遥测、整理与可扩展导出指南

本文档说明 **Self-Evolving Workflow** 如何记录查询热点、反馈明细、冲突生命周期与替换/晋升血缘，并通过 **方式 B（纯 CLI 无头适配器）** 将知识库增量导出到 **Notion**、**Markdown**、**JSON IR** 或自定义插件。

---

## 1. 数据底座：`.evolve/telemetry.db`

除 `wiki_usage`（`.evolve/index.db`）与 `memory_usage`（`.evolve/memory.db`）中的排序/衰减缓存外，系统在 `.evolve/telemetry.db`（全局作用域对应 `~/.evolve/telemetry.db`）持久化 5 张事实表：

| 数据表 | 记录内容 | 典型用途 |
| --- | --- | --- |
| `query_events` | 每次 `search` / `kb search` 的查询词、过滤条件、命中列表、`zero_hit` 与被预算截断的 `omitted_constraint_ids` | 识别高频查询热点、零命中知识缺口与约束截断 |
| `usage_events` | `hit \| read \| feedback` 明细事件，关联 `query_event_id`、`content_sha256`、原始 `outcome`（保留 `adopted` / `not_applicable`）与 `evidence` | 按 `--since` 时间窗统计、高命中低阅读分析 |
| `knowledge_conflicts` | 由 `kb add`、`kb lint`、`kb harvest`、`kb feedback --outcome conflict` 与 `wiki_change` 触发的冲突记录及状态机 | 追踪 `open \| contested \| resolved_superseded \| resolved_merged \| dismissed` 全周期 |
| `knowledge_lineage` | `supersedes \| merges \| splits \| promotes_to` 有向血缘边及关联 `change_id` / `rationale` | 追溯替换链、合并来源与 Episodic → Wiki 晋升映射 |
| `export_sync_state` | 按 `(target_profile, local_id)` 记录 `external_id`、内容/元数据/遥测三重哈希与 `remote_revision` | 支持多目标增量同步与远端修改防覆盖保护 |

---

## 2. 常用诊断与治理命令

### 2.1 查询热点与健康度分析（`kb analytics`）

```sh
# 查看近 30 天的查询热点、零命中词、负反馈与待晋升 Episodic 候选
evolve kb analytics --since 30d --format compact

# 输出完整 JSON 供脚本或 Skill 消费
evolve kb analytics --scope local --since 7d
```

返回结果包含：
- `queries`: `top_queries`（高频检索词）、`zero_hit_queries`（零命中缺口）、`truncated_queries`（`--mode context` 约束截断）。
- `items`: `hotspots`（热点条目）、`high_hit_low_read`（高命中低阅读，提示标题/摘要需优化）、`high_negative_feedback`（负反馈高发）、`promotion_candidates`（尚无 `promotes_to` 边的高频 Episodic）、`stale_or_cold`（冷门或过期条目）。

### 2.2 冲突台账与替换血缘（`kb conflicts` / `kb lineage`）

```sh
# 列出未解决冲突（open / contested）；运行 kb lint 时也会同步最新扫描发现
evolve kb conflicts --status unresolved

# 手动裁决冲突状态
evolve kb conflicts resolve <conflict-id> --status dismissed --reason "作用域互不重叠"

# 查看单条知识的完整替换、合并、晋升与关联冲突链
evolve kb lineage entries/<slug>
```

在新增、更新或退役知识时，可通过参数直接建立结构化血缘（并自动闭环对应冲突）：

```sh
# 晋升 Episodic 记忆为正式 Wiki，并声明取代旧条目
evolve kb add --kind reference --id gateway-backoff --title "Gateway retry backoff" \
  --promoted-from memory:<memory-id> --supersedes entries/mtls-old \
  --evidence adr:3 --apply "Gateway retry backoff standard is 2500ms."

# 退役旧条目并指向后继条目
evolve kb delete entries/mtls-old --superseded-by entries/gateway-backoff --evidence adr:3 --apply
```

---

## 3. 可扩展导出（`kb export`）

### 3.1 导出架构与增量策略

`evolve kb export` 先构造标准化的 **Export IR（`evolve-kb-export/1.0`）**，聚合正文、Frontmatter 元数据、遥测热度、冲突与血缘关系，再交由目标 Adapter 执行增量同步：

| 差异判定 | 动作 | 说明 |
| --- | --- | --- |
| 目标端无同步记录 | `create` | 新建页面/文件并保存 `external_id` |
| 本地状态为 `deprecated` | `archive` | 同步将目标状态标记为 `deprecated` / `superseded`（需 `--include-deprecated`） |
| `content_sha256` 变更或传入 `--force` | `update_content` | 更新属性并重写正文块 |
| 仅 `metadata_sha256` 或 `telemetry_sha256` 变更 | `update_props` | 仅刷新属性/热度字段，保留正文或远端手工批注 |
| 三重哈希全一致 | `skip` | 无变更跳过 |

### 3.2 内置导出目标

```sh
# 列出所有可用目标（内置 + 已发现插件）
evolve kb export --list-targets

# 1. 导出标准 JSON IR（stdout 或写入文件）
evolve kb export --target json --out ./kb-export.json

# 2. 导出增量 Markdown 包（含 INDEX.md 仪表盘与丰富 Frontmatter）
evolve kb export --target markdown --out ./.evolve/exports/markdown
```

### 3.3 Notion 无头导出（方式 B）

内置 `notion` 适配器通过 Node 原生 `fetch` 调用 Notion REST API，适合本地脚本、定时任务或 CI 自动同步。

**1. 准备凭证与目标 Database**

- 设置环境变量 `NOTION_TOKEN`（或 `NOTION_API_KEY`），并确保该 Integration 已被授权访问目标 Database 或父页面；
- 可在 `.evolve/config.json`（或全局 `~/.evolve/config.json`）保存默认目标配置（**请勿将真实 Token 提交进 Git**）：

```json
{
  "exporters": {
    "notion": {
      "databaseId": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "targetProfile": "notion:team-kb"
    }
  }
}
```

**2. 预演与增量同步**

```sh
# 先使用 --dry-run 预演同步计划（支持无 Token 离线检查本地 diff）
evolve kb export --target notion --database-id <notion-db-id> --dry-run

# 首次无现成库时，可传 --parent-page-id 自动创建 "Evolve Knowledge Base" Database
evolve kb export --target notion --parent-page-id <page-id>

# 执行增量同步（含已退役/被取代条目归档）
evolve kb export --target notion --database-id <notion-db-id> --include-deprecated
```

- **自动 Schema 对齐**：适配器会检查并在目标库自动补全 `Evolve ID`、`Kind`、`Scope`、`Status`、`Authority`、`Categories`、`Confidence`、`Search Hits`、`Read Count`、`Helpful`、`Adopted`、`Ineffective`、`Conflicts`、`Freshness`、`Content SHA`、`Superseded By`、`Sources`、`Updated At` 属性列（若库内预建了名为 `Superseded By Page` 的 `relation` 列，将自动回填后继页面关联）。
- **远端冲突保护**：若某页面在 Notion 端被人工编辑且 `last_edited_time` 晚于本地记录的 `remote_revision`，正文更新将报错中断以防覆盖；确认以本地为准时可显式追加 `--force`。

### 3.4 编写自定义导出插件（`.evolve/exporters/*.mjs`）

可复制 [custom-exporter-template.mjs](../skills/ew-knowledge-curate/scripts/custom-exporter-template.mjs) 到 `<project>/.evolve/exporters/<name>.mjs`（或全局 `~/.evolve/exporters/<name>.mjs`），导出 `{ name, description, async export(bundle, context) }` 对象即可自动注册到 `--list-targets`：

```sh
# 使用项目或全局目录自动发现的自定义适配器
evolve kb export --target <name> --dry-run

# 或显式指定外部适配器文件
evolve kb export --exporter ./path/to/my-exporter.mjs --target <name>
```

---

## 4. 配套工作流 Skill

- **[ew-knowledge-curate](../skills/ew-knowledge-curate/SKILL.md)**：封装了「诊断整理（热点/零命中/冲突/晋升）→ 受治理 `kb propose` / `apply` → 增量导出（Notion / Markdown / 自定义插件）」的完整操作手册与模板（参考 [知识整理诊断手册](../skills/ew-knowledge-curate/references/curation-playbook.md)、[可扩展导出规范](../skills/ew-knowledge-curate/references/export-adapters.md)、[Notion 无头导出参考](../skills/ew-knowledge-curate/references/notion-adapter.md)）。
- **[ew-knowledge](../skills/ew-knowledge/SKILL.md)**：负责检索门禁、工作记忆同步、Session/Skill 收尾沉淀与正式 Wiki 治理，并在 `curate` / `export` 路由下与 `ew-knowledge-curate` 衔接。
