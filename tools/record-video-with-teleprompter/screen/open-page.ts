// tools/record-video-with-teleprompter/screen/open-page.ts
// Opens the Say next page (index.html in this tool's pages folder): the person's look, then the screen (built/say-next.mjs)
// with its stylesheet (say-next.css), the way every owned page opens (tools/screens/show/load-screen.mjs).
import { loadScreen } from '/pages/tool:screens/load-screen.mjs';
import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { installOwnedScreenLinks } from '../../screens/show/owned-screen-links';

const TOOL = 'tool:record-video-with-teleprompter';
await startOwnedScreenLook(installOwnedScreenLinks());
await loadScreen({
  element: document.querySelector('#screen'),
  tool: TOOL,
  address: `/pages/${TOOL}/built/say-next.mjs`,
  sharedStyles: [{ tool: TOOL, address: `/pages/${TOOL}/say-next.css` }],
});
