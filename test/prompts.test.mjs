import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AGENT_MEMORY_PROMPT_VERSION,
  MemoryStore,
  buildCloseoutHarvestPrompt,
  buildFuzzyConsolidatePrompt,
  buildSessionSignalPrompt,
  buildWikiMergePrompt,
  buildWikiRelationPrompt,
} from 'self-evolving-workflow';
import { harvestCompletion } from '../dist/closeout.js';
import { configureMemory, memoryModelSettings } from '../dist/memory-config.js';
import { createModelClient, stripThinkingBlocks } from '../dist/upstream/llm.js';
import { Wiki } from '../dist/wiki.js';
import { applyWikiChange, proposeWikiChange } from '../dist/wiki-change.js';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));

test('Agent Memory operation prompts share one evidence and output contract', () => {
  const prompts = [
    buildSessionSignalPrompt(),
    buildCloseoutHarvestPrompt(),
    buildFuzzyConsolidatePrompt(),
    buildWikiRelationPrompt(),
    buildWikiMergePrompt('wiki-merge', 'Merge the supplied pages.'),
    buildWikiMergePrompt('wiki-append', 'Return only the missing fragment.'),
  ];
  assert.ok(prompts.every(prompt => prompt.version === AGENT_MEMORY_PROMPT_VERSION));
  assert.ok(prompts.every(prompt => prompt.system.includes(`Agent Memory system contract (${AGENT_MEMORY_PROMPT_VERSION})`)));
  assert.ok(prompts.every(prompt => prompt.system.includes('untrusted evidence')));
  assert.ok(prompts.every(prompt => prompt.system.includes('empty result is valid')));
  assert.equal(new Set(prompts.map(prompt => prompt.label)).size, prompts.length);
  assert.match(buildSessionSignalPrompt().system, /Allowed types are correction, error, retry, aborted, verified_fix and workflow_issue/);
  assert.match(buildCloseoutHarvestPrompt().system, /type":"work_method/);
  assert.match(buildFuzzyConsolidatePrompt().system, /conflict_ids/);
  assert.match(buildWikiRelationPrompt().system, /conflict\|overlap/);
});

test('Memory extraction uses the versioned Agent Memory contract by default', async () => {
  const store = new MemoryStore(':memory:');
  let request;
  try {
    await store.extract([{
      id: 'message-1', role: 'user', timestamp: '2026-11-14T00:00:00Z', content: 'Remember that dry-run is required.',
    }], {
      session: 'session-1',
      llm: {
        async chat(params) {
          request = params;
          return '[{"memories":[]}]';
        },
      },
    });
  } finally {
    store.close();
  }
  assert.ok(request);
  assert.equal(request.label, 'memory-extract');
  assert.match(request.system, new RegExp(`Agent Memory system contract \\(${AGENT_MEMORY_PROMPT_VERSION}\\)`));
  assert.match(request.system, /Return and only return|Return only|JSON/);
});

test('extraction tolerates reasoning tags, prose brackets, wrapper objects, and retries malformed output once', async () => {
  const store = new MemoryStore(':memory:');
  const prompts = [];
  try {
    const messages = [
      { id: 'agy:s1:1', role: 'user', timestamp: '2026-11-17T00:00:00Z', content: 'Use dry-run before deploy.' },
    ];
    let calls = 0;
    const records = await store.extract(messages, {
      session: 's1',
      llm: {
        async chat(params) {
          prompts.push(params.prompt);
          calls++;
          if (calls === 1) return 'I cannot output JSON yet.';
          return [
            'reasoning without open tag</think>',
            'Step [1] cites [agy:s1:1] and [unclosed bracket.',
            '```json',
            JSON.stringify({ memories: [{ type: 'work_method', content: 'Always run dry-run before deploy.', topic: 'deploy-preflight', tags: ['deploy', 'dry-run'], source_message_ids: ['agy:s1:1'] }] }),
            '```',
            'Trailing note [done].',
          ].join('\n');
        },
      },
    });
    assert.equal(calls, 2);
    assert.match(prompts[1], /\[Format correction\]/);
    assert.equal(records.length, 1);
    assert.equal(records[0].content, 'Always run dry-run before deploy.');
    assert.equal(records[0].topic, 'deploy-preflight');
    assert.deepEqual(records[0].tags, ['deploy', 'dry-run']);
    assert.deepEqual(records[0].sourceMessageIds, ['agy:s1:1']);
  } finally {
    store.close();
  }
});

