import { createHash } from 'node:crypto';
import { buildFuzzyConsolidatePrompt } from './agent-memory-prompts.js';
import type { KnowledgeLayerScope } from './kb.js';
import { findCorpusConflicts, textSimilarity } from './knowledge-conflict.js';
import {
  computeDecayFactor,
  DEFAULT_TIER_CONFIG,
  evaluateAtomicTierAction,
  type KnowledgeUsageRecord,
} from './knowledge-decay.js';
import {
  listConflicts,
  recordLineageEdge,
  upsertConflict,
} from './knowledge-telemetry.js';
import { exactMemoryValues } from './memory-evidence.js';
import type { MemoryRecord, MemoryStore, MemorySynthesisMode } from './memory.js';
import { chatWithFormatRetry, type LlmClient } from './upstream/llm.js';
import { slugify } from './upstream/slug.js';
import { STOP_WORDS, tokenizeWiki } from './wiki-tokens.js';

export type ConsolidationMode = 'auto' | 'extractive' | 'llm';

export interface ConsolidateMemoriesOptions {
  mode?: ConsolidationMode;
  dryRun?: boolean;
  minClusterSize?: number;
  maxFuzzyParents?: number;
  clusterThreshold?: number;
  absorbThreshold?: number;
  multiAssignThreshold?: number;
  warmThreshold?: number;
  foldThreshold?: number;
  forceFold?: boolean;
  upgradeExtractiveWithLlm?: boolean;
  llm?: LlmClient;
  telemetryRoot?: string;
  scope?: KnowledgeLayerScope;
  nowMs?: number;
}

export interface ConsolidatedFuzzyAction {
  action: 'create' | 'absorb' | 'upgrade_llm';
  fuzzyId: string;
  topic: string;
  tags: string[];
  synthesisMode: MemorySynthesisMode;
  memberIds: string[];
  addedMemberIds: string[];
  summaryPreview: string;
  fallbackReason?: string;
}

export interface ConsolidateMemoriesReport {
  schema_version: 'evolve-memory-consolidate/1.0';
  mode: ConsolidationMode;
  effective_mode: MemorySynthesisMode | 'mixed';
  dry_run: boolean;
  generated_at: string;
  summary: {
    scanned_atomic: number;
    classified_updated: number;
    demoted_to_warm: number;
    fold_candidates: number;
    skipped_conflicts: number;
    fuzzy_created: number;
    fuzzy_updated: number;
    fuzzy_upgraded_llm: number;
    members_folded: number;
    multi_assigned_members: number;
  };
  actions: ConsolidatedFuzzyAction[];
  demoted_ids: string[];
  skipped_conflict_ids: string[];
  llm_conflicts_detected: Array<{ fuzzy_topic: string; member_ids: string[] }>;
}

export interface AutoConsolidateOptions {
  autoThreshold?: number;
  minClusterSize?: number;
  minIntervalMs?: number;
  telemetryRoot?: string;
  scope?: KnowledgeLayerScope;
  nowMs?: number;
  throttleKey?: string;
}

export interface AutoConsolidateResult {
  triggered: boolean;
  reason?: string;
  report?: ConsolidateMemoriesReport;
}

const CODE_PATH_RE = /(?:^|[\s`"'(])((?:src|test|skills|docs|scripts|agents|rules|apps|packages)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g;
const EXTRA_STOP_WORDS = new Set([
  '用户', '系统', '项目', '问题', '方式', '使用', '需要', '进行', '通过', '当前', '已经', '可以', '应该', '因为', '所以',
  '如果', '时候', '处理', '相关', '以及', '或者', '但是', '然后', '并且', '支持', '避免', '确保', '实现', '方案', '功能',
  'memory', 'episodic', 'project', 'system', 'issue', 'error', 'check', 'using', 'should', 'would', 'could', 'when',
  'always', 'never', 'must', 'before', 'after', 'during', 'under', 'over', 'until', 'with', 'from', 'into', 'that',
  'this', 'when', 'where', 'while', 'only', 'use', 'set', 'add', 'keep', 'stay', 'needs', 'prevent', 'prevents',
  'causing', 'fails', 'failed', 'immediately', 'freshly', 'requires', 'rejects', 'happens', 'completes',
]);

interface MemoryFeature {
  id: string;
  raw: string;
  terms: Set<string>;
  termFreq: Map<string, number>;
  termFirstPos: Map<string, number>;
  anchors: Set<string>;
  exacts: Set<string>;
  paths: Set<string>;
  pathModules: Set<string>;
  topic: string;
  tags: Set<string>;
  vector?: number[];
}

function extractPathModules(text: string): { paths: Set<string>; modules: Set<string> } {
  const paths = new Set<string>();
  const modules = new Set<string>();
  for (const match of text.matchAll(CODE_PATH_RE)) {
    const clean = match[1].replace(/[.,;:!?)'"`]+$/, '');
    if (!clean || clean.includes('..')) continue;
    paths.add(clean);
    const segments = clean.split('/');
    const file = segments.at(-1)?.replace(/\.[^.]+$/, '') ?? '';
    if (file && file.length >= 2) modules.add(file.toLowerCase());
    if (segments.length >= 3) {
      const dir = segments[1].toLowerCase();
      if (dir.length >= 2) modules.add(dir);
    }
  }
  return { paths, modules };
}

function isMeaningfulTerm(token: string): boolean {
  if (!token || STOP_WORDS.has(token) || EXTRA_STOP_WORDS.has(token)) return false;
  if (/^\d+$/.test(token)) return false;
  if (/^[\u4e00-\u9fff\u3400-\u4dbf]+$/.test(token)) return [...token].length >= 2;
  return token.length >= 2;
}

