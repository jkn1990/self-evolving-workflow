import { lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RM_RETRY_OPTIONS, stripBom, writeJsonAtomic } from '../common.js';
import {
  isPathTracked,
  listTrackedFilesUnder,
  listTrackedFilesUnderStrict,
  readWorktreeStateFast,
  toPosix,
  tryRunGit,
  type WorktreeLinkState,
} from './link-git.js';
import type { LinkHost, SkillLinkEntry } from './links.js';

interface SkillsManifestDocument {
  entries?: unknown[];
  [key: string]: unknown;
}

export interface ManifestMutationContext {
  root: string;
  worktreeState: WorktreeLinkState;
  nextExcludes: Set<string>;
  getOtherWorktrees: () => readonly string[];
  entries: SkillLinkEntry[];
  warnings: string[];
  appliedHosts: Set<LinkHost>;
  removedHosts: Set<LinkHost>;
  markExcludesDirty: () => void;
  markStateDirty: () => void;
}

export function normalizeManifestPath(raw: string): string {
  const posix = toPosix(raw.trim()).replace(/^\.\//, '').replace(/\/+$/, '');
  return posix || '.';
}

function parseSkillsManifest(
  filePath: string,
): { ok: true; doc: SkillsManifestDocument } | { ok: false; reason: string } {
  try {
    const raw = stripBom(readFileSync(filePath, 'utf8'));
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'Skills manifest must be a JSON object' };
    }
    const doc = parsed as SkillsManifestDocument;
    if (doc.entries !== undefined && !Array.isArray(doc.entries)) {
      return { ok: false, reason: 'Skills manifest "entries" field must be an array' };
    }
    return { ok: true, doc };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `Invalid JSON in skills manifest: ${message}` };
  }
}

function entryMatchesTargetPath(entry: unknown, targetPath: string): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const candidate = (entry as { path?: unknown }).path;
  return typeof candidate === 'string' && normalizeManifestPath(candidate) === targetPath;
}

function isPlainManagedEntry(entry: unknown, targetPath: string): boolean {
  return entryMatchesTargetPath(entry, targetPath)
    && Object.keys(entry as Record<string, unknown>).length === 1;
}

function hasMatchingEntry(entries: readonly unknown[], targetPath: string): boolean {
  return entries.some(item => entryMatchesTargetPath(item, targetPath));
}

function otherWorktreeHasUntrackedCustomManifest(
  otherWorktrees: readonly string[],
  manifestRel: string,
): boolean {
  for (const wtRoot of otherWorktrees) {
    const manifestAbs = join(wtRoot, manifestRel);
    const info = lstatSync(manifestAbs, { throwIfNoEntry: false });
    if (!info) continue;
    const wtState = readWorktreeStateFast(wtRoot);
    if (wtState.manifests[manifestRel]?.created_file) continue;
    const trackedRaw = tryRunGit(wtRoot, ['ls-files', '--', manifestRel]);
    if (trackedRaw !== null) {
      const trackedSet = new Set(trackedRaw.split(/\r?\n/).map(line => toPosix(line.trim())).filter(Boolean));
      if (isPathTracked(trackedSet, manifestRel)) continue;
    }
    return true;
  }
  return false;
}

function syncManagedManifestExclude(
  ctx: ManifestMutationContext,
  manifestRel: string,
  manifestExclude: string,
  isOwnedCreatedFile: boolean,
): void {
  if (isOwnedCreatedFile) {
    if (otherWorktreeHasUntrackedCustomManifest(ctx.getOtherWorktrees(), manifestRel)) {
      if (ctx.nextExcludes.delete(manifestExclude)) {
        ctx.markExcludesDirty();
      }
      ctx.warnings.push(
        `Omitted ${manifestExclude} from shared .git/info/exclude because another worktree has an untracked custom ${manifestRel}.`,
      );
      return;
    }
    ctx.nextExcludes.add(manifestExclude);
    ctx.markExcludesDirty();
    return;
  }

  if (ctx.nextExcludes.delete(manifestExclude)) {
    ctx.markExcludesDirty();
    ctx.warnings.push(
      `Removed ${manifestExclude} from shared .git/info/exclude to avoid hiding this worktree's untracked custom ${manifestRel}.`,
    );
  }
}

/**
 * 为支持声明式 `skills.json` 的宿主（如 Antigravity / AGY）维护 `.agents/skills.json`，
 * 使宿主直接扫描 `.evolve/skills` 下的真实目录，避免 Windows/Go 遍历子目录 Junction/Symlink 时被跳过。
 */
