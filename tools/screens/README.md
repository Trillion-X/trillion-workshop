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
`blake3` digest: `1f:` followed by the file's lowercase BLAKE3 hex. Return true only for the file the project owner approved.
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
config. Each entry names `tool`, `path`, `made_by`, and the file’s `blake3`
digest (`1f:` followed by lowercase hex). An entry that still carries a
`sha256` digest is refused and named in the host's error output; approve it
again with its `blake3` digest. The native host reads this file at startup and
compares the bytes on every load. A direct reviewed document can render and respond to local input.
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
