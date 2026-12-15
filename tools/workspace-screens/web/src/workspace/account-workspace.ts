// src/workspace/account-workspace.ts
//
// PURPOSE
//   The signed-in workspace as files any computer serves (/workspace, scripts/build-workspace.mjs writes its page): it
//   signs in with the account's sign-in tool (account-pass.ts), answers every read at the account's one door
//   (account-door.ts), offers one screen per tool of the account's own catalogue (tools:list, through toolSurfaces), and
//   draws the one composition every whole workspace draws (mount-workspace.ts).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Nothing here names a tool: the sidebar is the catalogue's answer, page by page; a tool added to it is a screen
//      the next time the page reads it.
//   2. The records the arrangement keeps (its layouts, sidebar, looks, the person's own show rules) are rows of one table
//      in the person's own database (sql-records.ts, account-records.json), read and written through the SQL tool with
//      the person's own rights; the saved ones are read once the pass is held, and they fill in place.
//   3. The screens tools offer in their part.json `offers` (Find anything, the message box, Look, ...) are read when the
//      page is built (`offered-screen-rows`, scripts/build-workspace.mjs) and offered before the catalogue's, as the
//      signed-in page's screens answer offered them.
//   4. The workspace draws at once from what the build knows; the pass, the saved records and the catalogue fill in as
//      they arrive (Workspace.reoffer). No door call is sent before the pass is held: the door waits for it.
//   5. The authenticated list supplies the current screen declarations, including withdrawals.

import { readJson, setPageDoor } from '../../../../send-requests-to-an-engine/show/workspace/api';
import './workspace.css';
import { createScreenCatalog, SCREEN_CATALOG_READS } from './screen-catalog.mjs';
import { answerAtTheDoor, answerAtTheFrontDoor } from '../../../../send-requests-to-an-engine/show/workspace/account-door';
import { answerHere } from './account-own-answers';
import { notificationsAnswers } from './account-notifications';
import { keepPersonNotifications } from '../../../../notifications/web/src/workspace/person-notifications';
import { pass, takeCallback } from '../../../../sign-in/show/workspace/account-pass';
import { setLiveChangesOffered } from '../../../../records-door/show/store-changes';
import { setWorkspaceRecordsSource } from '../../../../records-door/show/records-source';
import { accountRecords } from '../../../../records-door/show/workspace/sql-records';
import { runWorkshopTool } from '../../../../send-requests-to-an-engine/show/workspace/workshop-tool-api';
import { answerTargets } from './targets';
import { installScreenRunner } from '../../../../screens/web/src/workspace/screen-runner';
import { screens } from './screen-mounts';
import { offeredScreens, startScreenRecords, type ScreenRow } from '../../../../screens/web/src/workspace/offered-screens';
import { mountWorkspace, newWorkspaceRoot, openSurface } from './mount-workspace';
import { openRouted, routedRequests } from './routed-open.mjs';
import { readStartupRecords, showRecords } from '../../../../records-door/show/records';
import { keepShowRules } from '../../../../decide-when-things-show/web/src/workspace/show-rules-live';
import surfaces from '../../../../keep-and-wake-ai-sessions-on-this-computer/src/workspace/screens.mjs';
import { catalogueRows } from './tool-catalogue-rows.mjs';
import { onKeptAnswerReplaced } from '../../../../ui/show/request/kept-answers.ts';
import { liftOpeningCover } from '../../../../ui/show/thread-cover/thread-cover.mjs';
// The screens every tool offers, read when the page was built (scripts/build-workspace.mjs).
import screensToolsOffer, { rows as rowsToolsOffer, modules } from 'offered-screen-rows';
import { readOfferedAccess, setOfferedRows } from '../../../../screens/web/src/workspace/offered-rows';

type Listed = { tools: { id: string; label?: string; job?: string; screen?: Record<string, unknown> }[]; next?: string | null };
const listPath = (after: string | null) => `/work/api/door/tools:list?input=${encodeURIComponent(JSON.stringify(after ? { after } : {}))}`;
const listed = (after: string | null) => readJson<Listed>(listPath(after));
// Hosted pages use the existing front door. A page that signs in independently
// still uses its own account pass. Do not paint saved data before sign-in.
const { accountSession, signIn } = document.documentElement.dataset;
async function requireAccount() {
  if (!accountSession) return takeCallback().then(() => pass());
  const response = await fetch(accountSession, { cache: 'no-store', mode: 'same-origin' });
  if (response.status !== 401 && !response.ok) throw Error('Account unavailable');
  if (response.ok && (await response.json())?.user?.id) return;
  if (!signIn) throw Error('Sign in unavailable');
  const target = new URL(signIn, location.origin);
  if (target.origin !== location.origin) throw Error('Sign in unavailable');
  target.searchParams.set('next', location.pathname + location.search + location.hash);
  location.replace(target);
  return new Promise<never>(() => {});
}
if (accountSession) setLiveChangesOffered(false); // The account gateway exposes no Worker socket.
const signedIn = requireAccount();
if (accountSession) await signedIn;
else signedIn.catch(() => {});
const answer = accountSession ? answerAtTheFrontDoor : answerAtTheDoor;

