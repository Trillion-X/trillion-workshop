/** Load a project-owned module into the current document. The host supplies the answer and allowed actions. */
export async function loadScreen({ element, tool, address, answer, action, origin = globalThis.location.origin }) {
  const url = new URL(address, origin);
  const path = decodeURIComponent(url.pathname);
  if (!/^tool:[a-z0-9][a-z0-9-]*$/.test(tool)
      || url.origin !== origin || url.username || url.password || url.hash
      || !path.startsWith(`/pages/${tool}/`) || !/\.m?js$/.test(path)) {
    throw new Error('The screen must point to a module in its own tool.');
  }
  const { mount } = await import(url.href);
  if (typeof mount !== 'function') throw new Error('The screen does not export mount.');
  return mount(element, { answer, action });
}
