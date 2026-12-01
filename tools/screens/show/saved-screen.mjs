import { element, serialise, textOf } from '../../ui/show/server-rendered-page/markup-tree.mjs';

/** A tool registers its own entries. The spec can select an entry by name and pass it data. */
export function screenCatalog(entries) {
  const catalog = new Map();
  for (const { id, render } of entries) {
    if (typeof id !== 'string' || !id.trim() || typeof render !== 'function' || catalog.has(id)) {
      throw new Error('Each catalog entry needs a unique name and a renderer.');
    }
    catalog.set(id, render);
  }
  return catalog;
}

function document(head, body) {
  return '<!doctype html>' + serialise(element('html', { lang: 'en' }, [
    element('head', {}, [
      element('meta', { charset: 'utf-8' }),
      element('meta', { name: 'viewport', content: 'width=device-width,initial-scale=1' }),
      element('title', {}, [textOf('Tool screen')]),
      ...head,
    ]),
    element('body', {}, body),
  ]));
}

/** Draw a saved parts spec using the entries and stylesheet supplied by its host. */
export function renderPartsScreen(spec, { catalog, stylesheet } = {}) {
  const elements = spec?.elements;
  let remaining = 200;
  function part(id, depth) {
    if (typeof id !== 'string' || depth > 24 || remaining-- <= 0 || !Object.hasOwn(elements, id)) {
      throw new Error('The screen’s parts could not be read.');
    }
    const { type, props = {}, children = [] } = elements[id];
    const render = catalog?.get(type);
    if (!render || !Array.isArray(children) || !props || typeof props !== 'object') {
      throw new Error('This screen names a part this host cannot draw.');
    }
    return render(props, children.map(child => part(child, depth + 1)));
  }
  if (!elements || typeof elements !== 'object' || Array.isArray(elements)) throw new Error('The screen has no parts.');
  const head = [];
  if (stylesheet !== undefined) {
    if (typeof stylesheet !== 'string' || !/^\/pages\/tool:[a-z0-9-]+\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.css$/.test(stylesheet)) {
      throw new Error('The catalog stylesheet needs its own tool page address.');
    }
    head.push(element('link', { rel: 'stylesheet', href: stylesheet }));
  }
  return document(head, [element('main', {}, [part(spec.root, 0)])]);
}

