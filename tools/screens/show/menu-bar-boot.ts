import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { startAlone } from '/pages/tool:screens/built/menu-bar.mjs';
import { arrangedPage } from '/pages/tool:screens/load-screen.mjs';
import { installScreenRunner, mountScreen } from '../web/src/workspace/screen-runner';
import { setPageDoor } from '../../send-requests-to-an-engine/show/workspace/api';
import { standForHost } from '../web/src/workspace/host-channel';
import { readLocalScreenAnswer } from '../../ui/show/local-screen-answers/local-screen-answers';
import { declaredSurfaceOffered } from './placeable-surface-intent/placeable-surface-record';
import { readSurfaceAccess } from '../web/src/workspace/offered-rows';
import screens from '../web/src/workspace/native-screen-program.json';

standForHost();
const { first, offered, mounts } = await arrangedPage(screens, location.pathname, async rows => {
  const { access_refs } = await readSurfaceAccess(rows);
  return row => declaredSurfaceOffered(row, access_refs);
});
await startOwnedScreenLook({ [screens.address_label]: offered });

const actions = new Map([
  ['tool:say-what-the-menu-bar-mark-shows', 'menu.glance'],
  ['tool:name-my-next-commitment', 'menu.next-commitment'],
]);
setPageDoor(async (path, init) => {
  if (path !== '/work/api/door/tools:run' || typeof init.body !== 'string') {
    return { status: 404, body: { error: 'This screen cannot read that address on this Mac.' } };
  }
  const { tool, input } = JSON.parse(init.body);
  const action = actions.get(tool);
  if (!action) return { status: 403, body: { error: 'This screen cannot run that tool.' } };
  const result = await readLocalScreenAnswer(action, input);
  return { status: 200, body: { tool, exit_code: 0, result } };
});

installScreenRunner(mounts, screens.address_label);
await startAlone({ row: first, input: null }, offered, { place: mountScreen, nativeNotices: true });
