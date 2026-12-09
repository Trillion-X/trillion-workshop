// packages/ai-agent-profile/show/mount-agent-card-input.ts
//
// What the agent card's mount (mount-agent-card.tsx) reads from its two inputs, as pure functions: the published-records
// feed as a record list, and the agent id the card was mounted for. They sit apart from the mount so they can be tested
// without drawing anything.
import type { PublishedRecord } from '../read-data/read-ai-agent-profiles';

/** Coerce whatever the published-records input yields into a record array. The
 *  feed may arrive as a bare array or wrapped ({records}/{items}/{value}); this
 *  normalizes all shapes so the reader (which filters by kind+shape) is robust. */
export function toPublishedRecords(raw: unknown): PublishedRecord[] {
  if (Array.isArray(raw)) return raw as PublishedRecord[];
  if (raw && typeof raw === 'object') {
    const carrier = raw as Record<string, unknown>;
    for (const key of ['records', 'items', 'value', 'published']) {
      const v = carrier[key];
      if (Array.isArray(v)) return v as PublishedRecord[];
    }
  }
  return [];
}

/** Pull the agent id this card was mounted for out of the opaque surfaceInput. */
export function readAgentId(surfaceInput: unknown): string | null {
  if (surfaceInput && typeof surfaceInput === 'object' && !Array.isArray(surfaceInput)) {
    const id = (surfaceInput as Record<string, unknown>).agentId;
    if (typeof id === 'string' && id.trim().length > 0) return id;
  }
  return null;
}
