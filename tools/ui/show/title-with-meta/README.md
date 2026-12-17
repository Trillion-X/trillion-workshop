# title-with-meta

One name and the short things that go with it (a status, a count) as one row's text. The name wraps in full and takes the row; the meta sits at the row's end when there is room and drops to one line under the name when there is not, so a long name on a phone is never squeezed into a narrow column.

## Why

The task page's Now rows held a fixed count column and a status word beside each name. At 390 px a parent title wrapped to one or two words a line. The wrap now follows the row's own width (a flex basis for the name), not the window's, so a narrow pane on a wide screen wraps the same way.

Anatomy: a long title on the full row with its meta on one line under it (Jira Cloud and Target checklist on Mobbin, Dec 17 2026). No 21st.dev or Construct Design part drew it, so this is original code.

## Files

| File | Purpose |
|------|---------|
| `TitleWithMeta.tsx` | The row's text: the name (basis 20rem, grows, shrinks, breaks words) and the meta list after it. |
| `index.ts` | Public exports. |
| `TitleWithMeta.test.tsx` | The name in full, the meta after it, and no meta element when there is none. |

## Key Types / Functions

| Name | Shape | Role |
|------|-------|------|
| `TitleWithMeta` | `({ name, nameClassName?, meta? }) => JSX` | `name` is drawn in full; `meta` is a list of nodes drawn once each at the row's end or under the name. |

## Dependencies

**Depends on:** `show/text/Text`.

**Depended on by:** `tools/see-what-is-being-worked-on/task-page/show/now-view.tsx`.
