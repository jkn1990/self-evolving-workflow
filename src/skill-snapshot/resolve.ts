import { InputError } from '../common.js';
import { captureSkillInputs, publishSkillSnapshot } from './build.js';
import { rawGit } from './store.js';

export function resolveBindingCommit(root: string, skillRoots: readonly string[]): string {
  const mode = process.env.EVOLVE_SKILL_SNAPSHOT_MODE ?? 'auto';
  if (!['head', 'auto', 'snapshot'].includes(mode)) throw new InputError('Invalid EVOLVE_SKILL_SNAPSHOT_MODE: ' + mode);
  if (mode === 'head') return rawGit(root, ['rev-parse', 'HEAD^{commit}']).toString().trim();
  const capture = captureSkillInputs(root, skillRoots);
  if (mode === 'auto' && capture.unchanged) return capture.head;
  return publishSkillSnapshot(root, capture);
}
