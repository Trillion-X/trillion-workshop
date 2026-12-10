// tools/screens/show/guide-boot.ts
//
// The boot of the one guide page (show/guide.html): wear the person's Screen Look, then load this tool's guide page
// entry (built/guide.mjs from web/src/workspace/guide-page.ts), which reads the row its address names.

import { loadScreen } from '/pages/tool:screens/load-screen.mjs';
import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { installOwnedScreenLinks } from './owned-screen-links';

await startOwnedScreenLook(installOwnedScreenLinks());
await loadScreen({ element: document.querySelector('#screen'), tool: 'tool:screens', address: '/pages/tool:screens/built/guide.mjs' });
