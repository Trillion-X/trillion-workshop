// A booking, step by step, on a real Postgres engine (PGlite) through the tools' own sqlStore: the email, the form's questions, the
// open times from the busy times given, the chosen time, the event the calendar tool is asked to make, and the booking row kept.
// No calendar is called anywhere: the busy times and the made event are inputs. Every email is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { answerBookingQuestion, bookingWindow, busyOf, checkBookingReady, chooseSlot, keepBooking, loadLivePage, readOpenTimes, startBooking } from '../steps/booking-steps.ts';
import { BOOKING_STEPS } from '../steps/serve-booking.ts';
import { sqlStore, type Store } from '../../ask-questions-sort-answers-follow-up/steps/store.ts';

const DDL = `
  create table form_rows (id text primary key, type text not null, value jsonb not null, kept_at timestamptz not null default now());
  create table booking_pages (slug text primary key, title text not null, duration_minutes integer not null, timezone text not null, calendar_account text not null,
    windows jsonb, horizon_days integer not null default 30, min_notice_minutes integer not null default 0, live boolean not null default false, made_at timestamptz not null default now(), form_id text);
  create table bookings (id text primary key, provider text not null, provider_booking_id text not null, booking_type text not null, starts_at timestamptz not null, ends_at timestamptz not null,
    booker_email text not null, booker_name text, booker_timezone text, status text not null, cancelled_at timestamptz, meeting_link text, calendar_event_ref text, came_from text,
    made_at timestamptz not null, updated_at timestamptz not null default now(), replaces text, form_sitting_id text);
`;
// The calendar tool's whole answer, as a read that succeeded.
const read = (busy: unknown[]) => ({ status: 'read', busy });
// A refusal with its words and the status it names (sitting.ts refusal): the site answers that status, never a bare 502.
const said = (words: RegExp, status: number | number[]) => (error: Error & { status?: number }) =>
  words.test(error.message) && [status].flat().includes(error.status as number);
const SLUG = 'call';
const EMAIL = 'invented.booker@example.test';
// Monday to Friday, 09:00 to 12:00 in the page's zone. The test clock is a Monday 2026-11-23 06:00 Chicago time (12:00 UTC).
const WINDOWS = [1, 2, 3, 4, 5].map(weekday => ({ weekday, start: '09:00', end: '12:00' }));
const NOW = Date.parse('2026-11-23T12:00:00Z');
const TEN_AM = '2026-11-23T16:00:00.000Z'; // 10:00 Chicago (CST, UTC-6)
const FORM = { kind: 'question-sequence', formId: 'call-form', title: 'Call', questions: [
  { questionId: 'goal', questionTypeId: 'long-text', label: 'What is your goal?', required: true },
  { questionId: 'hours', questionTypeId: 'number', label: 'Hours a week', required: false },
] };

async function freshDb({ live = true }: { live?: boolean } = {}): Promise<{ db: PGlite; store: Store; clock: { nowMs: () => number; newId: () => string } }> {
  const db = new PGlite();
  await db.exec(DDL);
  await db.query('INSERT INTO form_rows (id, type, value) VALUES ($1, $2, $3)', ['question-sequence:call-form', 'question-sequence', JSON.stringify(FORM)]);
  await db.query('INSERT INTO booking_pages (slug, title, duration_minutes, timezone, calendar_account, windows, horizon_days, min_notice_minutes, live, form_id) VALUES ($1, $2, 30, $3, $4, $5, 3, 10, $6, $7)',
    [SLUG, 'A call', 'America/Chicago', 'someone', JSON.stringify(WINDOWS), live, 'call-form']);
  const store = sqlStore({ execute: async (sql, params = []) => (await db.query(sql, params)).rows as Record<string, unknown>[] });
  let n = 0;
  return { db, store, clock: { nowMs: () => NOW, newId: () => `id-${(n += 1)}` } };
}
const sittingValue = async (db: PGlite, id: string) => ((await db.query('SELECT value FROM form_rows WHERE id = $1', [`form-sitting:${id}`])).rows[0] as { value: any }).value;

