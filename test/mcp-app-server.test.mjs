import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { RM_RETRY_OPTIONS } from '../dist/common.js';
import { pluginBundleSha256, stagePluginContents } from '../dist/install/plugins.js';
import { shippedAgents, shippedSkills } from '../dist/install/targets.js';
import {
  createEvolveMcpServer,
  MODEL_VISIBLE_TOOLS,
  PANEL_RESOURCE_URI,
} from '../dist/mcp-app-server.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-mcp-app-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, ...RM_RETRY_OPTIONS }));
  return dir;
}

test('createEvolveMcpServer exposes SEP-1865 UI resource, 3 model-visible tools, and app-only governance tools', async t => {
  const root = tempDir(t);
  const globalRoot = tempDir(t);
  mkdirSync(join(root, '.evolve'), { recursive: true });
  mkdirSync(join(root, 'wiki', 'entries'), { recursive: true });
  writeFileSync(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: 'https://example.invalid/v1',
    model: 'test-model',
    apiKey: 'sk-mcp-secret-token-777',
  }), 'utf8');

  const handle = createEvolveMcpServer({ root, globalRoot });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'evolve-test-client', version: '1.0.0' });

  await Promise.all([
    handle.server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  t.after(async () => {
    await client.close();
    await handle.close();
  });

  // 1. UI resource exists with SEP-1865 MIME type and strict CSP
  const { resources } = await client.listResources();
  const panelRes = resources.find(r => r.uri === PANEL_RESOURCE_URI);
  assert.ok(panelRes, 'Expected ui://evolve/panel.html resource');
  assert.equal(panelRes.mimeType, RESOURCE_MIME_TYPE);

  const readRes = await client.readResource({ uri: PANEL_RESOURCE_URI });
  assert.equal(readRes.contents.length, 1);
  assert.equal(readRes.contents[0].mimeType, RESOURCE_MIME_TYPE);
  assert.ok(readRes.contents[0].text.includes('<div id="root"></div>'));
  assert.ok(Buffer.byteLength(readRes.contents[0].text, 'utf8') < 10 * 1024 * 1024);

  // 2. Model-visible tool budget: strictly only 3 open_* entrypoints
  const { tools } = await client.listTools();
  const modelVisible = tools.filter(tool => {
    const vis = tool._meta?.ui?.visibility;
    return !Array.isArray(vis) || vis.includes('model');
  });
  assert.deepEqual(
    modelVisible.map(tool => tool.name).sort(),
    [...MODEL_VISIBLE_TOOLS].sort(),
  );

  const openWs = tools.find(tool => tool.name === 'evolve_open_workspace');
  assert.equal(openWs._meta?.ui?.resourceUri, PANEL_RESOURCE_URI);
  assert.equal(openWs._meta?.['ui/resourceUri'], PANEL_RESOURCE_URI);
  assert.deepEqual(openWs._meta?.['com.google.antigravity/ui']?.entrypoints, [
    { type: 'aux_pane', title: 'Evolve Studio' },
    { type: 'global', title: 'Evolve Studio' },
  ]);
  assert.equal(readRes.contents[0]._meta?.ui?.prefersBorder, false);

  const appOnly = tools.filter(tool => tool.name.startsWith('evolve_app_'));
  assert.ok(appOnly.length >= 25, 'Expected app-only tool suite');
  for (const tool of appOnly) {
    assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `${tool.name} must restrict visibility to ["app"]`);
    assert.equal(tool._meta?.ui?.resourceUri, PANEL_RESOURCE_URI);
  }

  // 3. Entrypoint succeeds with empty args {}
  const opened = await client.callTool({ name: 'evolve_open_workspace', arguments: {} });
  assert.equal(opened.isError, undefined);
  assert.equal(opened.structuredContent.tab, 'triage');

  // 4. App-only episodic add + governed propose -> apply
  const epiRes = await client.callTool({
    name: 'evolve_app_episodic_add',
    arguments: { content: 'Verify SEP-1865 visibility flags.', type: 'work_fact', sources: ['mcp-test'] },
  });
  assert.equal(epiRes.isError, undefined);
  assert.ok(epiRes.structuredContent.id);

  const proposed = await client.callTool({
    name: 'evolve_app_wiki_propose',
    arguments: {
      operation: 'create',
      entry: 'entries/mcp-rule',
      title: 'MCP Visibility Constraint',
      mode: 'constraint',
      body: 'Only expose lightweight open_* tools to the model.',
      evidence: ['mcp-test'],
    },
  });
  assert.equal(proposed.isError, undefined);
  assert.equal(proposed.structuredContent.state, 'pending');

  const applied = await client.callTool({
    name: 'evolve_app_wiki_apply',
    arguments: { id: proposed.structuredContent.id, expectedBaselineSha256: null },
  });
  assert.equal(applied.isError, undefined);
  assert.equal(applied.structuredContent.state, 'applied');
  assert.equal(existsSync(join(root, 'wiki', 'entries', 'mcp-rule.md')), true);

  // 5. Secret redaction in evolve_app_doctor
  const doctor = await client.callTool({ name: 'evolve_app_doctor', arguments: {} });
  assert.equal(doctor.isError, undefined);
  assert.equal(doctor.structuredContent.model.apiKeyConfigured, true);
  assert.equal(JSON.stringify(doctor).includes('sk-mcp-secret-token-777'), false);
});

