import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readSidebarWidthRows, sidebarAllows, sidebarSettingsAtWidth, sidebarSettingsForPerson, SIDEBAR_SWITCHES } from './sidebar-settings.ts';

const rows = readSidebarWidthRows(JSON.parse(readFileSync(new URL('./sidebar-settings-by-width.json', import.meta.url), 'utf8')).rows);
const PHONE = 390;
const DESKTOP = 1440;

test('with the rule off, a phone gets the width rows unchanged', () => {
  for (const off of [undefined, false, null, 'yes', 1]) {
    assert.deepEqual(sidebarSettingsForPerson(rows, PHONE, off), sidebarSettingsAtWidth(rows, PHONE));
  }
  const phone = sidebarSettingsForPerson(rows, PHONE, false);
  assert.equal(sidebarAllows(phone, SIDEBAR_SWITCHES.hide), false);
  assert.equal(sidebarAllows(phone, SIDEBAR_SWITCHES.stayOpen), false);
});

test('with the rule on, a phone gets the same switches as the desktop', () => {
  assert.deepEqual(sidebarSettingsForPerson(rows, PHONE, true), sidebarSettingsForPerson(rows, DESKTOP, true));
  const phone = sidebarSettingsForPerson(rows, PHONE, true);
  assert.equal(sidebarAllows(phone, SIDEBAR_SWITCHES.hide), true);
  assert.equal(sidebarAllows(phone, SIDEBAR_SWITCHES.stayOpen), true);
});

test('a window wider than every width row is the same with the rule on or off', () => {
  assert.deepEqual(sidebarSettingsForPerson(rows, DESKTOP, true), sidebarSettingsForPerson(rows, DESKTOP, false));
});
