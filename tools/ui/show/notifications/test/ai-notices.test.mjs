// One row per AI: aiNotice gives the record (key per AI, the state's kind and word, working is the running state), and through
// the real store every state of one AI stays in the same row. No AI or company name is in the helper's code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadBundle } from './bundle-for-test.mjs';

const ai = await loadBundle(fileURLToPath(new URL('../ai-notices.ts', import.meta.url)));
const { createNotificationCenter } = await loadBundle(fileURLToPath(new URL('../notification-center.ts', import.meta.url)));
const source = readFileSync(new URL('../ai-notices.ts', import.meta.url), 'utf8');

test('aiNotice gives the record for a working AI: its key, kind, running state, face and state word', () => {
  const notice = ai.aiNotice({ id: 'a1', name: 'Desk agent', provider: 'provider-x', state: 'working', said: 'Reading the file', at: 500 });
  assert.equal(notice.title, 'Desk agent');
  assert.equal(notice.key, 'ai:a1');
  assert.equal(notice.kind, 'ai-working');
  assert.equal(notice.running, true);
  assert.equal(notice.working, true);
  assert.equal(notice.detail, 'Reading the file');
  assert.deepEqual(notice.face, { id: 'a1', name: 'Desk agent', provider: 'provider-x' });
  assert.equal(notice.chips[0].text, 'Working');
  assert.equal(notice.at, 500);
});

test('an idle AI is settled, its word is Idle now, and a missing words is left out', () => {
  const notice = ai.aiNotice({ id: 'a1', name: 'Desk agent', state: 'idle' });
  assert.equal(notice.kind, 'ai-idle');
  assert.equal(notice.running, false);
  assert.equal('detail' in notice, false);
  assert.equal(notice.chips[0].text, 'Idle now');
  assert.equal(notice.face.provider, null);
});

test('one AI stays one row through working, idle, finished and needs you', () => {
  const center = createNotificationCenter({ now: () => 1000 });
  const emitState = (state, said) => {
    const notice = ai.aiNotice({ id: 'a1', name: 'Desk agent', provider: 'provider-x', state, said });
    center.emit(notice.title, notice);
  };
  emitState('working', 'Reading the file');
  emitState('idle', 'Done for now');
  emitState('finished', undefined);
  emitState('needs-you', 'Which branch should I use?');
  const history = center.history();
  assert.equal(history.length, 1, 'every state is the same row');
  assert.equal(history[0].kind, 'ai-needs-you');
  assert.equal(history[0].detail, 'Which branch should I use?', 'the last thing it said is the detail');
  assert.equal(history[0].visible, true, 'needs you pops up');
  assert.equal(center.unreadCount(), 1);
});

test('the helper names no AI or company', () => {
  assert.doesNotMatch(source, /Claude|Codex|Anthropic|OpenAI|ChatGPT|Gemini|Cursor|Copilot|Mistral|Llama/);
});
