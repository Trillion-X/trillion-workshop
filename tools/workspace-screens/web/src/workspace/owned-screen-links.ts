import { PLACEABLE_SURFACE_MIME } from '../../../../ui/show/placeable-surface-intent/placeable-surface-intent';
import program from './native-screen-program.json';

const pages = new Map([
  ['/home', '/pages/tool:keep-goals-and-focus/index.html'],
  ['/menu-bar', '/pages/tool:workspace-screens/menu-bar.html'],
  ['/find', '/pages/tool:find-anything-from-one-box/index.html'],
  ['/look', '/pages/tool:screen-look/index.html'],
]);

export function installOwnedScreenLinks() {
  const visible = program.surfaces.filter(row => row.route_paths?.some(route => pages.has(route)));
  window.addEventListener(PLACEABLE_SURFACE_MIME, event => {
    if (event.defaultPrevented) return;
    const request = (event as CustomEvent).detail;
    const row = visible.find(item => item.id === request?.id);
    const address = row?.route_paths?.map(route => pages.get(route)).find(Boolean);
    if (!address) return;
    event.preventDefault();
    location.assign(address);
  });
  return { [program.address_label]: visible };
}
