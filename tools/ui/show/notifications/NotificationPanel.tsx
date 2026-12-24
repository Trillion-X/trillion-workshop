// packages/ui/show/notifications/NotificationPanel.tsx
//
// PURPOSE
// The body of the notification center, shown as an ordinary screen: it opens
// wherever its surface DATA places it (a picture-in-picture window, or a tab in
// any container), and a compact version is what a navigation hover preview
// shows. It holds
//   - what is going on now: what waits on the person, then the work being done;
//   - the full history grouped by day (Today, Yesterday, then dates);
//   - filters (All, Unread, Problems, and a place like Servers), Mark all as read,
//     Clear, and per-row mark read/unread and remove.
// It replaces the separate "Live activity" page: running work is the center's
// first part, so there is one place to look. The Mac's list (screen-look
// ScreenLookMacChrome/Notices) has the same order, words and looks.
//
// NON-NEGOTIABLE INVARIANTS
// 1. Reads the same NotificationCenter the toasts read; never a copy.
// 2. Read state changes only through the person's action (row, Mark as read,
//    Mark all as read). Showing the panel does not clear the count.
// 3. Rows reuse NotificationParts, so a row and its toast look alike.
// 4. Filters are DATA below; "Problems" is decided by tone (from kind DATA),
//    never by a kind name. A filter with nothing in it is not offered.
// 5. The panel owns no placement: no popover, no fixed position. Where it
//    appears is the arrangement's and the surface DATA's decision.
// 6. Within a day, finished notifications that say the same thing (the same kind
//    and title, such as five "A new video is in your files") read as one row with
//    their count, the newest leading; Show all lists each under it. Running work
//    is never grouped: each piece of work shows its own progress.
//
// References (anatomy; original code): 21st.dev #27135 "Notification Panel"
// by uvain (tabs with unread count, Mark all as read, grouped rows, per-row
// read/archive), #8245 "Notification Inbox Popover" by ruixen.ui (All / Unread
// toggle), #29394 "Activity Feed" (icon, title, relative time rows). Mobbin:
// Linear inbox (unread dots, quiet rows), GitHub notifications (All / Unread,
// mark done), a dashboard activity feed (date grouping).

import React from 'react';
import {Button} from '../button';
import {EmptyState} from '../empty-state';
import {ExpandableTabs} from '../expandable-tabs/ExpandableTabs';
import {NamedIcon} from '../icon';
import {Inline} from '../inline/Inline';
import {RecordViews, type FieldDescriptor, type RecordView, type RecordViewsOptions, type SavedRecordView} from '../record-views/record-views';
import type {RuleGroup} from '../rule-filter/rule-tree';
import {SegmentedControl} from '../segmented-control';
import {Text} from '../text/Text';
import {NotificationRow, notificationKindAppearance} from './NotificationParts';
import {NOTICE_SUBJECT, noticeThing, type NotificationCenter as Center, type NotificationRecord} from './notification-center';
import {showOf, useShowChange} from '../show-rules/show-of';
import {isQuietKind, needsOf, words} from './notification-kinds';
import {mainRecordsOf, notificationRowsOf, placeOfRecord, quietPlaceNames, rowsGoingOnNow, totalOf, type NotificationRowEntry} from './notification-rows';

