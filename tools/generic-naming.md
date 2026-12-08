# Use names that point to one concrete thing

A name passes only when a new reader can point to the same thing, behavior, or
failure without asking what the word means.

## Rules

1. Name the job or observable object. Prefer `read saved conversation` over
   `conversation engine`, and `current app data` over `shared durable truth`.
2. Use a sentence when no single plain word is accurate. Shorter is worse when it
   removes the concrete meaning.
3. Name the actual cause in errors and plans. `The saved bundle path does not
   exist` is better than `projection failure`.
4. Avoid technical metaphors such as engine, runtime, platform, framework,
   orchestration, lineage, admission, projection, and receipt in human-facing
   language. When an internal identifier must appear, translate it first.
5. Do not use ordinal names such as `v1`, `v2`, or `generation-3` for concepts we
   control. Name the semantic difference. External published version numbers
   remain factual identifiers.
6. Marketing claims are names for product behavior. Every word must point to a
   literal current capability and agree with pricing and product limits. Never
   claim `nothing breaks`, `unlimited`, or `you own it` unless the product and
   contract make that exactly true.
7. Product-specific examples expand a generic category; they do not become the
   generic owner's name or hardcoded boundary.

## Finger-point test

Ask two questions:

- Would independent readers point to the same concrete thing?
- Is every claim literally true in the running product?

If either answer is no, rename it immediately where it is being changed. Do not
turn naming cleanup into a repository-wide prerequisite or a separate audit.
