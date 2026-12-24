// tools/ui/show/notifications/ai-notices.ts
//
// PURPOSE
//   One row per AI in the notification center, kept up to date in place. Each state an AI goes through (working, idle,
//   finished, needs you, said something) is the same row: its key is the AI's id, so the center updates that row, and
//   the last thing the AI said is its detail. The helper only builds the input; the caller emits it:
//     const notice = aiNotice({id, name, provider, state, said, at});
//     center.emit(notice.title, notice);
//
// NON-NEGOTIABLE INVARIANTS
//   1. No AI's or company's name is in this file: the name, the provider and the words come in from the caller.
//   2. The look of a state is DATA: its kind is `ai-<state>` and its row lives in notification-kinds.json, its words in
//      `words.ai_states`. A state with no row draws with the fallback and shows its own word.
//   3. Working is the only state that is running (it has no end until the AI says so); every other state is settled.

import {kindAppearance, words} from './notification-kinds.ts';
import type {NotificationInput} from './notification-center.ts';

export interface AiNoticeInput {
  /** The AI's own id: every state of one AI is the same row, and its face is always the same one. */
  id: string;
  /** The AI's name as the person knows it, drawn as the row's title. */
  name: string;
  /** The provider's name, so its mark leads the row when the shipped registry knows it. */
  provider?: string | null;
  /** The state word the AI is in now: working, idle, finished, needs-you or said. */
  state: string;
  /** The last thing the AI said, drawn as the row's detail. */
  said?: string | null;
  /** When the state began (ms since the epoch); defaults to now. */
  at?: number;
}

/** The notification input for one AI's row: emit it with its title. */
export function aiNotice({id, name, provider, state, said, at}: AiNoticeInput): NotificationInput & {title: string} {
  const working = state === 'working';
  const kind = `ai-${state}`;
  return {
    title: name,
    key: `ai:${id}`,
    kind,
    ...(said ? {detail: said} : {}),
    face: {id, name, provider: provider ?? null},
    working,
    running: working,
    // The state's word, in the state's own tone, so the row shows what the AI is doing as a badge.
    chips: [{text: words.ai_states[state] ?? state, tone: kindAppearance(kind).tone}],
    ...(at !== undefined ? {at} : {}),
  };
}
