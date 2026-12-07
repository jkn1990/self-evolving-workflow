import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync, openDb, transaction } from '../dist/common.js';
import { MemoryStore, defaultMemoryDbPath } from '../dist/memory.js';
import { readMemoryHookJobs } from '../dist/memory-hook-jobs.js';
import { readReminders, recordConversationSignals } from '../dist/memory-reminders.js';
import { Wiki } from '../dist/wiki.js';
import { WorkflowStore, readNativeCloseoutJobs, readEvolveSessions, workflowDbPath } from '../dist/workflow-runtime.js';
import { drainNativeCloseouts, processNativeCloseout } from '../dist/native-closeout.js';
import { KnowledgeReads, validateKnowledgeReads } from '../dist/knowledge-reads.js';
import { migrateKnowledgeStorage } from '../dist/storage-migration.js';
import { inspectMemoryHooks } from '../dist/memory-config.js';
import { collectHistorySignals } from '../dist/history-signals.js';

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'evolve-pipeline-'));
  // A detached worker can still be exiting with the fixture cwd open on Windows; async rm honors maxRetries on rmdir EBUSY.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return root;
}

test('Session completion and frozen evidence outbox are atomic; retries stage candidates only once', async t => {
  const root = temp(t);
  const store = new WorkflowStore(root);
  const memory = new MemoryStore(defaultMemoryDbPath(root));
  try {
    // A decision-only chain avoids host Skills; the same completion transaction is used for all Sessions.
    store.open('session-a', 'Check durable rule', 'Explicit approval', [
      { id: 'decision-1', command: '', args: [], kind: 'decision', decision_ref: 'review-1' },
    ], { actor: 'test' });
    store.decide('session-a', 'review-1', 'proceed', 'Confirmed durable check', { actor: 'test', evidence: ['test:approval'] });
    await memory.put({ id: 'm1', session: 'session-a', type: 'verified_fix', content: 'A proven fix with reproducible evidence', sourceMessageIds: ['test:fix'] });
    await memory.put({ id: 'other', session: 'session-b', type: 'verified_fix', content: 'Unrelated session secret', sourceMessageIds: ['test:other'] });
    const db = new DatabaseSync(workflowDbPath(root));
    try {
      db.exec("CREATE TRIGGER force_rollback BEFORE INSERT ON requests WHEN NEW.id='fail-complete' BEGIN SELECT RAISE(ABORT, 'forced'); END");
      assert.throws(() => store.completeSession('session-a', { actor: 'test', requestId: 'fail-complete' }), /forced/);
      assert.equal(readNativeCloseoutJobs(root).length, 0);
      assert.equal(readEvolveSessions(root, 'session-a')[0].status, 'open');
      db.exec('DROP TRIGGER force_rollback');
    } finally { db.close(); }
    const done = store.completeSession('session-a', { actor: 'test', requestId: 'finish' }, 'fixture');
    assert.equal(done.closeout_state, 'pending');
    assert.equal(readNativeCloseoutJobs(root).length, 1);
    const snapshot = readNativeCloseoutJobs(root)[0].receipt;
    assert.ok(snapshot.messages.some(m => m.id === 'memory:m1@1' && m.content.includes('test:fix')));
    assert.ok(snapshot.messages.some(m => m.id.startsWith('decision:') && m.content.includes('Confirmed durable check')));
    assert.ok(snapshot.messages.every(m => !m.content.includes('Unrelated session secret')));
    await memory.put({ id: 'late', session: 'session-a', type: 'verified_fix', content: 'Late addition', sourceMessageIds: ['test:late'] });
    assert.deepEqual(readNativeCloseoutJobs(root)[0].receipt, snapshot);

    const fail = await drainNativeCloseouts(root, () => ({ async chat() { throw new Error('mock failed'); } }));
    assert.equal(fail.errors.length, 1);
    assert.equal(readNativeCloseoutJobs(root)[0].state, 'failed');
    assert.equal(readNativeCloseoutJobs(root)[0].attempts, 1);
    let calls = 0;
    const model = () => ({
      async chat() {
        calls++;
        return JSON.stringify([{ memories: [{
          type: 'deterministic_check', content: 'Validate the confirmed rule in a regression test.',
          source_message_ids: ['memory:m1@1', 'session:objective'],
        }] }]);
      },
    });
    const retry = await drainNativeCloseouts(root, model, true);
    assert.equal(retry.results.length, 1);
    assert.equal(retry.results[0].candidates, 1);
    assert.equal(readNativeCloseoutJobs(root)[0].state, 'done');
    assert.equal(readNativeCloseoutJobs(root)[0].attempts, 2);
    const replay = await processNativeCloseout(root, 'session-a', model);
    assert.equal(replay.replayed, true);
    assert.equal(replay.candidates[0].candidate_kind, 'deterministic_check');
    assert.equal(calls, 1);
    assert.equal(existsSync(join(root, 'wiki', 'entries')), false);
  } finally { memory.close(); store.close(); }
});

