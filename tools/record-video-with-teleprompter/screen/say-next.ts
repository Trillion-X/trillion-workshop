// tools/record-video-with-teleprompter/screen/say-next.ts
//
// PURPOSE
//   The Say next screen (tool:screen-say-next-on-camera, /prompt): one card with the words to say on camera next, as big
//   as a phone mirrored into a teleprompter can show them, and nothing else on the screen. The card is forced: there is
//   no list; the only ways on are "I recorded this" (the row is marked recorded once and the next card comes) and skip
//   (the skip is kept on the row as DATA, say-next.json `skipped`, and the row goes behind every row not skipped yet).
//   The rows, their order and the writes are say-next.json's, and the connection is the `say-next` role of the person's
//   owner-places record (tools/settings owner-place.ts, the one road a screen finds its data by); every read and write is one run of
//   tool:run-sql-in-my-database at the door the page is served at (send-requests-to-an-engine runWorkshopTool), as the
//   signed-in person.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The only words on the screen are the words to say: no label, count, task type, channel or client (the person's
//      rule, Dec 13 2026). The controls are icons, named for a screen reader only.
//   2. No SQL here: the statements are say-next.json's DATA.
//   3. A card the door refused to mark stays on the screen with the failed mark; nothing is dropped unwritten.
//   4. The queue's `low` and `minutes_left` (say-next.json) are kept on the screen element as data attributes, so the
//      page tells a reader when fewer than a day of words is left, and a writer reads the same answer from the rows.

import { runWorkshopTool } from '../../send-requests-to-an-engine/show/workspace/workshop-tool-api';
import { ownerPlaceOf } from '../../settings/web/src/workspace/owner-place.ts';
import data from './say-next.json' with { type: 'json' };

type Card = { id: string; kind: string; task_type: string; lines: string[] | string; skips: number; minutes_left: number | string; low: boolean };
type Rows<T> = { rows: T[] };

const ICONS: Record<string, string> = {
  mirror: 'M12 3v18M8 7l-4 5 4 5M16 7l4 5-4 5',
  back: 'M15 5l-7 7 7 7',
  skip: 'M9 5l7 7-7 7',
  mark: 'M5 12.5l4.5 4.5L19 7.5',
  busy: 'M12 4a8 8 0 1 0 8 8',
  failed: 'M12 7v6m0 4h.01M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0',
};

