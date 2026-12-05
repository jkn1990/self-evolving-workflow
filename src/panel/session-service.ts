import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { InputError, NotFoundError, openDb, requireText } from '../common.js';
import { resolveSafeProjectPath } from './context.js';
import { harvestConversation } from '../closeout.js';
import { queryCollectedSignals, readHistoryCursorMap } from '../history-signals.js';
import type { HistoryEntryRole } from '../history/transcript-adapters.js';
import type { MemoryHost } from '../memory-config.js';
import { memoryHosts } from '../memory-config.js';
import {
  listAgentHistory,
  readHostConversationMessages,
  searchAgentHistory,
  showAgentHistory,
  syncMemoryHost,
} from '../memory-history.js';
import type { AgentMode, AgentSessionStatus, WorktreeSpec } from '../orchestrator/types.js';
import {
  findRun,
  nativeCloseoutProject,
  readEvolveSessions,
  workflowDbPath,
} from '../runtime/session-queries.js';
import { createModelClient } from '../upstream/llm.js';
import { WorkflowStore } from '../workflow-runtime.js';
import type { PanelContextManager } from './context.js';
import type {
  PanelArtifactDto,
  PanelHistoryEntriesDto,
  PanelSessionsOverviewDto,
  PanelWorkflowSummaryDto,
} from './types.js';

const MAX_ARTIFACT_PREVIEW_BYTES = 256 * 1024;

function summarizeWorkflowSession(session: ReturnType<typeof readEvolveSessions>[number]): PanelWorkflowSummaryDto {
  const activeRun = session.runs.find(run => run.status === 'running' || run.status === 'blocked');
  const pendingDecision = session.steps.find(step => step.decision_ref && !step.decision && step.status !== 'skipped');
  const completedSteps = session.steps.filter(step => step.status === 'completed').length;
  const lastRun = session.runs.at(-1);
  const updatedAt = session.completed_at ?? lastRun?.finished_at ?? lastRun?.started_at ?? session.created_at;
  return {
    id: session.id,
    status: session.status,
    objective: session.objective,
    ...(activeRun ? { current_step: activeRun.step_id, active_run: activeRun.id } : {}),
    ...(pendingDecision?.decision_ref ? { pending_decision: pendingDecision.decision_ref } : {}),
    step_count: session.steps.length,
    completed_steps: completedSteps,
    created_at: session.created_at,
    updated_at: updatedAt,
  };
}

export class PanelSessionService {
  constructor(private readonly manager: PanelContextManager) {}

  async getOverview(options: { selectedWorkflowId?: string; allProjects?: boolean; limit?: number } = {}, workspace?: string): Promise<PanelSessionsOverviewDto> {
    const root = this.manager.resolveWorkspace(workspace);
    const workflowRaw = readEvolveSessions(root);
    const workflowSummaries = workflowRaw.map(summarizeWorkflowSession);

    let selectedWorkflow: PanelSessionsOverviewDto['workflow']['selected'];
    const targetId = options.selectedWorkflowId ?? workflowSummaries[0]?.id;
    if (targetId && existsSync(workflowDbPath(root))) {
      const store = new WorkflowStore(root);
      try {
        selectedWorkflow = store.status(targetId);
      } catch {
        selectedWorkflow = undefined;
      } finally {
        store.close();
      }
    }

    const agentMgr = this.manager.getAgentManager(root);
    const providers = agentMgr.listProviders();
    const managedSessions = agentMgr.listSessions();

    const hostSessions = await listAgentHistory({
      root,
      allProjects: options.allProjects,
      limit: options.limit ?? 30,
    }).catch(() => []);
    const cursorMap = readHistoryCursorMap(root);
    const cursors = Object.fromEntries(cursorMap.entries());
    const signals = queryCollectedSignals(root, { limit: 40 }).results;

    return {
      workflow: {
        sessions: workflowSummaries,
        ...(selectedWorkflow ? { selected: selectedWorkflow } : {}),
      },
      managed: {
        providers,
        sessions: managedSessions,
      },
      host: {
        sessions: hostSessions,
        cursors,
        signals,
      },
    };
  }

  getWorkflowSession(sessionId: string, workspace?: string) {
    const root = this.manager.resolveWorkspace(workspace);
    if (!existsSync(workflowDbPath(root))) {
      throw new NotFoundError(`Workflow database not found for session: ${sessionId}`);
    }
    const store = new WorkflowStore(root);
    try {
      return store.status(requireText(sessionId, 'Session ID'));
    } finally {
      store.close();
    }
  }

