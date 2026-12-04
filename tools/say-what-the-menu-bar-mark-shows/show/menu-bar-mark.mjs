// The menu mark is a pure projection of records already read by its caller.
// This browser entry has no storage, network, process or clock dependency.
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const round2 = value => Math.round(value * 100) / 100;

export function sayWhatTheMenuBarMarkShows(input) {
  if (!object(input)) throw new Error('Send one JSON object: { records, unread_count, next? }.');
  if (!Array.isArray(input.records) || !input.records.every(record => object(record) && typeof record.title === 'string'
    && typeof record.kind === 'string' && typeof record.running === 'boolean' && Number.isFinite(record.updatedAt))) {
    throw new Error('records is a list of { title, kind, running, updatedAt (a number), progress? }.');
  }
  if (!Number.isInteger(input.unread_count) || input.unread_count < 0) throw new Error('unread_count is a whole number, 0 or more.');
  if (input.next !== undefined && input.next !== null && typeof input.next !== 'string') throw new Error('next, when supplied, is the next calendar line or null.');
  const running = input.records.filter(record => record.running).sort((a, b) => b.updatedAt - a.updatedAt);
  const top = running[0];
  const fraction = top?.progress && typeof top.progress.value === 'number' ? round2(top.progress.value) : null;
  const now = top ? { title: top.title, kind: top.kind, fraction } : input.next ? { title: input.next, kind: 'next', fraction: null } : null;
  return { kind: 'glance', count: input.unread_count, working: running.length > 0, running: running.length, now,
    list: running.slice(0, 8).map(record => record.title) };
}
