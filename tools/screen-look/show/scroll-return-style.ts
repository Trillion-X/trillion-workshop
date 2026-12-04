// tools/screen-look/show/scroll-return-style.ts
//
// PURPOSE
//   The look of the one button that brings a reader back to where a scrolling list is following (ui/show/scroll-return):
//   a chat's newest message, a transcript's line playing now. It floats at the foot of its list, centred, and rises into
//   place when the reader scrolls away; it sinks and fades when they are back. Anatomy from 21st.dev "Scroll To Bottom"
//   (chatcn, a jump-to-latest pill) and "Scroll Button" (Prompt Kit, shown only away from the place).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Colours and depth come from the look's roles only (the shared Button's face, --shadow-tint); nothing here names a colour.
//   2. Hidden, it takes no press and no room: the layer lets every press through to the list under it.
//   3. Reduced motion shows and hides it without movement.

export const scrollReturnLook = {
  // The layer over the list's foot. Shown, it rises 12px into place over 200ms; hidden, it sinks back and fades.
  layer: 'group/scroll-return pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center transition-[opacity,transform] duration-200 ease-out data-[shown=false]:translate-y-3 data-[shown=false]:opacity-0 data-[shown=true]:translate-y-0 data-[shown=true]:opacity-100 motion-reduce:transition-none',
  // The button's own place: round, lifted off the words under it, and the only part that takes a press.
  place: 'rounded-full shadow-[0_6px_20px_color-mix(in_srgb,var(--shadow-tint)_14%,transparent)] group-data-[shown=true]/scroll-return:pointer-events-auto',
  icon: 'size-4 shrink-0',
} as const;