function icon(name: string, extra = ''): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `say-next-icon ${extra}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

function button(id: string, words: string, ...icons: SVGSVGElement[]): HTMLButtonElement {
  const made = document.createElement('button');
  made.type = 'button';
  made.className = 'say-next-act';
  made.dataset.act = id;
  made.setAttribute('aria-label', words);
  made.append(...icons);
  return made;
}

/** Where the rows live: the `say-next` role of the person's owner-places record, read once for the page. */
let place: Promise<{ credential_name?: string } | null> | null = null;
const connection = async () => {
  place ??= ownerPlaceOf<{ credential_name?: string }>(data.role);
  const found = (await place)?.credential_name;
  if (!found) { place = null; throw new Error(`The owner-places record names no ${data.role} place.`); }
  return found;
};
const run = async <T>(sql: string, params: unknown[]): Promise<T[]> =>
  (await runWorkshopTool<Rows<T>>(data.tool, { credential_name: await connection(), sql, params })).result?.rows ?? [];

const linesOf = (card: Card | undefined): string[] => {
  if (!card) return [];
  const lines = Array.isArray(card.lines) ? card.lines : JSON.parse(card.lines || '[]');
  return lines.filter((line: unknown): line is string => typeof line === 'string' && line.trim() !== '');
};

/** Mount the screen into `element`; the page's one export (the module kind's contract). */
export function mount(element: HTMLElement): () => void {
  const words = data.words;
  document.title = words.title;
  const view = document.createElement('main');
  view.className = 'say-next';
  view.dataset.mirrored = String(localStorage.getItem('say-next-mirrored') === 'true');
  const heading = Object.assign(document.createElement('h1'), { className: 'say-next-unseen', textContent: words.heading });
  const mirror = button('mirror', words.mirror, icon('mirror'));
  const back = button('back', words.back, icon('back'));
  const skip = button('skip', words.skip, icon('skip'));
  const controls = document.createElement('div');
  controls.className = 'say-next-controls';
  controls.append(mirror, back, skip);
  const said = document.createElement('div');
  said.className = 'say-next-words';
  said.setAttribute('aria-live', 'polite');
  const recorded = button('recorded', words.recorded, icon('mark', 'mark'), icon('busy', 'busy'), icon('failed', 'failed'));
  recorded.classList.add('say-next-recorded');
  recorded.dataset.state = 'ready';
  const doneRow = document.createElement('div');
  doneRow.className = 'say-next-done';
  doneRow.append(recorded);
  view.append(heading, controls, said, doneRow);
  element.replaceChildren(view);

  let cards: Card[] = [];
  let at = 0;
  const shown: string[] = [];
  const show = () => {
    const now = cards[at];
    said.replaceChildren(...linesOf(now).map(line => Object.assign(document.createElement('p'), { textContent: line })));
    recorded.disabled = !now;
    skip.disabled = !now;
    back.disabled = shown.length === 0;
    recorded.dataset.state = 'ready';
    view.dataset.low = String(now?.low ?? true);
    view.dataset.minutesLeft = String(now?.minutes_left ?? 0);
    if (now) view.dataset.prompt = now.id; else delete view.dataset.prompt;
  };
  const read = async () => {
    const id = cards[at]?.id;
    cards = await run<Card>(data.read, [data.words_a_minute, data.goal_minutes_a_day]);
    const kept = id ? cards.findIndex(card => card.id === id) : -1;
    at = kept >= 0 ? kept : 0;
    show();
  };
  const leave = (id: string) => {
    cards = cards.filter(card => card.id !== id);
    at = Math.min(at, Math.max(cards.length - 1, 0));
    show();
  };

  const setMirror = (on: boolean) => {
    view.dataset.mirrored = String(on);
    mirror.setAttribute('aria-pressed', String(on));
    localStorage.setItem('say-next-mirrored', String(on));
  };
  setMirror(view.dataset.mirrored === 'true');
  mirror.addEventListener('click', () => setMirror(view.dataset.mirrored !== 'true'));
  skip.addEventListener('click', async () => {
    const now = cards[at];
    if (!now || skip.dataset.state === 'busy') return;
    skip.dataset.state = 'busy';
    try {
      await run(data.skipped, [now.id]);
      shown.push(now.id);
      const skipped = { ...now, skips: now.skips + 1 };
      cards = [...cards.filter(card => card.id !== now.id), skipped];
      at = Math.min(at, cards.length - 1);
      show();
    } finally { delete skip.dataset.state; }
  });
  back.addEventListener('click', () => {
    const id = shown.pop();
    const found = id ? cards.findIndex(card => card.id === id) : -1;
    if (found >= 0) at = found;
    show();
  });
  recorded.addEventListener('click', async () => {
    const now = cards[at];
    if (!now || recorded.dataset.state === 'busy') return;
    recorded.dataset.state = 'busy';
    try {
      await run(data.recorded, [now.id]);
      leave(now.id);
    } catch { recorded.dataset.state = 'failed'; }
  });
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'ArrowRight' || event.key === ' ') { event.preventDefault(); skip.click(); }
    else if (event.key === 'ArrowLeft') back.click();
    else if (event.key === 'Enter') recorded.click();
  };
  addEventListener('keydown', keys);
  show();
  // A first read the door did not answer leaves the empty card and is asked again on the minute below.
  void read().catch(() => {});
  // New prompts land all day: read again every minute without moving off the card on the screen.
  const again = setInterval(() => { void read().catch(() => {}); }, 60_000);
  return () => { clearInterval(again); removeEventListener('keydown', keys); };
}
