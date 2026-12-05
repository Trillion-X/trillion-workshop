# event-state-store

`event-state-store` turns an ordered event stream into recoverable state.

Plain English: callers provide event identity, event hashing, validation, and
state projection. This crate provides the durable mechanics: append accepted
events to `mmap-log`, reject duplicate event IDs with different material, return
the same receipt for duplicate identical material, report the accepted event
count after each append, write projection checkpoints, and fail closed when
recovery sees a gap or corrupt log entry.

## Boundary

This crate is generic storage/process physics. It does not know accounts,
licenses, activations, pricing plans, devices, referrals, slots, packages, or
any other product vocabulary.

Callers own:

- Event schema.
- Event ID extraction.
- Event material hash.
- Validation against current projected state.
- Applying an accepted event to projected state.

This crate owns:

- Ordered append through `mmap-log`.
- Receipt assignment.
- Event ID conflict detection.
- Prefix hash continuity.
- Bounded checkpoint chunk records plus a final commit record in the same log.
- Recovery from latest checkpoint plus following event delta.
- Corruption/gap rejection before serving state.

## Checkpoints

Projection state can be larger than one `mmap-log` entry. The store therefore
never writes a whole checkpoint as one physical record. It serializes the
checkpoint payload, hashes that payload, writes bounded chunk records, then
writes one commit record.

Recovery only accepts a checkpoint after the commit record is present, every
chunk exists, the reconstructed payload hash matches, and the checkpoint event
count, prefix hash, and event index match the event history already scanned.
Partial chunks without a commit are ignored. A commit with missing or corrupt
chunks fails closed before state is served.

## Trust

Local bytes are not permission authority. A machine owner can modify local
files. This crate detects structural corruption and inconsistent event history,
but higher layers must use signatures, leases, revocations, and trusted callers
for authorization.
