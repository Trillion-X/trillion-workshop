# tools/show-the-media-library-and-search-what-was/

Show the media library and search what was said or seen in recordings, and change the next-edit suggestion.

`tool:answer-the-media-page` (`do-work/answer-the-media-page.mjs`, `what-this-tool-does-and-how-to-run-it.json`) answers the Media page's saved edits, `GET`/`POST /media/edit`, by running old trillion's `src/work-media.mjs` `handleWorkMedia`. A `GET` answers the `edit` handed in; a `POST` checks the edit and answers it as `{ edit }` for the caller to store, and the run keeps no record. Each saved clip is answered as edited under `file_uses`, for the caller to record on the person's Recent (their files program's `record_file_use`); the run opens no door. The engine runs it as a `@workshop-routes` tool. Edits in a shared project, the library, next-edit, render, transcribe and the editor hand-off need engine abilities this run does not have. Those requests answer 503 with words, or, for a run that cannot start, the old handler's own 400. `test/answer-the-media-page.test.mjs` ports the edit cases of the tag's `test/work-media.test.mjs` and `test/native-browser-media.test.mjs`.

The folder's other old Trillion files are in `from-an-older-version/`: the bytes of tag `old-trillion-before-worker-retire`, under their old paths. `from-an-older-version/README.md` says which load here and which are held until what they import is here. Wiring them into a row is adapting them, in a commit that names `moved-from.json`.

## Screens

The screens of this tool's Media page.

| File | Purpose |
|------|---------|
| `web/src/workspace/media-screen.tsx` | The Media screen (`tool:screen-media`): the person's recordings and the files their tools made, with the next-edit suggestion, the shared record views, the facts kept about each file and a search that turns the list into moments. Moved byte for byte from the web client (`moved-from.json`); it imports the web shell's files as it was written, and the client build answers those imports with the shell's files. |
| `web/src/workspace/media-clips.mjs` | What Media hands on from a recording or a moment, as plain values (old trillion `src/workspace/media-screen.tsx`@48caeaa747 :92-93, :229, :249-257): the clip an edit takes (`out` is always a real second, the bytes always in hand), the editor tab for Put in a new edit, Edit these and One edit per recording, and the hover preview's item, which shows the kept picture at once and plays the recording once its bytes are read. Test: `test/media-clips.test.mjs`. |
| `web/src/workspace/media-search.ts`, `web/src/workspace/media-search-lanes.mjs` | The search: what the pictures show (media_index_vectors), what is said (each file's kept `transcript` result) and the file's own name, searched at once; one result per file naming every place that found it, words and names before a picture's likeness, a failed place named as unavailable while the others answer (old trillion `src/workspace/media-screen.tsx`@48caeaa747 :220-227). Test: `test/media-search-lanes.test.mjs`. |
| `web/src/workspace/media-read-narrowing.mjs` | Which files the library reads from the rules on its list: a Type rule every row must pass (is any of, is none of) is answered over every media file by the page read and its count (`media-library-read.ts`), each type offered with its count (MOV (1,760)); every other rule stays the formula engine's, on the rows read. Test: `test/media-read-narrowing.test.mjs`. |
| `web/src/workspace/media-pictures.ts` | Each tile's picture: the thumbnail the files owner keeps under the file's identity (result kind `thumbnail`, made by tool:live-namespace `make-thumbnails.mjs`), read for every tile of a turn together, `thumbnail_batch` files to one `read_file_results_many` call; the page never asks for one to be made. |
| `web/src/workspace/note-list.ts` | What the Notes list adds to a row's menu: the kept transcript as a PDF. Only the Media screen imports it. |
| `web/src/workspace/recency-group.mjs` | The recency group a row falls in on the Notes list; its boundaries and words are DATA in the web shell's `note-list-menu.json`. Only the Media screen imports it. |
| `web/src/workspace/media-edit-screen.tsx` | The Media edit screen (`tool:screen-media-edit`): the clips chosen from Media played and reviewed in the shared player, with the cut timeline and the side panels. Moved as the Media screen was. |
| `web/src/workspace/media-edit/` | The media editor's side panels and cut-editing parts, mounted by the Media edit screen; its own `README.md` lists them. Only that screen imports them. |
| `show/media-mount.tsx, show/media-edit-mount.tsx` | The module entries of the two screens, the files their rows name: `mount` is each screen's own mount function. |