test('CLI Session completion dispatches candidate extraction without a manual harvest', async t => {
  const root = temp(t);
  const home = join(root, 'home');
  mkdirSync(home);
  const store = new WorkflowStore(root);
  try {
    store.open('auto-session', 'Check automatic closeout', 'Validate dispatch', [
      { id: 'decision-1', command: '', args: [], kind: 'decision', decision_ref: 'review-1' },
    ], { actor: 'test' });
    store.decide('auto-session', 'review-1', 'proceed', 'Confirmed', { actor: 'test', evidence: ['test:approval'] });
  } finally { store.close(); }
  let calls = 0;
  const server = createServer(async (request, response) => {
    for await (const chunk of request) { /* drain request */ }
    calls++;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '[]' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (key.startsWith('AGENT_MEMORY_LLM_')) delete env[key];
  Object.assign(env, { AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, AGENT_MEMORY_LLM_MODEL: 'fixture', AGENT_MEMORY_LLM_TIMEOUT_MS: '5000' });
  try {
    const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [cli, '--root', root, 'session', 'complete', '--session', 'auto-session'], { cwd: root, env, timeout: 10000 });
    assert.equal(JSON.parse(stdout).closeout_state, 'pending');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const [job] = readNativeCloseoutJobs(root);
      if (job?.state === 'failed') assert.fail(job.last_error);
      if (job?.state === 'done' && !existsSync(join(root, '.evolve', 'closeout-worker.lock'))) break;
      await delay(50);
    }
    assert.equal(readNativeCloseoutJobs(root)[0]?.state, 'done');
    assert.equal(calls, 1);
    assert.equal(existsSync(join(root, 'wiki', 'entries')), false);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('feedback is bound to a consumed version and cannot be fabricated from search hits', () => {
  const reads = new KnowledgeReads();
  const search = reads.recordSearch({ source: 'wiki', query: 'rule', returnedIds: ['entries/rule'] });
  assert.throws(() => reads.recordFeedback('entries/rule', 'helpful', ['test:passed']), /exact recorded read/);
  reads.recordRead({ kind: 'wiki', id: 'entries/rule', fromSearchId: search, content: 'Version 1' });
  assert.throws(() => reads.recordFeedback('entries/rule', 'helpful', []), /concrete evidence/);
  const feedback = reads.recordFeedback('entries/rule', 'adopted', ['run:adopted']);
  reads.recordFeedback('entries/rule', 'helpful', ['test:passed'], feedback.content_sha256);
  const restored = new KnowledgeReads(validateKnowledgeReads(reads.toJSON()));
  assert.deepEqual(restored.toJSON().feedback[0].evidence, ['run:adopted', 'test:passed']);
  assert.equal(restored.toJSON().feedback[0].outcome, 'helpful');
  reads.recordRead({ kind: 'wiki', id: 'entries/rule', fromSearchId: search, content: 'Version 2' });
  assert.throws(() => reads.recordFeedback('entries/rule', 'helpful', ['test:passed']), /ambiguous/);
});

test('storage migration merges non-overlapping workflow rows and snapshots legacy memory without deleting originals', async t => {
  const root = temp(t);
  const old = join(root, '.agent-memory');
  const current = join(root, '.evolve');
  mkdirSync(old);
  mkdirSync(current);
  const schema = [
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;',
    'CREATE TABLE requests (session TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(session,id)) STRICT;',
    'CREATE TABLE artifacts (session TEXT NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(session,id)) STRICT;',
  ].join('\n');
  for (const [dir, id] of [[old, 'old'], [current, 'new']]) {
    const db = new DatabaseSync(join(dir, 'workflow.db'));
    db.exec(schema);
    db.prepare('INSERT INTO sessions VALUES (?,?)').run(id, JSON.stringify({ id }));
    db.prepare('INSERT INTO requests VALUES (?,?,?,?)').run(id, 'req', 'fingerprint', '{}');
    db.prepare('INSERT INTO artifacts VALUES (?,?,?)').run(id, 'art', Buffer.from('evidence'));
    db.close();
  }
  const memory = new MemoryStore(join(old, 'memory.db'));
  await memory.put({ id: 'old-memory', content: 'Preserve this verified fact' });
  memory.close();
  assert.equal(migrateKnowledgeStorage(root).entries[0].state, 'mergeable');
  assert.equal(existsSync(join(current, 'memory.db')), false);
  const result = migrateKnowledgeStorage(root, true);
  assert.ok(result.applied);
  assert.equal(existsSync(join(old, 'workflow.db')), true);
  assert.equal(existsSync(join(old, 'memory.db')), true);
  const db = new DatabaseSync(join(current, 'workflow.db'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 2); }
  finally { db.close(); }
  const restored = new MemoryStore(join(current, 'memory.db'), { readOnly: true });
  try { assert.equal(restored.list().results[0].id, 'old-memory'); }
  finally { restored.close(); }
  const preview = migrateKnowledgeStorage(root);
  assert.equal(preview.entries.find(x => x.name === 'workflow.db').tables[0].missing, 0);
});

test('history semantic cursor is independent and retries unchanged failed content', async t => {
  const root = temp(t);
  const originalHome = process.env.CODEX_HOME;
  const home = join(root, 'codex');
  process.env.CODEX_HOME = home;
  t.after(() => { if (originalHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = originalHome; });
  const path = join(home, 'sessions', '2026', '11', '24');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'rollout-cursor.jsonl'), [
    { timestamp: '2026-11-24T01:00:00Z', type: 'session_meta', payload: { id: 'cursor', cwd: root, source: 'cli' } },
    { timestamp: '2026-11-24T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '不对，应该先验证约束。' }] } },
  ].map(JSON.stringify).join('\n') + '\n');
  const opts = { root, hosts: ['codex'], session: 'cursor' };
  const first = await collectHistorySignals({ ...opts, sources: ['transcript'] });
  assert.equal(first.by_source.transcript, 1);
  const failed = await collectHistorySignals({ ...opts, sources: ['llm'], llm: () => { throw new Error('model unavailable'); } });
  assert.equal(failed.failures.length, 1);
  let calls = 0;
  const model = () => ({ async chat() { calls++; return '[]'; } });
  const retried = await collectHistorySignals({ ...opts, sources: ['llm'], llm: model });
  assert.equal(retried.failures.length, 0);
  assert.equal(calls, 1);
  await collectHistorySignals({ ...opts, sources: ['llm'], llm: model });
  assert.equal(calls, 1);
  assert.ok(inspectMemoryHooks(root).every(host => typeof host.configuration_current === 'boolean'));
});

test('R4 fixes: nested savepoints, not_applicable feedback parity, corrupt job/reminder isolation, and expanded project reminders', async t => {
  const root = temp(t);
  const db = openDb(':memory:');
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY) STRICT;');
  transaction(db, () => {
    db.prepare('INSERT INTO items VALUES (1)').run();
    assert.throws(() => transaction(db, () => {
      db.prepare('INSERT INTO items VALUES (2)').run();
      throw new Error('inner rollback');
    }), /inner rollback/);
    db.prepare('INSERT INTO items VALUES (3)').run();
  });
  const rows = db.prepare('SELECT id FROM items ORDER BY id').all().map(r => r.id);
  assert.deepEqual(rows, [1, 3]);
  db.close();

  // OBS-01: not_applicable updates timestamp without incrementing ineffectiveCount
  const mem = new MemoryStore(defaultMemoryDbPath(root));
  await mem.put({ id: 'm-na', content: 'Check SQLite savepoint cleanup.' });
  mem.recordFeedback('m-na', 'not_applicable');
  const mUsage = mem.getUsage('m-na');
  assert.equal(mUsage?.ineffectiveCount ?? 0, 0);
  assert.ok(mUsage?.lastFeedbackAt);
  mem.close();

  mkdirSync(join(root, 'wiki', 'entries'), { recursive: true });
  writeFileSync(join(root, 'wiki', 'entries', 'rule.md'), '---\nid: entries/rule\ntitle: Rule\nmode: reference\nstatus: active\nscope: [project]\nsources: [r4-test]\n---\n\nAlways savepoint.\n');
  const wiki = new Wiki(root);
  wiki.build();
  wiki.recordFeedback('entries/rule', 'not_applicable');
  const wUsage = wiki.getUsage('entries/rule');
  assert.equal(wUsage?.ineffectiveCount ?? 0, 0);
  assert.ok(wUsage?.lastFeedbackAt);

  // REL-08 & OBS-15: corrupt hook job / reminder does not brick store; completed unharvested sessions expand <id>/<project-id>
  mkdirSync(join(root, '.evolve', 'hook-jobs'), { recursive: true });
  writeFileSync(join(root, '.evolve', 'hook-jobs', 'a'.repeat(64) + '.json'), '{not-valid-json');
  assert.deepEqual(readMemoryHookJobs(root), []);

  writeFileSync(join(root, '.evolve', 'pending-reminders.json'), '{broken');
  assert.deepEqual(readReminders(root), []);

  const reminders = recordConversationSignals(root, {
    host: 'codex',
    session: 'sess-rem',
    messages: [{ id: 'u1', role: 'user', timestamp: '2026-12-01T00:00:00Z', content: '不对，这里漏掉了关键校验。' }],
  });
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].recommended_command, /evolve kb harvest conversation sess-rem --host codex --project <project-id>/);

  const unharvestedStore = new WorkflowStore(root);
  unharvestedStore.open('sess-unharvested', 'Check unharvested reminder expansion', 'Done', [
    { id: 'd1', command: '', args: [], kind: 'decision', decision_ref: 'gate-1' },
  ], { actor: 'test' });
  unharvestedStore.decide('sess-unharvested', 'gate-1', 'proceed', 'ok', { actor: 'test', evidence: ['test:ok'] });
  unharvestedStore.completeSession('sess-unharvested', { actor: 'test', requestId: 'complete-unharvested' }, 'fixture-proj');
  const { buildSessionStartNotice } = await import('../dist/memory-reminders.js');
  const startNotice = buildSessionStartNotice(root, 'codex');
  assert.ok(startNotice);
  assert.doesNotMatch(startNotice, /harvest session <id>|--project <project-id>.*harvest session/);
  assert.match(startNotice, /evolve kb harvest session sess-unharvested --project "fixture-proj"/);
});

