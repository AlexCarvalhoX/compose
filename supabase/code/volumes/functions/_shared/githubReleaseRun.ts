// Fonte única para localizar a montagem certa no GitHub Actions (Regra 41).
// Nunca aceita "a montagem mais recente" sem conferir que foi criada após o envio.

export const RUN_CLOCK_SKEW_MS = 30_000;
export const HISTORY_MATCH_WINDOW_MS = 15 * 60_000;

export interface GitHubWorkflowRun {
  id: number | string;
  html_url: string;
  created_at: string;
  status?: string | null;
  conclusion?: string | null;
}

export interface PickRunOptions {
  maxAgeAfterMs?: number;
  excludeRunIds?: Set<string>;
}

export function workflowRunsUrl(repoSlug: string, workflowFile: string): string {
  return `https://github.com/${repoSlug}/actions/workflows/${workflowFile}`;
}

export function pickRunAfterDispatch(
  runs: GitHubWorkflowRun[],
  dispatchedAt: string,
  opts: PickRunOptions = {},
): GitHubWorkflowRun | null {
  const dispatchMs = Date.parse(dispatchedAt);
  if (Number.isNaN(dispatchMs) || !Array.isArray(runs) || runs.length === 0) return null;

  const minMs = dispatchMs - RUN_CLOCK_SKEW_MS;
  const maxMs = typeof opts.maxAgeAfterMs === 'number' ? dispatchMs + opts.maxAgeAfterMs : Infinity;
  const exclude = opts.excludeRunIds;

  const eligible = runs.filter((run) => {
    if (!run || !run.html_url || !run.created_at) return false;
    if (exclude && exclude.has(String(run.id))) return false;
    const runMs = Date.parse(run.created_at);
    if (Number.isNaN(runMs)) return false;
    return runMs >= minMs && runMs <= maxMs;
  });

  if (eligible.length === 0) return null;

  // Escolhe a execução criada mais próxima do horário de envio.
  eligible.sort((a, b) => {
    const da = Math.abs(Date.parse(a.created_at) - dispatchMs);
    const db = Math.abs(Date.parse(b.created_at) - dispatchMs);
    return da - db;
  });
  return eligible[0];
}

export function mapGitHubRunToReleaseStatus(
  run: Pick<GitHubWorkflowRun, 'status' | 'conclusion'>,
): 'dispatched' | 'published' | 'failed' {
  if (run.status === 'completed') {
    if (run.conclusion === 'success') return 'published';
    return 'failed';
  }
  return 'dispatched';
}

export async function findLatestRun(
  githubApi: (path: string, init?: RequestInit) => Promise<Response>,
  repoSlug: string,
  workflowFile: string,
  dispatchedAt: string,
  opts: PickRunOptions = {},
): Promise<GitHubWorkflowRun | null> {
  const runsRes = await githubApi(
    `/repos/${repoSlug}/actions/workflows/${workflowFile}/runs?event=workflow_dispatch&per_page=10`,
  );
  if (!runsRes.ok) {
    await runsRes.body?.cancel().catch(() => {});
    return null;
  }
  const payload = await runsRes.json();
  const list: GitHubWorkflowRun[] = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
  return pickRunAfterDispatch(list, dispatchedAt, opts);
}