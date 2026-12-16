import * as React from 'react';
import { Container } from '../../ui';
import { readStarterLayouts } from '../../arrange-screens-in-panes/read-data/starter-layouts.ts';
import { EmbeddedScreenArrangement } from './EmbeddedScreenArrangement';

export interface ArrangedContentPiece {
  id: string;
  label: string;
  content: React.ReactNode;
  /** Keep the saved placement while absent; durable UI state belongs to the caller. */
  visible?: boolean;
}

/** An arrangement the person already made still places each piece; the screen draws no control to change it. */
const placedWithoutChrome = {
  header: false, navigation: false, 'surface.frame': false, 'container.frame': false, 'container.resize': false,
};

/** Live caller-owned controls placed by the same engine as whole screens. */
export function ArrangedContents({ pieces, arrangement, keptAt, words, sizing = 'content' }: {
  pieces: readonly ArrangedContentPiece[];
  arrangement: unknown;
  keptAt: string;
  words: { layout: string };
  sizing?: 'fill' | 'content';
}) {
  const catalogKey = JSON.stringify(pieces.map(({ id, label }) => ({ id, label })));
  const catalog = React.useMemo(() => JSON.parse(catalogKey).map(({ id, label }: { id: string; label: string }) => ({
    payload: { kind: 'placeable-surface', id, label, material_target: `local-content:${id}` },
  })), [catalogKey]);
  // DATA may be assembled afresh by a caller on each read or keystroke.
  // An equal declaration must retain its starter tabs and mounted drafts.
  const arrangementKey = JSON.stringify(arrangement ?? null);
  const starter = React.useMemo(() => readStarterLayouts([{ id: keptAt, name: words.layout, arrangement: JSON.parse(arrangementKey) }])[0] ?? null,
    [keptAt, words.layout, arrangementKey]);
  const localSurfaceContent = React.useMemo(() => ({
    hiddenSurfaceIds: new Set(pieces.filter(piece => piece.visible === false || piece.content == null || piece.content === false).map(piece => piece.id)),
    registry: Object.fromEntries(pieces.map(piece => [piece.id, () => (
    <Container data-fits-content data-arranged-content-piece={piece.id} hidden={piece.visible === false || piece.content == null || piece.content === false}
      layout="vertical" gap="sm" width="full" minWidth="0" minHeight="0" overflow="y-auto">
      {piece.content}
    </Container>
  )])) }), [pieces]);
  const host = React.useMemo(() => ({ hostData: {
    tabsOutsideCatalog: 'close' as const, starterLayouts: starter ? [starter] : [],
  } }), [starter]);
  return <Container className="arranged-contents" layout="vertical" gap="sm" flex={sizing === 'fill' ? 1 : undefined} minHeight="0" minWidth="0" data-arranged-contents={keptAt}>
    <EmbeddedScreenArrangement initialState={{}} starter={starter} sizing={sizing}
      applicationRef={keptAt} layoutEntryInput={{ input: 'layout-state-by-address-label', params: { addressLabel: keptAt } }}
      persistence={{ valueAddressLabel: keptAt }} placeableSurfaceListAddressLabel={`local-content-catalog::${keptAt}`}
      placeableSurfaceListEntry={catalog} localSurfaceContent={localSurfaceContent} host={host}
      chrome={placedWithoutChrome} />
  </Container>;
}