test('Harvest emits per-session, per-batch extract, and per-candidate compare progress to stderr without polluting stdout JSON', async t => {
  const root = temp(t);
  const home = join(root, 'home');
  mkdirSync(home);
  mkdirSync(join(root, 'wiki', 'entries'), { recursive: true });
  writeFileSync(
    join(root, 'wiki', 'entries', 'existing.md'),
    '---\nid: entries/existing\ntitle: Existing\nmode: reference\nstatus: active\nscope: [project]\nsources: [seed]\n---\n\nAlways validate harvest progress lines.\n',
  );
  const wiki = new Wiki(root);
  wiki.build();

  const store = new WorkflowStore(root);
  const memory = new MemoryStore(defaultMemoryDbPath(root));
  try {
    store.open('prog-sess', 'Verify serial harvest progress events', 'Done', [
      { id: 'd1', command: '', args: [], kind: 'decision', decision_ref: 'r1' },
    ], { actor: 'test' });
    store.decide('prog-sess', 'r1', 'proceed', 'Approved progress reporting', { actor: 'test', evidence: ['test:ok'] });
    await memory.put({ id: 'm-a', session: 'prog-sess', type: 'work_method', content: 'A'.repeat(900), sourceMessageIds: ['ev:a'] });
    await memory.put({ id: 'm-b', session: 'prog-sess', type: 'work_method', content: 'B'.repeat(900), sourceMessageIds: ['ev:b'] });
    store.completeSession('prog-sess', { actor: 'test', requestId: 'fin-prog' }, 'prog-proj');
  } finally {
    memory.close();
    store.close();
  }

  let callCount = 0;
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    callCount++;
    const body = JSON.parse(raw);
    const sys = String(body.messages?.[0]?.content ?? '');
    const content = sys.includes('Compare a proposed Wiki method')
      ? '[]'
      : JSON.stringify([{
        memories: [{
          type: 'work_method',
          content: `Validate harvest progress line batch ${callCount} cleanly.`,
          source_message_ids: ['session:objective'],
        }],
      }]);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (key.startsWith('AGENT_MEMORY_LLM_') || key.startsWith('AGENT_MEMORY_COMPARE_')) delete env[key];
  Object.assign(env, {
    AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    AGENT_MEMORY_LLM_MODEL: 'fixture',
    AGENT_MEMORY_LLM_TIMEOUT_MS: '5000',
    AGENT_MEMORY_MAX_PROMPT_CHARS: '1800',
  });

  const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [cli, '--root', root, 'kb', 'harvest', 'pending'],
    { cwd: root, env, timeout: 15000 },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.results.length, 1);
  assert.equal(parsed.errors.length, 0);
  assert.match(stderr, /\[harvest\] session 1\/1 prog-sess start/);
  assert.match(stderr, /\[harvest\] prog-sess extract 1\/\d+ start/);
  assert.match(stderr, /\[harvest\] prog-sess extract 1\/\d+ done/);
  assert.match(stderr, /\[harvest\] prog-sess compare 1\/\d+ start/);
  assert.match(stderr, /\[harvest\] prog-sess compare 1\/\d+ done/);
  assert.match(stderr, /\[harvest\] session 1\/1 prog-sess done/);
});