function extractAnchorTerms(content: string, pathModules: ReadonlySet<string>): Set<string> {
  const anchors = new Set<string>();
  // 1) 提取句首靠前的高信息量实词（主语位置通常承载主题）
  const rawTokens = content.split(/[\s,.;:!?()[\]{}"'`/\\|]+/).filter(Boolean);
  let meaningfulSeen = 0;
  for (let i = 0; i < rawTokens.length && i < 12; i++) {
    const raw = rawTokens[i];
    const lower = raw.toLowerCase();
    if (!isMeaningfulTerm(lower)) continue;
    meaningfulSeen++;
    if (meaningfulSeen <= 3) anchors.add(lower);
    // 2) 原始文本中带大写/缩略词的领域专有名词（Windows, SQLite, WAL, API, Kubernetes, OAuth, FTS5 等）
    if (/^[A-Z][A-Za-z0-9_-]{1,}$/.test(raw) && !/^(?:On|In|At|To|For|By|Use|Set|Add|Run|The|And|But|Not|All|Any|When|Where|While|Never|Always|Must|Should)$/.test(raw)) {
      anchors.add(lower);
    }
  }
  // 扫描全文专有名词/技术缩略词
  for (const raw of rawTokens.slice(12)) {
    const lower = raw.toLowerCase();
    if (!isMeaningfulTerm(lower)) continue;
    if (/^[A-Z][A-Z0-9_-]{1,}$/.test(raw) || /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(raw)) {
      anchors.add(lower);
    }
  }
  for (const mod of pathModules) anchors.add(mod);
  return anchors;
}

function extractMemoryFeature(
  record: { id: string; content: string; topic?: string; tags?: readonly string[]; scene?: string; exactValues?: readonly string[] },
  vector?: number[],
): MemoryFeature {
  const combined = [record.content, record.topic, ...(record.tags ?? []), record.scene].filter(Boolean).join(' ');
  const { paths, modules } = extractPathModules(record.content);
  const exacts = new Set<string>((record.exactValues ?? exactMemoryValues(record.content)).map(v => v.trim()).filter(Boolean));
  const anchors = extractAnchorTerms(record.content, modules);
  const termFreq = new Map<string, number>();
  const termFirstPos = new Map<string, number>();
  let pos = 0;
  const addTerm = (raw: string, weight = 1) => {
    const clean = raw.trim().toLowerCase();
    if (!isMeaningfulTerm(clean)) return;
    if (!termFirstPos.has(clean)) termFirstPos.set(clean, pos);
    pos++;
    termFreq.set(clean, (termFreq.get(clean) ?? 0) + weight);
  };
  for (const token of tokenizeWiki(combined)) addTerm(token, 1);
  for (const anchor of anchors) addTerm(anchor, 2);
  for (const mod of modules) addTerm(mod, 2);
  for (const tag of record.tags ?? []) addTerm(tag, 2);
  if (record.topic) {
    for (const part of record.topic.toLowerCase().split(/[-_\s/]+/)) addTerm(part, 2);
  }
  return {
    id: record.id,
    raw: record.content,
    terms: new Set(termFreq.keys()),
    termFreq,
    termFirstPos,
    anchors,
    exacts,
    paths,
    pathModules: modules,
    topic: (record.topic ?? '').trim().toLowerCase(),
    tags: new Set((record.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean)),
    vector,
  };
}

function setOverlap(left: Set<string>, right: Set<string>): number {
  if (!left.size || !right.size) return 0;
  const [small, big] = left.size <= right.size ? [left, right] : [right, left];
  let count = 0;
  for (const item of small) if (big.has(item)) count++;
  return count;
}

function setJaccard(left: Set<string>, right: Set<string>): number {
  if (!left.size || !right.size) return 0;
  const overlap = setOverlap(left, right);
  return overlap / (left.size + right.size - overlap);
}

function cosineSimilarity(left?: readonly number[], right?: readonly number[]): number | undefined {
  if (!left?.length || !right?.length || left.length !== right.length) return undefined;
  let dot = 0;
  for (let i = 0; i < left.length; i++) dot += left[i] * right[i];
  return Math.max(0, Math.min(1, dot));
}

function tfidfCosine(
  left: MemoryFeature,
  right: MemoryFeature,
  docFreq?: ReadonlyMap<string, number>,
  totalDocs = 1,
): number {
  if (!left.termFreq.size || !right.termFreq.size) return 0;
  const idfOf = (term: string) => {
    if (!docFreq) return 1;
    const df = docFreq.get(term) ?? 1;
    return Math.log((totalDocs + 1) / (df + 1)) + 1;
  };
  let dot = 0;
  let normL = 0;
  let normR = 0;
  for (const [term, tf] of left.termFreq) {
    const w = (1 + Math.log(tf)) * idfOf(term);
    normL += w * w;
    const rtf = right.termFreq.get(term);
    if (rtf !== undefined) {
      const rw = (1 + Math.log(rtf)) * idfOf(term);
      dot += w * rw;
    }
  }
  if (dot === 0) return 0;
  for (const [term, tf] of right.termFreq) {
    const w = (1 + Math.log(tf)) * idfOf(term);
    normR += w * w;
  }
  if (normL === 0 || normR === 0) return 0;
  return Math.min(1, dot / (Math.sqrt(normL) * Math.sqrt(normR)));
}

function topicTokenOverlap(leftTopic: string, rightTopic: string): number {
  if (!leftTopic || !rightTopic) return 0;
  if (leftTopic === rightTopic) return 1;
  const lParts = new Set(leftTopic.split(/[-_\s/]+/).filter(p => p.length >= 2));
  const rParts = new Set(rightTopic.split(/[-_\s/]+/).filter(p => p.length >= 2));
  if (!lParts.size || !rParts.size) return 0;
  return setOverlap(lParts, rParts) / Math.min(lParts.size, rParts.size);
}

function featureSimilarity(
  left: MemoryFeature,
  right: MemoryFeature,
  docFreq?: ReadonlyMap<string, number>,
  totalDocs = 1,
): number {
  const termJaccard = setJaccard(left.terms, right.terms);
  const tfidf = tfidfCosine(left, right, docFreq, totalDocs);
  const rawSim = textSimilarity(left.raw, right.raw);
  const exactOverlap = setOverlap(left.exacts, right.exacts);
  const moduleOverlap = setOverlap(left.pathModules, right.pathModules);
  const tagOverlap = setOverlap(left.tags, right.tags);
  const topicSim = topicTokenOverlap(left.topic, right.topic);
  // 统计具有语料区分度的共享主语/领域锚点词
  const maxAnchorDf = Math.max(4, Math.ceil(totalDocs * 0.5));
  let sharedAnchors = 0;
  for (const anchor of left.anchors) {
    if (!right.anchors.has(anchor)) continue;
    const df = docFreq?.get(anchor) ?? 1;
    if (!docFreq || df <= maxAnchorDf) sharedAnchors++;
  }
  const anchorBonus = sharedAnchors >= 2 ? 0.34 : sharedAnchors === 1 ? 0.22 : 0;
  const exactBonus = exactOverlap > 0 ? Math.min(0.28, exactOverlap * 0.14) : 0;
  const moduleBonus = moduleOverlap > 0 ? Math.min(0.24, moduleOverlap * 0.16) : 0;
  const tagBonus = tagOverlap > 0 ? Math.min(0.18, tagOverlap * 0.09) : 0;
  const topicBonus = topicSim >= 0.5 ? 0.22 * topicSim : 0;
  const baseLexical = Math.max(tfidf, 0.45 * termJaccard + 0.55 * rawSim);
  const lexical = Math.min(1, baseLexical + anchorBonus + exactBonus + moduleBonus + tagBonus + topicBonus);
  const semantic = cosineSimilarity(left.vector, right.vector);
  return semantic !== undefined ? Math.min(1, 0.5 * lexical + 0.5 * semantic) : lexical;
}

function buildClusterProfile(
  memberIds: readonly string[],
  featureMap: ReadonlyMap<string, MemoryFeature>,
  docFreq?: ReadonlyMap<string, number>,
  totalDocs = 1,
): { profile: MemoryFeature; allTerms: Set<string> } {
  const fullTermFreq = new Map<string, number>();
  const anchorCounts = new Map<string, number>();
  const exacts = new Set<string>();
  const paths = new Set<string>();
  const pathModules = new Set<string>();
  const tags = new Set<string>();
  const rawParts: string[] = [];
  for (const id of memberIds) {
    const feat = featureMap.get(id);
    if (!feat) continue;
    rawParts.push(feat.raw);
    for (const [term, count] of feat.termFreq) {
      fullTermFreq.set(term, (fullTermFreq.get(term) ?? 0) + count);
    }
    for (const anchor of feat.anchors) {
      anchorCounts.set(anchor, (anchorCounts.get(anchor) ?? 0) + 1);
    }
    for (const v of feat.exacts) exacts.add(v);
    for (const p of feat.paths) paths.add(p);
    for (const m of feat.pathModules) pathModules.add(m);
    for (const t of feat.tags) tags.add(t);
  }
  // 仅保留簇内高权重核心词（Top-12），防止长尾词膨胀稀释交叉记忆的相似度。
  const scoredTerms = [...fullTermFreq.entries()].map(([term, tf]) => {
    const df = docFreq?.get(term) ?? 1;
    const idf = docFreq ? Math.log((totalDocs + 1) / (df + 1)) + 1 : 1;
    return { term, tf, score: tf * idf };
  }).sort((a, b) => b.score - a.score || a.term.localeCompare(b.term));
  const coreTermFreq = new Map<string, number>();
  for (const item of scoredTerms.slice(0, 12)) coreTermFreq.set(item.term, item.tf);
  const coreAnchors = new Set<string>();
  const minAnchorMembers = memberIds.length >= 2 ? 2 : 1;
  for (const [anchor, count] of anchorCounts) {
    if (count >= minAnchorMembers) coreAnchors.add(anchor);
  }
  return {
    allTerms: new Set(fullTermFreq.keys()),
    profile: {
      id: 'cluster-profile',
      raw: rawParts.join(' '),
      terms: new Set([...coreTermFreq.keys(), ...coreAnchors]),
      termFreq: coreTermFreq,
      termFirstPos: new Map(),
      anchors: coreAnchors,
      exacts,
      paths,
      pathModules,
      topic: '',
      tags,
    },
  };
}

function normalizeTopicSlug(parts: readonly string[]): string {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;
    const isCjk = /[\u4e00-\u9fff\u3400-\u4dbf]/.test(trimmed);
    const token = isCjk
      ? trimmed.replace(/[^\u4e00-\u9fff\u3400-\u4dbfa-z0-9_-]+/g, '')
      : slugify(trimmed).replace(/^-+|-+$/g, '');
    if (!token || seen.has(token)) continue;
    seen.add(token);
    cleaned.push(token);
    if (cleaned.length >= 3) break;
  }
  return cleaned.join('-') || 'general';
}

/**
 * 在线轻量动态分类（零 LLM 成本）：优先匹配已有活跃主题簇，否则从正文和代码锚点自底向上提炼主题与标签。
 */
export function classifyMemoryDynamic(
  input: { content: string; scene?: string; type?: string; exactValues?: readonly string[] },
  existingClusters: ReadonlyArray<{ name: string; keywords: readonly string[] }> = [],
): { topic: string; tags: string[] } {
  const feat = extractMemoryFeature({
    id: 'draft',
    content: input.content,
    scene: input.scene,
    exactValues: input.exactValues,
  });
  const rankedTerms = [...feat.termFreq.entries()]
    .sort((a, b) =>
      Number(feat.anchors.has(b[0])) - Number(feat.anchors.has(a[0])) ||
      b[1] - a[1] ||
      (feat.termFirstPos.get(a[0]) ?? 999) - (feat.termFirstPos.get(b[0]) ?? 999) ||
      a[0].localeCompare(b[0]))
    .map(([term]) => term);

  let bestClusterName = '';
  let bestScore = 0;
  for (const cluster of existingClusters) {
    const kwSet = new Set([
      ...cluster.keywords.map(k => k.trim().toLowerCase()).filter(Boolean),
      ...cluster.name.toLowerCase().split(/[-_\s/]+/).filter(Boolean),
    ]);
    if (!kwSet.size) continue;
    const overlap = setOverlap(feat.terms, kwSet);
    if (overlap === 0) continue;
    const score = overlap / Math.min(kwSet.size, Math.max(2, feat.terms.size));
    if (score > bestScore && (overlap >= 2 || score >= 0.45)) {
      bestScore = score;
      bestClusterName = cluster.name;
    }
  }

  const tags = [...new Set([
    ...feat.pathModules,
    ...rankedTerms.slice(0, 6),
  ])].slice(0, 5);
  const topic = bestClusterName || normalizeTopicSlug([...feat.pathModules, ...rankedTerms.slice(0, 3)]);
  return { topic, tags };
}

function listAllRecords(memory: MemoryStore, options: Parameters<MemoryStore['list']>[0]): MemoryRecord[] {
  const all: MemoryRecord[] = [];
  for (let page = 1; ; page++) {
    const batch = memory.list({ ...options, limit: 100, page });
    all.push(...batch.results);
    if (!batch.pagination || batch.pagination.nextPage === null) break;
  }
  return all;
}

function stableFuzzyId(topic: string, memberIds: readonly string[]): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([topic.toLowerCase(), [...memberIds].sort()]))
    .digest('hex')
    .slice(0, 12);
  return `fuzzy-${hash}`;
}

