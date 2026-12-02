import { isInsidePath } from '../../add-a-tool-to-a-project/read-data/registry.ts';

export type ReviewedGitHubPolicy = { project: string; tool: string; reviewer_ids: number[] };
export type ApprovedPaths = { tool: string; projection_base: string; paths: string[]; project_commit: string; branch: string };
const COMMIT = /^[a-f0-9]{40}$/;
const TOOL = /^[a-z0-9][a-z0-9-]*$/;
const GITHUB_PROJECT = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

function jsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

export function githubReviewedSelection(fact: unknown, policy: ReviewedGitHubPolicy | undefined): ApprovedPaths | null {
  if (fact === null || typeof fact !== 'object' || Array.isArray(fact) || !policy || typeof policy.project !== 'string'
    || !GITHUB_PROJECT.test(policy.project) || typeof policy.tool !== 'string' || !TOOL.test(policy.tool)
    || !Array.isArray(policy.reviewer_ids)) return null;
  const event = fact as Record<string, unknown>;
  if (event.where !== 'github:pull-request-reviews' || event.place !== policy.project || event.change !== 'changed') return null;
  const after = jsonObject(event.after);
  if (!after) return null;
  const { project_id, head_id, base_id, reviewer, head_commit, reviewed_commit, base_branch, head_branch, tool, projection_base, paths } = after;
  if (typeof reviewer !== 'number' || !Number.isSafeInteger(reviewer) || reviewer < 1 || !policy.reviewer_ids.includes(reviewer)
    || typeof project_id !== 'number' || !Number.isSafeInteger(project_id) || project_id < 1 || project_id !== head_id || project_id !== base_id
    || base_branch !== 'main' || typeof head_branch !== 'string' || !head_branch || head_branch === base_branch
    || typeof reviewed_commit !== 'string' || !COMMIT.test(reviewed_commit) || reviewed_commit !== head_commit) return null;
  if (typeof tool !== 'string' || tool !== policy.tool || typeof projection_base !== 'string' || !COMMIT.test(projection_base)
    || !Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length
    || !paths.every(path => isInsidePath(path) && !/[\0\r\n]/u.test(path))) return null;
  return { tool, projection_base, paths, project_commit: reviewed_commit, branch: head_branch };
}