  readWorkflowArtifact(sessionId: string, artifactId: string, workspace?: string): PanelArtifactDto {
    const root = this.manager.resolveWorkspace(workspace);
    const dbPath = workflowDbPath(root);
    if (!existsSync(dbPath)) {
      throw new NotFoundError(`Workflow database not found for session: ${sessionId}`);
    }
    const sessions = readEvolveSessions(root, requireText(sessionId, 'Session ID'));
    const session = sessions[0];
    if (!session) throw new NotFoundError(`Evolve Session not found: ${sessionId}`);

    const key = session.aliases?.[artifactId] ?? artifactId;
    const meta = session.artifacts?.[key];
    if (!meta) {
      // Check unsealed output inside an active run directory safely
      const runDirCandidate = findActiveRunArtifact(root, session, key);
      if (runDirCandidate) return runDirCandidate;
      throw new NotFoundError(`Artifact not found: ${artifactId}`);
    }

    const db = openDb(dbPath, true);
    try {
      const row = db.prepare('SELECT body FROM artifacts WHERE session = ? AND id = ?').get(session.id, key) as { body?: Uint8Array } | undefined;
      if (!row?.body) {
        throw new NotFoundError(`Sealed artifact bytes unavailable: ${key}`);
      }
      const buf = Buffer.from(row.body);
      const truncated = buf.byteLength > MAX_ARTIFACT_PREVIEW_BYTES;
      const content = (truncated ? buf.subarray(0, MAX_ARTIFACT_PREVIEW_BYTES) : buf).toString('utf8');
      return {
        sessionId: session.id,
        artifactId: key,
        path: meta.path,
        sha256: meta.sha256,
        sizeBytes: buf.byteLength,
        content,
        truncated,
      };
    } finally {
      db.close();
    }
  }

  decideWorkflowStep(
    sessionId: string,
    input: {
      decisionId: string;
      verdict: 'proceed' | 'fix' | 'escalate';
      summary: string;
      actor?: string;
      revision?: number;
      evidence?: string[];
      targetStepId?: string;
      confidence?: number;
    },
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    if (!existsSync(workflowDbPath(root))) {
      throw new NotFoundError(`Workflow database not found for session: ${sessionId}`);
    }
    const store = new WorkflowStore(root);
    try {
      return store.decide(
        requireText(sessionId, 'Session ID'),
        requireText(input.decisionId, 'decision ID'),
        input.verdict,
        requireText(input.summary, 'decision summary'),
        {
          actor: input.actor?.trim() || 'evolve-studio',
          revision: input.revision,
          evidence: input.evidence,
        },
        {
          targetStepId: input.targetStepId,
          confidence: input.confidence,
        },
      );
    } finally {
      store.close();
    }
  }

  transitionWorkflowRun(
    sessionId: string,
    runId: string,
    input: {
      status: 'running' | 'blocked' | 'failed' | 'cancelled';
      reason: string;
      actor?: string;
      revision?: number;
      runRevision?: number;
      evidence?: string[];
    },
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    if (!existsSync(workflowDbPath(root))) {
      throw new NotFoundError(`Workflow database not found for session: ${sessionId}`);
    }
    const store = new WorkflowStore(root);
    try {
      return store.transition(
        requireText(sessionId, 'Session ID'),
        requireText(runId, 'Run ID'),
        input.status,
        requireText(input.reason, 'transition reason'),
        {
          actor: input.actor?.trim() || 'evolve-studio',
          revision: input.revision,
          runRevision: input.runRevision,
          evidence: input.evidence,
        },
      );
    } finally {
      store.close();
    }
  }

  completeWorkflowSession(
    sessionId: string,
    input: { actor?: string; revision?: number; evidence?: string[]; project?: string },
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    if (!existsSync(workflowDbPath(root))) {
      throw new NotFoundError(`Workflow database not found for session: ${sessionId}`);
    }
    const store = new WorkflowStore(root);
    try {
      return store.completeSession(
        requireText(sessionId, 'Session ID'),
        {
          actor: input.actor?.trim() || 'evolve-studio',
          revision: input.revision,
          evidence: input.evidence,
        },
        input.project?.trim() || nativeCloseoutProject(root),
      );
    } finally {
      store.close();
    }
  }

  listManagedAgents(filter: { provider?: string; status?: AgentSessionStatus } = {}, workspace?: string) {
    const manager = this.manager.getAgentManager(workspace);
    return {
      providers: manager.listProviders(),
      sessions: manager.listSessions(filter),
    };
  }

  getManagedAgent(sessionId: string, workspace?: string) {
    const manager = this.manager.getAgentManager(workspace);
    const session = manager.getSession(requireText(sessionId, 'Agent session ID'));
    if (!session) throw new NotFoundError(`Agent session not found: ${sessionId}`);
    return session;
  }

  async createManagedAgent(
    input: {
      provider: string;
      mode?: AgentMode;
      model?: string;
      worktree?: WorktreeSpec | boolean;
      cwd?: string;
    },
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    const manager = this.manager.getAgentManager(root);
    const cwd = input.cwd ? this.manager.resolveWorkspace(input.cwd) : root;
    return manager.createSession({
      provider: requireText(input.provider, 'provider'),
      cwd,
      mode: input.mode ?? 'analysis',
      ...(input.model ? { model: input.model } : {}),
      ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
    });
  }

