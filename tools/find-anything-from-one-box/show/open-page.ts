import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { mountCommandPaletteScreen } from '/pages/tool:find-anything-from-one-box/built/screen.mjs';
import { hasLocalScreenAnswers, readLocalScreenAnswer } from '../../workspace-screens/web/src/workspace/local-screen-answers';
import { readLocalMentions } from '../../workspace-screens/web/src/workspace/mentions';
import searchWords from '../../workspace-screens/web/src/workspace/search-words.json';
import type { SearchAnswer } from '../../workspace-screens/web/src/workspace/search-results';
import { installOwnedScreenLinks } from '../../workspace-screens/web/src/workspace/owned-screen-links';

await startOwnedScreenLook(installOwnedScreenLinks());
mountCommandPaletteScreen(document.querySelector('#screen'), {
  sources: hasLocalScreenAnswers() ? { search: 'tool:your-files', mentions: 'tool:send-one-message-to-all-of-my-ais-at-once', calendar: 'tool:answer-the-calendar-page-route' } : {},
  async answer(source: string, input: Record<string, string>) {
    if (source === 'calendar') return readLocalScreenAnswer('find.calendar', { from: input.from, to: input.to });
    if (source === 'mentions') return readLocalMentions(input.q, input.kinds?.split(','));
    if (source !== 'search') throw new Error('This window does not offer that Find source.');
    const files = await readLocalScreenAnswer<Pick<SearchAnswer, 'question' | 'results' | 'pending' | 'unavailable'>>(
      'find.files', { question: input.q, limit: Number(input.limit) },
    );
    return { ...files, places: [{ id: 'name', label: searchWords.file_names }], sources: [] };
  },
});
