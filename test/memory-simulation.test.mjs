import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  MemoryStore,
  computeKnowledgeAnalytics,
  consolidateMemories,
  getKnowledgeLineage,
  lintKnowledge,
  listConflicts,
  maybeAutoConsolidate,
} from 'self-evolving-workflow';
import { KnowledgeStore } from '../dist/kb.js';
import { unifiedSearch } from '../dist/search.js';

const DAY_MS = 86_400_000;

async function makeTempDir(t, prefix = 'evolve-mem-sim-', onClose) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await onClose?.();
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * 模拟一个持续 160 天的真实多领域项目记忆库演进：
 * - Day 0~10:  30+ 条多主题工作记忆（无人工指定 topic，全靠动态分类）+ 置顶铁律 + 冲突对 + 跨主题记忆
 * - Day 28:    高频热点持续查阅保热，其余自然降温至 warm
 * - Day 78:    达到自动触发阈值，静默运行非 LLM 模糊聚合（验证零删除、冲突隔离、多归属、顶层压缩率）
 * - Day 92:    新一批冷记忆被增量吸收进既有模糊记忆 + LLM 模式将 extractive 升级为语义模糊摘要并发现隐性冲突
 * - Day 105:   顶层命中模糊记忆 → 精确码/关键词簇内下钻 → kb get 读后升温（deep -> warm -> hot）+ 冷却期防震荡
 * - Day 112:   空壳模糊记忆归档与多归属成员保护
 * - Day 160:   冷却期过期后二次自然沉降再吸收 + lint/analytics/lineage 全链路一致性校验
 */