async function toTheSlotStep(store: Store, clock: { nowMs: () => number; newId: () => string }) {
  const { attemptId } = await startBooking(store, { slug: SLUG, email: EMAIL }, clock);
  await answerBookingQuestion(store, { attemptId, value: 'Win my league.' }, clock);
  const last = await answerBookingQuestion(store, { attemptId, value: '' }, clock);
  assert.equal(last.next?.key, 'slot');
  return attemptId;
}

test('a page that is not live, has no windows or no form is not offered', async () => {
  const { db, store } = await freshDb({ live: false });
  await assert.rejects(loadLivePage(store, SLUG), said(/not open/, 404));
  await db.query('UPDATE booking_pages SET live = true, windows = $2 WHERE slug = $1', [SLUG, '[]']);
  await assert.rejects(loadLivePage(store, SLUG), said(/no times to offer/, 404));
  await db.query('UPDATE booking_pages SET windows = $2, form_id = $3 WHERE slug = $1', [SLUG, JSON.stringify(WINDOWS), 'missing']);
  await assert.rejects(loadLivePage(store, SLUG), said(/no questions/, 404));
});

test('the email opens the sitting and the first question follows; a bad email is refused without repeating it', async () => {
  const { db, store, clock } = await freshDb();
  await assert.rejects(startBooking(store, { slug: SLUG, email: 'not-an-email' }, clock), (error: Error & { status?: number }) => !error.message.includes('not-an-email') && error.status === 400);
  const started = await startBooking(store, { slug: SLUG, email: EMAIL }, clock);
  assert.equal(started.next?.key, 'question:0');
  assert.deepEqual([(await sittingValue(db, started.attemptId)).respondentId, (await sittingValue(db, started.attemptId)).status], [EMAIL, 'started']);
  // An answer the question's rules refuse is the booker's own mistake: it names 400, so the site answers 400, not 502.
  await assert.rejects(answerBookingQuestion(store, { attemptId: started.attemptId, value: { not: 'text' } }, clock), (error: Error & { status?: number }) => error.status === 400);
  const second = await answerBookingQuestion(store, { attemptId: started.attemptId, value: 'Win my league.' }, clock);
  assert.equal(second.next?.key, 'question:1');
  assert.equal((await answerBookingQuestion(store, { attemptId: started.attemptId, value: '' }, clock)).next?.key, 'slot');
});