function deriveClusterTaxonomy(
  members: readonly MemoryRecord[],
  features: ReadonlyMap<string, MemoryFeature>,
  corpusDocFreq: ReadonlyMap<string, number>,
  totalDocs: number,
  preferredTopic?: string,
): { topic: string; tags: string[] } {
  const explicitTopics = new Map<string, number>();
  const scores = new Map<string, number>();
  const moduleCounts = new Map<string, number>();

  for (const mem of members) {
    if (mem.topic) {
      const t = mem.topic.trim().toLowerCase();
      if (t && t !== 'general') explicitTopics.set(t, (explicitTopics.get(t) ?? 0) + 1);
    }
    const feat = features.get(mem.id);
    if (!feat) continue;
    for (const mod of feat.pathModules) {
      moduleCounts.set(mod, (moduleCounts.get(mod) ?? 0) + 1);
    }
    for (const [term, tf] of feat.termFreq) {
      const df = corpusDocFreq.get(term) ?? 1;
      const idf = Math.log((totalDocs + 1) / (df + 1)) + 1;
      scores.set(term, (scores.get(term) ?? 0) + Math.min(tf, 3) * idf);
    }
  }

  const rankedModules = [...moduleCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([m]) => m);
  const rankedTerms = [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([t]) => t);

  const majorityTopic = [...explicitTopics.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const topic = preferredTopic?.trim()
    || (majorityTopic && majorityTopic[1] >= Math.ceil(members.length * 0.6) ? majorityTopic[0] : '')
    || normalizeTopicSlug([...rankedModules.slice(0, 1), ...rankedTerms.slice(0, 3)]);
  const tags = [...new Set([...rankedModules.slice(0, 2), ...rankedTerms.slice(0, 6)])].slice(0, 6);
  return { topic, tags };
}

function clipSentence(text: string, maxLen = 140): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length <= maxLen ? single : `${single.slice(0, maxLen - 3)}...`;
}

