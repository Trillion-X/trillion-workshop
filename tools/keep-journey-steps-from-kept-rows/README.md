# tool:keep-journey-steps-from-kept-rows

Keeps a pursuit's kept rows (bookings from `statements`, sales from `payment_events`) as its journey steps, and removes the proof rows that are old enough. The mappings are in `read-data/journey-kept-rows.json`; the kit's schema is applied from `traffic-attribution/read-data/journey-steps.sql`.

## Wakes

A wake is a row in the tool's `wakes` list (`what-this-tool-does-and-how-to-run-it.json`). The engine accepts only the keys its wake declaration has (`id`, `on`, `budget`, `input`, `until`, `retry`, `skip_unchanged`, `rate`, `replay`, `needs_input`, `on_failure`); a wake with any other key is left out and logged as `unknown_setting`.

- **keep-steps-every-fifteen-minutes** (`needs_input`: `credential_name`). Every 15 minutes it reads the new rows of `statements` and `payment_events` and keeps their steps once.

The row-changes waiter (`notice-when-something-shows-up`, `row-changes.mjs`) tells one range of a database's changes, with no `place` (the changed table) in its fact, so a tool wake cannot match a table. To keep steps as soon as a row changes, a kept workflow whose `fires_when` names `statements` or `payment_events` is routed by `workflow:route-each-row-change`.

## Proof rows

Each run also removes proof steps (and proof touches) older than `proof.purge_after_hours` in `traffic-attribution/read-data/journey.json`. See `purgeProofRows` in `traffic-attribution/do-work/journey.mjs`.
