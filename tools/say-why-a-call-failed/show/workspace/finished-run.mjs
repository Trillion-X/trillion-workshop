// A completed Workshop run can carry a failed operation even when its transport succeeded.
import failureWords from './failure-words.json' with { type: 'json' };

export function finishedRun(ran) {
  if (ran.exit_code !== 0) {
    // Nested tool refusals arrive inside a completed run, even over HTTP 200.
    // Keep the receipt for diagnostics and let the shared failed state decide retries.
    const message = typeof ran.error === 'string' ? ran.error.trim() : '';
    let detail;
    if (message?.startsWith('{')) {
      try { detail = JSON.parse(message); } catch { /* ordinary tool text */ }
    }
    if (detail?.outcome === 'not_started' &&
        (detail.code === 'current_workspace_rights_refused' || detail.code === 'tools_tool_capability_not_granted')) {
      throw Object.assign(new Error(failureWords.operation_unavailable), { ran, code: detail.code, status: 403 });
    }
    if (detail?.outcome === 'unknown') {
      throw Object.assign(new Error(failureWords.outcome_unknown), { ran, code: detail.code, outcome: detail.outcome });
    }
    // The refusal's code stays on the error as `refused.code`, as api.ts readJson keeps it for a door refusal, so the
    // failed state reads one field whichever road the run came by.
    throw Object.assign(new Error(message || failureWords.refused), { ran, ...(typeof detail?.code === 'string' ? { refused: { code: detail.code } } : {}) });
  }
  return ran;
}

// Unknown is neither a refusal nor an invitation to issue a new operation.
export function readRecovery(error) {
  if (error?.outcome === 'unknown') return {};
  const status = error?.status;
  const settled = typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
  return {
    kept: failureWords.read_kept,
    ...(settled ? {} : { again: { label: failureWords.retrying, after: failureWords.retry_after_ms } }),
  };
}
