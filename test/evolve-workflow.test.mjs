import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync, RM_RETRY_OPTIONS } from '../dist/common.js';
import { test } from 'node:test';
import { cli, fixture } from './evolve-workflow-support.mjs';
import { evolveSessionReceipt, readEvolveSessions, workflowDbPath } from '../dist/workflow-runtime.js';
import { parseReceipt } from '../dist/closeout.js';
import { renameWithRetry } from '../dist/workflow-install.js';
import { WorktreeManager } from '../dist/orchestrator/worktree.js';

function readBound(f, session, run) {
  f.evolve('run', 'read', 'skill', run.run_id, '--session', session);
  for (const path of run.skill_ref.required_links.filter(path => path !== run.skill_ref.entry)) {
    f.evolve('run', 'read', 'skill', run.run_id, path, '--from', run.skill_ref.entry, '--session', session);
  }
}

test('Evolve pins each attempt, fences retries and publishes bytes with the request receipt atomically', () => {
  const f = fixture('evolve-runtime-');
  try {
    const session = 'pin-and-publish';
    const opened = f.open(session, 'ew-analyze,ew-plan');
    const attempt = f.next(session, opened.orchestration_revision, '--request-id', 'first');
    assert.deepEqual(f.next(session, opened.orchestration_revision, '--request-id', 'first'), attempt);
    assert.throws(() => f.next(session, 1, '--request-id', 'first'), /IDEMPOTENCY_PAYLOAD_MISMATCH/);
    assert.throws(() => f.next(session, 0), /REVISION_CONFLICT/);
    assert.throws(() => f.evolve('run', 'read', 'skill', attempt.run_id, 'references/workflow.md',
      '--from', 'SKILL.md', '--session', session), /Read the source document first/);

    const guide = '.agents/skills/ew-orchestrate/steps/ew-analyze/references/workflow.md';
    f.write(guide, '# Changed after the first dispatch\n');
    f.git('add', guide);
    f.git('commit', '-qm', 'Update the analysis procedure');
    readBound(f, session, attempt);
    const fixed = f.evolve('run', 'read', 'skill', attempt.run_id, 'references/workflow.md', '--from', 'SKILL.md', '--session', session);
    assert.notEqual(fixed.markdown, '# Changed after the first dispatch\n');
    assert.deepEqual(
      f.evolve('run', 'read', 'skill', '--run', attempt.run_id, 'references/workflow.md', '--from', 'SKILL.md', '--session', session),
      fixed,
    );
    const failure = f.evolve('run', 'update', attempt.run_id, 'failed', ...f.fence(session),
      '--expected-run-revision', String(attempt.revision), '--reason', 'Reproducer found a failure');
    const run = f.next(session, failure.orchestration_revision);
    assert.equal(run.retry_of_run_id, attempt.run_id);
    assert.notEqual(run.skill_ref.commit, attempt.skill_ref.commit);
    readBound(f, session, run);
    f.saveArtifact(run, 'findings.json', { verified: 'original calculation reproduced' });
    const gates = run.gates.exit.flatMap(gate => ['--gate', gate]);
    assert.throws(() => f.finish(session, run, 'Missing exit gates'), /Required exit gate/);
    const db = new DatabaseSync(workflowDbPath(f.root));
    try {
      db.exec("CREATE TRIGGER break_receipt BEFORE INSERT ON requests WHEN NEW.id = 'forced-failure' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
      const revision = f.status(session).revision;
      assert.throws(() => f.finish(session, run, 'Trigger rollback', [...gates, '--request-id', 'forced-failure'], revision), /fixture write failure/);
      assert.equal(db.prepare('SELECT count(*) AS n FROM artifacts').get().n, 0);
      assert.equal(f.status(session).revision, revision);
      assert.deepEqual(f.status(session).aliases, {});
      db.exec('DROP TRIGGER break_receipt');

      const sealed = f.finish(session, run, 'Seal verified findings', [...gates, '--request-id', 'verified'], revision);
      assert.deepEqual(f.finish(session, run, 'Seal verified findings', [...gates, '--request-id', 'verified'], revision), sealed);
      assert.equal(db.prepare('SELECT count(*) AS n FROM artifacts').get().n, 1);
      writeFileSync(join(run.run_dir, 'outputs', 'findings.json'), '{"modified":true}');
      const plan = f.next(session);
      const bound = f.evolve('run', 'read', 'artifact', plan.run_id, 'current-analysis', '--session', session);
      assert.equal(JSON.parse(bound.content).verified, 'original calculation reproduced');
      assert.deepEqual(
        f.evolve('run', 'read', 'artifact', '--run', plan.run_id, 'current-analysis', '--session', session),
        bound,
      );
      readBound(f, session, plan);
      f.saveArtifact(plan, 'plan.json', { description: 'Fix the reproduced defect' });
      f.finish(session, plan, 'Verified and approved the plan', plan.gates.exit.flatMap(gate => ['--gate', gate]));
      assert.equal(f.sealSession(session).status, 'completed');
      const [native] = readEvolveSessions(f.root, session);
      const receipt = parseReceipt(evolveSessionReceipt(native));
      assert.ok(receipt.messages.some(message => message.content.includes(attempt.run_id)));
    } finally {
      db.close();
    }
    assert.equal(existsSync(f.sentinel), false);
  } finally {
    f.cleanup();
  }
});

test('Public CLI removes obsolete entry points and exposes the unified command families', () => {
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8', windowsHide: true });
  for (const command of ['mcp', 'serve', 'memory', 'wiki', 'closeout', 'context', 'skills', 'delegate', 'team', 'install', 'workflows', 'knowledge', 'skill-design']) {
    assert.throws(() => execFileSync(process.execPath, [cli, command], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }), error => error.status !== 0 && /Unknown command/.test(error.stderr));
    assert.doesNotMatch(help, new RegExp('evolve ' + command + '(?: |\\n)'));
  }
  for (const command of ['search', 'kb', 'code', 'session', 'run', 'agent', 'skill']) assert.match(help, new RegExp('(?:evolve |  )' + command + ' '));
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.bin, { evolve: 'dist/workflow-cli.js' });
  assert.equal(existsSync(new URL('../dist/cli.js', import.meta.url)), false);
});

test('All shipped step and mode contracts resolve in the installed Git packages', () => {
  const f = fixture('evolve-runtime-contracts-', ['ew-impeccable', 'ew-prototype']);
  try {
    const names = f.evolve('skill').map(item => item.command);
    assert.equal(names.length, 26);
    assert.equal(names.filter(name => name.startsWith('ew-')).length, 26);
    assert.ok(names.includes('ew-odyssey-arch'));
    assert.ok(names.includes('ew-prototype'));
    const batch = f.evolve('skill', 'validate', '--all');
    assert.equal(batch.failed, 0);
    const byCommand = new Map(batch.results.map(entry => [entry.command, entry]));
    for (const name of names) {
      const entry = byCommand.get(name);
      assert.ok(entry && entry.ok, name);
      const binding = entry.result;
      assert.match(binding.commit, /^[0-9a-f]{40}$/);
      assert.equal(binding.entry, 'SKILL.md');
      if (name.startsWith('ew-odyssey-')) {
        assert.equal(binding.skill_id, 'ew-odyssey');
        assert.ok(binding.required_links.includes('references/prepare/' + name.slice(3) + '.md'));
        assert.ok(binding.produces.some(slot => slot.path === 'outputs/session.json' && slot.required));
      } else {
        assert.equal(binding.skill_id, name);
      }
    }
    assert.ok(byCommand.get('ew-orchestrate')?.ok);
    assert.ok(byCommand.get('ew-odyssey')?.ok);
    const single = f.evolve('skill', 'validate', 'ew-odyssey-arch');
    assert.equal(single.validated, true);
    const session = 'readonly-audit';
    f.open(session, '');
    assert.throws(() => f.evolve('session', 'step', 'add', ...f.fence(session), '--step-id', 'audit',
      '--command', 'ew-odyssey-security', '--arg=--fix'), /read-only audit/);
    assert.equal(existsSync(f.sentinel), false);
  } finally {
    f.cleanup();
  }
});