  async sendManagedAgentTurn(
    sessionId: string,
    input: { prompt: string; timeoutMs?: number },
    workspace?: string,
  ) {
    const manager = this.manager.getAgentManager(workspace);
    return manager.runTurn(requireText(sessionId, 'Agent session ID'), {
      prompt: requireText(input.prompt, 'prompt'),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
  }

  async interruptManagedAgent(sessionId: string, reason?: string, workspace?: string) {
    const manager = this.manager.getAgentManager(workspace);
    await manager.interrupt(requireText(sessionId, 'Agent session ID'), reason);
    return { interrupted: true, sessionId };
  }

  async closeManagedAgent(
    sessionId: string,
    options: { removeWorktree?: boolean; forceWorktree?: boolean; deleteBranch?: boolean } = {},
    workspace?: string,
  ) {
    const manager = this.manager.getAgentManager(workspace);
    return manager.closeSession(requireText(sessionId, 'Agent session ID'), options);
  }

  async listHostSessions(
    options: { hosts?: readonly MemoryHost[]; session?: string; since?: string; signalsOnly?: boolean; allProjects?: boolean; limit?: number } = {},
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    return listAgentHistory({
      root,
      ...options,
    });
  }

  async searchHostSessions(
    options: {
      query?: string;
      regex?: boolean;
      hosts?: readonly MemoryHost[];
      session?: string;
      roles?: readonly HistoryEntryRole[];
      skill?: string;
      signalsOnly?: boolean;
      since?: string;
      allProjects?: boolean;
      includeTools?: boolean;
      limit?: number;
      page?: number;
    } = {},
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    return searchAgentHistory({ root, ...options });
  }

  async showHostSession(
    options: {
      session: string;
      host?: MemoryHost;
      anchor?: string;
      context?: number;
      includeTools?: boolean;
      allProjects?: boolean;
      page?: number;
      limit?: number;
    },
    workspace?: string,
  ): Promise<PanelHistoryEntriesDto> {
    const root = this.manager.resolveWorkspace(workspace);
    const result = await showAgentHistory({
      root,
      session: requireText(options.session, 'session ID'),
      host: options.host,
      anchor: options.anchor,
      context: options.context,
      includeTools: options.includeTools,
      allProjects: options.allProjects,
      page: options.page,
      limit: options.limit,
    });
    return {
      host: result.host,
      session: result.session,
      path: result.path,
      ...('anchor' in result && result.anchor ? { anchor: result.anchor } : {}),
      total: result.total,
      entries: result.entries,
    };
  }

  async syncHost(hostInput: string = 'all', session?: string, workspace?: string) {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope: 'project' });
    try {
      const selected: readonly MemoryHost[] = hostInput === 'all'
        ? memoryHosts
        : memoryHosts.filter(h => h === hostInput);
      if (!selected.length) {
        throw new InputError(`Host must be all or one of: ${memoryHosts.join(', ')}`);
      }
      const results = [];
      for (const host of selected) {
        results.push({
          host,
          ...(await syncMemoryHost(host, {
            root: ctx.root,
            memory: ctx.projectMemory,
            model: () => createModelClient(ctx.root),
            allowUnconfiguredModel: true,
          }, session)),
        });
      }
      return { root: ctx.root, results };
    } finally {
      ctx.close();
    }
  }

  async harvestHostSession(sessionId: string, host?: MemoryHost, workspace?: string): Promise<{
    id: string;
    replayed?: boolean;
    candidates: Array<Record<string, unknown>>;
    [key: string]: unknown;
  }> {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope: 'project' });
    try {
      const conversation = await readHostConversationMessages(
        ctx.root,
        requireText(sessionId, 'session ID'),
        host,
      );
      const result = await harvestConversation(
        ctx.projectWiki,
        nativeCloseoutProject(ctx.root),
        conversation,
        () => createModelClient(ctx.root),
      );
      return result as unknown as {
        id: string;
        replayed?: boolean;
        candidates: Array<Record<string, unknown>>;
        [key: string]: unknown;
      };
    } finally {
      ctx.close();
    }
  }
}

function findActiveRunArtifact(root: string, session: ReturnType<typeof readEvolveSessions>[number], key: string): PanelArtifactDto | undefined {
  for (const run of [...session.runs].reverse()) {
    const outputs = [
      ...Object.keys(run.reads ?? {}),
      ...(run.skill?.produces?.map(item => item.path) ?? []),
      'report.md',
    ];
    if (!outputs.includes(key) && !key.startsWith('runs/')) continue;
    const runDir = resolve(root, '.evolve', 'runs', session.id, run.id);
    if (!existsSync(runDir)) continue;
    let candidate: string;
    try {
      candidate = resolveSafeProjectPath(runDir, key);
    } catch {
      continue;
    }
    if (!existsSync(candidate)) continue;
    const buf = readFileSync(candidate);
    const truncated = buf.byteLength > MAX_ARTIFACT_PREVIEW_BYTES;
    return {
      sessionId: session.id,
      artifactId: key,
      path: key,
      sizeBytes: buf.byteLength,
      content: (truncated ? buf.subarray(0, MAX_ARTIFACT_PREVIEW_BYTES) : buf).toString('utf8'),
      truncated,
    };
  }
  return undefined;
}