export function applyHostSkillsManifest(
  ctx: ManifestMutationContext,
  host: LinkHost,
  manifestRel: string,
  sourceRel: string,
  deleteExcludeIfUnused: (pattern: string) => void,
): void {
  const targetPath = normalizeManifestPath(sourceRel);
  const manifestAbs = join(ctx.root, manifestRel);
  const manifestExclude = `/${toPosix(manifestRel)}`;
  const tracked = isPathTracked(listTrackedFilesUnderStrict(ctx.root, manifestRel), manifestRel);

  if (tracked) {
    if (ctx.worktreeState.manifests[manifestRel]) {
      delete ctx.worktreeState.manifests[manifestRel];
      ctx.markStateDirty();
    }
    deleteExcludeIfUnused(manifestExclude);
    ctx.markExcludesDirty();

    const info = lstatSync(manifestAbs, { throwIfNoEntry: false });
    if (info && !info.isSymbolicLink() && info.isFile()) {
      const parsed = parseSkillsManifest(manifestAbs);
      if (parsed.ok && hasMatchingEntry(parsed.doc.entries ?? [], targetPath)) {
        ctx.appliedHosts.add(host);
        ctx.entries.push({
          host,
          kind: 'skills',
          link_path: manifestRel,
          target_path: targetPath,
          status: 'kept',
          link_type: 'manifest',
          detail: 'Already declared in Git-tracked skills manifest',
        });
        return;
      }
    }
    const detail = `Git-tracked ${manifestRel} does not include "${targetPath}"; add { "path": "${targetPath}" } manually for Antigravity (AGY) skill discovery.`;
    ctx.warnings.push(detail);
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'conflict',
      link_type: 'manifest',
      detail,
    });
    return;
  }

  const info = lstatSync(manifestAbs, { throwIfNoEntry: false });
  if (info && (info.isSymbolicLink() || !info.isFile())) {
    const detail = `Non-regular file exists at ${manifestRel}; left untouched`;
    ctx.warnings.push(detail);
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'conflict',
      link_type: 'manifest',
      detail,
    });
    return;
  }

  const existingRecord = ctx.worktreeState.manifests[manifestRel];
  if (!info) {
    mkdirSync(dirname(manifestAbs), { recursive: true });
    writeJsonAtomic(manifestAbs, { entries: [{ path: targetPath }] });
    ctx.worktreeState.manifests[manifestRel] = {
      path: targetPath,
      host,
      created_file: true,
      created_at: new Date().toISOString(),
    };
    ctx.markStateDirty();
    syncManagedManifestExclude(ctx, manifestRel, manifestExclude, true);
    ctx.appliedHosts.add(host);
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'linked',
      link_type: 'manifest',
    });
    return;
  }

  const parsed = parseSkillsManifest(manifestAbs);
  if (!parsed.ok) {
    ctx.warnings.push(`${manifestRel}: ${parsed.reason}; left untouched.`);
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'conflict',
      link_type: 'manifest',
      detail: parsed.reason,
    });
    return;
  }

  let entries = Array.isArray(parsed.doc.entries) ? [...parsed.doc.entries] : [];
  let migratedOld = false;
  const recordTargetChanged = Boolean(existingRecord && normalizeManifestPath(existingRecord.path) !== targetPath);
  if (recordTargetChanged && existingRecord) {
    const oldTarget = normalizeManifestPath(existingRecord.path);
    const filtered = entries.filter(item => !isPlainManagedEntry(item, oldTarget));
    if (filtered.length !== entries.length) {
      entries = filtered;
      migratedOld = true;
    }
  }

  const alreadyHasTarget = hasMatchingEntry(entries, targetPath);
  if (!alreadyHasTarget) {
    entries.push({ path: targetPath });
    writeJsonAtomic(manifestAbs, { ...parsed.doc, entries });
    const createdFile = existingRecord?.created_file ?? false;
    ctx.worktreeState.manifests[manifestRel] = {
      path: targetPath,
      host,
      created_file: createdFile,
      created_at: existingRecord?.created_at ?? new Date().toISOString(),
    };
    ctx.markStateDirty();
    syncManagedManifestExclude(ctx, manifestRel, manifestExclude, createdFile);
    ctx.appliedHosts.add(host);
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'linked',
      link_type: 'manifest',
    });
    return;
  }

  if (recordTargetChanged) {
    if (migratedOld) {
      writeJsonAtomic(manifestAbs, { ...parsed.doc, entries });
    }
    delete ctx.worktreeState.manifests[manifestRel];
    ctx.markStateDirty();
    deleteExcludeIfUnused(manifestExclude);
    ctx.markExcludesDirty();
    syncManagedManifestExclude(ctx, manifestRel, manifestExclude, false);
  } else {
    syncManagedManifestExclude(ctx, manifestRel, manifestExclude, Boolean(existingRecord?.created_file));
  }

  ctx.appliedHosts.add(host);
  ctx.entries.push({
    host,
    kind: 'skills',
    link_path: manifestRel,
    target_path: targetPath,
    status: 'kept',
    link_type: 'manifest',
  });
}