const { statement, source } = accountRecords(runWorkshopTool);
const notifications = notificationsAnswers(statement);
setPageDoor(async (path, init) => {
  await signedIn;
  return answerHere(path, init) ?? await notifications(path, init) ?? answer(path, init);
});
setWorkspaceRecordsSource(source);

installScreenRunner(screens, surfaces.address_label);
// Registers every page target at once (targets.ts); the arrangement's own math loads when it is first asked.
void answerTargets().catch(error => console.warn('page targets failed to register', error));

const viewer = { access_refs: [] as string[] };
setOfferedRows(rowsToolsOffer, modules, viewer.access_refs);
const tools: ScreenRow[] = [...(screensToolsOffer as ScreenRow[])];
const offered = offeredScreens(viewer, tools);
// Restore the account before mounting or dispatching the requested address.
// A late layout read would replace the tab the person just asked to open.
const saved = await readStartupRecords().catch(error => {
  console.warn('First records read failed. Drawing without them.', error);
  return {};
});
await startScreenRecords(offered, saved);
// No rules are assigned to this page by an operator: the person's own rules are their records, applied as on every page.
// Resolve the initial rules before the arrangement can accept an address.
// A late change from the full layout to a limited one would discard that open.
await keepShowRules({ rules: [] }).catch(error => console.warn('show rules failed to start', error));
const root = newWorkspaceRoot();
document.body.prepend(root);
const awaitingAddress = location.pathname !== '/' || !!location.search;
const workspace = mountWorkspace(root, offered, { catalogComplete: false, awaitingAddress, persistenceMode: 'shared-engine' });
const requests = () => routedRequests(offered, location.pathname, location.search);
const unavailable = document.createElement('p');
unavailable.setAttribute('role', 'status');
unavailable.textContent = 'This screen isn’t available in this workspace.';
keepPersonNotifications();


// Use the same traversal as an embedded view. A failed page or a repeated
// cursor must never mean that a saved tab has been withdrawn.
let catalogueComplete = false;
const readPage = async (after: string | null) => {
  const page = await listed(after);
  if (!Array.isArray(page?.tools)) throw Error('The account did not return its tools.');
  return { surfaces: catalogueRows(page.tools, screensToolsOffer), next: page.next };
};
const catalog = createScreenCatalog({
  initial: accountSession ? {} : { viewer },
  read: (path: string) => path === SCREEN_CATALOG_READS.viewer ? readOfferedAccess(rowsToolsOffer)
    : path === SCREEN_CATALOG_READS.pursuits ? readJson(path) : readPage(new URL(path, location.origin).searchParams.get('after')),
  offer: ({ viewer: current, tools: rows, pursuits }: { viewer: typeof viewer; tools: ScreenRow[]; pursuits: Record<string, unknown>[] }) => {
    if (viewer.access_refs !== current.access_refs) {
      viewer.access_refs = current.access_refs;
      setOfferedRows(rowsToolsOffer, modules, current.access_refs);
    }
    return offeredScreens(current, [...tools, ...rows], pursuits);
  },
  onChange: (rows: ScreenRow[], state: { complete: boolean }) => {
    catalogueComplete = state.complete;
    offered.splice(0, offered.length, ...rows);
    showRecords({ [surfaces.address_label]: [...offered] });
    workspace.reoffer(offered, { catalogComplete: catalogueComplete });
    if (state.complete && awaitingAddress && !requests().length) root.prepend(unavailable);
    else unavailable.remove();
    if (state.complete || rows.length) liftCover();
  },
  onError: (error: unknown) => console.warn('The screen list is incomplete.', error),
});
const readCatalogue = () => catalog.takeTools(readPage(null));
const firstPath = listPath(null);
onKeptAnswerReplaced(path => { if (path === firstPath) void readCatalogue(); });
// The screens this page's address names open once the arrangement takes them: a screen the catalogue offers later still
// opens at its address (routed-open.mjs).
openRouted(requests, openSurface, () => catalogueComplete);

// The opening cover (thread-cover.mjs, drawn by the page's first bytes) lifts once the first catalogue page is drawn, or
// at the latest COVER_MOST_MS after the page started, whatever the reads are doing.
const COVER_MOST_MS = 8000;
let lifted = false;
const liftCover = () => { if (!lifted) { lifted = true; document.getElementById('loading')?.remove(); void liftOpeningCover(); } };
setTimeout(liftCover, COVER_MOST_MS);

if (accountSession) void catalog.readViewer();
void catalog.readPursuits();
void readCatalogue();
