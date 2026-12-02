/** Attach styles from a loaded Screen Look module under the page's style policy. */
export function attachLookStyle(doc: Document, name: string, css: string): () => void {
  const Sheet = doc.defaultView?.CSSStyleSheet;
  if ('adoptedStyleSheets' in doc && typeof Sheet?.prototype.replaceSync === 'function') {
    const sheet = new Sheet();
    sheet.replaceSync(css);
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
    return () => { doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter(current => current !== sheet); };
  }
  const style = doc.createElement('style');
  style.setAttribute(name, '');
  style.textContent = css;
  doc.head.append(style);
  return () => style.remove();
}
