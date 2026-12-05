import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MemoryStore,
  Wiki,
  buildKnowledgeExportBundle,
  computeKnowledgeAnalytics,
  notionExporterAdapter,
  readSyncStateMap,
} from 'self-evolving-workflow';
import { KnowledgeStore } from '../dist/kb.js';
import { unifiedSearch } from '../dist/search.js';
import { validateWorkflowSkill } from '../dist/workflow-skills.js';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const projectRoot = fileURLToPath(new URL('..', import.meta.url));

async function makeTempDir(t, prefix = 'evolve-telemetry-', onClose) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await onClose?.();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return dir;
}

async function runCliJson(root, ...args) {
  const { stdout } = await execFileAsync(process.execPath, [cliPath, '--root', root, ...args], {
    encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

test('telemetry records query hotspots, zero-hit queries, constraint omissions, read ratios, feedback and promotion candidates', async t => {
  let memory;
  const root = await makeTempDir(t, 'evolve-tel-analytics-', () => memory?.close());
  memory = new MemoryStore(join(root, '.evolve', 'memory.db'));
  const wiki = new Wiki(root);
  const kb = new KnowledgeStore([{ scope: 'project', root, wiki, memory }]);

  await kb.add({
    id: 'c1',
    kind: 'constraint',
    title: 'Calibration constraint 1',
    content: 'Always calibrate sensor zero offset before deploy. '.repeat(8),
    scope: ['project'],
  }, { evidence: ['adr:c1'], apply: true });
  await kb.add({
    id: 'c2',
    kind: 'constraint',
    title: 'Calibration constraint 2',
    content: 'Always validate telemetry checksum before deploy. '.repeat(8),
    scope: ['project'],
  }, { evidence: ['adr:c2'], apply: true });
  await kb.add({
    id: 'ref-sensor',
    kind: 'reference',
    title: 'Sensor calibration guide',
    content: 'Step by step sensor calibration and deploy checks.',
    scope: ['project'],
  }, { evidence: ['doc:sensor'], apply: true });
  await kb.add({
    id: 'ep-hotspot',
    kind: 'episodic',
    type: 'verified_fix',
    scene: 'deploy',
    content: 'Sensor retry backoff must cap at 5000ms during deploy.',
    sources: ['msg:1'],
  });

  // 1. Unified context search with tight budget triggers constraint truncation + hit tracking
  const ctx = await unifiedSearch({ kb }, 'sensor deploy', {
    from: 'kb',
    mode: 'context',
    constraintLimit: 1,
    telemetrySession: 'sess-analytics',
  });
  assert.equal(ctx.constraints_truncated, true);
  assert.equal(ctx.constraints_omitted.length, 1);

  // 2. Repeated searches including zero-hit query and repeated hits without reads
  await kb.search('sensor deploy', { scope: 'project' });
  await kb.search('sensor deploy', { scope: 'project' });
  await kb.search('sensor deploy', { scope: 'project' });
  await kb.search('nonexistent quantum flux widget', { scope: 'project' });
  await kb.search('nonexistent quantum flux widget', { scope: 'project' });

  // 3. Read & feedback via CLI --reads
  const readsFile = join(root, 'reads.json');
  await execFileAsync(process.execPath, [
    cliPath, '--root', root, 'kb', 'get', 'ep-hotspot', '--reads', readsFile,
  ]);
  await execFileAsync(process.execPath, [
    cliPath, '--root', root, 'kb', 'feedback', 'ep-hotspot', '--reads', readsFile,
    '--outcome', 'adopted', '--evidence', 'run:verify-1',
  ]);

  const analytics = await runCliJson(root, 'kb', 'analytics', '--scope', 'project', '--since', '7d');
  assert.equal(analytics.schema_version, 'evolve-kb-analytics/1.0');
  assert.equal(analytics.queries.total, 6);
  assert.equal(analytics.queries.zero_hit_total, 2);
  assert.equal(analytics.queries.truncated_total, 1);
  assert.equal(analytics.queries.zero_hit_queries[0].query, 'nonexistent quantum flux widget');
  assert.equal(analytics.queries.zero_hit_queries[0].count, 2);
  assert.equal(analytics.queries.top_queries[0].query, 'sensor deploy');
  assert.equal(analytics.queries.truncated_queries[0].omitted_count, 1);
  assert.equal(analytics.feedback.adopted, 1);
  assert.ok(analytics.items.high_hit_low_read.some(item => item.id === 'entries/ref-sensor'));
  assert.ok(analytics.items.promotion_candidates.some(item => item.id === 'ep-hotspot'));

  const compactRes = await execFileAsync(process.execPath, [
    cliPath, '--root', root, 'kb', 'analytics', '--scope', 'project', '--format', 'compact',
  ], { encoding: 'utf8' });
  assert.match(compactRes.stdout, /kb analytics \| scope: project/);
  assert.match(compactRes.stdout, /\[zero_hit_queries\]/);
});

test('conflicts and replacement/promotion lineage track end-to-end resolution', async t => {
  const root = await makeTempDir(t, 'evolve-tel-lineage-');

  await runCliJson(root, 'kb', 'add', '--id', 'ep-backoff', '--type', 'verified_fix',
    'Gateway retry backoff is 2500ms in staging.', '--evidence', 'msg:10');

  // Conflicting wiki entries detected by kb add & kb lint
  await runCliJson(root, 'kb', 'add', '--kind', 'reference', '--id', 'mtls-old',
    '--title', 'Old mTLS rule', '--evidence', 'adr:1', '--apply',
    'Internal services must always enable mTLS on RPC.');
  const secondAdd = await runCliJson(root, 'kb', 'add', '--kind', 'reference', '--id', 'mtls-new',
    '--title', 'New mTLS rule', '--evidence', 'adr:2', '--apply',
    'Internal services must not enable mTLS on RPC.');
  assert.ok(secondAdd.conflicts.length >= 1);

  // Conflict feedback also opens a conflict entry
  const readsPath = join(root, 'reads-fb.json');
  await runCliJson(root, 'kb', 'get', 'entries/mtls-old', '--reads', readsPath);
  await runCliJson(root, 'kb', 'feedback', 'entries/mtls-old', '--reads', readsPath,
    '--outcome', 'conflict', '--evidence', 'run:check-1');

  const openConflicts = await runCliJson(root, 'kb', 'conflicts', '--scope', 'project', '--status', 'open');
  assert.ok(openConflicts.total >= 2);

  // Promote episodic memory and replace old wiki rule
  const promoted = await runCliJson(root, 'kb', 'add', '--kind', 'reference', '--id', 'gateway-backoff',
    '--title', 'Gateway retry backoff', '--promoted-from', 'memory:ep-backoff',
    '--supersedes', 'entries/mtls-old', '--evidence', 'adr:3', '--apply',
    'Gateway retry backoff standard is 2500ms.');
  assert.equal(promoted.state, 'applied');

  const retired = await runCliJson(root, 'kb', 'delete', 'entries/mtls-old',
    '--superseded-by', 'entries/gateway-backoff', '--evidence', 'adr:3', '--apply');
  assert.equal(retired.state, 'applied');

  // Verify lineage graph & conflict auto-resolution
  const lineageNew = await runCliJson(root, 'kb', 'lineage', 'entries/gateway-backoff');
  assert.ok(lineageNew.supersedes.some(edge => edge.to_id === 'entries/mtls-old'));
  assert.ok(lineageNew.promoted_from.some(edge => edge.from_id === 'ep-backoff' && edge.from_kind === 'memory'));

  const lineageOld = await runCliJson(root, 'kb', 'lineage', 'entries/mtls-old');
  assert.ok(lineageOld.superseded_by.some(edge => edge.from_id === 'entries/gateway-backoff'));
  assert.ok(lineageOld.conflicts.every(c => c.status === 'resolved_superseded'));

  // Promoted episodic memory should no longer appear as promotion_candidate
  const analytics = await runCliJson(root, 'kb', 'analytics', '--scope', 'project');
  assert.equal(analytics.items.promotion_candidates.some(item => item.id === 'ep-backoff'), false);
});

test('export IR, incremental markdown exporter, and custom .evolve/exporters/*.mjs plugins work cleanly', async t => {
  const root = await makeTempDir(t, 'evolve-tel-export-');

  await runCliJson(root, 'kb', 'add', '--kind', 'constraint', '--id', 'strict-checks',
    '--title', 'Strict checks', '--category', 'test', '--evidence', 'adr:10', '--apply',
    'Always run unit tests before build.');
  await runCliJson(root, 'kb', 'add', '--id', 'ep-tip', '--type', 'work_fact',
    'Use --dry-run before exporting to remote targets.', '--evidence', 'msg:2');

  // 1. Canonical JSON IR
  const ir = await runCliJson(root, 'kb', 'export', '--scope', 'project', '--target', 'json');
  assert.equal(ir.schema_version, 'evolve-kb-export/1.0');
  assert.equal(ir.entries.length, 2);
  assert.ok(ir.entries[0].content_sha256.startsWith('sha256:'));
  assert.ok(ir.entries[0].usage);

  // 2. Incremental Markdown export: create -> skip -> update_props -> update_content -> archive
  const mdDir = join(root, 'md-out');
  const firstMd = await runCliJson(root, 'kb', 'export', '--scope', 'project', '--target', 'markdown', '--out', mdDir);
  assert.equal(firstMd.summary.created, 2);
  const indexMd = await readFile(join(mdDir, 'INDEX.md'), 'utf8');
  assert.match(indexMd, /Knowledge Base Curation & Export Dashboard/);

  const secondMd = await runCliJson(root, 'kb', 'export', '--scope', 'project', '--target', 'markdown', '--out', mdDir);
  assert.equal(secondMd.summary.skipped, 2);

  // Trigger a read to change telemetry only -> update_props
  await runCliJson(root, 'kb', 'get', 'entries/strict-checks');
  const thirdMd = await runCliJson(root, 'kb', 'export', '--scope', 'project', '--target', 'markdown', '--out', mdDir);
  assert.equal(thirdMd.summary.updated_props, 1);
  assert.equal(thirdMd.summary.skipped, 1);

  // Update body -> update_content
  await runCliJson(root, 'kb', 'update', 'entries/strict-checks',
    '--evidence', 'adr:11', '--apply', 'Always run full unit tests and lint before build.');
  const fourthMd = await runCliJson(root, 'kb', 'export', '--scope', 'project', '--target', 'markdown', '--out', mdDir);
  assert.equal(fourthMd.summary.updated_content, 1);

  // Retire + --include-deprecated -> archive
  await runCliJson(root, 'kb', 'delete', 'entries/strict-checks', '--evidence', 'adr:12', '--apply');
  const fifthMd = await runCliJson(root, 'kb', 'export', '--scope', 'project', '--target', 'markdown',
    '--out', mdDir, '--include-deprecated');
  assert.equal(fifthMd.summary.archived, 1);

  // 3. Custom plugin exporter under .evolve/exporters/
  await mkdir(join(root, '.evolve', 'exporters'), { recursive: true });
  await cp(
    join(projectRoot, 'skills', 'ew-knowledge-curate', 'scripts', 'custom-exporter-template.mjs'),
    join(root, '.evolve', 'exporters', 'custom.mjs'),
  );
  // Point template import to absolute built entry so isolated temp root resolves it without node_modules symlink
  const templateText = await readFile(join(root, '.evolve', 'exporters', 'custom.mjs'), 'utf8');
  const indexUrl = new URL('../dist/index.js', import.meta.url).href;
  await writeFile(
    join(root, '.evolve', 'exporters', 'custom.mjs'),
    templateText.replace("'self-evolving-workflow'", JSON.stringify(indexUrl)),
  );

  const targets = await runCliJson(root, 'kb', 'export', '--list-targets');
  assert.ok(targets.targets.some(t => t.name === 'notion' && t.source === 'builtin'));
  assert.ok(targets.targets.some(t => t.name === 'custom-webhook-or-bundle' && t.source === 'plugin'));

  const customOut = join(root, 'custom-export.json');
  const customReport = await runCliJson(root, 'kb', 'export', '--scope', 'project',
    '--target', 'custom-webhook-or-bundle', '--out', customOut);
  assert.equal(customReport.summary.created, 1);
  const customBundle = JSON.parse(await readFile(customOut, 'utf8'));
  assert.equal(customBundle.entries.length, 1);
});

test('headless Notion exporter performs schema alignment, incremental two-stage sync, conflict protection and relation linking', async t => {
  const root = await makeTempDir(t, 'evolve-tel-notion-');
  const wiki = new Wiki(root);
  const kb = new KnowledgeStore([{ scope: 'project', root, wiki }]);

  await kb.add({
    id: 'old-rule',
    kind: 'reference',
    title: 'Legacy HTTP timeout',
    content: '# Legacy\n\nUse 5000ms timeout.',
    categories: ['arch'],
  }, { evidence: ['adr:old'], apply: true });
  await kb.add({
    id: 'new-rule',
    kind: 'constraint',
    title: 'Modern HTTP timeout',
    content: '# Standard\n\n- Use 15000ms timeout\n\n```ts\nconst timeoutMs = 15000;\n```',
    categories: ['arch'],
    supersedes: ['entries/old-rule'],
  }, { evidence: ['adr:new'], apply: true });

  // Mock Notion REST server state
  const dbId = 'db-notion-1';
  const dbState = {
    id: dbId,
    url: `https://www.notion.so/${dbId}`,
    properties: {
      Name: { type: 'title' },
      'Superseded By Page': { type: 'relation', relation: { database_id: dbId } },
    },
  };
  const pages = new Map();
  const blocksByPage = new Map();
  let nextId = 1;
  let clockTick = 1;
  const calls = [];

  const mockFetch = async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = url.replace('https://api.notion.com/v1', '');
    calls.push(`${method} ${path}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const jsonResp = (status, data) => new Response(JSON.stringify(data), { status });

    if (method === 'GET' && path === `/databases/${dbId}`) return jsonResp(200, dbState);
    if (method === 'PATCH' && path === `/databases/${dbId}`) {
      Object.assign(dbState.properties, body.properties);
      return jsonResp(200, dbState);
    }
    if (method === 'POST' && path === `/databases/${dbId}/query`) {
      const targetId = body.filter?.rich_text?.equals;
      const found = [...pages.values()].find(p => p.properties?.['Evolve ID']?.rich_text?.[0]?.text?.content === targetId);
      return jsonResp(200, { results: found ? [found] : [] });
    }
    if (method === 'POST' && path === '/pages') {
      const id = `page-${nextId++}`;
      const rev = `2026-12-05T10:00:0${clockTick++}.000Z`;
      const page = { id, url: `https://www.notion.so/${id}`, properties: body.properties, last_edited_time: rev };
      pages.set(id, page);
      blocksByPage.set(id, (body.children ?? []).map((b, idx) => ({ ...b, id: `${id}-b-${idx}` })));
      return jsonResp(200, page);
    }
    const pageMatch = /^\/pages\/(page-\d+)$/.exec(path);
    if (pageMatch) {
      const page = pages.get(pageMatch[1]);
      if (!page) return jsonResp(404, { message: 'Not found' });
      if (method === 'GET') return jsonResp(200, page);
      if (method === 'PATCH') {
        page.properties = { ...page.properties, ...body.properties };
        page.last_edited_time = `2026-12-05T10:00:0${clockTick++}.000Z`;
        return jsonResp(200, page);
      }
    }
    const childrenMatch = /^\/blocks\/(page-\d+)\/children/.exec(path);
    if (childrenMatch) {
      const list = blocksByPage.get(childrenMatch[1]) ?? [];
      if (method === 'GET') return jsonResp(200, { results: list, has_more: false });
      if (method === 'PATCH') {
        for (const b of body.children ?? []) list.push({ ...b, id: `${childrenMatch[1]}-b-${list.length + 1}` });
        blocksByPage.set(childrenMatch[1], list);
        return jsonResp(200, { results: list });
      }
    }
    const delBlockMatch = /^\/blocks\/(page-\d+-b-\d+)$/.exec(path);
    if (delBlockMatch && method === 'DELETE') {
      for (const [pid, list] of blocksByPage) {
        blocksByPage.set(pid, list.filter(b => b.id !== delBlockMatch[1]));
      }
      return jsonResp(200, { deleted: true });
    }
    return jsonResp(400, { message: `Unhandled ${method} ${path}` });
  };

  // Dry-run via CLI first (without token)
  const dryCli = await runCliJson(root, 'kb', 'export', '--scope', 'project', '--target', 'notion',
    '--database-id', dbId, '--dry-run');
  assert.equal(dryCli.dry_run, true);
  assert.equal(dryCli.summary.created, 2);

  // Sync 1: create both pages + patch missing DB schema
  const prevToken = process.env.NOTION_TOKEN;
  process.env.NOTION_TOKEN = 'secret-test-token';
  t.after(() => {
    if (prevToken === undefined) delete process.env.NOTION_TOKEN;
    else process.env.NOTION_TOKEN = prevToken;
  });

  const makeCtx = (overrides = {}) => ({
    root,
    target: 'notion',
    targetProfile: '',
    databaseId: dbId,
    dryRun: false,
    force: false,
    includeDeprecated: true,
    fetchImpl: mockFetch,
    ...overrides,
  });

  const bundle1 = buildKnowledgeExportBundle({ root, scope: 'project', layers: kb.getLayers(), includeDeprecated: true });
  const rep1 = await notionExporterAdapter.export(bundle1, makeCtx());
  assert.equal(rep1.summary.created, 2);
  assert.ok(Object.hasOwn(dbState.properties, 'Search Hits'));
  assert.ok(calls.includes(`PATCH /databases/${dbId}`));

  // Sync 2: no changes -> skip both
  calls.length = 0;
  const bundle2 = buildKnowledgeExportBundle({ root, scope: 'project', layers: kb.getLayers(), includeDeprecated: true });
  const rep2 = await notionExporterAdapter.export(bundle2, makeCtx());
  assert.equal(rep2.summary.skipped, 2);
  assert.equal(calls.some(c => c.startsWith('POST /pages') || c.startsWith('PATCH /pages')), false);

  // Sync 3: telemetry hit changes only -> update_props (does not rewrite blocks)
  calls.length = 0;
  kb.get('entries/new-rule');
  const bundle3 = buildKnowledgeExportBundle({ root, scope: 'project', layers: kb.getLayers(), includeDeprecated: true });
  const rep3 = await notionExporterAdapter.export(bundle3, makeCtx());
  assert.equal(rep3.summary.updated_props, 1);
  assert.equal(rep3.summary.skipped, 1);
  assert.equal(calls.some(c => c.includes('/blocks/')), false);

  // Sync 4: retire old-rule with superseded_by + edit new-rule while simulating external Notion edit conflict
  await kb.delete('entries/old-rule', { supersededBy: 'entries/new-rule', evidence: ['adr:retire'], apply: true });
  await kb.update('entries/new-rule', { content: '# Standard\n\nUse 20000ms timeout.' }, { evidence: ['adr:bump'], apply: true });

  const newSync = readSyncStateMap(root, `notion:${dbId}`).get('wiki:project:entries/new-rule');
  pages.get(newSync.external_id).last_edited_time = '2026-12-05T11:59:59.000Z';

  const bundle4 = buildKnowledgeExportBundle({ root, scope: 'project', layers: kb.getLayers(), includeDeprecated: true });
  const rep4 = await notionExporterAdapter.export(bundle4, makeCtx());
  assert.equal(rep4.summary.archived, 1);
  assert.equal(rep4.summary.errors, 1); // remote edit protection triggered!
  const archivedPageId = rep4.actions.find(a => a.id === 'entries/old-rule').external_id;
  assert.deepEqual(pages.get(archivedPageId).properties['Superseded By Page'].relation, [{ id: newSync.external_id }]);

  // Force overwrite resolves remote edit conflict
  const rep5 = await notionExporterAdapter.export(bundle4, makeCtx({ force: true }));
  assert.equal(rep5.summary.errors, 0);
  assert.equal(rep5.summary.updated_content, 1);
});

test('ew-knowledge-curate skill package passes strict validation in a committed repo fixture', async t => {
  const gitRoot = await makeTempDir(t, 'evolve-curate-skill-');
  await cp(join(projectRoot, 'skills', 'ew-knowledge-curate'), join(gitRoot, 'skills', 'ew-knowledge-curate'), {
    recursive: true,
  });
  await execFileAsync('git', ['init'], { cwd: gitRoot });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRoot });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitRoot });
  await execFileAsync('git', ['add', '.'], { cwd: gitRoot });
  await execFileAsync('git', ['commit', '-m', 'Add ew-knowledge-curate skill'], { cwd: gitRoot });

  const validated = validateWorkflowSkill(gitRoot, 'ew-knowledge-curate');
  assert.equal(validated.validated, true);
  assert.equal(validated.skill_id, 'ew-knowledge-curate');
  assert.equal(validated.session_mode, 'none');
  assert.equal(validated.disable_model_invocation, false);
});
