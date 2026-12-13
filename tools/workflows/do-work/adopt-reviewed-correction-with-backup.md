# Guarded adoption through the existing correction owner

The existing private correction adapter admits an exact correction and preserves the original recipe guard. A large full workflow needs its full original backup and row-history receipt in the same transaction as the correction. Sending that complete transaction through the external tool can exceed its message limit. This entry point builds the transaction on the existing computer from the admitted compact private correction and fresh native row reads.

This is a narrow adoption path around `applyCorrection`, not another interpreter of correction parts. The original function reads the actual current recipe. Immediately before its first mutation, the wrapper raises a private sentinel exception containing that exact SQL and its parameters. The owner receives no simulated update or successful readback and does not return a successful application. The captured mutation is inserted unchanged into the existing native SQL owner's transaction.

## Explicit operations

`inspect --request COMMITTED_REQUEST --source-commit EXACT_SHA` performs read-only canonical preparation. It checks the admitted private bytes, source commit, original task, registered actor heartbeat, complete recipe head and exact native read timestamp. Its output contains hashes and the bounded preparation summary. It does not submit the mutation transaction.

`apply --request COMMITTED_REQUEST --source-commit EXACT_SHA --then rollback` attempts the canonical mutation using the native commit policy, then deliberately refuses the final statement after the exact receipt so the entire transaction rolls back. This is a production mutation attempt even though it requests rollback. It requires the existing serialized production window. It is never described as read-only verification.

`apply --request COMMITTED_REQUEST --source-commit EXACT_SHA --then commit` is the explicit production application. It also requires the existing exact review, current applying actor's own claim and serialized production window. Every invocation rereads and prepares against the current full row. A changed head refuses; an old local batch is never replayed against a new row.

The private source supplies only the existing closed `{request, correction}` data. It cannot choose SQL, a program, a SQL reader or another correction implementation. The existing content-identity owner verifies its complete BLAKE3 identity before decoding. Public source contains only an opaque reference, not private project content or task claims.

## Transaction and receipt

The actual native SQL owner must stop at the first refused statement. The external diagnostic multi-statement tool can continue through savepoints, so its response is not interchangeable. Each preparation first qualifies the exact configured reader in commit mode with a harmless deliberate SELECT error followed by a sentinel SELECT. The actual installed reader source rolls back and returns immediately on the first error in this mode; its rollback mode is diagnostic and continues after per-statement savepoints, so that mode never carries an application here. Any continued, ambiguous or missing result refuses before canonical reads or application.

The one application transaction locks and verifies the exact original task claim and live registered actor, locks the reviewed whole recipe head, inserts the complete original row and definition into the existing `workflow_recipe_backups`, runs the unchanged owner mutation with its exact `recipes.read_kept_at` value, and requires one exact `row_changes` before/after receipt. The backup also binds the freshly read actual claim signature and full original row. The final receipt verifies the complete candidate, source, expected schema, retained other fields and new keep timestamp. A missing, ambiguous or wrong backup/history receipt rolls the whole transaction back. A rollback trial appends one deliberate terminal refusal after the strict receipt, requires that exact fifth failed statement, and independently checks original-row restoration and absence of the returned backup/history IDs. An earlier refusal after reaching the backup is also independently checked against the original row and original matching backup/history counts before it is reported as restored.

The current history trigger can warn instead of failing when it cannot record a row change. The explicit receipt closes that boundary. No new backup table, history store, workflow store, queue or persistent function is introduced.

After an acknowledged commit, a separate exact readback is allowed even if the claim has since been released. If that read fails or observes a newer row, the response retains the committed receipt and reports `committed_readback_failed`. A missing transaction response remains `outcome_unknown`. Neither condition triggers an internal retry or restoration. A rollback application requires actual original-row restoration and absence of its returned backup/history IDs before reporting `verified_rolled_back`.

## Evidence scope

The focused fixture suite checks the read/prepare/apply separation, preserved owner SQL, stale source/time/claim refusal, required native stop-on-error contract, backup/history receipt matching, schema/null-source handling, real owner no-op behavior and unknown versus committed outcomes.

The native preparation manifest adds actual configured-reader qualification, real canonical read-only preparation and ten synthetic PostgreSQL temporary-table rollback controls. It first reads and identifies the exact currently configured reader source and executable. The existing kept-reader owner then proves a temporary write is restored after error on the same backend connection, using the actual backend PID, changed transaction ID, retained before-value and absence of the later sentinel insert. This is not a fresh-connection disappearance check. Its canonical source and configured reader identity are checked again at the end. It saves a standalone preparation report and every completed temporary case under the check owner's output directory. It never invokes canonical `apply` or a content workflow step.

Passing preparation is not application, installation, live content behavior or a complete product gauntlet. Original runs retain their accepted schemas, answers and history; this entry point only corrects the named canonical recipe through its existing owner.
