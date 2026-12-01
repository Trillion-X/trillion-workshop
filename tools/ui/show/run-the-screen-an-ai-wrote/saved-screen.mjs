import { element, serialise, textOf } from '../server-rendered-page/markup-tree.mjs';

const heading = /^(?:display|heading(?:-[a-z0-9]+)?|title)$/;
const text = value => textOf(typeof value === 'string' ? value.slice(0, 4000) : '');
const catalog = new Map([
  ['Container', (props, children) => element('div', { class: 'screen-group' }, children)],
  ['Card', (props, children) => element('section', { class: 'screen-card' }, children)],
  ['Text', props => element(heading.test(props.variant) ? 'h1' : 'p', {}, [text(props.text)])],
  ['Badge', props => element('span', { class: 'screen-badge' }, [text(props.label)])],
  ['Divider', () => element('hr')],
]);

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

/** Draw a saved parts spec with the shared browser catalog. The spec supplies data. */
export function renderPartsScreen(spec) {
  const elements = spec?.elements;
  let remaining = 200;
  function part(id, depth) {
    if (typeof id !== 'string' || depth > 24 || remaining-- <= 0 || !Object.hasOwn(elements, id)) {
      throw new Error('The screen’s parts could not be read.');
    }
    const { type, props = {}, children = [] } = elements[id];
    const render = catalog.get(type);
    if (!render || !Array.isArray(children) || !props || typeof props !== 'object') {
      throw new Error('This screen names a part this host cannot draw.');
    }
    return render(props, children.map(child => part(child, depth + 1)));
  }
  if (!elements || typeof elements !== 'object' || Array.isArray(elements)) throw new Error('The screen has no parts.');
  return document([element('link', { rel: 'stylesheet', href: '/pages/tool:ui/catalog.css' })],
    [element('main', {}, [part(spec.root, 0)])]);
}

export const sealedPolicy = "default-src 'none'; frame-src about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

/** The custom file travels as data to one opaque-origin browser frame. */
export function sealScreen(html, madeBy) {
  const innerPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
  const guard = serialise(element('meta', { 'http-equiv': 'Content-Security-Policy', content: innerPolicy }));
  const style = element('style', {}, [textOf('body{margin:0}iframe{display:block;border:0;width:100%;height:100vh}')]);
  return document([style], [element('iframe', {
    title: 'Tool screen', sandbox: 'allow-scripts', 'data-made-by': madeBy, srcdoc: guard + html,
  }, [textOf('A browser with frames is needed.')])]);
}