const h = React.createElement;
const PROBLEM_TONES = new Set(['red', 'yellow']);
const FILTERS: Array<{id: string; label: string; keep: (record: NotificationRecord) => boolean}> = [
  {id: 'all', label: 'All', keep: (record) => !isQuietKind(record.kind)},
  {id: 'unread', label: 'Unread', keep: (record) => !record.read},
  {id: 'problems', label: 'Problems', keep: (record) => PROBLEM_TONES.has(notificationKindAppearance(record.kind).tone)},
];
type NotificationViewRecord = NotificationRecord & {state: string; reading: string; attention: string; place: string};
const MAIN_PLACE = 'Main';
const ruleFor = (field: string, value: string): RuleGroup => ({
  kind: 'group', combinator: 'and', negate: false,
  rules: [{kind: 'rule', field, operator: 'is_any_of', params: {values: [value]}}],
});
const RUNNING_RULE = ruleFor('state', 'Running');
/** The saved views: In progress, All (the main place only), Unread, Problems, and one per quiet place that has something. */
const savedFiltersFor = (placeNames: string[]): SavedRecordView[] => [
  {id: 'running', label: 'In progress', search: '', rules: RUNNING_RULE},
  {id: 'all', label: 'All', search: '', rules: ruleFor('place', MAIN_PLACE)},
  {id: 'unread', label: 'Unread', search: '', rules: ruleFor('reading', 'Unread')},
  {id: 'problems', label: 'Problems', search: '', rules: ruleFor('attention', 'Problem')},
  ...placeNames.map((name): SavedRecordView => ({id: `place:${name}`, label: name, search: '', rules: ruleFor('place', name)})),
];
const fieldsFor = (placeNames: string[]): FieldDescriptor[] => [
  {id: 'title', label: 'Update', ruleKind: 'text', filterable: true, sortable: true, preview: 'heading', width: 320},
  {id: 'detail', label: 'Details', ruleKind: 'text', filterable: true, width: 320, preview: true},
  {id: 'state', label: 'State', kind: 'tag', ruleKind: 'choice', filterable: true, groupable: true, sortable: true,
    values: {Running: {label: 'In progress', tone: 'blue', working: true}, Done: {label: 'Finished', tone: 'green', settled: true}}},
  {id: 'reading', label: 'Read', kind: 'tag', ruleKind: 'choice', filterable: true, groupable: true,
    values: {Unread: {label: 'Unread'}, Read: {label: 'Read'}}},
  {id: 'attention', label: 'Attention', kind: 'tag', ruleKind: 'choice', filterable: true, groupable: true,
    values: {Problem: {label: 'Problem', tone: 'red'}, Other: {label: 'Other'}}},
  {id: 'place', label: 'Place', kind: 'tag', ruleKind: 'choice', filterable: true, groupable: true,
    values: Object.fromEntries([[MAIN_PLACE, {label: 'Main'}], ...placeNames.map((name) => [name, {label: name}])])},
  {id: 'updatedAt', label: 'When', kind: 'date', ruleKind: 'date', filterable: true, sortable: true,
    read: (record: NotificationViewRecord) => new Date(record.updatedAt).toLocaleString(),
    factValue: (record: NotificationViewRecord) => record.updatedAt,
    sortValue: (record: NotificationViewRecord) => record.updatedAt},
];
/** How many earlier rows the compact preview lists under what is going on now. */
const COMPACT_SETTLED_LIMIT = 5;

const snapshotOf = (center: Center) => ({history: center.history(), unread: center.unreadCount()});

function useCenterSnapshot(center: Center) {
  const [snapshot, setSnapshot] = React.useState(() => snapshotOf(center));
  React.useEffect(() => {
    let frame = 0;
    const flush = () => { frame = 0; setSnapshot(snapshotOf(center)); };
    // Progress ticks arrive many times a second; paint at most once a frame.
    const unsubscribe = center.subscribe(() => { if (!frame) frame = requestAnimationFrame(flush); });
    flush();
    return () => { unsubscribe(); if (frame) cancelAnimationFrame(frame); };
  }, [center]);
  return snapshot;
}

const dayFormat = new Intl.DateTimeFormat(undefined, {weekday: 'long', month: 'short', day: 'numeric'});
function dayLabel(time: number, now = new Date()): string {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (time >= start) return 'Today';
  if (time >= start - 86_400_000) return 'Yesterday';
  return dayFormat.format(time);
}

/** Rows under the day their last time falls on, in the order they came (day by day, the needs-you rows first within a day). */
function byDay(rows: NotificationRowEntry[]) {
  const groups: Array<{label: string; rows: NotificationRowEntry[]}> = [];
  for (const row of rows) {
    const label = dayLabel(row.last);
    if (groups.at(-1)?.label === label) groups.at(-1)?.rows.push(row);
    else groups.push({label, rows: [row]});
  }
  return groups;
}

/** Several notifications that are one row (one group, or the thing they are about) with their count and first and last
 *  time; pressing the row reads them all and opens the single ones. */
function SameRows({records, center, compact}: {records: NotificationRecord[]; center: Center; compact: boolean}) {
  const [open, setOpen] = React.useState(false);
  if (records.length < 2) return <Row record={records[0]} center={center} compact={compact} />;
  const newest = totalOf(records);
  const unread = records.filter((record) => !record.read);
  return (
    <>
      <li className="notification-center-row" data-slot="notification-same-rows" data-unread={unread.length ? true : undefined}
        data-needs={(unread.length && needsOf(newest.kind)) || undefined} data-tone={notificationKindAppearance(newest.kind).tone}>
        <NotificationRow record={{...newest, actions: newest.actions.filter((action) => action.press || action.input)}} count={records.length}
          onDismiss={() => { for (const record of records) center.setRead(record.id, true); }}
          onOpen={() => { for (const record of records) center.setRead(record.id, true); setOpen(!open); }} />
      </li>
      {open ? records.map((record) => <Row key={record.id} record={record} center={center} compact={compact} within />) : null}
    </>
  );
}

