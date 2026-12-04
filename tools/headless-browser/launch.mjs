// Every Chromium a script or test starts on this computer uses the shared
// admission queue and the quiet switches so it cannot prompt for keychain use.
// This is the one place a Playwright browser is launched (test/every-browser-launch-is-quiet.test.mjs refuses a launch anywhere
// else): a browser started outside admission is an outside browser to every admitted one, which then waits up to
// admission.json's outside_browser_wait_minutes (Dec 3 2026: the design judges' browsers held a site release's share
// cards 10 minutes, twice).
//   launchChromium({ type?, admission?, ...playwright launch options })
//   launchPersistentChromium(profile, { type?, admission?, ...options })
// `type` is the Playwright browser type to start when the caller resolves Playwright itself (playwright-core, a site build's own
// copy); without it Playwright's chromium is imported when the first browser starts, so a program that never opens one never
// loads Playwright.
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { acquireBrowserAdmission } from './admission.mjs';

export const quietSwitches = JSON.parse(readFileSync(new URL('./quiet-switches.json', import.meta.url), 'utf8')).switches;

const quiet = (options = {}) => ({ ...options, args: [...quietSwitches, ...(options.args ?? [])] });

// A run told a proxy (HTTPS_PROXY, as the engine tells every run that holds may_reach) sends the browser's traffic through it,
// loopback included: Chromium does not read that setting itself, and the engine's sandbox lets the run reach nothing
// else, so without this every page fails with net::ERR_NAME_NOT_RESOLVED. The same rule devtools.mjs applies.
export function proxied(options = {}, env = process.env) {
  const server = env.HTTPS_PROXY || env.https_proxy;
  if (!server || options.proxy) return options;
  return { ...options, proxy: { server, bypass: '<-loopback>' } };
}

async function launchWithAdmission(start, options, closeEvent) {
  const { admission: requestedAdmission, type, ...playwrightOptions } = options ?? {};
  const guardPriority = Number(process.env.TRILLION_BROWSER_ADMISSION_PRIORITY ?? 0);
  const release = await acquireBrowserAdmission({ priority: guardPriority, ...requestedAdmission });
  try {
    const browserType = type ?? (await import('playwright')).chromium;
    const opened = await start(browserType, quiet(proxied(playwrightOptions)));
    let released = false;
    const finish = () => {
      if (released) return;
      released = true;
      void release().catch(() => {});
    };
    opened.once(closeEvent, finish);
    return opened;
  } catch (error) {
    await release();
    throw error;
  }
}

/**
 * The executable a run's fetched program is found by: the first file named `name` on PATH that can be run, or undefined.
 * The engine puts a fetched program's folder on the run's PATH, so a row that fetches a headless shell finds it here.
 */
export function onThisPath(name, path = process.env.PATH ?? '') {
  for (const folder of path.split(':')) {
    if (!folder) continue;
    const file = join(folder, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* not in this folder */ }
  }
  return undefined;
}

/** chromium.launch with quiet switches and exclusive local-browser admission. */
export const launchChromium = (options = {}) => launchWithAdmission((type, settings) => type.launch(settings), options, 'disconnected');

/** chromium.launchPersistentContext with quiet switches and exclusive local-browser admission. */
export const launchPersistentChromium = (profile, options = {}) =>
  launchWithAdmission((type, settings) => type.launchPersistentContext(profile, settings), options, 'close');
