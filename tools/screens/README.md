# Screens

The optional screen foundation. Projects own their screen files. A host loads a built screen by its address, asks this tool to draw a saved parts spec, or admits reviewed custom code by the file's identity.

- `show/project-pages.mjs` serves files from the owning tool's declared folder in a Node host.
- `do-work/build-owned-page.mjs` compiles a single browser entry from its owning tool. Pass the host’s esbuild function, the tool folder, its entry and an output directory. The `shared` map names the page address for each imported shared part. The compiler returns files and a source list. Write the files with the owning page and serve each shared part at its declared address.
- `show/load-screen.mjs` imports one tool's browser module into the current document. The host gives it the answer and the actions it may request. Shared imports keep their own addresses.
- `show/a2ui.ts` exposes CopilotKit's `createCatalog` and mounts a saved A2UI v0.9 message array with CopilotKit's React renderer. Each owning tool supplies its own catalog as Zod props, descriptions and drawers. The page handler returns the original JSON or opens a browser document with an owner-supplied boot module through `partsFor`.

The upstream renderer files and CopilotKit's license in `show/vendor/a2ui-renderer` were copied from CopilotKit revision `abc6807f35865e043c498398e3080f137ddbdad9`. The local barrel supplies an empty catalog for the upstream optional fallback. The browser uses `@a2ui/web_core` 0.10.4 through its v0.9 entry and React 18 or 19 with Zod 3.

Save a level-2 screen as one A2UI v0.9 message array in the tool's `show/` folder. Give `createSurface.catalogId` the ID passed to `createCatalog` in that tool's own code. Its browser entry passes the saved array, catalog and action handler to `mountA2UIScreen`.

To open the `balance` tool's screen directly, save `balance/show/index.json`. Give the tool card's `invoke.pages` the package `balance`, the folder `show` and `"screens": { "index.json": { "level": 2 } }`. A Node host routes `/pages/tool:balance/index.json` to `openProjectPage(projectTool(toolFolder), 'tool:balance', ['index.json'], { partsFor })`. `partsFor` supplies the address of the boot module in `balance/show/`. When there is no boot module, the route returns the original JSON.

A Next.js app can use this page handler in `app/pages/[tool]/[...path]/route.js`. Pass
`projectTool` the directory holding the copied tool folders. Resolve it from the app's directory.
Set the route's runtime to Node.js and include the screen owners' `show/` files and cards in
the deployment's output file tracing. Compile the catalog entry with the automatic JSX
runtime so that the CopilotKit renderer gets React's JSX helpers. Read the saved array
from `document.querySelector('#a2ui-messages').content.textContent` and pass it to the renderer.
The owning tool keeps the boot module beside the saved spec and supplies its catalog there.

Choose the Screen Look in the host and load its module once as a shared part. A tool's own catalog can draw with the shared Card component. Labels and amounts use the host's `--font-primary` token.

Open a saved screen by its own address when checking its look. `mountA2UIScreen` wears the host's Screen Look itself before it draws (`/pages/tool:screen-look/built/start-owned-screen-look.mjs`: the shared sheets, the fonts and the chosen look), unless the page already wears one; a host that serves no Screen Look there keeps the styles its boot module links. In the browser, check that the displayed text computes to `SF Pro Text` with the default Screen Look and that the shared module is fetched once when two screens are on one page.

In a Node host, `acceptCustomScreen` receives the tool ID, path, maker and
SHA-256 digest. Return true only for the file the project owner approved.
The approved page opens directly and its script can handle local input.
The response gives it a separate browser origin, so it cannot use the
host application's browser storage or read its cookies with JavaScript.

A direct tool address can be the first page a visitor opens. Open that address when no arrangement is present.

The native host links the optional `screens` feature. It uses the same card
declaration and serves addresses on the local listener. For a saved spec in
that host, add `boot` to its `invoke.pages.screens` entry and name a browser
module relative to that tool’s declared page folder.