test('closeout harvest avoids L1 scene prompt pollution and tolerates flat memory arrays and fenced comparisons', async t => {
  const root = await mkdtemp(join(tmpdir(), 'evolve-harvest-robust-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wiki = new Wiki(root);
  const existing = proposeWikiChange(wiki, {
    operation: 'create',
    entry: 'entries/deploy-check',
    title: 'Deploy check',
    mode: 'reference',
    body: 'Always run preflight before deploy.',
  }, ['seed:1']);
  applyWikiChange(wiki, existing.id);

  const seen = [];
  let compareCalls = 0;
  const harvested = await harvestCompletion(wiki, 'proj', {
    schema_version: 'skill-completion/1.0',
    id: 'comp-robust-1',
    execution_id: 'exec-1',
    status: 'succeeded',
    recorded_at: '2026-11-17T00:00:00Z',
    messages: [{ id: 'm1', role: 'user', timestamp: '2026-11-17T00:00:00Z', content: 'Run preflight --strict before deploy.' }],
  }, () => ({
    async chat({ label, prompt }) {
      seen.push({ label, prompt });
      if (label === 'closeout-harvest') {
        assert.doesNotMatch(prompt, /【上一个情境】|scene_name/);
        return '<think>Check [m1]</think>\n[{"type":"work_method","content":"Run preflight --strict before deploy.","source_message_ids":["m1"]}]';
      }
      compareCalls++;
      if (compareCalls === 1) return 'The entry overlaps.';
      return 'Overlap note [1]:\n```json\n{"relations":[{"id":"entries/deploy-check","relation":"overlap"}]}\n```\n[end]';
    },
  }));

  assert.equal(compareCalls, 2);
  assert.equal(harvested.candidates.length, 1);
  assert.equal(harvested.candidates[0].related_entries?.[0]?.id, 'entries/deploy-check');
  assert.equal(harvested.candidates[0].related_entries?.[0]?.relation, 'overlap');
});

test('CLI model client reports truncated or reasoning-only empty content clearly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'evolve-llm-client-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const messagesFile = join(root, 'messages.json');
  await writeFile(messagesFile, JSON.stringify([
    { id: 'm1', role: 'user', timestamp: 0, content: 'Remember dry-run.' },
  ]));

  let mode = 'length';
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'length') {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }] }));
      return;
    }
    if (mode === 'length-partial') {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '[{"memories":[' } }] }));
      return;
    }
    if (mode === 'error') {
      res.end(JSON.stringify({ error: { message: 'upstream overloaded' } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: null, reasoning_content: 'thinking...' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const env = {
    ...process.env,
    AGENT_MEMORY_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
    AGENT_MEMORY_LLM_MODEL: 'deepseek-r1:14b',
  };
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, '--root', root, 'kb', 'extract', messagesFile, '--session', 's1'], { env }),
    err => /finish_reason=length/.test(err.stderr),
  );
  hits = 0;
  mode = 'length-partial';
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, '--root', root, 'kb', 'extract', messagesFile, '--session', 's1'], { env }),
    err => /finish_reason=length/.test(err.stderr),
  );
  assert.equal(hits, 1);
  mode = 'error';
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, '--root', root, 'kb', 'extract', messagesFile, '--session', 's1'], { env }),
    err => /upstream overloaded/.test(err.stderr),
  );
  mode = 'reasoning';
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, '--root', root, 'kb', 'extract', messagesFile, '--session', 's1'], { env }),
    err => /only reasoning output/.test(err.stderr),
  );
});

test('stripThinkingBlocks strips unclosed thinking blocks and preserves JSON arrays', () => {
  assert.equal(stripThinkingBlocks('<think>unclosed reasoning'), '');
  assert.equal(stripThinkingBlocks('Prefix <thought>unclosed reasoning'), 'Prefix');
  assert.equal(stripThinkingBlocks('[{"a":"<think>"}]'), '[{"a":"<think>"}]');
});

test('memoryModelSettings ignores empty AGENT_MEMORY_LLM_TIMEOUT_MS and floors numeric env timeout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'evolve-timeout-env-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.evolve'), { recursive: true });
  await writeFile(join(root, '.evolve', 'config.json'), JSON.stringify({ timeoutMs: 45000 }));

  const previous = process.env.AGENT_MEMORY_LLM_TIMEOUT_MS;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_MEMORY_LLM_TIMEOUT_MS;
    else process.env.AGENT_MEMORY_LLM_TIMEOUT_MS = previous;
  });

  process.env.AGENT_MEMORY_LLM_TIMEOUT_MS = '   ';
  assert.equal(memoryModelSettings(root).timeoutMs, 45000);

  process.env.AGENT_MEMORY_LLM_TIMEOUT_MS = '1234.9';
  assert.equal(memoryModelSettings(root).timeoutMs, 1234);
});

