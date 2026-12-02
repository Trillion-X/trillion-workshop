import assert from 'node:assert/strict';
import test from 'node:test';
import { askCurrentItemsForBlankPalette } from '../do-work/ask-current-items-ranked-by-text.ts';
import { askPaletteBulkActionDescriptors, runPaletteBulkAction } from '../do-work/ask-palette-bulk-actions-by-descriptor.ts';

test('Find reads from its window and sends effects through the supplied action', async () => {
  const signal = new AbortController().signal;
  const items = [{ id: 'invoice:385', label: 'Invoice' }];
  const results = await askCurrentItemsForBlankPalette(12, signal, async (request, wait) => {
    assert.equal(wait, signal);
    assert.deepEqual(request, {
      target: 'slot::find-current-items',
      payload: { operation: 'find-current-items', in: 'published-record', limit: 12 },
    });
    return { items };
  });
  assert.deepEqual(results.reply, { items });
  const [descriptor] = await askPaletteBulkActionDescriptors(['Invoices'], signal, async () => ({
    items: [{
      kind: 'palette-bulk-action-descriptor', id: 'review', group: 'Invoices', label: 'Review',
      dispatch: { target: 'slot::workflow', definition_id: 'action:review', selected_field: 'items' },
    }],
  }));
  assert.ok(descriptor);
  const calls: unknown[] = [];
  assert.deepEqual(await runPaletteBulkAction(descriptor, items, async request => calls.push(request)), { ok: true, error: null });
  assert.deepEqual(calls, [{
    target: 'slot::workflow',
    payload: { operation: 'execute_definition', definition_id: 'action:review', input: { items } },
  }]);
});
