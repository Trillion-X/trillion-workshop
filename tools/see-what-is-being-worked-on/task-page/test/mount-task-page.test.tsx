import React, { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mount } from '../show/mount-task-page';

vi.mock('../show/task-page', () => ({
  TaskPage: ({ data, choice }: any) => <div>
    <span data-testid="shown-work">{data.tasks[0].title}</span>
    {choice?.items.map((item: any) => <button key={item.id} onClick={() => choice.onValueChange(item.id)}>{item.label}</button>)}
  </div>,
}));
const body = (title: string) => JSON.stringify({ tasks: [{ id: title, title }], changes: [{ task: title, at: '2026-12-12T09:00:00Z' }], statuses: [] });
let host: HTMLElement, cleanup: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-12T09:00:00Z'));
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear(); history.replaceState(null, '', '/');
  host = document.createElement('div'); document.body.append(host);
});
afterEach(async () => {
  await act(async () => cleanup?.());
  cleanup = undefined; host.remove(); vi.restoreAllMocks(); vi.useRealTimers();
});
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });

test('a failed refresh retains useful work with its actual last-read time and clears on identical recovery', async () => {
  let failing = false;
  const ask = vi.fn(async () => { if (failing) throw new Error('offline'); return body('original work'); });
  await act(async () => { cleanup = mount(host, { dataUrl: '/work', intervalMs: 1000, ask }); });
  expect(host.textContent).toContain('original work');
  expect(host.querySelector('[role="status"]')).toBeNull();
  failing = true; await tick();
  expect(host.textContent).toContain('original work');
  expect(host.textContent).toContain('could not refresh');
  expect(host.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-12T09:00:00.000Z');
  failing = false; await tick();
  expect(host.textContent).toContain('original work');
  expect(host.querySelector('[role="status"]')).toBeNull();
});

test('an answer still in flight for an old choice cannot replace the newly selected work', async () => {
  let oldAnswer: ((text: string) => void) | undefined;
  let aReads = 0;
  const ask = vi.fn(async (url: string) => {
    if (url === '/choices') return JSON.stringify([{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]);
    if (url === '/work?scope=a') {
      if (++aReads === 1) return body('work A');
      return new Promise<string>(resolve => { oldAnswer = resolve; });
    }
    return body('work B');
  });
  await act(async () => { cleanup = mount(host, { dataUrl: '/work', intervalMs: 1000, choices: { url: '/choices', param: 'scope', ariaLabel: 'Scope' }, ask }); });
  expect(host.textContent).toContain('work A');
  await tick();
  await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === 'B')!.click(); });
  expect(host.textContent).toContain('work B');
  await act(async () => { oldAnswer!(body('late stale A')); });
  expect(host.textContent).toContain('work B');
  expect(host.textContent).not.toContain('late stale A');
});

test('one unresolved read does not create overlapping polling requests', async () => {
  let answer: ((text: string) => void) | undefined;
  const ask = vi.fn(() => new Promise<string>(resolve => { answer = resolve; }));
  await act(async () => { cleanup = mount(host, { dataUrl: '/work', intervalMs: 1000, ask }); });
  await tick(); await tick();
  expect(ask).toHaveBeenCalledTimes(1);
  await act(async () => { answer!(body('first answer')); });
  expect(host.textContent).toContain('first answer');
});

