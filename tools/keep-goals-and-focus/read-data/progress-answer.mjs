// tools/keep-goals-and-focus/read-data/progress-answer.mjs
//
// PURPOSE
//   The progress screen's one answer, made from the person's reading rows and what each reading's statement answered.
//   A reading row (the owner's progress_readings table) names a held database connection, one statement that answers
//   rows of { at (a day or null), key (a group or null), value }, its unit, the reading it is measured against, and its
//   source in words. A row with no statement is a source not read yet and says why.
//   Pure: no network, no database, no words of its own (every name and source is the owner's row).
//
// NON-NEGOTIABLE INVARIANTS
//   1. A source not read is never zero: it is state 'not-read' with its why, and it adds nothing to any total or leak.
//   2. A statement the database refused is state 'failed' with the database's own words, never an empty reading.
//   3. Every number carries the source words of the row it came from.
//   4. A leak is measured only between two read readings of people in the same part, in their place order.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

const finite = value => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
};
const dayOf = value => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
};

/** One statement's answer as rows: { columns, rows } from tool:run-sql-in-my-database (rows as objects or as arrays in
 *  column order) or a plain list of objects. A row without a finite value is left out. */
export function rowsOf(answer) {
  const columns = Array.isArray(answer?.columns) ? answer.columns.map(column => (typeof column === 'string' ? column : column?.name)) : null;
  const raw = Array.isArray(answer) ? answer : Array.isArray(answer?.rows) ? answer.rows : [];
  return raw
    .map(row => (Array.isArray(row) && columns ? Object.fromEntries(columns.map((name, at) => [name, row[at]])) : row))
    .map(row => ({ at: dayOf(row?.at), key: typeof row?.key === 'string' && row.key ? row.key : null, value: finite(row?.value) }))
    .filter(row => row.value !== null);
}

/** Totals of one reading's rows: by day (every key summed), by key (every day summed), the whole, and the latest day. */
export function totalsOf(rows) {
  const days = {};
  const keys = {};
  let total = 0;
  for (const row of rows) {
    if (row.at) days[row.at] = (days[row.at] ?? 0) + row.value;
    if (row.key) keys[row.key] = (keys[row.key] ?? 0) + row.value;
    total += row.value;
  }
  const latest_day = Object.keys(days).sort().at(-1) ?? null;
  return { days, keys, total, latest_day, latest: latest_day ? days[latest_day] : null };
}

/** The target in force on `today` from a target reading's dated rows: the newest row on or before today (a weekly
 *  daily target), else the earliest row after it (a goal with a date to reach it by). `milestones` are the dated rows
 *  still ahead. */
export function targetOn(rows, today) {
  const dated = rows.filter(row => row.at).sort((a, b) => a.at.localeCompare(b.at));
  const chosen = dated.filter(row => row.at <= today).at(-1) ?? dated[0] ?? null;
  if (!chosen) return null;
  return { value: chosen.value, at: chosen.at, by: chosen.at > today ? chosen.at : null, milestones: dated.filter(row => row.at > today) };
}

/** How a reading's rows become its one figure, named by the row's `figure`: sum (days or keys add up), latest (each
 *  day holds a running total, so the latest day stands), most (the largest value, such as the oldest wait). */
const FIGURES = {
  sum: (rows, totals) => totals.total,
  latest: (rows, totals) => totals.latest,
  most: rows => (rows.length ? Math.max(...rows.map(row => row.value)) : null),
};

const targetShown = (target, today) => {
  if (!target) return null;
  if (target.state !== 'read') return { state: target.state, why: target.why, source: target.source };
  return { state: 'read', source: target.source, ...targetOn(target.rows, today) };
};

/** One reading row and what its statement answered, as the screen shows it. */
function readingOf(row, answer, today) {
  const base = {
    id: row.id, pursuit: row.pursuit, part: row.part, place: Number(row.place) || 0, name: row.name, unit: row.unit,
    source: row.source, is_target: row.is_target === true, against: row.against ?? null,
  };
  if (!row.sql) return { ...base, state: 'not-read', why: row.why_not_read ?? null };
  if (!answer || answer.error !== undefined) return { ...base, state: 'failed', why: answer?.error ?? 'not run' };
  const rows = rowsOf(answer.result);
  const totals = totalsOf(rows);
  const figure = (FIGURES[row.figure] ?? FIGURES.sum)(rows, totals);
  return { ...base, state: 'read', rows, ...totals, figure, today: totals.days[today] ?? 0 };
}

/** The whole answer. `readings` are the owner's rows; `answers` maps a reading id to { result } (what its statement
 *  answered) or { error } (the database's words); `today` is the day in the owner's time zone; `read_at` when read.
 *  Target readings are not shown on their own: each shows as the `target` of the readings measured against it. */
export function progressAnswer({ readings, answers, today, read_at }) {
  const byId = new Map();
  for (const row of readings ?? []) {
    if (typeof row?.id === 'string' && row.id) byId.set(row.id, readingOf(row, answers?.[row.id], today));
  }
  const parts = {};
  for (const reading of byId.values()) {
    if (reading.is_target) continue;
    const target = reading.against ? byId.get(reading.against) : null;
    (parts[reading.part] ??= []).push({ ...reading, target: targetShown(target, today) });
  }
  for (const list of Object.values(parts)) {
    list.sort((a, b) => a.place - b.place || a.id.localeCompare(b.id));
    let previous = null;
    for (const reading of list) {
      if (reading.unit !== 'people' || reading.state !== 'read') continue;
      if (previous) reading.kept_from = { id: previous.id, share: previous.figure > 0 ? reading.figure / previous.figure : null };
      previous = reading;
    }
  }
  return { read_at, today, parts };
}