function buildExtractiveFuzzyContent(
  topic: string,
  tags: readonly string[],
  members: readonly MemoryRecord[],
  features: ReadonlyMap<string, MemoryFeature>,
): { content: string; exactValues: string[] } {
  const centrality = members.map(mem => {
    const f = features.get(mem.id);
    let simSum = 0;
    if (f) {
      for (const other of members) {
        if (other.id === mem.id) continue;
        const of = features.get(other.id);
        if (of) simSum += featureSimilarity(f, of);
      }
    }
    const avgSim = members.length > 1 ? simSum / (members.length - 1) : 1;
    return { mem, score: avgSim + (mem.priority / 500) };
  }).sort((a, b) => b.score - a.score || b.mem.updatedAt.localeCompare(a.mem.updatedAt) || a.mem.id.localeCompare(b.mem.id));

  const selected: MemoryRecord[] = [];
  for (const candidate of centrality) {
    if (selected.length >= 3) break;
    const duplicate = selected.some(existing => textSimilarity(existing.content, candidate.mem.content) >= 0.72);
    if (!duplicate || selected.length === 0) selected.push(candidate.mem);
  }

  const dates = members
    .map(m => (m.createdAt || m.updatedAt || '').slice(0, 10))
    .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  const dateRange = dates.length
    ? (dates[0] === dates.at(-1) ? dates[0] : `${dates[0]}~${dates.at(-1)}`)
    : 'unknown-date';

  const exactCounts = new Map<string, number>();
  for (const mem of members) {
    for (const val of mem.exactValues ?? exactMemoryValues(mem.content)) {
      exactCounts.set(val, (exactCounts.get(val) ?? 0) + 1);
    }
  }
  const exactValues = [...exactCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([val]) => val)
    .slice(0, 60);

  const types = [...new Set(members.map(m => m.type).filter(Boolean))].slice(0, 4);
  const points = selected.map(m => clipSentence(m.content, 140)).join('；');
  const clues = [...new Set([...tags, ...exactValues.slice(0, 8)])].slice(0, 10);

  const lines = [
    `[模糊记忆 · ${topic} · ${members.length}条 · ${dateRange}${types.length ? ` · ${types.join('/')}` : ''}]`,
    `核心要点：${points}`,
    ...(clues.length ? [`关键线索：${clues.join(', ')}`] : []),
  ];
  return { content: lines.join('\n'), exactValues };
}

interface LlmConsolidatePayload {
  topic: string;
  tags: string[];
  summary: string;
  conflict_ids: string[];
}

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const tryParse = (text: string) => {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      return undefined;
    }
  };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return tryParse(trimmed.slice(start, end + 1));
  return undefined;
}

async function synthesizeWithLlm(
  llm: LlmClient,
  members: readonly MemoryRecord[],
  fallbackTopic: string,
  fallbackTags: readonly string[],
): Promise<LlmConsolidatePayload> {
  const promptSpec = buildFuzzyConsolidatePrompt();
  const validIds = new Set(members.map(m => m.id));
  const payload = {
    suggested_topic: fallbackTopic,
    suggested_tags: fallbackTags,
    memories: members.map(m => ({
      id: m.id,
      type: m.type,
      topic: m.topic ?? '',
      created_at: m.createdAt,
      content: m.content.slice(0, 1200),
    })),
  };
  return chatWithFormatRetry(
    llm,
    {
      system: promptSpec.system,
      prompt: JSON.stringify(payload),
      label: promptSpec.label,
    },
    raw => {
      const parsed = extractJsonObject(raw);
      if (!parsed) throw new Error('Fuzzy consolidation response must be a JSON object');
      const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
      if (!summary) throw new Error('Fuzzy consolidation response requires non-empty summary');
      const topic = typeof parsed.topic === 'string' && parsed.topic.trim()
        ? parsed.topic.trim()
        : fallbackTopic;
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim().toLowerCase()).slice(0, 6)
        : [...fallbackTags];
      const conflictIds = Array.isArray(parsed.conflict_ids)
        ? [...new Set(parsed.conflict_ids.map(String).filter(id => validIds.has(id)))]
        : [];
      return { topic, tags, summary, conflict_ids: conflictIds };
    },
    'Return ONLY a JSON object: {"topic":"...","tags":["..."],"summary":"...","conflict_ids":[]}.',
  );
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function hasConflictWithGroup(
  candidateId: string,
  groupIds: readonly string[],
  conflictPairs: ReadonlySet<string>,
): boolean {
  for (const id of groupIds) {
    if (conflictPairs.has(pairKey(candidateId, id))) return true;
  }
  return false;
}

/**
 * 执行动态分类、非冲突降温、多归属聚类与双模式（非 LLM / LLM）模糊记忆生成。
 */
