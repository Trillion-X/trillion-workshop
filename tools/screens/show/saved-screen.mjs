import { element, serialise, textOf } from '../../ui/show/server-rendered-page/markup-tree.mjs';

/** Open a saved A2UI file with the host's boot module, which supplies its catalog. */
export function a2uiDocument(messages, tool, module) {
  if (typeof module !== 'string' || !module.startsWith(`/pages/${tool}/`)
      || !/^(?:\/[a-zA-Z0-9_:-]+)+\/[a-zA-Z0-9_.-]+\.m?js$/.test(module)) {
    throw new Error('The A2UI boot module must belong to the screen’s tool.');
  }
  return '<!doctype html>' + serialise(element('html', { lang: 'en' }, [
    element('head', {}, [
      element('meta', { charset: 'utf-8' }),
      element('meta', { name: 'viewport', content: 'width=device-width,initial-scale=1' }),
      element('title', {}, [textOf('Tool screen')]),
    ]),
    element('body', {}, [
      element('main', { id: 'screen' }, [textOf(' ')]),
      element('template', { id: 'a2ui-messages' }, [textOf(JSON.stringify(messages))]),
      element('script', { type: 'module', src: module }, [textOf(' ')]),
    ]),
  ]));
}

