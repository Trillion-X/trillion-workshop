import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  askCurrentItemsForBlankPalette,
  makeListCurrentItemsRequest,
} from '../../find-anything-from-one-box/do-work/ask-current-items-ranked-by-text';

// What the palette's own '#workspace-records' is in Node (tools/find-anything-from-one-box/package.json `imports`).
vi.mock('../../find-anything-from-one-box/read-data/records-in-node.mjs', () => ({ sendRequestToBitfieldTarget: vi.fn() }));
import { sendRequestToBitfieldTarget } from '../../find-anything-from-one-box/read-data/records-in-node.mjs';

describe('blank command palette listing', () => {
  beforeEach(() => vi.mocked(sendRequestToBitfieldTarget).mockReset());

  it('asks only the bounded current-item listing owner', async () => {
    vi.mocked(sendRequestToBitfieldTarget).mockResolvedValueOnce({ items: [] });
    await askCurrentItemsForBlankPalette(12);
    expect(sendRequestToBitfieldTarget).toHaveBeenCalledWith({
      target: 'slot::find-current-items',
      payload: { operation: 'find-current-items', in: 'published-record', limit: 12 },
    }, undefined);
  });

  it('has no text parameter and cannot become a nonblank fetch-all path', () => {
    expect(makeListCurrentItemsRequest(7)).toEqual({
      operation: 'find-current-items', in: 'published-record', limit: 7,
    });
    expect(Object.keys(makeListCurrentItemsRequest(7))).not.toContain('query');
  });
});
