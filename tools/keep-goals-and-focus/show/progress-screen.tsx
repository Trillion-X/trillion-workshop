// tools/keep-goals-and-focus/show/progress-screen.tsx
//
// PURPOSE
//   Progress (tool:screen-progress): every number the person moves toward their goals, each from its owner's rows and
//   naming its source: the distance to each money goal, today's inputs against their daily targets, the content pipeline
//   by step, and the funnel stage by stage with the share each stage keeps from the one before, each over time.
//   The address is the state: /progress, /progress/<part>, /progress/<part>/<reading>, /progress/<part>/<reading>/<range>
//   (the surface's route_input `view` holds what follows /progress/), and back and forward walk it without a reload.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The kept answer (one record of the person's own records, progress-sources.json answer_record) draws at once from
//      one read; every reading is read again only when that answer is older than refresh_after_minutes, and the new
//      answer is kept once, never per view.
//   2. A source not read shows as not read, never as zero; a reading's source and why sit behind its info mark.
//   3. No words on the screen but the names of its things (the parts' names and each reading's own name) and numbers;
//      every word is progress-sources.json's or a reading row's (read-data/progress-answer.mjs shapes the rows).
//   4. Drawn only with shared parts: CollectionHeader, DashboardStats and ChartPlacement (tools/ui).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { DashboardPiece, DashboardStats, type DashboardStat } from '../../ui/show/dashboard/index.ts';
import { ChartPlacement } from '../../ui/show/chart/ChartPlacement.tsx';
import { valueReader } from '../../ui/show/chart/chart-from-records.ts';
import { CollectionHeader } from '../../ui/show/collection-header/index.ts';
import { runWorkshopTool } from '../../send-requests-to-an-engine/show/workspace/workshop-tool-api.ts';
import { readRecord, writeRecords } from '../../records-door/show/workspace/records-door.ts';
import { ownerPlaceOf } from '../../settings/web/src/workspace/owner-place.ts';
import type { ScreenProps } from '../../organize-the-sidebar/show/workspace/lazy-screen.ts';
import sources from '../read-data/progress-sources.json';
import { progressAnswer } from '../read-data/progress-answer.mjs';

type Row = { at: string | null; key: string | null; value: number };
type Target = { state: string; value?: number; by?: string | null; why?: string | null; source?: string } | null;
type Reading = {
  id: string; part: string; name: string; unit: string; source: string; state: 'read' | 'not-read' | 'failed'; why?: string | null;
  rows?: Row[]; days?: Record<string, number>; figure?: number | null; today?: number;
  target: Target; kept_from?: { id: string; share: number | null };
};
type Answer = { read_at: string; today: string; parts: Record<string, Reading[]> };
export type View = { part?: string; reading?: string; range?: string };
type Placement = React.ComponentProps<typeof ChartPlacement>['placement'];

const words = sources.words;
const partNames = words.parts as Record<string, string>;
const kinds = sources.value_kinds as Record<string, string>;

// Every statement runs at the account's door with its own time limit, so no read holds a database.
async function runSql(credential_name: string, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const ran = await runWorkshopTool<{ rows?: Record<string, unknown>[] }>(sources.tool, { credential_name, sql, params, statement_timeout_ms: sources.statement_timeout_ms });
  if (ran.error || !Array.isArray(ran.result?.rows)) throw new Error(ran.error || words.unreadable);
  return ran.result.rows;
}
// Where the person's readings are: the `progress` role of their owner-places record (tools/settings owner-place.ts).
async function progressCredential(): Promise<string> {
  const place = await ownerPlaceOf<{ credential_name?: string }>(sources.role);
  if (!place?.credential_name) throw new Error(words.unreadable);
  return place.credential_name;
}
const todayIn = (zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
function answerOf(value: unknown): Answer | null {
  let parsed = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch { parsed = null; } }
  return parsed && typeof parsed === 'object' && 'parts' in parsed ? (parsed as Answer) : null;
}

/** Every reading read again: each statement at its own connection, all at once, shaped and kept as the one answer
 *  record the next open draws first. */
async function readEveryReading(): Promise<Answer> {
  const readings = await runSql(await progressCredential(), sources.readings_sql);
  const answers: Record<string, { result?: unknown; error?: string }> = {};
  await Promise.all(readings.filter(row => row.sql && row.credential_name).map(async row => {
    try { answers[String(row.id)] = { result: { rows: await runSql(String(row.credential_name), String(row.sql)) } }; }
    catch (cause) { answers[String(row.id)] = { error: cause instanceof Error ? cause.message : String(cause) }; }
  }));
  const answer = progressAnswer({ readings, answers, today: todayIn(sources.time_zone), read_at: new Date().toISOString() }) as Answer;
  await writeRecords([{ id: sources.answer_record.id, type: sources.answer_record.type, value: answer as unknown as Record<string, unknown> }], { quiet: true });
  return answer;
}

/** The kept answer at once, in one read of the person's records, then a fresh one when it has expired (invariant 1). */
function useProgress(): { answer: Answer | null; error: string | null } {
  const [answer, setAnswer] = React.useState<Answer | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    let live = true;
    (async () => {
      const kept = answerOf(await readRecord(sources.answer_record.id, sources.answer_record.type));
      if (kept && live) setAnswer(kept);
      const age = kept ? Date.now() - new Date(kept.read_at).getTime() : Infinity;
      if (!(age <= sources.refresh_after_minutes * 60_000)) {
        const fresh = await readEveryReading();
        if (live) setAnswer(fresh);
      }
    })().catch(cause => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, []);
  return { answer, error };
}

