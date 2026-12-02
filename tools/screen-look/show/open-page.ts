import { loadScreen } from '/pages/tool:screens/load-screen.mjs';
import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';

await startOwnedScreenLook();
await loadScreen({ element: document.querySelector('#screen'), tool: 'tool:screen-look', address: '/pages/tool:screen-look/built/screen.mjs' });