test('a sitting\'s window is worked out by the booking step from its own rows, no SQL from the caller: from now to the page\'s horizon', async () => {
  const { db, store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  const window = await bookingWindow(store, { attemptId }, clock);
  assert.deepEqual(window, { from: '2026-11-23T12:00:00Z', to: '2026-11-26T12:00:00Z' });
  // The span the site's row read before with its own SQL over the sitting and its page, at the same instant.
  const { rows: [read] } = await db.query<{ from_at: string; to_at: string }>(`SELECT to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS from_at,
      to_char((t + make_interval(days => b.horizon_days)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS to_at
    FROM form_rows f JOIN booking_pages b ON b.slug = f.value->>'page', (SELECT $2::timestamptz AS t) now
    WHERE f.id = 'form-sitting:' || $1 AND f.type = 'form-sitting'`, [attemptId, new Date(NOW).toISOString()]);
  assert.deepEqual(window, { from: read.from_at, to: read.to_at });
  assert.deepEqual(Object.keys(await BOOKING_STEPS.window(store, { attemptId })), ['from', 'to']);
  await assert.rejects(bookingWindow(store, { attemptId: 'no-such-sitting' }, clock), said(/not known/, 404));
  await db.query('UPDATE booking_pages SET live = false WHERE slug = $1', [SLUG]);
  await assert.rejects(bookingWindow(store, { attemptId }, clock), said(/not open/, 404));
});

test('the open times are the windows minus the busy times given; a missing read is refused, never taken for a free calendar', async () => {
  const { store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  await assert.rejects(readOpenTimes(store, { attemptId, busy_read: undefined }, clock), said(/Give busy_read/, 502));
  await assert.rejects(readOpenTimes(store, { attemptId, busy_read: read([{ start: 'later', end: 'soon' }]) }, clock), said(/not understood/, 502));
  const free = (await readOpenTimes(store, { attemptId, busy_read: read([]) }, clock)).slots;
  assert.ok(free.some(slot => slot.startIso === TEN_AM));
  const busy = [{ start: '2026-11-23T16:00:00Z', end: '2026-11-23T16:30:00Z' }];
  const taken = (await readOpenTimes(store, { attemptId, busy_read: read(busy) }, clock)).slots;
  assert.ok(!taken.some(slot => slot.startIso === TEN_AM));
  assert.equal(busyOf(read(busy))[0].startMs, Date.parse('2026-11-23T16:00:00Z'));
});

test('a time is chosen only from the open starts; a made-up or taken time is refused and nothing is kept', async () => {
  const { db, store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  await assert.rejects(chooseSlot(store, { attemptId, value: '2026-11-23T16:07:00.000Z', busy_read: read([]) }, clock), said(/no longer open/, 409));
  await assert.rejects(chooseSlot(store, { attemptId, value: 'ten', busy_read: read([]) }, clock), (error: Error & { status?: number }) => error.status === 400);
  await assert.rejects(chooseSlot(store, { attemptId, value: TEN_AM, busy_read: read([{ start: TEN_AM, end: '2026-11-23T16:30:00Z' }]) }, clock), said(/no longer open/, 409));
  assert.equal((await sittingValue(db, attemptId)).steps.slot, undefined);
  const chosen = await chooseSlot(store, { attemptId, value: TEN_AM, busy_read: read([]) }, clock);
  assert.deepEqual([chosen.next?.key, chosen.slot.startIso, chosen.slot.endIso], ['confirm', TEN_AM, '2026-11-23T16:30:00.000Z']);
  assert.equal((await sittingValue(db, attemptId)).steps.slot, TEN_AM);
});

test('another time replaces the chosen one, every time, and the same time can be chosen again (Nov 29 2026: the second pick was refused)', async () => {
  const { db, store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  const open = (await readOpenTimes(store, { attemptId, busy_read: read([]) }, clock)).slots.map(slot => slot.startIso);
  const picks = [open[0], open[1], open[2], open[3], open[0]];
  for (const pick of picks) {
    const chosen = await chooseSlot(store, { attemptId, value: pick, busy_read: read([]) }, clock);
    assert.deepEqual([chosen.next?.key, chosen.slot.startIso], ['confirm', pick]);
    assert.equal((await sittingValue(db, attemptId)).steps.slot, pick);
  }
  // A time taken since is refused in plain words, and the time chosen before stays chosen.
  await assert.rejects(chooseSlot(store, { attemptId, value: open[1], busy_read: read([{ start: open[1], end: new Date(Date.parse(open[1]) + 1800000).toISOString() }]) }, clock), said(/no longer open/, 409));
  assert.equal((await sittingValue(db, attemptId)).steps.slot, open[0]);
  const ready = await checkBookingReady(store, { attemptId, busy_read: read([]) }, clock);
  assert.equal(ready.startIso, open[0]);
});

test('ready answers the event to make, in the zone\'s own clock, and writes nothing; a time taken since is refused', async () => {
  const { db, store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  await assert.rejects(checkBookingReady(store, { attemptId, busy_read: read([]) }, clock), said(/not ready/, 409));
  await chooseSlot(store, { attemptId, value: TEN_AM, busy_read: read([]) }, clock);
  const ready = await checkBookingReady(store, { attemptId, busy_read: read([]) }, clock);
  assert.deepEqual(ready.event, { title: 'A call', start_local: '2026-11-23T10:00:00', end_local: '2026-11-23T10:30:00', timezone: 'America/Chicago', attendees: [EMAIL], video_call_request_id: ready.event.video_call_request_id });
  assert.ok(ready.event.video_call_request_id);
  await assert.rejects(checkBookingReady(store, { attemptId, busy_read: read([{ start: TEN_AM, end: '2026-11-23T16:30:00Z' }]) }, clock), said(/no longer open/, 409));
  assert.equal(((await db.query('SELECT count(*)::int n FROM bookings')).rows[0] as { n: number }).n, 0);
});

test('keeping writes the booking row naming its sitting and ends the sitting together, once; the event must be named', async () => {
  const { db, store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  await chooseSlot(store, { attemptId, value: TEN_AM, busy_read: read([]) }, clock);
  await assert.rejects(keepBooking(store, { attemptId, event: null }, clock), said(/external_event_id/, 502));
  await assert.rejects(keepBooking(store, { attemptId, event: { external_event_id: 'e1' }, source: ' ' }, clock), said(/says where it came from/, 500));
  const kept = await keepBooking(store, { attemptId, event: { external_event_id: 'event-1', video_link: 'https://meet.example.test/x' } }, clock);
  assert.deepEqual([kept.meetingLink, kept.startIso], ['https://meet.example.test/x', TEN_AM]);
  const [row] = (await db.query('SELECT * FROM bookings')).rows as Record<string, any>[];
  assert.deepEqual([row.id, row.provider_booking_id, row.booking_type, row.booker_email, row.status, row.came_from, row.form_sitting_id, row.starts_at.toISOString(), row.ends_at.toISOString()],
    [kept.bookingId, 'event-1', SLUG, EMAIL, 'booked', 'booking-page', attemptId, TEN_AM, '2026-11-23T16:30:00.000Z']);
  const sitting = await sittingValue(db, attemptId);
  assert.deepEqual([sitting.status, sitting.bookingId, sitting.lastStep], ['finished', kept.bookingId, 'confirm']);
  await assert.rejects(keepBooking(store, { attemptId, event: { external_event_id: 'event-2' } }, clock), said(/already made/, 409));
  assert.equal(((await db.query('SELECT count(*)::int n FROM bookings')).rows[0] as { n: number }).n, 1);
});

test('keeping before the time is chosen is refused and writes nothing', async () => {
  const { db, store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  await assert.rejects(keepBooking(store, { attemptId, event: { external_event_id: 'event-1' } }, clock), said(/not ready/, 409));
  assert.equal(((await db.query('SELECT count(*)::int n FROM bookings')).rows[0] as { n: number }).n, 0);
  await assert.rejects(readOpenTimes(store, { attemptId: 'nothing', busy_read: read([]) }, clock), said(/not known/, 404));
});

test('a calendar that was not read is never a free one: unknown, missing or malformed answers are refused by all three steps', async () => {
  const { store, clock } = await freshDb();
  const attemptId = await toTheSlotStep(store, clock);
  for (const unread of [{ status: 'unknown', busy: [] }, { status: 'unknown' }, { busy: [] }, { status: 'read' }, { status: 'read', busy: 'none' }, null, [], 'read']) {
    // A calendar not read is our fault, not the booker's: 503 when it could not be read now, 502 when its answer is missing or
    // not understood. The door answers 502 for both.
    await assert.rejects(readOpenTimes(store, { attemptId, busy_read: unread }, clock), said(/could not be read|not understood|Give busy_read/, [502, 503]));
    await assert.rejects(chooseSlot(store, { attemptId, value: TEN_AM, busy_read: unread }, clock), said(/could not be read|not understood|Give busy_read/, [502, 503]));
    await assert.rejects(checkBookingReady(store, { attemptId, busy_read: unread }, clock), said(/not ready/, 409));
  }
});