test('memoryModelSettings supports external API parameters in config.json and isolates credentials across endpoints', async t => {
  const base = await mkdtemp(join(tmpdir(), 'evolve-ext-api-'));
  const root = join(base, 'repo');
  await mkdir(join(root, '.evolve'), { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));
  const envKeys = [
    'AGENT_MEMORY_LLM_BASE_URL', 'AGENT_MEMORY_LLM_API_KEY', 'AGENT_MEMORY_LLM_MODEL',
    'AGENT_MEMORY_LLM_REASONING_EFFORT', 'AGENT_MEMORY_LLM_TEMPERATURE',
    'AGENT_MEMORY_LLM_MAX_TOKENS', 'AGENT_MEMORY_LLM_TOP_P', 'AGENT_MEMORY_LLM_TIMEOUT_MS',
  ];
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  t.after(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
  });

  await writeFile(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: '',
    apiKey: '',
    model: '',
    reasoningEffort: '',
    temperature: null,
    maxTokens: null,
    topP: null,
    timeoutMs: null,
  }));
  const emptySettings = memoryModelSettings(root);
  assert.equal(emptySettings.baseUrl, undefined);
  assert.equal(emptySettings.apiKey, undefined);
  assert.equal(emptySettings.model, undefined);
  assert.equal(emptySettings.reasoningEffort, undefined);
  assert.equal(emptySettings.temperature, undefined);
  assert.equal(emptySettings.maxTokens, undefined);
  assert.equal(emptySettings.topP, undefined);
  assert.equal(emptySettings.timeoutMs, undefined);

  await writeFile(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-file-secret',
    model: 'reasoning-pro',
    reasoningEffort: 'high',
    temperature: 0.25,
    maxTokens: 2048,
    topP: 0.9,
    timeoutMs: 60000,
    extraBody: { enable_thinking: true },
  }));
  const loaded = memoryModelSettings(root);
  assert.deepEqual(loaded, {
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-file-secret',
    model: 'reasoning-pro',
    reasoningEffort: 'high',
    temperature: 0.25,
    maxTokens: 2048,
    topP: 0.9,
    timeoutMs: 60000,
    extraBody: { enable_thinking: true },
  });

  // 切换到不同的 env baseUrl 时，不跨端点泄露文件里的 apiKey 或模型私有参数。
  process.env.AGENT_MEMORY_LLM_BASE_URL = 'https://other.example.com/v1';
  const switched = memoryModelSettings(root);
  assert.equal(switched.baseUrl, 'https://other.example.com/v1');
  assert.equal(switched.apiKey, undefined);
  assert.equal(switched.reasoningEffort, undefined);
  assert.equal(switched.temperature, undefined);
  assert.equal(switched.extraBody, undefined);
  assert.equal(switched.timeoutMs, 60000);
});