export async function consolidateMemories(
  memory: MemoryStore,
  options: ConsolidateMemoriesOptions = {},
): Promise<ConsolidateMemoriesReport> {
  const mode: ConsolidationMode = options.mode ?? 'auto';
  const dryRun = Boolean(options.dryRun);
  const minClusterSize = Math.max(2, options.minClusterSize ?? 3);
  const maxFuzzyParents = Math.max(1, options.maxFuzzyParents ?? 3);
  const clusterThreshold = options.clusterThreshold ?? 0.28;
  const absorbThreshold = options.absorbThreshold ?? 0.30;
  const multiAssignThreshold = options.multiAssignThreshold ?? 0.30;
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const tierConfig = {
    ...DEFAULT_TIER_CONFIG,
    ...(options.warmThreshold !== undefined ? { warmThreshold: options.warmThreshold } : {}),
    ...(options.foldThreshold !== undefined ? { foldThreshold: options.foldThreshold } : {}),
  };

  const allActiveAtomics = listAllRecords(memory, { status: 'active', tier: 'all', recordKind: 'atomic' });
  const activeFuzzies = listAllRecords(memory, { status: 'active', tier: 'fuzzy', recordKind: 'fuzzy' });
  const usageMap = memory.getUsageMap(allActiveAtomics.map(m => m.id));
  const vectors = memory.getVectorsByIds([...allActiveAtomics.map(m => m.id), ...activeFuzzies.map(f => f.id)]);
  const existingClusters = memory.listClusters('active');

  // 1. 在线补全缺失动态分类的活跃原子记忆
  let classifiedUpdated = 0;
  for (let i = 0; i < allActiveAtomics.length; i++) {
    const rec = allActiveAtomics[i];
    if (rec.topic && rec.tags?.length) continue;
    const { topic, tags } = classifyMemoryDynamic(rec, existingClusters);
    const nextTopic = rec.topic || topic;
    const nextTags = rec.tags?.length ? rec.tags : tags;
    if (nextTopic !== (rec.topic ?? '') || nextTags.length !== (rec.tags?.length ?? 0)) {
      classifiedUpdated++;
      if (!dryRun) {
        const updated = memory.updateClassification(rec.id, { topic: nextTopic, tags: nextTags });
        if (updated) allActiveAtomics[i] = updated;
      } else {
        allActiveAtomics[i] = { ...rec, topic: nextTopic, tags: nextTags };
      }
    }
  }

  // 2. 构建特征与语料 DF，同时执行冲突隔离守卫
  const featureMap = new Map<string, MemoryFeature>();
  const docFreq = new Map<string, number>();
  for (const rec of allActiveAtomics) {
    const feat = extractMemoryFeature(rec, vectors.get(rec.id));
    featureMap.set(rec.id, feat);
    for (const term of feat.terms) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }
  const fuzzyFeatureMap = new Map<string, MemoryFeature>();
  for (const fuzzy of activeFuzzies) {
    fuzzyFeatureMap.set(fuzzy.id, extractMemoryFeature(fuzzy, vectors.get(fuzzy.id)));
  }

  const conflictPairSet = new Set<string>();
  const hardConflictIds = new Set<string>();
  if (options.telemetryRoot) {
    for (const c of listConflicts(options.telemetryRoot, { status: 'unresolved' })) {
      if (c.left_kind === 'memory' && c.left_id) hardConflictIds.add(c.left_id);
      if (c.right_kind === 'memory' && c.right_id) hardConflictIds.add(c.right_id);
      if (c.left_id && c.right_id) conflictPairSet.add(pairKey(c.left_id, c.right_id));
    }
  }
  const corpusConflicts = findCorpusConflicts(
    allActiveAtomics.map(m => ({ id: m.id, content: m.content })),
    { maxPairs: 400 },
  );
  for (const c of corpusConflicts) {
    if (c.relation === 'conflict') {
      hardConflictIds.add(c.leftId);
      hardConflictIds.add(c.rightId);
      conflictPairSet.add(pairKey(c.leftId, c.rightId));
    }
  }

  // 3. 评估降温（hot -> warm）与待折叠候选池
  const demotedIds: string[] = [];
  const foldCandidates: MemoryRecord[] = [];
  const skippedConflictIds: string[] = [];

  for (const rec of allActiveAtomics) {
    if (rec.tier === 'deep') continue;
    const usage: KnowledgeUsageRecord | undefined = usageMap.get(rec.id);
    const hasConflict = hardConflictIds.has(rec.id) || (usage?.conflictCount ?? 0) > 0;
    const freshness = computeDecayFactor({
      kind: 'episodic',
      contentChangedAt: usage?.contentChangedAt ?? rec.updatedAt,
      readCount: usage?.readCount ?? 0,
      helpfulCount: usage?.helpfulCount ?? 0,
      ineffectiveCount: usage?.ineffectiveCount ?? 0,
      conflictCount: usage?.conflictCount ?? 0,
      nowMs,
    });
    if (hasConflict && (options.forceFold || freshness < tierConfig.foldThreshold)) {
      skippedConflictIds.push(rec.id);
      continue;
    }
    const decision = evaluateAtomicTierAction(
      {
        tier: rec.tier,
        priority: rec.priority,
        freshness,
        cooldownUntil: rec.cooldownUntil,
        hasConflict,
        nowMs,
        forceFold: options.forceFold,
      },
      tierConfig,
    );
    if (decision === 'demote_warm') {
      demotedIds.push(rec.id);
      if (!dryRun) memory.setTier(rec.id, 'warm', { now: nowIso });
    } else if (decision === 'fold_candidate') {
      foldCandidates.push(rec);
    }
  }

  // 4. 增量吸收进现有活跃模糊记忆（支持多归属）
  const candidateById = new Map(allActiveAtomics.map(m => [m.id, m]));
  const fuzzyExistingMemberIds = new Map<string, string[]>();
  for (const fuzzy of activeFuzzies) {
    const members = memory.getFuzzyMembers(fuzzy.id, { state: 'folded', includeRecords: false });
    fuzzyExistingMemberIds.set(fuzzy.id, members.map(m => m.memberId));
  }

  const candidateAssignedFuzzies = new Map<string, Set<string>>();
  const absorbAdditions = new Map<string, string[]>();

  for (const cand of foldCandidates) {
    const candFeat = featureMap.get(cand.id)!;
    const matches: Array<{ fuzzy: MemoryRecord; score: number }> = [];
    for (const fuzzy of activeFuzzies) {
      const existingMembers = fuzzyExistingMemberIds.get(fuzzy.id) ?? [];
      if (existingMembers.includes(cand.id)) continue;
      if (hasConflictWithGroup(cand.id, existingMembers, conflictPairSet)) continue;
      const fuzzyFeat = fuzzyFeatureMap.get(fuzzy.id)!;
      const built = existingMembers.length
        ? buildClusterProfile(existingMembers, featureMap, docFreq, allActiveAtomics.length)
        : { profile: fuzzyFeat, allTerms: fuzzyFeat.terms };
      const sim = Math.max(
        featureSimilarity(candFeat, fuzzyFeat, docFreq, allActiveAtomics.length),
        featureSimilarity(candFeat, built.profile, docFreq, allActiveAtomics.length),
      );
      if (sim >= absorbThreshold && setOverlap(candFeat.terms, built.allTerms) >= 2) {
        matches.push({ fuzzy, score: sim });
      }
    }
    matches.sort((a, b) => b.score - a.score || a.fuzzy.id.localeCompare(b.fuzzy.id));
    for (const match of matches.slice(0, maxFuzzyParents)) {
      const list = absorbAdditions.get(match.fuzzy.id) ?? [];
      list.push(cand.id);
      absorbAdditions.set(match.fuzzy.id, list);
      const assigned = candidateAssignedFuzzies.get(cand.id) ?? new Set<string>();
      assigned.add(match.fuzzy.id);
      candidateAssignedFuzzies.set(cand.id, assigned);
    }
  }

  // 5. 未被既有模糊记忆吸收的候选记忆进行动态凝聚聚类
  const unabsorbed = foldCandidates.filter(cand => !(candidateAssignedFuzzies.get(cand.id)?.size));
  const rawClusters: string[][] = [];

  for (const cand of unabsorbed) {
    const candFeat = featureMap.get(cand.id)!;
    let bestClusterIdx = -1;
    let bestAvgSim = 0;
    for (let idx = 0; idx < rawClusters.length; idx++) {
      const group = rawClusters[idx];
      if (hasConflictWithGroup(cand.id, group, conflictPairSet)) continue;
      let simSum = 0;
      for (const memberId of group) {
        const mf = featureMap.get(memberId);
        if (mf) simSum += featureSimilarity(candFeat, mf, docFreq, allActiveAtomics.length);
      }
      const avgSim = simSum / group.length;
      if (avgSim >= clusterThreshold && avgSim > bestAvgSim) {
        bestAvgSim = avgSim;
        bestClusterIdx = idx;
      }
    }
    if (bestClusterIdx >= 0) {
      rawClusters[bestClusterIdx].push(cand.id);
    } else {
      rawClusters.push([cand.id]);
    }
  }

  const qualifiedNewClusters = rawClusters.filter(group => group.length >= minClusterSize);
  const newClusterProfiles = qualifiedNewClusters.map(group =>
    buildClusterProfile(group, featureMap, docFreq, allActiveAtomics.length));

  // 6. 多归属扩展：允许符合多个主题的高相关冷记忆同时归属到多个模糊记忆（最多 maxFuzzyParents 个）
  for (const cand of foldCandidates) {
    const candFeat = featureMap.get(cand.id)!;
    const currentParents = new Set<string>(candidateAssignedFuzzies.get(cand.id) ?? []);
    const ownClusterIdx = qualifiedNewClusters.findIndex(g => g.includes(cand.id));
    if (ownClusterIdx >= 0) currentParents.add(`new:${ownClusterIdx}`);
    if (currentParents.size >= maxFuzzyParents) continue;

    // 尝试补充归属到其他新建簇（基于簇聚合画像 + 至少 2 个共享特征词防误归属）
    const extraNewMatches: Array<{ idx: number; score: number }> = [];
    for (let idx = 0; idx < qualifiedNewClusters.length; idx++) {
      if (currentParents.has(`new:${idx}`)) continue;
      const group = qualifiedNewClusters[idx];
      if (hasConflictWithGroup(cand.id, group, conflictPairSet)) continue;
      const { profile, allTerms } = newClusterProfiles[idx];
      const sharedTerms = setOverlap(candFeat.terms, allTerms);
      if (sharedTerms < 2) continue;
      const profileSim = featureSimilarity(candFeat, profile, docFreq, allActiveAtomics.length);
      if (profileSim >= multiAssignThreshold) extraNewMatches.push({ idx, score: profileSim });
    }
    extraNewMatches.sort((a, b) => b.score - a.score || a.idx - b.idx);
    for (const match of extraNewMatches) {
      if (currentParents.size >= maxFuzzyParents) break;
      qualifiedNewClusters[match.idx].push(cand.id);
      currentParents.add(`new:${match.idx}`);
    }
  }

  // 7. 合成/更新模糊记忆（支持 extractive & llm 双模式）
  const actions: ConsolidatedFuzzyAction[] = [];
  const llmConflictsDetected: Array<{ fuzzy_topic: string; member_ids: string[] }> = [];
  const foldedMemberParentCounts = new Map<string, number>();
  const usedModes = new Set<MemorySynthesisMode>();
  const canUseLlm = Boolean(options.llm) && (mode === 'llm' || mode === 'auto');
  const scope: KnowledgeLayerScope = options.scope ?? 'project';

  const synthesizeCluster = async (
    members: MemoryRecord[],
    preferredTopic?: string,
  ): Promise<{
    topic: string;
    tags: string[];
    content: string;
    exactValues: string[];
    synthesisMode: MemorySynthesisMode;
    acceptedMembers: MemoryRecord[];
    fallbackReason?: string;
  }> => {
    const derived = deriveClusterTaxonomy(members, featureMap, docFreq, allActiveAtomics.length, preferredTopic);
    const extractive = buildExtractiveFuzzyContent(derived.topic, derived.tags, members, featureMap);

    if (!canUseLlm || !options.llm) {
      if (mode === 'llm') {
        throw new Error('LLM mode requested for fuzzy consolidation, but no LLM client is configured');
      }
      return {
        topic: derived.topic,
        tags: derived.tags,
        content: extractive.content,
        exactValues: extractive.exactValues,
        synthesisMode: 'extractive',
        acceptedMembers: members,
      };
    }

    try {
      const llmResult = await synthesizeWithLlm(options.llm, members, derived.topic, derived.tags);
      let accepted = members;
      if (llmResult.conflict_ids.length) {
        const conflictSet = new Set(llmResult.conflict_ids);
        accepted = members.filter(m => !conflictSet.has(m.id));
        llmConflictsDetected.push({ fuzzy_topic: llmResult.topic, member_ids: llmResult.conflict_ids });
        if (!dryRun && options.telemetryRoot && llmResult.conflict_ids.length >= 2) {
          upsertConflict(options.telemetryRoot, {
            leftId: llmResult.conflict_ids[0],
            rightId: llmResult.conflict_ids[1],
            leftKind: 'memory',
            rightKind: 'memory',
            scope,
            relation: 'conflict',
            reason: `Detected semantic contradiction during fuzzy consolidation (${llmResult.topic})`,
            score: 0.85,
            detectedBy: 'kb_consolidate',
            evidence: llmResult.conflict_ids,
            now: nowIso,
          });
        }
      }
      const dates = accepted
        .map(m => (m.createdAt || m.updatedAt || '').slice(0, 10))
        .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort();
      const dateRange = dates.length
        ? (dates[0] === dates.at(-1) ? dates[0] : `${dates[0]}~${dates.at(-1)}`)
        : 'unknown-date';
      const acceptedExacts = [...new Set(accepted.flatMap(m => m.exactValues ?? exactMemoryValues(m.content)))].slice(0, 60);
      const header = `[模糊记忆 · ${llmResult.topic} · ${accepted.length}条 · ${dateRange}]`;
      const content = llmResult.summary.startsWith('[模糊记忆')
        ? llmResult.summary
        : `${header}\n${llmResult.summary}`;
      return {
        topic: llmResult.topic,
        tags: llmResult.tags.length ? llmResult.tags : derived.tags,
        content,
        exactValues: acceptedExacts,
        synthesisMode: 'llm',
        acceptedMembers: accepted,
      };
    } catch (error) {
      if (mode === 'llm') throw error;
      return {
        topic: derived.topic,
        tags: derived.tags,
        content: extractive.content,
        exactValues: extractive.exactValues,
        synthesisMode: 'extractive',
        acceptedMembers: members,
        fallbackReason: error instanceof Error ? error.message : String(error),
      };
    }
  };

  // 7a. 处理增量吸收到现有模糊记忆
  const touchedExistingFuzzyIds = new Set<string>();
  for (const [fuzzyId, addedIds] of absorbAdditions) {
    const fuzzy = activeFuzzies.find(f => f.id === fuzzyId);
    if (!fuzzy) continue;
    touchedExistingFuzzyIds.add(fuzzyId);
    const existingIds = fuzzyExistingMemberIds.get(fuzzyId) ?? [];
    const combinedIds = [...new Set([...existingIds, ...addedIds])];
    const memberRecords = combinedIds
      .map(id => candidateById.get(id) ?? memory.get(id, { trackUsage: false }))
      .filter((item): item is MemoryRecord => Boolean(item && item.status === 'active'));
    const synth = await synthesizeCluster(memberRecords, fuzzy.topic);
    if (synth.acceptedMembers.length < minClusterSize) continue;
    const acceptedIds = synth.acceptedMembers.map(m => m.id);
    const acceptedAdded = addedIds.filter(id => acceptedIds.includes(id));
    if (!acceptedAdded.length) continue;

    usedModes.add(synth.synthesisMode);
    for (const id of acceptedAdded) {
      foldedMemberParentCounts.set(id, (foldedMemberParentCounts.get(id) ?? 0) + 1);
    }

    if (!dryRun) {
      await memory.put({
        id: fuzzy.id,
        content: synth.content,
        type: 'fuzzy_summary',
        scene: fuzzy.scene || synth.topic,
        session: fuzzy.session,
        priority: Math.max(fuzzy.priority, ...synth.acceptedMembers.map(m => Math.min(80, m.priority))),
        status: 'active',
        tier: 'fuzzy',
        recordKind: 'fuzzy',
        topic: synth.topic,
        tags: synth.tags,
        synthesisMode: synth.synthesisMode,
        exactValues: synth.exactValues,
        sourceMessageIds: [...new Set([...fuzzy.sourceMessageIds, ...synth.acceptedMembers.flatMap(m => m.sourceMessageIds)])].slice(0, 100),
      });
      memory.linkFuzzyMembers(fuzzy.id, acceptedAdded, { foldMembers: true, now: nowIso });
      memory.upsertCluster({
        id: slugify(synth.topic) || fuzzy.id,
        name: synth.topic,
        keywords: synth.tags,
        now: nowIso,
      });
      if (options.telemetryRoot) {
        for (const memberId of acceptedAdded) {
          recordLineageEdge(options.telemetryRoot, {
            fromId: fuzzy.id,
            fromKind: 'memory',
            toId: memberId,
            toKind: 'memory',
            relation: 'consolidates',
            scope,
            rationale: `Absorbed into fuzzy memory (${synth.synthesisMode})`,
            now: nowIso,
          });
        }
      }
    }

    actions.push({
      action: 'absorb',
      fuzzyId: fuzzy.id,
      topic: synth.topic,
      tags: synth.tags,
      synthesisMode: synth.synthesisMode,
      memberIds: acceptedIds,
      addedMemberIds: acceptedAdded,
      summaryPreview: clipSentence(synth.content, 160),
      ...(synth.fallbackReason ? { fallbackReason: synth.fallbackReason } : {}),
    });
  }

  // 7b. 创建新的模糊记忆
  for (const memberIds of qualifiedNewClusters) {
    const memberRecords = [...new Set(memberIds)]
      .map(id => candidateById.get(id))
      .filter((item): item is MemoryRecord => Boolean(item));
    if (memberRecords.length < minClusterSize) continue;
    const synth = await synthesizeCluster(memberRecords);
    if (synth.acceptedMembers.length < minClusterSize) continue;
    const acceptedIds = synth.acceptedMembers.map(m => m.id);
    const fuzzyId = stableFuzzyId(synth.topic, acceptedIds);

    usedModes.add(synth.synthesisMode);
    for (const id of acceptedIds) {
      foldedMemberParentCounts.set(id, (foldedMemberParentCounts.get(id) ?? 0) + 1);
    }

    if (!dryRun) {
      await memory.put({
        id: fuzzyId,
        content: synth.content,
        type: 'fuzzy_summary',
        scene: synth.topic,
        session: synth.acceptedMembers[0]?.session ?? '',
        priority: Math.max(...synth.acceptedMembers.map(m => Math.min(80, m.priority))),
        status: 'active',
        tier: 'fuzzy',
        recordKind: 'fuzzy',
        topic: synth.topic,
        tags: synth.tags,
        synthesisMode: synth.synthesisMode,
        exactValues: synth.exactValues,
        sourceMessageIds: [...new Set(synth.acceptedMembers.flatMap(m => m.sourceMessageIds))].slice(0, 100),
      });
      memory.linkFuzzyMembers(fuzzyId, acceptedIds, { foldMembers: true, now: nowIso });
      memory.upsertCluster({
        id: slugify(synth.topic) || fuzzyId,
        name: synth.topic,
        keywords: synth.tags,
        now: nowIso,
      });
      if (options.telemetryRoot) {
        for (const memberId of acceptedIds) {
          recordLineageEdge(options.telemetryRoot, {
            fromId: fuzzyId,
            fromKind: 'memory',
            toId: memberId,
            toKind: 'memory',
            relation: 'consolidates',
            scope,
            rationale: `Consolidated into fuzzy memory (${synth.synthesisMode})`,
            now: nowIso,
          });
        }
      }
    }

    actions.push({
      action: 'create',
      fuzzyId,
      topic: synth.topic,
      tags: synth.tags,
      synthesisMode: synth.synthesisMode,
      memberIds: acceptedIds,
      addedMemberIds: acceptedIds,
      summaryPreview: clipSentence(synth.content, 160),
      ...(synth.fallbackReason ? { fallbackReason: synth.fallbackReason } : {}),
    });
  }

  // 7c. LLM 精炼升级既有的 extractive 模糊记忆
  const shouldUpgrade = canUseLlm && options.upgradeExtractiveWithLlm !== false;
  if (shouldUpgrade) {
    for (const fuzzy of activeFuzzies) {
      if (touchedExistingFuzzyIds.has(fuzzy.id)) continue;
      if (fuzzy.synthesisMode === 'llm') continue;
      const members = memory.getFuzzyMembers(fuzzy.id, { state: 'folded', includeRecords: true })
        .map(item => item.member)
        .filter((item): item is MemoryRecord => Boolean(item && item.status === 'active'));
      if (members.length < minClusterSize) continue;
      const synth = await synthesizeCluster(members, fuzzy.topic);
      if (synth.synthesisMode !== 'llm' || synth.acceptedMembers.length < minClusterSize) continue;
      usedModes.add('llm');
      if (!dryRun) {
        await memory.put({
          id: fuzzy.id,
          content: synth.content,
          type: 'fuzzy_summary',
          scene: fuzzy.scene || synth.topic,
          session: fuzzy.session,
          priority: fuzzy.priority,
          status: 'active',
          tier: 'fuzzy',
          recordKind: 'fuzzy',
          topic: synth.topic,
          tags: synth.tags,
          synthesisMode: 'llm',
          exactValues: synth.exactValues,
          sourceMessageIds: fuzzy.sourceMessageIds,
        });
        memory.upsertCluster({
          id: slugify(synth.topic) || fuzzy.id,
          name: synth.topic,
          keywords: synth.tags,
          now: nowIso,
        });
      }
      actions.push({
        action: 'upgrade_llm',
        fuzzyId: fuzzy.id,
        topic: synth.topic,
        tags: synth.tags,
        synthesisMode: 'llm',
        memberIds: synth.acceptedMembers.map(m => m.id),
        addedMemberIds: [],
        summaryPreview: clipSentence(synth.content, 160),
      });
    }
  }

  const effectiveMode: MemorySynthesisMode | 'mixed' = usedModes.size > 1
    ? 'mixed'
    : usedModes.has('llm')
      ? 'llm'
      : 'extractive';

  const multiAssignedMembers = [...foldedMemberParentCounts.values()].filter(count => count > 1).length;

  return {
    schema_version: 'evolve-memory-consolidate/1.0',
    mode,
    effective_mode: effectiveMode,
    dry_run: dryRun,
    generated_at: nowIso,
    summary: {
      scanned_atomic: allActiveAtomics.length,
      classified_updated: classifiedUpdated,
      demoted_to_warm: demotedIds.length,
      fold_candidates: foldCandidates.length,
      skipped_conflicts: skippedConflictIds.length,
      fuzzy_created: actions.filter(a => a.action === 'create').length,
      fuzzy_updated: actions.filter(a => a.action === 'absorb').length,
      fuzzy_upgraded_llm: actions.filter(a => a.action === 'upgrade_llm').length,
      members_folded: foldedMemberParentCounts.size,
      multi_assigned_members: multiAssignedMembers,
    },
    actions,
    demoted_ids: demotedIds,
    skipped_conflict_ids: skippedConflictIds,
    llm_conflicts_detected: llmConflictsDetected,
  };
}

