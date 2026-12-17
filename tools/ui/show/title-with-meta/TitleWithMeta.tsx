// tools/ui/show/title-with-meta/TitleWithMeta.tsx
//
// PURPOSE
//   One name and the short things that go with it (a status, a count) as one row's text. The name takes as much of the row
//   as it can and wraps in full, never cut. When the row is wide enough the meta sits at the row's end, on the name's
//   first line; when it is not (a phone, a narrow pane) the meta drops to one line under the name instead of squeezing the
//   name into a narrow column.
//
// INVARIANTS
//   1. The wrap is decided by the row's own width (flex-wrap over a 20rem name basis), never by a window width, so a narrow
//      pane on a wide screen wraps the same way a phone does.
//   2. A row narrower than the basis plus the meta puts the meta on its own line; a row narrower than the basis alone still
//      shows the name in full, shrunk to the row.
//   3. Every word is the caller's; this part keeps no copy and draws no label of its own.
import React from 'react';
import { Text } from '../text/Text';

export interface TitleWithMetaProps {
  /** The name of the thing, drawn in full. */
  name: React.ReactNode;
  /** Classes for the name's type (size and weight); layout classes stay this part's. */
  nameClassName?: string;
  /** What goes with the name, in order; each is drawn once. Nothing is drawn when the list is empty. */
  meta?: readonly React.ReactNode[];
}

export function TitleWithMeta({ name, nameClassName, meta = [] }: TitleWithMetaProps) {
  const parts = meta.filter(part => part !== null && part !== undefined && part !== false);
  return (
    <Text as="span" className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3">
      <Text as="span" className={`min-w-0 shrink grow basis-80 break-words leading-6 ${nameClassName ?? ''}`}>{name}</Text>
      {parts.length > 0 && <Text as="span" className="ml-auto flex flex-none items-center gap-3 leading-6">{parts}</Text>}
    </Text>
  );
}
