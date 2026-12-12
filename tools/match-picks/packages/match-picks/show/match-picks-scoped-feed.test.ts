// packages/match-picks/show/match-picks-scoped-feed.test.ts
//
// L126 read-path regression guard. A scoped feed delivers every record this package publishes (match/pick/result rows)
// shaped `{record:{address},payload}`, the same shape every other scoped sink emits (see live-match-score,
// service-connections, vision-board).
//
// `readMatchPicksState` (read-match-picks.ts) never reads `row.address` — it only
// reads `row.payload ?? row.value ?? row` and discriminates by `payload.kind` —
// so the wider address-scoped feed still decodes correctly into matches/picks/
// results. The package manifest that wired the sink (packages/match-picks/things-to-store-and-run.json of the retired
// bitfield-packages tree) was never carried into the Workshop, so its wiring checks went with it (dec8-g10, Dec 9 2026).

import { describe, expect, it } from 'vitest';
import { readMatchPicksState } from '../../../read-data/read-match-picks';

describe('a synthetic scoped-feed row decodes through readMatchPicksState (shape compatibility proof)', () => {
  it('extracts pick-match / match-pick / match-pick-result from the {record:{address},payload} shape', () => {
    const scopedFeedRows = [
      { record: { address: 'package::match-picks::match::m1' }, payload: { kind: 'pick-match', matchId: 'm1' } },
      { record: { address: 'package::match-picks::pick::p1' }, payload: { kind: 'match-pick', pickId: 'p1', matchId: 'm1' } },
      { record: { address: 'package::match-picks::result::r1' }, payload: { kind: 'match-pick-result', resultId: 'r1', pickId: 'p1' } },
      // A non-content record under the same address prefix must be ignored by
      // kind, never by address.
      { record: { address: 'package::match-picks::capability' }, payload: { kind: 'bitfield-package-capability', id: 'capability:match-picks' } },
    ];
    const state = readMatchPicksState(scopedFeedRows);
    expect(state.matches).toHaveLength(1);
    expect(state.picks).toHaveLength(1);
    expect(state.results).toHaveLength(1);
  });

  it('an EMPTY scoped feed yields an empty, not crashed, state', () => {
    const state = readMatchPicksState([]);
    expect(state.matches).toEqual([]);
    expect(state.picks).toEqual([]);
    expect(state.results).toEqual([]);
  });
});