test('bin/evolve-mcp.mjs starts cleanly over stdio JSON-RPC', async t => {
  const root = tempDir(t);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repoRoot, 'bin', 'evolve-mcp.mjs')],
    env: { ...process.env, EVOLVE_WORKSPACE: root },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-test-client', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());

  const { resources } = await client.listResources();
  assert.ok(resources.some(r => r.uri === PANEL_RESOURCE_URI));
  const res = await client.callTool({ name: 'evolve_open_workspace', arguments: { tab: 'kb' } });
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.tab, 'kb');
});

test('plugin staging includes MCP wrapper/configs, keeps hooks inactive, and passes agy plugin validate --strict', t => {
  const skills = shippedSkills().slice(0, 2);
  const agents = shippedAgents().slice(0, 2);

  for (const kind of ['agy', 'codex', 'claude', 'universal']) {
    const dir = tempDir(t);
    stagePluginContents(dir, kind, skills, agents);
    assert.equal(existsSync(join(dir, 'bin', 'evolve-mcp.mjs')), true, `${kind} must stage bin/evolve-mcp.mjs`);
    assert.equal(existsSync(join(dir, 'hooks.json')), false, `${kind} plugin must keep Stop hooks inactive by default`);

    if (kind === 'agy' || kind === 'universal') {
      assert.equal(existsSync(join(dir, 'mcp_config.json')), true);
      const agyCfg = JSON.parse(readFileSync(join(dir, 'mcp_config.json'), 'utf8'));
      assert.ok(agyCfg.mcpServers['evolve-studio'].args.some(a => a.includes('${PLUGIN_ROOT}/bin/evolve-mcp.mjs')));
    }
    if (kind === 'claude' || kind === 'codex' || kind === 'universal') {
      assert.equal(existsSync(join(dir, '.mcp.json')), true);
    }

    const sha1 = pluginBundleSha256(kind, skills, agents);
    const sha2 = pluginBundleSha256(kind, skills, agents);
    assert.equal(sha1, sha2, `Deterministic pluginBundleSha256 failed for ${kind}`);
  }

  // Validate exported agy plugin with Antigravity CLI when installed
  const agyDir = tempDir(t);
  stagePluginContents(agyDir, 'agy', shippedSkills(), shippedAgents());
  const check = spawnSync('agy', ['plugin', 'validate', agyDir, '--strict', '--json'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (check.error?.code !== 'ENOENT' && check.status !== null) {
    assert.equal(check.status, 0, `agy plugin validate --strict failed:\n${check.stdout}\n${check.stderr}`);
  }
});
