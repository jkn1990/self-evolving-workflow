import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MemoryStore,
  classifyMemoryDynamic,
  consolidateMemories,
  getKnowledgeLineage,
  lintKnowledge,
  listConflicts,
  maybeAutoConsolidate,
} from 'self-evolving-workflow';
import { KnowledgeStore } from '../dist/kb.js';
import { unifiedSearch } from '../dist/search.js';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const DAY_MS = 86_400_000;

async function makeTempDir(t, prefix = 'evolve-fuzzy-', onClose) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await onClose?.();
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('dynamic classification infers topics from paths/terms and reuses active clusters', () => {
  const first = classifyMemoryDynamic({
    content: 'In src/memory.ts SQLite WAL checkpoint failed with SQLITE_BUSY during parallel writes',
  });
  assert.ok(first.topic.length > 0);
  assert.ok(first.tags.includes('memory') || first.tags.includes('sqlite'));

  const second = classifyMemoryDynamic(
    { content: 'Retry SQLite WAL busy handler when memory store runs concurrent compaction' },
    [{ name: 'sqlite-wal-locking', keywords: ['sqlite', 'wal', 'memory', 'busy'] }],
  );
  assert.equal(second.topic, 'sqlite-wal-locking');
});

test('extractive consolidation folds non-conflicting cold memories without deleting them and isolates conflicts', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-ext-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  const m1 = await memory.create({
    id: 'mem-win-1',
    content: 'On Windows Node v22 fs.rmSync fails immediately with EBUSY_WIN_01 when worker holds cwd',
    type: 'verified_fix',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync', 'ebusy'],
  });
  const m2 = await memory.create({
    id: 'mem-win-2',
    content: 'Use fs/promises rm with retryDelay on Windows to avoid EBUSY directory lock errors',
    type: 'verified_fix',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync', 'ebusy'],
  });
  const m3 = await memory.create({
    id: 'mem-win-3',
    content: 'Detached Windows worker process locks temp workspace until exit causing rmSync EBUSY',
    type: 'work_fact',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync', 'ebusy'],
  });
  // 一对立场相反的冲突记忆，不应被混入模糊记忆
  const c1 = await memory.create({
    id: 'mem-conflict-1',
    content: 'Always enable auto retry for Windows rmSync lock cleanup in test hooks',
    type: 'work_fact',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync'],
  });
  const c2 = await memory.create({
    id: 'mem-conflict-2',
    content: 'Never enable auto retry for Windows rmSync lock cleanup in test hooks',
    type: 'work_fact',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync'],
  });

  // 模拟 120 天后进入冷衰减区间
  const futureMs = Date.now() + 120 * DAY_MS;
  const report = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 3,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: futureMs,
  });

  assert.equal(report.effective_mode, 'extractive');
  assert.equal(report.summary.fuzzy_created, 1);
  assert.equal(report.summary.members_folded, 3);
  assert.equal(report.summary.skipped_conflicts, 2);
  assert.ok(report.skipped_conflict_ids.includes(c1.id));
  assert.ok(report.skipped_conflict_ids.includes(c2.id));

  const fuzzyId = report.actions[0].fuzzyId;
  const fuzzyRec = memory.get(fuzzyId, { trackUsage: false });
  assert.ok(fuzzyRec);
  assert.equal(fuzzyRec.tier, 'fuzzy');
  assert.equal(fuzzyRec.recordKind, 'fuzzy');
  assert.equal(fuzzyRec.synthesisMode, 'extractive');
  assert.equal(fuzzyRec.fuzzyMemberCount, 3);

  // 原记忆均未删除，而是下沉为 deep
  for (const id of [m1.id, m2.id, m3.id]) {
    const rec = memory.get(id, { trackUsage: false });
    assert.ok(rec, `original memory ${id} should be preserved`);
    assert.equal(rec.status, 'active');
    assert.equal(rec.tier, 'deep');
    assert.deepEqual(rec.parentFuzzyIds, [fuzzyId]);
  }

  // 顶层检索命中模糊记忆，不直接暴露 deep 底层成员
  const topSearch = await memory.search('Windows rmSync EBUSY', { nowMs: futureMs, trackUsage: false });
  assert.ok(topSearch.results.some(hit => hit.id === fuzzyId));
  assert.ok(!topSearch.results.some(hit => hit.tier === 'deep'));

  // 精确字面量搜索也能命中模糊记忆（exactValues 聚合索引）
  const exactSearch = await memory.search('EBUSY_WIN_01', { nowMs: futureMs, trackUsage: false });
  assert.ok(exactSearch.results.some(hit => hit.id === fuzzyId));

  // 在模糊记忆内继续搜索（drill-down）可搜出底层 deep 记忆
  const innerSearch = await memory.search('Detached worker process', {
    withinFuzzyId: fuzzyId,
    nowMs: futureMs,
    trackUsage: false,
  });
  assert.ok(innerSearch.results.some(hit => hit.id === m3.id && hit.tier === 'deep'));

  // 开启 expandFuzzy 可一步返回模糊记忆及其最相关子成员
  const expanded = await memory.search('Detached worker process', {
    expandFuzzy: true,
    nowMs: futureMs,
    trackUsage: false,
  });
  const fuzzyHit = expanded.results.find(hit => hit.id === fuzzyId);
  assert.ok(fuzzyHit?.expandedMembers?.some(member => member.id === m3.id));

  // 读取命中底层记忆 → 自动从 deep 升至 warm（带冷却保护期）
  const readOnce = memory.get(m3.id, { trackUsage: true, nowMs: futureMs });
  assert.equal(readOnce?.tier, 'warm');
  assert.ok(readOnce?.cooldownUntil);
  assert.equal(memory.get(fuzzyId, { trackUsage: false })?.fuzzyMemberCount, 2);

  // 升温后回到顶层检索可见
  const afterPromoteSearch = await memory.search('Detached worker process', { nowMs: futureMs, trackUsage: false });
  assert.ok(afterPromoteSearch.results.some(hit => hit.id === m3.id && hit.tier === 'warm'));

  // 再次读取 warm 记忆 → 升至 hot
  const readTwice = memory.get(m3.id, { trackUsage: true, nowMs: futureMs + 1000 });
  assert.equal(readTwice?.tier, 'hot');

  // 冷却保护期内再次整理，不会把刚升回热层的 m3 立刻重新折叠
  const secondRun = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 2,
    nowMs: futureMs + 2 * DAY_MS,
  });
  assert.equal(secondRun.summary.members_folded, 0);
  assert.equal(memory.get(m3.id, { trackUsage: false })?.tier, 'hot');

  // 血缘检查
  const lineage = getKnowledgeLineage(dir, fuzzyId);
  assert.equal(lineage.consolidates.length, 3);
});