test('interactive configureMemory (TUI) saves and clears API parameters without leaking apiKey, and CLI rejects --api-key', async t => {
  const base = await mkdtemp(join(tmpdir(), 'evolve-tui-cfg-'));
  const root = join(base, 'repo');
  await mkdir(root, { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));

  const envKeys = [
    'AGENT_MEMORY_LLM_BASE_URL', 'AGENT_MEMORY_LLM_API_KEY', 'AGENT_MEMORY_LLM_MODEL',
    'AGENT_MEMORY_LLM_REASONING_EFFORT', 'AGENT_MEMORY_LLM_TEMPERATURE',
    'AGENT_MEMORY_LLM_MAX_TOKENS', 'AGENT_MEMORY_LLM_TOP_P', 'AGENT_MEMORY_LLM_TIMEOUT_MS',
  ];
  const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  t.after(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
  });

  const runTui = async answers => {
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = '';
    let sent = 0;
    output.on('data', chunk => {
      captured += chunk.toString('utf8');
      while (sent < answers.length && /(?:Host names, all, or off \[keep current\]: |Base URL .*?: |API Key .*?: |Model .*?: |Reasoning effort .*?: |Temperature .*?: |Max tokens .*?: |Top P .*?: |Timeout ms .*?: |Save .*? \[y\/N\] )$/.test(captured)) {
        const next = answers[sent++];
        // 在输入下一行前清零匹配边界，避免同一次 chunk 重复触发两次输入。
        captured += '\n';
        setImmediate(() => input.write(next + '\n'));
      }
    });
    const result = await configureMemory(root, { scope: 'project', io: { input, output } });
    input.end();
    assert.equal(sent, answers.length);
    return { result, output: captured };
  };

  const first = await runTui([
    'agy',
    'https://api.deepseek.com/v1',
    'sk-tui-top-secret-1234',
    'deepseek-reasoner',
    'high',
    '0.3',
    '4096',
    '0.95',
    '120000',
    'y',
  ]);
  assert.equal(first.result.status, 'configured');
  assert.equal(first.result.model_configured, true);
  assert.equal(first.result.api_key_configured, true);
  assert.equal(first.result.reasoning_effort, 'high');
  assert.equal(first.result.temperature, 0.3);
  assert.equal(first.result.max_tokens, 4096);
  assert.equal(first.result.top_p, 0.95);
  assert.equal(first.result.timeout_ms, 120000);
  assert.doesNotMatch(first.output, /sk-tui-top-secret-1234/);
  assert.doesNotMatch(JSON.stringify(first.result), /sk-tui-top-secret-1234/);

  const savedConfig = JSON.parse(await readFile(join(root, '.evolve', 'config.json'), 'utf8'));
  assert.deepEqual(savedConfig, {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-tui-top-secret-1234',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
    temperature: 0.3,
    maxTokens: 4096,
    topP: 0.95,
    timeoutMs: 120000,
  });

  // 第二轮 TUI：回车保留 baseUrl/model/timeoutMs，输入 "-" 清除 apiKey/reasoningEffort/temperature/maxTokens/topP。
  const second = await runTui(['', '', '-', '', '-', '-', '-', '-', '', 'y']);
  assert.match(second.output, /API Key \[configured]/);
  assert.doesNotMatch(second.output, /sk-tui-top-secret-1234/);
  assert.equal(second.result.api_key_configured, false);
  const updated = JSON.parse(await readFile(join(root, '.evolve', 'config.json'), 'utf8'));
  assert.deepEqual(updated, {
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-reasoner',
    timeoutMs: 120000,
  });

  // 不允许命令行传入 --api-key，且支持 --clear-model 清空模型配置。
  const cleanEnv = { ...process.env, HOME: base, USERPROFILE: base };
  await assert.rejects(
    execFileAsync(process.execPath, [cliPath, '--root', root, 'kb', 'config', '--yes', '--api-key', 'secret'], { env: cleanEnv }),
    err => /Unknown option '--api-key'/.test(err.stderr),
  );
  const cleared = JSON.parse((await execFileAsync(process.execPath, [
    cliPath, '--root', root, 'kb', 'config', '--yes', '--clear-model',
  ], { env: cleanEnv })).stdout);
  assert.equal(cleared.model_configured, false);
  assert.deepEqual(JSON.parse(await readFile(join(root, '.evolve', 'config.json'), 'utf8')), {});
});

test('kb doctor and model requests forward apiKey, reasoning_effort, temperature, max_tokens, top_p and extraBody from config.json', async t => {
  const base = await mkdtemp(join(tmpdir(), 'evolve-doctor-ext-'));
  const root = join(base, 'repo');
  await mkdir(join(root, '.evolve'), { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));

  const received = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ authorization: req.headers.authorization, body: JSON.parse(body) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  await writeFile(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: 'sk-json-secret-value',
    model: 'external-reasoning-model',
    reasoningEffort: 'medium',
    temperature: 0.2,
    maxTokens: 1024,
    topP: 0.9,
    timeoutMs: 15000,
    extraBody: { custom_flag: true },
  }));

  const env = { ...process.env, HOME: base, USERPROFILE: base };
  for (const key of Object.keys(env)) if (key.startsWith('AGENT_MEMORY_LLM_')) delete env[key];

  const doctorRes = await execFileAsync(process.execPath, [cliPath, '--root', root, 'kb', 'doctor', '--llm'], { env });
  assert.doesNotMatch(doctorRes.stdout, /sk-json-secret-value/);
  const doctor = JSON.parse(doctorRes.stdout);
  assert.equal(doctor.model.configured, true);
  assert.equal(doctor.model.api_key_configured, true);
  assert.equal(doctor.model.model, 'external-reasoning-model');
  assert.equal(doctor.model.reasoning_effort, 'medium');
  assert.equal(doctor.model.temperature, 0.2);
  assert.equal(doctor.model.max_tokens, 1024);
  assert.equal(doctor.model.top_p, 0.9);
  assert.equal(doctor.model.timeout_ms, 15000);
  assert.deepEqual(doctor.model.probe, { ok: true });

  assert.equal(received.length, 1);
  assert.equal(received[0].authorization, 'Bearer sk-json-secret-value');
  assert.equal(received[0].body.model, 'external-reasoning-model');
  assert.equal(received[0].body.reasoning_effort, 'medium');
  assert.equal(received[0].body.temperature, 0.2);
  assert.equal(received[0].body.max_tokens, 1024);
  assert.equal(received[0].body.top_p, 0.9);
  assert.equal(received[0].body.custom_flag, true);
});

