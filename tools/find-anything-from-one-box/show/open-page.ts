import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { mountCommandPaletteScreen } from '/pages/tool:find-anything-from-one-box/built/screen.mjs';
import { installOwnedScreenLinks } from '../../workspace-screens/web/src/workspace/owned-screen-links';

await startOwnedScreenLook(installOwnedScreenLinks());
mountCommandPaletteScreen(document.querySelector('#screen'));
