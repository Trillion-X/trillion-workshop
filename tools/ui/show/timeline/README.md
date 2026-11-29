# timeline/

A vertical timeline — ordered steps on a connecting rail (or, unconnected, points with no order), each a glowing icon badge with a time label, title, and detail (Vibecode / Alan / Hers anatomy), driven entirely by DATA items.

## Files

| File | Purpose |
|------|---------|
| `Timeline.tsx` | The component + `TimelineItemView` type: paints resolved items as a vertical rail — each step an `IconTile` badge (with `glow`) or a plain dot, connected by a 1px rail, beside a time + title + detail. The last step draws no trailing rail. |
| `index.ts` | Barrel — exports `Timeline` and `TimelineItemView`. |

## Key Types / Functions

| Type / Function | Signature / Shape | Role |
|-----------------|-------------------|------|
| `TimelineItemView` | `{ id: string; icon?: LucideIcon; tone?: IconTileTone; time?: string; title: string; detail?: ReactNode }` | One already-resolved step. `icon` absent → a plain dot marker (never a fabricated icon). `detail` is words (drawn muted) or a part the caller draws, such as a chip holding an email. |
| `Timeline` | `({ items: TimelineItemView[]; connected?: boolean; className? }) → JSX` | The timeline. Paints the items; knows no domain. `connected` (default) draws steps in order on a rail as an `ol`; `connected={false}` draws points with no order and no rail as a `ul`, each title level with its badge. A title is a line of text, never a heading; order is the rail, never a drawn number. |

## Dependencies

**Depends on:** `tools/ui/show/cn`, `tools/ui/show/icon-tile/IconTile` (the glowing badge), `tools/ui/show/text` (Text), `lucide-react` (type only).
**Depended on by:** timeline-oriented feature surfaces and the `ui` barrel (`packages/ui/index.ts`).

## Why This Design?

The sequence is DATA (L069/L090): a pre-match routine, a recovery protocol, a morning ritual, an onboarding checklist are all the SAME component, only the items differ — zero code per sequence. It reuses the shared `IconTile` (with its `glow` badge) rather than re-styling an icon chip, so the only bespoke element is the 1px connecting rail (legitimate primitive-level styling — this is the `ui` floor).
