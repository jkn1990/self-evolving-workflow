import assert from 'node:assert/strict';
import { execFileSync, execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { bindWorkflowSkill, workflowBlob, readWorkflowLink, projectSkillRoots, workflowHead, discoverWorkflowCommands } from '../dist/workflow-skills.js';
import { resolveBindingCommit } from '../dist/skill-snapshot/resolve.js';
import { objectStoreEnv, snapshotStore, snapshotWriteEnv } from '../dist/skill-snapshot/store.js';
import { draftSkillAddition } from '../dist/skill-addition.js';
import { DatabaseSync } from '../dist/common.js';

const execute = promisify(execFile);
const skillsModule = new URL('../dist/workflow-skills.js', import.meta.url).href;
const storeModule = new URL('../dist/skill-snapshot/store.js', import.meta.url).href;
const cli = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const original = '---\nname: example\ndescription: Test package\nrequired_links: [references/guide.md]\n---\n\n# Example\n\n[Guide](references/guide.md)\n';

function fixture(t, format = 'sha1') {
  const root = mkdtempSync(join(tmpdir(), 'skill-snapshot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, EVOLVE_SKIP_CODEGRAPH_REFRESH: '1' };
  delete env.EVOLVE_SKILL_SNAPSHOT_MODE;
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const write = (path, bytes) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), bytes); };
  git('init', '-q', '--object-format=' + format);
  git('config', 'user.name', 'Snapshot test'); git('config', 'user.email', 'snapshot@example.invalid');
  git('config', 'core.autocrlf', 'false');
  write('.gitignore', '/.evolve/\n'); write('outside.txt', 'outside');
  git('add', '.gitignore', 'outside.txt'); git('commit', '-qm', 'Baseline');
  const install = (base = 'skills/example') => { write(base + '/SKILL.md', original); write(base + '/references/guide.md', '# Guide\n'); };
  const run = (code, extra = {}, cwd = root) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd, env: { ...env, ...extra }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }));
  const bind = (extra = {}, cwd = root) => run(`import {bindWorkflowSkill} from ${JSON.stringify(skillsModule)}; console.log(JSON.stringify(bindWorkflowSkill('.', 'example')));`, extra, cwd);
  const evolve = (...args) => JSON.parse(execFileSync(process.execPath, [cli, '--root', root, ...args], {
    cwd: root, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }));
  return { root, env, git, write, install, run, bind, evolve };
}