test('multi-parent fuzzy ownership preserves shared members when one fuzzy shell archives', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-multi-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  const shared = await memory.create({
    id: 'mem-shared',
    content: 'SQLite FTS5 indexing on Windows requires retry on EBUSY file lock',
    topic: 'sqlite',
    tags: ['sqlite', 'windows'],
  });
  const winA = await memory.create({
    id: 'mem-win-a',
    content: 'Windows file lock prevents immediate temp folder deletion',
    topic: 'windows',
    tags: ['windows'],
  });
  const sqlA = await memory.create({
    id: 'mem-sql-a',
    content: 'SQLite FTS5 unicode61 tokenizer splits CJK bigrams',
    topic: 'sqlite',
    tags: ['sqlite'],
  });
  const sqlB = await memory.create({
    id: 'mem-sql-b',
    content: 'SQLite WAL mode improves concurrent read latency for memory search',
    topic: 'sqlite',
    tags: ['sqlite'],
  });

  const fWin = await memory.create({
    id: 'fuzzy-windows-1',
    content: '[模糊记忆 · windows] Windows file locks',
    recordKind: 'fuzzy',
    tier: 'fuzzy',
    topic: 'windows',
    synthesisMode: 'extractive',
  });
  const fSql = await memory.create({
    id: 'fuzzy-sqlite-1',
    content: '[模糊记忆 · sqlite] SQLite indexing and WAL',
    recordKind: 'fuzzy',
    tier: 'fuzzy',
    topic: 'sqlite',
    synthesisMode: 'extractive',
  });

  // shared 同时归属两个模糊记忆（多归属）
  memory.linkFuzzyMembers(fWin.id, [shared.id, winA.id]);
  memory.linkFuzzyMembers(fSql.id, [shared.id, sqlA.id, sqlB.id]);

  assert.deepEqual(memory.getParentFuzzyIds(shared.id), [fSql.id, fWin.id]);
  assert.equal(memory.get(fWin.id, { trackUsage: false })?.fuzzyMemberCount, 2);
  assert.equal(memory.get(fSql.id, { trackUsage: false })?.fuzzyMemberCount, 3);

  // 从两个模糊记忆内下钻都能搜到 shared
  const hitFromWin = await memory.search('EBUSY', { withinFuzzyId: fWin.id, trackUsage: false });
  const hitFromSql = await memory.search('EBUSY', { withinFuzzyId: fSql.id, trackUsage: false });
  assert.equal(hitFromWin.results[0]?.id, shared.id);
  assert.equal(hitFromSql.results[0]?.id, shared.id);

  // 读取 winA 导致 fWin 仅剩 1 条 folded 成员（< 2），fWin 应自动归档，
  // 但 shared 仍归属活跃的 fSql，因此 shared 必须保持 deep 而不被错误释放！
  const promotedWinA = memory.get(winA.id, { trackUsage: true });
  assert.equal(promotedWinA?.tier, 'warm');
  assert.equal(memory.get(fWin.id, { trackUsage: false })?.status, 'archived');
  assert.equal(memory.get(shared.id, { trackUsage: false })?.tier, 'deep');
  assert.deepEqual(memory.getParentFuzzyIds(shared.id), [fSql.id]);
});

