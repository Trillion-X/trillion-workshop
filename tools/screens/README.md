# Screens

The optional screen foundation. Projects own their screen files. A host loads a built screen by its address, asks this tool to draw a saved parts spec, or admits reviewed custom code by the file's identity.

- `show/project-pages.mjs` serves files from the owning tool's declared folder in a Node host.
- `show/load-screen.mjs` imports one tool's browser module into the current document. The host gives it the answer and the actions it may request. Shared imports keep their own addresses.
- `show/saved-screen.mjs` registers host-supplied catalog entries and draws a saved spec by looking up each element's type. Each entry has an ID and a renderer. The host can link the catalog's stylesheet by its owner's tool address.

Generate the Workshop copy with the projection named in `tools/published-tools.json` and check it with the same program's `--check` option. Project copies update through their registry receipts.