test('Opt-in --batch-compare packs Wiki relation checks with short cid mapping and falls back on malformed batch output', async t => {
  const root = temp(t);
  const home = join(root, 'home');
  mkdirSync(home);
  mkdirSync(join(root, 'wiki', 'entries'), { recursive: true });
  writeFileSync(
    join(root, 'wiki', 'entries', 'existing.md'),
    '---\nid: entries/existing\ntitle: Existing\nmode: reference\nstatus: active\nscope: [project]\nsources: [seed]\n---\n\nAlways validate harvest progress lines and batch compare fallback.\n',
  );
  const wiki = new Wiki(root);
  wiki.build();

  const store = new WorkflowStore(root);
  try {
    store.open('batch-sess', 'Verify opt-in batch compare mode', 'Done', [
      { id: 'd1', command: '', args: [], kind: 'decision', decision_ref: 'r1' },
    ], { actor: 'test' });
    store.decide('batch-sess', 'r1', 'proceed', 'Approved', { actor: 'test', evidence: ['test:ok'] });
    store.completeSession('batch-sess', { actor: 'test', requestId: 'fin-batch' }, 'batch-proj');

    store.open('fallback-sess', 'Verify batch compare fallback', 'Done', [
      { id: 'd2', command: '', args: [], kind: 'decision', decision_ref: 'r2' },
    ], { actor: 'test' });
    store.decide('fallback-sess', 'r2', 'proceed', 'Approved fallback', { actor: 'test', evidence: ['test:ok2'] });
    store.completeSession('fallback-sess', { actor: 'test', requestId: 'fin-fallback' }, 'batch-proj');
  } finally {
    store.close();
  }

  let batchCompareCalls = 0;
  let malformedBatchCalls = 0;
  let fallbackSingleCalls = 0;
  let forceMalformedBatch = false;
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const sys = String(body.messages?.[0]?.content ?? '');
    let content;
    if (sys.includes('Compare each proposed Wiki candidate')) {
      if (forceMalformedBatch) {
        malformedBatchCalls++;
        // Valid cid but missing entry id must still fail strict per-item validation,
        // triggering format retry and clean fallback to per-item compare.
        content = JSON.stringify([{ cid: 'c1', relation: 'conflict' }]);
      } else {
        batchCompareCalls++;
        const payload = JSON.parse(String(body.messages?.[1]?.content ?? '{}'));
        assert.equal(payload.candidates.length, 3);
        assert.equal(payload.candidates[0].cid, 'c1');
        assert.equal(payload.candidates[2].cid, 'c3');
        content = JSON.stringify([
          { cid: 'c1', id: 'entries/existing', relation: 'overlap' },
          { cid: 'c3', id: 'entries/existing', relation: 'conflict' },
        ]);
      }
    } else if (sys.includes('Compare a proposed Wiki method')) {
      fallbackSingleCalls++;
      const payload = JSON.parse(String(body.messages?.[1]?.content ?? '{}'));
      content = String(payload.content).includes('Never validate')
        ? JSON.stringify([{ id: 'entries/existing', relation: 'conflict' }])
        : '[]';
    } else {
      content = JSON.stringify([{
        memories: [
          { type: 'work_method', content: 'Validate harvest progress lines in CI.', source_message_ids: ['session:objective'] },
          { type: 'work_method', content: 'Keep batch compare fallback isolated per batch.', source_message_ids: ['session:objective'] },
          { type: 'work_method', content: 'Never validate harvest progress lines in CI.', source_message_ids: ['session:objective'] },
        ],
      }]);
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (key.startsWith('AGENT_MEMORY_LLM_') || key.startsWith('AGENT_MEMORY_COMPARE_')) delete env[key];
  Object.assign(env, {
    AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    AGENT_MEMORY_LLM_MODEL: 'fixture',
  });

  const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [cli, '--root', root, 'kb', 'harvest', 'session', 'batch-sess', '--batch-compare', '--timeout-ms', '15000'],
    { cwd: root, env, timeout: 15000 },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(batchCompareCalls, 1);
  assert.equal(parsed.candidates.length, 3);
  assert.equal(parsed.candidates[0].related_entries?.[0]?.relation, 'overlap');
  assert.equal(parsed.candidates[1].related_entries, undefined);
  assert.equal(parsed.candidates[2].related_entries?.[0]?.relation, 'conflict');
  assert.match(stderr, /\[harvest\] batch-sess compare-batch 1\/1 start \(3 candidates, 1 entries\)/);
  assert.match(stderr, /\[harvest\] batch-sess compare-batch 1\/1 done/);

  forceMalformedBatch = true;
  const fallbackRun = await promisify(execFile)(
    process.execPath,
    [cli, '--root', root, 'kb', 'harvest', 'session', 'fallback-sess', '--batch-compare'],
    { cwd: root, env, timeout: 15000 },
  );
  const fallbackParsed = JSON.parse(fallbackRun.stdout);
  assert.equal(malformedBatchCalls, 2); // initial + 1 format retry
  assert.equal(fallbackSingleCalls, 3); // fell back to 3 per-item compares
  assert.equal(fallbackParsed.candidates[2].related_entries?.[0]?.relation, 'conflict');
});