test('LLM consolidation synthesizes summaries, flags hidden conflicts, and falls back in auto mode', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-llm-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  await memory.create({ id: 'llm-1', content: 'Billing API timeout happens at 30s gateway idle limit', topic: 'billing-api', tags: ['billing', 'timeout'] });
  await memory.create({ id: 'llm-2', content: 'Billing API keepalive pool should refresh before 25s', topic: 'billing-api', tags: ['billing', 'timeout'] });
  await memory.create({ id: 'llm-3', content: 'Billing API retries must be idempotent with request-id header', topic: 'billing-api', tags: ['billing', 'timeout'] });
  await memory.create({ id: 'llm-4', content: 'Billing API retry should omit idempotency key for batch calls', topic: 'billing-api', tags: ['billing', 'timeout'] });

  const futureMs = Date.now() + 90 * DAY_MS;

  // 1) auto 模式遇到 LLM 故障时优雅降级为 extractive
  const failingLlm = {
    async chat() { throw new Error('simulated local model offline'); },
  };
  const fallbackReport = await consolidateMemories(memory, {
    mode: 'auto',
    minClusterSize: 3,
    llm: failingLlm,
    nowMs: futureMs,
  });
  assert.equal(fallbackReport.effective_mode, 'extractive');
  assert.equal(fallbackReport.summary.fuzzy_created, 1);
  assert.match(fallbackReport.actions[0].fallbackReason ?? '', /offline/);
  const createdFuzzyId = fallbackReport.actions[0].fuzzyId;

  // 2) 当 LLM 恢复时，auto 模式将已有 extractive 模糊记忆升级为 llm，并记录 LLM 检出的隐性冲突
  const workingLlm = {
    async chat() {
      return JSON.stringify({
        topic: 'billing-api-resilience',
        tags: ['billing', 'timeout', 'idempotency'],
        summary: 'Billing API 在 30s 网关空闲超时前需于 25s 刷新连接池，且重试必须携带幂等 request-id。',
        conflict_ids: ['llm-3', 'llm-4'],
      });
    },
  };
  const upgradedReport = await consolidateMemories(memory, {
    mode: 'auto',
    minClusterSize: 2,
    llm: workingLlm,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: futureMs + 1000,
  });
  assert.equal(upgradedReport.summary.fuzzy_upgraded_llm, 1);
  assert.equal(upgradedReport.llm_conflicts_detected.length, 1);
  const upgradedRec = memory.get(createdFuzzyId, { trackUsage: false });
  assert.equal(upgradedRec?.synthesisMode, 'llm');
  assert.equal(upgradedRec?.topic, 'billing-api-resilience');
  assert.match(upgradedRec?.content ?? '', /25s/);
  const recordedConflicts = listConflicts(dir, { status: 'open' });
  assert.ok(recordedConflicts.some(c => c.detected_by === 'kb_consolidate'));
});

test('maybeAutoConsolidate triggers automatically at threshold and respects throttling', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-auto-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  for (let i = 1; i <= 4; i++) {
    await memory.create({
      id: `auto-${i}`,
      content: `Cache invalidation pattern ${i} for redis session store keys`,
      topic: 'redis-cache',
      tags: ['redis', 'cache'],
    });
  }

  const futureMs = Date.now() + 100 * DAY_MS;
  // 低于阈值不触发
  const skipped = await maybeAutoConsolidate(memory, {
    autoThreshold: 10,
    minClusterSize: 3,
    minIntervalMs: 0,
    nowMs: futureMs,
    throttleKey: `test-auto-skip-${dir}`,
  });
  assert.equal(skipped.triggered, false);
  assert.equal(skipped.reason, 'below_threshold');

  // 达到阈值自动触发非 LLM 整理
  const ran = await maybeAutoConsolidate(memory, {
    autoThreshold: 4,
    minClusterSize: 3,
    minIntervalMs: 60_000,
    telemetryRoot: dir,
    nowMs: futureMs,
    throttleKey: `test-auto-run-${dir}`,
  });
  assert.equal(ran.triggered, true);
  assert.equal(ran.report?.summary.fuzzy_created, 1);
  assert.equal(ran.report?.summary.members_folded, 4);

  // 节流窗口内不会重复触发
  const throttled = await maybeAutoConsolidate(memory, {
    autoThreshold: 1,
    minClusterSize: 2,
    minIntervalMs: 60_000,
    nowMs: futureMs + 5_000,
    throttleKey: `test-auto-run-${dir}`,
  });
  assert.equal(throttled.triggered, false);
  assert.equal(throttled.reason, 'throttled');
});

