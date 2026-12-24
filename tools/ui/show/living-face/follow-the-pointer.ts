// tools/ui/show/living-face/follow-the-pointer.ts
//
// PURPOSE
//   Turns the eyes of every living face on the page towards the pointer: `--face-look-x` and `--face-look-y`, from -1 to 1,
//   which living-face.css moves the pupils by.
//
// NON-NEGOTIABLE INVARIANTS
//   1. One listener for the whole page, on only while a face asks for it, at most one reading a frame.
//   2. A finger is not a pointer that rests somewhere, and reduced motion asks for stillness: neither moves an eye.

const faces = new Set<HTMLElement>();
/** Past this many pixels away the eyes are turned as far as they go. */
const FAR = 140;
let pointer = { x: 0, y: 0 };
let frame = 0;

function look() {
  frame = 0;
  const places = [...faces].map(face => ({ face, box: face.getBoundingClientRect() })).filter(({ box }) => box.width);
  for (const { face, box } of places) {
    const x = pointer.x - (box.left + box.width / 2), y = pointer.y - (box.top + box.height / 2);
    const turn = 1 / Math.max(FAR, Math.hypot(x, y));
    face.style.setProperty('--face-look-x', (x * turn).toFixed(2));
    face.style.setProperty('--face-look-y', (y * turn).toFixed(2));
  }
}

function moved(event: PointerEvent) {
  if (event.pointerType === 'touch') return;
  pointer = { x: event.clientX, y: event.clientY };
  frame ||= requestAnimationFrame(look);
}

/** Keeps a face's eyes on the pointer; answers the function that lets it go. */
export function followThePointer(face: HTMLElement): (() => void) | undefined {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
  if (!faces.size) addEventListener('pointermove', moved, { passive: true });
  faces.add(face);
  return () => {
    faces.delete(face);
    if (!faces.size) { removeEventListener('pointermove', moved); cancelAnimationFrame(frame); frame = 0; }
  };
}
