import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { mountCommandPaletteScreen } from '/pages/tool:find-anything-from-one-box/built/screen.mjs';

await startOwnedScreenLook();
mountCommandPaletteScreen(document.querySelector('#screen'));
