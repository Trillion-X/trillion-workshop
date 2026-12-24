// tools/ui/show/notifications/notification-rows.ts
//
// PURPOSE
//   How history reads as rows, as data: records that repeat read as one row (the newest title, how many times, first
//   and last, the row opens the single ones), quiet records are told apart from the rest, and the quiet filters are
//   named. The panel draws these rows; a test reads them without a page.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure: no React, no DOM, no store. The input is the records; nothing is remembered between calls.
//   2. Records fold only by their group, or by the same `about` when they have no group. A title never joins records.
//   3. Running work is never grouped: each piece shows its own progress.
//   4. An unknown is never 0: a record's time is its own `at`, else when it was created.

import type {NotificationRecord} from './notification-center.ts';
import {isQuietKind, needsOf, placeNameOf} from './notification-kinds.ts';

/** How many times one record stands for (a server's count of the same warning); at least once. */
export const repeatsOf = (record: NotificationRecord): number => Math.max(1, Math.floor(record.count ?? 1));
/** When the record last happened: its own time, else when it was created. */
export const lastAt = (record: NotificationRecord): number => record.at ?? record.createdAt;
/** When the first of its repeats happened: `since`, else the same as its last time. */
export const firstAt = (record: NotificationRecord): number => record.since ?? lastAt(record);

export interface NotificationRowEntry {
  /** The records this row stands for, newest first. */
  records: NotificationRecord[];
  /** The record the row shows: the newest title and detail. */
  newest: NotificationRecord;
  /** How many times it happened: the repeats of its records added up. */
  count: number;
  first: number;
  last: number;
  /** Any of its records is unread. */
  unread: boolean;
  /** Shows as a row that opens its single records (it stands for more than one time). */
  grouped: boolean;
}

/**
 * The row a record belongs to: running work is its own row; a record with a group is in that group's row; a record
 * without one is in the row of the thing it is about; anything else is a row of its own. Titles never join records: two
 * people with the same name are two rows.
 */
export function rowKeyOf(record: NotificationRecord): string {
  if (record.running) return JSON.stringify(['running', record.id]);
  if (record.group) return JSON.stringify(['group', record.group]);
  if (record.about) return JSON.stringify(['about', record.about]);
  return JSON.stringify(['one', record.id]);
}

/**
 * The history's rows, in the order their first record appears (newest first). Records fold by `rowKeyOf`: one group
 * across the whole list, or the same thing they are about. Running records are never joined.
 */
export function notificationRowsOf(records: NotificationRecord[]): NotificationRowEntry[] {
  const buckets = new Map<string, NotificationRecord[]>();
  for (const record of records) {
    const key = rowKeyOf(record);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(record);
    else buckets.set(key, [record]);
  }
  const entries = [...buckets.values()].map((list) => {
    const count = list.reduce((sum, record) => sum + repeatsOf(record), 0);
    return {
      records: list,
      newest: list[0],
      count,
      first: Math.min(...list.map(firstAt)),
      last: Math.max(...list.map(lastAt)),
      unread: list.some((record) => !record.read),
      grouped: list.length > 1 || count > 1,
    };
  });
  return dayOrderedRows(entries);
}

/** The local day a time falls on (its midnight, in the device's calendar). */
const dayStart = (time: number): number => {
  const day = new Date(time);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
};

/**
 * Rows in their order, with each day's rows kept together (days newest first, as the rows came; a day is the one its row's
 * last time falls on), and within a day the rows whose kind needs the person before the rest. Within each group the order
 * is unchanged. The same rule as the Mac list (NoticeCenter.swift dayOrdered).
 */
export function dayOrderedRows(entries: NotificationRowEntry[]): NotificationRowEntry[] {
  const days: number[] = [];
  const byDay = new Map<number, NotificationRowEntry[]>();
  for (const entry of entries) {
    const day = dayStart(entry.last);
    const inDay = byDay.get(day);
    if (inDay) inDay.push(entry);
    else { days.push(day); byDay.set(day, [entry]); }
  }
  return days.flatMap((day) => {
    const inDay = byDay.get(day) ?? [];
    return [...inDay.filter((entry) => needsOf(entry.newest.kind)), ...inDay.filter((entry) => !needsOf(entry.newest.kind))];
  });
}

/**
 * The part a row is in while it is going on now: 0, it waits on the person (its kind needs them, and it runs or is still
 * unread); 1, work being done; 2, work that says how far it has got. Null once it is read and no longer runs.
 */
function nowPartOf({newest, unread}: NotificationRowEntry): 0 | 1 | 2 | null {
  if (needsOf(newest.kind) && (newest.running || unread)) return 0;
  if (!newest.running) return null;
  return newest.progress ? 2 : 1;
}

/** The rows going on now, which stand above the days: what waits on the person, then the work being done, then the work
 *  that says how far it is, each in the order it came. The same rule as the Mac list (NoticeListing.swift now). */
export function rowsGoingOnNow(entries: NotificationRowEntry[]): NotificationRowEntry[] {
  return [0, 1, 2].flatMap((part) => entries.filter((entry) => nowPartOf(entry) === part));
}

/**
 * The record a row shows: the newest of its records, standing for all of them (their repeats added up), with the first
 * and last times they cover.
 */
export function totalOf(records: NotificationRecord[]): NotificationRecord {
  return {
    ...records[0],
    count: records.reduce((sum, record) => sum + repeatsOf(record), 0),
    since: Math.min(...records.map(firstAt)),
    at: Math.max(...records.map(lastAt)),
  };
}

/** The records that belong in All: every kind that is not quiet. */
export const mainRecordsOf = (records: NotificationRecord[]): NotificationRecord[] => records.filter((record) => !isQuietKind(record.kind));

/**
 * The name of the filter a record is under: a quiet kind's `place_name` (or `fallback` when its row names none), or null
 * for the main place.
 */
export function placeOfRecord(record: NotificationRecord, fallback: string): string | null {
  if (!isQuietKind(record.kind)) return null;
  return placeNameOf(record.kind) ?? fallback;
}

/** The quiet filters that have something in them, in the order they first appear (a filter with nothing is not offered). */
export function quietPlaceNames(records: NotificationRecord[], fallback: string): string[] {
  const names: string[] = [];
  for (const record of records) {
    const name = placeOfRecord(record, fallback);
    if (name !== null && !names.includes(name)) names.push(name);
  }
  return names;
}
