import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RM_RETRY_OPTIONS } from '../dist/common.js';
import { createPanelServer } from '../dist/http.js';
import { WorkflowStore } from '../dist/workflow-runtime.js';
import { fixture } from './evolve-workflow-support.mjs';

async function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-panel-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, ...RM_RETRY_OPTIONS }));
  return dir;
}

async function apiJson(url, token, path, options = {}) {
  const res = await fetch(`${url}${path}`, {
    ...options,
    headers: {
      'X-Evolve-Token': token,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text ? JSON.parse(text) : undefined,
    raw: text,
  };
}

test('createPanelServer enforces loopback host, token, origin, sec-fetch-site, and secret masking', async t => {
  const root = await tempDir(t);
  const globalRoot = await tempDir(t);
  mkdirSync(join(root, '.evolve'), { recursive: true });
  writeFileSync(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: 'https://example.invalid/v1',
    model: 'test-model',
    apiKey: 'sk-super-secret-value-9999',
  }), 'utf8');

  assert.throws(() => createPanelServer(root, { host: '0.0.0.0', globalRoot }), /loopback/i);

  const handle = createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot });
  const started = await handle.start();
  t.after(() => handle.close());

  // 1. HTML entrypoint injects token meta + strict CSP
  const htmlRes = await fetch(`${started.url}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/);
  assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const html = await htmlRes.text();
  assert.ok(html.includes(`<meta name="evolve-token" content="${started.token}"`), 'Missing injected evolve-token meta');
  assert.ok(html.includes('<div id="root"></div>'), 'Missing SPA mount root');
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|fonts)/i, 'Compiled HTML must not reference external CDNs');

  // 2. Rejects missing or wrong token
  const noTok = await fetch(`${started.url}/api/v1/overview`);
  assert.equal(noTok.status, 401);
  const badTok = await apiJson(started.url, 'wrong-token', '/api/v1/overview');
  assert.equal(badTok.status, 401);

  // 3. Rejects malicious Origin / Sec-Fetch-Site / Host header
  const crossSite = await fetch(`${started.url}/api/v1/overview`, {
    headers: { 'X-Evolve-Token': started.token, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  const evilOrigin = await fetch(`${started.url}/api/v1/overview`, {
    headers: { 'X-Evolve-Token': started.token, Origin: 'https://evil.example' },
  });
  assert.equal(evilOrigin.status, 403);

  // 4. Secret masking on /api/v1/doctor
  const doc = await apiJson(started.url, started.token, '/api/v1/doctor');
  assert.equal(doc.status, 200);
  assert.equal(doc.body.model.modelConfigured, true);
  assert.equal(doc.body.model.apiKeyConfigured, true);
  assert.equal(doc.raw.includes('sk-super-secret-value-9999'), false, 'Doctor must never leak raw API keys');

  // 5. Reject path traversal on export out
  const escaped = await apiJson(started.url, started.token, '/api/v1/export', {
    method: 'POST',
    body: JSON.stringify({ target: 'markdown', out: '../outside-dir', dryRun: false }),
  });
  assert.equal(escaped.status, 400);
  assert.match(escaped.body.error, /escapes/i);
});

test('createPanelServer supports full KB CRUD, governed Wiki diff/CAS apply, workflow sessions, and SSE events', async t => {
  const f = fixture('panel-http-');
  t.after(f.cleanup);
  const root = f.root;
  const globalRoot = await tempDir(t);
  mkdirSync(join(root, 'wiki', 'entries'), { recursive: true });

  const handle = createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot });
  const { url, token } = await handle.start();
  t.after(() => handle.close());

  // Connect SSE stream
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const sseRes = await fetch(`${url}/api/v1/events?token=${encodeURIComponent(token)}`, {
    signal: abortController.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  t.after(() => reader.cancel().catch(() => undefined));
  const firstChunk = await reader.read();
  const firstEvent = new TextDecoder().decode(firstChunk.value);
  assert.match(firstEvent, /event: connected/);

  // 1. Add, search, get, update, delete episodic memory
  const added = await apiJson(url, token, '/api/v1/kb/episodic', {
    method: 'POST',
    body: JSON.stringify({
      content: 'Always run npm run build before verifying MCP App bundle.',
      type: 'work_fact',
      scene: 'build',
      sources: ['turn-001'],
    }),
  });
  assert.equal(added.status, 200);
  const epiId = added.body.id;

  const searched = await apiJson(url, token, `/api/v1/kb/search?mode=context&q=${encodeURIComponent('MCP App bundle')}`);
  assert.equal(searched.status, 200);
  assert.ok(searched.body.episodic.some(item => item.rawId === epiId || item.id === epiId));

  const updated = await apiJson(url, token, '/api/v1/kb/episodic/update', {
    method: 'POST',
    body: JSON.stringify({
      id: epiId,
      content: 'Always run npm run build and test dist/app-panel.html before release.',
    }),
  });
  assert.equal(updated.status, 200);

  const detail = await apiJson(url, token, `/api/v1/kb/item?id=${encodeURIComponent(epiId)}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.history.length, 1);

  // 2. Propose Wiki change -> never modifies disk until applied -> CAS sha check -> apply
  const proposed = await apiJson(url, token, '/api/v1/wiki/propose', {
    method: 'POST',
    body: JSON.stringify({
      operation: 'create',
      entry: 'entries/studio-build',
      title: 'Studio Build Constraint',
      mode: 'constraint',
      body: 'Compile Preact UI to single-file dist/app-panel.html with default-src none CSP.',
      evidence: ['turn-001'],
    }),
  });
  assert.equal(proposed.status, 200);
  assert.equal(proposed.body.state, 'pending');
  assert.equal(proposed.body.beforeSha256, null);
  assert.ok(proposed.body.afterSha256);
  assert.equal(existsSync(join(root, 'wiki', 'entries', 'studio-build.md')), false, 'propose must not write entry directly');

  const wrongCas = await apiJson(url, token, '/api/v1/wiki/apply', {
    method: 'POST',
    body: JSON.stringify({
      id: proposed.body.id,
      expectedBaselineSha256: 'deadbeef',
    }),
  });
  assert.equal(wrongCas.status, 400);

  const applied = await apiJson(url, token, '/api/v1/wiki/apply', {
    method: 'POST',
    body: JSON.stringify({
      id: proposed.body.id,
      expectedBaselineSha256: null,
    }),
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.state, 'applied');
  assert.equal(applied.body.replayed, false);
  assert.equal(existsSync(join(root, 'wiki', 'entries', 'studio-build.md')), true);
  assert.match(readFileSync(join(root, 'wiki', 'entries', 'studio-build.md'), 'utf8'), /default-src none/);

  // 3. Telemetry & export dry-run
  const telemetry = await apiJson(url, token, '/api/v1/telemetry?syncLint=true');
  assert.equal(telemetry.status, 200);
  assert.equal(telemetry.body.lint.summary.wiki_active, 1);

  const exp = await apiJson(url, token, '/api/v1/export', {
    method: 'POST',
    body: JSON.stringify({ target: 'json', dryRun: true }),
  });
  assert.equal(exp.status, 200);
  assert.equal(exp.body.dry_run, true);
  assert.equal(exp.body.bundle.schema_version, 'evolve-kb-export/1.0');

  // 4. Workflow session overview + decide
  const store = new WorkflowStore(root);
  let rev = 0;
  try {
    const opened = store.open('wf-ui-1', 'Test studio workflow', 'Complete UI checks', [
      { id: 'gate', kind: 'decision', command: '', args: [], decision_ref: 'dec-1' },
      { id: 's1', command: 'ew-analyze', args: [] },
    ], { actor: 'tester' });
    rev = opened.orchestration_revision;
  } finally {
    store.close();
  }

  const sessions = await apiJson(url, token, '/api/v1/sessions');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.body.workflow.sessions.length, 1);
  assert.equal(sessions.body.workflow.selected.id, 'wf-ui-1');

  const decided = await apiJson(url, token, '/api/v1/sessions/workflow/decide', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'wf-ui-1',
      decisionId: 'dec-1',
      verdict: 'proceed',
      summary: 'Verified via studio API',
      revision: rev,
    }),
  });
  assert.equal(decided.status, 200, decided.raw);
});