const lastAutoConsolidateAt = new Map<string, number>();

/**
 * 轻量自动触发入口：当活跃原子记忆数达到阈值且超过节流间隔时，自动以非 LLM 模式执行降温与模糊记忆聚合。
 */
export async function maybeAutoConsolidate(
  memory: MemoryStore,
  options: AutoConsolidateOptions = {},
): Promise<AutoConsolidateResult> {
  if (process.env.EVOLVE_AUTO_CONSOLIDATE === '0' || process.env.EVOLVE_AUTO_CONSOLIDATE === 'false') {
    return { triggered: false, reason: 'disabled_by_env' };
  }
  const nowMs = options.nowMs ?? Date.now();
  const minIntervalMs = options.minIntervalMs ?? 5 * 60_000;
  const throttleKey = options.throttleKey ?? options.telemetryRoot ?? 'default';
  const lastRun = lastAutoConsolidateAt.get(throttleKey) ?? 0;
  if (minIntervalMs > 0 && nowMs - lastRun < minIntervalMs) {
    return { triggered: false, reason: 'throttled' };
  }
  const envThreshold = Number(process.env.EVOLVE_AUTO_CONSOLIDATE_THRESHOLD);
  const threshold = options.autoThreshold ?? (Number.isFinite(envThreshold) && envThreshold > 0 ? envThreshold : 20);
  const topAtomics = memory.list({ status: 'active', tier: 'top', recordKind: 'atomic', limit: threshold + 1 }).results;
  if (topAtomics.length < threshold) {
    return { triggered: false, reason: 'below_threshold' };
  }
  lastAutoConsolidateAt.set(throttleKey, nowMs);
  const report = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: options.minClusterSize ?? 3,
    telemetryRoot: options.telemetryRoot,
    scope: options.scope,
    nowMs,
  });
  return { triggered: true, report };
}

export function renderConsolidateCompact(report: ConsolidateMemoriesReport): string {
  const s = report.summary;
  const lines = [
    `kb consolidate | mode: ${report.mode} (${report.effective_mode})${report.dry_run ? ' [DRY-RUN]' : ''} | scanned: ${s.scanned_atomic}, classified: ${s.classified_updated}, demoted_warm: ${s.demoted_to_warm}`,
    `fuzzy: +${s.fuzzy_created} created, ${s.fuzzy_updated} absorbed, ${s.fuzzy_upgraded_llm} llm-upgraded | folded: ${s.members_folded} (multi-parent: ${s.multi_assigned_members}) | skipped_conflicts: ${s.skipped_conflicts}`,
  ];
  if (!report.actions.length) {
    lines.push('(no fuzzy consolidation actions)');
  } else {
    for (const item of report.actions) {
      lines.push(`- [${item.action}] ${item.fuzzyId} (${item.synthesisMode}) | topic: ${item.topic} | members: ${item.memberIds.length} (+${item.addedMemberIds.length})`);
      lines.push(`    ${item.summaryPreview}`);
    }
  }
  return lines.join('\n') + '\n';
}
