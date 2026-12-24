// tools/ui/show/living-face/LivingFace.tsx
//
// PURPOSE
//   A person or an AI as one round face: their own picture, or the hand-drawn character their id always gives (the same id
//   is the same face in every app: generated-shape.mjs draws it, the shared Mac face matches it), a ring that
//   says what they do now, and the logo of where they are from at the lower right, cut out of the face. While they are at
//   it the face is alive: it blinks, its eyes follow the pointer, its mouth moves while it says something.
//   Every size, mood and ring is a row (tools/screen-look/read-data/mac-look/face.json, the rows the Mac face reads); the
//   colours and the motion are tools/screen-look/show/living-face.css.
//
// NON-NEGOTIABLE INVARIANTS
//   1. No state and no company is named here. A state word is looked up in the rows; one with no row draws the face at rest.
//   2. The state is the ring and the mood. There is no floating dot, and the words beside the face say it too: the face is
//      decoration for a screen reader.
//   3. A logo nobody ships leaves the face whole: no empty badge, no letters.
//   4. Nothing moves by a timer here: blinking, the ring and the mouth are CSS, off with reduced motion.

import React from 'react';
import { characterParts, resolveCharacterTraits } from './generated-shape.mjs';
import rows from '../../../screen-look/read-data/mac-look/face.json' with { type: 'json' };
import { LazyShippedProviderMark } from '../provider-mark/lazy-provider-mark';
import { followThePointer } from './follow-the-pointer';

type Shape = [tag: string, attributes?: Record<string, string | number>, children?: Shape[]];
type Ring = { colour: string | { light: string; dark: string }; width: number; turns: boolean };
type State = { mood: string; lively: boolean; ring: Ring | null };

export interface LivingFaceProps {
  /** Who it is: the same id is the same face in every app. */
  id: string;
  /** Their own picture, drawn round in place of the character (which comes back if it does not load). */
  picture?: string | null;
  /** What they do now, as a state word of the rows (`working`, `needs-you`, `finished` ...). Left out: at rest, no ring. */
  doing?: string | null;
  /** The program or place they are from, by any name its logo goes by. */
  logo?: string | null;
  /** The whole face in pixels, ring included. Left out, the rows' size. */
  size?: number;
  /** Their name, shown while the pointer rests on the face. */
  title?: string;
}

const h = React.createElement;
const attribute = (name: string) => (name.startsWith('data-') ? name : name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()));
const drawn = ([tag, attributes = {}, children]: Shape, key: number): React.ReactElement =>
  h(tag, { key, ...Object.fromEntries(Object.entries(attributes).map(([name, value]) => [attribute(name), value])) }, ...(children ?? []).map(drawn));

function Character({ id, state }: { id: string; state: State }) {
  const drawing = React.useMemo(() => {
    const mood = rows.moods[state.mood as keyof typeof rows.moods];
    return characterParts({ actorId: id, mood, mouthOpen: mood.mouth, paper: 'var(--face-paper)' });
  }, [id, state.mood]);
  // The face's round edge is the box around it, so the drawing starts where its circle does (47.5 of its 100 grid).
  return h('svg', { viewBox: '2.5 2.5 95 95', 'data-face-character': '' },
    ...[...drawing.behind, ...drawing.open, ...drawing.closed, ...drawing.brows, ...drawing.glasses, ...drawing.mouth, ...drawing.hat].map((shape, at) => drawn(shape as Shape, at)));
}

export function LivingFace({ id, picture = null, doing = null, logo = null, size = rows.size, title }: LivingFaceProps) {
  const [failed, setFailed] = React.useState<string | null>(null);
  const face = React.useRef<HTMLSpanElement>(null);
  const state = ((doing && (rows.states as Record<string, State>)[doing]) || rows.rest) as State;
  const own = picture && picture !== failed ? picture : null;
  React.useEffect(() => (face.current && state.lively && !own ? followThePointer(face.current) : undefined), [state.lively, own]);

  const { ring } = state;
  const mark = Math.max(rows.logo.minimum, Math.round(size * rows.logo.ratio));
  const hang = size * rows.logo.offset;
  const { backdrop, blink } = resolveCharacterTraits(id);
  const px = (value: number) => `${Number(value.toFixed(2))}px`;
  const numbers = {
    '--face-size': px(size), '--face-inset': px(ring ? ring.width + rows.ringGap : 0),
    '--face-ground': `light-dark(${backdrop.light_hex}, ${backdrop.dark_hex})`,
    '--face-blink-first': `${blink.first_sec}s`, '--face-blink-every': `${blink.interval_sec}s`,
    ...(ring ? {
      '--face-ring': typeof ring.colour === 'string' ? `var(--face-ring-${ring.colour})` : `light-dark(${ring.colour.light}, ${ring.colour.dark})`,
      '--face-ring-width': px(ring.width), '--face-turn': `${rows.turnSeconds}s`, '--face-arc': `${rows.turnArc}turn`,
    } : {}),
    ...(logo ? { '--face-logo-size': px(mark), '--face-logo-hang': px(-hang), '--face-logo-at': px(size + hang - mark / 2), '--face-logo-cut': px(rows.logo.cut) } : {}),
  } as React.CSSProperties;

  return h('span', { ref: face, title, 'data-slot': 'living-face', 'data-doing': doing ?? undefined, 'data-mood': state.mood, 'data-lively': state.lively || undefined, 'aria-hidden': true, style: numbers },
    h('span', { 'data-face-body': '' },
      h('span', { 'data-face-portrait': '' }, own
        ? h('img', { src: own, alt: '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer', onError: () => setFailed(own) })
        : <Character id={id} state={state} />),
      ring ? h('span', { 'data-face-ring': '', 'data-turns': ring.turns || undefined }) : null),
    logo ? h('span', { 'data-face-logo': '' }, <LazyShippedProviderMark providerSlug={logo} providerName={logo} size="xs" needsImage fallback={null} />) : null);
}
