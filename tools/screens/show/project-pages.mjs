import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { a2uiDocument } from './saved-screen.mjs';
import { isA2UIv09 } from './a2ui-messages.mjs';

const cardName = 'what-this-tool-does-and-how-to-run-it.json';
const toolAddress = /^tool:([a-z0-9][a-z0-9-]*)$/;
const filePart = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u;
const maxBytes = 32 * 1024 * 1024;
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.wasm', 'application/wasm'],
  ['.txt', 'text/plain; charset=utf-8'],
]);
const headers = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; base-uri 'none'; object-src 'none'; img-src 'self' data:; frame-ancestors 'self'; form-action 'self'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};
const htmlType = 'text/html; charset=utf-8';
const missing = () => new Response('This tool has no screen at that address.', { status: 404, headers });
const customPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

async function documentFor(body, screen, contentType, address, { acceptCustomScreen, partsFor }) {
  const response = (data, type, policy = headers['content-security-policy']) =>
    new Response(data, { headers: { ...headers, 'content-type': type, 'content-security-policy': policy } });
  if (screen === undefined || screen?.level === 1) return response(body, contentType);
  if (screen?.level === 2 && contentType === 'application/json') {
    const messages = JSON.parse(body);
    if (!isA2UIv09(messages)) return missing();
    const module = await partsFor?.(address);
    if (module) return response(a2uiDocument(messages, address.tool, module), htmlType);
    return response(body, contentType);
  }
  if (screen?.level === 3 && contentType === htmlType
      && typeof screen.made_by === 'string' && screen.made_by.trim() && acceptCustomScreen) {
    const digest = `1f:${bytesToHex(blake3(body))}`;
    if (await acceptCustomScreen({ ...address, madeBy: screen.made_by, blake3: digest }) === true) {
      return response(body, htmlType, customPolicy);
    }
  }
  return missing();
}

async function inside(parent, child) {
  const target = await realpath(child);
  const fromParent = relative(parent, target);
  if (!fromParent || isAbsolute(fromParent) || fromParent.split(sep)[0] === '..') {
    throw new Error('This file is outside its tool folder.');
  }
  return target;
}

/** A customer project finds a tool by name inside the folder holding its tool copies. */
export function projectTool(toolsFolder) {
  return async id => {
    const name = toolAddress.exec(id)?.[1];
    if (!name) return null;
    const tools = await realpath(toolsFolder);
    const root = await inside(tools, join(tools, name));
    // A link to a different tool in the same project cannot claim that tool's files.
    if (root !== join(tools, name)) return null;
    const card = await inside(root, join(root, cardName));
    const declaration = JSON.parse(await readFile(card, 'utf8'));
    const row = declaration.records?.find(record => record.payload?.id === id && record.payload.invoke?.pages)?.payload
      ?? declaration;
    return { name, root, row };
  };
}

/** The host finds the tool. This tool alone interprets its declaration and serves its files. */
export async function openProjectPage(findTool, id, path, options = {}) {
  const name = toolAddress.exec(id)?.[1];
  if (!name || !Array.isArray(path) || !path.length
      || path.some(part => typeof part !== 'string' || !filePart.test(part))) return missing();

  try {
    const tool = await findTool(id);
    const pages = tool?.row?.invoke?.pages;
    if (!pages || name !== tool.name || pages.package !== name || typeof pages.folder !== 'string'
        || !pages.folder.split('/').every(part => filePart.test(part))) return missing();
    const root = await realpath(tool.root);
    const folder = join(root, pages.folder);
    if (await inside(root, folder) !== folder) return missing();
    const namedPath = join(folder, ...path);
    const file = await inside(folder, namedPath);
    if (file !== namedPath) return missing();
    const contentType = contentTypes.get(extname(file).toLowerCase());
    if (!contentType) return missing();

    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) return missing();
      const body = Buffer.alloc(stat.size);
      for (let offset = 0; offset < body.length;) {
        const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
        if (!bytesRead) return missing();
        offset += bytesRead;
      }
      const requested = path.join('/');
      const screen = Object.hasOwn(pages.screens ?? {}, requested) ? pages.screens[requested] : undefined;
      if (requested.endsWith('.custom.html') && screen?.level !== 3) return missing();
      return await documentFor(body, screen, contentType, { tool: id, path: requested }, options);
    } finally {
      await handle.close();
    }
  } catch {
    return missing();
  }
}