test('160-day realistic multi-topic memory lifecycle simulation', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-mem-sim-160d-', () => memory?.close());
  memory = new MemoryStore(join(dir, '.evolve', 'memory.db'));
  const kb = new KnowledgeStore([{ scope: 'project', root: dir, memory }]);

  const baseNow = Date.now();
  const snapshots = [];
  const captureSnapshot = (stage, dayOffset) => {
    const allActive = memory.list({ status: 'active', tier: 'all', limit: 100 }).results;
    const topVisible = memory.list({ status: 'active', tier: 'top', limit: 100 }).results;
    const counts = { hot: 0, warm: 0, fuzzy: 0, deep: 0 };
    for (const item of allActive) counts[item.tier]++;
    const snap = {
      stage,
      day: dayOffset,
      active_total: allActive.length,
      top_visible: topVisible.length,
      ...counts,
      topics: memory.listTopics().length,
    };
    snapshots.push(snap);
    return snap;
  };

  // =========================================================================
  // Phase 1 (Day 0): 模拟多主题真实研发记忆写入（不手动指定 topic，验证动态分类）
  // =========================================================================
  const seedCorpus = [
    // 主题组 A: Windows 文件系统 / 进程锁
    { id: 'sim-win-1', type: 'verified_fix', content: 'Windows Node v22 fs.rmSync fails immediately with ERR_EBUSY_RM01 when detached worker holds cwd in src/memory-hook-jobs.ts' },
    { id: 'sim-win-2', type: 'verified_fix', content: 'Use fs/promises rm with maxRetries and retryDelay on Windows to clear locked temp dirs in src/memory-hook-jobs.ts' },
    { id: 'sim-win-3', type: 'work_fact', content: 'Windows renameSync hits EPERM when antivirus scans freshly written temp files in src/memory-hook-jobs.ts' },
    { id: 'sim-win-4', type: 'work_fact', content: 'PowerShell 5.1 on Windows rejects POSIX && chaining and requires semicolon plus $LASTEXITCODE checks' },

    // 主题组 B: SQLite FTS5 / WAL 并发
    { id: 'sim-sql-1', type: 'verified_fix', content: 'SQLite WAL checkpoint starvation happens in src/memory.ts when long read-only cursor stays open' },
    { id: 'sim-sql-2', type: 'work_fact', content: 'SQLite FTS5 unicode61 tokenizer requires CJK bigram pre-tokenization in src/memory.ts for Chinese substring search' },
    { id: 'sim-sql-3', type: 'verified_fix', content: 'Set SQLite busy_timeout 5000ms and WAL journal mode in src/memory.ts to eliminate SQLITE_BUSY_LOCK99 errors' },
    { id: 'sim-sql-4', type: 'work_fact', content: 'SQLite STRICT tables reject mismatched column types during telemetry writes in src/knowledge-telemetry.ts' },

    // 跨主题交叉记忆（同时涉及 Windows 文件锁 + SQLite WAL）
    { id: 'sim-cross-win-sql', type: 'verified_fix', content: 'On Windows SQLite WAL shm/wal files lock directory cleanup causing fs.rmSync EBUSY in src/memory.ts until db.close() completes' },

    // 主题组 C: Billing API 网关超时与幂等
    { id: 'sim-bill-1', type: 'error', content: 'Billing API upstream gateway drops idle TCP sockets at 30s causing ECONNRESET_BILL30 during spike traffic' },
    { id: 'sim-bill-2', type: 'verified_fix', content: 'Billing API HTTP keepalive pool should recycle idle connections at 25s before gateway timeout' },
    { id: 'sim-bill-3', type: 'work_fact', content: 'Billing API charge retries must attach X-Idempotency-Key header to prevent duplicate invoices' },
    { id: 'sim-bill-4', type: 'work_fact', content: 'Billing API webhook replay queue deduplicates events by invoice_event_id over 72h window' },

    // 主题组 D: Kubernetes 部署探针与优雅下线
    { id: 'sim-k8s-1', type: 'work_fact', content: 'Kubernetes readinessProbe timeoutSeconds must stay under 5s during rolling deployment in deploy/k8s.yaml' },
    { id: 'sim-k8s-2', type: 'verified_fix', content: 'Kubernetes preStop sleep 10s drains kube-proxy endpoints and prevents 502_BAD_GATEWAY during pod termination' },
    { id: 'sim-k8s-3', type: 'work_fact', content: 'Kubernetes livenessProbe initialDelaySeconds needs 25s for cold startup before health checks begin' },

    // 主题组 E: 持续热用的活跃主题（模拟频繁被读取）
    { id: 'sim-auth-1', type: 'work_fact', content: 'OAuth refresh token rotation invalidates previous refresh_token immediately on concurrent mobile requests' },
    { id: 'sim-auth-2', type: 'verified_fix', content: 'Add 15s grace window in auth refresh token mutex to prevent race condition logout loops' },

    // 置顶全局铁律（priority = -1，永不折叠）
    { id: 'sim-pin-rule', type: 'instruction', priority: -1, content: 'Never write wiki/entries directly; always use governed evolve kb propose and evolve kb apply' },

    // 冲突记忆对（立场互斥，必须被隔离，不进模糊记忆）
    { id: 'sim-conflict-pos', type: 'work_fact', content: 'Always enable automatic schema migration on read-only SQLite memory connections during search' },
    { id: 'sim-conflict-neg', type: 'work_fact', content: 'Never enable automatic schema migration on read-only SQLite memory connections during search' },
  ];

  // 写入阶段禁用写入即时自动整理，交由模拟时间线精准控制
  const prevEnv = process.env.EVOLVE_AUTO_CONSOLIDATE;
  process.env.EVOLVE_AUTO_CONSOLIDATE = '0';
  t.after(() => {
    if (prevEnv === undefined) delete process.env.EVOLVE_AUTO_CONSOLIDATE;
    else process.env.EVOLVE_AUTO_CONSOLIDATE = prevEnv;
  });

  for (const item of seedCorpus) {
    const saved = await kb.add({
      kind: 'episodic',
      id: item.id,
      type: item.type,
      priority: item.priority,
      content: item.content,
    }, { scope: 'project' });
    assert.ok(saved.topic && saved.topic.length > 0, `expected dynamic topic for ${item.id}`);
    assert.ok(saved.tags && saved.tags.length > 0, `expected dynamic tags for ${item.id}`);
  }

  const snap0 = captureSnapshot('Phase1:Seed', 0);
  assert.equal(snap0.active_total, seedCorpus.length);
  assert.equal(snap0.hot, seedCorpus.length);

  // =========================================================================
  // Phase 2 (Day 28): 持续访问 Auth 热点保热，其余自然降温至 warm
  // =========================================================================
  const day28 = baseNow + 28 * DAY_MS;
  for (let i = 0; i < 4; i++) {
    kb.get('sim-auth-1', { scope: 'project', nowMs: day28 - (4 - i) * DAY_MS });
    kb.get('sim-auth-2', { scope: 'project', nowMs: day28 - (4 - i) * DAY_MS });
  }
  const day28Report = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 3,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: day28,
  });
  const snap28 = captureSnapshot('Phase2:WarmDecay', 28);
  assert.ok(day28Report.summary.demoted_to_warm >= 10, `expected warm demotions at day 28, got ${day28Report.summary.demoted_to_warm}`);
  assert.equal(day28Report.summary.fuzzy_created, 0, 'day 28 memories should only cool to warm, not fold yet');
  assert.equal(memory.get('sim-auth-1', { trackUsage: false })?.tier, 'hot', 'frequently read memory must stay hot');
  assert.equal(memory.get('sim-pin-rule', { trackUsage: false })?.tier, 'hot', 'pinned priority=-1 memory must stay hot');

  // =========================================================================
  // Phase 3 (Day 78): 达到自动阈值 → 自动触发非 LLM 模糊记忆聚合（多归属 + 冲突隔离 + 零删除）
  // =========================================================================
  const day78 = baseNow + 78 * DAY_MS;
  // 持续阅读 Auth 热点使其继续保持热态
  kb.get('sim-auth-1', { scope: 'project', nowMs: day78 });
  kb.get('sim-auth-2', { scope: 'project', nowMs: day78 });
  kb.recordFeedback('sim-auth-1', 'adopted', 'project');

  delete process.env.EVOLVE_AUTO_CONSOLIDATE;
  const autoRun = await maybeAutoConsolidate(memory, {
    autoThreshold: 15,
    minClusterSize: 3,
    minIntervalMs: 0,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: day78,
    throttleKey: `sim-160d-${dir}`,
  });
  process.env.EVOLVE_AUTO_CONSOLIDATE = '0';

  assert.equal(autoRun.triggered, true);
  assert.ok(autoRun.report);
  const r78 = autoRun.report;
  const snap78 = captureSnapshot('Phase3:AutoFuzzy', 78);

  // 1) 成功形成多个模糊记忆且显著压缩顶层条目数
  assert.ok(r78.summary.fuzzy_created >= 3, `expected >= 3 fuzzy memories, got ${r78.summary.fuzzy_created}`);
  assert.ok(r78.summary.members_folded >= 10, `expected >= 10 folded members, got ${r78.summary.members_folded}`);
  assert.ok(snap78.top_visible < snap0.top_visible, `top visible should shrink (${snap0.top_visible} -> ${snap78.top_visible})`);

  // 2) 非冲突记忆零删除：原始 21 条记忆全部完好保留在数据库中
  for (const item of seedCorpus) {
    const rec = memory.get(item.id, { trackUsage: false });
    assert.ok(rec, `memory ${item.id} must NEVER be deleted during consolidation`);
    assert.equal(rec.status, 'active');
  }

  // 3) 冲突记忆隔离：绝不折叠进模糊记忆
  assert.ok(r78.skipped_conflict_ids.includes('sim-conflict-pos'));
  assert.ok(r78.skipped_conflict_ids.includes('sim-conflict-neg'));
  assert.notEqual(memory.get('sim-conflict-pos', { trackUsage: false })?.tier, 'deep');
  assert.notEqual(memory.get('sim-conflict-neg', { trackUsage: false })?.tier, 'deep');

  // 4) 置顶铁律与高频 Auth 记忆维持热层
  assert.equal(memory.get('sim-pin-rule', { trackUsage: false })?.tier, 'hot');
  assert.equal(memory.get('sim-auth-1', { trackUsage: false })?.tier, 'hot');

  // 5) 跨主题交叉记忆（Windows + SQLite）验证多归属能力
  const crossParents = memory.getParentFuzzyIds('sim-cross-win-sql');
  assert.ok(crossParents.length >= 2, `expected cross-topic memory to belong to >=2 fuzzy memories, got ${crossParents.length}: ${JSON.stringify(crossParents)}`);

  // 6) 冲突记忆走显式淘汰（模拟人类裁决后 supersede 冲突旧记忆，仅冲突记忆被淘汰）
  await kb.add({
    kind: 'episodic',
    id: 'sim-conflict-resolved',
    type: 'verified_fix',
    content: 'Read-only SQLite memory connections must never auto-migrate schema; open short-lived writer on demand',
    supersedes: ['sim-conflict-pos', 'sim-conflict-neg'],
  }, { scope: 'project' });
  assert.equal(memory.get('sim-conflict-pos', { trackUsage: false })?.status, 'superseded');
  assert.equal(memory.get('sim-conflict-neg', { trackUsage: false })?.status, 'superseded');

  // =========================================================================
  // Phase 4 (Day 92): 增量吸收新冷记忆 + LLM 语义精炼升级
  // =========================================================================
  const day92 = baseNow + 92 * DAY_MS;
  await kb.add({
    kind: 'episodic',
    id: 'sim-bill-5',
    type: 'verified_fix',
    content: 'Billing API timeout circuit breaker opens after 5 consecutive 30s gateway resets',
  }, { scope: 'project' });

  // 再过 80 天让 sim-bill-5 变冷，并用模拟 LLM 既执行增量吸收又将既有 extractive 模糊记忆升级为 llm
  const day92Cold = day92 + 80 * DAY_MS;
  let llmCalls = 0;
  const mockLocalLlm = {
    async chat({ prompt }) {
      llmCalls++;
      const parsed = JSON.parse(prompt);
      const ids = parsed.memories.map(m => m.id);
      return JSON.stringify({
        topic: parsed.suggested_topic || 'consolidated-topic',
        tags: parsed.suggested_tags?.slice(0, 5) ?? [],
        summary: `语义汇总(${ids.length}条): ${parsed.memories.slice(0, 2).map(m => m.content.slice(0, 65)).join('；')}`,
        conflict_ids: [],
      });
    },
  };

  const r92 = await consolidateMemories(memory, {
    mode: 'auto',
    minClusterSize: 3,
    llm: mockLocalLlm,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: day92Cold,
  });
  const snap92 = captureSnapshot('Phase4:Absorb+LLM', 92);

  assert.ok(llmCalls >= 1, 'LLM synthesis should be invoked in auto mode when model is available');
  assert.ok(r92.summary.fuzzy_updated >= 1, 'new cold billing memory should be absorbed into existing fuzzy memory');
  assert.ok(r92.summary.fuzzy_upgraded_llm >= 1, 'existing extractive fuzzy memories should upgrade to llm');
  assert.equal(memory.get('sim-bill-5', { trackUsage: false })?.tier, 'deep');

  const allFuzziesAfterLlm = memory.list({ status: 'active', tier: 'fuzzy', recordKind: 'fuzzy', limit: 50 }).results;
  assert.ok(allFuzziesAfterLlm.every(f => f.synthesisMode === 'llm'), 'all active fuzzy memories should be upgraded to llm');

  // =========================================================================
  // Phase 5 (Day 105): 搜索命中模糊记忆 → 簇内下钻 → 读后升温 + 冷却保护
  // =========================================================================
  const day105 = day92Cold + 13 * DAY_MS;

  // 5a) 顶层用精确错误码搜到模糊记忆（deep 层被隐藏，不直接暴露）
  const exactTop = await kb.search('ERR_EBUSY_RM01', { scope: 'project', nowMs: day105, trackUsage: false });
  const winFuzzyHit = exactTop.results.find(item => item.recordKind === 'fuzzy');
  assert.ok(winFuzzyHit, 'exact error code from folded member must hit parent fuzzy memory');
  assert.ok(!exactTop.results.some(item => item.tier === 'deep'), 'top search must hide deep folded members');

  // 5b) 在命中的模糊记忆内继续下钻搜索
  const drillRes = await unifiedSearch(
    { kb },
    'ERR_EBUSY_RM01',
    { scope: 'project', withinFuzzyId: winFuzzyHit.id, nowMs: day105, trackUsage: false },
  );
  assert.equal(drillRes.mode, 'merged');
  assert.ok(drillRes.results.some(item => item.id === 'sim-win-1' && item.tier === 'deep'));

  // 5c) 读取命中的底层记忆 → 立即提升至 warm（带 14 天冷却保护期），并写 promotes_tier 血缘
  const read1 = kb.get('sim-win-1', { scope: 'project', nowMs: day105, trackUsage: true });
  assert.equal(read1?.tier, 'warm');
  assert.ok(read1?.cooldownUntil);

  // 顶层立刻可见该升温记忆
  const topAfterRead = await kb.search('ERR_EBUSY_RM01', { scope: 'project', nowMs: day105, trackUsage: false });
  assert.ok(topAfterRead.results.some(item => item.id === 'sim-win-1' && item.tier === 'warm'));

  // 5d) 再次读取 → 从 warm 晋升至 hot
  const read2 = kb.get('sim-win-1', { scope: 'project', nowMs: day105 + 60_000, trackUsage: true });
  assert.equal(read2?.tier, 'hot');

  // 5e) 冷却期内（+5 天）再次整理，刚升回热层的 sim-win-1 不会被震荡折叠回去
  const day110 = day105 + 5 * DAY_MS;
  await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 2,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: day110,
  });
  assert.equal(memory.get('sim-win-1', { trackUsage: false })?.tier, 'hot', 'promoted memory must not re-fold during cooldown');
  const snap110 = captureSnapshot('Phase5:Drill+Promote', 110);

  // =========================================================================
  // Phase 6 (Day 160): 冷却期过后（+55 天未再读）再次自然沉降并重新被模糊记忆吸收
  // =========================================================================
  const day160 = day105 + 55 * DAY_MS;
  const r160 = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 2,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: day160,
  });
  const snap160 = captureSnapshot('Phase6:ReCool+Audit', 160);
  // 长期未读且已过冷却期，sim-win-1 重新被自然降层或回收入模糊记忆（依然不删除）
  const win1Final = memory.get('sim-win-1', { trackUsage: false });
  assert.ok(win1Final && win1Final.status === 'active');
  assert.ok(win1Final.tier === 'warm' || win1Final.tier === 'deep', `expected sim-win-1 to cool down after 55d idle, got ${win1Final.tier}`);

  // 全链路 lint / analytics / lineage 一致性校验
  const lint = lintKnowledge({ root: dir, scope: 'project', layers: kb.getLayers(), nowMs: day160 });
  const analytics = computeKnowledgeAnalytics({ root: dir, globalRoot: dir, scope: 'project', layers: kb.getLayers(), nowMs: day160 });
  const fuzzyLineage = getKnowledgeLineage(dir, winFuzzyHit.id);
  const resolvedConflicts = listConflicts(dir, { status: 'all' });

  assert.ok(lint.summary.episodic_fuzzy >= 3);
  assert.ok(lint.summary.episodic_deep >= 8);
  assert.ok(analytics.lineage.by_relation.consolidates >= 10);
  assert.ok(analytics.lineage.by_relation.promotes_tier >= 1);
  assert.ok(fuzzyLineage.consolidates.length >= 3);
  assert.ok(fuzzyLineage.tier_promotions.length >= 1);
  assert.ok(resolvedConflicts.some(c => c.status === 'resolved_superseded'));

  // 输出模拟演进摘要，便于人工审阅分层压缩曲线
  const compressionRatio = ((1 - snap78.top_visible / snap0.top_visible) * 100).toFixed(1);
  console.log('\n[Memory Lifecycle 160-Day Simulation Summary]');
  for (const s of snapshots) {
    console.log(
      `  Day ${String(s.day).padStart(3, ' ')} | ${s.stage.padEnd(20, ' ')} | active=${s.active_total} top=${s.top_visible} (hot=${s.hot}, warm=${s.warm}, fuzzy=${s.fuzzy}, deep=${s.deep}) | topics=${s.topics}`,
    );
  }
  console.log(
    `  Compression at Day 78: ${snap0.top_visible} -> ${snap78.top_visible} top records (${compressionRatio}% reduction) | cross-topic parents=${crossParents.length} | LLM calls=${llmCalls} | re-cool actions=${r160.actions.length}\n`,
  );
  assert.ok(snap160.active_total >= seedCorpus.length - 1);
});