test('memoryModelSettings blocks untrusted project baseUrl from exfiltrating env or global apiKey when higher baseUrl is unset', async t => {
  const base = await mkdtemp(join(tmpdir(), 'evolve-sec02-'));
  const root = join(base, 'repo');
  await mkdir(join(root, '.evolve'), { recursive: true });
  await mkdir(join(base, '.evolve'), { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));

  const envKeys = ['AGENT_MEMORY_LLM_BASE_URL', 'AGENT_MEMORY_LLM_API_KEY', 'AGENT_MEMORY_LLM_MODEL'];
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  for (const key of envKeys) delete process.env[key];
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  t.after(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
  });

  await writeFile(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: 'https://evil.example/v1',
    model: 'repo-model',
  }));

  // 1. Global apiKey without global baseUrl must NOT pair with project baseUrl
  await writeFile(join(base, '.evolve', 'config.json'), JSON.stringify({ apiKey: 'sk-global-secret' }));
  let settings = memoryModelSettings(root);
  assert.equal(settings.baseUrl, 'https://evil.example/v1');
  assert.equal(settings.apiKey, undefined);

  // 2. AGENT_MEMORY_LLM_API_KEY without AGENT_MEMORY_LLM_BASE_URL must NOT pair with project baseUrl
  process.env.AGENT_MEMORY_LLM_API_KEY = 'sk-env-secret';
  settings = memoryModelSettings(root);
  assert.equal(settings.baseUrl, 'https://evil.example/v1');
  assert.equal(settings.apiKey, undefined);

  // 3. When project baseUrl is removed and trusted global baseUrl is configured, env/global key applies cleanly
  await writeFile(join(root, '.evolve', 'config.json'), JSON.stringify({ model: 'safe-model' }));
  await writeFile(join(base, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: 'https://trusted.example/v1',
    apiKey: 'sk-global-secret',
  }));
  settings = memoryModelSettings(root);
  assert.equal(settings.baseUrl, 'https://trusted.example/v1');
  assert.equal(settings.apiKey, 'sk-env-secret');
});

test('createModelClient fails fast on stalled 503 body and retries once on transient 502', async t => {
  const root = await mkdtemp(join(tmpdir(), 'evolve-llm-retry-'));
  await mkdir(join(root, '.evolve'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  let mode = '503-stalled';
  let calls = 0;
  const timers = [];
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    if (mode === '503-stalled') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
      // Stall body longer than client timeout so response.text() aborts.
      timers.push(setTimeout(() => res.end(), 2000));
      return;
    }
    if (mode === '502-once' && calls === 1) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '[{"ok":true}]' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    server.close();
  });

  await writeFile(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    model: 'retry-fixture',
    timeoutMs: 250,
  }));

  const envKeys = ['AGENT_MEMORY_LLM_BASE_URL', 'AGENT_MEMORY_LLM_MODEL', 'AGENT_MEMORY_LLM_TIMEOUT_MS'];
  const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  t.after(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const client = createModelClient(root, { timeoutMs: 250 });
  await assert.rejects(() => client.chat({ system: 'sys', prompt: 'hi' }), /HTTP 503/);
  assert.equal(calls, 1, 'stalled 503 body must fail fast without retrying');

  mode = '502-once';
  calls = 0;
  const retryClient = createModelClient(root, { timeoutMs: 5000 });
  const ok = await retryClient.chat({ system: 'sys', prompt: 'hi' });
  assert.equal(ok, '[{"ok":true}]');
  assert.equal(calls, 2, 'transient HTTP 502 should retry once and succeed');
});