function storeGit(f, ...args) {
  const store = snapshotStore(f.root);
  return execFileSync('git', ['--git-dir=' + store, ...args], {
    cwd: f.root, env: snapshotWriteEnv(store), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

test('untracked and ignored packages bind in fresh processes with required links and no project pollution', t => {
  for (const base of ['skills/example', '.evolve/skills/example']) {
    const f = fixture(t); f.install(base);
    const index = readFileSync(join(f.root, '.git/index')); const indexStat = statSync(join(f.root, '.git/index')).mtimeMs;
    const status = f.git('--no-optional-locks', 'status', '--porcelain'); const refs = f.git('for-each-ref'); const log = f.git('log', '--oneline');
    const skill = f.bind();
    assert.equal(skill.package_path, base);
    assert.throws(() => f.git('cat-file', '-e', skill.commit));
    const read = f.run(`import {readWorkflowLink} from ${JSON.stringify(skillsModule)}; console.log(JSON.stringify(readWorkflowLink('.', ${JSON.stringify(skill)}, 'SKILL.md', 'references/guide.md')));`);
    assert.equal(read.markdown, '# Guide\n');
    assert.equal(storeGit(f, 'show', skill.commit + ':' + base + '/SKILL.md'), original.trim());
    assert.deepEqual(readFileSync(join(f.root, '.git/index')), index);
    assert.equal(statSync(join(f.root, '.git/index')).mtimeMs, indexStat);
    assert.equal(f.git('--no-optional-locks', 'status', '--porcelain'), status);
    assert.equal(f.git('for-each-ref'), refs); assert.equal(f.git('log', '--oneline'), log);
    assert.equal(existsSync(join(snapshotStore(f.root), 'objects/info/alternates')), false);
  }
});

test('snapshot identity ignores HEAD, author and committer environment; auto returns HEAD after commit', t => {
  const f = fixture(t); f.install();
  const a = f.bind();
  const count = storeGit(f, 'count-objects', '-v');
  const b = f.bind({ GIT_AUTHOR_NAME: 'Other', GIT_COMMITTER_NAME: 'Other', GIT_AUTHOR_DATE: '@1700000000 +0300', GIT_COMMITTER_DATE: '@1800000000 -0200',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'i18n.commitEncoding', GIT_CONFIG_VALUE_0: 'ISO-8859-1' });
  assert.equal(a.commit, b.commit); assert.equal(storeGit(f, 'count-objects', '-v'), count);
  f.write('outside.txt', 'new HEAD'); f.git('commit', '-qam', 'Unrelated');
  assert.equal(f.bind().commit, a.commit);
  assert.equal(storeGit(f, 'rev-list', '--parents', '-n', '1', a.commit), a.commit);
  f.git('add', 'skills'); f.git('commit', '-qm', 'Commit package');
  assert.equal(f.bind().commit, f.git('rev-parse', 'HEAD'));
  assert.equal(f.bind({ EVOLVE_SKILL_SNAPSHOT_MODE: 'snapshot' }).commit, a.commit);
});

test('modified tracked blobs and deletions build in a fresh store and preserve historical bytes', t => {
  const f = fixture(t); f.install(); f.git('add', 'skills'); f.git('commit', '-qm', 'Package');
  f.write('skills/example/SKILL.md', original + '\nNew\n');
  const a = f.bind();
  f.write('skills/example/SKILL.md', original + '\nLater\n');
  rmSync(join(f.root, 'skills/example/references/guide.md'));
  const b = resolveBindingCommit(f.root, projectSkillRoots);
  assert.notEqual(a.commit, b);
  assert.equal(readWorkflowLink(f.root, a, 'SKILL.md', 'references/guide.md').markdown, '# Guide\n');
  assert.match(workflowBlob(f.root, a.commit, a.package_path + '/SKILL.md').toString(), /New/);
  assert.throws(() => workflowBlob(f.root, b, a.package_path + '/references/guide.md'), /unavailable/);
  assert.throws(() => f.bind(), /unavailable/);
  rmSync(join(f.root, 'skills'), { recursive: true });
  const deleted = resolveBindingCommit(f.root, projectSkillRoots);
  assert.equal(storeGit(f, 'ls-tree', '-r', deleted), '');
  assert.throws(() => f.bind(), /Workflow package is unavailable/);
});

test('head mode, HEAD-only discovery and validation preserve their existing meanings', t => {
  const f = fixture(t); f.install();
  assert.throws(() => f.bind({ EVOLVE_SKILL_SNAPSHOT_MODE: 'head' }), /Workflow package is unavailable/);
  assert.deepEqual(discoverWorkflowCommands(f.root), []);
  assert.throws(() => f.evolve('skill', 'validate', 'example'), /Workflow package is unavailable/);
  f.git('add', 'skills'); f.git('commit', '-qm', 'Package');
  const head = workflowHead(f.root);
  f.write('skills/example/SKILL.md', original + '\nDirty\n');
  const snapshot = f.bind(); const old = f.bind({ EVOLVE_SKILL_SNAPSHOT_MODE: 'head' });
  assert.equal(old.commit, head);
  assert.equal(workflowBlob(f.root, head, 'outside.txt').toString(), 'outside');
  assert.throws(() => workflowBlob(f.root, snapshot.commit, 'outside.txt'), /unavailable/);
  const read = f.run(`import {workflowBlob} from ${JSON.stringify(skillsModule)}; console.log(JSON.stringify(workflowBlob('.', '${snapshot.commit}', 'skills/example/SKILL.md').toString()));`, { EVOLVE_SKILL_SNAPSHOT_MODE: 'head' });
  assert.match(read, /Dirty/);
  assert.equal(f.evolve('skill', 'validate', 'example').commit, head);
  assert.throws(() => f.evolve('skill', 'validate', 'example', '--working-tree'), /differ|uncommitted|drift|changed/i);
});

test('auto compares Git-normalized content rather than index status, preserving checkout conversions and ignored tracked packages', t => {
  const f = fixture(t); f.install('.evolve/skills/example');
  f.write('.gitattributes', '*.md text eol=crlf\n');
  f.git('add', '.gitattributes'); f.git('add', '-f', '.evolve/skills'); f.git('commit', '-qm', 'Package');
  const head = f.git('rev-parse', 'HEAD');
  f.write('.evolve/skills/example/SKILL.md', original.replaceAll('\n', '\r\n'));
  f.write('.evolve/skills/example/references/guide.md', '# Guide\r\n');
  assert.equal(f.bind().commit, head);
  f.write('.evolve/skills/example/SKILL.md', original + '\nStaged\n'); f.git('add', '-f', '.evolve/skills/example/SKILL.md');
  f.write('.evolve/skills/example/SKILL.md', original);
  const index = readFileSync(join(f.root, '.git/index'));
  assert.equal(f.bind().commit, head);
  assert.deepEqual(readFileSync(join(f.root, '.git/index')), index);
  f.write('.evolve/skills/example/SKILL.md', original + '\nActual difference\n');
  assert.notEqual(f.bind().commit, head);
});

test('indexed attributes normalize missing-worktree rules without changing the project index', t => {
  const f = fixture(t);
  f.write('.gitattributes', '*.md text eol=lf\n'); f.git('add', '.gitattributes');
  rmSync(join(f.root, '.gitattributes'));
  f.install();
  f.write('skills/example/SKILL.md', original.replaceAll('\n', '\r\n'));
  const index = readFileSync(join(f.root, '.git/index'));
  const skill = f.bind();
  assert.equal(workflowBlob(f.root, skill.commit, 'skills/example/SKILL.md').toString(), original);
  assert.deepEqual(readFileSync(join(f.root, '.git/index')), index);
  storeGit(f, 'fsck', '--connectivity-only');

  const auto = fixture(t); auto.install();
  const crlf = original.replaceAll('\n', '\r\n');
  auto.write('skills/example/SKILL.md', crlf); auto.git('add', 'skills'); auto.git('commit', '-qm', 'CRLF package');
  auto.write('.gitattributes', '*.md text=auto\n'); auto.git('add', '.gitattributes');
  rmSync(join(auto.root, '.gitattributes'));
  auto.write('skills/example/SKILL.md', crlf + 'Added\r\n');
  const before = readFileSync(join(auto.root, '.git/index'));
  const changed = auto.bind();
  assert.equal(workflowBlob(auto.root, changed.commit, 'skills/example/SKILL.md').toString(), crlf + 'Added\r\n');
  assert.deepEqual(readFileSync(join(auto.root, '.git/index')), before);
  storeGit(auto, 'fsck', '--connectivity-only');
});

test('sparse and skip-worktree omissions retain indexed input while real deletion stays visible', t => {
  const f = fixture(t); f.install(); f.git('add', 'skills'); f.git('commit', '-qm', 'Package');
  f.git('sparse-checkout', 'set', '--no-cone', '/outside.txt');
  assert.equal(existsSync(join(f.root, 'skills/example/SKILL.md')), false);
  const head = f.git('rev-parse', 'HEAD');
  const clean = f.bind(); assert.equal(clean.commit, head);
  assert.equal(readWorkflowLink(f.root, clean, 'SKILL.md', 'references/guide.md').markdown, '# Guide\n');

  const partial = fixture(t); partial.install(); partial.git('add', 'skills'); partial.git('commit', '-qm', 'Package');
  const path = 'skills/example/references/guide.md';
  partial.git('update-index', '--skip-worktree', path); rmSync(join(partial.root, path));
  assert.equal(partial.bind().commit, partial.git('rev-parse', 'HEAD'));
  partial.write('skills/example/SKILL.md', original + '\nChanged in sparse worktree\n');
  const index = readFileSync(join(partial.root, '.git/index'));
  const dirty = partial.bind();
  assert.notEqual(dirty.commit, partial.git('rev-parse', 'HEAD'));
  assert.equal(readWorkflowLink(partial.root, dirty, 'SKILL.md', 'references/guide.md').markdown, '# Guide\n');
  assert.deepEqual(readFileSync(join(partial.root, '.git/index')), index);
  storeGit(partial, 'fsck', '--connectivity-only');
  partial.git('update-index', '--no-skip-worktree', path);
  assert.throws(() => partial.bind(), /unavailable/);
});

test('optional filter diagnostics remain visible and required filter failure rejects binding', t => {
  const f = fixture(t); f.install(); f.write('.gitattributes', '*.md filter=snapshotreview\n');
  f.git('config', 'filter.snapshotreview.clean', 'false');
  const code = `import {bindWorkflowSkill} from ${JSON.stringify(skillsModule)}; console.log(JSON.stringify(bindWorkflowSkill('.', 'example')));`;
  const optional = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.equal(optional.status, 0, optional.stderr);
  assert.match(optional.stderr, /false|snapshotreview/);
  const skill = JSON.parse(optional.stdout);
  assert.equal(workflowBlob(f.root, skill.commit, 'skills/example/SKILL.md').toString(), original);
  f.git('config', 'filter.snapshotreview.required', 'true');
  const required = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.notEqual(required.status, 0);
  assert.match(required.stderr, /snapshotreview/);
});

test('captures binary bytes, executable modes, renames and file-directory replacements with prefix mapping', t => {
  const f = fixture(t); f.install('sub/skills/example'); f.install();
  f.write('sub/skills/example/script.py', 'print(1)\n'); chmodSync(join(f.root, 'sub/skills/example/script.py'), 0o755);
  const bytes = Buffer.from([0, 255, 13, 10, 128]); f.write('sub/skills/example/data.bin', bytes);
  const skill = f.bind({}, join(f.root, 'sub'));
  assert.deepEqual(workflowBlob(join(f.root, 'sub'), skill.commit, 'skills/example/data.bin'), bytes);
  assert.match(storeGit(f, 'ls-tree', skill.commit, 'sub/skills/example/script.py'), /^100755/);
  assert.throws(() => workflowBlob(f.root, skill.commit, 'skills/example/SKILL.md'), /unavailable/);
  assert.equal(readWorkflowLink(join(f.root, 'sub'), skill, 'SKILL.md', 'references/guide.md').markdown, '# Guide\n');
  rmSync(join(f.root, 'sub/skills/example/data.bin')); f.write('sub/skills/example/data.bin/renamed', bytes);
  const changed = f.bind({}, join(f.root, 'sub'));
  assert.deepEqual(workflowBlob(join(f.root, 'sub'), changed.commit, 'skills/example/data.bin/renamed'), bytes);
  f.git('add', 'sub'); f.git('commit', '-qm', 'Prefix package'); f.git('config', 'core.fileMode', 'false');
  chmodSync(join(f.root, 'sub/skills/example/script.py'), 0o644);
  assert.equal(f.bind({}, join(f.root, 'sub')).commit, f.git('rev-parse', 'HEAD'));
});

test('unsupported links and gitlinks fail visibly, including a clean tracked link', t => {
  const f = fixture(t); f.install();
  symlinkSync('references/guide.md', join(f.root, 'skills/example/link'));
  assert.throws(() => f.bind(), /Unsupported Skill snapshot/);
  f.git('add', 'skills'); f.git('commit', '-qm', 'Link');
  assert.throws(() => f.bind(), /Unsupported Skill snapshot entry in HEAD/);
  f.git('update-index', '--force-remove', 'skills/example/link');
  rmSync(join(f.root, 'skills/example/link'));
  f.git('update-index', '--add', '--cacheinfo', '160000,' + f.git('rev-parse', 'HEAD') + ',skills/example/submodule');
  f.git('commit', '-qm', 'Gitlink');
  assert.throws(() => f.bind(), /Unsupported Skill snapshot entry in HEAD/);
});

test('historical packages remain locally connected after project baseline and reflogs are pruned', t => {
  const f = fixture(t); f.install(); f.git('add', 'skills'); f.git('commit', '-qm', 'Old baseline');
  f.write('skills/example/SKILL.md', original + '\nSnapshot\n'); const skill = f.bind();
  f.git('checkout', '--orphan', 'replacement'); f.git('rm', '-rf', '.');
  f.write('replacement.txt', 'unrelated'); f.git('add', 'replacement.txt'); f.git('commit', '-qm', 'Replacement');
  for (const branch of f.git('for-each-ref', '--format=%(refname)', 'refs/heads').split('\n')) {
    if (branch !== 'refs/heads/replacement') f.git('update-ref', '-d', branch);
  }
  f.git('reflog', 'expire', '--expire=now', '--all'); f.git('gc', '--prune=now');
  assert.equal(readWorkflowLink(f.root, skill, 'SKILL.md', 'references/guide.md').markdown, '# Guide\n');
  storeGit(f, 'fsck', '--connectivity-only');
  assert.equal(existsSync(join(snapshotStore(f.root), 'objects/info/alternates')), false);
});

test('reader preserves inherited alternates while writer materializes a fully local graph', t => {
  const f = fixture(t); f.install();
  const external = fixture(t);
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: external.root, env: external.env, input: original, encoding: 'utf8',
  }).trim();
  const inherited = JSON.stringify(join(external.root, '.git/objects'));
  const skill = f.bind({ GIT_ALTERNATE_OBJECT_DIRECTORIES: inherited });
  const visible = f.run(`import {execFileSync} from 'node:child_process'; import {objectStoreEnv} from ${JSON.stringify(storeModule)}; console.log(JSON.stringify(execFileSync('git',['cat-file','-t','${blob}'],{env:objectStoreEnv('.'),encoding:'utf8'}).trim()));`, { GIT_ALTERNATE_OBJECT_DIRECTORIES: inherited });
  assert.equal(visible, 'blob'); assert.match(storeGit(f, 'show', skill.commit + ':skills/example/SKILL.md'), /# Example/);
  storeGit(f, 'fsck', '--connectivity-only');
});

test('concurrent first initialization and linked worktrees share the store without negative existence caching', async t => {
  const f = fixture(t); f.install();
  objectStoreEnv(f.root);
  const code = `import {bindWorkflowSkill} from ${JSON.stringify(skillsModule)}; console.log(JSON.stringify(bindWorkflowSkill('.', 'example')));`;
  const results = await Promise.all([1, 2].map(() => execute(process.execPath, ['--input-type=module', '-e', code], { cwd: f.root, env: f.env })));
  const [a, b] = results.map(item => JSON.parse(item.stdout)); assert.equal(a.commit, b.commit);
  assert.match(objectStoreEnv(f.root).GIT_ALTERNATE_OBJECT_DIRECTORIES, /evolve-snapshots/);
  f.git('add', 'skills'); f.git('commit', '-qm', 'Package');
  const linked = join(f.root, '..', f.root.split('/').at(-1) + '-linked'); t.after(() => rmSync(linked, { recursive: true, force: true }));
  f.git('worktree', 'add', '-q', '-b', 'linked', linked);
  assert.equal(snapshotStore(linked), snapshotStore(f.root));
  assert.match(workflowBlob(linked, a.commit, 'skills/example/SKILL.md').toString(), /# Example/);
  assert.equal(f.bind({ EVOLVE_SKILL_SNAPSHOT_MODE: 'snapshot' }, linked).commit, a.commit);
});

test('managed host aliases are excluded while package and ancestor external links fail visibly', t => {
  const f = fixture(t); f.install('.evolve/skills/example');
  mkdirSync(join(f.root, '.agents/skills'), { recursive: true });
  symlinkSync(join(f.root, '.evolve/skills/example'), join(f.root, '.agents/skills/example'), 'dir');
  const skill = f.bind(); assert.equal(skill.package_path, '.evolve/skills/example');
  assert.equal(storeGit(f, 'ls-tree', '-r', skill.commit, '.agents/skills'), '');
  rmSync(join(f.root, '.agents'), { recursive: true });
  const external = fixture(t); external.install();
  symlinkSync(external.root, join(f.root, '.agents'), 'dir');
  assert.throws(() => f.bind(), /Unsupported Skill snapshot symbolic link/);
});

test('Swarm materialization reads captured scripts and JSON rather than current worktree bytes', async t => {
  const f = fixture(t); f.write('skills/ew-swarm/SKILL.md', '---\nname: ew-swarm\n---\n# Swarm\n');
  for (const name of ['aco.py', 'pheromone.py', 'scoring.py']) f.write('skills/ew-swarm/scripts/' + name, 'print(1)\n');
  f.write('skills/ew-swarm/specs/swarm-config-template.json', '{"iterations":1}\n');
  const skill = bindWorkflowSkill(f.root, 'ew-swarm');
  f.write('skills/ew-swarm/scripts/aco.py', 'print(2)\n');
  const { materializeSwarmController } = await import('../dist/runtime/swarm-coordinator.js');
  const runDir = join(f.root, '.evolve/swarm-run'); mkdirSync(runDir, { recursive: true });
  const controller = materializeSwarmController(f.root, { run_dir: runDir, status: 'running', skill_ref: skill });
  assert.equal(readFileSync(join(controller.controller_dir, 'aco.py'), 'utf8'), 'print(1)\n');
  assert.equal(readFileSync(join(controller.controller_dir, 'swarm-config-template.json'), 'utf8'), '{"iterations":1}\n');
});

test('SHA-256 projects create SHA-256 snapshot objects', t => {
  const f = fixture(t, 'sha256'); f.install(); const skill = f.bind();
  assert.equal(skill.commit.length, 64); assert.equal(storeGit(f, 'rev-parse', '--show-object-format'), 'sha256');
  assert.match(workflowBlob(f.root, skill.commit, skill.package_path + '/SKILL.md').toString(), /# Example/);
  storeGit(f, 'fsck', '--connectivity-only');
});

test('Session and Run binding, fresh-process reads and exact learning exposure counts use snapshot commits', t => {
  const f = fixture(t); f.install();
  const draft = draftSkillAddition({ entry: join(f.root, 'skills/example/SKILL.md'), priority: 'normal', instruction: 'Check input.', when: 'testing', sources: ['receipt:test'] });
  for (const item of draft.changes) { mkdirSync(dirname(item.path), { recursive: true }); writeFileSync(item.path, item.content); }
  const opened = f.evolve('session', 'create', 'Snapshot test', '--id', 'snapshot', '--chain', 'example');
  assert.equal(opened.status, 'open');
  const packet = f.evolve('run', 'create', '--session', 'snapshot');
  const read = f.evolve('run', 'skill-read', packet.run_id, '--session', 'snapshot'); assert.match(read.markdown, /# Example/);
  const skill = packet.skill_ref; const doc = `references/learnings/${draft.id}.md`;
  const db = new DatabaseSync(join(f.root, '.evolve/workflow.db'));
  try {
    const body = JSON.parse(db.prepare('SELECT body FROM sessions WHERE id = ?').get('snapshot').body);
    body.runs = [
      { id: 'a', status: 'sealed', verdict: 'done', reads: { 'SKILL.md': 'x', [doc]: 'y' } },
      { id: 'b', status: 'sealed', verdict: 'done_with_concerns', reads: { 'SKILL.md': 'x' } },
    ].map(run => ({ ...run, skill, task: { command: 'example', args: [], goal: '' } }));
    db.prepare('UPDATE sessions SET body = ? WHERE id = ?').run(JSON.stringify(body), 'snapshot');
  } finally { db.close(); }
  const usage = f.evolve('skill', 'learnings', 'skills/example/SKILL.md');
  assert.deepEqual(usage.learnings.map(item => [item.eligible_runs, item.exposures, item.clean, item.non_clean]), [[2, 1, 1, 0]]);
});