function Row({record, center, compact, within}: {record: NotificationRecord; center: Center; compact: boolean; within?: boolean}) {
  return (
    <li className="notification-center-row" data-slot="notification-history-row" data-within={within || undefined} data-running={record.running || undefined}
      data-unread={!record.read || undefined} data-needs={(!record.read && needsOf(record.kind)) || undefined} data-tone={notificationKindAppearance(record.kind).tone}
      onClick={() => center.setRead(record.id, true)}>
      <NotificationRow record={compact ? {...record, actions: record.actions.filter((action) => action.press)} : record} onDismiss={() => center.setRead(record.id, true)}
        controls={compact ? undefined : (
          <span className="notification-center-row-actions" data-slot="notification-row-actions" onClick={(event) => event.stopPropagation()}>
            <ExpandableTabs mode="action" size="sm" frame="none" labelDisplay="tooltip" ariaLabel="Actions for this notification"
              items={[
                {id: 'read', label: record.read ? 'Mark as unread' : 'Mark as read', icon: record.read ? 'CircleDot' : 'Check'},
                ...(record.running || record.kept ? [] : [{id: 'remove', label: 'Remove', icon: 'X'}]),
              ]}
              onSelect={(id) => { if (id === 'read') center.setRead(record.id, !record.read); else if (id === 'remove') center.remove(record.id); }} />
          </span>
        )} />
    </li>
  );
}

export interface NotificationPanelProps {
  center: Center;
  /** The short live feed a hover preview shows: running work and the latest few, no filters or row actions. */
  compact?: boolean;
  /** The host's formula engine, loaded only when a person filters the full record list. */
  recordFilter?: Pick<RecordViewsOptions, 'ruleOperators' | 'loadFilterRecords'>;
}

export function NotificationPanel({center, compact = false, recordFilter}: NotificationPanelProps) {
  const {history: everything, unread} = useCenterSnapshot(center);
  const [activeRules, setActiveRules] = React.useState<RuleGroup>(RUNNING_RULE);
  // A notice a show rule hides leaves the list too (a silenced one stays listed, only its card stays away).
  useShowChange();
  const history = everything.filter((record) => !showOf(NOTICE_SUBJECT, noticeThing(record, 'list')).hidden);
  const placeNames = quietPlaceNames(history, words.quiet_place_fallback);
  const placeKey = placeNames.join('\n');
  const fields = React.useMemo(() => fieldsFor(placeNames), [placeKey]);
  const savedFilters = React.useMemo(() => savedFiltersFor(placeNames), [placeKey]);
  const records: NotificationViewRecord[] = history.map((record) => ({
    ...record,
    state: record.running ? 'Running' : 'Done',
    reading: record.read ? 'Read' : 'Unread',
    attention: PROBLEM_TONES.has(notificationKindAppearance(record.kind).tone) ? 'Problem' : 'Other',
    place: placeOfRecord(record, words.quiet_place_fallback) ?? MAIN_PLACE,
  }));
  const views: RecordView[] = [
    {id: 'feed', label: 'Feed', icon: 'List', render: ({records: shown}) => <NotificationFeed records={shown as NotificationRecord[]} center={center} />},
    {id: 'table', label: 'Table', icon: 'Table'},
    {id: 'board', label: 'Board', icon: 'Kanban'},
  ];
  // A host without a formula engine gets the list with its own head (the Mac's list); Trillion's screen uses the shared
  // record views and every list filter.
  if (!compact && !recordFilter) return <NotificationList center={center} history={history} unread={unread} />;
  return (
    <section className="coss-ui notification-center" data-slot="notification-center" data-compact={compact || undefined} aria-label="Notifications">
      {compact ? (
        // The preview card already names the screen; the feed adds only its count.
        unread ? <p className="notification-center-count" data-slot="notification-unread-count">{unread} unread</p> : null
      ) : null}
      {/* Quiet records are never in the compact feed (they are not in All). */}
      {compact ? <NotificationFeed records={mainRecordsOf(history)} center={center} compact /> : (
        <RecordViews
          label="Notifications"
          fields={fields}
          records={records}
          identify={(record: NotificationViewRecord) => record.id}
          views={views}
          defaultView="feed"
          rules={activeRules}
          onQueryChange={({rules}) => setActiveRules(rules)}
          savedViews={savedFilters}
          statusField="state"
          preferenceKey="trillion-notifications"
          moreActions={{label: 'Notification actions', icon: 'MoreHorizontal', items: [
            {id: 'read-all', label: 'Mark all as read', icon: 'CheckCheck', disabled: !unread},
            {id: 'clear', label: 'Clear finished', icon: 'ListX', disabled: !history.some((record) => !record.running && !record.kept)},
          ], onAction: (id) => { if (id === 'read-all') center.markAllRead(); else if (id === 'clear') center.clearHistory(); }}}
          rowActions={[
            {id: 'read', label: 'Mark as read', icon: 'Check', appliesTo: (record: NotificationViewRecord) => !record.read,
              run: (ids) => ids.forEach((id) => center.setRead(id, true))},
            {id: 'unread', label: 'Mark as unread', icon: 'CircleDot', appliesTo: (record: NotificationViewRecord) => record.read,
              run: (ids) => ids.forEach((id) => center.setRead(id, false))},
            {id: 'remove', label: 'Remove', icon: 'X', appliesTo: (record: NotificationViewRecord) => !record.running && !record.kept,
              run: (ids) => ids.forEach((id) => center.remove(id))},
          ]}
          {...recordFilter}
          emptyMessage="Nothing here"
        />
      )}
    </section>
  );
}

