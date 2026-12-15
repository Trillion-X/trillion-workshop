import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RETRY_SECONDS } from '../src/agent-delivery.mjs';

const safeId = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error('Invalid event ID.');
  return value;
};

// A 202 from the receiver means the signed event is on disk, not that its work is finished.
export function receiverInbox(folder, { now = () => new Date(), retrySeconds = RETRY_SECONDS } = {}) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const pathOf = id => join(folder, `${safeId(id)}.json`);
  const read = id => {
    try {
      const entry = JSON.parse(readFileSync(pathOf(id), 'utf8'));
      if (typeof entry?.event?.type !== 'string' || (entry.event.event_id !== undefined && entry.event.event_id !== id)
          || !['pending', 'done', 'failed', 'refused'].includes(entry.state)
          || !Number.isSafeInteger(entry.attempts ?? 0) || entry.attempts < 0
          || ('executing' in entry && typeof entry.executing !== 'boolean')
          || ('confirmation' in entry && (entry.event.type !== 'handoff.created'
            || typeof entry.confirmation?.taken_at !== 'string' || !entry.confirmation.taken_at
            || !Number.isSafeInteger(entry.confirmation.generation) || entry.confirmation.generation < 0
            || !/^1f:[a-f0-9]{64}$/.test(entry.confirmation.identity)))
          || (entry.next_at != null && !Number.isFinite(Date.parse(entry.next_at)))) throw new Error('Invalid event receipt.');
      return entry;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const save = (id, value) => {
    const path = pathOf(id);
    const part = `${path}.part`;
    writeFileSync(part, JSON.stringify(value), { mode: 0o600 });
    renameSync(part, path);
    return value;
  };
  const due = entry => entry?.state === 'pending' && (!entry.next_at || Date.parse(entry.next_at) <= now().getTime());
  return {
    due(id) { const entry = read(id); return due(entry) ? entry : null; },
    executing(id) {
      const entry = read(id);
      if (entry?.state !== 'pending' || entry.executing || entry.confirmation) throw new Error('No command ready to start.');
      save(id, { ...entry, executing: true });
    },
    // A successful command must never run again because its finish reply was lost.
    // A server-bound pending result is retained privately only until confirmation.
    confirming(id, confirmation) {
      const entry = read(id);
      if (entry?.state !== 'pending') throw new Error('No pending delivery to confirm.');
      return save(id, { ...entry, executing: false, confirmation, next_at: null });
    },
    accept(id, event) {
      const previous = read(id);
      if (previous) return previous;
      const entry = { event, state: 'pending' };
      save(id, entry);
      return entry;
    },
    // Count the attempt before invoking a command, so killing the receiver cannot reset its budget or backoff.
    // The existing presence pass calls begin; receiving the same event or restarting does not bypass next_at.
    begin(id) {
      const entry = read(id);
      if (!due(entry) || entry.confirmation) return null;
      if (entry.executing) return save(id, { ...entry, state: 'failed', next_at: null,
        last_error: 'Interrupted during a command. Check its effects before attempting recovery.' });
      const attempts = entry.attempts ?? 0;
      if (attempts >= retrySeconds.length + 1) return save(id, { ...entry, state: 'failed', next_at: null,
        last_error: entry.last_error ?? 'The receiver stopped during its last allowed attempt.' });
      const at = now();
      const wait = retrySeconds[Math.min(attempts, retrySeconds.length - 1)] ?? 0;
      return save(id, { ...entry, attempts: attempts + 1, last_attempt_at: at.toISOString(),
        next_at: new Date(at.getTime() + wait * 1000).toISOString() });
    },
    failed(id, reason, { exited = false } = {}) {
      const entry = read(id);
      if (!entry || entry.state !== 'pending' || entry.confirmation) return entry;
      if (entry.executing && !exited) return save(id, { ...entry, state: 'failed', next_at: null, last_error: reason });
      if (entry.executing) entry.executing = false;
      return save(id, { ...entry, last_error: reason,
        ...((entry.attempts ?? 0) > retrySeconds.length ? { state: 'failed', next_at: null } : {}) });
    },
    done(id) {
      const entry = read(id);
      if (!entry) return;
      if (entry.confirmation) delete entry.confirmation.pending;
      save(id, { ...entry, state: 'done', next_at: null });
    },
    // An event this receiver can never act on (work for another chat, a check addressed elsewhere) is settled with its
    // reason and never replayed: replaying it only reads the account again and again for nothing.
    refused(id, reason) { const entry = read(id); if (entry) save(id, { ...entry, state: 'refused', next_at: null, reason }); },
    woke(id, wake) { const entry = read(id); if (entry) save(id, { ...entry, wake }); },
    pending() {
      return readdirSync(folder).filter(name => /^[A-Za-z0-9_-]{1,200}\.json$/.test(name))
        .map(name => {
          const id = name.slice(0, -5);
          try { return [id, read(id)]; }
          catch { console.error('Unreadable event receipt:', id); return [id, null]; }
        })
        .filter(([, entry]) => due(entry));
    },
    read,
  };
}
