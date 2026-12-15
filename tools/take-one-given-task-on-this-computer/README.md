# Run one existing native task

This declaration exposes the task worker's existing `take-open-work.mjs --once --handoff-id` entry. It selects one existing original through the same shared task tools, uses the same local receipts, waits for that pass, and exits. The caller cannot supply another program, shell command, provider, settings override or task definition.

The kept-open worker has a different contract: it starts a handler with a repeating timer and optional automatic wake. This entry contains neither. Its existing cancellable session only holds the one command until that command ends; it does not schedule another pass or install a service. A pass summary records execution, while the original task's actual consumer acceptance determines completion.

The package declaration carries the already validated native helper files and the existing pinned Node and Noble dependencies. The ordinary copy mechanism records their source and imports. The worker implementation is unchanged. The Claude original-turn command data now omits the legacy permission-bypass argument for both a new session and a resumed session. Normal Claude settings, permission rules, hooks, provider and model choices continue to apply; a permission refusal remains a refusal.

The native authority is the person's existing `use-this-computer-as-you` grant plus `read-processes`, which the worker needs to distinguish live children from abandoned receipts. The tool does not write that policy or alter computer settings. The ordinary task record must already authorize this computer to act, and another actor's live claim is preserved.

The tests execute the actual declared CLI against an isolated account fixture. They prove one exact task read, a natural process exit without a timer, preservation of another live process and its receipt, literal task arguments, and a real operating-system execution-permission refusal with no invented claim or success. Existing original-task, claim recovery and deadline tests remain part of the source check.
