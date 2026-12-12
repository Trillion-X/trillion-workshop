# Build an Xcode app artifact

`build/build-an-xcode-artifact.mjs` runs an existing, approved `.xcodeproj` on an Xcode worker. It knows no app identity, Swift entry point, entitlement, signer, or publication policy. The caller chooses the physical project, scheme, configuration, destination, expected app bundle name, and a fresh physical work folder. The caller also bounds the build's jobs and timeout. The caller is responsible for pinning the project and build inputs and authorizing its build scripts.

Both entry points require the caller's verified heavy-work admission before creating output. Xcode runs under the shared process owner with inherited admission, a time limit and a bounded output stream; the adapter cannot acquire another slot if the claim is lost. Both entry points request no provisioning updates and disable Xcode distribution signing and automatic package updates. They refuse existing work folders and check the expected physical app bundle before returning. Its own `Info.plist` must name a physical, executable file with a Mach-O header. This checks the bundle's structure, not its signature or ability to launch. An error may leave this attempt's own outputs for diagnosis without a receipt.

- `buildAnXcodeArtifact(request)` returns `state: 'built'` and the app in the private products folder.
- `archiveAnXcodeArtifact(request)` returns `state: 'archived'`, the private `.xcarchive` path and its app in `Products/Applications`. The project decides which products it embeds. An unsigned archive is not an exported or signed distribution package.

The same module can run as a process under the caller's existing heavy-work admission. Supply one UTF-8 JSON object (at most 16 KiB) on standard input, with the existing request fields and `operation: "build"` or `operation: "archive"`. It takes no request arguments. Success writes one artifact receipt; refusal exits nonzero without a receipt. No signing, installation, or publishing operation is accepted.

Neither entry point attests to source provenance, exports, signs for distribution, installs, or publishes. No app or tool is registered by this internal module. `migration/build-the-mac-app.sh` is a retired source record of the former combined release; it refuses execution and is not a published entry point. New callers pass a project and build inputs to the generic builder, then hand its artifact to the separately configured signing and install owners. Do not treat a timeout as proof that all Xcode work stopped. On Xcode 26.6 the real fixture received no artifact receipt but its already-running script phase outlived the owned command. Production adoption needs cancellation or verified isolation of those workers as well as the command.

`test/build-an-xcode-artifact.test.mjs` checks input and output ownership. On a provisioned Mac, `PROVE_XCODE_ARTIFACTS=1` builds macOS and iPhone Simulator projects and archives a device iPhone project with a Watch app. The fixtures read bundle identifiers and Mach-O executables, and use no Apple account, simulator launch, or publication action.

## Published Mac release transport

`tool:release-a-mac-app-from-published-source` is the narrow transport for the existing Trillion release owners. It is separate from the generic Xcode artifact module above. Its home-relative places live in `build/mac-release-places.json`; a caller cannot replace the program, path, source repository, native workflow, signing command or admission owner. The exact app, engine and Workshop commits must be on their declared repositories' published main. Shared source checkouts are fetched only; their working files, index and HEAD are never changed. Release-owned clones preserve the selected source.

| Operation | Existing owner and evidence |
| --- | --- |
| `plan` | Reads the exact published sources and validates the existing workflow/config/admission paths; builds and signs nothing. |
| `prepare-engine` | Runs the committed `native-heavy-work.py` loader, then `macos-keychain-state.mjs held-release -- build-from-main.sh ENGINE APP`. The signed engine's embedded producer and strict signature are checked. |
| `release` | Calls the existing native `wf start workflow:release-a-mac-app-with-apples-own-tools -` with the same reviewed engine/app pair and actual actor. That workflow retains its native input, steps, answers, signing, notarization, check and publication decisions. A preceding failed-before-steps attempt is retained as `continues_run`; it is never relabeled successful. |
| `inspect` | Reads this candidate's bounded physical receipt files. The native run remains the authority for workflow progress. |
| `stage` | Rereads the original native context and accepted check. It requires a completed matching release, the exact carried engine and reviewed product-settings bytes, then calls the published app's `stage-macos-app.sh` with its existing screen update gates. ManagedUpdate decides the quiet moment and rollback. Staged never claims installed. |

The fixed heavy-work invocation keeps the current committed generation, process identity, queue and slot data. No parallel budget or slot override is introduced. The tool declares `read-processes` alongside `use-this-computer-as-you` because admission verifies its supervisor in another session. Source and package egress is declared by host. Signing and notarization use the existing private vault pipes; no secret is an input, output, argument or replacement environment variable. There is no caller-selected host or private-target expansion.

A phase's start and output remain in its release-owned workspace. A second call observes a prior attempt instead of blindly rebuilding or starting another run. Reconcile an uncertain one-shot call with its identical request key and inputs. A native run that stops for a task is continued through the native workflow/task owners, never by editing its answers. Installation is proved separately from the installed app's settings, engine identity and updater result.

The actual Dec 12 failure was `workflow-run-start:c01e9794-276c-4268-a5b2-06c2439404cd`: native work-place judgment could not read the installed Workshop's sibling source record (EPERM), before any release step. Omitting work_place to skip that judgment is not this route. The adapter uses an explicit, published, release-owned Workshop source and the user's granted execution capability; it changes no source or key grant.

Run `node --test tools/build-xcode-artifacts/test/published-mac-release.test.mjs`. The committed `checks/mac-release-owner.json` also exercises the actual Mac's read-only plan against the reviewed source pair, without signing, building, staging or changing native history.