test('Installed Impeccable binds its playbooks and detects UI issues without Maestro or parser dependencies', () => {
  const f = fixture('evolve-impeccable-', ['ew-impeccable']);
  try {
    const session = 'impeccable-audit';
    f.write('.gitignore', '.evolve/\nbin/\n.agents/skills/ew-impeccable/scripts/\n');
    f.write('index.html', '<!doctype html><html lang="en"><head><title>Billing</title></head><body>' +
      '<main><h1 style="background: linear-gradient(red, blue); background-clip: text; color: transparent">Billing</h1></main>' +
      '</body></html>');
    assert.ok(f.evolve('skill', 'workflows').some(item => item.id === 'ew-impeccable'));
    assert.match(f.run(process.execPath, [cli, 'skill', 'workflows', 'show', 'ew-impeccable']), /^name: ew-impeccable$/m);
    const opened = f.open(session, 'maestro-impeccable', 'Audit the billing page');
    const run = f.next(session, opened.orchestration_revision);
    assert.equal(run.task.command, 'ew-impeccable');
    assert.equal(run.skill_ref.skill_id, 'ew-impeccable');
    readBound(f, session, run);
    const audit = f.evolve('run', 'read', 'skill', run.run_id, 'reference/audit.md', '--from', 'SKILL.md', '--session', session);
    assert.match(audit.markdown, /accessibility/i);

    const script = (...args) => f.run(process.execPath, [join(f.root, '.agents', 'skills', 'ew-impeccable', 'scripts', 'impeccable.mjs'), ...args]);
    assert.equal(script('--version').trim(), '4.9.2');
    const initialContext = script('context', '--target', 'index.html');
    assert.match(initialContext, /RESOLVED_CONTEXT|NO_PRODUCT_MD/);
    assert.doesNotMatch(initialContext, /UPDATE_AVAILABLE/);
    assert.throws(() => script('detect', '--json', 'index.html'), error => {
      assert.equal(error.status, 2);
      assert.doesNotMatch(error.stderr, /DEGRADED/);
      assert.ok(JSON.parse(error.stdout).some(finding => finding.antipattern === 'gradient-text'));
      return true;
    });
    f.write('.codex/config.toml', '');
    script('hooks', 'on');
    const hooks = readFileSync(join(f.root, '.codex', 'hooks.json'), 'utf8');
    assert.match(hooks, /ew-impeccable\/scripts\/impeccable(?:\\?["'])?\s+hook/);
    assert.match(hooks, /"Stop"/);
    assert.doesNotMatch(script('context', '--target', 'index.html'), /MANUAL_DETECTOR_REQUIRED/);
    assert.deepEqual(JSON.parse(script('live-status')).activeSessions, []);
    assert.equal(existsSync(f.sentinel), false);
  } finally {
    f.cleanup();
  }
});

test('Run recovery still reads the original revision after an EW package rename', () => {
  const f = fixture('evolve-runtime-renames-');
  try {
    const current = f.git('rev-parse', 'HEAD');
    mkdirSync(join(f.root, 'skills'), { recursive: true });
    f.git('mv', '.agents/skills/ew-orchestrate', 'skills/maestro');
    f.git('mv', 'skills/maestro/steps/ew-analyze', 'skills/maestro/steps/analyze');
    const legacyEntry = 'skills/maestro/steps/analyze/SKILL.md';
    f.write(legacyEntry, readFileSync(join(f.root, legacyEntry), 'utf8').replace('name: ew-analyze', 'name: analyze'));
    f.git('mv', '.agents/skills/ew-swarm', 'skills/team-swarm');
    const legacySwarmEntry = 'skills/team-swarm/SKILL.md';
    f.write(legacySwarmEntry, readFileSync(join(f.root, legacySwarmEntry), 'utf8').replace('name: ew-swarm', 'name: team-swarm'));
    f.git('add', legacyEntry, legacySwarmEntry);
    f.git('commit', '-qm', 'Record a legacy Skill revision');

    const session = 'resume-old-name';
    f.open(session, 'analyze');
    const oldRun = f.next(session);
    assert.equal(oldRun.task.command, 'ew-analyze');
    assert.equal(oldRun.skill_ref.skill_id, 'analyze');
    const swarmSession = 'resume-team-swarm';
    f.open(swarmSession, 'team-swarm');
    const oldSwarmRun = f.next(swarmSession);
    assert.equal(oldSwarmRun.task.command, 'ew-swarm');
    assert.equal(oldSwarmRun.skill_ref.skill_id, 'team-swarm');
    f.git('checkout', '--detach', current);
    const original = f.evolve('run', 'read', 'skill', oldRun.run_id, '--session', session);
    assert.match(original.markdown, /^name: analyze$/m);
    const originalSwarm = f.evolve('run', 'read', 'skill', oldSwarmRun.run_id, '--session', swarmSession);
    assert.match(originalSwarm.markdown, /^name: team-swarm$/m);
    assert.ok(existsSync(f.evolve('run', 'task', 'controller', '--session', swarmSession, '--run', oldSwarmRun.run_id).script));
    const currentBinding = f.evolve('skill', 'validate', 'analyze');
    assert.equal(currentBinding.skill_id, 'ew-analyze');
    assert.notEqual(currentBinding.commit, oldRun.skill_ref.commit);
    assert.equal(f.evolve('skill', 'validate', 'team-swarm').skill_id, 'ew-swarm');
  } finally {
    f.cleanup();
  }
});

test('CLI knowledge receipts pin read bodies, preserve scope and seal reuse evidence atomically', () => {
  const f = fixture('evolve-wiki-priors-');
  try {
    const session = 'wiki-handoff';
    const selected = 'entries/handoff-selected';
    const unopened = 'entries/handoff-unopened';
    const constraint = 'entries/handoff-rule';
    for (const [entry, mode, body] of [
      [selected, 'reference', 'Record the selected handoff method.'],
      [unopened, 'reference', 'An unopened handoff example.'],
      [constraint, 'constraint', 'Keep the handoff source traceable.'],
    ]) {
      f.write('wiki-draft.json', JSON.stringify({ operation: 'create', entry, title: entry, mode, body }));
      f.agent('kb', 'apply', f.agent('kb', 'propose', 'wiki-draft.json', '--evidence', 'fixture:handoff').id);
    }
    const opened = f.open(session, 'ew-analyze,ew-plan');
    const analyze = f.next(session, opened.orchestration_revision);
    const tracePath = join(analyze.run_dir, 'knowledge-reads.json');
    const context = f.agent('search', 'handoff selected', '--from', 'kb', '--mode', 'context',
      '--session', session, '--reads', tracePath);
    assert.ok(context.references.some(hit => hit.id === unopened));
    assert.ok(context.constraints.some(hit => hit.id === constraint));
    const search = context.knowledge_reads.searches.find(item => item.source === 'wiki' && item.returned_ids.includes(selected));
    assert.ok(search);
    const initial = f.agent('kb', 'get', selected, '--resolved', '--reads', tracePath, '--from-search', search.search_id);
    assert.equal(initial.content.trim(), 'Record the selected handoff method.');
    assert.deepEqual(f.agent('kb', 'get', selected, '--resolved', '--reads', tracePath, '--from-search', search.search_id), initial);

    readBound(f, session, analyze);
    f.saveArtifact(analyze, 'findings.json', { finding: initial.content });
    assert.throws(() => f.finish(session, analyze, 'Fail without gates', [], analyze.orchestration_revision), /Required exit gate/);
    assert.deepEqual(f.status(session).aliases, {});
    const gates = analyze.gates.exit.flatMap(gate => ['--gate', gate]);
    const selectedPath = 'wiki/' + selected + '.md';
    const selectedSource = readFileSync(join(f.root, selectedPath), 'utf8');
    f.write(selectedPath, selectedSource.replace('selected handoff method', 'changed handoff method'));
    assert.throws(() => f.finish(session, analyze, 'Reject changed knowledge', gates, analyze.orchestration_revision), /changed|hash|evidence|scope/i);
    assert.deepEqual(f.status(session).aliases, {});
    f.write(selectedPath, selectedSource);
    const unopenedPath = 'wiki/' + unopened + '.md';
    f.write(unopenedPath, readFileSync(join(f.root, unopenedPath), 'utf8').replace('  - project', '  - task:review'));
    assert.equal(f.agent('kb', 'get', unopened, '--resolved'), null);

    const sealed = f.finish(session, analyze, 'Publish verified CLI knowledge', gates, analyze.orchestration_revision);
    assert.equal(sealed.knowledge_reads.reads.length, 1);
    assert.equal(sealed.knowledge_reads.reads[0].from_search_id, search.search_id);
    const plan = f.next(session, sealed.orchestration_revision);
    assert.throws(() => f.evolve('run', 'read', 'artifact', plan.run_id, 'session-priors', '--scope', JSON.stringify({ task: 'review' }), '--session', session), /outside session-priors/);
    const priors = f.evolve('run', 'read', 'artifact', plan.run_id, 'session-priors', '--session', session);
    const snapshot = JSON.parse(priors.content);
    assert.deepEqual(snapshot.lookup_scopes, [{}]);
    assert.deepEqual(snapshot.wiki.map(item => item.id), [constraint, selected]);
    assert.equal(snapshot.wiki[1].content, initial.content);
    assert.equal(snapshot.wiki[1].content_sha256, sealed.knowledge_reads.reads[0].content_sha256);
    f.write(selectedPath, selectedSource.replace('selected handoff method', 'later handoff method'));
    assert.equal(f.evolve('run', 'read', 'artifact', plan.run_id, 'session-priors', '--session', session).content, priors.content);

    readBound(f, session, plan);
    f.saveArtifact(plan, 'plan.json', { verified: true });
    const planTracePath = join(plan.run_dir, 'knowledge-reads.json');
    const trace = { schema_version: 'knowledge-reads/1.0', reads: [], searches: [], constraints_bound: [] };
    const reuse = [{ artifact_id: priors.id, producer_run_id: analyze.run_id, content_sha256: priors.sha256 }];
    const planGates = plan.gates.exit.flatMap(gate => ['--gate', gate]);
    writeFileSync(planTracePath, JSON.stringify({ ...trace, priors_reuse: reuse }));
    assert.throws(() => f.finish(session, plan, 'Reject caller-authored priors', planGates, plan.orchestration_revision), /bound artifact reads/);
    writeFileSync(planTracePath, JSON.stringify(trace));
    const completed = f.finish(session, plan, 'Record verified prior reuse', planGates, plan.orchestration_revision);
    assert.deepEqual(completed.knowledge_reads, { ...trace, priors_reuse: reuse });
    assert.equal(f.sealSession(session).status, 'completed');
  } finally {
    f.cleanup();
  }
});

test('Evolve agent exec resolves JS stubs and Windows shims, binds CLI Run context, and rejects invalid flags', () => {
  const f = fixture('evolve-delegate-');
  try {
    const stub = join(f.root, 'fake-delegate.mjs');
    writeFileSync(stub, [
      "import { readFileSync } from 'node:fs';",
      "const stdin = process.argv.includes('-') ? readFileSync(0, 'utf8') : '';",
      "console.log(JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd() }));",
    ].join('\n'));
    f.write('prompt.txt', 'Inspect auth boundary');
    const opened = f.open('delegate-check', 'ew-analyze');
    const run = f.next('delegate-check', opened.orchestration_revision);

    const execWithEnv = (args, extraEnv = {}) => JSON.parse(execFileSync(process.execPath, [cli, ...args], {
      cwd: f.root, env: { ...f.env, ...extraEnv }, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim());

    const codexResult = execWithEnv([
      'agent', 'exec', '--prompt-file', 'prompt.txt', '--to', 'codex', '--mode', 'analysis',
      '--session', 'delegate-check', '--run', run.run_id,
    ], { CODEX_REPLAY_EXECUTABLE: stub });
    assert.equal(codexResult.executor, 'codex');
    const codexPayload = JSON.parse(codexResult.output);
    assert.match(codexPayload.stdin, /^Inspect auth boundary\n/);
    assert.match(codexPayload.stdin, /Evolve Run context/);
    assert.ok(codexPayload.stdin.includes(run.run_id));
    assert.match(codexPayload.stdin, /evolve run get/);
    assert.ok(codexPayload.argv.includes('read-only'));
    assert.ok(codexPayload.argv.every(arg => !arg.startsWith('mcp_servers.evolve_run.')));

    if (process.platform === 'win32') {
      const shim = join(f.root, 'codex.cmd');
      writeFileSync(shim, '@echo off\r\n"%~dp0\\node.exe" "%~dp0\\fake-delegate.mjs" %*\r\n');
      const cmdResult = execWithEnv([
        'agent', 'exec', 'Shim prompt', '--to', 'codex', '--session', 'delegate-check', '--run', run.run_id,
      ], { CODEX_REPLAY_EXECUTABLE: shim });
      const cmdPayload = JSON.parse(cmdResult.output);
      assert.match(cmdPayload.stdin, /^Shim prompt\n/);
      assert.ok(cmdPayload.stdin.includes(run.run_id));
      assert.ok(cmdPayload.argv.every(arg => !arg.startsWith('mcp_servers.evolve_run.')));
    }

    const agyResult = execWithEnv([
      'agent', 'exec', 'Second opinion prompt', '--to', 'agy', '--mode', 'write', '--model', 'fast-model',
    ], { AGY_EXECUTABLE: stub });
    assert.equal(agyResult.executor, 'agy');
    const agyPayload = JSON.parse(agyResult.output);
    assert.ok(agyPayload.argv.includes('accept-edits'));
    assert.ok(agyPayload.argv.includes('--model'));
    assert.ok(agyPayload.argv.includes('fast-model'));
    assert.ok(agyPayload.argv.includes('--print=Second opinion prompt'));

    const boundAgy = execWithEnv([
      'agent', 'exec', 'Bound agy CLI context', '--to', 'agy', '--session', 'delegate-check', '--run', run.run_id,
    ], { AGY_EXECUTABLE: stub });
    assert.ok(JSON.parse(boundAgy.output).argv.some(arg => arg.includes('Evolve Run context')));
    assert.throws(() => execWithEnv(['agent', 'exec', 'Bad flag', '--resume', 'abc']), /Unknown option '--resume'/);
    const agentExecHelp = f.run(process.execPath, [cli, 'agent', 'exec', '--help']);
    assert.match(agentExecHelp, /--prompt-file/);
    assert.match(agentExecHelp, /agent-usage/);
  } finally {
    f.cleanup();
  }
});

test('Short workflow aliases and long-chain continuity safeguards operate end-to-end', () => {
  const f = fixture('evolve-continuity-', ['ew-knowledge', 'ew-impeccable', 'ew-skill-design', 'ew-prototype']);
  try {
    assert.match(f.run(process.execPath, [cli, 'skill', 'workflows', 'show', 'orchestrate']), /Evolve chain catalog/);
    assert.match(f.run(process.execPath, [cli, 'skill', 'workflows', 'show', 'agent-usage']), /Evolve Agent Usage/);
    assert.match(f.run(process.execPath, [cli, 'skill', 'workflows', 'show', 'visual-report']), /Visual Inspection & Enhanced Report Standard/);
    assert.match(f.run(process.execPath, [cli, 'skill', 'workflows', 'show', 'knowledge']), /^name: ew-knowledge$/m);
    assert.match(f.run(process.execPath, [cli, 'skill', 'workflows', 'show', 'prototype']), /^name: ew-prototype$/m);
    assert.equal(f.evolve('skill', 'validate', 'odyssey').skill_id, 'ew-odyssey');
    assert.equal(f.evolve('skill', 'validate', 'impeccable').skill_id, 'ew-impeccable');
    assert.equal(f.evolve('skill', 'validate', 'prototype').skill_id, 'ew-prototype');
    assert.equal(f.evolve('skill', 'validate', 'ew-prototype').skill_id, 'ew-prototype');
    assert.equal(f.evolve('skill', 'validate', 'skill-design').skill_id, 'ew-skill-design');
    assert.equal(f.evolve('skill', 'validate', 'swarm').skill_id, 'ew-swarm');
    assert.equal(f.evolve('skill', 'validate', 'team-swarm').skill_id, 'ew-swarm');

    f.write('wiki-rule.json', JSON.stringify({
      operation: 'create', entry: 'entries/continuity-rule', title: 'Continuity Rule', mode: 'constraint',
      body: 'Preserve goal contracts across retries.',
    }));
    f.agent('kb', 'apply', f.agent('kb', 'propose', 'wiki-rule.json', '--evidence', 'fixture:continuity').id);

    const session = 'long-chain';
    const opened = f.evolve(
      'session', 'create', 'Implement resilient gate', '--id', session, '--actor', 'test',
      '--definition-of-done', 'Verified implementation', '--auto', '--goal-mode',
      '--boundary-contract', JSON.stringify({ in_scope: ['src/auth.ts'], out_of_scope: ['docs/'] }),
      '--goals', JSON.stringify([{ id: 'G1', goal: 'Fix auth gate', done_when: 'ew-verify passes' }]),
    );
    assert.equal(opened.continuation.authority, 'automatic');
    const amended = f.evolve(
      'session', 'update', 'Implement and verify resilient gate', ...f.fence(session, opened.orchestration_revision),
      '--evidence', 'user-confirmed', '--reason', 'Clarified verification scope',
    );
    assert.equal(amended.amendment_id, 'CHG-001');

    let rev = amended.orchestration_revision;
    const insertedSteps = [
      { id: 'anl-1', cmd: 'ew-analyze', args: ['--session', '{session}'] },
      { id: 'pln-1', cmd: 'ew-plan', args: ['--session', '{session}'] },
      { id: 'exe-1', cmd: 'ew-execute', args: [], retryMax: 2 },
      { id: 'ver-1', cmd: 'ew-verify', args: [] },
    ];
    for (const s of insertedSteps) {
      const res = f.evolve('session', 'step', 'add', ...f.fence(session, rev),
        '--step-id', s.id, '--command', s.cmd, ...s.args.map(a => `--arg=${a}`),
        ...(s.retryMax ? ['--retry-max', String(s.retryMax)] : []));
      rev = res.orchestration_revision;
    }
    rev = f.evolve('session', 'step', 'add', ...f.fence(session, rev),
      '--step-id', 'gate-1', '--decision-only', '--decision-ref', 'post-goal-audit').orchestration_revision;

    // Step 1: ew-analyze with CLI knowledge-reads.json emitting outputs/priors.json & argument placeholder expansion.
    const anl = f.next(session, rev);
    assert.deepEqual(anl.task.args, ['--session', session]);
    assert.equal(anl.boundary_contract.in_scope[0], 'src/auth.ts');
    assert.equal(anl.goals[0].id, 'G1');
    assert.equal(anl.amendments[0].id, 'CHG-001');
    readBound(f, session, anl);
    f.saveArtifact(anl, 'findings.json', { findings: ['ok'] });
    f.agent('search', 'continuity', '--mode', 'context', '--from', 'kb', '--reads', join(anl.run_dir, 'knowledge-reads.json'));
    const sealedAnl = f.finish(session, anl, 'Analyzed', anl.gates.exit.flatMap(g => ['--gate', g]), anl.orchestration_revision);
    assert.ok(sealedAnl.artifact_publication.aliases['session-priors']);

    // Step 2: ew-plan consumes current-analysis even if sealed with done_with_concerns.
    const pln = f.next(session, sealedAnl.orchestration_revision);
    readBound(f, session, pln);
    f.saveArtifact(pln, 'plan.json', { tasks: ['T1'] });
    const sealedPln = f.finish(session, pln, 'Planned', pln.gates.exit.flatMap(g => ['--gate', g]), pln.orchestration_revision);

    // Step 3: ew-execute fails once (retry 1), succeeds with done_with_concerns + evidence attachment.
    const exeAttempt1 = f.next(session, sealedPln.orchestration_revision);
    const failedExe = f.evolve('run', 'update', exeAttempt1.run_id, 'failed', ...f.fence(session, exeAttempt1.orchestration_revision),
      '--expected-run-revision', String(exeAttempt1.revision), '--reason', 'Flaky attempt');
    const exeAttempt2 = f.next(session, failedExe.orchestration_revision);
    const failedExe2 = f.evolve('run', 'update', exeAttempt2.run_id, 'failed', ...f.fence(session, exeAttempt2.orchestration_revision),
      '--expected-run-revision', String(exeAttempt2.revision), '--reason', 'Second failure hits retry_max');
    assert.throws(() => f.next(session, failedExe2.orchestration_revision), /Retry limit exceeded for step: exe-1/);

    // Insert a fresh bounded step exe-2 and complete it with done_with_concerns + sibling evidence artifact.
    const insExe2 = f.evolve('session', 'step', 'add', ...f.fence(session, failedExe2.orchestration_revision),
      '--step-id', 'exe-2', '--command', 'ew-execute', '--after-step', 'exe-1');
    const skipped = f.evolve('session', 'step', 'delete', ...f.fence(session, insExe2.orchestration_revision),
      '--step-id', 'exe-1', '--evidence', 'Superseded by exe-2');
    const exe2 = f.next(session, skipped.orchestration_revision);
    readBound(f, session, exe2);
    f.saveArtifact(exe2, 'execution.json', { status: 'partial' });
    f.saveArtifact(exe2, 'change-manifest.json', { files: ['src/auth.ts'] });
    const sealedExe = f.finish(session, exe2, 'Executed with gaps', ['--verdict', 'done_with_concerns',
      ...exe2.gates.exit.flatMap(g => ['--gate', g])], exe2.orchestration_revision);

    // Step 4: ew-verify accepts negative evidence + automatically receives sibling change-manifest.json.
    const ver = f.next(session, sealedExe.orchestration_revision);
    assert.ok(Object.values(ver.upstream).some(item => item.path === 'outputs/change-manifest.json'));
    readBound(f, session, ver);
    f.saveArtifact(ver, 'verification.json', { status: 'passed' });
    const sealedVer = f.finish(session, ver, 'Verified implementation', ver.gates.exit.flatMap(g => ['--gate', g]), ver.orchestration_revision);
    assert.equal(sealedVer.continuation.action, 'decide');
    assert.equal(sealedVer.continuation.decision_ref, 'post-goal-audit');

    // Step 5: decision-only gate rejects low-confidence auto proceed without evidence, reopens target step on fix, then seals.
    assert.throws(() => f.evolve('run', 'decide', 'post-goal-audit', '--verdict', 'proceed', '--confidence', '45',
      '--summary', 'Low confidence', ...f.fence(session, sealedVer.orchestration_revision)), /Confidence below 60/);
    const fixDec = f.evolve('run', 'decide', 'post-goal-audit', '--verdict', 'fix', '--target-step', 'ver-1',
      '--summary', 'Re-verify after adjustment', ...f.fence(session, sealedVer.orchestration_revision));
    assert.equal(fixDec.continuation.action, 'next');
    const ver2 = f.next(session, fixDec.orchestration_revision);
    readBound(f, session, ver2);
    f.saveArtifact(ver2, 'verification.json', { status: 'passed' });
    const sealedVer2 = f.finish(session, ver2, 'Re-verified cleanly', ver2.gates.exit.flatMap(g => ['--gate', g]), ver2.orchestration_revision);
    const procDec = f.evolve('run', 'decide', 'post-goal-audit', '--verdict', 'proceed', '--confidence', '92',
      '--summary', 'All goals satisfied', ...f.fence(session, sealedVer2.orchestration_revision));
    assert.equal(procDec.continuation.action, 'complete');
    const filteredOpen = f.evolve('session', 'list', '--status', 'open', '--query', 'resilient');
    assert.equal(filteredOpen.length, 1);
    const doneSession = f.evolve('session', 'complete', ...f.fence(session, procDec.orchestration_revision));
    assert.equal(doneSession.status, 'completed');
    assert.match(doneSession.closeout_command, /kb harvest session/);
    assert.equal(doneSession.evolve_reminder, true);
    assert.ok(doneSession.evolve_signals.includes('run_retry'));
    assert.ok(doneSession.evolve_signals.includes('non_clean_run'));
    assert.ok(doneSession.evolve_signals.includes('done_with_concerns'));
    assert.ok(doneSession.recommended_actions.some(item => item.includes('session review')));
  } finally {
    f.cleanup();
  }
});

test('Project install wraps skills in host folders (.agents, .codex, .claude) and binds runs cleanly', () => {
  const mkRepo = prefix => {
    const f = fixture(prefix);
    f.git('rm', '-rfq', '.agents');
    rmSync(join(f.root, '.evolve', 'install-manifest.json'), { force: true });
    f.git('commit', '-qm', 'Remove default .agents directory');
    return f;
  };

  const fDefault = mkRepo('evolve-install-agy-');
  try {
    const installed = fDefault.evolve('skill', 'install', '--scope', 'project', '--host', 'agy', '--skill', 'ew-orchestrate', '--yes');
    assert.equal(installed.host, 'agy');
    assert.equal(installed.skills_dir, join(fDefault.root, '.agents', 'skills'));
    assert.equal(installed.agents_dir, join(fDefault.root, '.agents', 'agents'));
    assert.ok(existsSync(join(fDefault.root, '.agents', 'skills', 'ew-orchestrate', 'SKILL.md')));
    assert.ok(existsSync(join(fDefault.root, '.agents', 'agents', 'workflow-planner.md')));
    assert.ok(existsSync(join(fDefault.root, '.agents', 'agents', 'impeccable-motion-reviewer.md')));
    assert.match(readFileSync(join(fDefault.root, 'AGENTS.md'), 'utf8'), /\.agents\/skills\//);
    fDefault.git('add', '.agents', 'AGENTS.md');
    fDefault.git('commit', '-qm', 'Commit .agents skills');
    const binding = fDefault.evolve('skill', 'validate', 'ew-analyze');
    assert.equal(binding.package_path, '.agents/skills/ew-orchestrate/steps/ew-analyze');
    const opened = fDefault.open('agents-bind', 'ew-analyze');
    const run = fDefault.next('agents-bind', opened.orchestration_revision);
    assert.equal(run.skill_ref.package_path, '.agents/skills/ew-orchestrate/steps/ew-analyze');
    readBound(fDefault, 'agents-bind', run);
  } finally {
    fDefault.cleanup();
  }

  const fHosts = mkRepo('evolve-install-hosts-');
  try {
    const claude = fHosts.evolve('skill', 'install', '--scope', 'project', '--host', 'claude', '--skill', 'ew-knowledge', '--yes');
    assert.equal(claude.host, 'claude');
    assert.ok(existsSync(join(fHosts.root, '.claude', 'skills', 'ew-knowledge', 'SKILL.md')));
    assert.ok(existsSync(join(fHosts.root, '.claude', 'agents', 'workflow-executor.md')));
    assert.match(readFileSync(join(fHosts.root, 'CLAUDE.md'), 'utf8'), /\.claude\/skills\//);

    const skillsOnly = fHosts.evolve('skill', 'install', '--host', 'codex', 'ew-orchestrate');
    assert.equal(skillsOnly.host, 'codex');
    assert.ok(existsSync(join(fHosts.root, '.codex', 'skills', 'ew-orchestrate', 'SKILL.md')));
    const codexPlanner = readFileSync(join(fHosts.root, '.codex', 'agents', 'workflow-planner.toml'), 'utf8');
    assert.match(codexPlanner, /^name = "workflow_planner"$/m);
    assert.match(codexPlanner, /^sandbox_mode = "workspace-write"$/m);
    assert.match(codexPlanner, /^developer_instructions = """$/m);
    assert.match(readFileSync(join(fHosts.root, '.codex', 'agents', 'cli-explore-agent.toml'), 'utf8'), /^sandbox_mode = "read-only"$/m);
    assert.equal(existsSync(join(fHosts.root, 'AGENTS.md')), false);

    const allHosts = fHosts.evolve('skill', 'install', '--scope', 'project', '--host', 'all', '--skill', 'ew-odyssey', '--yes');
    assert.deepEqual(allHosts.hosts, ['codex', 'claude', 'agy']);
    for (const dir of ['.codex', '.claude', '.agents']) {
      assert.ok(existsSync(join(fHosts.root, dir, 'skills', 'ew-orchestrate', 'SKILL.md')));
      assert.ok(existsSync(join(fHosts.root, dir, 'skills', 'ew-odyssey', 'SKILL.md')));
    }
    assert.ok(existsSync(join(fHosts.root, '.codex', 'agents', 'team-worker.toml')));
    assert.ok(existsSync(join(fHosts.root, '.claude', 'agents', 'team-worker.md')));
    assert.ok(existsSync(join(fHosts.root, '.agents', 'agents', 'team-worker.md')));

    writeFileSync(join(fHosts.root, '.codex', 'agents', 'workflow-planner.toml'), 'stale = true\n', 'utf8');
    const outdatedStatus = fHosts.evolve('skill', 'status', '--scope', 'project', '--host', 'codex');
    assert.equal(outdatedStatus.targets[0].agents.find(item => item.name === 'workflow-planner').status, 'outdated');
    const upgradedCodex = fHosts.evolve('skill', 'install', '--scope', 'project', '--host', 'codex', '--upgrade', '--yes');
    assert.ok(upgradedCodex.agents.upgraded.includes('workflow-planner'));
    const freshStatus = fHosts.evolve('skill', 'status', '--scope', 'project', '--host', 'codex');
    assert.equal(freshStatus.targets[0].agents.find(item => item.name === 'workflow-planner').status, 'up_to_date');

    assert.equal(readFileSync(join(fHosts.root, 'AGENTS.md'), 'utf8').match(/^# Self-Evolving Workflow$/gm)?.length, 1);
    assert.match(readFileSync(join(fHosts.root, 'AGENTS.md'), 'utf8'), /Closeout & Self-Evolution/);
    assert.match(readFileSync(join(fHosts.root, 'AGENTS.md'), 'utf8'), /agent-usage/);

    fHosts.git('add', '.codex', '.claude', '.agents', 'AGENTS.md', 'CLAUDE.md');
    fHosts.git('commit', '-qm', 'Commit multi-host skills');
    assert.equal(fHosts.evolve('skill', 'validate', 'ew-odyssey-debug').package_path, '.agents/skills/ew-odyssey');
  } finally {
    fHosts.cleanup();
  }
});

test('Skill search_profile binds to Run packets and prioritizes matching episodic context', () => {
  const f = fixture('evolve-search-profile-');
  try {
    f.agent('kb', 'add', 'Pipeline failed on port lock', '--id', 'mem-generic', '--type', 'work_fact');
    f.agent('kb', 'add', 'Pipeline failed because WAL lock lingered', '--id', 'mem-error', '--type', 'error');
    const opened = f.open('profile-s1', 'ew-debug');
    const run = f.next('profile-s1', opened.orchestration_revision);
    assert.equal(run.knowledge_profile.task, 'debug');
    assert.deepEqual(run.knowledge_profile.memory_types, ['error', 'correction', 'verified_fix']);
    assert.deepEqual(run.skill_ref.search_profile.memory, ['error', 'correction', 'verified_fix']);

    const tracePath = join(run.run_dir, 'knowledge-reads.json');
    const ctx = f.agent('search', 'Pipeline failed', '--from', 'kb', '--mode', 'context', '--session', 'profile-s1', '--reads', tracePath);
    assert.deepEqual(ctx.episodic.map(item => item.id), ['mem-error', 'mem-generic']);
    assert.equal(ctx.context_scope.session_id, 'profile-s1');
    const memorySearch = ctx.knowledge_reads.searches.find(item => item.source === 'memory');
    assert.deepEqual(memorySearch.returned_ids, ['mem-error', 'mem-generic']);
    const exact = f.agent('kb', 'get', 'mem-error', '--reads', tracePath, '--from-search', memorySearch.search_id);
    assert.equal(exact.kind, 'episodic');
    assert.ok(exact.knowledge_reads.reads.some(item => item.kind === 'memory' && item.id === 'mem-error'));
  } finally {
    f.cleanup();
  }
});

test('Streamlined CLI omits actor/revisions/skill-read, cleans empty cancelled runs, and chains complete --next', () => {
  const f = fixture('evolve-streamlined-');
  try {
    const session = 'streamlined';
    const opened = f.evolve('session', 'create', 'Streamlined chain', '--id', session, '--chain', 'ew-analyze,ew-plan');
    assert.equal(opened.receipt.actor, 'agent');

    const run1 = f.evolve('run', 'create', '--session', session);
    assert.equal(run1.run_id, 'run-001');
    assert.equal(run1.receipt.actor, 'agent');
    assert.equal(run1.skill_entry_path, '.agents/skills/ew-orchestrate/steps/ew-analyze/SKILL.md');
    assert.equal(existsSync(join(run1.run_dir, 'outputs')), true);
    assert.ok(run1.skill_reads.missing.length > 0);

    f.saveArtifact(run1, 'findings.json', { findings: ['ok'] });
    const gates = run1.gates.exit.flatMap(g => ['--gate', g]);
    const checked = f.evolve('run', 'check', run1.run_id, '--session', session, ...gates);
    assert.equal(checked.completion_preflight.ready, true);
    assert.ok(checked.skill_reads.missing.length > 0);

    const completed = f.evolve('run', 'complete', run1.run_id, '--session', session,
      '--summary', 'Analyzed without skill-read', ...gates, '--next');
    assert.equal(completed.status, 'sealed');
    assert.equal(completed.receipt.actor, 'agent');
    assert.ok(completed.skill_reads.missing.length > 0);
    assert.equal(completed.next_run.run_id, 'run-002');
    assert.equal(completed.next_run.task.command, 'ew-plan');
    assert.equal(completed.next_run.skill_entry_path,
      completed.next_run.skill_ref.package_path + '/' + completed.next_run.skill_ref.entry);
    assert.equal(existsSync(join(completed.next_run.run_dir, 'outputs')), true);

    f.saveArtifact(completed.next_run, 'plan.json', { steps: ['S1'] });
    const planGates = completed.next_run.gates.exit.flatMap(g => ['--gate', g]);
    const completedPlan = f.evolve('run', 'complete', completed.next_run.run_id, '--session', session,
      '--summary', 'Planned cleanly', ...planGates, '--next');
    assert.equal(completedPlan.status, 'sealed');
    assert.equal(completedPlan.continuation.action, 'complete');
    assert.equal(completedPlan.next_run, undefined);

    const sealedSession = f.evolve('session', 'complete', '--session', session);
    assert.equal(sealedSession.status, 'completed');
    assert.equal(sealedSession.receipt.actor, 'agent');

    const compSession = 'companion-cleanup';
    f.evolve('session', 'create', 'Companion test', '--id', compSession, '--chain', 'ew-companion');
    const compEmpty = f.evolve('run', 'create', '--session', compSession);
    assert.equal(compEmpty.skill_entry_path, '.agents/skills/ew-orchestrate/steps/ew-companion/SKILL.md');
    assert.equal(existsSync(join(compEmpty.run_dir, 'outputs')), false);
    mkdirSync(join(compEmpty.run_dir, 'outputs'), { recursive: true });
    const cancelledEmpty = f.evolve('run', 'cancel', compEmpty.run_id, '--session', compSession, '--reason', 'No edits needed');
    assert.equal(cancelledEmpty.status, 'cancelled');
    assert.equal(existsSync(compEmpty.run_dir), false);

    const compWithFile = f.evolve('run', 'create', '--session', compSession);
    mkdirSync(join(compWithFile.run_dir, 'outputs'), { recursive: true });
    writeFileSync(join(compWithFile.run_dir, 'outputs', 'note.txt'), 'preserve me');
    const cancelledWithFile = f.evolve('run', 'cancel', compWithFile.run_id, '--session', compSession, '--reason', 'Escalate with notes');
    assert.equal(cancelledWithFile.status, 'cancelled');
    assert.equal(existsSync(compWithFile.run_dir), true);
    assert.equal(existsSync(join(compWithFile.run_dir, 'outputs', 'note.txt')), true);

    assert.throws(() => f.evolve('run', 'create', '--session', compSession, '--actor', 'a', '--participant', 'b'),
      /Participant must match the actor/);
  } finally {
    f.cleanup();
  }
});

test('Plugin install and export create host-valid bundles for claude, codex, and agy', () => {
  const mkRepo = prefix => {
    const f = fixture(prefix);
    f.git('rm', '-rfq', '.agents');
    rmSync(join(f.root, '.evolve', 'install-manifest.json'), { force: true });
    f.git('commit', '-qm', 'Remove default .agents directory');
    return f;
  };

  const f = mkRepo('evolve-plugin-install-');
  try {
    // Preserve pre-existing entries in .agents/plugins/marketplace.json for Codex.
    f.write('.agents/plugins/marketplace.json', JSON.stringify({
      name: 'team-marketplace',
      interface: { displayName: 'Team Marketplace' },
      plugins: [{ name: 'existing-plugin', source: { source: 'local', path: './plugins/existing' } }],
    }, null, 2));

    const installed = f.evolve('skill', 'install', '--plugin', '--scope', 'project', '--host', 'all', '--yes');
    assert.equal(installed.mode, 'plugin');
    assert.deepEqual(installed.hosts, ['codex', 'claude', 'agy']);
    assert.equal(installed.targets.length, 3);

    // AGY plugin layout
    const agyDir = join(f.root, '.agents', 'plugins', 'self-evolving-workflow');
    const agyManifest = JSON.parse(readFileSync(join(agyDir, 'plugin.json'), 'utf8'));
    assert.equal(agyManifest.name, 'self-evolving-workflow');
    assert.equal(agyManifest.logo, 'assets/logo.svg');
    assert.ok(existsSync(join(agyDir, 'assets', 'logo.svg')));
    assert.ok(existsSync(join(agyDir, 'rules', 'AGENTS.md')));
    assert.ok(existsSync(join(agyDir, 'skills', 'ew-orchestrate', 'SKILL.md')));
    assert.ok(existsSync(join(agyDir, 'agents', 'workflow-planner.md')));

    // Claude plugin & marketplace layout
    const claudeDir = join(f.root, '.claude', 'plugins', 'self-evolving-workflow');
    const claudeManifest = JSON.parse(readFileSync(join(claudeDir, '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.equal(claudeManifest.name, 'self-evolving-workflow');
    assert.ok(claudeManifest.skills.includes('./skills/ew-orchestrate'));
    const claudeMarket = JSON.parse(readFileSync(join(f.root, '.claude', 'plugins', '.claude-plugin', 'marketplace.json'), 'utf8'));
    assert.equal(claudeMarket.plugins[0].source, './self-evolving-workflow');
    const claudeInstructions = readFileSync(join(f.root, 'CLAUDE.md'), 'utf8');
    assert.match(claudeInstructions, /evolve --version/);
    assert.match(claudeInstructions, /task scope changes mid-conversation/);
    assert.match(claudeInstructions, /\.claude\/plugins\/self-evolving-workflow\/skills\//);

    // Codex plugin & marketplace layout
    const codexDir = join(f.root, '.codex', 'plugins', 'self-evolving-workflow');
    const codexPortable = JSON.parse(readFileSync(join(codexDir, 'plugin.json'), 'utf8'));
    assert.equal(codexPortable.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    assert.ok(codexPortable.extensions['com.openai'].interface.shortDescription.length <= 30);
    assert.ok(existsSync(join(codexDir, '.codex-plugin', 'plugin.json')));
    assert.ok(existsSync(join(codexDir, 'agents', 'workflow-planner.toml')));
    const codexMarket = JSON.parse(readFileSync(join(f.root, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
    assert.equal(codexMarket.name, 'team-marketplace');
    assert.deepEqual(codexMarket.plugins.map(item => item.name), ['existing-plugin', 'self-evolving-workflow']);
    assert.equal(codexMarket.plugins[1].source.path, './.codex/plugins/self-evolving-workflow');
    assert.match(readFileSync(join(f.root, 'AGENTS.md'), 'utf8'), /\.codex\/plugins\/self-evolving-workflow\/skills\//);

    // Status & upgrade lifecycle
    const freshStatus = f.evolve('skill', 'status', '--plugin', '--scope', 'project', '--host', 'all');
    assert.equal(freshStatus.schema_version, 'evolve-plugin-status/1.0');
    assert.ok(freshStatus.targets.every(item => item.status === 'up_to_date'));
    writeFileSync(join(agyDir, 'rules', 'AGENTS.md'), 'stale\n', 'utf8');
    const staleStatus = f.evolve('skill', 'status', '--plugin', '--scope', 'project', '--host', 'agy');
    assert.equal(staleStatus.targets[0].status, 'outdated');
    const upgraded = f.evolve('skill', 'install', '--plugin', '--scope', 'project', '--host', 'agy', '--upgrade', '--yes');
    assert.equal(upgraded.action_status, 'upgraded');
    assert.equal(f.evolve('skill', 'status', '--plugin', '--scope', 'project', '--host', 'agy').targets[0].status, 'up_to_date');

    // Committed project plugin binds runs cleanly
    f.git('add', '.agents', '.claude', '.codex', 'AGENTS.md', 'CLAUDE.md');
    f.git('commit', '-qm', 'Commit plugin installations');
    assert.equal(f.evolve('skill', 'validate', 'ew-analyze').package_path, '.agents/plugins/self-evolving-workflow/skills/ew-orchestrate/steps/ew-analyze');

    // Export standalone universal & host-specific bundles without touching project files
    const exportedUniversal = f.evolve('skill', 'install', '--plugin', '--path', 'out-universal', '--yes');
    assert.equal(exportedUniversal.kind, 'universal');
    assert.ok(existsSync(join(f.root, 'out-universal', '.claude-plugin', 'plugin.json')));
    assert.ok(existsSync(join(f.root, 'out-universal', '.claude-plugin', 'marketplace.json')));
    assert.ok(existsSync(join(f.root, 'out-universal', '.codex-plugin', 'plugin.json')));
    assert.ok(existsSync(join(f.root, 'out-universal', '.agents', 'plugins', 'marketplace.json')));
    assert.ok(existsSync(join(f.root, 'out-universal', '.antigravity-plugin', 'plugin.json')));
    assert.ok(existsSync(join(f.root, 'out-universal', 'rules', 'AGENTS.md')));
    f.write('non-plugin/file.txt', 'keep');
    assert.throws(() => f.evolve('skill', 'install', '--plugin', '--path', 'non-plugin', '--yes'), /not an Evolve plugin/);

    // User-scope plugin installation in isolated HOME
    const home2 = join(f.root, 'user-home');
    mkdirSync(home2, { recursive: true });
    const userInstalled = JSON.parse(execFileSync(process.execPath, [
      cli, 'skill', 'install', '--plugin', '--scope', 'user', '--host', 'all', '--yes',
    ], {
      cwd: f.root,
      env: { ...f.env, HOME: home2, USERPROFILE: home2, CODEX_HOME: join(home2, '.codex'), CLAUDE_CONFIG_DIR: join(home2, '.claude') },
      encoding: 'utf8',
      windowsHide: true,
    }));
    assert.equal(userInstalled.scope, 'user');
    assert.ok(existsSync(join(home2, '.gemini', 'config', 'plugins', 'self-evolving-workflow', 'plugin.json')));
    assert.ok(existsSync(join(home2, '.claude', 'plugins', 'local', 'self-evolving-workflow', '.claude-plugin', 'plugin.json')));
    assert.ok(existsSync(join(home2, '.agents', 'plugins', 'self-evolving-workflow', '.codex-plugin', 'plugin.json')));
    assert.ok(existsSync(join(home2, '.agents', 'plugins', 'marketplace.json')));

    // Running `evolve update` inside the source checkout itself skips source skills/ and quick-installs user scope.
    const repoRoot = dirname(dirname(cli));
    const home3 = join(f.root, 'user-home-repo');
    mkdirSync(home3, { recursive: true });
    const repoUpdate = JSON.parse(execFileSync(process.execPath, [cli, 'update'], {
      cwd: repoRoot,
      env: { ...f.env, HOME: home3, USERPROFILE: home3, CODEX_HOME: join(home3, '.codex'), CLAUDE_CONFIG_DIR: join(home3, '.claude') },
      encoding: 'utf8',
      windowsHide: true,
    }));
    assert.equal(repoUpdate.mode, 'quick_install');
    assert.deepEqual(repoUpdate.scopes, ['user']);
    assert.ok(existsSync(join(home3, '.codex', 'skills', 'ew-orchestrate', 'SKILL.md')));
    assert.throws(() => execFileSync(process.execPath, [cli, 'update', '--path', 'out'], {
      cwd: f.root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }), /--path is only supported/);
  } finally {
    f.cleanup();
  }
});

test('renameWithRetry retries transient Windows lock errors and fails fast otherwise', () => {
  const f = fixture('evolve-rename-retry-');
  try {
    const src = join(f.root, 'staged-dir');
    const dest = join(f.root, 'target-dir');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'SKILL.md'), '# test\n', 'utf8');

    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'];
    const slept = [];
    let attempts = 0;
    renameWithRetry(src, dest, {
      platform: 'win32',
      delaysMs: [10, 20, 40, 80],
      sleep: ms => slept.push(ms),
      rename(from, to) {
        attempts += 1;
        if (attempts <= transientCodes.length) {
          throw Object.assign(new Error(`transient ${transientCodes[attempts - 1]}`), {
            code: transientCodes[attempts - 1],
          });
        }
        renameSync(from, to);
      },
    });
    assert.equal(attempts, 4);
    assert.deepEqual(slept, [10, 20, 40]);
    assert.equal(existsSync(src), false);
    assert.equal(readFileSync(join(dest, 'SKILL.md'), 'utf8'), '# test\n');

    // Exercises default Atomics.wait sleepSync path with a minimal delay.
    let realSleepAttempts = 0;
    const dest2 = join(f.root, 'target-dir-2');
    renameWithRetry(dest, dest2, {
      platform: 'win32',
      delaysMs: [1],
      rename(from, to) {
        realSleepAttempts += 1;
        if (realSleepAttempts === 1) {
          throw Object.assign(new Error('transient EPERM'), { code: 'EPERM' });
        }
        renameSync(from, to);
      },
    });
    assert.equal(realSleepAttempts, 2);
    assert.equal(readFileSync(join(dest2, 'SKILL.md'), 'utf8'), '# test\n');

    // Stops after bounded retries and rethrows the original error.
    const exhaustedSlept = [];
    let exhaustedAttempts = 0;
    assert.throws(() => renameWithRetry('a', 'b', {
      platform: 'win32',
      delaysMs: [5, 10],
      sleep: ms => exhaustedSlept.push(ms),
      rename() {
        exhaustedAttempts += 1;
        throw Object.assign(new Error('still locked'), { code: 'EPERM' });
      },
    }), /still locked/);
    assert.equal(exhaustedAttempts, 3);
    assert.deepEqual(exhaustedSlept, [5, 10]);

    // Non-transient error codes fail immediately on Windows.
    const nonTransientSlept = [];
    let nonTransientAttempts = 0;
    assert.throws(() => renameWithRetry('a', 'b', {
      platform: 'win32',
      delaysMs: [5, 10],
      sleep: ms => nonTransientSlept.push(ms),
      rename() {
        nonTransientAttempts += 1;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
    }), /missing/);
    assert.equal(nonTransientAttempts, 1);
    assert.deepEqual(nonTransientSlept, []);

    // Non-Windows platforms do not retry EPERM.
    const posixSlept = [];
    let posixAttempts = 0;
    assert.throws(() => renameWithRetry('a', 'b', {
      platform: 'linux',
      delaysMs: [5, 10],
      sleep: ms => posixSlept.push(ms),
      rename() {
        posixAttempts += 1;
        throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      },
    }), /permission denied/);
    assert.equal(posixAttempts, 1);
    assert.deepEqual(posixSlept, []);
  } finally {
    f.cleanup();
  }
});

function bareGitRepo(prefix) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const runCli = (args, cwd = root) => JSON.parse(
    execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', windowsHide: true }),
  );
  const write = (rel, text) => {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, 'utf8');
  };
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Evolve test');
  git('config', 'user.email', 'evolve@example.invalid');
  write('.gitignore', '.evolve/*\n!.evolve/skills/\n!.evolve/agents/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'init');
  return {
    root,
    git,
    runCli,
    write,
    cleanup: () => rmSync(root, { recursive: true, force: true, ...RM_RETRY_OPTIONS }),
  };
}

test('evolve isolated layout, AGENTS.md CLI guard, per-entry merge link coexistence, mixed-host updates, and status/update isolation', () => {
  const f = bareGitRepo('evolve-isolated-link-');
  try {
    // 1. Install into isolated .evolve/skills + .evolve/agents
    const installed = f.runCli(['skill', 'install', '--scope', 'project', '--host', 'evolve', '--yes', '--root', f.root]);
    assert.equal(installed.host, 'evolve');
    assert.equal(existsSync(join(f.root, '.evolve', 'skills', 'ew-orchestrate', 'SKILL.md')), true);
    assert.equal(existsSync(join(f.root, '.evolve', 'agents', 'workflow-executor.md')), true);
    const agentsGuide = readFileSync(join(f.root, 'AGENTS.md'), 'utf8');
    assert.match(agentsGuide, /\*\*Activation guard\*\*:/);
    assert.match(agentsGuide, /evolve --version/);
    assert.doesNotMatch(agentsGuide, /evolve_workflow/);
    assert.match(agentsGuide, /`\.evolve\/skills\/`/);

    // Commit .evolve/skills, .evolve/agents, AGENTS.md, plus company custom & tracked skills in .agents/skills
    f.write('.agents/skills/company-deploy/SKILL.md', '---\nname: company-deploy\n---\n# Company skill\n');
    cpSync(join(f.root, '.evolve', 'skills', 'ew-knowledge'), join(f.root, '.agents', 'skills', 'ew-knowledge'), { recursive: true });
    f.git('add', '.evolve/skills', '.evolve/agents', 'AGENTS.md', '.agents/skills/company-deploy', '.agents/skills/ew-knowledge');
    f.git('commit', '-qm', 'Add isolated evolve layout and tracked company skills');

    // Create untracked leftovers:
    // (a) identical untracked leftover -> should be replaced safely
    cpSync(join(f.root, '.evolve', 'skills', 'ew-orchestrate'), join(f.root, '.agents', 'skills', 'ew-orchestrate'), { recursive: true });
    // (b) modified untracked directory -> should report conflict and stay untouched
    cpSync(join(f.root, '.evolve', 'skills', 'ew-impeccable'), join(f.root, '.agents', 'skills', 'ew-impeccable'), { recursive: true });
    writeFileSync(join(f.root, '.agents', 'skills', 'ew-impeccable', 'CUSTOM.txt'), 'company local override\n', 'utf8');
    // (c) untracked directory containing a nested symlink -> must NOT be mistaken as identical leftover
    cpSync(join(f.root, '.evolve', 'skills', 'ew-swarm'), join(f.root, '.agents', 'skills', 'ew-swarm'), { recursive: true });
    const dummyDir = join(f.root, 'dummy-nested-target');
    mkdirSync(dummyDir, { recursive: true });
    symlinkSync(dummyDir, join(f.root, '.agents', 'skills', 'ew-swarm', 'nested-link'), process.platform === 'win32' ? 'junction' : 'dir');

    // 2. Apply default entries-mode link to agy (.agents/skills + .agents/agents)
    const linked = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    assert.equal(linked.schema_version, 'evolve-skill-link/1.0');
    assert.equal(linked.mode, 'entries');

    const byPath = new Map(linked.entries.map(item => [item.link_path, item]));
    assert.equal(byPath.get('.agents/skills/ew-orchestrate')?.status, 'replaced');
    assert.equal(byPath.get('.agents/skills/ew-orchestrate')?.replaced_leftover, true);
    assert.equal(lstatSync(join(f.root, '.agents', 'skills', 'ew-orchestrate')).isSymbolicLink(), true);

    assert.equal(byPath.get('.agents/skills/ew-knowledge')?.status, 'conflict');
    assert.match(byPath.get('.agents/skills/ew-knowledge')?.detail ?? '', /Git-tracked/);
    assert.equal(lstatSync(join(f.root, '.agents', 'skills', 'ew-knowledge')).isSymbolicLink(), false);

    assert.equal(byPath.get('.agents/skills/ew-impeccable')?.status, 'conflict');
    assert.equal(readFileSync(join(f.root, '.agents', 'skills', 'ew-impeccable', 'CUSTOM.txt'), 'utf8'), 'company local override\n');

    assert.equal(byPath.get('.agents/skills/ew-swarm')?.status, 'conflict');
    assert.match(byPath.get('.agents/skills/ew-swarm')?.detail ?? '', /symlinks/);

    assert.equal(byPath.get('.agents/skills/ew-odyssey')?.status, 'linked');
    assert.equal(existsSync(join(f.root, '.agents', 'skills', 'company-deploy', 'SKILL.md')), true);

    // Mixed host agy still holds real copies (ew-knowledge / ew-impeccable / ew-swarm) alongside managed links:
    // status MUST keep agy visible and explicit `update --host agy` MUST succeed without throwing!
    const mixedStatus = f.runCli(['skill', 'status', '--scope', 'project', '--root', f.root]);
    assert.ok(mixedStatus.targets.some(t => t.host === 'agy'));
    const explicitAgyUpdate = f.runCli(['update', '--scope', 'project', '--host', 'agy', '--root', f.root]);
    const agyUpdateTarget = explicitAgyUpdate.skills.targets.find(t => t.host === 'agy');
    assert.ok(agyUpdateTarget);
    assert.ok(agyUpdateTarget.kept.includes('ew-orchestrate'));
    assert.ok(agyUpdateTarget.upgraded.includes('ew-impeccable'));
    assert.equal(lstatSync(join(f.root, '.agents', 'skills', 'ew-orchestrate')).isSymbolicLink(), true);
    assert.equal(existsSync(join(f.root, '.agents', 'skills', 'company-deploy', 'SKILL.md')), true);

    // Exclude patterns must be per-entry with no trailing slash and never hide parent .agents/skills
    const excludeText = readFileSync(linked.exclude_path, 'utf8');
    assert.match(excludeText, /# evolve:local-links:start/);
    assert.ok(linked.excluded.includes('/.agents/skills/ew-orchestrate'));
    assert.ok(linked.excluded.includes('/.agents/skills/ew-odyssey'));
    assert.ok(!linked.excluded.includes('/.agents/skills'));
    assert.ok(linked.excluded.every(pattern => !pattern.endsWith('/')));

    // Managed links must not appear as untracked in git status
    const porcelain = execFileSync('git', ['status', '--porcelain'], { cwd: f.root, encoding: 'utf8' });
    assert.doesNotMatch(porcelain, /ew-orchestrate/);
    assert.doesNotMatch(porcelain, /ew-odyssey/);

    // 3. Stale manifest record + per-entry links on claude must be ignored by skill status & default evolve update,
    //    while explicit `update --host claude` also completes without throwing.
    const claudeLinked = f.runCli(['skill', 'link', '--host', 'claude', '--root', f.root]);
    assert.equal(claudeLinked.mode, 'entries');
    assert.equal(lstatSync(join(f.root, '.claude', 'skills', 'ew-orchestrate')).isSymbolicLink(), true);

    const manifestPath = join(f.root, '.evolve', 'install-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.targets[join(f.root, '.claude', 'skills')] = {
      scope: 'project',
      host: 'claude',
      skills_dir: join(f.root, '.claude', 'skills'),
      instructions: join(f.root, 'CLAUDE.md'),
      updated_at: new Date().toISOString(),
      package_version: '0.0.1',
      skills: {},
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    const status = f.runCli(['skill', 'status', '--scope', 'project', '--root', f.root]);
    assert.ok(status.targets.some(t => t.host === 'evolve'));
    assert.ok(!status.targets.some(t => t.host === 'claude'));

    const explicitClaudeUpdate = f.runCli(['update', '--scope', 'project', '--host', 'claude', '--root', f.root]);
    assert.equal(explicitClaudeUpdate.status, 'updated');
    assert.equal(lstatSync(join(f.root, '.claude', 'skills', 'ew-orchestrate')).isSymbolicLink(), true);

    // Add a custom skill into .evolve/skills and remove it later to test dangling link pruning
    f.write('.evolve/skills/ew-temp-custom/SKILL.md', '---\nname: ew-temp-custom\n---\n# Temp\n');
    const refreshed = f.runCli(['skill', 'link', '--host', 'claude', '--root', f.root]);
    assert.equal(refreshed.entries.find(e => e.link_path === '.claude/skills/ew-temp-custom')?.status, 'linked');
    rmSync(join(f.root, '.evolve', 'skills', 'ew-temp-custom'), { recursive: true, force: true, ...RM_RETRY_OPTIONS });
    const updated = f.runCli(['update', '--scope', 'project', '--root', f.root]);
    assert.ok(updated.skills.targets.some(t => t.host === 'evolve'));
    assert.ok(!updated.skills.targets.some(t => t.host === 'claude'));
    assert.equal(existsSync(join(f.root, '.claude', 'skills', 'ew-temp-custom')), false);

    // 4. Remove claude links -> empty untracked .claude/skills cleaned, .claude parent kept; agy keeps company-deploy
    const removedClaude = f.runCli(['skill', 'link', 'remove', '--host', 'claude', '--root', f.root]);
    assert.ok(removedClaude.entries.some(e => e.link_path === '.claude/skills/ew-orchestrate' && e.status === 'removed'));
    assert.equal(existsSync(join(f.root, '.claude', 'skills')), false);
    assert.equal(existsSync(join(f.root, '.claude')), true);

    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);
    assert.equal(existsSync(join(f.root, '.agents', 'skills', 'company-deploy', 'SKILL.md')), true);
    assert.equal(existsSync(join(f.root, '.agents', 'skills', 'ew-knowledge', 'SKILL.md')), true);
    assert.equal(lstatSync(join(f.root, '.agents', 'skills', 'ew-knowledge')).isSymbolicLink(), false);
    assert.equal(existsSync(join(f.root, '.agents', 'skills', 'ew-odyssey')), false);
  } finally {
    f.cleanup();
  }
});

test('evolve skill link legacy dir-mode migration, per-host modes, multi-worktree prefs/warnings, and local git hooks', () => {
  const f = bareGitRepo('evolve-link-worktree-');
  let wtPath;
  let wtWarnPath;
  try {
    f.runCli(['skill', 'install', '--scope', 'project', '--host', 'evolve', '--yes', '--root', f.root]);
    f.git('add', '.evolve/skills', '.evolve/agents', 'AGENTS.md');
    f.git('commit', '-qm', 'Initial isolated evolve install');

    // 1. Legacy dir-mode link -> migrate losslessly to entries mode
    const dirLinked = f.runCli(['skill', 'link', '--host', 'claude', '--mode', 'dir', '--root', f.root]);
    assert.equal(dirLinked.mode, 'dir');
    assert.equal(lstatSync(join(f.root, '.claude', 'skills')).isSymbolicLink(), true);
    assert.ok(dirLinked.excluded.includes('/.claude/skills'));

    const migrated = f.runCli(['skill', 'link', '--host', 'claude', '--mode', 'entries', '--root', f.root]);
    assert.equal(migrated.mode, 'entries');
    assert.equal(lstatSync(join(f.root, '.claude', 'skills')).isSymbolicLink(), false);
    assert.equal(lstatSync(join(f.root, '.claude', 'skills', 'ew-orchestrate')).isSymbolicLink(), true);
    assert.equal(existsSync(join(f.root, '.evolve', 'skills', 'ew-orchestrate', 'SKILL.md')), true);
    assert.ok(!migrated.excluded.includes('/.claude/skills'));
    assert.ok(migrated.excluded.includes('/.claude/skills/ew-orchestrate'));

    // Per-host modes coexist cleanly across `evolve update` (claude=entries, agy=dir)
    const dirAgy = f.runCli(['skill', 'link', '--host', 'agy', '--mode', 'dir', '--root', f.root]);
    assert.equal(dirAgy.mode, 'dir');
    const mixedModeUpdate = f.runCli(['update', '--scope', 'project', '--root', f.root]);
    assert.ok(mixedModeUpdate.links);
    assert.ok(mixedModeUpdate.links.warnings.every(w => /Developer Mode|hardlink/i.test(w)));
    assert.equal(lstatSync(join(f.root, '.claude', 'skills')).isSymbolicLink(), false);
    assert.equal(lstatSync(join(f.root, '.claude', 'skills', 'ew-orchestrate')).isSymbolicLink(), true);
    assert.equal(lstatSync(join(f.root, '.agents', 'skills')).isSymbolicLink(), true);
    writeFileSync(join(f.root, '.agents', 'skills', 'ew-impeccable', 'CUSTOM.txt'), 'company local override\n', 'utf8');
    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);

    // 2. Create a second worktree via WorktreeManager -> auto-links using shared repo prefs!
    const manager = new WorktreeManager();
    const wt = manager.create(f.root, { name: 'wt-auto-link' });
    wtPath = wt.path;
    assert.equal(lstatSync(join(wtPath, '.claude', 'skills', 'ew-orchestrate')).isSymbolicLink(), true);

    // Removing links in second worktree must preserve shared info/exclude entries still used by primary worktree
    f.runCli(['skill', 'link', 'remove', '--host', 'claude', '--root', wtPath], wtPath);
    const excludeAfterWtRemove = readFileSync(migrated.exclude_path, 'utf8');
    assert.match(excludeAfterWtRemove, /\/\.claude\/skills\/ew-orchestrate/);

    // Zero-arg apply in second worktree reuses shared prefs, and --all-worktrees syncs both
    const zeroArg = f.runCli(['skill', 'link', '--root', wtPath], wtPath);
    assert.equal(zeroArg.entries.find(e => e.link_path === '.claude/skills/ew-orchestrate')?.status, 'linked');
    const syncedAll = f.runCli(['skill', 'link', '--all-worktrees', '--root', f.root]);
    assert.equal(syncedAll.worktrees?.length, 1);

    // Actionable dir-mode conflict in a new worktree surfaces warning on WorktreeInfo instead of silent null
    f.write('.codex/skills/team-skill/SKILL.md', '---\nname: team-skill\n---\n# Team\n');
    f.git('add', '.codex/skills/team-skill/SKILL.md');
    f.git('commit', '-qm', 'Add tracked codex skill');
    f.runCli(['skill', 'link', '--host', 'codex', '--mode', 'dir', '--root', wtPath], wtPath);
    const wtWarn = manager.create(f.root, { name: 'wt-link-warn' });
    wtWarnPath = wtWarn.path;
    assert.ok(wtWarn.warnings?.some(msg => /Refusing to link over Git-tracked path: \.codex\/skills/.test(msg)));
    manager.remove(wtWarnPath, { force: true, deleteBranch: true, repoRoot: f.root });
    wtWarnPath = undefined;
    f.runCli(['skill', 'link', 'remove', '--host', 'codex', '--root', wtPath], wtPath);

    // 3. Optional local Git hooks (post-checkout + post-merge) with preservation & core.hooksPath respect
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: f.root, encoding: 'utf8' }).trim();
    const absCommonDir = join(f.root, commonDir);
    const postCheckoutPath = join(absCommonDir, 'hooks', 'post-checkout');
    mkdirSync(dirname(postCheckoutPath), { recursive: true });
    writeFileSync(postCheckoutPath, '#!/bin/sh\necho user-hook\n', 'utf8');

    const hookInstalled = f.runCli(['skill', 'link', 'hook', 'install', '--root', f.root]);
    assert.equal(hookInstalled.custom_hooks_path, null);
    assert.equal(hookInstalled.hooks.every(h => h.status === 'installed'), true);
    const postCheckoutText = readFileSync(postCheckoutPath, 'utf8');
    assert.match(postCheckoutText, /echo user-hook/);
    assert.match(postCheckoutText, /# evolve:local-links:start/);

    const hookRemoved = f.runCli(['skill', 'link', 'hook', 'remove', '--root', f.root]);
    assert.equal(hookRemoved.hooks.every(h => h.status === 'removed'), true);
    assert.match(readFileSync(postCheckoutPath, 'utf8'), /echo user-hook/);
    assert.doesNotMatch(readFileSync(postCheckoutPath, 'utf8'), /# evolve:local-links:start/);

    // Respect custom core.hooksPath (e.g., husky)
    f.git('config', 'core.hooksPath', '.husky');
    const hookSkipped = f.runCli(['skill', 'link', 'hook', 'install', '--root', f.root]);
    assert.equal(hookSkipped.custom_hooks_path, '.husky');
    assert.equal(hookSkipped.hooks.every(h => h.status === 'skipped'), true);
    assert.equal(existsSync(join(f.root, '.husky', 'post-checkout')), false);

    manager.remove(wtPath, { force: true, deleteBranch: true, repoRoot: f.root });
    wtPath = undefined;
  } finally {
    for (const p of [wtWarnPath, wtPath]) {
      if (p && existsSync(p)) {
        try {
          new WorktreeManager().remove(p, { force: true, deleteBranch: true, repoRoot: f.root });
        } catch {
          // ignore cleanup error
        }
      }
    }
    f.cleanup();
  }
});

test('evolve skill link tracks hardlinks, detects detached copies after atomic source replacement, and protects local edits', () => {
  const f = bareGitRepo('evolve-link-hardlink-');
  try {
    f.runCli(['skill', 'install', '--scope', 'project', '--host', 'evolve', '--yes', '--root', f.root]);
    f.git('add', '.evolve/skills', '.evolve/agents', 'AGENTS.md');
    f.git('commit', '-qm', 'Initial isolated evolve install');

    // Simulate an active managed hardlink + worktree state (works on all OS filesystems)
    const agentsDestDir = join(f.root, '.claude', 'agents');
    mkdirSync(agentsDestDir, { recursive: true });
    const srcAgent = join(f.root, '.evolve', 'agents', 'workflow-executor.md');
    const destAgent = join(agentsDestDir, 'workflow-executor.md');
    linkSync(srcAgent, destAgent);

    const statusBefore = f.runCli(['skill', 'link', 'status', '--host', 'claude', '--root', f.root]);
    const activeEntry = statusBefore.entries.find(e => e.link_path === '.claude/agents/workflow-executor.md');
    assert.equal(activeEntry?.status, 'linked');
    assert.equal(activeEntry?.link_type, 'hardlink');

    // Apply with --agent-fallback hardlink records worktree state for active hardlinks
    const applied = f.runCli(['skill', 'link', '--host', 'claude', '--agent-fallback', 'hardlink', '--root', f.root]);
    assert.equal(applied.entries.find(e => e.link_path === '.claude/agents/workflow-executor.md')?.link_type, 'hardlink');

    // Explicit `update --host claude` keeps managed hardlink intact without overwriting
    const explicitUpdate = f.runCli(['update', '--scope', 'project', '--host', 'claude', '--root', f.root]);
    assert.equal(explicitUpdate.status, 'updated');
    assert.equal(
      lstatSync(destAgent, { bigint: true }).ino,
      lstatSync(srcAgent, { bigint: true }).ino,
    );

    // Atomic replacement of source file detaches the hardlink
    const tmpSrc = join(f.root, '.evolve', 'agents', '.workflow-executor.tmp');
    writeFileSync(tmpSrc, readFileSync(srcAgent, 'utf8') + '\n<!-- updated -->\n', 'utf8');
    renameSync(tmpSrc, srcAgent);

    const statusDetached = f.runCli(['skill', 'link', 'status', '--host', 'claude', '--root', f.root]);
    const detachedEntry = statusDetached.entries.find(e => e.link_path === '.claude/agents/workflow-executor.md');
    assert.equal(detachedEntry?.status, 'detached');
    assert.equal(detachedEntry?.link_type, 'hardlink');

    // Unmodified detached hardlink is safely rebuilt on re-apply
    const rebuilt = f.runCli(['skill', 'link', '--host', 'claude', '--agent-fallback', 'hardlink', '--root', f.root]);
    assert.equal(rebuilt.entries.find(e => e.link_path === '.claude/agents/workflow-executor.md')?.status, 'replaced');
    assert.match(readFileSync(destAgent, 'utf8'), /<!-- updated -->/);

    // Detach again, then locally edit the detached file -> must report conflict and protect user edit!
    writeFileSync(tmpSrc, readFileSync(srcAgent, 'utf8') + '\n<!-- updated-2 -->\n', 'utf8');
    renameSync(tmpSrc, srcAgent);
    writeFileSync(destAgent, '# User local modification\n', 'utf8');

    const conflictRun = f.runCli(['skill', 'link', '--host', 'claude', '--agent-fallback', 'hardlink', '--root', f.root]);
    assert.equal(conflictRun.entries.find(e => e.link_path === '.claude/agents/workflow-executor.md')?.status, 'conflict');
    assert.equal(readFileSync(destAgent, 'utf8'), '# User local modification\n');
  } finally {
    f.cleanup();
  }
});

test('evolve update refreshes managed links across secondary worktrees and upgrades installed link hooks', () => {
  const f = bareGitRepo('evolve-update-multi-wt-');
  let wtPath;
  try {
    f.runCli(['skill', 'install', '--scope', 'project', '--host', 'evolve', '--yes', '--root', f.root]);
    f.git('add', '.evolve/skills', '.evolve/agents', 'AGENTS.md');
    f.git('commit', '-qm', 'Initial isolated evolve install');

    f.runCli(['skill', 'link', '--host', 'claude', '--agent-fallback', 'hardlink', '--install-hook', '--root', f.root]);
    const manager = new WorktreeManager();
    const wt = manager.create(f.root, { name: 'wt-update-sync' });
    wtPath = wt.path;

    // Simulate a detached hardlink in secondary worktree + stale managed hook block
    const wtSrcAgent = join(wtPath, '.evolve', 'agents', 'workflow-executor.md');
    const wtDestAgent = join(wtPath, '.claude', 'agents', 'workflow-executor.md');
    const tmpWt = join(wtPath, '.evolve', 'agents', '.workflow-executor.wt.tmp');
    writeFileSync(tmpWt, readFileSync(wtSrcAgent, 'utf8') + '\n<!-- wt-updated -->\n', 'utf8');
    renameSync(tmpWt, wtSrcAgent);
    assert.notEqual(
      lstatSync(wtDestAgent, { bigint: true }).ino,
      lstatSync(wtSrcAgent, { bigint: true }).ino,
    );

    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: f.root, encoding: 'utf8' }).trim();
    const postMergePath = join(f.root, commonDir, 'hooks', 'post-merge');
    writeFileSync(postMergePath, '#!/bin/sh\n\n# evolve:local-links:start\necho outdated-hook\n# evolve:local-links:end\n', 'utf8');

    const updated = f.runCli(['update', '--scope', 'project', '--root', f.root]);
    assert.ok(updated.links);
    assert.equal(updated.links.worktrees?.length, 1);
    assert.equal(
      lstatSync(wtDestAgent, { bigint: true }).ino,
      lstatSync(wtSrcAgent, { bigint: true }).ino,
    );
    assert.match(readFileSync(postMergePath, 'utf8'), /evolve skill link --if-configured/);
    assert.doesNotMatch(readFileSync(postMergePath, 'utf8'), /outdated-hook/);

    manager.remove(wtPath, { force: true, deleteBranch: true, repoRoot: f.root });
    wtPath = undefined;
  } finally {
    if (wtPath && existsSync(wtPath)) {
      try {
        new WorktreeManager().remove(wtPath, { force: true, deleteBranch: true, repoRoot: f.root });
      } catch {
        // ignore cleanup error
      }
    }
    f.cleanup();
  }
});

test('evolve skill link --host agy manages .agents/skills.json in entries mode, merges custom entries, and protects tracked manifests', () => {
  const f = bareGitRepo('evolve-link-agy-manifest-');
  let wtPath;
  try {
    f.runCli(['skill', 'install', '--scope', 'project', '--host', 'evolve', '--yes', '--root', f.root]);
    f.git('add', '.evolve/skills', '.evolve/agents', 'AGENTS.md');
    f.git('commit', '-qm', 'Initial isolated evolve install');

    const manifestAbs = join(f.root, '.agents', 'skills.json');

    // 1. Fresh entries-mode link for agy creates .agents/skills.json and excludes it in .git/info/exclude
    const linked = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    const manifestEntry = linked.entries.find(e => e.link_path === '.agents/skills.json');
    assert.equal(manifestEntry?.status, 'linked');
    assert.equal(manifestEntry?.link_type, 'manifest');
    assert.equal(manifestEntry?.target_path, '.evolve/skills');
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), { entries: [{ path: '.evolve/skills' }] });
    assert.ok(linked.excluded.includes('/.agents/skills.json'));
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: f.root, encoding: 'utf8' }).trim(), '');

    const status = f.runCli(['skill', 'link', 'status', '--host', 'agy', '--root', f.root]);
    assert.equal(status.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'linked');

    const kept = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    assert.equal(kept.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'kept');

    // Multi-worktree: second worktree auto-creates managed manifest; removing in second keeps shared exclude
    const manager = new WorktreeManager();
    const wt = manager.create(f.root, { name: 'wt-agy-manifest' });
    wtPath = wt.path;
    assert.deepEqual(
      JSON.parse(readFileSync(join(wtPath, '.agents', 'skills.json'), 'utf8')),
      { entries: [{ path: '.evolve/skills' }] },
    );
    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', wtPath], wtPath);
    assert.equal(existsSync(join(wtPath, '.agents', 'skills.json')), false);
    assert.match(readFileSync(linked.exclude_path, 'utf8'), /\/\.agents\/skills\.json/);

    manager.remove(wtPath, { force: true, deleteBranch: true, repoRoot: f.root });
    wtPath = undefined;

    // Removing in primary deletes the managed file and cleans exclude
    const removed = f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);
    assert.equal(removed.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'removed');
    assert.equal(existsSync(manifestAbs), false);
    assert.ok(!removed.excluded.includes('/.agents/skills.json'));

    // 2. Existing untracked .agents/skills.json with custom entries + inherits: merge on apply, strip only managed entry on remove
    mkdirSync(dirname(manifestAbs), { recursive: true });
    const customDoc = {
      inherits: [{ path: '/shared/team-skills.json' }],
      entries: [{ path: 'tools/team-skills' }],
    };
    writeFileSync(manifestAbs, JSON.stringify(customDoc, null, 2) + '\n', 'utf8');

    const merged = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    assert.equal(merged.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'linked');
    assert.ok(!merged.excluded.includes('/.agents/skills.json'));
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), {
      inherits: [{ path: '/shared/team-skills.json' }],
      entries: [{ path: 'tools/team-skills' }, { path: '.evolve/skills' }],
    });

    const unmerged = f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);
    assert.equal(unmerged.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'removed');
    assert.equal(existsSync(manifestAbs), true);
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), customDoc);

    // 3. Git-tracked .agents/skills.json without .evolve/skills -> conflict, file untouched
    f.git('add', '.agents/skills.json');
    f.git('commit', '-qm', 'Track custom agy skills manifest');
    const trackedConflict = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    assert.equal(trackedConflict.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'conflict');
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), customDoc);
    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);

    // Git-tracked .agents/skills.json already containing .evolve/skills -> kept and untouched on remove
    const trackedWithEvolve = { entries: [{ path: 'tools/team-skills' }, { path: './.evolve/skills/' }] };
    writeFileSync(manifestAbs, JSON.stringify(trackedWithEvolve, null, 2) + '\n', 'utf8');
    f.git('add', '.agents/skills.json');
    f.git('commit', '-qm', 'Include .evolve/skills in tracked manifest');
    const trackedKept = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    assert.equal(trackedKept.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'kept');
    assert.ok(!trackedKept.excluded.includes('/.agents/skills.json'));
    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), trackedWithEvolve);

    // 4. Dir mode for agy does not create or require .agents/skills.json
    f.git('rm', '-q', '.agents/skills.json');
    f.git('commit', '-qm', 'Remove tracked manifest');
    const dirLinked = f.runCli(['skill', 'link', '--host', 'agy', '--mode', 'dir', '--root', f.root]);
    assert.equal(dirLinked.mode, 'dir');
    assert.equal(existsSync(manifestAbs), false);
    const dirStatus = f.runCli(['skill', 'link', 'status', '--host', 'agy', '--root', f.root]);
    assert.equal(dirStatus.entries.some(e => e.link_path === '.agents/skills.json'), false);
    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);

    // 5. Foreign .agents/skills junction: conflict preserved, manifest still applied, reported in status, and cleanly removed
    const foreignSkillsDir = join(f.root, 'team-external-skills');
    mkdirSync(foreignSkillsDir, { recursive: true });
    mkdirSync(join(f.root, '.agents'), { recursive: true });
    symlinkSync(foreignSkillsDir, join(f.root, '.agents', 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
    const foreignApply = f.runCli(['skill', 'link', '--host', 'agy', '--mode', 'entries', '--root', f.root]);
    assert.equal(foreignApply.entries.find(e => e.link_path === '.agents/skills')?.status, 'conflict');
    assert.equal(foreignApply.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'linked');
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), { entries: [{ path: '.evolve/skills' }] });

    const foreignStatus = f.runCli(['skill', 'link', 'status', '--host', 'agy', '--root', f.root]);
    assert.equal(foreignStatus.entries.find(e => e.link_path === '.agents/skills')?.status, 'conflict');
    assert.equal(foreignStatus.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'linked');

    const foreignRemoved = f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);
    assert.equal(foreignRemoved.entries.find(e => e.link_path === '.agents/skills')?.status, 'conflict');
    assert.equal(foreignRemoved.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'removed');
    assert.equal(existsSync(manifestAbs), false);
    assert.equal(lstatSync(join(f.root, '.agents', 'skills')).isSymbolicLink(), true);
    rmSync(join(f.root, '.agents', 'skills'), { recursive: true, force: true, ...RM_RETRY_OPTIONS });
    rmSync(foreignSkillsDir, { recursive: true, force: true, ...RM_RETRY_OPTIONS });

    // 6. Force-adding a generated manifest and then removing releases /.agents/skills.json from info/exclude
    const genAgain = f.runCli(['skill', 'link', '--host', 'agy', '--mode', 'entries', '--root', f.root]);
    assert.ok(genAgain.excluded.includes('/.agents/skills.json'));
    f.git('add', '-f', '.agents/skills.json');
    f.git('commit', '-qm', 'Force-track generated manifest');
    const removedTracked = f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);
    assert.ok(!removedTracked.excluded.includes('/.agents/skills.json'));
    assert.equal(existsSync(manifestAbs), true);
    f.git('rm', '-q', '.agents/skills.json');
    f.git('commit', '-qm', 'Clean force-tracked manifest');

    // 7. Cross-worktree protection: generated manifest in second worktree does not hide untracked custom manifest in primary
    const wtCustom = manager.create(f.root, { name: 'wt-agy-custom-exclude' });
    wtPath = wtCustom.path;
    mkdirSync(dirname(manifestAbs), { recursive: true });
    writeFileSync(manifestAbs, JSON.stringify({ entries: [{ path: 'tools/primary-custom' }] }, null, 2) + '\n', 'utf8');
    const wtApplied = f.runCli(['skill', 'link', '--host', 'agy', '--mode', 'entries', '--root', wtPath], wtPath);
    assert.equal(wtApplied.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'linked');
    assert.ok(!wtApplied.excluded.includes('/.agents/skills.json'));
    assert.ok(wtApplied.warnings.some(w => /info\/exclude/.test(w)));
    assert.match(execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: f.root, encoding: 'utf8' }), /\.agents\/skills\.json/);
    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', wtPath], wtPath);
    manager.remove(wtPath, { force: true, deleteBranch: true, repoRoot: f.root });
    wtPath = undefined;
    rmSync(manifestAbs, { force: true, ...RM_RETRY_OPTIONS });
  } finally {
    if (wtPath && existsSync(wtPath)) {
      try {
        new WorktreeManager().remove(wtPath, { force: true, deleteBranch: true, repoRoot: f.root });
      } catch {
        // ignore cleanup error
      }
    }
    f.cleanup();
  }
});

test('ew-prototype dual-track workflows, offline Node engines, and pruned ew-impeccable handoff operate end-to-end', () => {
  const f = fixture('evolve-prototype-dual-', ['ew-impeccable', 'ew-prototype']);
  try {
    const cli = join(process.cwd(), 'dist', 'workflow-cli.js');
    const archDoc = execFileSync(process.execPath, [cli, 'skill', 'workflows', 'show', 'ew-prototype-arch'], {
      cwd: f.root,
      encoding: 'utf8',
    });
    const feDoc = execFileSync(process.execPath, [cli, 'skill', 'workflows', 'show', 'ew-prototype-frontend'], {
      cwd: f.root,
      encoding: 'utf8',
    });
    assert.match(archDoc, /Architecture Prototype/);
    assert.match(feDoc, /Frontend Prototype/);

    const opened = f.open('proto-dual', 'ew-prototype');
    const run = f.next('proto-dual', opened.orchestration_revision);
    assert.equal(run.skill_ref.skill_id, 'ew-prototype');
    assert.equal(run.skill_ref.package_path, '.agents/skills/ew-prototype');
    readBound(f, 'proto-dual', run);

    const archPlaybook = f.evolve('run', 'read', 'skill', run.run_id, 'playbooks/architecture.md', '--session', 'proto-dual', '--from', 'SKILL.md');
    const fePlaybook = f.evolve('run', 'read', 'skill', run.run_id, 'playbooks/frontend.md', '--session', 'proto-dual', '--from', 'SKILL.md');
    assert.match(archPlaybook.markdown, /stack-eval\.mjs/);
    assert.match(fePlaybook.markdown, /ui-search\.mjs/);

    const protoScripts = join(f.root, '.agents', 'skills', 'ew-prototype', 'scripts');
    const uiSearch = JSON.parse(execFileSync(process.execPath, [
      join(protoScripts, 'ui-search.mjs'), 'developer analytics', '--stack', 'html-tailwind', '--design-system', '--json',
    ], { cwd: f.root, encoding: 'utf8' }));
    assert.ok(uiSearch.design_system?.colors?.primary);
    assert.ok(uiSearch.design_system?.stack_guidelines?.length > 0);

    const stackEval = JSON.parse(execFileSync(process.execPath, [
      join(protoScripts, 'stack-eval.mjs'), 'compare', '--domain', 'desktop', '--weights', 'performance=30,developer_experience=25', '--json',
    ], { cwd: f.root, encoding: 'utf8' }));
    assert.ok(stackEval.recommendation?.winner);
    assert.ok(Array.isArray(stackEval.ranking) && stackEval.ranking.length >= 3);

    const archScan = JSON.parse(execFileSync(process.execPath, [
      join(protoScripts, 'arch-scan.mjs'), '--dir', f.root, '--format', 'json',
    ], { cwd: f.root, encoding: 'utf8' }));
    assert.equal(archScan.schema_version, 'arch-scan/1.0');

    const previewPath = join(f.root, 'preview.html');
    execFileSync(process.execPath, [
      join(protoScripts, 'proto-preview.mjs'), 'developer dashboard', '--brand', 'linear.app', '--out', previewPath,
    ], { cwd: f.root, encoding: 'utf8' });
    assert.match(readFileSync(previewPath, 'utf8'), /<!doctype html>/i);

    const bomArchPath = join(f.root, 'arch-bom.json');
    writeFileSync(bomArchPath, '\uFEFF' + JSON.stringify({
      decision: 'Modular Desktop Core',
      chosen_stack: 'Tauri + Rust',
      alternatives: ['Electron'],
      tradeoffs: ['FFI boundary isolation'],
      fitness_checks: ['Run arch-scan.mjs cleanly'],
    }), 'utf8');

    const commitRes = JSON.parse(execFileSync(process.execPath, [
      join(protoScripts, 'proto-commit.mjs'),
      '--root', f.root,
      '--mode', 'fullstack',
      '--brand', 'linear.app',
      '--stack', 'html-tailwind',
      '--arch-json', bomArchPath,
      '--project-name', 'Test Workbench',
      '--out-json', join(run.run_dir, 'outputs', 'prototype-decision.json'),
    ], { cwd: f.root, encoding: 'utf8' }));
    assert.ok(commitRes.written.includes('DESIGN.md'));
    assert.ok(commitRes.written.some(p => p.startsWith('docs/adr/ADR-')));
    assert.equal(commitRes.frontend?.reference_brand, 'linear.app');
    assert.equal(commitRes.frontend?.color_mode, 'dark');
    assert.equal(commitRes.architecture?.chosen_stack, 'Tauri + Rust');
    assert.ok(commitRes.architecture?.architecture_template_evidence?.length > 0);
    assert.ok(existsSync(join(f.root, 'DESIGN.md')));
    assert.ok(existsSync(join(f.root, 'PRODUCT.md')));
    assert.ok(existsSync(join(f.root, '.impeccable', 'design.json')));
    assert.ok(existsSync(join(f.root, 'design-ref', 'MASTER.md')));
    assert.ok(existsSync(join(f.root, 'design-ref', 'tokens.css')));
    assert.ok(existsSync(join(f.root, 'architecture-decision.json')));
    assert.ok(existsSync(join(run.run_dir, 'outputs', 'prototype-decision.json')));
    const designMd = readFileSync(join(f.root, 'DESIGN.md'), 'utf8');
    assert.match(designMd, /source:\s*"ew-prototype"/);
    assert.match(designMd, /colorMode:\s*"dark"/);
    assert.doesNotMatch(designMd, /^world:/m);
    const impDesign = JSON.parse(readFileSync(join(f.root, '.impeccable', 'design.json'), 'utf8'));
    assert.equal(impDesign.schemaVersion, 2);
    assert.equal(impDesign.source, 'ew-prototype');

    assert.throws(() => {
      execFileSync(process.execPath, [
        join(protoScripts, 'ui-search.mjs'), 'saas', '--design-system', '--brand', 'nonexistent-xyz', '--json',
      ], { cwd: f.root, encoding: 'utf8' });
    }, /Brand DESIGN\.md not found/);

    assert.throws(() => {
      execFileSync(process.execPath, [
        join(protoScripts, 'proto-commit.mjs'), '--root', f.root, '--mode', 'frontend', '--brand', 'nonexistent-xyz',
      ], { cwd: f.root, encoding: 'utf8' });
    }, /Brand DESIGN\.md not found/);

    const tokenPass = JSON.parse(execFileSync(process.execPath, [
      join(protoScripts, 'validate-tokens.cjs'), '--dir', join(f.root, 'design-ref'), '--json',
    ], { cwd: f.root, encoding: 'utf8' }));
    assert.equal(tokenPass.violations.length, 0);

    const badCssPath = join(f.root, 'bad-hardcoded.css');
    writeFileSync(badCssPath, '.btn { color: #123456; padding: 24px; }\n', 'utf8');
    assert.throws(() => {
      execFileSync(process.execPath, [join(protoScripts, 'validate-tokens.cjs'), '--dir', f.root, '--json'], {
        cwd: f.root,
        encoding: 'utf8',
      });
    }, err => err.status === 2 && JSON.parse(err.stdout || '{}').violations?.length >= 2);

    const impScript = join(f.root, '.agents', 'skills', 'ew-impeccable', 'scripts', 'impeccable.mjs');
    for (const removedVerb of ['concept-seed', 'world', 'build-phase', 'generate-image']) {
      assert.throws(() => {
        execFileSync(process.execPath, [impScript, removedVerb], {
          cwd: f.root,
          encoding: 'utf8',
          env: { ...process.env, IMPECCABLE_BIN: join(f.root, 'missing-impeccable-bin') },
        });
      }, err => err.status === 2 && /ew-prototype/.test(err.stderr || ''));
    }

    // Round 2/3 regressions: partial --arch-json + CLI overrides, custom stack-eval domain tie & overflow, RTL preview
    const partialArchPath = join(f.root, 'partial-arch.json');
    writeFileSync(partialArchPath, JSON.stringify({ alternatives: [{ name: 'Electron', reason: 'Larger footprint' }] }), 'utf8');
    const partialCommit = JSON.parse(execFileSync(process.execPath, [
      join(protoScripts, 'proto-commit.mjs'),
      '--root', f.root,
      '--mode', 'arch',
      '--arch-json', partialArchPath,
      '--adr-title', 'Use Tauri v2 Shell',
      '--stack', 'Tauri + Rust',
    ], { cwd: f.root, encoding: 'utf8' }));
    assert.equal(partialCommit.architecture?.chosen_stack, 'Tauri + Rust');
    const adr2Text = readFileSync(join(f.root, partialCommit.architecture.adr_path), 'utf8');
    assert.match(adr2Text, /# ADR-002: Use Tauri v2 Shell/);
    assert.doesNotMatch(adr2Text, /undefined|Selected Stack \/ Topology: N\/A/);

    const customTiePath = join(f.root, 'custom-tie.json');
    writeFileSync(customTiePath, '\uFEFF' + JSON.stringify({
      domain: 'custom-tie',
      candidates: [
        { name: 'OptionA', scores: { performance: 80, scalability: 80, developer_experience: 80, ecosystem: 80, maintenance_cost: 80, security: 80, learning_curve: 80, enterprise_readiness: 80 } },
        { name: 'OptionB', scores: { performance: 80, scalability: 80, developer_experience: 80, ecosystem: 80, maintenance_cost: 80, security: 80, learning_curve: 80, enterprise_readiness: 80 } },
      ],
    }), 'utf8');
    const tieEval = JSON.parse(execFileSync(process.execPath, [
      join(protoScripts, 'stack-eval.mjs'), 'compare', '--input', customTiePath, '--json',
    ], { cwd: f.root, encoding: 'utf8' }));
    assert.equal(tieEval.domain, 'custom-tie');
    assert.equal(tieEval.recommendation?.lead_margin, 0);
    assert.throws(() => {
      execFileSync(process.execPath, [
        join(protoScripts, 'stack-eval.mjs'), 'tco', '--tech', 'Node', '--team-size', '4', '--years', '5000', '--json',
      ], { cwd: f.root, encoding: 'utf8' });
    }, /Invalid years/);

    const rtlPreviewPath = join(f.root, 'rtl-preview.html');
    execFileSync(process.execPath, [
      join(protoScripts, 'proto-preview.mjs'), 'arabic fintech workspace', '--rtl', 'full', '--preset', 'agentic', '--dark', '--out', rtlPreviewPath,
    ], { cwd: f.root, encoding: 'utf8' });
    const rtlHtml = readFileSync(rtlPreviewPath, 'utf8');
    assert.match(rtlHtml, /<html lang="ar" dir="rtl">/);

    const sealed = f.finish('proto-dual', run, 'Prototype decided cleanly',
      run.gates.exit.flatMap(g => ['--gate', g]), run.orchestration_revision);
    assert.equal(sealed.status, 'sealed');
    assert.ok(sealed.artifact_publication.aliases['current-prototype']);

    const addedAnl = f.evolve('session', 'step', 'add', ...f.fence('proto-dual', sealed.orchestration_revision),
      '--step-id', 'anl-after-proto', '--command', 'ew-analyze');
    const anlRun = f.next('proto-dual', addedAnl.orchestration_revision);
    assert.ok(anlRun.upstream_aliases['current-prototype']);
    const upstreamProto = JSON.parse(execFileSync(process.execPath, [
      cli, 'run', 'read', 'artifact', anlRun.run_id, 'current-prototype', '--session', 'proto-dual',
    ], { cwd: f.root, encoding: 'utf8' }));
    const upstreamProtoBody = JSON.parse(upstreamProto.content);
    assert.equal(upstreamProtoBody.architecture?.chosen_stack, 'Tauri + Rust');
    assert.ok(upstreamProtoBody.architecture?.architecture_template_evidence?.length > 0);
    assert.equal(upstreamProtoBody.frontend?.reference_brand, 'linear.app');
  } finally {
    f.cleanup();
  }
});

test('evolve skill link --host agy migration from skills/ to .evolve/skills does not claim pre-existing user declaration', () => {
  const f = bareGitRepo('evolve-link-agy-migrate-');
  try {
    f.write('skills/ew-legacy/SKILL.md', '---\nname: ew-legacy\n---\n# Legacy\n');
    f.git('add', 'skills/ew-legacy/SKILL.md');
    f.git('commit', '-qm', 'Initial legacy skills layout');

    const manifestAbs = join(f.root, '.agents', 'skills.json');
    mkdirSync(dirname(manifestAbs), { recursive: true });
    writeFileSync(manifestAbs, JSON.stringify({ entries: [{ path: '.evolve/skills' }] }, null, 2) + '\n', 'utf8');

    const first = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    assert.equal(first.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'linked');
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), {
      entries: [{ path: '.evolve/skills' }, { path: 'skills' }],
    });

    f.write('.evolve/skills/ew-orchestrate/SKILL.md', '---\nname: ew-orchestrate\n---\n# Isolated\n');
    const migrated = f.runCli(['skill', 'link', '--host', 'agy', '--root', f.root]);
    assert.equal(migrated.entries.find(e => e.link_path === '.agents/skills.json')?.status, 'kept');
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), {
      entries: [{ path: '.evolve/skills' }],
    });

    // Subsequent remove must preserve the user's pre-existing .evolve/skills declaration
    f.runCli(['skill', 'link', 'remove', '--host', 'agy', '--root', f.root]);
    assert.equal(existsSync(manifestAbs), true);
    assert.deepEqual(JSON.parse(readFileSync(manifestAbs, 'utf8')), {
      entries: [{ path: '.evolve/skills' }],
    });
  } finally {
    f.cleanup();
  }
});