export function statusHostSkillsManifest(
  ctx: ManifestMutationContext,
  host: LinkHost,
  manifestRel: string,
  targetDirRel: string,
): void {
  const targetPath = normalizeManifestPath(targetDirRel);
  const manifestAbs = join(ctx.root, manifestRel);
  const info = lstatSync(manifestAbs, { throwIfNoEntry: false });
  if (!info) {
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'missing',
      link_type: 'manifest',
    });
    return;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'conflict',
      link_type: 'manifest',
      detail: 'Non-regular file exists at skills manifest path',
    });
    return;
  }
  const parsed = parseSkillsManifest(manifestAbs);
  if (!parsed.ok) {
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'conflict',
      link_type: 'manifest',
      detail: parsed.reason,
    });
    return;
  }
  if (hasMatchingEntry(parsed.doc.entries ?? [], targetPath)) {
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: targetPath,
      status: 'linked',
      link_type: 'manifest',
    });
    return;
  }
  const tracked = isPathTracked(listTrackedFilesUnder(ctx.root, manifestRel), manifestRel);
  ctx.entries.push({
    host,
    kind: 'skills',
    link_path: manifestRel,
    target_path: targetPath,
    status: tracked ? 'conflict' : 'missing',
    link_type: 'manifest',
    detail: tracked
      ? `Git-tracked ${manifestRel} does not include "${targetPath}"`
      : `${manifestRel} does not include "${targetPath}"; run \`evolve skill link --host ${host}\``,
  });
}

export function removeHostSkillsManifest(
  ctx: ManifestMutationContext,
  host: LinkHost,
  manifestRel: string,
  deleteExcludeIfUnused: (pattern: string) => void,
  emitRemoved = true,
): void {
  const manifestAbs = join(ctx.root, manifestRel);
  const manifestExclude = `/${toPosix(manifestRel)}`;
  const recorded = ctx.worktreeState.manifests[manifestRel];
  const tracked = isPathTracked(listTrackedFilesUnderStrict(ctx.root, manifestRel), manifestRel);

  if (tracked) {
    if (recorded) {
      delete ctx.worktreeState.manifests[manifestRel];
      ctx.markStateDirty();
    }
    deleteExcludeIfUnused(manifestExclude);
    ctx.markExcludesDirty();
    return;
  }

  const info = lstatSync(manifestAbs, { throwIfNoEntry: false });
  if (!info) {
    if (recorded) {
      delete ctx.worktreeState.manifests[manifestRel];
      ctx.markStateDirty();
    }
    deleteExcludeIfUnused(manifestExclude);
    ctx.markExcludesDirty();
    return;
  }

  if (!recorded) return;

  if (info.isSymbolicLink() || !info.isFile()) {
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: normalizeManifestPath(recorded.path),
      status: 'conflict',
      link_type: 'manifest',
      detail: 'Non-regular file exists at managed skills manifest path; left untouched',
    });
    return;
  }

  const parsed = parseSkillsManifest(manifestAbs);
  if (!parsed.ok) {
    ctx.entries.push({
      host,
      kind: 'skills',
      link_path: manifestRel,
      target_path: normalizeManifestPath(recorded.path),
      status: 'conflict',
      link_type: 'manifest',
      detail: `${parsed.reason}; left untouched`,
    });
    return;
  }

  const managedTarget = normalizeManifestPath(recorded.path);
  const entries = Array.isArray(parsed.doc.entries) ? parsed.doc.entries : [];
  const remaining = entries.filter(item => !isPlainManagedEntry(item, managedTarget));
  const removedAny = remaining.length !== entries.length;
  const extraTopLevelKeys = Object.keys(parsed.doc).filter(key => key !== 'entries');

  if (recorded.created_file && remaining.length === 0 && extraTopLevelKeys.length === 0) {
    rmSync(manifestAbs, { force: true, ...RM_RETRY_OPTIONS });
    delete ctx.worktreeState.manifests[manifestRel];
    ctx.markStateDirty();
    deleteExcludeIfUnused(manifestExclude);
    ctx.markExcludesDirty();
    ctx.removedHosts.add(host);
    if (emitRemoved) {
      ctx.entries.push({
        host,
        kind: 'skills',
        link_path: manifestRel,
        target_path: managedTarget,
        status: 'removed',
        link_type: 'manifest',
      });
    }
    return;
  }

  if (removedAny) {
    writeJsonAtomic(manifestAbs, { ...parsed.doc, entries: remaining });
  }
  delete ctx.worktreeState.manifests[manifestRel];
  ctx.markStateDirty();
  if (removedAny) {
    ctx.removedHosts.add(host);
    if (emitRemoved) {
      ctx.entries.push({
        host,
        kind: 'skills',
        link_path: manifestRel,
        target_path: managedTarget,
        status: 'removed',
        link_type: 'manifest',
      });
    }
  }
  deleteExcludeIfUnused(manifestExclude);
  ctx.markExcludesDirty();
}

export function hasManagedManifestInWorktree(root: string, manifestRel: string): boolean {
  const manifestAbs = join(root, manifestRel);
  const info = lstatSync(manifestAbs, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isFile()) return false;
  const wtState = readWorktreeStateFast(root);
  return Boolean(wtState.manifests[manifestRel]);
}

export function otherWorktreeUsesManifestExclude(otherWorktrees: readonly string[], manifestRel: string): boolean {
  for (const wtRoot of otherWorktrees) {
    const manifestAbs = join(wtRoot, manifestRel);
    const info = lstatSync(manifestAbs, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    const wtState = readWorktreeStateFast(wtRoot);
    if (wtState.manifests[manifestRel]?.created_file) return true;
  }
  return false;
}
