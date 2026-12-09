import { startOwnedScreenLook } from '/pages/tool:screen-look/built/start-owned-screen-look.mjs';
import { startAlone } from '/pages/tool:workspace-screens/built/menu-bar.mjs';
import { mount as mountHomeCard } from '/pages/tool:keep-goals-and-focus/built/home-card.mjs';
import { mount as mountGreeting } from '/pages/tool:keep-goals-and-focus/built/menu-greeting.mjs';
import { mountNotificationPanel } from '/pages/tool:ui/built/notification-panel.mjs';
import { mountScreensTogether } from '/pages/tool:screens/built/screens-together.mjs';
import { installScreenRunner, mountScreen } from '../../screens/web/src/workspace/screen-runner';
import { setPageDoor } from '../../send-requests-to-an-engine/show/workspace/api';
import { standForHost } from '../../screens/web/src/workspace/host-channel';
import { readLocalScreenAnswer } from '../../ui/show/local-screen-answers/local-screen-answers';
import screens from '../../screens/web/src/workspace/native-screen-program.json';

standForHost();
const routes = ['/menu-bar', '/notifications', '/always-recording', '/tray'];
const cards = ['greeting', 'needle-mover', 'workstreams', 'waiting'];
const homeCard = (row: typeof screens.surfaces[number]) => cards.includes(row.surface_input?.card ?? '');
const offered = screens.surfaces.filter(row => row.route_paths?.some(path => routes.includes(path))
  || row.package_entry?.entry_name === 'screens-together' || homeCard(row))
  .map(row => row.package_entry?.entry_name === 'tool-screen'
    ? { ...row, package_entry: { ...row.package_entry, entry_name: row.id } } : row);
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

const first = offered.find(row => row.route_paths?.includes('/menu-bar'));
if (!first) throw new Error('The menu bar screen has no row.');
const mounts = { [first.id]: mountGreeting, 'screens-together': mountScreensTogether, notifications: mountNotificationPanel };
for (const row of offered) if (homeCard(row)) mounts[row.id] = mountHomeCard;
installScreenRunner(mounts, screens.address_label);
await startAlone({ row: first, input: null }, offered, { place: mountScreen, nativeNotices: true });
