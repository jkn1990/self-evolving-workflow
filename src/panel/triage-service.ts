import { lstatSync } from 'node:fs';
import { CodeGraph } from '../code.js';
import {
  InputError,
  NotFoundError,
  openDb,
  requireText,
} from '../common.js';
import {
  publishReference,
  readCloseoutCandidate,
  recordCandidateRoute,
  type CandidateRouteState,
} from '../closeout.js';
import { lintKnowledge } from '../knowledge-lint.js';
import { listConflicts } from '../knowledge-telemetry.js';
import {
  configureMemory,
  inspectMemoryHooks,
  memoryModelSettings,
  type MemoryConfigScope,
} from '../memory-config.js';
import {
  readMemoryHookJobs,
  retryMemoryHookJobs,
} from '../memory-hook-jobs.js';
import {
  acknowledgeReminders,
  findUnharvestedSessions,
  readReminders,
} from '../memory-reminders.js';
import { discoverHostTranscripts } from '../memory-history.js';
import { nativeCloseoutProject, readEvolveSessions, readNativeCloseoutJobs } from '../runtime/session-queries.js';
import { closeoutDbPath, listWikiChanges } from '../wiki-change.js';
import type { PanelContextManager } from './context.js';
import { mapWikiChange } from './kb-service.js';
import type {
  PanelCodeSymbolResult,
  PanelDoctorDto,
  PanelOverviewDto,
  PanelTriageDto,
} from './types.js';

