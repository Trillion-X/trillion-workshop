// tools/ui/show/notifications/notification-kinds.ts
//
// PURPOSE
//   The kind table as one reader: notification-kinds.json (this folder) merged with the kinds the work-waiting part
//   adds. The store asks it where a kind goes (its place), the rows ask it for a quiet kind's filter name, and the parts
//   ask it for a kind's icon and tone. No kind name is written here.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Pure data reading: no React, no DOM, no store. Every answer comes from the JSON rows.
//   2. An unknown kind answers the fallback: its icon and tone, the main place, no filter name. Never null for a tone.

import kindsData from './notification-kinds.json' with { type: 'json' };
import waitingOnYou from '../../../what-is-waiting-on-me/web/src/waiting-on-you.json' with { type: 'json' };

export type GatedWords = { title: string; detail: string };
export type KindRow = { icon?: string; tone?: string; place?: string; place_name?: string; needs?: boolean; doing?: string; gate_words?: GatedWords };

/** The shared words the notification parts draw (notification-kinds.json `words`). */
export const words = kindsData.words as {
  together_unit: string;
  together: string;
  since: string;
  show_all: string;
  show_fewer: string;
  read_all: string;
  quiet_place_fallback: string;
  ai_states: Record<string, string>;
};

export const kindRows = {
  ...kindsData.kinds,
  ...(waitingOnYou as { presentation: { notification_kinds: Record<string, KindRow> } }).presentation.notification_kinds,
} as Record<string, KindRow>;

/** Tone words a kind's tone turns into on a glance row (`listing_tones`). */
export const glanceTones = kindsData.listing_tones as Record<string, string>;
export const fallbackAppearance = { icon: kindsData.fallback.icon, tone: kindsData.fallback.tone };
export const defaultGateWords = kindsData.default_gate_words as GatedWords;

/** The resolved look of a kind: its row's icon and tone, or the fallback. */
export function kindAppearance(kind?: string | null): { icon: string; tone: string } {
  const row = kind ? kindRows[kind] : undefined;
  return { icon: row?.icon ?? fallbackAppearance.icon, tone: row?.tone ?? fallbackAppearance.tone };
}

/** Where a kind's notifications go: `quiet` (kept in the center only) or `main` (the default). */
export function placeOf(kind?: string | null): 'main' | 'quiet' {
  return (kind ? kindRows[kind]?.place : undefined) === 'quiet' ? 'quiet' : 'main';
}

export const isQuietKind = (kind?: string | null): boolean => placeOf(kind) === 'quiet';

/** Whether a kind asks the person for something (its row's `needs`): such rows come first within their day, and the
 *  running ones lead the live section. Decided by the flag, never by the tone. */
export const needsOf = (kind?: string | null): boolean => (kind ? kindRows[kind]?.needs === true : false);

/** What the one on a kind's row does now, as a state word of the face rows (its row's `doing`), or null. */
export const doingOf = (kind?: string | null): string | null => (kind ? kindRows[kind]?.doing : undefined) ?? null;

/** The name of a quiet kind's filter (its row's `place_name`), or null when the row names none. */
export function placeNameOf(kind?: string | null): string | null {
  return (kind ? kindRows[kind]?.place_name : undefined) ?? null;
}
