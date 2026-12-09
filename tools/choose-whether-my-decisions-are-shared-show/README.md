# tools/choose-whether-my-decisions-are-shared-show/

Choose whether my decisions are shared, show the default and the day it began, and count what everyone has shared.

Moved here byte for byte from Trillion-X/trillion by `tools/move-code-between-trees`; `moved-from.json` names each file's source path and commit and the identity of its bytes there and here. Trillion-X/trillion imports these files from this package. The folder keeps the source tree's own paths under it, so the files import each other as they did.

## Packages the rows lay

The rows of this tool no longer lay tldts and tldts-core: since commit e5e71992e the workflow code they import reads recipe-definition.mjs instead of write-a-job-done-in-several-steps-have/read-data/workflows.mjs, and tools/http-client/do-work/same-origin.mjs, the only importer of tldts, is no longer reached. package-files.json follows the imports a row's programs make, so a row that reaches same-origin.mjs again lays them again.
