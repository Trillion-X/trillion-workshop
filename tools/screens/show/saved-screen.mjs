/** Open a saved A2UI file with the host's boot module, which supplies its catalog. */
export function a2uiDocument(messages, tool, module) {
  if (typeof module !== 'string' || !module.startsWith(`/pages/${tool}/`)
      || !/^(?:\/[a-zA-Z0-9_:-]+)+\/[a-zA-Z0-9_.-]+\.m?js$/.test(module)) {
    throw new Error('The A2UI boot module must belong to the screen’s tool.');
  }
  // The template carries JSON text. Escape characters the HTML parser would interpret.
  const json = JSON.stringify(messages).replaceAll('&', '\\u0026').replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tool screen</title></head>
<body><main id="screen"></main><template id="a2ui-messages">${json}</template><script type="module" src="${module}"></script></body>
</html>`;
}
