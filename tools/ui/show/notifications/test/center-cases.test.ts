// tools/ui/show/notifications/test/center-cases.test.ts
//
// The shared cases (center-cases.json) on the real web store and rows: the same answers the Mac center gives
// (tools/screen-look/do-work/swift/Sources/ScreenLookMacChrome/Notices). Each case is one test; each step checks the
// list after it: the rows of All in order (title, count, unread, running, face, first and last time), the unread count,
// the filters shown, and what a press returned. Runs the real notification-center.ts and notification-rows.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadBundle } from './bundle-for-test.mjs';

const store = await loadBundle(fileURLToPath(new URL('../notification-center.ts', import.meta.url)));
const rows = await loadBundle(fileURLToPath(new URL('../notification-rows.ts', import.meta.url)));
const kinds = await loadBundle(fileURLToPath(new URL('../notification-kinds.ts', import.meta.url)));
const { cases } = JSON.parse(readFileSync(new URL('./center-cases.json', import.meta.url), 'utf8'));

const PROBLEM_TONES = new Set(['red', 'yellow']);

/** A record as the shared cases write it, turned into the input the web store takes. Unknown or wrong-typed fields are
 *  left out, and a record with no id is not taken, as the Mac reads them. */
function inputOf(record: any): any {
  if (typeof record.id !== 'string' || record.id === '') return null;
  const input: any = { id: record.id, toast: false, title: typeof record.title === 'string' ? record.title : '' };
  for (const name of ['key', 'group', 'kind', 'detail', 'about']) {
    if (typeof record[name] === 'string' && record[name] !== '') input[name] = record[name];
  }
  for (const name of ['at', 'count', 'since']) if (typeof record[name] === 'number') input[name] = record[name];
  for (const name of ['read', 'quiet', 'running', 'working']) if (typeof record[name] === 'boolean') input[name] = record[name];
  if (record.progress && typeof record.progress === 'object') {
    input.progress = { value: typeof record.progress.value === 'number' ? Math.min(1, Math.max(0, record.progress.value)) : null,
      ...(typeof record.progress.label === 'string' ? { label: record.progress.label } : {}) };
  }
  if (record.face && typeof record.face === 'object' && typeof record.face.name === 'string') input.face = record.face;
  if (Array.isArray(record.chips)) input.chips = record.chips.filter((chip: any) => chip && typeof chip.text === 'string');
  if (Array.isArray(record.actions)) {
    input.actions = record.actions
      .filter((action: any) => action && typeof action.label === 'string')
      .map((action: any) => ({ ...action, id: typeof action.id === 'string' ? action.id : action.label }));
  }
  return input;
}

/** `takeRepeats`: the record `times` over, id gets -0, -1 ... and its time grows by `gapMs` each. */
function repeatsOf(repeats: any): any[] {
  const { times, gapMs = 0, record } = repeats;
  return Array.from({ length: times }, (_, index) => ({ ...record, id: `${record.id}-${index}`, at: record.at + index * gapMs }));
}

/** The All rows, as the Mac lists them: quiet kinds are left out, a repeat group is one row. */
function allRows(center: any) {
  return rows.notificationRowsOf(rows.mainRecordsOf(center.history())).map((entry: any) => ({
    entry,
    title: entry.newest.title,
    count: entry.count,
    unread: entry.unread,
    running: entry.newest.running === true,
    face: entry.newest.face?.name,
    firstAt: entry.first,
    lastAt: entry.last,
  }));
}

/** The filters shown, in the Mac's order: All always; Unread and Problems when a row is in them; Servers when a quiet
 *  place named Servers has a record. */
function shownFilters(center: any): string[] {
  const history = center.history();
  const everything = rows.notificationRowsOf(history);
  const shown = ['all'];
  if (everything.some((entry: any) => entry.unread)) shown.push('unread');
  if (everything.some((entry: any) => PROBLEM_TONES.has(kinds.kindAppearance(entry.newest.kind).tone))) shown.push('problems');
  if (rows.quietPlaceNames(history, 'Quiet').some((name: string) => name.toLowerCase() === 'servers')) shown.push('servers');
  return shown;
}

function checkRows(expected: any[], center: any, where: string) {
  const got = allRows(center);
  assert.equal(got.length, expected.length, `${where}: number of rows; got ${got.map((row) => row.title).join(' | ')}`);
  expected.forEach((want, index) => {
    const row = got[index];
    const at = `${where}: row ${index} "${row.title}"`;
    assert.equal(row.title, want.title, `${at} title`);
    assert.equal(row.count, want.count ?? 1, `${at} count`);
    if (want.unread !== undefined) assert.equal(row.unread, want.unread, `${at} unread`);
    if (want.running !== undefined) assert.equal(row.running, want.running, `${at} running`);
    if (want.face !== undefined) assert.equal(row.face, want.face, `${at} face`);
    if (want.firstAt !== undefined) assert.equal(row.firstAt, want.firstAt, `${at} firstAt`);
    if (want.lastAt !== undefined) assert.equal(row.lastAt, want.lastAt, `${at} lastAt`);
  });
}

for (const item of cases) {
  test(`shared case: ${item.name}`, () => {
    let clock = 0;
    const center = store.createNotificationCenter({ now: () => clock, historyLimit: item.limit ?? 50 });
    item.steps.forEach((step: any, number: number) => {
      const where = `step ${number + 1}`;
      if (typeof step.now === 'number') clock = step.now;
      if (step.take !== undefined) {
        for (const record of Array.isArray(step.take) ? step.take : [step.take]) {
          const input = inputOf(record);
          if (input) center.emit(input.title, input);
        }
      }
      if (step.takeRepeats) for (const record of repeatsOf(step.takeRepeats)) center.emit(record.title ?? '', inputOf(record));
      let pressed: string | undefined;
      if (typeof step.press === 'number') {
        const row = allRows(center)[step.press];
        // A repeat group only opens under the list; a single notice is read and its press action returned.
        const groups = Boolean(row.entry.newest.group) && !row.entry.newest.running;
        if (!groups) {
          center.setRead(row.entry.newest.id, true);
          pressed = row.entry.newest.actions?.find((action: any) => action.press)?.label ?? '';
        } else {
          pressed = '';
        }
      }
      if (typeof step.markRow === 'number') {
        const row = allRows(center)[step.markRow];
        for (const record of row.entry.records) center.setRead(record.id, step.read);
      }
      if (step.markAll) center.markAllRead();
      if (typeof step.setRead === 'string') center.setRead(step.setRead, step.read);
      if (step.expect) {
        if (step.expect.rows) checkRows(step.expect.rows, center, where);
        if (step.expect.unread !== undefined) assert.equal(center.unreadCount(), step.expect.unread, `${where}: unread count`);
        if (step.expect.filters) assert.deepEqual(shownFilters(center), step.expect.filters, `${where}: filters shown`);
        if (step.expect.pressedLabel !== undefined) assert.equal(pressed ?? '', step.expect.pressedLabel, `${where}: what the press returned`);
      }
    });
  });
}
