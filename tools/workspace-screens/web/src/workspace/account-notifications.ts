// src/workspace/account-notifications.ts
//
// PURPOSE
//   The person's news for the bell (person-notifications.ts) on a page served from files, read in the person's own
//   database through the statement runner the page was given (the SQL tool, with the person's own rights). GET
//   /work/api/notifications answers one line per AI thread, what it is doing now, and one line per GROUP of the newest
//   notices (repeats of one thing come back as one line with their count and times). POST /work/api/notifications/read
//   marks lines read or unread. The statements, the groups and the states that are no news are account-notices.json.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every line is one the database answered: a group keeps its newest notice's time, words and read state, and how
//      many notices it holds. A table nobody has made yet holds nothing, and the other one still answers.
//   2. Nothing here offers an action a line does not carry: a row holds words and a time, so it offers none.
//   3. A mark names only lines of these two tables, each by its own prefix; any other id is refused before a statement runs.
//   4. A group's kind comes from account-notices.json `groups` (a server warning is quiet in the kinds data), else from
//      its newest notice, and an AI's row is built by the shared aiNotice: this file names no kind and no state.

import type { PageAnswer } from '../../../../send-requests-to-an-engine/show/workspace/api';
import type { RunStatement } from '../../../../records-door/show/workspace/sql-records';
import { aiNotice } from '../../../../ui/show/notifications/ai-notices.ts';
import notices from './account-notices.json' with { type: 'json' };

const LIST = '/work/api/notifications', READ = '/work/api/notifications/read';
const NO_TABLE = /relation .* does not exist|42P01/;
const { ais } = notices;

/** One line of account-notices.json `list`: a group, its count and times, and its newest notice. */
export type GroupLine = {
  grp: string; repeats: number | string; first_at: string; last_at: string; read: boolean;
  id: number | string; kind: string | null; title: string | null; body: string | null;
};
/** One line of account-notices.json `ais.list`: an AI's thread and what it does now. */
export type ThreadLine = { key: string; title: string; provider: string | null; state: string; since: string; said: string | null; read: boolean };

const groupRows: Record<string, { kind: string }> = notices.groups;

/** The kind of a group's notices: its row's kind, else its newest notice's own kind. */
export function kindOfGroup(group: string, newestKind: string | null): string {
  if (Object.prototype.hasOwnProperty.call(groupRows, group)) return groupRows[group].kind;
  return newestKind ?? 'notice';
}

const iso = (value: string) => new Date(String(value)).toISOString();
const plain = { actions: [], waiting: false, about: null };

const groupItem = (line: GroupLine) => ({
  ...plain, id: `${notices.id_prefix}${String(line.id)}`, kind: kindOfGroup(line.grp, line.kind), group: line.grp, count: Number(line.repeats),
  at: iso(line.last_at), since: iso(line.first_at), title: line.title ?? '', detail: line.body || null, read: line.read, running: false,
});

const threadItem = ({ key, title, provider, state, since, said, read }: ThreadLine) => {
  const { kind, detail = null, chips, face, running, working } = aiNotice({ id: key, name: title, provider, state, said });
  return { ...plain, id: `${ais.id_prefix}${key}`, kind, at: iso(since), title, detail, chips, face, running, working, read: read || ais.no_news.includes(state) };
};

export function notificationsAnswers(run: RunStatement) {
  const linesOf = async <Line>(statement: string, params: unknown[]) => await run(statement, params).catch(error => {
    if (NO_TABLE.test(String(error?.message ?? error))) return [];
    throw error;
  }) as Line[];
  return async (path: string, init: RequestInit): Promise<PageAnswer | null> => {
    const at = new URL(path, location.origin).pathname, method = (init.method ?? 'GET').toUpperCase();
    if (at === LIST && method === 'GET') {
      const [threads, groups] = await Promise.all([
        linesOf<ThreadLine>(ais.list, [ais.most]), linesOf<GroupLine>(notices.list, [notices.most, notices.group_names, notices.days])]);
      return { status: 200, body: { items: [...threads.map(threadItem), ...groups.map(groupItem)] } };
    }
    if (at === READ && method === 'POST') {
      const asked = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { read?: boolean; ids?: unknown[] };
      const ids = (asked.ids ?? []).map(String);
      const named = (prefix: string) => ids.filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length));
      const told = named(notices.id_prefix), threads = named(ais.id_prefix);
      if (!ids.length || told.length + threads.length !== ids.length || told.some(id => !/^\d+$/.test(id))) return { status: 400, body: { error: 'Mark only your own notices, by their ids.' } };
      const mark = asked.read === false ? 'mark_unread' : 'mark_read';
      await Promise.all([told.length && run(notices[mark], [told]), threads.length && run(ais[mark], [threads])]);
      return { status: 200, body: { marked: ids.length } };
    }
    return null;
  };
}
