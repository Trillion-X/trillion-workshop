// Every tool id a `transport: "engine"` DNS provider sends to is one its server lists, or the failure says which in plain words.
// `listed` is the key of each tool in the engine's tools:list answer for https://mcp.namecheap.com/mcp as read on Dec 9 2026
// (the server lists wrapper tools and runs domains_list, dns_records_* through catalog_execute_*).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineToolIdsOf, unresolvedEngineTools } from '../../move-the-public-door/do-work/portable-dns-cutover.mjs';
import { provider } from '../../move-the-public-door/test/namecheap-world.mjs';

const listed = ['catalog_discover', 'catalog_execute_read', 'catalog_execute_sensitive_write', 'catalog_execute_write', 'domain_purchase_link', 'domain_register', 'domains_check_availability'].map(id => `mcp.namecheap.com/${id}`);

test('the published Namecheap description sends only to tools its server lists', () => {
  assert.deepEqual(engineToolIdsOf(provider).sort(), ['mcp.namecheap.com/catalog_execute_read', 'mcp.namecheap.com/catalog_execute_sensitive_write', 'mcp.namecheap.com/catalog_execute_write']);
  assert.equal(unresolvedEngineTools(provider, listed), '');
});

test('a description that names a tool the server does not list fails in plain words', () => {
  const old = structuredClone(provider);
  for (const asked of Object.values(old.requests)) delete asked.via;
  const said = unresolvedEngineTools(old, listed);
  assert.match(said, /Namecheap DNS \(MCP\) sends to mcp\.namecheap\.com\/domains_list, .*which the server at https:\/\/mcp\.namecheap\.com\/mcp does not list/);
});