test('CLI supports kb consolidate, kb topics, --within drilldown, --members, promotion on kb get, and lint tiers', async t => {
  const dir = await makeTempDir(t, 'evolve-fuzzy-cli-');
  const runCli = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args, '--root', dir, '--scope', 'project'], {
      env: { ...process.env, EVOLVE_AUTO_CONSOLIDATE: '0' },
    });
    return stdout;
  };

  await runCli(['kb', 'add', '--kind', 'episodic', '--topic', 'deploy-k8s', '--tag', 'k8s', '--tag', 'probe', 'Kubernetes readinessProbe timeout must be under 5s for rolling deploys']);
  await runCli(['kb', 'add', '--kind', 'episodic', '--topic', 'deploy-k8s', '--tag', 'k8s', '--tag', 'probe', 'Kubernetes livenessProbe initialDelaySeconds needs 20s for cold JVM boot']);
  await runCli(['kb', 'add', '--kind', 'episodic', '--topic', 'deploy-k8s', '--tag', 'k8s', '--tag', 'probe', 'Kubernetes preStop sleep 10s prevents 502 errors during pod termination']);

  const consOut = JSON.parse(await runCli(['kb', 'consolidate', '--mode', 'extractive', '--force-fold', '--min-cluster', '3']));
  assert.equal(consOut.summary.fuzzy_created, 1);
  assert.equal(consOut.summary.members_folded, 3);
  const fuzzyId = consOut.actions[0].fuzzyId;

  // kb topics
  const topicsOut = JSON.parse(await runCli(['kb', 'topics']));
  assert.equal(topicsOut.total, 1);
  assert.equal(topicsOut.topics[0].topic, 'deploy-k8s');
  assert.equal(topicsOut.topics[0].fuzzy, 1);
  assert.equal(topicsOut.topics[0].deep, 3);

  // 顶层搜索命中模糊记忆，compact 模式包含徽章和下钻提示
  const compactSearch = await runCli(['kb', 'search', 'Kubernetes probe', '--format', 'compact']);
  assert.match(compactSearch, /\[FUZZY · 3 members\]/);
  assert.match(compactSearch, /drilldown: evolve kb search "<query>" --within/);

  // kb get --members 列出成员
  const fuzzyDetail = JSON.parse(await runCli(['kb', 'get', fuzzyId, '--members']));
  assert.equal(fuzzyDetail.fuzzyMembers.length, 3);

  // --within 在模糊记忆内继续搜索
  const drillJson = JSON.parse(await runCli(['kb', 'search', 'preStop 502', '--within', fuzzyId]));
  assert.equal(drillJson.results.length, 1);
  const memberShortId = drillJson.results[0].id;
  assert.equal(drillJson.results[0].tier, 'deep');

  // kb get 读取底层成员后自动提升至 warm
  const promoted = JSON.parse(await runCli(['kb', 'get', memberShortId]));
  assert.equal(promoted.tier, 'warm');

  // unified search --within 也支持下钻
  const unifiedStore = new KnowledgeStore([{ scope: 'project', root: dir, memory: new MemoryStore(join(dir, '.evolve', 'memory.db'), { readOnly: true }) }]);
  try {
    const uniRes = await unifiedSearch({ kb: unifiedStore }, 'readinessProbe', { scope: 'project', withinFuzzyId: fuzzyId });
    assert.equal(uniRes.mode, 'merged');
    assert.equal(uniRes.results.length, 1);
    assert.match(uniRes.results[0].content, /readinessProbe/);

    // lint 报告包含各层统计
    const lint = lintKnowledge({ root: dir, scope: 'project', layers: unifiedStore.getLayers() });
    assert.equal(lint.summary.episodic_fuzzy, 1);
    assert.equal(lint.summary.episodic_deep, 2);
    assert.equal(lint.summary.episodic_warm, 1);
  } finally {
    for (const l of unifiedStore.getLayers()) l.memory?.close();
  }
});
