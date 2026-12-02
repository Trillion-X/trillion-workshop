import { loadScreen } from '/pages/tool:screens/load-screen.mjs';
import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { installOwnedScreenLinks } from '../../workspace-screens/web/src/workspace/owned-screen-links';

await startOwnedScreenLook(installOwnedScreenLinks());
await loadScreen({ element: document.querySelector('#screen'), tool: 'tool:keep-goals-and-focus', address: '/pages/tool:keep-goals-and-focus/built/screen.mjs' });