/** The list with its own head: the name, one key that marks everything read, and the filters that have something in them. */
function NotificationList({center, history, unread}: {center: Center; history: NotificationRecord[]; unread: number}) {
  const [filter, setFilter] = React.useState('all');
  const places = quietPlaceNames(history, words.quiet_place_fallback).map((name) => ({
    id: `place:${name}`, label: name, keep: (record: NotificationRecord) => placeOfRecord(record, words.quiet_place_fallback) === name,
  }));
  const filters = [...FILTERS, ...places].filter(({id, keep}) => id === 'all' || history.some(keep));
  const active = filters.find(({id}) => id === filter) ?? filters[0];
  const key = (label: string, icon: string, press: () => void) => (
    <Button variant="secondary" size="icon" aria-label={label} onClick={press}><NamedIcon name={icon} size="sm" aria-hidden /></Button>
  );
  return h('section', {className: 'coss-ui notification-center', 'data-slot': 'notification-center', 'aria-label': 'Notifications'},
    <Inline className="notification-center-header" justify="between">
      <Text as="h2" variant={null} className="notification-center-title">Notifications</Text>
      <Inline gap="xs">
        {history.some((record) => !record.running && !record.kept) ? key('Clear finished', 'ListX', () => center.clearHistory()) : null}
        {unread ? key(words.read_all, 'Check', () => center.markAllRead()) : null}
      </Inline>
    </Inline>,
    filters.length > 1 ? <SegmentedControl className="notification-center-filters" ariaLabel="Show" items={filters} value={active.id} onValueChange={setFilter} /> : null,
    <NotificationFeed records={history.filter(active.keep)} center={center} />);
}

/** The rows of these records: what is going on now, then the rest by day; the compact feed keeps the latest few of the rest. */
function NotificationFeed({records, center, compact = false}: {records: NotificationRecord[]; center: Center; compact?: boolean}) {
  const rows = notificationRowsOf(records);
  const now = rowsGoingOnNow(rows);
  const rest = rows.filter((row) => !now.includes(row));
  const list = (label: string, shown: NotificationRowEntry[], heading: React.ReactNode = null) => h('section',
    {key: label, className: 'notification-center-group', 'aria-label': label}, heading,
    h('ul', {className: 'notification-center-list'}, shown.map((row) => <SameRows key={row.records[0].id} records={row.records} center={center} compact={compact} />)));
  return h('div', {className: 'notification-center-scroll'},
    now.length ? list('Going on now', now) : null,
    byDay(compact ? rest.slice(0, COMPACT_SETTLED_LIMIT) : rest).map((day) => list(day.label, day.rows,
      <Text as="h3" variant={null} className="notification-center-group-label">{day.label}</Text>)),
    rows.length ? null : <EmptyState icon={<NamedIcon name="Bell" aria-hidden />} title="You’re all caught up" description="Updates about your work show up here as they happen." />);
}
