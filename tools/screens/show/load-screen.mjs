const styleLoads = new WeakMap();
const moduleExtension = /\.m?js$/;
const styleExtension = /\.css$/;

function ownedFile(tool, address, origin, extension) {
  const url = new URL(address, origin);
  if (!/^tool:[a-z0-9][a-z0-9-]*$/.test(tool)
      || url.origin !== origin || url.username || url.password || url.hash
      || /%2f|%5c/i.test(url.pathname)
      || !decodeURIComponent(url.pathname).startsWith(`/pages/${tool}/`)
      || !extension.test(url.pathname)) {
    throw new Error('The screen or shared part must point to a file in its own tool.');
  }
  return url.href;
}

/** The host links its declared styles once per document, even when several screens open together. */
export async function linkSharedStyles(document, parts, origin = document.location.origin) {
  const addresses = parts.map(({ tool, address }) => ownedFile(tool, address, origin, styleExtension));
  const alreadyApplied = new Set(Array.from(document.styleSheets)
    .filter(sheet => !sheet.disabled && ['', 'all'].includes(sheet.media.mediaText))
    .map(sheet => sheet.href));
  let loads = styleLoads.get(document);
  if (!loads) {
    loads = new Map();
    styleLoads.set(document, loads);
  }
  await Promise.all(addresses.map(href => {
    if (loads.has(href)) return loads.get(href);
    if (alreadyApplied.has(href)) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    const ready = new Promise((resolve, reject) => {
      link.addEventListener('load', resolve, { once: true });
      link.addEventListener('error', () => {
        loads.delete(href);
        link.remove();
        reject(new Error(`The shared stylesheet could not load at ${href}.`));
      }, { once: true });
    });
    loads.set(href, ready);
    document.head.append(link);
    return ready;
  }));
}

/** Load a project-owned module into the current document. ES modules share dependencies by URL. */
export async function loadScreen({ element, tool, address, answer, action, sharedStyles = [], origin = globalThis.location.origin }) {
  const module = ownedFile(tool, address, origin, moduleExtension);
  if (sharedStyles.length) await linkSharedStyles(element.ownerDocument, sharedStyles, origin);
  const { mount } = await import(module);
  if (typeof mount !== 'function') throw new Error('The screen does not export mount.');
  return mount(element, { answer, action });
}

// Follow the opened page's composition. Repeated screens can carry different
// inputs at each placement, but their defaults need only one visit.
export async function arrangedPage(program, pathname, authorize, load = loadMount) {
  const roots = program.surfaces.filter(row => row.page_address === pathname);
  if (roots.length !== 1) throw Error('Expected one screen for ' + pathname);
  const byId = new Map(program.surfaces.map(row => [row.id, row]));
  const selected = new Map();
  function arrangement(node) {
    for (const child of node?.children ?? []) arrangement(child);
    for (const item of node?.surfaces ?? []) {
      visit(typeof item === 'string' ? item : item.id);
      arrangement(item.input?.arrangement);
    }
  }
  function visit(id) {
    if (selected.has(id)) return;
    const row = byId.get(id);
    if (!row || !Object.hasOwn(program.mounts, id)) throw Error('Missing page output for ' + id);
    const entry = row.package_entry;
    selected.set(id, entry.entry_name === 'tool-screen'
      ? { ...row, package_entry: { ...entry, entry_name: id } } : row);
    arrangement(row.surface_input?.arrangement);
    for (const lead of row.surface_input?.leads ?? []) visit(lead);
  }
  visit(roots[0].id);
  const offered = [...selected.values()];
  const allows = await authorize(offered);
  if (!offered.every(allows)) throw Error("This arrangement needs access to a screen.");
  const mounts = Object.create(null);
  await Promise.all(offered.map(async row => {
    const mount = await load(program.mounts[row.id]);
    const key = row.package_entry.entry_name;
    if (typeof mount !== 'function' || (mounts[key] && mounts[key] !== mount)) throw Error('Invalid page mount for ' + key);
    mounts[key] = mount;
  }));
  return { first: offered[0], offered, mounts };
}

async function loadMount({ tool, address, name = 'mount', origin = globalThis.location.origin }) {
  const exports = await import(ownedFile(tool, address, origin, moduleExtension));
  if (typeof exports[name] !== 'function') throw new Error('The screen does not export ' + name + '.');
  return exports[name];
}
