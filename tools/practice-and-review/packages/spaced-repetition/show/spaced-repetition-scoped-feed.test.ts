// packages/spaced-repetition/show/spaced-repetition-scoped-feed.test.ts
//
// L126 read-path regression guard. A scoped feed delivers every record whose `payload.kind` is one of this package's
// four owned kinds (review-prompt / review-schedule / review-response-request / review-schedule-policy), shaped
// `{record:{address}, payload}` (the shape every scoped sink emits — see live-match-score, match-picks).
// `readSpacedRepetitionState` never reads `row.address`; `payloadFromRow` reads `row.payload ?? row.value ?? row`
// and discriminates by `payload.kind`, so the wider-shaped feed decodes correctly.
// If the reader regresses to reading `row.address`, this test goes red before the live surface silently renders empty
// (the #47-class read-path decode gap where real records disappear with no error). The package manifest that wired the
// sink (packages/spaced-repetition/things-to-store-and-run.json of the retired bitfield-packages tree) was never
// carried into the Workshop, so its wiring checks went with it (dec8-g10, Dec 9 2026).

import { describe, expect, it } from 'vitest';
import { readSpacedRepetitionState } from '../../../read-data/read-spaced-repetition';

describe('a scoped-feed row decodes through readSpacedRepetitionState (shape compatibility proof)', () => {
  it('extracts prompts / schedules / responses from the {record:{address},payload} scoped-feed shape', () => {
    const scopedFeedRows = [
      { record: { address: 'package::spaced-repetition::prompt::p1' }, payload: { kind: 'review-prompt', promptId: 'p1', prompt: 'Split step timing' } },
      { record: { address: 'package::spaced-repetition::schedule::s1' }, payload: { kind: 'review-schedule', promptId: 'p1', dueAt: '2026-07-21T00:00:00Z', state: 'pending' } },
      { record: { address: 'package::spaced-repetition::request::r1' }, payload: { kind: 'review-response-request', requestId: 'r1', promptId: 'p1' } },
      // A non-content record under the same address prefix must be ignored by kind, never by address.
      { record: { address: 'package::spaced-repetition::capability' }, payload: { kind: 'bitfield-package-capability', id: 'capability:spaced-repetition' } },
    ];
    const state = readSpacedRepetitionState(scopedFeedRows);
    expect(state.prompts).toHaveLength(1);
    expect(state.schedules).toHaveLength(1);
    expect(state.responses).toHaveLength(1);
  });

  it('an EMPTY scoped feed yields an empty, not crashed, state', () => {
    const state = readSpacedRepetitionState([]);
    expect(state.prompts).toEqual([]);
    expect(state.schedules).toEqual([]);
    expect(state.responses).toEqual([]);
  });
});