Edit either copy, here or in the Workshop. On each landing, workflow:keep-tool-copies-in-step offers the change to the other copy (written through `tools/published-tools.json`'s projection) and lands it through that repository's landing queue; its landing receipt tells when the copy reaches main. The optional Rust library that serves those files on the Mac stays with its native host in `tools/screens/crates/local`. Project copies update through their registry receipts. Keep the approval next to the host that uses it so a project copy can set its own policy.

The screen tool’s card serves `show/load-screen.mjs` at `/pages/tool:screens/load-screen.mjs`. The file is the shared browser loader. An app can link it at that address from any tool’s boot module.

The native host can open a reviewed level-3 HTML file directly. Its tool card
declares the file as level 3 and records its `made_by`. The computer owner
keeps an array of approvals in `approved-screen-files.json` beside its computer
config. Each entry names `tool`, `path`, `made_by`, and the file’s lowercase
`sha256`. The native host reads this file at startup and compares the bytes
on every load. A direct reviewed document can render and respond to local input.
It has its own browser origin and cannot use the signed-in page’s storage
or call the account door. To wear a shared look, the approval can name one
`stylesheet` as a literal `/pages/tool:<style-owner>/...css` address. The document
links that sheet using a standard `<link rel="stylesheet">`. The native host
allows that one loopback CSS address, with the same script and account rules.
Composing another maker’s code alongside signed-in screens requires a separate
admission path for its actions.

When changing reviewed HTML, approve the new file digest before testing its page address. The prior digest only approves the previous bytes.

The host can pass shared CSS as `sharedStyles: [{ tool, address }]` to `loadScreen`.
Use the stylesheet owner's `/pages/tool:<name>/...` address. The loader waits for
the sheet before mounting and reuses a global sheet already applied by the window.

Keep a stable page address when rebuilding an entry. Open the owner’s page URL directly and verify the response before opening it in an arrangement. Change the owning tool’s card if the entry moves.

A browser entry exports `mount(element, { answer, action })`. The host supplies
the initial answer and the function that handles requests from this screen.
Keep those requests in the host-provided function so the same entry works
in both a Mac window and a standalone web app.

## Drawing a screen from what it declares, moved from the retired workspace app (dec8-d7, Dec 9 2026)

Files under `web/src/workspace/`, public in `part.json` where other tools import them. The tool screen that uses them (`/use/<tool>`) is the page's `tool-screen` entry.

| File | Purpose |
|------|---------|
| `screen-module-address.mjs` | The two names a screen module (a tool's own screen code, `scripts/screen-modules.mjs`) is reached by: `screenModuleSpecifier({ package, entry })`, what the page's import map names a module built with the page (`@trillion-screen/<tool folder>/<file>`), and `moduleAddress(bundle, file)`, where a kept bundle's file is served (`/workshop/modules/<bundle>/<file>`). `tool-screen.tsx` opens a screen row of the page's own that is a module by the first name with no Workshop read, so it opens on every plan and in every space. |
| `parts-screen.tsx` | `mountPartsScreen(element, { call, requests })`: a screen made of shared parts (src/screen-spec.mjs), drawn whole from a saved tool (`show`) or line by line while an AI writes it (`push`, `end`; the chat view hands it make_screen's growing arguments). Each element subscribes to its own entry and its part's declared props (`declared-parts.ts`, tools/ui/declared-props.json); an element no line changed is not drawn again; a part that is unknown, fails its props, holds itself or throws shows the fallback in its own place. Presses run `setState` or a declared request through `call`, and reads fill state from declared GET requests (again after each press and store change). `test/parts-screen-browser.test.mjs`, `test/make-screen-view-browser.test.mjs`. |
| `declared-parts.ts` | `declaredComponents`: the component of each row of tools/ui/declared-props.json, by its name (both ways checked by `test/screen-spec.test.mjs`), so a page drawing parts screens carries only those parts. |
| `declared-request.ts` | `declaredCall(requests, surfaceInput, name, input)`: one request a saved screen declares (module or parts), checked and built by the shared request owner (module-surface-requests.mjs) and sent as a typed resource operation or to its fixed workspace route through `api.ts`; only reads retry. |
| `offered-rows.ts` | The screen rows tools offer in their part.json, as the page was given them at its entry (a page served from files reads them when built: the build's `offered-screen-rows` `rows`); `tool-screen.tsx` opens such a row from here, since an offered screen is not one of the account's catalogue tools. A page given none finds none. |

## The tool screen (/use/<tool>), moved from the retired workspace app (dec8-d7, Dec 9 2026)

Files under `web/src/workspace/`; the offer row `tool:screen-use-tool` (app-entry `tool-screen`) is in `part.json` `offers`, and the page's screen mounts open `tool-screen.tsx`, public here.

| File | Purpose |
|------|---------|
| `automation-preview-source.tsx` | The one source for the shared automation hover card: reads `/work/api/workflows/preview/<id>` (a board source), draws it as a still picture of the board (`board-of.tsx` `BoardStill`), opens it in the Automations editor tab (`openAutomation`). Imported by the Automations list and the guide screens. `backingOn` waits at most `BACKING_WAIT_MS` (3 s) for the automations behind a screen, so a slow listing never holds the screen. |
| `tool-screen.tsx` | A tool's own screen (`/use/<tool>`): any Workshop tool opens here, drawn by its `screen.kind` (a tool whose descriptor declares no `screen` has none: its job is done on the screen that already hosts it or by the person's AI; `web-address`: its own hosted frontend; `app-entry`: an existing Trillion screen; `module`: the tool's own screen code, its bundle imported from `/workshop/modules/<bundle>/<file>` when it opens and mounted with the tab's input, sharing the page's React, parts and helpers through the page's import map, `scripts/screen-modules.mjs`; `parts`: a screen made of shared parts, `spec` drawn by `parts-screen.tsx` with no code of its own). src/work-workshop.mjs `toolSurfaces` makes every tool that declares a `screen.kind` a screen row whose id is the tool id, and surfaces.json's `Your tools` list holds those rows by a rule (`holds`), so a tool appears in the sidebar, tabs and saved layouts with no row written for it. The tool's description is answered from the copy this device kept and drawn again when the store describes it differently; a description that could not be read shows that failure with Try again (`test/tool-screen-read-failure.test.mjs`), and "This tool has no screen here" is said of a tool whose description declares no screen. A screen row of the page's own (`module` or `app-entry`) opens straight from its row with no Workshop read, so a space's place naming one (spaces-screen.tsx) opens on every plan. |
| `web-address-screen.tsx` | The `web-address` tool screen the shared guide draws, fetched by `tool-screen.tsx` the first time one opens, so a module or workspace screen never carries the guide. |

## The Mac menu bar panel's page, moved from the retired workspace app (dec8-d7, Dec 9 2026)

`show/menu-bar.html` loads `built/menu-bar.css` and `built/menu-bar-boot.mjs` (from `show/menu-bar-boot.ts`), which starts `built/menu-bar.mjs` (from `web/src/workspace/alone-page.tsx`, with `alone-page.css`); both are this tool's `workspace_pages` outputs, served at `/pages/tool:screens/menu-bar.html`, the address the Mac app opens. `alone-page.tsx` is public for the signed-in page's `main.tsx`.

| File | Purpose |
|------|---------|
| `alone-page.tsx` | A screen shown alone (the Mac menu bar panel at `/menu-bar`, words in `src/alone-page.json`): one screen at a time with a back step, mounted through the same screen runner (`screen-runner.ts`) as the full page, so a screen made of screens (Home, the menu bar panel's Now) draws its pieces; an arranged screen fills the window and scrolls inside its panes. The host's own controls (shortcut, menu bar item, Set up this Mac) never share the window with the screen: they are the Settings Menu bar page (`settings-pages.tsx`), which the host opens in place by its address (`/settings?page=menubar&alone=1`, the Mac item's menu row), with Back. |

## The guide page: every guide screen at one address (dec8-d6, Dec 9 2026)

A guide screen is a row, never a page. `show/guide.html` loads `built/guide-boot.mjs` (from `show/guide-boot.ts`), which wears the Screen Look and loads `built/guide.mjs` (from `web/src/workspace/guide-page.ts`) through `load-screen.mjs`. The page reads the row its address names, `/pages/tool:screens/guide.html?row=<row id>`, from `native-screen-program.json`, and mounts the one guide renderer with that row's input; every other word of the address is the screen's own input (a decision's `id`). `show/owned-screen-links.ts` opens every guide row at that address, so the 14 guide offers, each a row in its owner's `part.json`, need no page of their own.

| File | Purpose |
|------|---------|
| `guide-page.ts` (+ `guide-page.json`) | The guide page entry: `guideRowOf(address)` finds the guide row an address names; `mount` draws it with `guide-screens.tsx`, or the shared empty state when the address names no guide row. Words and the address shape are in `guide-page.json`. |
| `guide-screens.tsx` | `mountGuideScreen`: one guide screen, its description read from `/work/api/screens/<name>` and drawn by the shared guide (`tools/ui/show/coss/guide.tsx`). |
| `guide-screen.ts` | `guideScreen`: a guide drawn from a description built on each read, every action carrying its own work (Spaces, Community, Tours). |
| `guide-refresh.mjs` | Reads a guide again when its answer says it expires. |
