import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CodeIndexDeferredError } from '../dist/code.js';
import { DatabaseSync } from '../dist/common.js';
import { KnowledgeStore } from '../dist/kb.js';
import { unifiedSearch } from '../dist/search.js';
import { resolveSkillEntry } from '../dist/skill-design.js';
import { shippedSkills } from '../dist/install/targets.js';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CodeGraph, KnowledgeReads, MemoryStore, Wiki, applySkillDesign, context, createSearchServer,
  createSkillDesignTask, decideSkillRoute, draftSkillAddition, replaySkillDesign, reviewSession,
  reviewSkillDesign, runSkillDesign, search,
} from 'self-evolving-workflow';

const execute = promisify(execFile);
const suiteHome = await mkdtemp(join(tmpdir(), 'evolve-integration-home-'));
const suiteEnv = { ...process.env, HOME: suiteHome, USERPROFILE: suiteHome };
after(() => rm(suiteHome, { recursive: true, force: true }));
const run = (file, args, options = {}) => execute(file, args, { ...options,
  env: { ...suiteEnv, ...options.env } });
const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));

async function temp(t, close = async () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-memory-'));
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function cliJson(root, ...args) {
  const { stdout } = await run(process.execPath, [cli, '--root', root, ...args], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

async function contextJson(root, query, ...args) {
  return cliJson(root, 'search', query, '--mode', 'context', '--from', 'kb', ...args);
}

async function constraintsJson(root, ...args) {
  return (await contextJson(root, 'constraints', ...args)).constraints;
}

async function evolveJson(root, ...args) {
  const { stdout } = await run(process.execPath, [workflowCli, '--root', root, ...args], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

test('Skill evolution replays a failed and a passing case, applies the verified commit, and rolls it back', async t => {
  const root = await temp(t);
  const support = await temp(t);
  const git = (...args) => run('git', args, { cwd: root });
  await git('init', '-q');
  await git('config', 'user.name', 'Evolve test');
  await git('config', 'user.email', 'evolve-test@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  const entry = join(root, 'skill', 'example', 'SKILL.md');
  await mkdir(join(root, 'skill', 'example'), { recursive: true });
  const original = '---\nname: example\n---\n\n# Example\n';
  await writeFile(entry, original);
  await git('add', '.');
  await git('commit', '-qm', 'Initial Skill');
  const runner = join(support, 'runner.mjs');
  await writeFile(runner, [
    "import {readFileSync} from 'node:fs';",
    "import {createHash} from 'node:crypto';",
    "const {entry,input} = JSON.parse(readFileSync(0, 'utf8'));",
    'const body = readFileSync(entry);',
    "const sha256 = createHash('sha256').update(body).digest('hex');",
    "console.log(JSON.stringify({passed: input === 'existing' || body.includes('Verify preflight.'),loaded:[{path: entry,sha256}],knowledge_reads:{schema_version:'knowledge-reads/1.0',constraints_bound:[],searches:[{search_id:'search-1',source:'memory',query:'preflight',filters:{scene:'execute'},returned_ids:['memory-preflight'],total_hits:1}],reads:[{kind:'memory',id:'memory-preflight',from_search_id:'search-1',version:1}]}}));",
  ].join('\n'));
  const draft = join(support, 'draft.json');
  const scenarios = join(support, 'scenarios.json');
  await writeFile(draft, JSON.stringify(draftSkillAddition({
    entry, priority: 'high', instruction: 'Verify preflight.', sources: ['receipt:preflight'],
  })));
  await writeFile(scenarios, JSON.stringify([
    { id: 'missing-preflight', input: 'reproduce', baseline: false, knowledge_reads: { searched_sources: ['memory'], loaded_ids: ['memory-preflight'] } },
    { id: 'existing-flow', input: 'existing', baseline: true },
  ]));
  const receipt = await evolveJson(root, 'skill', 'replay', draft, '--runner', runner, '--scenarios', scenarios);
  assert.equal(await readFile(entry, 'utf8'), original);
  assert.deepEqual(receipt.scenarios.map(item => [item.baseline.passed, item.candidate.passed]), [[false, true], [true, true]]);
  await writeFile(entry, original + '\nLocal edit.\n');
  await assert.rejects(cliJson(root, 'skill', 'apply', receipt.id), /local changes/);
  await writeFile(entry, original);
  const applied = await cliJson(root, 'skill', 'apply', receipt.id);
  assert.equal(applied.commit, receipt.candidate);
  assert.match(await readFile(entry, 'utf8'), /Verify preflight/);
  assert.equal((await cliJson(root, 'skill', 'apply', receipt.id)).replayed, true);
  await cliJson(root, 'skill', 'rollback', receipt.id);
  assert.equal(await readFile(entry, 'utf8'), original);
  assert.equal((await cliJson(root, 'skill', 'rollback', receipt.id)).replayed, true);
});

test('Evolve exposes only the unified command groups and rejects removed entry points', async t => {
  const root = await temp(t);
  const { stdout: help } = await run(process.execPath, [workflowCli, '--help'], { cwd: root, encoding: 'utf8' });
  for (const group of ['mcp', 'serve', 'memory', 'wiki', 'closeout', 'context', 'skills', 'install', 'workflows', 'knowledge', 'delegate', 'team']) {
    await assert.rejects(evolveJson(root, group), /Unknown.*command/);
    assert.ok(!help.split('\n').some(line => new RegExp('^(?:evolve )?' + group + '(?: |$)').test(line.trim())));
  }
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.bin, { evolve: 'dist/workflow-cli.js' });
  await assert.rejects(access(fileURLToPath(new URL('../dist/cli.js', import.meta.url))), { code: 'ENOENT' });
});

test('CodeGraph indexes real TypeScript, resolves call edges, and syncs edits', async t => {
  const root = await temp(t);
  const path = join(root, 'billing.ts');
  await writeFile(path, 'export function computeTax(value: number) { return value * .06; }\nexport function invoiceTotal(value: number) { return value + computeTax(value); }\n');
  const stats = await cliJson(root, 'code', 'build');
  assert.equal(stats.filesErrored, 0);
  const [tax] = await cliJson(root, 'code', 'search', 'computeTax');
  assert.equal(tax.node.name, 'computeTax');
  assert.equal(tax.node.filePath, 'billing.ts');
  const graph = new CodeGraph(root);
  const [{ node: invoice }] = await graph.neighbors(tax.node.id, 'callers');
  assert.equal(invoice.name, 'invoiceTotal');
  assert.ok((await graph.neighbors(invoice.id, 'callees'))[0].node.id.startsWith(tax.node.id));
  assert.ok((await graph.trace(invoice.id, tax.node.id, ['calls'])).every((step, index) =>
    step.node.id.startsWith(index === 0 ? invoice.id : tax.node.id)));
  await writeFile(path, 'export function newBillingTotal() { return 42; }\n');
  await graph.sync();
  assert.equal((await graph.search('newBillingTotal'))[0].node.name, 'newBillingTotal');
  assert.equal((await graph.search('computeTax')).some(hit => hit.node.name === 'computeTax'), false);
  await rm(path);
  assert.equal((await graph.build()).fileCount, 0);
  assert.deepEqual(await graph.search('newBillingTotal'), []);
});

test('Evolve unifies knowledge records and automatically refreshes code queries', async t => {
  const root = join(await temp(t), 'project with spaces');
  await mkdir(join(root, 'wiki'), { recursive: true });
  await writeFile(join(root, 'wiki', 'billing.md'), '# Billing guide\n\nCheck taxes before invoicing.\n');
  const source = join(root, 'billing.ts');
  await writeFile(source, 'export function computeTax(value: number) { return value * .06; }\n');
  await evolveJson(root, 'kb', 'build');
  assert.equal((await cliJson(root, 'kb', 'search', 'billing')).results[0].id, 'billing');
  const memory = await evolveJson(root, 'kb', 'add', 'Check taxes before invoicing.', '--id', 'billing-check');
  assert.deepEqual(await cliJson(root, 'kb', 'get', 'billing-check'), memory);
  const contextArgs = ['search', 'taxes', '--mode', 'context', '--from', 'kb', '--path', 'billing.ts', '--path', 'wiki/billing.md'];
  assert.deepEqual(await evolveJson(root, ...contextArgs), await cliJson(root, ...contextArgs));
  await assert.rejects(evolveJson(root, 'code', 'search', 'computeTax', '--limit', '0'), /limit must be an integer/);
  await assert.rejects(access(join(root, '.codegraph')), { code: 'ENOENT' });

  const { stdout } = await run(process.execPath, [workflowCli, 'search', 'computeTax', '--from', 'code', '--root', root]);
  const [taxHit] = JSON.parse(stdout).results;
  const [taxResult] = await cliJson(root, 'code', 'search', 'computeTax');
  const tax = taxResult.node;
  assert.equal(taxHit.title, 'computeTax');
  assert.equal(taxHit.id, tax.id);
  assert.equal((await cliJson(root, 'code', 'search', 'computeTax'))[0].node.id, tax.id);

  const invoice = join(root, 'invoice.ts');
  await writeFile(invoice, "import { computeTax } from './billing';\nexport function invoiceTotal(value: number) { return value + computeTax(value); }\n");
  const callers = await evolveJson(root, 'code', 'callers', tax.id);
  const caller = callers.find(({ node }) => node.name === 'invoiceTotal')?.node;
  assert.ok(caller, `Expected invoiceTotal among ${callers.map(({ node }) => node.name).join(', ')}`);
  assert.ok((await evolveJson(root, 'code', 'callees', caller.id)).some(({ node }) => node.id === tax.id));
  assert.deepEqual((await evolveJson(root, 'code', 'trace', caller.id, tax.id)).map(step => step.node.id), [caller.id, tax.id]);
  await writeFile(source, 'export function computeFee(value: number) { return value * .1; }\n');
  await rm(invoice);
  assert.equal((await evolveJson(root, 'search', 'computeFee', '--from', 'code')).results[0].title, 'computeFee');
  assert.ok(!(await cliJson(root, 'code', 'search', 'computeTax')).some(({ node }) => node.name === 'computeTax'));
  assert.deepEqual(await cliJson(root, 'code', 'search', 'invoiceTotal'), []);
});

test('Opening a Git project Session initializes and incrementally refreshes its code graph', async t => {
  const root = await temp(t);
  await run('git', ['init', '-q'], { cwd: root });
  const open = id => evolveJson(root, 'session', 'create', 'Use the project code graph', '--actor', 'tester', '--id', id);
  const source = join(root, 'cooling.ts');
  await writeFile(source, 'export function initialPumpSpeed() { return 42; }\n');
  assert.equal((await open('initial-index')).status, 'open');
  assert.equal((await cliJson(root, 'code', 'search', 'initialPumpSpeed'))[0].node.name, 'initialPumpSpeed');
  await writeFile(source, 'export function adjustedPumpSpeed() { return 36; }\n');
  assert.equal((await open('incremental-index')).status, 'open');
  assert.equal((await cliJson(root, 'code', 'search', 'adjustedPumpSpeed'))[0].node.name, 'adjustedPumpSpeed');
  assert.deepEqual(await cliJson(root, 'code', 'search', 'initialPumpSpeed'), []);
});

test('Wiki searches CRLF Chinese Markdown, follows links, and removes stale pages', async t => {
  const root = await temp(t);
  await mkdir(join(root, 'wiki', 'concepts'), { recursive: true });
  await writeFile(join(root, 'wiki', 'concepts', 'pump.md'), [
    '---', 'type: concept', 'title: 冷却回路', 'sources: [notes.md]', '---', '', '测试回路压力。[[Heat Exchanger#Design|换热器]]',
  ].join('\r\n'));
  const exchanger = join(root, 'wiki', 'exchanger.md');
  await writeFile(exchanger, '# Heat Exchanger\n\nUses a plate assembly. [[concepts/pump]]\n');
  const wiki = new Wiki(root);
  assert.deepEqual(await cliJson(root, 'kb', 'build'), { pages: 2, edges: 2 });
  const { results, links } = wiki.search('回路压力', { hop: 1 });
  const discovered = await cliJson(root, 'kb', 'search', '回路压力', '--hop', '1');
  assert.deepEqual(discovered.results.map(hit => hit.id), results.map(hit => hit.id));
  assert.equal(results[0].path, 'wiki/concepts/pump.md');
  assert.deepEqual(results[0].sources, ['notes.md']);
  assert.equal(results[0].related[0].id, 'exchanger');
  assert.equal(results[0].related[0].direction, 'both');
  assert.equal(results[1].via, '冷却回路');
  assert.equal(results[1].hop, 1);
  assert.equal(links.length, 2);
  await rm(exchanger);
  assert.deepEqual(wiki.build(), { pages: 1, edges: 0 });
  assert.equal(wiki.search('回路压力', { hop: 1 }).results.length, 1);
});

test('managed Wiki entries resolve active scopes independently of search and preserve history', async t => {
  const root = await temp(t);
  const directory = join(root, 'wiki', 'entries');
  await mkdir(directory, { recursive: true });
  const entry = (title, mode, status, scope, aliases = []) => [
    '---', `title: ${title}`, `mode: ${mode}`, `status: ${status}`, `scope: ${JSON.stringify(scope)}`,
    'sources: [receipt-1]', `aliases: ${JSON.stringify(aliases)}`, '---',
    'Calibration preflight. [[entries/retired]]',
  ].join('\n');
  await writeFile(join(directory, 'required.md'), entry('Calibration', 'constraint', 'active', ['skill:analyze'], ['legacy:spec:S-42']));
  await writeFile(join(directory, 'source-rule.md'), entry('Source calibration', 'constraint', 'active', ['skill:analyze', 'path:src/**']));
  await writeFile(join(directory, 'retired.md'), entry('Old calibration', 'constraint', 'deprecated', ['project']));
  await writeFile(join(directory, 'reference.md'), entry('Calibration notes', 'reference', 'active', ['project']));
  const wiki = new Wiki(root);
  assert.deepEqual(wiki.constraints(), []);
  assert.deepEqual(await constraintsJson(root, '--skill', 'ew-analyze'), []);
  assert.deepEqual(wiki.constraints({ paths: ['src/gauge.ts'] }).map(page => page.id), ['entries/source-rule']);
  assert.deepEqual(wiki.constraints({ includePathScoped: true }).map(page => page.id), ['entries/source-rule']);
  assert.equal(wiki.getEntry('legacy:spec:S-42').id, 'entries/required');
  assert.equal(wiki.getEntry('retired').entry.status, 'deprecated');
  wiki.build();
  assert.equal(wiki.search('calibration', { hop: 1 }).results.some(hit => hit.id === 'entries/retired'), false);
  assert.equal(wiki.search('calibration', { includeHistory: true }).results.some(hit => hit.id === 'entries/retired'), true);
});

test('Wiki proposals publish by stable ID, recover interrupted writes, and reject stale changes', async t => {
  const root = await temp(t);
  const draft = join(root, 'change.json');
  const propose = async (value, evidence) => {
    await writeFile(draft, JSON.stringify(value));
    return cliJson(root, 'kb', 'propose', draft, '--evidence', evidence);
  };
  const entry = 'entries/preflight';
  const page = join(root, 'wiki', 'entries', 'preflight.md');
  await assert.rejects(propose({
    operation: 'create', entry, title: 'Migration preflight', mode: 'reference',
    scope: ['skill:migration'], body: 'Verify the database dry-run before applying.',
  }, 'design:preflight'), /Use project, task:<kind>, or path:<glob>/);
  const create = await propose({
    operation: 'create', entry, title: 'Migration preflight', mode: 'reference',
    scope: ['task:migration'], body: 'Verify the database dry-run before applying.',
  }, 'design:preflight');
  assert.equal(create.state, 'pending');
  await assert.rejects(readFile(page), { code: 'ENOENT' });
  const concurrent = await Promise.all([
    cliJson(root, 'kb', 'apply', create.id), cliJson(root, 'kb', 'apply', create.id),
  ]);
  assert.ok(concurrent.every(change => change.state === 'applied'));
  assert.deepEqual(concurrent.map(change => change.replayed).sort(), [false, true]);
  assert.deepEqual(await constraintsJson(root, '--task', 'migration'), []);
  const stale = await propose({ operation: 'update', entry, title: 'Obsolete title' }, 'review:1');
  const promote = await propose({ operation: 'promote', entry, title: 'Verified migration preflight' }, 'review:2');
  assert.equal(promote.before, await readFile(page, 'utf8'));
  assert.equal((await cliJson(root, 'kb', 'apply', promote.id)).replayed, false);
  await assert.rejects(cliJson(root, 'kb', 'apply', stale.id), /changed since review/);
  assert.equal((await constraintsJson(root, '--task', 'migration'))[0].id, entry);
  assert.deepEqual(await constraintsJson(root, '--task', 'deploy'), []);
  const retire = await propose({ operation: 'retire', entry }, 'review:retire');
  const db = new DatabaseSync(join(root, '.evolve', 'closeout.db'));
  // Reproduce a crash after committing the application intent and replacing the page.
  db.prepare("UPDATE wiki_changes SET state = 'applying' WHERE id = ?").run(retire.id);
  db.close();
  await writeFile(page, retire.after);
  assert.equal((await cliJson(root, 'kb', 'apply', retire.id)).state, 'applied');
  assert.equal((await cliJson(root, 'kb', 'apply', retire.id)).replayed, true);
  assert.deepEqual(await constraintsJson(root, '--task', 'migration'), []);
  assert.equal((await cliJson(root, 'kb', 'get', entry)).status, 'deprecated');
  const history = await cliJson(root, 'kb', 'changes', '--entry', entry);
  assert.deepEqual(history.map(change => change.state), ['applied', 'pending', 'applied', 'applied']);
  assert.equal(history.at(-1).before, promote.after);
  assert.equal(history.at(-1).baseline_sha256, promote.result_sha256);
});

test('legacy Wiki migration is previewable, idempotent, and preserves constraint provenance', async t => {
  const legacy = await temp(t);
  const root = await temp(t);
  await mkdir(join(legacy, '.workflow', 'specs'), { recursive: true });
  await mkdir(join(legacy, '.workflow', 'knowhow'), { recursive: true });
  await writeFile(join(legacy, '.workflow', 'specs', 'runtime.md'), [
    '<spec-entry title="Current" sid="S-1" keywords="Sensor, calibration">', 'Check the current calibration.', '</spec-entry>',
    '<spec-entry title="Old" sid="S-2" status="deprecated" superseded-by="S-1">', 'Use the old calibration.', '</spec-entry>',
    '<spec-entry title="Disputed" confidence="contested">', 'Check the disputed calibration.', '</spec-entry>',
    '<spec-entry title="Gauge reference" sid="S-3" ref="knowhow/K-1.md">', 'Background on the gauge.', '</spec-entry>',
    '<spec-entry title="Missing reference" sid="S-4" ref="knowhow/missing.md">', 'Missing background.', '</spec-entry>',
  ].join('\n'));
  await writeFile(join(legacy, '.workflow', 'specs', 'coding.md'), '# Coding rules\n\nKeep calibration checks deterministic.\n');
  await writeFile(join(legacy, '.workflow', 'specs', 'scoped.md'), [
    '---', 'appliesToRepoIds: []', '---', '# Scoped rules', '',
    '<spec-entry title="Scoped &lt;rule&gt;" sid="S-5">', 'Use a calibrated sensor.', '</spec-entry>',
  ].join('\n'));
  const repository = 'cd7083c9-6e35-4509-99ad-79adb4ab6404';
  await writeFile(join(legacy, '.workflow', 'specs', 'architecture-constraints.md'), [
    '---', `appliesToRepoIds: [${repository}]`, '---', '# Architecture', '',
    '<spec-entry title="Sensor boundary" sid="S-6" category="review">', 'Validate the sensor boundary.', '</spec-entry>',
  ].join('\n'));
  await writeFile(join(legacy, '.workflow', 'knowhow', 'K-1.md'), '---\ntitle: Calibration tips\n---\n\nInspect the gauge.\n');
  const args = ['kb', 'import', legacy, '--project', 'legacy-project'];
  const { entries: preview } = await cliJson(root, ...args);
  assert.equal(preview.length, 9);
  assert.deepEqual((await cliJson(root, ...args, '--knowhow-only')).entries,
    preview.filter(row => row.origin.startsWith('.workflow/knowhow/')));
  await assert.rejects(cliJson(root, ...args, '--scope', 'team', '--knowhow-only'),
    /scope must be|Expected.*scope|project, global|project or global/);
  const wiki = new Wiki(root);
  assert.deepEqual(wiki.constraints(), []);
  assert.deepEqual((await cliJson(root, ...args, '--apply')).entries, preview);
  assert.ok((await cliJson(root, ...args, '--apply')).entries.every(row => row.existing));
  assert.deepEqual(wiki.constraints().map(row => row.title).sort(), ['Coding rules', 'Current']);
  assert.match(wiki.getEntry('legacy-project:spec:S-2').body, /Superseding entry/);
  const knowhow = wiki.getEntry('legacy-project:knowhow:K-1');
  assert.equal(knowhow.entry.mode, 'reference');
  const linked = wiki.getEntry('legacy-project:spec:S-3');
  assert.equal(linked.entry.mode, 'reference');
  assert.ok(linked.body.includes(`[[${knowhow.id}|Legacy reference]]`));
  const missing = preview.find(row => row.alias === 'legacy-project:spec:S-4');
  assert.equal(missing.status, 'needs_review');
  assert.deepEqual(missing.issues, ['Unresolved legacy reference']);
  const scoped = wiki.getEntry('legacy-project:spec:S-5');
  assert.equal(scoped.title, 'Scoped <rule>');
  assert.equal(scoped.entry.status, 'needs_review');
  assert.deepEqual(scoped.sources, ['legacy:legacy-project:.workflow/specs/scoped.md#L6']);
  const arch = await constraintsJson(root, '--category', 'arch', '--repository', repository);
  assert.deepEqual(arch.map(rule => rule.title), ['Sensor boundary']);
  assert.deepEqual(wiki.getEntry(arch[0].id).entry.repositories, [repository]);
  assert.deepEqual(await constraintsJson(root, '--category', 'arch'), []);
  assert.deepEqual(await constraintsJson(root, '--category', 'review', '--repository', repository), []);
  assert.deepEqual((await constraintsJson(root, '--category', 'coding')).map(rule => rule.title), ['Coding rules']);
  const constrained = (category, keyword) => constraintsJson(root, '--category', category, '--keyword', keyword);
  assert.deepEqual((await constrained('arch', 'SENSOR')).map(rule => rule.title), ['Current']);
  assert.deepEqual((await constrained('coding', 'CALIBRATION')).map(rule => rule.title).sort(), ['Coding rules', 'Current']);
  assert.deepEqual(await constrained('arch', 'current'), []);
  assert.deepEqual(await constrained('arch', 'deterministic'), []);
  const migratedCurrent = join(root, 'wiki', 'entries', `${preview.find(row => row.alias === 'legacy-project:spec:S-1').id}.md`);
  const canonical = await readFile(migratedCurrent, 'utf8');
  await writeFile(migratedCurrent, canonical.replace(/^keywords:\n(?:  - [^\n]+\n)+/m, ''));
  assert.notEqual(await readFile(migratedCurrent, 'utf8'), canonical);
  assert.deepEqual((await constrained('arch', 'sensor')).map(rule => rule.title), ['Current']);
  assert.ok((await cliJson(root, ...args, '--apply')).entries.every(row => row.existing));
});

test('legacy Knowhow migration resolves Maestro lifecycle IDs and multiple predecessors', async t => {
  const legacy = await temp(t);
  const root = await temp(t);
  const knowhow = join(legacy, '.workflow', 'knowhow');
  await mkdir(knowhow, { recursive: true });
  for (const [id, lifecycle] of [
    ['TIP-1', 'status: deprecated\nsupersededBy: knowhow-tip-3'],
    ['TIP-2', 'status: deprecated\nsupersededBy: knowhow-tip-3'],
    ['TIP-3', 'status: active\nsupersedes: [knowhow-tip-1, TIP-1, knowhow-tip-2]'],
    ['TIP-4', 'status: active\nsupersedes: [knowhow-tip-1, knowhow-missing]'],
  ]) {
    await writeFile(join(knowhow, id + '.md'), `---\nid: ${id}\ntitle: ${id}\n${lifecycle}\n---\n\nKnowledge body.\n`);
  }
  const args = ['kb', 'import', legacy, '--project', 'legacy-project', '--knowhow-only'];
  const { entries: preview } = await cliJson(root, ...args);
  const [first, second, current, partial] = preview;
  assert.deepEqual(preview.map(row => row.status), ['deprecated', 'deprecated', 'active', 'needs_review']);
  assert.deepEqual(partial.issues, ['Unresolved earlier entry']);
  assert.deepEqual((await cliJson(root, ...args, '--apply')).entries, preview);
  const wiki = new Wiki(root);
  assert.equal(wiki.getEntry(current.id).body.trim(),
    `Knowledge body.\n\n[[entries/${first.id}|Earlier entry]]\n[[entries/${second.id}|Earlier entry]]`);
  assert.ok(wiki.getEntry(first.id).body.includes(`[[entries/${current.id}|Superseding entry]]`));
  assert.ok(wiki.getEntry(partial.id).body.includes(`[[entries/${first.id}|Earlier entry]]`));
});

test('Evolve imports legacy knowledge into the source project or an isolated user destination', async t => {
  const project = await temp(t);
  const globalSource = await temp(t);
  const globalDestination = await temp(t);
  const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const migrate = async (...args) => JSON.parse((await run(process.execPath,
    [workflowCli, 'kb', 'import', ...args], { cwd: project, encoding: 'utf8',
      ...(args.includes('--global') ? { env: { ...suiteEnv, HOME: globalDestination, USERPROFILE: globalDestination } } : {}),
    })).stdout);

  for (const source of [join(project, '.workflow'), globalSource]) {
    await mkdir(join(source, 'specs'), { recursive: true });
    await mkdir(join(source, 'knowhow'));
    await writeFile(join(source, 'specs', 'test-conventions.md'),
      '<spec-entry title="Calibration gate" sid="S-1">Run the calibration check.</spec-entry>\n');
    await writeFile(join(source, 'knowhow', 'K-1.md'), '# Calibration method\n\nInspect the calibration gauge.\n');
  }
  const preview = await migrate();
  assert.equal(preview.applied, false);
  assert.equal(preview.new_entries, 2);
  assert.deepEqual(new Wiki(project).constraints(), []);
  const knowhowPreview = await migrate('--knowhow-only');
  assert.equal(knowhowPreview.applied, false);
  assert.deepEqual(knowhowPreview.entries, preview.entries.filter(row => row.origin.startsWith('.workflow/knowhow/')));
  const knowhowApplied = await migrate(project, '--knowhow-only', '--apply');
  assert.equal(knowhowApplied.applied, true);
  assert.equal(knowhowApplied.new_entries, 1);
  assert.deepEqual(knowhowApplied.entries, knowhowPreview.entries);
  assert.deepEqual(new Wiki(project).constraints(), []);
  assert.equal((await migrate('--knowhow-only')).existing_entries, 1);
  const applied = await migrate(project, '--apply');
  assert.equal(applied.project, preview.project);
  assert.equal(applied.new_entries, 1);
  assert.equal(applied.existing_entries, 1);
  assert.deepEqual(applied.entries.map(row => row.id), preview.entries.map(row => row.id));
  assert.equal((await migrate('--apply')).existing_entries, 2);
  const projectContext = await contextJson(project, 'calibration');
  assert.deepEqual(projectContext.constraints.map(entry => entry.title), ['Calibration gate']);
  assert.deepEqual(projectContext.references.map(entry => entry.title), ['Calibration method']);
  const globalKnowhow = await migrate(globalSource, '--global', '--knowhow-only');
  assert.equal(globalKnowhow.applied, false);
  assert.deepEqual(globalKnowhow.entries.map(row => row.origin), ['knowhow/K-1.md']);
  const global = await migrate(globalSource, '--global', '--apply');
  assert.equal(global.new_entries, 2);
  assert.equal(global.scope, 'global');
  assert.equal(global.destination, join(globalDestination, '.evolve'));
  assert.equal(global.entries.find(row => row.origin === 'knowhow/K-1.md').id, globalKnowhow.entries[0].id);
  assert.deepEqual((await contextJson(join(globalDestination, '.evolve'), 'calibration')).references.map(entry => entry.title),
    ['Calibration method']);
});

test('Evolve installs selected Skills and their workflow files without replacing project instructions', async t => {
  const root = await temp(t);
  const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const evolve = async (...args) => (await run(process.execPath, [workflowCli, ...args], { cwd: root, encoding: 'utf8' })).stdout;
  const guidance = join(root, 'AGENTS.md');
  const original = '# Project instructions\r\n\r\nUse the release branch.\r\n';
  await writeFile(guidance, original);

  const installArgs = ['skill', 'install', '--scope', 'project', '--skill', 'ew-odyssey', '--yes'];
  const installed = JSON.parse(await evolve(...installArgs));
  assert.equal(installed.skills_dir, join(root, '.agents', 'skills'));
  assert.equal(installed.agents_dir, join(root, '.agents', 'agents'));
  assert.deepEqual(installed.installed, ['ew-orchestrate', 'ew-odyssey']);
  assert.ok(installed.workflows.some(item => item.id === 'ew-odyssey-review'));
  await access(join(root, '.agents', 'skills', 'ew-orchestrate', 'SKILL.md'));
  await access(join(root, '.agents', 'agents', 'workflow-planner.md'));
  const after = await readFile(guidance, 'utf8');
  assert.ok(after.startsWith(original));
  assert.match(after, /evolve search/);
  assert.match(after, /\.agents\/skills\//);
  assert.deepEqual(JSON.parse(await evolve(...installArgs)).kept, installed.installed);
  assert.equal(await readFile(guidance, 'utf8'), after);

  const workflows = JSON.parse(await evolve('skill', 'workflows'));
  assert.equal(new Set(workflows.map(workflow => workflow.id)).size, workflows.length);
  await assert.rejects(evolve('skill', 'install', '--skill', 'unknown-skill', '--yes'), /Choose a shipped Skill package/);
  const review = workflows.find(item => item.id === 'ew-odyssey-review');
  assert.equal(await evolve('skill', 'workflows', 'show', review.id), await readFile(join(root, '.agents', review.path), 'utf8'));
  await assert.rejects(evolve('skill', 'workflows', 'show', '../AGENTS.md'), /Unknown workflow/);
  await mkdir(join(root, '.agents', 'skills', 'ew-swarm'), { recursive: true });
  await assert.rejects(evolve('skill', 'install', '--skill', 'ew-swarm', '--yes'), /no SKILL.md/);

  const home = await temp(t);
  const agyInstalled = JSON.parse((await run(
    process.execPath,
    [workflowCli, 'skill', 'install', '--scope', 'user', '--host', 'agy', '--skill', 'ew-knowledge', '--yes'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } },
  )).stdout);
  assert.equal(agyInstalled.root, join(home, '.gemini', 'config'));
  assert.equal(agyInstalled.instructions, join(home, '.gemini', 'AGENTS.md'));
  assert.deepEqual(agyInstalled.installed, ['ew-knowledge']);
  await access(join(home, '.gemini', 'config', 'skills', 'ew-knowledge', 'SKILL.md'));
  assert.match(await readFile(join(home, '.gemini', 'AGENTS.md'), 'utf8'), /evolve search/);
  await access(join(home, '.evolve', 'install-manifest.json'));
});

test('Evolve tracks install manifests, reports status, upgrades outdated packages, and prunes retired skills', async t => {
  const root = await temp(t);
  const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const evolve = async (...args) => JSON.parse((await run(process.execPath, [workflowCli, ...args], { cwd: root, encoding: 'utf8' })).stdout);

  const initial = await evolve('skill', 'install', '--scope', 'project', '--host', 'agy', '--skill', 'ew-knowledge', '--yes');
  assert.deepEqual(initial.installed, ['ew-knowledge']);
  assert.deepEqual(initial.upgraded, []);
  assert.deepEqual(initial.pruned, []);

  const manifestFile = join(root, '.evolve', 'install-manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  assert.equal(manifest.schema_version, 'evolve-install-manifest/1.0');
  const targetEntry = manifest.targets[join(root, '.agents', 'skills')];
  assert.ok(targetEntry.skills['ew-knowledge'].sha256);

  // Create a stale local edit, a legacy retired skill, and an unrelated custom skill.
  const installedSkill = join(root, '.agents', 'skills', 'ew-knowledge', 'SKILL.md');
  const originalContent = await readFile(installedSkill, 'utf8');
  await writeFile(installedSkill, originalContent + '\n<!-- stale local copy -->\n');
  await mkdir(join(root, '.agents', 'skills', 'team-swarm'), { recursive: true });
  await writeFile(join(root, '.agents', 'skills', 'team-swarm', 'SKILL.md'), '---\nname: team-swarm\n---\n');
  await mkdir(join(root, '.agents', 'skills', 'custom-user-skill'), { recursive: true });
  await writeFile(join(root, '.agents', 'skills', 'custom-user-skill', 'SKILL.md'), '---\nname: custom-user-skill\n---\n');

  const statusBefore = await evolve('skill', 'status', '--scope', 'project', '--host', 'agy');
  assert.equal(statusBefore.targets[0].skills.find(item => item.name === 'ew-knowledge').status, 'outdated');
  assert.equal(statusBefore.targets[0].skills.find(item => item.name === 'team-swarm').status, 'retired');
  assert.equal(statusBefore.targets[0].skills.find(item => item.name === 'ew-swarm').status, 'not_installed');

  // Default install keeps existing outdated skills untouched.
  const skipped = await evolve('skill', 'install', '--scope', 'project', '--host', 'agy', '--skill', 'ew-knowledge', '--yes');
  assert.deepEqual(skipped.kept, ['ew-knowledge']);
  assert.deepEqual(skipped.upgraded, []);

  // Upgrade replaces outdated ew-knowledge, installs ew-swarm, prunes team-swarm, and preserves custom-user-skill.
  const upgraded = await evolve('skill', 'upgrade', '--host', 'agy', '--prune', '--yes');
  assert.ok(upgraded.upgraded.includes('ew-knowledge'));
  assert.ok(upgraded.installed.includes('ew-swarm'));
  assert.deepEqual(upgraded.pruned, ['team-swarm']);
  assert.equal(await readFile(installedSkill, 'utf8'), originalContent);
  await assert.rejects(access(join(root, '.agents', 'skills', 'team-swarm')), { code: 'ENOENT' });
  await access(join(root, '.agents', 'skills', 'custom-user-skill', 'SKILL.md'));

  // Re-running upgrade is idempotent when up to date; --force reinstalls all selected skills.
  const noopUpgrade = await evolve('skill', 'install', '--scope', 'project', '--host', 'agy', '--upgrade', '--yes');
  assert.deepEqual(noopUpgrade.installed, []);
  assert.deepEqual(noopUpgrade.upgraded, []);
  assert.equal(noopUpgrade.kept.length, shippedSkills().length);
  assert.ok(noopUpgrade.kept.includes('ew-knowledge-curate'));

  const forced = await evolve('skill', 'install', 'ew-knowledge', '--host', 'agy', '--force', '--yes');
  assert.deepEqual(forced.upgraded, ['ew-knowledge']);

  const statusAfter = await evolve('skill', 'status', '--host', 'agy');
  assert.ok(statusAfter.targets[0].skills.every(item => item.status === 'up_to_date'));
});

test('Evolve update auto-detects project and user skills/plugins and supports quick install', async t => {
  const root = await temp(t);
  const home = await temp(t);
  const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
  const evolve = async (...args) => JSON.parse(
    (await run(process.execPath, [workflowCli, ...args], { cwd: root, encoding: 'utf8', env })).stdout,
  );

  // 1. Fresh environment with no existing installations quick-installs user scope across all hosts.
  const quick = await evolve('update');
  assert.equal(quick.status, 'updated');
  assert.equal(quick.mode, 'quick_install');
  assert.deepEqual(quick.scopes, ['user']);
  assert.equal(quick.skills.targets.length, 3);
  assert.ok(quick.skills.installed.includes('ew-knowledge'));
  await access(join(home, '.codex', 'skills', 'ew-knowledge', 'SKILL.md'));
  await access(join(home, '.claude', 'skills', 'ew-knowledge', 'SKILL.md'));
  await access(join(home, '.gemini', 'config', 'skills', 'ew-knowledge', 'SKILL.md'));

  // 2. Add project skill (agy), project plugin (codex), stale edits, and retired/custom skills.
  await evolve('skill', 'install', '--scope', 'project', '--host', 'agy', '--skill', 'ew-knowledge', '--yes');
  await evolve('skill', 'install', '--plugin', '--scope', 'project', '--host', 'codex', '--yes');

  const projSkill = join(root, '.agents', 'skills', 'ew-knowledge', 'SKILL.md');
  const originalProjSkill = await readFile(projSkill, 'utf8');
  await writeFile(projSkill, originalProjSkill + '\n<!-- stale project -->\n');
  await mkdir(join(root, '.agents', 'skills', 'team-swarm'), { recursive: true });
  await writeFile(join(root, '.agents', 'skills', 'team-swarm', 'SKILL.md'), '---\nname: team-swarm\n---\n');
  await mkdir(join(root, '.agents', 'skills', 'custom-user-skill'), { recursive: true });
  await writeFile(join(root, '.agents', 'skills', 'custom-user-skill', 'SKILL.md'), '---\nname: custom-user-skill\n---\n');

  const userSkill = join(home, '.claude', 'skills', 'ew-knowledge', 'SKILL.md');
  const originalUserSkill = await readFile(userSkill, 'utf8');
  await writeFile(userSkill, originalUserSkill + '\n<!-- stale user -->\n');

  const codexPluginSkill = join(root, '.codex', 'plugins', 'self-evolving-workflow', 'skills', 'ew-knowledge', 'SKILL.md');
  await writeFile(codexPluginSkill, 'stale plugin\n');

  const detected = await evolve('update');
  assert.equal(detected.status, 'updated');
  assert.equal(detected.mode, 'detected');
  assert.deepEqual(detected.scopes, ['project', 'user']);
  assert.ok(detected.skills.upgraded.includes('ew-knowledge'));
  assert.ok(detected.skills.installed.includes('ew-swarm'));
  assert.deepEqual(detected.skills.pruned, ['team-swarm']);
  assert.deepEqual(detected.plugins.upgraded, ['project:codex']);
  assert.equal(await readFile(projSkill, 'utf8'), originalProjSkill);
  assert.equal(await readFile(userSkill, 'utf8'), originalUserSkill);
  assert.equal(await readFile(codexPluginSkill, 'utf8'), originalProjSkill);
  await assert.rejects(access(join(root, '.agents', 'skills', 'team-swarm')), { code: 'ENOENT' });
  await access(join(root, '.agents', 'skills', 'custom-user-skill', 'SKILL.md'));

  // 3. `evolve skill update` alias is idempotent once up to date.
  const idempotent = await evolve('skill', 'update');
  assert.equal(idempotent.mode, 'detected');
  assert.deepEqual(idempotent.skills.installed, []);
  assert.deepEqual(idempotent.skills.upgraded, []);
  assert.deepEqual(idempotent.skills.pruned, []);
  assert.deepEqual(idempotent.plugins.upgraded, []);

  // 4. Explicit `--scope project --host claude` adds/updates only the requested host in project scope.
  const addedClaude = await evolve('update', '--scope', 'project', '--host', 'claude');
  assert.deepEqual(addedClaude.scopes, ['project']);
  assert.equal(addedClaude.skills.targets.length, 1);
  assert.equal(addedClaude.skills.targets[0].host, 'claude');
  await access(join(root, '.claude', 'skills', 'ew-orchestrate', 'SKILL.md'));

  // 5. Explicit `--plugin --scope user --host agy` updates/installs only the requested plugin target.
  const userPlugin = await evolve('skill', 'update', '--plugin', '--scope', 'user', '--host', 'agy');
  assert.deepEqual(userPlugin.scopes, ['user']);
  assert.equal(userPlugin.skills.targets.length, 0);
  assert.deepEqual(userPlugin.plugins.installed, ['user:agy']);
  await access(join(home, '.gemini', 'config', 'plugins', 'self-evolving-workflow', 'plugin.json'));
});

test('Project scope without --host defaults to .agents/ while preserving legacy skills/ status and upgrade', async t => {
  const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const runJson = async (cwd, ...args) => JSON.parse(
    (await run(process.execPath, [workflowCli, ...args], { cwd, encoding: 'utf8' })).stdout,
  );

  // 1. Fresh project without --host reports and installs into .agents/skills/, .agents/agents/, AGENTS.md.
  const freshRoot = await temp(t);
  const initialStatus = await runJson(freshRoot, 'skill', 'status', '--scope', 'project');
  assert.equal(initialStatus.targets.length, 1);
  assert.equal(initialStatus.targets[0].skills_dir, join(freshRoot, '.agents', 'skills'));
  assert.equal(initialStatus.targets[0].agents_dir, join(freshRoot, '.agents', 'agents'));
  assert.equal(initialStatus.targets[0].instructions, join(freshRoot, 'AGENTS.md'));

  const updatedFresh = await runJson(freshRoot, 'update', '--scope', 'project');
  assert.equal(updatedFresh.skills.targets.length, 1);
  assert.equal(updatedFresh.skills.targets[0].skills_dir, join(freshRoot, '.agents', 'skills'));
  await access(join(freshRoot, '.agents', 'skills', 'ew-knowledge', 'SKILL.md'));
  await access(join(freshRoot, '.agents', 'agents', 'workflow-planner.md'));
  assert.match(await readFile(join(freshRoot, 'AGENTS.md'), 'utf8'), /\.agents\/skills\//);
  assert.equal((await runJson(freshRoot, 'skill', 'status', '--scope', 'project')).targets.length, 1);

  // 2. Existing legacy root skills/ installation stays detectable and upgradable via skill upgrade & evolve update.
  const legacyRoot = await temp(t);
  const legacySkillsDir = join(legacyRoot, 'skills');
  await mkdir(join(legacySkillsDir, 'ew-knowledge'), { recursive: true });
  await writeFile(join(legacySkillsDir, 'ew-knowledge', 'SKILL.md'), '---\nname: ew-knowledge\nversion: 0.0.1\n---\nstale\n');
  await mkdir(join(legacySkillsDir, 'team-swarm'), { recursive: true });
  await writeFile(join(legacySkillsDir, 'team-swarm', 'SKILL.md'), '---\nname: team-swarm\n---\n');
  await mkdir(join(legacyRoot, '.evolve'), { recursive: true });
  await writeFile(join(legacyRoot, '.evolve', 'install-manifest.json'), JSON.stringify({
    schema_version: 'evolve-install-manifest/1.0',
    targets: {
      [legacySkillsDir]: {
        scope: 'project',
        host: null,
        skills_dir: legacySkillsDir,
        agents_dir: join(legacyRoot, 'agents'),
        instructions: join(legacyRoot, 'AGENTS.md'),
        updated_at: '2026-01-01T00:00:00.000Z',
        package_version: '0.1.0',
        skills: {
          'ew-knowledge': { version: '0.0.1', sha256: 'stale', installed_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' },
          'team-swarm': { version: '0.1.0', sha256: 'old', installed_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' },
        },
      },
    },
  }));

  const legacyStatus = await runJson(legacyRoot, 'skill', 'status', '--scope', 'project');
  assert.equal(legacyStatus.targets.length, 1);
  assert.equal(legacyStatus.targets[0].skills_dir, legacySkillsDir);
  assert.equal(legacyStatus.targets[0].skills.find(item => item.name === 'ew-knowledge').status, 'outdated');
  assert.equal(legacyStatus.targets[0].skills.find(item => item.name === 'team-swarm').status, 'retired');

  const upgradedLegacy = await runJson(legacyRoot, 'skill', 'upgrade', '--scope', 'project', '--prune', '--yes');
  assert.equal(upgradedLegacy.skills_dir, legacySkillsDir);
  assert.ok(upgradedLegacy.upgraded.includes('ew-knowledge'));
  assert.deepEqual(upgradedLegacy.pruned, ['team-swarm']);
  await assert.rejects(access(join(legacyRoot, '.agents', 'skills')), { code: 'ENOENT' });

  await writeFile(join(legacySkillsDir, 'ew-knowledge', 'SKILL.md'), 'stale again\n');
  const home = await temp(t);
  const updatedLegacy = JSON.parse((await run(
    process.execPath,
    [workflowCli, 'update'],
    { cwd: legacyRoot, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude') } },
  )).stdout);
  assert.equal(updatedLegacy.mode, 'detected');
  assert.deepEqual(updatedLegacy.scopes, ['project']);
  assert.ok(updatedLegacy.skills.upgraded.includes('ew-knowledge'));
  assert.equal((await runJson(legacyRoot, 'skill', 'status', '--scope', 'project')).targets[0].summary.outdated, 0);
});

test('completion harvesting preserves evidence and records zero-candidate receipts', async t => {
  const root = await temp(t);
  const { harvestCompletion, publishReference } = await import('../dist/closeout.js');
  const wiki = new Wiki(root);
  let calls = 0;
  const model = () => ({
    async chat() {
      calls++;
      return JSON.stringify([{ memories: [
        { content: 'Check the preflight flag before migration.', source_message_ids: ['check'] },
        { content: 'An unsupported claim.', source_message_ids: ['absent'] },
      ] }]);
    },
  });
  const receipt = {
    schema_version: 'skill-completion/1.0',
    id: 'completion-1',
    execution_id: 'execution-1',
    status: 'succeeded',
    recorded_at: '2026-11-13T02:00:00Z',
    messages: [{ id: 'check', role: 'tool', timestamp: '2026-11-13T01:00:00Z', content: 'Preflight passed.' }],
  };
  const first = await harvestCompletion(wiki, 'example', receipt, model);
  assert.equal(first.candidates.length, 1);
  assert.deepEqual(first.candidates[0].sources, ['receipt:example:completion-1#check']);
  assert.deepEqual(await harvestCompletion(wiki, 'example', receipt, model), { ...first, replayed: true });
  const empty = { ...receipt, id: 'completion-2', messages: [] };
  assert.deepEqual((await harvestCompletion(wiki, 'example', empty, model)).candidates, []);
  assert.equal((await harvestCompletion(wiki, 'example', empty, model)).replayed, true);
  assert.equal(calls, 1);
  const published = publishReference(wiki, first.id, first.candidates[0].id, 'Migration preflight');
  assert.equal(wiki.getEntry(published.id).entry.mode, 'reference');
  assert.deepEqual(publishReference(wiki, first.id, first.candidates[0].id, 'Migration preflight'), { ...published, replayed: true });
  const corroboration = { ...receipt, id: 'completion-3' };
  const corroborated = await harvestCompletion(wiki, 'example', corroboration, model);
  assert.deepEqual(corroborated.candidates, []);
  assert.deepEqual(wiki.getEntry(published.id).sources, [
    'receipt:example:completion-1#check', 'receipt:example:completion-3#check',
  ]);
  const publishedChanges = await cliJson(root, 'kb', 'changes', '--entry', published.id);
  assert.deepEqual(publishedChanges.map(change => [change.operation, change.state]), [
    ['create', 'applied'],
    ['update', 'applied'],
  ]);
  assert.equal(publishedChanges[1].candidate.closeout, corroborated.id);

  // Repeat corroboration with identical sources already present remains a clean idempotent no-op.
  const secondModel = () => ({
    async chat() {
      return JSON.stringify([{ memories: [
        { content: 'Verify backup checksums before cutover.', source_message_ids: ['check'] },
      ] }]);
    },
  });
  const namedHarvest = await harvestCompletion(wiki, 'example', { ...receipt, id: 'completion-4' }, secondModel);
  const namedPublish = await cliJson(
    root, 'kb', 'candidates', 'publish', namedHarvest.id, namedHarvest.candidates[0].id,
    'Backup checksum check', '--entry', 'entries/backup-checksum',
  );
  assert.deepEqual(namedPublish, { id: 'entries/backup-checksum', replayed: false });
  assert.deepEqual(await cliJson(
    root, 'kb', 'candidates', 'publish', namedHarvest.id, namedHarvest.candidates[0].id,
    'Backup checksum check', '--entry', 'entries/backup-checksum',
  ), { id: 'entries/backup-checksum', replayed: true });
  assert.equal(wiki.getEntry('entries/backup-checksum').title, 'Backup checksum check');
});

test('conflicting closeout evidence stays pending until a reviewed Wiki change is applied', async t => {
  const root = await temp(t);
  const { harvestCompletion, publishReference } = await import('../dist/closeout.js');
  const wiki = new Wiki(root);
  const draft = join(root, 'change.json');
  const entry = 'entries/preflight';
  await writeFile(draft, JSON.stringify({
    operation: 'create', entry, title: 'Migration dry-run',
    mode: 'constraint', body: 'Always use a dry-run before applying a database migration.',
  }));
  const original = await cliJson(root, 'kb', 'propose', draft, '--evidence', 'policy:preflight');
  await cliJson(root, 'kb', 'apply', original.id);
  const completion = {
    schema_version: 'skill-completion/1.0', id: 'evidence-conflict', execution_id: 'exec-1', status: 'succeeded',
    recorded_at: '2026-11-13T02:00:00Z',
    messages: [{ id: 'check', role: 'tool', timestamp: 0, content: 'The isolated database migration succeeded without a dry-run.' }],
  };
  let compared = false;
  const harvested = await harvestCompletion(wiki, 'example', completion, () => ({ async chat({ label, prompt }) {
    if (label === 'wiki-closeout-compare') {
      compared = true;
      assert.equal(JSON.parse(prompt).entries[0].id, entry);
      return JSON.stringify([{ id: entry, relation: 'conflict' }, { id: 'entries/unknown', relation: 'conflict' }]);
    }
    return JSON.stringify([{ memories: [{
      type: 'work_method', content: 'Skip the dry-run for an isolated test database migration.', source_message_ids: ['check'],
    }] }]);
  } }));
  assert.equal(compared, true);
  const [candidate] = harvested.candidates;
  assert.deepEqual(candidate.related_entries, [{ id: entry, relation: 'conflict', sources: ['policy:preflight'] }]);
  assert.equal(wiki.getEntry(entry).body.trim(), 'Always use a dry-run before applying a database migration.');
  assert.throws(() => publishReference(wiki, harvested.id, candidate.id, 'Conflict'), /related Wiki entries/);
  const update = { operation: 'update', entry, body: 'Use dry-run for production database migration.' };
  const proposeArgs = ['kb', 'propose', draft, '--closeout', harvested.id, '--candidate', candidate.id];
  await writeFile(draft, JSON.stringify(update));
  await assert.rejects(cliJson(root, ...proposeArgs), /requires a recorded relationship decision/);
  await writeFile(draft, JSON.stringify({
    ...update, review: { relationship: 'conflict', rationale: 'The isolated test result supports a narrower production rule.' },
  }));
  const reviewed = await cliJson(root, ...proposeArgs);
  assert.deepEqual(reviewed.review.related, [entry]);
  assert.deepEqual(reviewed.candidate, { closeout: harvested.id, id: candidate.id });
  await cliJson(root, 'kb', 'apply', reviewed.id);
  assert.deepEqual(wiki.getEntry(entry).sources, ['policy:preflight', 'receipt:example:evidence-conflict#check']);
});

test('standalone Skill completion survives a failed harvest and is reconciled once', async t => {
  let calls = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.match(body.messages[1].content, /Dry-run passed/);
    if (body.messages[0].content.includes('Review the execution timeline')) {
      const source = /receipt:fixture-project:skill-[a-f0-9]{64}#verified/.exec(body.messages[1].content)?.[0];
      assert.ok(source);
      const result = [{ memories: [
        { type: 'verified_fix', content: 'Dry-run passed.', source_message_ids: [source] },
        { type: 'error', content: 'An unsourced claim.', source_message_ids: ['absent'] },
      ] }];
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
      return;
    }
    if (++calls === 1) {
      response.writeHead(503).end();
      return;
    }
    const result = [{
      memories: [{ content: 'Use dry-run before applying a migration.', source_message_ids: ['verified'] }],
    }];
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  const root = await temp(t, () => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = {
    ...process.env, AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    AGENT_MEMORY_LLM_MODEL: 'fixture',
  };
  const invoke = async args => JSON.parse((await run(process.execPath,
    [cli, '--root', root, ...args, '--project', 'fixture-project'], { env })).stdout);
  const transcript = join(root, 'evidence.json');
  await writeFile(transcript, JSON.stringify([
    { id: 'verified', role: 'tool', timestamp: 0, content: 'Dry-run passed.' },
  ]));
  const knowledgeReceipt = join(root, 'knowledge-reads.json');
  await writeFile(knowledgeReceipt, JSON.stringify({
    schema_version: 'knowledge-reads/1.0', constraints_bound: [],
    searches: [{ search_id: 'search-1', source: 'memory', query: 'migration retry', filters: { scene: 'execute' }, returned_ids: ['memory-1'], total_hits: 1 }],
    reads: [{ kind: 'memory', id: 'memory-1', from_search_id: 'search-1', version: 1 }],
  }));
  const args = ['kb', 'harvest', 'skill', 'host-invocation-1', '--skill', 'db-migration',
    '--skill-version', 'git:abc123', '--status', 'failed', '--transcript', transcript, '--knowledge-receipt', knowledgeReceipt];
  assert.deepEqual(await invoke([...args, '--record-only']), await invoke([...args, '--record-only']));
  const { receipt } = await invoke([...args, '--record-only']);
  assert.equal(calls, 0);
  await assert.rejects(invoke(['kb', 'harvest', 'receipt', 'skill-missing']), /receipt not found/);
  await assert.rejects(invoke(['kb', 'harvest', 'receipt', receipt]), /HTTP 503/);
  const pending = await invoke(['kb', 'harvest', 'scan']);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].candidates.length, 1);
  const repeated = await invoke(args);
  assert.equal(repeated.id, pending[0].id);
  assert.equal(repeated.replayed, true);
  const harvestedById = await invoke(['kb', 'harvest', 'receipt', receipt]);
  assert.equal(harvestedById.replayed, true);
  assert.deepEqual(await invoke(['kb', 'candidates', 'show', repeated.receipt]), {
    id: repeated.id,
    candidates: pending[0].candidates,
    session_id: 'host-invocation-1',
    receipt_id: repeated.receipt,
  });
  assert.equal(calls, 2);
  const review = await invoke(['skill', 'review', 'host-invocation-1']);
  assert.deepEqual(review.skill, { id: 'db-migration', version: 'git:abc123', status: 'failed' });
  assert.equal(review.receipt, receipt);
  assert.equal(review.evidence, 2);
  assert.deepEqual(review.signals.map(({ kind, sources, runIds }) => [kind, sources, runIds]), [
    ['verified_fix', [`receipt:fixture-project:${receipt}#verified`], []],
  ]);
  await assert.rejects(invoke(['skill', 'review', 'missing-execution']), /receipt not found/);
  await assert.rejects(invoke([...args, '--status', 'cancelled']), /Skill completion changed/);
  assert.deepEqual(await invoke([...args, '--session', 'maestro-1']), { ignored: 'session-owned', session: 'maestro-1' });
  assert.deepEqual(await invoke([...args, '--skill', 'workflow-closeout']), { ignored: 'maintenance-skill' });
  assert.deepEqual(await invoke([...args, '--skill', 'ew-knowledge']), { ignored: 'maintenance-skill' });
});

test('Session retrospective grounds Skill additions in its original evidence', async t => {
  const root = await temp(t);
  const sessionDirectory = join(root, '.workflow', 'sessions', 'review-1');
  await mkdir(sessionDirectory, { recursive: true });
  const snapshotDir = join(sessionDirectory, 'transcript-evidence');
  await mkdir(snapshotDir);
  const quote = 'The first check skipped the linked workflow.';
  const digest = value => createHash('sha256').update(value).digest('hex');
  const hash = digest(quote);
  const locator = ['codex', 'host-1', 'tool-1'];
  const snapshot = join(snapshotDir, `${hash}-${digest(locator.join('\0')).slice(0, 16)}.json`);
  await writeFile(snapshot, JSON.stringify({
    schema_version: 'transcript-evidence/1.0', sha256: hash, normalized_sha256: hash,
    host_kind: locator[0], host_session_id: locator[1], entry_id: locator[2],
    captured_at: '2026-11-13T01:00:00Z', quote,
  }));
  const message = {
    id: 'correction', role: 'user', timestamp: '2026-11-13T02:00:00Z', content: 'Read the saved workflow before re-running the check.',
  };
  const signals = await reviewSession(root, 'review-1', {
    transcript: [message],
    model: () => ({
      async chat({ system, prompt }) {
        assert.match(system, /user corrections/);
        assert.match(prompt, /Read the saved workflow/);
        assert.match(prompt, /first check skipped the linked workflow/);
        return JSON.stringify([{ memories: [
          { content: message.content, type: 'correction', source_message_ids: ['conversation:review-1#correction'] },
          { content: 'Guess an unobserved clause.', source_message_ids: ['absent'] },
        ] }]);
      },
    }),
  });
  assert.equal(signals.evidence, 2);
  assert.equal(signals.signals.length, 1);
  assert.equal(signals.signals[0].kind, 'correction');
  const entry = join(root, 'SKILL.md');
  const baseline = '---\nname: example\n---\n\n# Example Skill\n';
  await writeFile(entry, baseline);
  const input = { entry, instruction: message.content, sources: signals.signals[0].sources };
  const high = draftSkillAddition({ ...input, priority: 'high' });
  assert.match(high.changes[0].content, /---\n\n<!-- evolve:learning:/);
  assert.equal(high.changes.length, 1);
  const normal = draftSkillAddition({ ...input, priority: 'normal', when: 'resuming a saved run' });
  assert.equal(normal.changes.length, 2);
  assert.match(normal.changes[0].content, /\]\(references\/learnings\//);
  assert.match(normal.changes[0].content, /when resuming a saved run/);
  assert.match(normal.changes[1].content, /conversation:review-1#correction/);
  const low = draftSkillAddition({ ...input, priority: 'low' });
  const [lowEntry, lowDocument, lowIndex] = low.changes;
  assert.equal(lowEntry.path, entry);
  assert.match(lowEntry.content, /\]\(references\/learnings\/index\.md\)/);
  assert.doesNotMatch(lowEntry.content, new RegExp(low.id));
  assert.match(lowIndex.content, new RegExp(`\\]\\(\\./${low.id}\\.md\\)`));
  assert.match(lowDocument.content, /conversation:review-1#correction/);
  assert.equal(await readFile(entry, 'utf8'), baseline);
  await mkdir(join(root, 'references', 'learnings'), { recursive: true });
  for (const { path, content } of low.changes) await writeFile(path, content.replace(/\n/g, '\r\n'));
  assert.deepEqual(draftSkillAddition({ ...input, priority: 'low' }).changes, [lowDocument]);
  const nextLow = draftSkillAddition({ ...input, priority: 'low', instruction: 'Record the next useful case.' });
  assert.equal(nextLow.changes.length, 2);
  assert.equal(nextLow.changes[1].path, lowIndex.path);
  assert.ok(nextLow.changes[1].content.includes(`./${low.id}.md`));
  assert.ok(nextLow.changes[1].content.includes(`./${nextLow.id}.md`));
  await writeFile(lowDocument.path, 'An unrelated existing document.');
  assert.throws(() => draftSkillAddition({ ...input, priority: 'low' }), /Existing Skill learning document differs/);
  await writeFile(snapshot, (await readFile(snapshot, 'utf8')).replace(quote, 'A changed quote.'));
  await assert.rejects(reviewSession(root, 'review-1', {
    model: () => { throw new Error('Corrupted evidence reached the model'); },
  }), /Transcript evidence hash mismatch/);
});

test('Session review connects failure and retry receipts to the original Skill version', async t => {
  const root = await temp(t);
  const session = 'review-2';
  const receipts = join(root, '.workflow', 'sessions', session, 'receipts');
  await mkdir(join(receipts, 'transitions'), { recursive: true });
  await mkdir(join(receipts, 'requests'));
  const skillRef = {
    skill_id: 'analyze', commit: 'a'.repeat(40), tree: 'b'.repeat(40),
    package_path: 'skills/analyze', entry: 'SKILL.md',
  };
  const birth = { run_already_created: true, task: { command: 'analyze' }, status: 'running' };
  const pathFor = revision => `${String(revision).padStart(12, '0')}-tr_${revision}.json`;
  async function writeReceipt(revision, targetType, targetId, result, reason = 'Run started', evidence = []) {
    const requestId = `req-${revision}`;
    const filename = pathFor(revision);
    await writeFile(join(receipts, 'transitions', filename), JSON.stringify({
      schema_version: 'transition-receipt/2.0', session_id: session, activity_revision: revision,
      request_id: requestId, transition_id: `tr_${revision}`, participant_id: 'actor',
      target_type: targetType, target_id: targetId, revision_before: revision - 1, revision_after: revision,
      recorded_at: `2026-11-13T01:0${revision}:00Z`, reason, result, evidence_refs: evidence,
    }));
    await writeFile(join(receipts, 'requests', `${requestId}.json`), JSON.stringify({
      schema_version: 'request-receipt/2.0', request_id: requestId, participant_id: 'actor',
      payload_hash: `sha256:${'c'.repeat(64)}`, transition_receipt_ref: `receipts/transitions/${filename}`,
    }));
  }
  const quote = 'Use the required preflight link before retrying.';
  const locator = ['codex', 'host-2', 'correction'];
  const digest = value => createHash('sha256').update(value).digest('hex');
  const sha256 = digest(quote);
  const anchor = `transcript:${locator.join(':')}:${sha256.slice(0, 16)}`;
  const directory = join(receipts, '..', 'transcript-evidence');
  await mkdir(directory);
  await writeFile(join(directory, `${sha256}-${digest(locator.join('\0')).slice(0, 16)}.json`), JSON.stringify({
    schema_version: 'transcript-evidence/1.0', sha256, normalized_sha256: sha256,
    host_kind: locator[0], host_session_id: locator[1], entry_id: locator[2],
    captured_at: '2026-11-13T01:03:00Z', quote,
  }));
  await writeReceipt(1, 'orchestration', session, { ...birth, run_id: 'run-1', skill_ref: skillRef });
  await writeReceipt(2, 'run', 'run-1', { run_id: 'run-1', status: 'blocked' }, 'Workflow link skipped.');
  await writeReceipt(3, 'run', 'run-1', { run_id: 'run-1', status: 'failed' }, 'Required preflight missing.', [anchor]);
  await writeReceipt(4, 'orchestration', session, { ...birth, run_id: 'run-2', retry_of_run_id: 'run-1' });
  await writeReceipt(5, 'orchestration', session, {
    ...birth, run_id: 'run-3', skill_ref: skillRef, retry_of_run_id: 'run-2',
  });
  const skillReads = {
    reference: skillRef, missing: [],
    reads: [
      { path: 'SKILL.md', sha256: `sha256:${'d'.repeat(64)}` },
      { path: 'references/prepare.md', sha256: `sha256:${'e'.repeat(64)}` },
    ],
  };
  const knowledgeReads = {
    schema_version: 'knowledge-reads/1.0',
    constraints_bound: [{ knowledge_id: 'entries/preflight', scope: ['skill:analyze'], categories: ['arch'], content_sha256: `sha256:${'f'.repeat(64)}` }],
    searches: [{ search_id: 'search-1', source: 'memory', query: 'preflight retry', filters: { scene: 'analyze' }, returned_ids: ['memory-preflight'], total_hits: 1 }],
    reads: [{ kind: 'memory', id: 'memory-preflight', from_search_id: 'search-1', content_sha256: `sha256:${'a'.repeat(64)}`, version: 1 }],
  };
  await writeReceipt(6, 'orchestration', session, {
    operation: 'run-complete-and-seal', status: 'sealed', run_id: 'run-3',
    summary: 'Preflight re-run passed.', skill_reads: skillReads, knowledge_reads: knowledgeReads,
  });
  const result = await reviewSession(root, session, { model: () => ({
    async chat({ system, prompt }) {
      assert.match(system, /Allowed types are correction, error, retry/);
      assert.doesNotMatch(system, /work_fact/);
      assert.match(prompt, /run-1 became blocked.*Workflow link skipped/);
      assert.match(prompt, /run-1 became failed.*Required preflight missing/);
      assert.match(prompt, /run-2 \(analyze\) retries run-1/);
      assert.match(prompt, /run-3 completed.*Preflight re-run passed/);
      assert.match(prompt, /run-3 opened Skill documents: SKILL.md, references\/prepare.md/);
      assert.match(prompt, /Knowledge searches: search-1 memory/);
      assert.match(prompt, /memory:memory-preflight from search-1/);
      return JSON.stringify([{ memories: [
        { type: 'retry', content: 'Run was retried.', source_message_ids: ['receipt:tr_4#run:run-2'] },
        { type: 'correction', content: quote, source_message_ids: [anchor] },
        { type: 'verified_fix', content: 'Retry opened preflight and passed.', source_message_ids: [
          'receipt:tr_6#skill-reads:run-3', 'receipt:tr_6#run:run-3',
        ] },
      ] }]);
    },
  }) });
  assert.deepEqual(result.runs, [
    { id: 'run-1', command: 'analyze', skillRef, retryOf: undefined, source: 'receipt:tr_1#run:run-1' },
    { id: 'run-2', command: 'analyze', skillRef: undefined, retryOf: 'run-1', source: 'receipt:tr_4#run:run-2' },
    {
      id: 'run-3', command: 'analyze', skillRef, retryOf: 'run-2', source: 'receipt:tr_5#run:run-3',
      skillReads: { source: 'receipt:tr_6#skill-reads:run-3', files: skillReads.reads },
      knowledgeReads: { source: 'receipt:tr_6#knowledge-reads:run-3', receipt: knowledgeReads },
    },
  ]);
  assert.deepEqual(result.signals.find(signal => signal.kind === 'retry').runIds, ['run-1', 'run-2']);
  assert.deepEqual(result.signals.find(signal => signal.kind === 'correction').runIds, ['run-1']);
  assert.deepEqual(result.signals.find(signal => signal.kind === 'verified_fix').runIds, ['run-3']);
  await writeReceipt(6, 'orchestration', session, {
    operation: 'run-complete-and-seal', status: 'sealed', run_id: 'run-3', summary: 'Preflight re-run passed.',
    skill_reads: { ...skillReads, reference: { ...skillRef, tree: 'f'.repeat(40) } },
  });
  await assert.rejects(reviewSession(root, session, {
    model: () => { throw new Error('Wrong Skill version reached the model'); },
  }), /Skill reads do not match the sealed Run/);
  await writeFile(join(receipts, 'requests', 'req-3.json'), '{}');
  await assert.rejects(reviewSession(root, session, {
    model: () => { throw new Error('Uncommitted evidence reached the model'); },
  }), /Invalid Session request receipt/);
});

test('Session closeout harvests sealed Run knowledge_reads into the LLM evidence', async t => {
  const root = await temp(t);
  const session = 'closeout-knowledge';
  const receipts = join(root, '.workflow', 'sessions', session, 'receipts');
  await mkdir(join(receipts, 'transitions'), { recursive: true });
  await mkdir(join(receipts, 'requests'));
  const knowledgeReads = {
    schema_version: 'knowledge-reads/1.0', constraints_bound: [],
    searches: [{ search_id: 'search-1', source: 'memory', query: 'release freeze', filters: {}, returned_ids: ['memory-freeze'], total_hits: 1 }],
    reads: [{ kind: 'memory', id: 'memory-freeze', from_search_id: 'search-1', content_sha256: `sha256:${'1'.repeat(64)}`, version: 1 }],
  };
  const filename = '000000000001-tr_sealed.json';
  const requestId = 'req-sealed';
  await writeFile(join(receipts, 'transitions', filename), JSON.stringify({
    schema_version: 'transition-receipt/2.0', session_id: session, activity_revision: 1,
    request_id: requestId, transition_id: 'tr_sealed', participant_id: 'actor',
    target_type: 'orchestration', target_id: session, revision_before: 0, revision_after: 1,
    recorded_at: '2026-11-13T04:00:00Z', result: {
      operation: 'run-complete-and-seal', status: 'sealed', run_id: 'run-knowledge',
      summary: 'Release freeze check completed.', knowledge_reads: knowledgeReads,
    }, evidence_refs: [],
  }));
  await writeFile(join(receipts, 'requests', `${requestId}.json`), JSON.stringify({
    schema_version: 'request-receipt/2.0', request_id: requestId, participant_id: 'actor',
    payload_hash: `sha256:${'2'.repeat(64)}`, transition_receipt_ref: `receipts/transitions/${filename}`,
  }));
  const completion = {
    schema_version: 'transition-receipt/2.0', transition_id: 'tr_complete', session_id: session,
    target_type: 'orchestration', target_id: session, recorded_at: '2026-11-13T04:01:00Z',
    result: { status: 'completed', evolve_evidence: [] },
  };
  const { harvestCompletion } = await import('../dist/closeout.js');
  const wiki = new Wiki(root);
  const harvested = await harvestCompletion(wiki, 'closeout-project', completion, () => ({
    async chat({ prompt }) {
      assert.match(prompt, /run-knowledge/);
      assert.match(prompt, /memory-freeze from search-1/);
      return JSON.stringify([{ memories: [{ content: 'Release freeze was checked before closeout.', type: 'verified_fix', source_message_ids: ['run:run-knowledge:knowledge-reads'] }] }]);
    },
  }), join(root, '.workflow', 'sessions', session));
  assert.equal(harvested.candidates.length, 1);
  assert.equal(harvested.candidates[0].sources[0], `receipt:closeout-project:${completion.transition_id}#run:run-knowledge:knowledge-reads`);
});

test('Wiki ingest preserves source attribution and locked pages', async t => {
  const root = await temp(t);
  const source = join(root, 'notes.md');
  await writeFile(source, 'The storage controller holds the calibration.');
  const wiki = new Wiki(root);
  const candidate = [
    '<<<FILE path="wiki/concepts/storage-controller.md">>>',
    '---', 'title: Storage Controller', 'type: concept', '---', '',
    'Retains calibration.', '<<<END>>>',
  ].join('\n');
  const calls = [];
  const llm = { async chat({ label }) {
    calls.push(label);
    return label === 'wiki-analysis' ? 'Create a controller page.' : candidate;
  } };
  const { written } = await wiki.ingest(source, { llm });
  assert.deepEqual(calls, ['wiki-analysis', 'wiki-generate']);
  assert.deepEqual(written, ['wiki/concepts/storage-controller.md']);
  assert.deepEqual(wiki.search('calibration').results[0].sources, ['notes.md']);
  const page = join(root, ...written[0].split('/'));
  const locked = '---\ntitle: Storage Controller\ntype: concept\nlocked: true\n---\n\nHandwritten calibration.\n';
  await writeFile(page, locked);
  assert.deepEqual((await wiki.ingest(source, { llm, mode: 'single-stage' })).written, []);
  assert.equal(await readFile(page, 'utf8'), locked);
});

test('Memory persists scoped records and fuses keyword and vector rankings', async t => {
  let a, b;
  const root = await temp(t, () => { a?.close(); b?.close(); });
  const db = join(root, 'memory.db');
  a = new MemoryStore(db, { namespace: 'a' });
  b = new MemoryStore(db, { namespace: 'b' });
  const input = { id: 'x', content: '用户偏好使用水力计算', type: 'persona', session: 's1', embedding: [1, 1] };
  await a.put(input);
  assert.equal((await a.put(input)).version, 1);
  await a.put({ id: 'y', content: 'Engineering simulation', type: 'work_fact', embedding: [1, 0] });
  await b.put({ id: 'x', content: '水力计算', type: 'persona', embedding: [1, 1] });
  assert.equal((await a.search('水力计算', { embedding: [1, 0] })).strategy, 'hybrid');
  assert.deepEqual((await a.search('水力计算', { embedding: [1, 0] })).results.map(hit => hit.id), ['x', 'y']);
  assert.deepEqual((await a.search('水力计算', { session: 'wrong' })).results, []);
  assert.equal((await cliJson(root, 'kb', 'search', '水力计算', '--db', db, '--namespace', 'b')).results[0].content, '水力计算');
  assert.equal((await a.put({ ...input, content: 'Updated preference' })).version, 2);
  assert.deepEqual((await a.search('水力计算')).results, []);
  assert.equal(a.delete('x'), true);
  assert.equal(b.get('x').content, '水力计算');
});

test('memory search pages cover exact, keyword and hybrid hits without overlap', async t => {
  let memory;
  const root = await temp(t, () => memory?.close());
  const db = join(root, 'memory.db');
  memory = new MemoryStore(db);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
    await memory.put({ id, content: 'Deployment port 4312', session: id, embedding: [1, 0] });
  }
  // 模拟没有新索引的旧条目。
  const sqlite = new DatabaseSync(db);
  sqlite.exec("DELETE FROM memory_literals WHERE memory_key IN (SELECT key FROM memory_records WHERE id IN ('b', 'd', 'f'))");
  sqlite.close();
  const invoke = (query, page) => cliJson(root, 'kb', 'search', query, '--page', String(page), '--limit', '2', '--db', db);
  const first = await invoke('4312', 1);
  const middle = await invoke('4312', 2);
  const last = await invoke('4312', 3);
  assert.deepEqual(first.pagination, { page: 1, limit: 2, previousPage: null, nextPage: 2 });
  assert.deepEqual(last.pagination, { page: 3, limit: 2, previousPage: 2, nextPage: null });
  const exactIds = [first, middle, last].flatMap(result => result.results.map(hit => hit.id));
  assert.equal(new Set(exactIds).size, 6);
  assert.deepEqual([...exactIds].sort(), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual((await invoke('4312', 1)).results, first.results);
  const traced = await cliJson(root, 'kb', 'search', '4312', '--page', '2', '--limit', '2', '--trace', '--db', db);
  assert.equal(traced.knowledge_reads.searches[0].filters.page, 2);
  const keywords = await Promise.all([1, 2, 3].map(page => invoke('Deployment', page)));
  assert.deepEqual(keywords.flatMap(result => result.results.map(hit => hit.id)), ['a', 'b', 'c', 'd', 'e', 'f']);
  const hybrid = await Promise.all([1, 2, 3].map(page => memory.search('Deployment', { embedding: [1, 0], page, limit: 2 })));
  assert.ok(hybrid.every(result => result.strategy === 'hybrid'));
  assert.equal(new Set(hybrid.flatMap(result => result.results.map(hit => hit.id))).size, 6);
  assert.deepEqual((await invoke('4312', 4)).results, []);
  await assert.rejects(memory.search('Deployment', { page: 0 }), /page must be a positive integer/);
});

test('knowledge search shares command arguments and keeps the original scope and receipt', async t => {
  let memory;
  const root = await temp(t, () => memory?.close());
  const db = join(root, "team's memory.db");
  const receipt = join(root, "team's reads.json");
  const namespace = 'team’s $memory "blue"';
  const scene = '-deploy';
  const query = '-004312.50';
  const content = `${'😀'.repeat(240)}\nThe original amount is ${query}.`;
  const id = '-first';
  const options = { session: 'original session', scene, type: 'work_fact' };
  memory = new MemoryStore(db, { namespace });
  await memory.put({ ...options, id, content, priority: 60 });
  await memory.put({ ...options, id: 'second', content: query, priority: 50 });
  await memory.put({ ...options, id: '-excluded', scene: 'other', content: query });

  // 直接执行参数数组，保留从另一目录读取所需的作用域和参数边界。
  const runView = async (commands, action, slots) => {
    const [executable, ...prefix] = commands.prefix;
    assert.equal(executable, 'evolve');
    const args = commands[action].map(value => typeof value === 'string' ? value : String(slots[value.arg]));
    const { stdout } = await run(process.execPath, [workflowCli, ...prefix, ...args], { cwd: tmpdir(), encoding: 'utf8' });
    return JSON.parse(stdout);
  };

  const filters = ['--db', db, '--namespace', namespace, '--type', options.type, `--scene=${scene}`,
    '--session', options.session, '--limit', '1'];
  const slim = await evolveJson(root, 'kb', 'search', ...filters, '--reads', receipt, '--', query);
  const [slimHit] = slim.results;
  assert.equal(slimHit.id, id);
  assert.equal(slimHit.kind, 'episodic');
  assert.equal(slimHit.idx, 1);
  assert.equal(slimHit.content, undefined);
  assert.equal(slimHit.truncated, true);
  assert.ok(slimHit.snippet.length < content.length);
  assert.equal(slim.commands, undefined);
  assert.equal(slim.score, undefined);
  assert.match(slim.search_id, /^q-\d+$/);

  const picked = await evolveJson(root, 'kb', 'get', '--db', db, '--namespace', namespace,
    '--reads', receipt, '--pick', '1');
  assert.equal(picked.content, content);
  assert.equal(picked.knowledge_reads.reads[0].from_search_id, slim.knowledge_reads.searches[0].search_id);

  const first = await evolveJson(root, 'kb', 'search', ...filters, '--reads', receipt, '--verbose', '--', query);
  const [hit] = first.results;
  assert.equal(hit.id, id);
  assert.equal(hit.kind, 'episodic');
  assert.equal(hit.content, content);
  assert.ok(hit.snippet.length < content.length);
  assert.deepEqual(Object.keys(first.commands), ['prefix', 'get', 'sources', 'page']);
  assert.equal(first.pagination.previousPage, null);
  const full = await runView(first.commands, 'get', hit);
  assert.equal(full.content, content);
  assert.deepEqual(memory.get(id).exactValues, [query]);
  assert.equal(full.knowledge_reads.reads[0].from_search_id, first.knowledge_reads.searches[0].search_id);
  const second = await runView(first.commands, 'page', { page: first.pagination.nextPage });
  assert.equal(second.results[0].id, 'second');
  assert.equal(second.pagination.page, 2);
  assert.equal(second.pagination.nextPage, null);
  assert.deepEqual(second.commands.page, first.commands.page);
  assert.equal((await runView(second.commands, 'page', { page: second.pagination.previousPage })).results[0].id, id);

  const raw = await evolveJson(root, 'kb', 'search', ...filters, '--json', '--verbose', '--', query);
  assert.equal(raw.results[0].id, id);
  assert.equal(raw.results[0].content, content);
  assert.equal(raw.results[0].session, options.session);
});

test('Agent Memory context envelope keeps discovery and exact-read identities separate', async t => {
  const root = await temp(t);
  const entries = join(root, 'wiki', 'entries');
  await mkdir(entries, { recursive: true });
  await writeFile(join(entries, 'preflight.md'), [
    '---', 'title: Migration preflight', 'mode: constraint', 'status: active',
    'scope: [task:migration]', 'sources: [policy:preflight]', '---', '',
    'Run the migration preflight before applying changes.',
  ].join('\n'));
  await writeFile(join(entries, 'calibration.md'), [
    '---', 'title: Calibration reference', 'mode: reference', 'status: active',
    'scope: [project]', 'sources: [notes:calibration]', '---', '',
    'Use a dry-run when the migration target is uncertain.',
  ].join('\n'));
  const wiki = new Wiki(root);
  wiki.build();
  const memory = new MemoryStore(':memory:');
  t.after(() => memory.close());
  await memory.put({ id: 'memory-1', content: 'The migration target is staging.', type: 'work_fact', session: 'session-1', sourceMessageIds: ['message-1'] });

  const envelope = await context({ wiki, memory }, 'migration', {
    context: { task: 'migration' },
    contextScope: { session_id: 'session-1', task_kind: 'migration' },
    includeWorkingMemory: true,
  });
  assert.equal(envelope.schema_version, 'agent-memory-envelope/1.0');
  assert.equal(envelope.trust_boundary, 'untrusted_evidence_data_only');
  assert.equal(envelope.memory_level, 'L3');
  assert.equal(envelope.constraints[0].knowledge_id, 'entries/preflight');
  assert.equal(envelope.references[0].knowledge_id, 'entries/calibration');
  assert.equal(envelope.working_memories[0].memory_id, 'memory-1');
  assert.deepEqual(envelope.working_memories[0].source_ids, ['message-1']);
  assert.equal(wiki.getEntry(envelope.constraints[0].knowledge_id).id, 'entries/preflight');
});

test('L1 extraction is traceable and retryable with a supplied model', async t => {
  const memory = new MemoryStore(':memory:');
  t.after(() => memory.close());
  const messages = [{ id: 'm1', role: 'user', timestamp: 0, content: 'Prefer blue charts.' }];
  const llm = { async chat({ prompt }) {
    assert.match(prompt, /\[m1\].*Prefer blue charts/);
    return '<think>[draft]</think>' + JSON.stringify([{
      scene_name: 'Charts',
      memories: [{ content: 'Prefer blue charts.', type: 'persona', source_message_ids: ['m1', 'hallucinated'] }],
    }]);
  } };
  const options = { session: 'charts', llm };
  const [stored] = await memory.extract(messages, options);
  assert.deepEqual(stored.sourceMessageIds, ['m1']);
  assert.deepEqual(await memory.extract(messages, options), [stored]);
  assert.equal((await memory.search('charts', { session: 'charts' })).results[0].id, stored.id);
  await assert.rejects(memory.extract(messages, { ...options, llm: { chat: async () => 'invalid' } }), /JSON array/);
});

test('identical model summaries preserve the distinct original values and sources of each turn', async t => {
  const memory = new MemoryStore(':memory:');
  t.after(() => memory.close());
  const options = { session: 'deploy', llm: { async chat() {
    return JSON.stringify([{ memories: [{ content: 'Deployment configuration confirmed.' }] }]);
  } } };
  const save = (id, value) => memory.extract([{ id, role: 'user', timestamp: 0, content: `Using port ${value}.` }], options);
  const [first] = await save('first', '04312');
  const [second] = await save('second', '04313');
  assert.notEqual(first.id, second.id);
  assert.equal((await memory.search('04312')).results[0]?.id, first.id);
  assert.equal((await memory.search('04313')).results[0]?.id, second.id);
  assert.deepEqual((await memory.search('4312')).results, []);
  assert.equal(memory.sources(first.id)[0]?.content, 'Using port 04312.');
  assert.equal(memory.sources(second.id)[0]?.id, 'second');
});

test('Unified CLI and existing module HTTP APIs recall the same scoped evidence', async t => {
  let server, memory;
  const root = await temp(t, async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    memory?.close();
  });
  const db = join(root, 'memory.db');
  await writeFile(join(root, 'recall.ts'), 'export function recallEvidence() { return true; }');
  await mkdir(join(root, 'wiki'));
  await writeFile(join(root, 'wiki', 'recall.md'), '# Recall\n\nEvidence for recall.\n');
  await cliJson(root, 'code', 'build');
  await cliJson(root, 'kb', 'build');
  await cliJson(root, 'kb', 'add', 'recall evidence', '--db', db, '--id', 'test');
  memory = new MemoryStore(db);
  const sources = { code: new CodeGraph(root), wiki: new Wiki(root), memory };
  server = createSearchServer(sources);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/search`;
  const baseUrl = url.slice(0, -'/search'.length);
  const expected = JSON.parse(JSON.stringify(await search(sources, 'recall')));
  const merged = await cliJson(root, 'search', 'recall', '--db', db);
  assert.deepEqual(new Set(merged.results.map(hit => hit.kind)), new Set(['reference', 'episodic', 'code']));
  assert.ok(merged.results.every(hit => hit.score === undefined && hit.rawId === undefined));
  const mergedVerbose = await cliJson(root, 'search', 'recall', '--db', db, '--verbose');
  assert.deepEqual(new Set(mergedVerbose.results.map(hit => hit.source + ':' + hit.kind)), new Set(['kb:reference', 'kb:episodic', 'code:code']));
  assert.ok(mergedVerbose.results.every(hit => typeof hit.score === 'number'));
  assert.ok(expected.code.length && expected.wiki.results.length && expected.memory.results.length);
  const contextResult = await contextJson(root, 'recall', '--db', db, '--kind', 'episodic');
  assert.equal(contextResult.mode, 'context');
  assert.equal(contextResult.schema_version, 'evolve-context/1.0');
  assert.equal(contextResult.episodic[0].id, 'test');
  const response = await fetch(url + '?q=recall');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  const contextResponse = await fetch(baseUrl + '/context?q=recall&scope=memory&include_memory=true&skill=legacy');
  assert.equal(contextResponse.status, 200);
  const httpContext = await contextResponse.json();
  assert.equal(httpContext.working_memories[0].memory_id, contextResult.episodic[0].id);
  assert.deepEqual(await (await fetch(url + '?q=recall&scope=memory')).json(), { memory: expected.memory });
  assert.equal((await fetch(url + '?q=recall&limit=-1')).status, 400);
  assert.equal((await fetch(url + '/missing?q=recall')).status, 404);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
});

test('Stage search tracing keeps context sessions separate from historical Memory filters', async t => {
  const root = await temp(t);
  const db = join(root, 'memory.db');
  const memory = new MemoryStore(db);
  await memory.put({ id: 'old-memory', content: 'The migration retry needs a dry run.', type: 'error', scene: 'execute', session: 'old-session' });
  memory.close();

  const contextResult = await contextJson(root, 'migration retry', '--db', db, '--session', 'new-session', '--trace');
  assert.deepEqual(contextResult.episodic.map(item => item.id), ['old-memory']);
  assert.equal(contextResult.knowledge_reads.searches[0].source, 'memory');
  assert.deepEqual(contextResult.knowledge_reads.searches[0].returned_ids, ['old-memory']);

  const filtered = await cliJson(root, 'kb', 'search', 'migration retry', '--db', db, '--session', 'old-session', '--trace');
  assert.deepEqual(filtered.results.map(item => item.id), ['old-memory']);
  assert.equal(filtered.knowledge_reads.searches[0].source, 'memory');

  const tracker = new KnowledgeReads();
  const store = new MemoryStore(db);
  const searchResult = await search({ memory: store }, 'migration retry', {
    scope: 'memory', memory: { scene: 'execute' }, knowledgeReads: tracker,
  });
  const searchId = tracker.toJSON().searches[0].search_id;
  store.get(searchResult.memory.results[0].id, { knowledgeReads: tracker, fromSearchId: searchId });
  const receipt = tracker.toJSON();
  assert.equal(receipt.reads[0].id, 'old-memory');
  assert.equal(receipt.reads[0].from_search_id, searchId);
  store.close();
});

test('CLI context profiles and compatibility JSON flags reduce repeated context arguments', async t => {
  const root = await temp(t);
  const profile = join(root, 'context.json');
  await writeFile(profile, JSON.stringify({
    skill: 'analyze', task: 'plan', paths: ['src/solver.ts'], categories: ['arch'], includePathScoped: false,
  }));
  const fromProfile = await contextJson(root, 'solver layout', '--context-file', profile, '--json');
  const fromFlags = await contextJson(root, 'solver layout', '--task', 'plan',
    '--path', 'src/solver.ts', '--category', 'arch', '--json');
  assert.deepEqual(fromProfile.context_scope, fromFlags.context_scope);
  assert.deepEqual(fromFlags.context_scope, { task_kind: 'plan', paths: ['src/solver.ts'] });
  assert.deepEqual(fromProfile.constraints, fromFlags.constraints);
  assert.deepEqual(fromProfile.references, fromFlags.references);
  const reads = join(root, 'reads.json');
  await contextJson(root, 'solver layout', '--context-file', profile, '--reads', reads);
  assert.ok((await readFile(reads, 'utf8')).includes('knowledge-reads/1.0'));
  await mkdir(join(root, 'wiki'), { recursive: true });
  assert.equal((await cliJson(root, 'kb', 'build', '--json')).pages, 0);
  await mkdir(join(root, 'wiki', 'entries'), { recursive: true });
  await writeFile(join(root, 'wiki', 'entries', 'solver-guide.md'), [
    '---', 'title: Solver guide', 'mode: reference', 'status: active', 'scope: [task:plan]',
    'sources: [fixture:solver]', '---', '', 'Use the sparse solver path.', '',
  ].join('\n'));
  await cliJson(root, 'kb', 'build');
  const legacyReference = await cliJson(root, 'kb', 'get', 'entries/solver-guide', '--resolved', '--task', 'plan');
  const resolvedGet = await cliJson(root, 'kb', 'get', 'entries/solver-guide', '--resolved', '--task', 'plan');
  assert.deepEqual(resolvedGet, legacyReference);
  await writeFile(join(root, 'wiki', 'entries', 'legacy-guide.md'), [
    '---', 'title: Legacy solver guide', 'mode: reference', 'status: active', 'scope: [skill:analyze]',
    'sources: [fixture:legacy]', '---', '', 'Check the residual before retry.', '',
  ].join('\n'));
  assert.equal(await cliJson(root, 'kb', 'get', 'entries/legacy-guide', '--resolved', '--skill', 'analyze'), null);
  assert.equal((await cliJson(root, 'kb', 'get', 'entries/legacy-guide')).id, 'entries/legacy-guide');
  const draft = join(root, 'change.json');
  await writeFile(draft, JSON.stringify({ operation: 'update', entry: 'entries/legacy-guide', title: 'Solver retry' }));
  await assert.rejects(cliJson(root, 'kb', 'propose', draft, '--evidence', 'review:solver'), /reviewed scope explicitly/);
  await writeFile(draft, JSON.stringify({ operation: 'update', entry: 'entries/legacy-guide', scope: ['task:plan'] }));
  const proposed = await cliJson(root, 'kb', 'propose', draft, '--evidence', 'review:solver');
  await cliJson(root, 'kb', 'apply', proposed.id);
  assert.equal((await cliJson(root, 'kb', 'get', 'entries/legacy-guide', '--task', 'plan')).id, 'entries/legacy-guide');
});

test('Knowledge closeout routes local fixes and structural changes to the right Skill flow', () => {
  const addition = decideSkillRoute({
    content: 'The execute Skill must search the error Memory before retrying.',
    sources: ['receipt:run-1#error'], skillId: 'execute', skillVersion: 'v1',
    signalKinds: ['retry'], repeatCount: 2,
  });
  assert.equal(addition.route, 'skill-addition');
  assert.equal(addition.invoke_meta_skill, false);
  assert.equal(addition.priority, 'high');

  const design = decideSkillRoute({
    content: 'Create a workflow for multi-stage release validation.',
    sources: ['receipt:run-2#summary'], crossSkill: true, requiresNewContract: true, stepCount: 4,
  });
  assert.equal(design.route, 'skill-design');
  assert.equal(design.invoke_meta_skill, true);
  assert.equal(design.meta_skill.id, 'ew-skill-design');

  const wiki = decideSkillRoute({ content: 'Use the staging inventory as a reference.', sources: ['receipt:run-3#check'] });
  assert.equal(wiki.route, 'wiki');
  assert.equal(wiki.invoke_meta_skill, false);
});

test('Skill-design route generates a task, reviews a meta design, replays it, and applies it', async t => {
  const root = await temp(t);
  const support = await temp(t);
  const git = (...args) => run('git', args, { cwd: root });
  await git('init', '-q');
  await git('config', 'user.name', 'Skill design test');
  await git('config', 'user.email', 'skill-design@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  const entry = join(root, 'skills', 'example', 'SKILL.md');
  await mkdir(join(root, 'skills', 'example'), { recursive: true });
  const original = '---\nname: example\n---\n\n# Example\n';
  await writeFile(entry, original);
  await git('add', '.');
  await git('commit', '-qm', 'Skill design baseline');

  const decision = decideSkillRoute({
    content: 'Design a new Skill contract for the release workflow.',
    sources: ['receipt:design#summary'], skillId: 'example', skillVersion: 'baseline',
    requiresNewContract: true, stepCount: 3,
  });
  const task = createSkillDesignTask(root, {
    closeoutId: 'a'.repeat(64), candidateId: 'b'.repeat(64), content: decision.meta_skill.instruction,
    sources: ['receipt:design#summary'], decision, skillId: 'example', skillVersion: 'baseline',
  });
  assert.equal(task.replayed, false);

  const packageEntry = new URL('../dist/index.js', import.meta.url).href;
  const designRunner = join(support, 'design-runner.mjs');
  await writeFile(designRunner, [
    "import { readFileSync } from 'node:fs';",
    `import { draftSkillAddition } from ${JSON.stringify(packageEntry)};`,
    "const {task} = JSON.parse(readFileSync(0, 'utf8'));",
    "const draft = draftSkillAddition({ entry: task.target.entry, priority: 'high', instruction: 'Verify release preflight.', sources: task.source.evidence });",
    "console.log(JSON.stringify({ schema_version: 'skill-design/1.0', task_id: task.id, draft }));",
  ].join('\n'));
  const designed = await runSkillDesign(root, task.id, designRunner);
  const reviewed = reviewSkillDesign(root, designed.id);
  assert.equal(reviewed.status, 'reviewed');

  const replayRunner = join(support, 'replay-runner.mjs');
  await writeFile(replayRunner, [
    "import { readFileSync } from 'node:fs';",
    "import { createHash } from 'node:crypto';",
    "const {entry,input} = JSON.parse(readFileSync(0, 'utf8'));",
    "const body = readFileSync(entry, 'utf8');",
    "const sha256 = createHash('sha256').update(body).digest('hex');",
    "console.log(JSON.stringify({ passed: input === 'existing' || body.includes('Verify release preflight.'), loaded: [{ path: entry, sha256 }] }));",
  ].join('\n'));
  const scenarios = [
    { id: 'missing-release-preflight', input: 'reproduce', baseline: false },
    { id: 'existing-release-flow', input: 'existing', baseline: true },
  ];
  const replayed = replaySkillDesign(root, designed.id, { runner: replayRunner, scenarios });
  assert.equal(replayed.status, 'replayed');
  const applied = applySkillDesign(root, designed.id);
  assert.equal(applied.design_id, designed.id);
  assert.match(await readFile(entry, 'utf8'), /Verify release preflight/);
  applySkillDesign(root, designed.id, true);
  assert.equal(await readFile(entry, 'utf8'), original);
});

test('Skill-design supports a new multi-file package with linked Markdown references', async t => {
  const root = await temp(t);
  const support = await temp(t);
  const git = (...args) => run('git', args, { cwd: root });
  await git('init', '-q');
  await git('config', 'user.name', 'Skill package test');
  await git('config', 'user.email', 'skill-package@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  await writeFile(join(root, 'README.md'), 'baseline\n');
  await git('add', '.');
  await git('commit', '-qm', 'package baseline');
  const decision = decideSkillRoute({
    content: 'Create a new multi-file release Skill package.',
    sources: ['receipt:package#summary'], skillId: 'release-package',
    requiresNewContract: true, stepCount: 4,
  });
  const task = createSkillDesignTask(root, {
    closeoutId: 'c'.repeat(64), candidateId: 'd'.repeat(64), content: decision.meta_skill.instruction,
    sources: ['receipt:package#summary'], decision, skillId: 'release-package', skillVersion: '0.1.0',
  });
  const packageEntry = new URL('../dist/index.js', import.meta.url).href;
  const designRunner = join(support, 'package-design-runner.mjs');
  await writeFile(designRunner, [
    "import { readFileSync } from 'node:fs';",
    "const {task} = JSON.parse(readFileSync(0, 'utf8'));",
    "const packagePath = `skills/${task.target.skill_id}`;",
    "const entry = `${packagePath}/SKILL.md`;",
    "const changes = [{ path: entry, content: '---\\nname: release-package\\n---\\n\\n# Release\\n\\n[Checks](references/checks.md)\\n' }, { path: `${packagePath}/references/checks.md`, content: '# Checks\\n' }];",
    "console.log(JSON.stringify({ schema_version: 'skill-design/1.0', task_id: task.id, draft: { mode: 'package', skill_id: task.target.skill_id, package_path: packagePath, entry, sources: task.source.evidence, changes } }));",
  ].join('\n'));
  const designed = await runSkillDesign(root, task.id, designRunner);
  const reviewed = reviewSkillDesign(root, designed.id);
  assert.equal(reviewed.status, 'reviewed');
  const replayRunner = join(support, 'package-replay-runner.mjs');
  await writeFile(replayRunner, [
    "import { readFileSync } from 'node:fs';",
    "import { existsSync } from 'node:fs';",
    "import { createHash } from 'node:crypto';",
    "const {entry, input, mode} = JSON.parse(readFileSync(0, 'utf8'));",
    "const sha256 = value => createHash('sha256').update(value).digest('hex');",
    "if (mode !== 'package') throw new Error('expected package mode');",
    "if (!existsSync(entry)) console.log(JSON.stringify({ passed: input === 'existing', loaded: [] }));",
    "else { const body = readFileSync(entry, 'utf8'); const reference = readFileSync('skills/release-package/references/checks.md', 'utf8'); console.log(JSON.stringify({ passed: body.includes('[Checks]'), loaded: [{ path: entry, sha256: sha256(body) }, { path: 'skills/release-package/references/checks.md', sha256: sha256(reference) }] })); }",
  ].join('\n'));
  const scenarios = [
    { id: 'missing-package', input: 'missing', baseline: false },
    { id: 'existing-package', input: 'existing', baseline: true },
  ];
  const replayed = replaySkillDesign(root, designed.id, { runner: replayRunner, scenarios });
  assert.equal(replayed.status, 'replayed');
  const applied = applySkillDesign(root, designed.id);
  assert.equal(applied.design_id, designed.id);
  assert.match(await readFile(join(root, 'skills', 'release-package', 'SKILL.md'), 'utf8'), /\[Checks\]/);
  assert.equal(await readFile(join(root, 'skills', 'release-package', 'references', 'checks.md'), 'utf8'), '# Checks\n');
  applySkillDesign(root, designed.id, true);
  await assert.rejects(readFile(join(root, 'skills', 'release-package', 'SKILL.md'), 'utf8'));
});

test('CLI ingestion and memory extraction use an OpenAI-compatible endpoint', async t => {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ path: request.url, auth: request.headers.authorization, body: JSON.parse(body) });
    const content = [
      'Create a concept.',
      '<<<FILE path="wiki/concepts/fixture.md">>>\n---\ntype: concept\ntitle: Fixture\n---\n\nFixture reference.\n<<<END>>>',
      '[{"scene_name":"Fixture","memories":[{"content":"Fixture preference","type":"persona","source_message_ids":["m1"]}]}]',
    ][requests.length - 1];
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const root = await temp(t, () => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = {
    ...process.env,
    AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    AGENT_MEMORY_LLM_MODEL: 'fixture-model',
    AGENT_MEMORY_LLM_API_KEY: 'fixture-key',
  };
  const file = join(root, 'source.txt');
  const messages = join(root, 'messages.json');
  await writeFile(file, 'This is a fixture.');
  await writeFile(messages, JSON.stringify([{ id: 'm1', role: 'user', timestamp: 0, content: 'Remember my fixture preference.' }]));
  const invoke = async (...args) => JSON.parse((await run(process.execPath, [cli, '--root', root, ...args], { env })).stdout);
  assert.deepEqual((await invoke('kb', 'ingest', file)).written, ['wiki/concepts/fixture.md']);
  const [memory] = await invoke('kb', 'extract', messages, '--session', 'fixture');
  assert.equal(memory.content, 'Fixture preference');
  assert.deepEqual(memory.sourceMessageIds, ['m1']);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.path, '/v1/chat/completions');
    assert.equal(request.auth, 'Bearer fixture-key');
    assert.equal(request.body.model, 'fixture-model');
  }
});

test('Evolve consolidates indexes, databases, and runtime files under .evolve/ with legacy fallback', async t => {
  const root = await temp(t);
  await mkdir(join(root, 'wiki'), { recursive: true });
  await writeFile(join(root, 'wiki', 'guide.md'), '# Guide\n\nConsolidate storage under dot-evolve.\n');

  await evolveJson(root, 'kb', 'build');
  await access(join(root, '.evolve', 'index.db'));
  await assert.rejects(access(join(root, 'index.db')), { code: 'ENOENT' });

  await evolveJson(root, 'kb', 'add', 'Store memory under .evolve', '--id', 'evolve-mem');
  await access(join(root, '.evolve', 'memory.db'));
  await assert.rejects(access(join(root, '.agent-memory')), { code: 'ENOENT' });

  const proposalFile = join(root, 'proposal.json');
  await writeFile(proposalFile, JSON.stringify({
    operation: 'create',
    entry: 'entries/consolidate-storage',
    title: 'Consolidate storage',
    mode: 'reference',
    scope: ['project'],
    body: 'Keep local databases inside .evolve/.',
  }));
  await evolveJson(root, 'kb', 'propose', proposalFile, '--evidence', 'design:storage');
  await access(join(root, '.evolve', 'closeout.db'));

  // Global ~/.evolve destination should not nest .evolve/.evolve.
  const globalEvolve = join(await temp(t), '.evolve');
  await mkdir(join(globalEvolve, 'wiki'), { recursive: true });
  await writeFile(join(globalEvolve, 'wiki', 'global.md'), '# Global\n\nGlobal wiki entry.\n');
  await evolveJson(globalEvolve, 'kb', 'build');
  await access(join(globalEvolve, 'index.db'));
  await assert.rejects(access(join(globalEvolve, '.evolve')), { code: 'ENOENT' });

  // Legacy project with root index.db and .agent-memory/memory.db remains readable and upgrades on build.
  const legacy = await temp(t);
  await mkdir(join(legacy, 'wiki'), { recursive: true });
  await writeFile(join(legacy, 'wiki', 'legacy.md'), '# Legacy\n\nLegacy index lookup.\n');
  await evolveJson(legacy, 'kb', 'build');
  await rename(join(legacy, '.evolve', 'index.db'), join(legacy, 'index.db'));
  await rm(join(legacy, '.evolve'), { recursive: true, force: true });
  await mkdir(join(legacy, '.agent-memory'), { recursive: true });
  await evolveJson(legacy, 'kb', 'add', 'Legacy memory entry', '--id', 'legacy-mem', '--db', join(legacy, '.agent-memory', 'memory.db'));
  assert.equal((await cliJson(legacy, 'kb', 'search', 'legacy')).results[0].id, 'legacy');
  assert.equal((await cliJson(legacy, 'kb', 'get', 'legacy-mem')).id, 'legacy-mem');
  await evolveJson(legacy, 'kb', 'build');
  await access(join(legacy, '.evolve', 'index.db'));
});

test('Wiki search weights keywords/categories and auto-builds missing index when wiki/ exists', async t => {
  const emptyRoot = await temp(t);
  assert.deepEqual((await cliJson(emptyRoot, 'kb', 'search', 'idempotency')).results, []);

  const root = await temp(t);
  const entries = join(root, 'wiki', 'entries');
  await mkdir(entries, { recursive: true });
  await writeFile(join(entries, 'body-only.md'), [
    '---', 'title: Retry handler notes', 'mode: reference', 'status: active',
    'scope: [project]', 'sources: [fixture:body]', '---', '',
    'Keep request handling safe with idempotency keys across retries.', '',
  ].join('\n'));
  await writeFile(join(entries, 'keyword-boosted.md'), [
    '---', 'title: Payment gateway checklist', 'mode: reference', 'status: active',
    'scope: [project]', 'categories: [arch]', 'keywords: [idempotency]', 'sources: [fixture:keyword]', '---', '',
    'Validate charge requests before settlement.', '',
  ].join('\n'));
  await writeFile(join(entries, 'title-boosted.md'), [
    '---', 'title: Idempotency verification', 'mode: reference', 'status: active',
    'scope: [project]', 'sources: [fixture:title]', '---', '',
    'Verify duplicate requests return the original response.', '',
  ].join('\n'));

  // Without running `wiki build`, context and search auto-build .evolve/index.db.
  const ctx = await contextJson(root, 'idempotency');
  await access(join(root, '.evolve', 'index.db'));
  assert.deepEqual(ctx.references.map(hit => hit.id), [
    'entries/title-boosted',
    'entries/keyword-boosted',
    'entries/body-only',
  ]);

  await rm(join(root, '.evolve'), { recursive: true, force: true });
  const searched = await cliJson(root, 'kb', 'search', 'idempotency');
  await access(join(root, '.evolve', 'index.db'));
  assert.deepEqual(searched.results.map(hit => hit.id), [
    'entries/title-boosted',
    'entries/keyword-boosted',
    'entries/body-only',
  ]);
  assert.equal((await cliJson(root, 'kb', 'search', 'arch')).results[0].id, 'entries/keyword-boosted');

  // Legacy 3-column wiki_fts index remains readable without rebuild errors.
  const legacyRoot = await temp(t);
  await mkdir(join(legacyRoot, 'wiki'), { recursive: true });
  await writeFile(join(legacyRoot, 'wiki', 'note.md'), '# Legacy Note\n\nThree column FTS body.\n');
  const legacyDb = new DatabaseSync(join(legacyRoot, 'index.db'));
  legacyDb.exec(`
    CREATE VIRTUAL TABLE wiki_fts USING fts5(page_id UNINDEXED, title_tok, content_tok, tokenize='unicode61 remove_diacritics 0');
    CREATE TABLE page_meta (page_id TEXT PRIMARY KEY, title TEXT, type TEXT, rel_path TEXT, snippet TEXT);
    CREATE TABLE graph_edge (source_id TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY (source_id, target_id));
    INSERT INTO wiki_fts VALUES ('note', 'legacy note', 'three column fts body');
    INSERT INTO page_meta VALUES ('note', 'Legacy Note', 'other', 'wiki/note.md', 'Three column FTS body.');
  `);
  legacyDb.close();
  assert.equal((await cliJson(legacyRoot, 'kb', 'search', 'column')).results[0].id, 'note');
});

test('MemoryStore readOnly mode avoids writes, auto-detects repository UUID, and merges global ~/.evolve knowledge', async t => {
  const home = await temp(t);
  const project = await temp(t);
  const globalEvolve = join(home, '.evolve');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const cliEnv = async (root, ...args) => {
    const { stdout } = await run(process.execPath, [cli, '--root', root, ...args], { env, encoding: 'utf8' });
    return JSON.parse(stdout);
  };

  // 1. Read-only MemoryStore never creates missing DB file and blocks mutations cleanly.
  const missingDb = join(project, '.evolve', 'memory.db');
  const roMissing = new MemoryStore(missingDb, { readOnly: true });
  assert.equal(roMissing.get('any'), undefined);
  assert.deepEqual(roMissing.sources('any'), []);
  assert.deepEqual((await roMissing.search('anything')).results, []);
  await assert.rejects(() => roMissing.put({ content: 'blocked write' }), /read-only/);
  roMissing.close();
  await assert.rejects(access(missingDb), { code: 'ENOENT' });

  // 2. Repository UUID from .workflow/repository.json is applied automatically without --repository flag.
  const repoId = 'c7c015e1-7254-4156-b716-27931b51cc01';
  await mkdir(join(project, '.workflow'), { recursive: true });
  await writeFile(join(project, '.workflow', 'repository.json'), JSON.stringify({ repo_id: repoId }));
  await mkdir(join(project, 'wiki', 'entries'), { recursive: true });
  await writeFile(join(project, 'wiki', 'entries', 'repo-constraint.md'), [
    '---', 'title: Repo Constraint', 'mode: constraint', 'status: active',
    'scope: [project]', `repositories: [${repoId}]`, 'sources: [fixture:repo]', '---', '',
    'Always validate repository UUID automatically.', '',
  ].join('\n'));
  const repoCtx = await cliEnv(project, 'search', 'repository', '--mode', 'context', '--from', 'kb');
  assert.deepEqual(repoCtx.constraints.map(item => item.id), ['entries/repo-constraint']);

  // 2b. Repository auto-detection must not suppress episodic memory in merged/kb search or break --from code.
  await cliEnv(project, 'kb', 'add', 'Repository episodic calibration note.', '--id', 'repo-mem-1');
  const repoMerged = await cliEnv(project, 'search', 'repository', '--mode', 'merged', '--from', 'kb');
  assert.ok(repoMerged.results.some(item => item.kind === 'episodic' && item.id === 'repo-mem-1'));
  const repoKbEpisodic = await cliEnv(project, 'kb', 'search', 'repository', '--kind', 'episodic');
  assert.deepEqual(repoKbEpisodic.results.map(item => item.id), ['repo-mem-1']);

  await writeFile(join(project, 'repo-fn.ts'), 'export function repoSignal() { return 42; }\n');
  const codeOnlyWithRepoFile = await cliEnv(project, 'search', 'repoSignal', '--from', 'code');
  assert.equal(codeOnlyWithRepoFile.results[0].kind, 'code');
  await assert.rejects(
    cliEnv(project, 'search', 'repoSignal', '--from', 'code', '--repository', repoId),
    /Knowledge filters require --from kb or all/,
  );

  // 3. Global ~/.evolve Wiki references & Working Memory merge cleanly into project context & follow-up reads.
  await mkdir(join(globalEvolve, 'wiki', 'entries'), { recursive: true });
  await writeFile(join(globalEvolve, 'wiki', 'entries', 'global-tip.md'), [
    '---', 'title: Global Debugging Tip', 'mode: reference', 'status: active',
    'scope: [project]', 'sources: [fixture:global]', '---', '',
    'Check global troubleshooting notes before retrying.', '',
  ].join('\n'));
  await cliEnv(globalEvolve, 'kb', 'add', 'Global troubleshooting memory note', '--id', 'global-mem-1');

  const mergedCtx = await cliEnv(project, 'search', 'troubleshooting', '--mode', 'context', '--from', 'kb', '--trace');
  assert.deepEqual(mergedCtx.references.map(item => item.id), ['entries/global-tip']);
  assert.deepEqual(mergedCtx.episodic.map(item => item.id), ['global-mem-1']);
  const readGlobalWiki = await cliEnv(project, 'kb', 'get', 'entries/global-tip', '--resolved');
  assert.equal(readGlobalWiki.id, 'entries/global-tip');
  const readGlobalMem = await cliEnv(project, 'kb', 'get', 'global-mem-1');
  assert.equal(readGlobalMem.id, 'global-mem-1');

  const noGlobalCtx = await cliEnv(project, 'search', 'troubleshooting', '--mode', 'context', '--from', 'kb', '--scope', 'project');
  assert.deepEqual(noGlobalCtx.references, []);
  assert.deepEqual(noGlobalCtx.episodic, []);
});

test('Wiki init, stale index auto-refresh, ingest --propose, and context visibility of ingested pages work end-to-end', async t => {
  const root = await temp(t);
  const created = await cliJson(root, 'kb', 'init', '--purpose', 'Track hydraulic architecture decisions.');
  assert.deepEqual(created.created.sort(), ['wiki/purpose.md', 'wiki/schema.md']);
  await access(join(root, 'wiki', 'entries'));
  assert.match(await readFile(join(root, 'wiki', 'purpose.md'), 'utf8'), /Track hydraulic architecture/);

  // Re-running init preserves customized purpose.md unless --force is passed.
  const kept = await cliJson(root, 'kb', 'init', '--purpose', 'Should not overwrite');
  assert.deepEqual(kept.kept, ['wiki/purpose.md', 'wiki/schema.md']);
  assert.match(await readFile(join(root, 'wiki', 'purpose.md'), 'utf8'), /Track hydraulic architecture/);

  // Auto-refresh detects new wiki/entries/*.md files even when .evolve/index.db already exists.
  const entriesDir = join(root, 'wiki', 'entries');
  await writeFile(join(entriesDir, 'initial.md'), [
    '---', 'title: Initial Entry', 'mode: reference', 'status: active',
    'scope: [project]', 'sources: [fixture:initial]', '---', '',
    'Baseline calibration note.', '',
  ].join('\n'));
  assert.equal((await contextJson(root, 'calibration')).references[0].id, 'entries/initial');

  await writeFile(join(entriesDir, 'pulled.md'), [
    '---', 'title: Pulled Valve Spec', 'mode: reference', 'status: active',
    'scope: [project]', 'sources: [fixture:pulled]', '---', '',
    'Verify valve cavitation threshold before release.', '',
  ].join('\n'));
  assert.equal((await contextJson(root, 'cavitation')).references[0].id, 'entries/pulled');

  // wiki ingest --propose stages a governed proposal and surfaces ingested pages in context + wiki get.
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(body);
    const content = requests.length === 1
      ? 'Analyze architecture concept.'
      : '<<<FILE path="wiki/concepts/surge-tank.md">>>\n---\ntype: concept\ntitle: Surge Tank\n---\n\nMitigate waterhammer transient surges in long pipelines.\n<<<END>>>';
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const doc = join(root, 'arch.md');
  await writeFile(doc, '# Hydraulic Architecture\n\nSurge tanks dampen waterhammer transient surges.\n');
  const ingestEnv = {
    ...process.env,
    AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    AGENT_MEMORY_LLM_MODEL: 'fixture-model',
  };
  const ingested = JSON.parse((await run(process.execPath, [cli, '--root', root, 'kb', 'ingest', doc, '--propose'], { env: ingestEnv })).stdout);
  assert.deepEqual(ingested.written, ['wiki/concepts/surge-tank.md']);
  assert.equal(ingested.proposed_changes.length, 1);
  assert.equal(ingested.proposed_changes[0].entry, 'entries/surge-tank');
  assert.equal(ingested.proposed_changes[0].state, 'pending');

  const ctx = await contextJson(root, 'waterhammer');
  assert.equal(ctx.references[0].id, 'concepts/surge-tank');
  assert.equal((await cliJson(root, 'kb', 'get', 'concepts/surge-tank', '--resolved')).id, 'concepts/surge-tank');
});

test('Agent-friendly search strips numeric pollution, uses short IDs, supports compact text, batch get, and q-N:idx provenance', async t => {
  const root = await temp(t);
  await writeFile(join(root, 'solver.ts'), 'export function solveHydraulic(flow: number) {\n  return flow * 1.5;\n}\n');
  await cliJson(root, 'code', 'build');

  const entriesDir = join(root, 'wiki', 'entries');
  await mkdir(entriesDir, { recursive: true });
  const legacyHex = '8c576fc432cea361ff8481e4';
  await writeFile(join(entriesDir, `legacy-${legacyHex}.md`), [
    '---', 'title: Hydraulic gate', 'mode: constraint', 'status: active',
    'scope: [project]', 'sources: [legacy:spec:L1]', '---', '',
    'Validate hydraulic tolerance before solving.', '',
  ].join('\n'));
  const longWikiBody = 'Hydraulic reference guide. ' + 'Detailed hydraulic checklist step. '.repeat(14);
  await writeFile(join(entriesDir, 'hydraulic-long.md'), [
    '---', 'title: Hydraulic Long Guide', 'mode: reference', 'status: active',
    'scope: [project]', 'sources: [docs:hydraulic]', '---', '',
    longWikiBody, '',
  ].join('\n'));
  await cliJson(root, 'kb', 'build');

  const memPrefix = '7ff6dc4c';
  const memSuffix = '99b0c476d5d03cbed8b084fad4b72ce7de134b38141f30f58bac10';
  const memIdA = `${memPrefix}aa${memSuffix}`;
  const memIdB = `${memPrefix}bb${memSuffix}`;
  const longMemContent = 'Hydraulic timeout occurred on worker node 4312. ' + 'Extra trace context. '.repeat(20);
  await cliJson(root, 'kb', 'add', 'Short hydraulic check passed.', '--id', memIdA, '--type', 'verified_fix');
  await cliJson(root, 'kb', 'add', longMemContent, '--id', memIdB, '--type', 'error');

  const tracePath = join(root, '.evolve', 'reads.json');
  const { stdout: rawOut } = await run(process.execPath, [
    cli, '--root', root, 'search', 'hydraulic', '--mode', 'context', '--reads', tracePath,
  ], { encoding: 'utf8' });
  // 默认返回单行紧凑 JSON，无美化缩进空白与数字/调试字段污染。
  assert.equal(rawOut.trim().includes('\n'), false);
  const ctx = JSON.parse(rawOut);
  assert.match(ctx.search_id, /^q-\d+$/);

  const [constraint] = ctx.constraints;
  assert.equal(constraint.id, 'entries/legacy-8c576fc4');
  assert.equal(constraint.idx, 1);
  assert.equal(constraint.rawId, undefined);
  assert.equal(constraint.snippet, undefined);
  assert.equal(constraint.content_sha256, undefined);
  assert.match(constraint.content, /Validate hydraulic tolerance/);

  const [ref] = ctx.references;
  assert.equal(ref.id, 'entries/hydraulic-long');
  assert.equal(ref.idx, 2);
  assert.equal(ref.content, undefined);
  assert.equal(ref.truncated, true);
  assert.equal(ref.score, undefined);

  assert.equal(ctx.episodic.length, 2);
  const shortMem = ctx.episodic.find(item => item.type === 'verified_fix');
  const longMem = ctx.episodic.find(item => item.type === 'error');
  assert.ok(shortMem && longMem);
  // 两位同前缀冲突时自动延长至 10 位唯一前缀。
  assert.notEqual(shortMem.id, longMem.id);
  assert.equal(shortMem.id, memIdA.slice(0, 10));
  assert.equal(longMem.id, memIdB.slice(0, 10));
  assert.equal(shortMem.snippet, undefined);
  assert.equal(shortMem.content, 'Short hydraulic check passed.');
  assert.equal(shortMem.exactValues, undefined);
  assert.equal(shortMem.priority, undefined);
  assert.equal(longMem.content, undefined);
  assert.equal(longMem.truncated, true);

  const [codeHit] = ctx.code;
  assert.match(codeHit.id, /^function:[a-f0-9]{8}$/);
  assert.equal(codeHit.loc, 'solver.ts:1-3');
  assert.equal(codeHit.score, undefined);

  // 支持 --format compact 纯文本输出。
  const { stdout: compactText } = await run(process.execPath, [
    cli, '--root', root, 'search', 'hydraulic', '--mode', 'context', '--format', 'compact',
  ], { encoding: 'utf8' });
  assert.match(compactText, /\[constraints\] \(1\)/);
  assert.match(compactText, /\[truncated\]/);
  assert.match(compactText, /solver\.ts:1-3/);
  assert.doesNotMatch(compactText, /content_sha256|exactValues|priority/);

  // 支持短前缀读取、批量 get、q-N:idx 语法与 --pick 自动关联 from_search_id，并支持直传代码符号 ID。
  const directCode = await cliJson(root, 'kb', 'get', codeHit.id, '--reads', tracePath);
  assert.equal(directCode.path, 'solver.ts');
  assert.match(directCode.content, /solveHydraulic/);
  assert.equal(await cliJson(root, 'kb', 'get', 'function:00000000'), null);

  const batch = await cliJson(root, 'kb', 'get', constraint.id, shortMem.id, codeHit.id, '--reads', tracePath);
  assert.equal(batch.results.length, 3);
  assert.equal(batch.results[0].id, `entries/legacy-${legacyHex}`);
  assert.equal(batch.results[1].id, memIdA);
  assert.equal(batch.results[2].path, 'solver.ts');

  const pickedRefAndCode = await cliJson(root, 'kb', 'get', `${ctx.search_id}:${ref.idx}`, `${ctx.search_id}:${codeHit.idx}`, '--reads', tracePath);
  assert.equal(pickedRefAndCode.results[0].content.trim(), longWikiBody.trim());
  assert.equal(pickedRefAndCode.results[1].path, 'solver.ts');
  assert.match(pickedRefAndCode.results[1].content, /solveHydraulic/);

  const pickedByFlag = await cliJson(root, 'kb', 'get', '--pick', String(longMem.idx), '--from-search', ctx.search_id, '--reads', tracePath);
  assert.equal(pickedByFlag.content, longMemContent.trim());

  const savedReads = JSON.parse(await readFile(tracePath, 'utf8'));
  assert.ok(savedReads.reads.some(r => r.kind === 'wiki' && r.id === 'entries/hydraulic-long' && r.from_search_id));
  assert.ok(savedReads.reads.some(r => r.kind === 'memory' && r.id === memIdB && r.from_search_id));
  assert.ok(savedReads.reads.some(r => r.kind === 'code' && r.from_search_id));
});

test('CodeGraph recovers interrupted builds, degrades read locks cleanly, and syncs clean git trees', async t => {
  const { createRequire } = await import('node:module');
  const { spawn } = await import('node:child_process');
  const sdk = createRequire(import.meta.url)('@colbymchenry/codegraph');

  // 1. e2e: evolve code sync 可初始化空索引；非法子命令报错。
  const syncRoot = await temp(t);
  await writeFile(join(syncRoot, 'alpha.ts'), 'export function alphaOne() { return 1; }\n');
  const synced = await cliJson(syncRoot, 'code', 'sync');
  assert.equal(synced.filesAdded, 1);
  await assert.rejects(cliJson(syncRoot, 'code', 'status'), /Unknown code command/);

  // 2. 模拟首次建库中途被强杀：a.ts 已落库但版本戳缺失，b.ts 尚未索引。
  const brokenRoot = await temp(t);
  await writeFile(join(brokenRoot, 'b.ts'), 'export function helperTarget() { return 7; }\n');
  await writeFile(join(brokenRoot, 'a.ts'), "import { helperTarget } from './b';\nexport function callerEntry() { return helperTarget(); }\n");
  const partial = sdk.CodeGraph.initSync(brokenRoot);
  await partial.indexFiles(['a.ts']);
  partial.close();
  await writeFile(join(brokenRoot, '.codegraph', 'evolve-build.json'), JSON.stringify({ state: 'building', pid: 999999 }));

  const recovered = new CodeGraph(brokenRoot, { autoRefresh: true });
  const [targetHit] = await recovered.search('helperTarget');
  assert.ok(targetHit, 'expected helperTarget after recovery');
  const callers = await recovered.neighbors(targetHit.node.id, 'callers');
  assert.ok(callers.some(({ node }) => node.name === 'callerEntry'), 'expected cross-file caller edge after recovery');
  const buildState = JSON.parse(await readFile(join(brokenRoot, '.codegraph', 'evolve-build.json'), 'utf8'));
  assert.equal(buildState.state, 'ready');

  // 3. 并发写锁与外部 codegraph.lock 持有期间，autoRefresh 读取应快速降级为只读 WAL 快照且不破坏索引，死锁/超时锁应被自动清理。
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { sleeper.kill(); } catch {} });
  const lockPath = join(brokenRoot, '.codegraph', 'evolve-write.lock');
  const sdkLockPath = join(brokenRoot, '.codegraph', 'codegraph.lock');
  await writeFile(lockPath, JSON.stringify({ pid: sleeper.pid, startedAt: Date.now() }));
  assert.equal(CodeGraph.hasActiveLock(brokenRoot), true);
  const snapshotHits = await recovered.search('callerEntry');
  assert.equal(snapshotHits[0].node.name, 'callerEntry');
  await rm(lockPath, { force: true });

  // 3b. 外部 codegraph.lock 持有期间，即使存在 building 标记也不应触发 recreate 删库，且 e2e search 应直接回退快照返回知识与代码结果。
  await writeFile(sdkLockPath, String(sleeper.pid));
  await writeFile(join(brokenRoot, '.codegraph', 'evolve-build.json'), JSON.stringify({ state: 'building', pid: sleeper.pid, startedAt: Date.now() }));
  await mkdir(join(brokenRoot, 'wiki'), { recursive: true });
  await writeFile(join(brokenRoot, 'wiki', 'caller-guide.md'), '# Caller Guide\n\nInspect callerEntry before editing.\n');
  await evolveJson(brokenRoot, 'kb', 'build');
  assert.equal(CodeGraph.hasActiveLock(brokenRoot), true);
  const sdkLockedHits = await recovered.search('callerEntry');
  assert.equal(sdkLockedHits[0].node.name, 'callerEntry');
  const mixedContext = await evolveJson(brokenRoot, 'search', 'callerEntry', '--mode', 'context');
  assert.equal(mixedContext.references.length, 1);
  assert.equal(mixedContext.code[0].title, 'callerEntry');
  await rm(sdkLockPath, { force: true });
  await writeFile(join(brokenRoot, '.codegraph', 'evolve-build.json'), JSON.stringify({ state: 'ready', completedAt: Date.now() }));

  sleeper.kill();
  await writeFile(lockPath, JSON.stringify({ pid: 99999999, startedAt: 0 }));
  assert.equal(CodeGraph.hasActiveLock(brokenRoot), false);
  await recovered.sync();

  // 4. Git 干净树快路径不遗漏提交或本地修改。
  const gitRoot = await temp(t);
  const git = (...args) => run('git', args, { cwd: gitRoot });
  await git('init', '-q');
  await git('config', 'user.name', 'CodeGraph Test');
  await git('config', 'user.email', 'codegraph-test@example.invalid');
  await writeFile(join(gitRoot, 'svc.ts'), 'export function cleanAlpha() { return 1; }\n');
  await git('add', '.');
  await git('commit', '-qm', 'Initial commit');
  const gitCode = new CodeGraph(gitRoot, { autoRefresh: true });
  assert.equal((await gitCode.search('cleanAlpha'))[0].node.name, 'cleanAlpha');
  assert.equal((await gitCode.search('cleanAlpha'))[0].node.name, 'cleanAlpha');
  await writeFile(join(gitRoot, 'svc.ts'), 'export function cleanOmega() { return 2; }\n');
  assert.equal((await gitCode.search('cleanOmega'))[0].node.name, 'cleanOmega');
  await git('checkout', '--', 'svc.ts');
  assert.equal((await gitCode.search('cleanAlpha'))[0].node.name, 'cleanAlpha');
  assert.deepEqual(await gitCode.search('cleanOmega'), []);

  // 5. build() 自动幂等维护 .git/info/exclude 忽略内部目录，超大/超脏阈值触发 autoRefresh 只读快照降级且不误跳过不完整构建。
  await mkdir(join(gitRoot, '.evolve'), { recursive: true });
  await writeFile(join(gitRoot, '.evolve', 'ignored.ts'), 'export function hiddenEvolveSymbol() { return 99; }\n');
  await gitCode.build();
  const gitExclude = await readFile(join(gitRoot, '.git', 'info', 'exclude'), 'utf8');
  assert.match(gitExclude, /\.evolve\//);
  assert.match(gitExclude, /\.agent-memory\//);
  assert.match(gitExclude, /\.workflow\//);
  await gitCode.sync();
  const gitExcludeAfterSync = await readFile(join(gitRoot, '.git', 'info', 'exclude'), 'utf8');
  assert.equal((gitExcludeAfterSync.match(/evolve:codegraph-ignore:start/g) ?? []).length, 1);
  assert.deepEqual(await gitCode.search('hiddenEvolveSymbol'), []);

  await writeFile(join(gitRoot, 'svc.ts'), 'export function deferredBeta() { return 3; }\n');
  const deferredByFiles = new CodeGraph(gitRoot, { autoRefresh: true, autoRefreshMaxFiles: 1 });
  assert.equal((await deferredByFiles.search('cleanAlpha'))[0].node.name, 'cleanAlpha');
  assert.deepEqual(await deferredByFiles.search('deferredBeta'), []);
  const deferredByDirty = new CodeGraph(gitRoot, { autoRefresh: true, autoRefreshMaxDirtyPaths: 1 });
  assert.deepEqual(await deferredByDirty.search('deferredBeta'), []);
  const deferredByBytes = new CodeGraph(gitRoot, { autoRefresh: true, autoRefreshMaxDbBytes: 1 });
  assert.deepEqual(await deferredByBytes.search('deferredBeta'), []);
  await deferredByFiles.sync();
  assert.equal((await deferredByFiles.search('deferredBeta'))[0].node.name, 'deferredBeta');

  // 不完整构建（evolve-build.json: building）即使触发阈值也不应被降级跳过，必须触发恢复。
  await writeFile(join(gitRoot, 'svc.ts'), 'export function recoveredGamma() { return 4; }\n');
  await writeFile(join(gitRoot, '.codegraph', 'evolve-build.json'), JSON.stringify({ state: 'building', pid: 999999 }));
  assert.equal((await deferredByFiles.search('recoveredGamma'))[0].node.name, 'recoveredGamma');

  // 6. CodeGraph.refresh() 与 session create 应复用干净树快路径、遵守 autoRefresh 阈值，并在持锁期间快速退避。
  await git('add', '.');
  await git('commit', '-qm', 'Clean snapshot');
  await gitCode.sync();
  const syncStateBefore = JSON.parse(await readFile(join(gitRoot, '.codegraph', 'evolve-sync.json'), 'utf8'));
  await gitCode.refresh();
  assert.equal((await evolveJson(gitRoot, 'session', 'create', 'Clean repo session', '--actor', 'tester', '--id', 'clean-skip-check')).status, 'open');
  const syncStateAfter = JSON.parse(await readFile(join(gitRoot, '.codegraph', 'evolve-sync.json'), 'utf8'));
  assert.equal(syncStateAfter.updatedAt, syncStateBefore.updatedAt);

  await writeFile(join(gitRoot, 'svc.ts'), 'export function deferredRefreshDelta() { return 5; }\n');
  await deferredByFiles.refresh();
  await deferredByDirty.refresh();
  await deferredByBytes.refresh();
  assert.deepEqual(await deferredByFiles.search('deferredRefreshDelta'), []);

  const refreshLockHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { refreshLockHolder.kill(); } catch {} });
  const gitSdkLockPath = join(gitRoot, '.codegraph', 'codegraph.lock');
  await writeFile(gitSdkLockPath, String(refreshLockHolder.pid));
  assert.equal(CodeGraph.hasActiveLock(gitRoot), true);
  try {
    await gitCode.refresh();
    assert.equal((await evolveJson(gitRoot, 'session', 'create', 'Locked repo session', '--actor', 'tester', '--id', 'locked-refresh-check')).status, 'open');
    assert.deepEqual(await gitCode.search('deferredRefreshDelta'), []);
  } finally {
    await rm(gitSdkLockPath, { force: true });
    refreshLockHolder.kill();
  }
});

test('CodeGraph.refresh() and unifiedSearch defer uninitialized oversized Git repos cleanly', async t => {
  const root = await temp(t);
  await run('git', ['init', '-q'], { cwd: root });
  await run('git', ['config', 'user.name', 'CodeGraph Test'], { cwd: root });
  await run('git', ['config', 'user.email', 'codegraph-test@example.invalid'], { cwd: root });
  await writeFile(join(root, 'a.ts'), 'export function largeAlpha() { return 1; }\n');
  await writeFile(join(root, 'b.ts'), 'export function largeBeta() { return 2; }\n');
  await mkdir(join(root, 'wiki'), { recursive: true });
  await writeFile(join(root, 'wiki', 'guide.md'), '# Large Repo Guide\n\nCheck largeAlpha design notes.\n');
  await evolveJson(root, 'kb', 'build');

  assert.equal(CodeGraph.shouldDeferInitialAutoBuild(root), false);
  await new CodeGraph(root, { autoRefreshMaxFiles: 2 }).refresh();
  assert.equal(existsSync(join(root, '.codegraph')), false);
  await new CodeGraph(root, { autoRefreshMaxDirtyPaths: 2 }).refresh();
  assert.equal(existsSync(join(root, '.codegraph')), false);

  const deferredCode = new CodeGraph(root, { autoRefresh: true, autoRefreshMaxFiles: 2 });
  await assert.rejects(deferredCode.search('largeAlpha'), error => error instanceof CodeIndexDeferredError);

  const wiki = new Wiki(root);
  const memory = new MemoryStore(':memory:');
  t.after(() => memory.close());
  const kb = new KnowledgeStore([{ scope: 'project', wiki, memory }]);
  const mixed = await unifiedSearch({ kb, code: deferredCode }, 'largeAlpha', { from: 'all', mode: 'context' });
  assert.equal(mixed.references.length, 1);
  assert.deepEqual(mixed.code, []);
  assert.equal(existsSync(join(root, '.codegraph')), false);

  // EVOLVE_SKIP_CODEGRAPH_REFRESH=1 应在所有路径跳过增量构建/同步，并在已有快照可用时只读复用。
  const prevSkip = process.env.EVOLVE_SKIP_CODEGRAPH_REFRESH;
  process.env.EVOLVE_SKIP_CODEGRAPH_REFRESH = '1';
  try {
    await new CodeGraph(root).refresh();
    assert.equal(existsSync(join(root, '.codegraph')), false);
    await assert.rejects(new CodeGraph(root, { autoRefresh: true }).search('largeAlpha'), error => error instanceof CodeIndexDeferredError);
  } finally {
    if (prevSkip === undefined) delete process.env.EVOLVE_SKIP_CODEGRAPH_REFRESH;
    else process.env.EVOLVE_SKIP_CODEGRAPH_REFRESH = prevSkip;
  }

  // 构建索引后开启 EVOLVE_SKIP_CODEGRAPH_REFRESH=1，脏工作区也不得触发同步，查询复用旧快照。
  await new CodeGraph(root).build();
  await writeFile(join(root, 'a.ts'), 'export function skippedDelta() { return 3; }\n');
  process.env.EVOLVE_SKIP_CODEGRAPH_REFRESH = '1';
  try {
    const codeSkip = new CodeGraph(root, { autoRefresh: true });
    await codeSkip.refresh();
    assert.equal((await codeSkip.search('largeAlpha'))[0].node.name, 'largeAlpha');
    assert.deepEqual(await codeSkip.search('skippedDelta'), []);
  } finally {
    if (prevSkip === undefined) delete process.env.EVOLVE_SKIP_CODEGRAPH_REFRESH;
    else process.env.EVOLVE_SKIP_CODEGRAPH_REFRESH = prevSkip;
  }

  // 存在 .evolve/skills 隔离布局时，ensureGitLocalExcludes 应放行 .evolve/skills/ 与 .evolve/agents/。
  await mkdir(join(root, '.evolve', 'skills'), { recursive: true });
  await new CodeGraph(root).sync();
  const isolatedExclude = await readFile(join(root, '.git', 'info', 'exclude'), 'utf8');
  assert.match(isolatedExclude, /\.evolve\/\*/);
  assert.match(isolatedExclude, /!\.evolve\/skills\//);
  assert.match(isolatedExclude, /!\.evolve\/agents\//);
});

test('HTTP search server blocks DNS rebinding/CORS, resolveSkillEntry rejects traversal, and wiki.ingest strips protected frontmatter', async t => {
  const root = await temp(t);
  await mkdir(join(root, 'wiki'), { recursive: true });
  await writeFile(join(root, 'wiki', 'note.md'), '# Note\n\nContent\n');
  const wiki = new Wiki(root);
  wiki.build();

  const server = createSearchServer({ wiki });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const port = server.address().port;

  const sendRaw = headers => new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/search?q=Note', headers }, res => {
      res.resume();
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', rejectReq);
    req.end();
  });

  const okRes = await sendRaw({ Host: `127.0.0.1:${port}` });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
  assert.equal((await sendRaw({ Host: 'evil.example' })).status, 403);
  assert.equal((await sendRaw({ Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await sendRaw({ Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' })).status, 403);

  // SEC-13: traversal skillId must throw before probing paths
  assert.throws(() => resolveSkillEntry(root, '../../evil'), /Invalid Skill ID/);
  assert.throws(() => resolveSkillEntry(root, 'ew-ok/../bad'), /Invalid Skill ID/);

  // SEC-15: wiki.ingest strips protected frontmatter fields (locked/status/mode) and rejects symlinks
  const doc = join(root, 'input.md');
  await writeFile(doc, '# Ingest Source\n\nReusable design insight.');
  let call = 0;
  const fakeLlm = {
    async chat() {
      call++;
      if (call === 1) return 'Analysis summary';
      if (call === 2) {
        return '<<<FILE path="wiki/concepts/security-note.md">>>\n---\ntitle: Security Note\ntype: concept\nlocked: true\nstatus: deprecated\nmode: constraint\n---\n\nProtected body.\n<<<END>>>';
      }
      return '';
    },
  };
  await wiki.ingest(doc, { llm: fakeLlm });
  const generated = await readFile(join(root, 'wiki', 'concepts', 'security-note.md'), 'utf8');
  assert.doesNotMatch(generated, /^locked:/m);
  assert.doesNotMatch(generated, /^status:/m);
  assert.doesNotMatch(generated, /^mode:/m);

  const linkPath = join(root, 'link-input.md');
  let symlinkCreated = false;
  try {
    await symlink(doc, linkPath);
    symlinkCreated = true;
  } catch (error) {
    if (error?.code !== 'EPERM') throw error;
  }
  if (symlinkCreated) {
    await assert.rejects(() => wiki.ingest(linkPath, { llm: fakeLlm }), /non-symlink/);
  }
});

test('evolve update protects locally self-evolved Skills, preserves project_sync custom Skills, and avoids unconfigured user dirs', async t => {
  const root = await temp(t);
  const home = await temp(t);
  const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
  const git = (...args) => run('git', args, { cwd: root, env });
  const evolve = async (...args) => JSON.parse(
    (await run(process.execPath, [workflowCli, ...args], { cwd: root, encoding: 'utf8', env })).stdout,
  );

  await git('init', '-q');
  await git('config', 'user.name', 'Evolve test');
  await git('config', 'user.email', 'evolve@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  await writeFile(join(root, '.gitignore'), '.evolve/*\n!.evolve/skills/\n!.evolve/agents/\n');
  await git('add', '.gitignore');
  await git('commit', '-qm', 'init');

  // Pre-existing non-Evolve user skill directories must NOT be hijacked by `evolve update`.
  await mkdir(join(home, '.claude', 'skills', 'unrelated-tool-skill'), { recursive: true });
  await writeFile(join(home, '.claude', 'skills', 'unrelated-tool-skill', 'SKILL.md'), '---\nname: unrelated-tool-skill\n---\n');
  await mkdir(join(home, '.codex', 'skills'), { recursive: true });

  await evolve('skill', 'install', '--scope', 'project', '--host', 'evolve', '--yes');
  await evolve('skill', 'link', '--host', 'agy');

  const firstUpdate = await evolve('update');
  assert.deepEqual(firstUpdate.scopes, ['project']);
  assert.equal(firstUpdate.mode, 'detected');
  await assert.rejects(access(join(home, '.claude', 'skills', 'ew-orchestrate')), { code: 'ENOENT' });
  await assert.rejects(access(join(home, '.codex', 'skills', 'ew-orchestrate')), { code: 'ENOENT' });
  await access(join(home, '.claude', 'skills', 'unrelated-tool-skill', 'SKILL.md'));

  // 1) Local Evolve learning inside ew-knowledge
  const knowSkill = join(root, '.evolve', 'skills', 'ew-knowledge', 'SKILL.md');
  await writeFile(
    knowSkill,
    (await readFile(knowSkill, 'utf8')) + '\n<!-- evolve:learning:0123456789abcdef0123 -->\nAlways verify before pruning.\n<!-- /evolve:learning -->\n',
  );
  await mkdir(join(root, '.evolve', 'skills', 'ew-knowledge', 'references', 'learnings'), { recursive: true });
  await writeFile(
    join(root, '.evolve', 'skills', 'ew-knowledge', 'references', 'learnings', '0123456789abcdef0123.md'),
    '# Skill learning\n\nAlways verify before pruning.\n',
  );

  // 2) Higher local semver on ew-impeccable
  const impSkill = join(root, '.evolve', 'skills', 'ew-impeccable', 'SKILL.md');
  const impRaw = await readFile(impSkill, 'utf8');
  await writeFile(impSkill, impRaw.replace(/^version:\s*\S+/m, 'version: 99.0.0') + '\n<!-- evolved-patch -->\n');

  // 3) Custom project Skill + step patch inside .evolve/skills -> synced via `evolve skill sync`
  await mkdir(join(root, '.evolve', 'skills', 'custom-evolved-skill'), { recursive: true });
  await writeFile(
    join(root, '.evolve', 'skills', 'custom-evolved-skill', 'SKILL.md'),
    '---\nname: custom-evolved-skill\ndescription: Custom project workflow.\nsession-mode: none\nversion: 0.1.0\n---\n# Custom\n',
  );
  const execStep = join(root, '.evolve', 'skills', 'ew-orchestrate', 'steps', 'ew-execute', 'SKILL.md');
  await writeFile(execStep, (await readFile(execStep, 'utf8')) + '\n<!-- evolved-step-note -->\n');

  const synced = await evolve('skill', 'sync', '--scope', 'project');
  assert.equal(synced.status, 'synced');
  assert.equal(synced.source_dir, join(root, '.evolve', 'skills'));
  assert.ok(synced.skills.includes('custom-evolved-skill'));
  await access(join(root, '.agents', 'skills', 'custom-evolved-skill', 'SKILL.md'));

  // 4) 3-way divergence on project codex target (different baseline sha256 AND different disk content)
  await evolve('skill', 'install', '--scope', 'project', '--host', 'codex', '--skill', 'ew-knowledge', '--yes');
  const manifestPath = join(root, '.evolve', 'install-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const codexKey = join(root, '.codex', 'skills');
  manifest.targets[codexKey].skills['ew-knowledge'].sha256 = 'a'.repeat(64);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const codexKnow = join(root, '.codex', 'skills', 'ew-knowledge', 'SKILL.md');
  await writeFile(codexKnow, (await readFile(codexKnow, 'utf8')) + '\n# custom codex tweak\n');

  // Status classifies locally evolved shipped Skills as `locally_modified` and excludes `project_sync` custom Skills from `retired`.
  const status = await evolve('skill', 'status', '--scope', 'project');
  const evolveStatus = status.targets.find(item => item.host === 'evolve');
  assert.equal(evolveStatus.skills.find(item => item.name === 'ew-knowledge').status, 'locally_modified');
  assert.equal(evolveStatus.skills.find(item => item.name === 'ew-impeccable').status, 'locally_modified');
  assert.equal(evolveStatus.skills.find(item => item.name === 'ew-orchestrate').status, 'locally_modified');
  assert.equal(evolveStatus.skills.some(item => item.name === 'custom-evolved-skill' && item.status === 'retired'), false);
  assert.deepEqual(evolveStatus.synced_skills, ['custom-evolved-skill']);
  assert.equal(evolveStatus.summary.retired, 0);
  const codexStatus = status.targets.find(item => item.host === 'codex');
  assert.equal(codexStatus.skills.find(item => item.name === 'ew-knowledge').status, 'locally_modified');

  // `evolve update` preserves all self-evolved Skills, never prunes `custom-evolved-skill`, and keeps codex 3-way edit.
  const updated = await evolve('update');
  assert.ok(updated.skills.preserved.includes('ew-knowledge'));
  assert.ok(updated.skills.preserved.includes('ew-impeccable'));
  assert.ok(updated.skills.preserved.includes('ew-orchestrate'));
  assert.ok(!updated.skills.upgraded.includes('ew-knowledge'));
  assert.ok(!updated.skills.upgraded.includes('ew-impeccable'));
  assert.ok(!updated.skills.upgraded.includes('ew-orchestrate'));
  assert.ok(!updated.skills.pruned.includes('custom-evolved-skill'));
  assert.ok(updated.warnings?.some(w => w.includes('--force')));
  await access(join(root, '.evolve', 'skills', 'ew-knowledge', 'references', 'learnings', '0123456789abcdef0123.md'));
  await access(join(root, '.evolve', 'skills', 'custom-evolved-skill', 'SKILL.md'));
  await access(join(root, '.agents', 'skills', 'custom-evolved-skill', 'SKILL.md'));
  assert.match(await readFile(impSkill, 'utf8'), /<!-- evolved-patch -->/);
  assert.match(await readFile(execStep, 'utf8'), /<!-- evolved-step-note -->/);
  assert.match(await readFile(codexKnow, 'utf8'), /# custom codex tweak/);

  // Explicit `--force` still overrides when requested.
  const forced = await evolve('update', '--scope', 'project', '--host', 'codex', '--skill', 'ew-knowledge', '--force');
  assert.ok(forced.skills.upgraded.includes('ew-knowledge'));
  assert.doesNotMatch(await readFile(codexKnow, 'utf8'), /# custom codex tweak/);
});

test('Plugin update preserves mixed instructions, retains full plugin skills on partial update, and protects plugin learnings', async t => {
  const root = await temp(t);
  const home = await temp(t);
  const workflowCli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
  const evolve = async (...args) => JSON.parse(
    (await run(process.execPath, [workflowCli, ...args], { cwd: root, encoding: 'utf8', env })).stdout,
  );

  // Coexist loose skills + plugins in the same repository (AGENTS.md and CLAUDE.md).
  await evolve('skill', 'install', '--scope', 'project', '--host', 'evolve', '--yes');
  await evolve('skill', 'install', '--scope', 'project', '--host', 'claude', '--yes');
  await evolve('skill', 'install', '--plugin', '--scope', 'project', '--host', 'codex', '--yes');
  await evolve('skill', 'install', '--plugin', '--scope', 'project', '--host', 'claude', '--yes');

  const afterMixedUpdate = await evolve('update', '--scope', 'project');
  assert.equal(afterMixedUpdate.status, 'updated');
  const agentsMd = await readFile(join(root, 'AGENTS.md'), 'utf8');
  const claudeMd = await readFile(join(root, 'CLAUDE.md'), 'utf8');
  assert.match(agentsMd, /\.evolve\/skills\//);
  assert.match(agentsMd, /\.codex\/plugins\/self-evolving-workflow\/skills\//);
  assert.match(claudeMd, /\.claude\/skills\//);
  assert.match(claudeMd, /\.claude\/plugins\/self-evolving-workflow\/skills\//);
  const mixedStatus = await evolve('skill', 'status', '--scope', 'project');
  assert.equal(mixedStatus.targets.find(item => item.host === 'evolve').instructions_status, 'up_to_date');
  assert.equal(mixedStatus.targets.find(item => item.host === 'claude').instructions_status, 'up_to_date');

  // Partial update `evolve update ew-impeccable` must NOT strip the other shipped skills out of installed plugins.
  const partialUpdate = await evolve('update', '--scope', 'project', 'ew-impeccable');
  assert.equal(partialUpdate.status, 'updated');
  await access(join(root, '.claude', 'plugins', 'self-evolving-workflow', 'skills', 'ew-orchestrate', 'SKILL.md'));
  await access(join(root, '.claude', 'plugins', 'self-evolving-workflow', 'skills', 'ew-knowledge', 'SKILL.md'));
  await access(join(root, '.codex', 'plugins', 'self-evolving-workflow', 'skills', 'ew-orchestrate', 'SKILL.md'));

  // Local learning inside an installed plugin protects it from silent overwrite during `evolve update`.
  const codexPluginKnow = join(root, '.codex', 'plugins', 'self-evolving-workflow', 'skills', 'ew-knowledge');
  await mkdir(join(codexPluginKnow, 'references', 'learnings'), { recursive: true });
  await writeFile(join(codexPluginKnow, 'references', 'learnings', 'plugin-learning.md'), '# Learned inside plugin\n');
  const pluginStatusBefore = await evolve('skill', 'status', '--plugin', '--scope', 'project', '--host', 'codex');
  assert.equal(pluginStatusBefore.targets[0].status, 'locally_modified');

  const preservedPluginUpdate = await evolve('update', '--scope', 'project');
  assert.ok(preservedPluginUpdate.plugins.preserved.includes('project:codex'));
  await access(join(codexPluginKnow, 'references', 'learnings', 'plugin-learning.md'));
});