function readRecentHarvests(wikiRoot: string): PanelTriageDto['harvests'] {
  const path = closeoutDbPath(wikiRoot);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return [];
  const db = openDb(path, true);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'closeouts' AND type = 'table'").get()) {
      return [];
    }
    const cols = new Set((db.prepare('PRAGMA table_info(closeouts)').all() as Array<{ name: string }>).map(c => c.name));
    if (!cols.has('id') || !cols.has('candidates')) {
      return [];
    }
    const selectCols = ['id', 'candidates'];
    if (cols.has('project')) selectCols.push('project');
    if (cols.has('created_at')) selectCols.push('created_at');
    if (cols.has('session_id')) selectCols.push('session_id');
    if (cols.has('receipt_id')) selectCols.push('receipt_id');
    const orderBy = cols.has('created_at') ? 'created_at DESC, rowid DESC' : 'rowid DESC';
    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM closeouts ORDER BY ${orderBy} LIMIT 50`).all() as Array<{
      id: string;
      project?: string | null;
      candidates: string;
      created_at?: string | null;
      session_id?: string | null;
      receipt_id?: string | null;
    }>;
    const defaultProjectId = nativeCloseoutProject(wikiRoot);
    const hasRoutes = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'candidate_routes' AND type = 'table'").get());
    const routeStmt = hasRoutes
      ? db.prepare('SELECT candidate_id, route, status, skill_id, design_task_id, design_receipt_id, updated_at FROM candidate_routes WHERE closeout_id = ?')
      : undefined;
    return rows.map(row => {
      const candidates = JSON.parse(String(row.candidates)) as Array<Record<string, unknown> & { id?: string }>;
      if (routeStmt) {
        const routes = routeStmt.all(row.id) as Array<{
          candidate_id: string; route: CandidateRouteState['route']; status: CandidateRouteState['status'];
          skill_id: string | null; design_task_id: string | null; design_receipt_id: string | null; updated_at: string;
        }>;
        const byId = new Map(routes.map(item => [item.candidate_id, item]));
        for (const candidate of candidates) {
          const state = candidate.id ? byId.get(candidate.id) : undefined;
          if (state) {
            candidate.route_state = {
              route: state.route,
              status: state.status,
              ...(state.skill_id ? { skill_id: state.skill_id } : {}),
              ...(state.design_task_id ? { design_task_id: state.design_task_id } : {}),
              ...(state.design_receipt_id ? { design_receipt_id: state.design_receipt_id } : {}),
              updated_at: state.updated_at,
            };
          }
        }
      }
      return {
        closeoutId: row.id,
        projectId: row.project ?? defaultProjectId,
        ...(row.receipt_id ? { receiptId: row.receipt_id } : {}),
        ...(row.session_id ? { sessionId: row.session_id } : {}),
        createdAt: row.created_at ?? '',
        candidates,
      };
    });
  } finally {
    db.close();
  }
}

async function countKnowledgeKind(
  kb: { list: (filters?: { scope?: 'project' | 'global' | 'local'; kind?: 'constraint' | 'reference' | 'episodic'; status?: 'active' | 'all' | 'deprecated' | 'needs_review'; limit?: number; page?: number }) => Promise<{ results: unknown[]; pagination: { nextPage: number | null } }> },
  scope: 'project' | 'global' | 'local',
  kind: 'constraint' | 'reference' | 'episodic',
): Promise<number> {
  let total = 0;
  for (let page = 1; ; page++) {
    const batch = await kb.list({ scope, kind, status: 'active', limit: 100, page });
    total += batch.results.length;
    if (batch.pagination.nextPage === null) break;
  }
  return total;
}

export class PanelTriageService {
  constructor(private readonly manager: PanelContextManager) {}

  async getOverview(scopeInput: 'project' | 'global' | 'local' = 'local', workspace?: string): Promise<PanelOverviewDto> {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: false, scope: scopeInput });
    try {
      const layers = ctx.kb.getLayers();
      const [constraintsCount, referencesCount, episodicCount] = await Promise.all([
        countKnowledgeKind(ctx.kb, scopeInput, 'constraint'),
        countKnowledgeKind(ctx.kb, scopeInput, 'reference'),
        countKnowledgeKind(ctx.kb, scopeInput, 'episodic'),
      ]);

      const pendingChanges = listWikiChanges(ctx.projectWiki).filter(c => c.state === 'pending').length;
      const openConflicts = listConflicts(ctx.root, { status: 'unresolved', limit: 200 }).length;
      const openReminders = readReminders(ctx.root, false).length;
      const unharvestedSessions = findUnharvestedSessions(ctx.root).length;
      const closeoutJobs = readNativeCloseoutJobs(ctx.root);
      const pendingCloseouts = closeoutJobs.filter(job => job.state === 'pending' || job.state === 'failed').length;
      const workflowSessions = readEvolveSessions(ctx.root);
      const workflowSessionsOpen = workflowSessions.filter(s => s.status !== 'completed').length;
      const managedAgentsActive = this.manager.getAgentManager(ctx.root)
        .listSessions()
        .filter(s => s.status === 'idle' || s.status === 'running')
        .length;
      const hostSessions = (await discoverHostTranscripts(ctx.root).catch(() => [])).length;
      const lint = lintKnowledge({ root: ctx.root, scope: scopeInput, layers });

      return {
        schema_version: 'evolve-panel-overview/1.0',
        root: ctx.root,
        globalRoot: ctx.globalRoot,
        version: this.manager.version,
        scope: scopeInput,
        projectId: nativeCloseoutProject(ctx.root),
        workspaces: this.manager.listWorkspaces(),
        counts: {
          constraints: constraintsCount,
          references: referencesCount,
          episodic: episodicCount,
          pendingChanges,
          openConflicts,
          openReminders,
          unharvestedSessions,
          pendingCloseouts,
          workflowSessionsOpen,
          managedAgentsActive,
          hostSessions,
          lintP0: lint.summary.p0,
          lintP1: lint.summary.p1,
          lintP2: lint.summary.p2,
          codeIndexed: CodeGraph.hasReadyIndex(ctx.root),
          codeLocked: CodeGraph.hasActiveLock(ctx.root),
        },
        ...(pendingCloseouts > 0 || unharvestedSessions > 0
          ? { closeoutCommand: 'evolve kb harvest pending' }
          : {}),
      };
    } finally {
      ctx.close();
    }
  }

  getTriage(workspace?: string): PanelTriageDto {
    const ctx = this.manager.openKnowledge({ root: workspace, writable: false, scope: 'local' });
    try {
      const pendingChanges = listWikiChanges(ctx.projectWiki)
        .filter(change => change.state === 'pending')
        .map(mapWikiChange);
      return {
        reminders: readReminders(ctx.root, false),
        unharvested: findUnharvestedSessions(ctx.root),
        closeoutJobs: readNativeCloseoutJobs(ctx.root),
        hookJobs: readMemoryHookJobs(ctx.root),
        pendingChanges,
        conflicts: listConflicts(ctx.root, { status: 'unresolved', limit: 200 }),
        harvests: readRecentHarvests(ctx.root),
      };
    } finally {
      ctx.close();
    }
  }

  ackReminder(id?: string, workspace?: string) {
    const root = this.manager.resolveWorkspace(workspace);
    return acknowledgeReminders(root, id);
  }

  async retryHookJobs(id?: string, workspace?: string) {
    const root = this.manager.resolveWorkspace(workspace);
    const retried = await retryMemoryHookJobs(root, id);
    return { retried };
  }

  publishCandidate(
    input: { closeoutId: string; candidateId: string; title: string; entry?: string; scope?: 'project' | 'global' },
    workspace?: string,
  ) {
    const scope = input.scope ?? 'project';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope });
    try {
      const wiki = scope === 'global' && ctx.globalWiki ? ctx.globalWiki : ctx.projectWiki;
      return publishReference(
        wiki,
        requireText(input.closeoutId, 'closeout ID'),
        requireText(input.candidateId, 'candidate ID'),
        requireText(input.title, 'reference title'),
        input.entry,
      );
    } finally {
      ctx.close();
    }
  }

  routeCandidate(
    input: {
      closeoutId: string;
      candidateId: string;
      route: CandidateRouteState['route'];
      status: CandidateRouteState['status'];
      skillId?: string;
      designTaskId?: string;
      designReceiptId?: string;
      scope?: 'project' | 'global';
    },
    workspace?: string,
  ) {
    const scope = input.scope ?? 'project';
    const ctx = this.manager.openKnowledge({ root: workspace, writable: true, scope });
    try {
      const wiki = scope === 'global' && ctx.globalWiki ? ctx.globalWiki : ctx.projectWiki;
      const closeoutId = requireText(input.closeoutId, 'closeout ID');
      const candidateId = requireText(input.candidateId, 'candidate ID');
      // Verify candidate belongs to closeout before mutating route state
      readCloseoutCandidate(wiki, closeoutId, candidateId);
      return recordCandidateRoute(wiki, {
        closeoutId,
        candidateId,
        route: input.route,
        status: input.status,
        skillId: input.skillId,
        designTaskId: input.designTaskId,
        designReceiptId: input.designReceiptId,
      });
    } finally {
      ctx.close();
    }
  }

  async doctor(workspace?: string): Promise<PanelDoctorDto> {
    const root = this.manager.resolveWorkspace(workspace);
    const model = memoryModelSettings(root);
    const reminders = readReminders(root, false);
    const hookJobs = readMemoryHookJobs(root);
    const closeouts = readNativeCloseoutJobs(root);
    const exportersMap = await import('../knowledge-export.js')
      .then(mod => mod.discoverExporterAdapters(root, this.manager.globalRoot));
    const exporters = [...exportersMap.values()].map(item => ({
      name: item.name,
      description: item.description,
    }));

    return {
      root,
      globalRoot: this.manager.globalRoot,
      storage: this.manager.storageSummary(root),
      model: {
        ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
        ...(model.model ? { model: model.model } : {}),
        ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
        modelConfigured: Boolean(model.baseUrl && model.model),
        apiKeyConfigured: Boolean(model.apiKey),
        ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
        ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
        ...(model.topP !== undefined ? { topP: model.topP } : {}),
        ...(model.timeoutMs !== undefined ? { timeoutMs: model.timeoutMs } : {}),
        ...(model.batchCompare !== undefined ? { batchCompare: model.batchCompare } : {}),
      },
      hooks: inspectMemoryHooks(root),
      exporters,
      backlog: {
        openReminders: reminders.length,
        pendingHookJobs: hookJobs.filter(job => job.state === 'pending' || job.state === 'running').length,
        failedHookJobs: hookJobs.filter(job => job.state === 'failed').length,
        unharvestedSessions: findUnharvestedSessions(root).length,
        pendingCloseouts: closeouts.filter(job => job.state === 'pending' || job.state === 'failed').length,
      },
    };
  }

  async configureHooks(
    input: { host: string; scope?: MemoryConfigScope },
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    return configureMemory(root, {
      scope: input.scope ?? 'project',
      host: requireText(input.host, 'host selection'),
      yes: true,
    });
  }

  getCodeOverview(
    options?: { hubLimit?: number; fileLimit?: number; edgeLimit?: number },
    workspace?: string,
  ) {
    const root = this.manager.resolveWorkspace(workspace);
    const graph = new CodeGraph(root);
    return graph.getOverview(options);
  }

  async searchCode(query: string, limit = 30, paths?: string[], workspace?: string): Promise<PanelCodeSymbolResult[]> {
    const root = this.manager.resolveWorkspace(workspace);
    if (!CodeGraph.hasReadyIndex(root)) {
      return [];
    }
    const graph = new CodeGraph(root);
    const hits = await graph.search(requireText(query, 'code query'), limit, { paths });
    return hits.map(({ node, score, highlights }) => ({
      id: node.id,
      name: node.name,
      qualifiedName: node.qualifiedName || node.name,
      kind: node.kind,
      filePath: node.filePath,
      startLine: node.startLine,
      endLine: node.endLine,
      ...(node.signature ? { signature: node.signature } : {}),
      ...(node.docstring ? { docstring: node.docstring } : {}),
      score,
      content: highlights?.join(' ') || node.docstring || node.signature || node.name,
    }));
  }

  async getCodeSymbol(id: string, workspace?: string) {
    const root = this.manager.resolveWorkspace(workspace);
    if (!CodeGraph.hasReadyIndex(root)) {
      throw new NotFoundError('CodeGraph index has not been built for this workspace');
    }
    const graph = new CodeGraph(root);
    return graph.getSymbol(requireText(id, 'symbol ID'));
  }

  async getCodeNeighbors(id: string, direction: 'callers' | 'callees', depth = 1, workspace?: string) {
    const root = this.manager.resolveWorkspace(workspace);
    if (!CodeGraph.hasReadyIndex(root)) {
      throw new NotFoundError('CodeGraph index has not been built for this workspace');
    }
    const graph = new CodeGraph(root);
    return graph.neighbors(requireText(id, 'symbol ID'), direction, depth);
  }

  async rebuildCodeGraph(mode: 'sync' | 'build' = 'sync', workspace?: string) {
    const root = this.manager.resolveWorkspace(workspace);
    const graph = new CodeGraph(root);
    if (mode === 'build') {
      return graph.build();
    }
    return graph.sync();
  }
}