/** The view a path names: what follows the route, cut into part, reading and range. */
export function viewOf(path: string): View {
  const rest = path.startsWith(sources.route) ? path.slice(sources.route.length) : path;
  const [part, reading, range] = rest.split('/').filter(Boolean).map(decodeURIComponent);
  return { ...(part ? { part } : {}), ...(reading ? { reading } : {}), ...(range ? { range } : {}) };
}
export const pathOf = (view: View) => [sources.route, ...[view.part, view.reading, view.range].filter(Boolean).map(one => encodeURIComponent(one!))].join('/');
const onRoute = () => location.pathname === sources.route || location.pathname.startsWith(`${sources.route}/`);

/** The view held in the address while the screen is on its own route, and in memory where it is placed elsewhere. */
function useView(start: View): [View, (next: View) => void] {
  const [view, setView] = React.useState<View>(() => (onRoute() ? viewOf(location.pathname) : start));
  React.useEffect(() => {
    const moved = () => { if (onRoute()) setView(viewOf(location.pathname)); };
    window.addEventListener('popstate', moved);
    return () => window.removeEventListener('popstate', moved);
  }, []);
  const go = React.useCallback((next: View) => {
    if (onRoute()) history.pushState(null, '', pathOf(next));
    setView(next);
  }, []);
  return [view, go];
}

const readerOf = (reading: Reading) => valueReader(kinds[reading.unit] ?? 'number');
const pointsOf = (reading: Reading) => Object.entries(reading.days ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([day, value]) => ({ t: Date.parse(`${day}T12:00:00Z`), value }));

/** The one figure a reading stands at: an input's today against its daily target, any other reading's figure (its
 *  latest day when days hold running totals, else its whole) against its target, with the share a people stage keeps
 *  from the one before. */
export function figureOf(reading: Reading): string {
  if (reading.state !== 'read') return words.not_read;
  const read = readerOf(reading);
  const now = reading.part === 'input' ? reading.today ?? 0 : reading.figure ?? 0;
  const target = reading.target?.state === 'read' && typeof reading.target.value === 'number' ? `${words.of}${read.short(reading.target.value)}` : '';
  const kept = reading.kept_from?.share != null ? `${words.kept}${Math.round(reading.kept_from.share * 100)}%` : '';
  return `${read.short(now)}${target}${kept}`;
}
const sourceWords = (reading: Reading) => [reading.source, reading.why, reading.target?.source].filter(Boolean).join(' · ');

function Part({ part, readings, go, alone }: { part: string; readings: Reading[]; go: (view: View) => void; alone: boolean }) {
  const stats: DashboardStat[] = readings.map(reading => ({
    id: reading.id, label: reading.name, value: figureOf(reading), points: pointsOf(reading),
    ...(kinds[reading.unit] === 'money' ? {} : { unit: kinds[reading.unit] }),
    open: { label: words.open, run: () => go({ part, reading: reading.id }) },
  }));
  const title = partNames[part] ?? part;
  return (
    <>
      {alone ? null : <CollectionHeader title={title} onAction={() => go({ part })} />}
      <DashboardStats stats={stats} />
    </>
  );
}

function ReadingView({ reading, range, go }: { reading: Reading; range?: string; go: (view: View) => void }) {
  const dated = (reading.rows ?? []).some(row => row.at);
  const target = reading.target?.state === 'read' && typeof reading.target.value === 'number' ? reading.target.value : null;
  const placement = {
    id: reading.id, value_kind: kinds[reading.unit] ?? 'number',
    ...(dated ? { ...sources.dated, ranges: sources.ranges, ...(range ? { range } : {}) } : sources.keyed),
    ...(target === null ? {} : { lines: [{ id: 'target', label: reading.name, value: target }] }),
  } as Placement;
  return reading.state === 'read'
    ? <ChartPlacement placement={placement} records={reading.rows ?? []} kept={range ? { range } : undefined}
        onPlacementChange={next => go({ part: reading.part, reading: reading.id, ...(next.range ? { range: next.range } : {}) })} />
    : <DashboardStats stats={[{ id: reading.id, label: reading.name, value: words.not_read }]} />;
}

export function ProgressScreen({ start }: { start: View }) {
  const { answer, error } = useProgress();
  const [view, go] = useView(start);
  const reading = view.reading ? Object.values(answer?.parts ?? {}).flat().find(one => one.id === view.reading) : undefined;
  const parts = sources.parts.filter(part => answer?.parts?.[part]?.length && (!view.part || view.part === part));
  const up = view.reading ? { part: view.part } : {};
  const title = reading?.name ?? (view.part ? partNames[view.part] ?? view.part : words.title);
  return (
    <DashboardPiece>
      <CollectionHeader title={title}
        {...(reading ? { info: { label: reading.name, text: sourceWords(reading) } } : {})}
        actions={view.part ? [{ id: 'back', label: words.back, icon: 'ArrowLeft' }] : []}
        onAction={() => go(up)} />
      {error && !answer ? <DashboardStats stats={[{ id: 'error', label: words.unreadable, value: words.not_read }]} /> : null}
      {reading ? <ReadingView reading={reading} range={view.range} go={go} />
        : parts.map(part => <Part key={part} part={part} readings={answer!.parts[part]} go={go} alone={Boolean(view.part)} />)}
    </DashboardPiece>
  );
}

/** The screen module's mount (show/progress-mount.tsx): `surfaceInput.view` is what follows /progress/ in the address. */
export function mountProgressScreen(element: HTMLElement, { surfaceInput }: ScreenProps = {}): () => void {
  const root = createRoot(element);
  root.render(<ProgressScreen start={viewOf(`${sources.route}/${String(surfaceInput?.view ?? '')}`)} />);
  return () => root.unmount();
}
