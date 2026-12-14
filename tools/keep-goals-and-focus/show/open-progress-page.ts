// tools/keep-goals-and-focus/show/open-progress-page.ts
//
// PURPOSE
//   Opens the numbers-against-goals page (show/progress.html): the owned screen look first, then the screen module.
//   The front door sends /progress and every /progress/* address to this one page, so the screen reads its view from
//   location.pathname and keeps it there with pushState; the page passes nothing else.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { loadScreen } from '/pages/tool:screens/load-screen.mjs';
import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';

await startOwnedScreenLook();
await loadScreen({ element: document.querySelector('#screen'), tool: 'tool:keep-goals-and-focus', address: '/pages/tool:keep-goals-and-focus/built/progress.mjs' });
