// packages/ui/show/timeline/Timeline.tsx
//
// A vertical connected timeline (Vibecode "publish your app" / Alan / Hers
// anatomy): an ordered list of steps, each a glowing IconTile badge on a
// connecting vertical rail, with an optional time label, a title, and a detail.
// Unconnected (`connected={false}`), the same items are points that happen in no
// order (what a form asks, that it is saved, how to come back): no rail, each
// title level with its badge.
// Generic + data-driven: it paints already-resolved TimelineItemView[] and knows
// no domain — a pre-match routine, a recovery protocol, an onboarding checklist,
// the steps after a booking are all the same component, different items (L069/L090).
//
// Pure presentation. Composes the shared IconTile (with its `glow` badge) + Text;
// the only bespoke element is the 1px connecting rail between markers, which is
// legitimate primitive-level styling (this IS a `ui` primitive, the styling
// floor — like PathNode). The last step draws no trailing rail. Steps are an
// ordered list (`ol`), points an unordered one (`ul`), both through the shared
// Container; a title is a line of text, never a heading, so the page's heading
// levels stay the page's own. A step's order shows by its place on the rail,
// never by a number drawn beside it.

import * as React from 'react';

import { cn } from '../cn';
import { Container } from '../container';
import { IconTile } from '../icon-tile/IconTile';
import { Text } from '../text';
import type { LucideIcon } from 'lucide-react';

type IconTileTone = React.ComponentProps<typeof IconTile>['tone'];

export interface TimelineItemView {
  id: string;
  /** Badge icon; absent → a plain dot marker (never a fabricated icon). */
  icon?: LucideIcon;
  /** Badge tone (defaults to accent). */
  tone?: IconTileTone;
  /** Small label above the title, e.g. "60 MIN BEFORE". */
  time?: string;
  title: string;
  /** Under the title: words, or a part the caller draws (a chip holding a value such as an email). */
  detail?: React.ReactNode;
}

export interface TimelineProps {
  items: TimelineItemView[];
  /** Steps on a rail, in order (the default), or points with no order and no rail. */
  connected?: boolean;
  className?: string;
}

const RAIL_COLOR = 'var(--border-subtle, rgba(255,255,255,0.14))';
const DOT_COLOR = 'var(--text-muted, rgba(255,255,255,0.45))';

export function Timeline({ items, connected = true, className }: TimelineProps) {
  return (
    <Container as={connected ? 'ol' : 'ul'} layout="vertical" gap={connected ? 'none' : 'lg'} width="full" className={cn('m-0 list-none p-0', className)} data-ui="timeline" data-connected={connected ? 'true' : 'false'}>
      {items.map((item, index) => {
        const isLast = index === items.length - 1;
        return (
          <Container as="li" key={item.id} layout="horizontal" gap="lg" data-timeline-item={item.id}>
            {/* Marker rail: the badge, then a connecting line down to the next. */}
            <div className="flex flex-col items-center">
              {item.icon ? (
                <IconTile icon={item.icon} tone={item.tone ?? 'accent'} size="md" glow label={item.time ?? item.title} />
              ) : (
                <span
                  aria-hidden
                  style={{
                    width: 12,
                    height: 12,
                    marginTop: 6,
                    borderRadius: '9999px',
                    background: DOT_COLOR,
                    boxShadow: '0 0 0 4px var(--surface-nested, rgba(255,255,255,0.05))',
                  }}
                />
              )}
              {connected && !isLast && (
                <span
                  aria-hidden
                  style={{ flex: 1, width: 2, marginTop: 8, marginBottom: 8, borderRadius: 2, background: RAIL_COLOR }}
                />
              )}
            </div>

            {/* Content: time + title + detail, level with the badge when it is one line (a dot sits by the first line). */}
            <Container layout="vertical" gap="xs" flex={1} justifyContent="center" className={cn('min-w-0', item.icon ? 'min-h-12' : undefined, connected && !isLast ? 'pb-7' : undefined)}>
              {item.time ? (
                <Text variant="label" color="accent">
                  {item.time}
                </Text>
              ) : null}
              <Text as="p" variant="body" weight="medium" color="strong" className="text-pretty">{item.title}</Text>
              {item.detail === undefined || item.detail === null ? null : typeof item.detail === 'string' ? (
                <Text as="p" variant="body" color="muted" className="text-pretty">
                  {item.detail}
                </Text>
              ) : (
                item.detail
              )}
            </Container>
          </Container>
        );
      })}
    </Container>
  );
}
