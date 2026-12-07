// tools/ui/show/button/button-variants.mjs
//
// The one Button's class list: the cva() that names every face, size, corner and emphasis of the shared Button. It is a
// plain ESM module so the React Button (./Button.tsx) and a page drawn as plain HTML (the document page's buttons, which
// write these same class words on their own <a> and <button>) read one list, and button-face-css.mjs reads its class words
// through the bundle of ./index.ts. Its types are in ./button-variants.d.mts.
// `buttonClass` is the list as the Button draws it: the Button merges conflicting utilities (cn is twMerge), which drops the
// base's whitespace-nowrap under the call to action's whitespace-normal. A page that writes the words itself takes them
// merged, because the face sheet orders whitespace-nowrap after whitespace-normal and the raw list would never wrap.
import { cva } from 'class-variance-authority';
import { twMerge } from 'tailwind-merge';

export const buttonVariants = cva(
  // Base: shared across all variants. Mobile touch target + keyboard focus ring. The press shrink, the primary fill's
  // light top edge and soft drop, and the default corner are the look's button tokens (screen-look's
  // resolveScreenLookPalette: --button-pressed-scale, --button-highlight, --button-shadow, --button-pressed-highlight,
  // --radius-control), the same values the extension and the iPhone apps read.
  // The face is the look's sheen as a background-image over the fill (bg-[image:var(--button-sheen)]) and Tailwind's
  // shadow (shadow-[...]) for its edge, top line and drop, never a raw box-shadow. The keyboard focus mark is an outline
  // 2px outside the face (solid named outright: outline-hidden sets the outline style to none, which outline-2 would
  // otherwise keep), so it never touches the face: a ring drawn in box-shadow sat on the edge and read as a thicker
  // border, and a raw box-shadow was replaced by the ring, which left every autofocused button (a tour's first step) flat.
  // `whitespace-nowrap` (R47): a button label is a single action name and must never
  // wrap — under width pressure (a crowded bulk-select bar, a squeezed toolbar row) a
  // wrapping label spills its text past the pill's rounded bounds ("text bleeding out of
  // their buttons"). Nowrap keeps every label on one line; a too-narrow container reflows
  // via its own overflow/collapse logic instead of breaking the button's text.
  // A button keeps its raised face in every state: at work, and disabled for any reason, when it is only dimmed. A flat
  // face reads as a broken button, so no state removes the sheen or the drop.
  // A press at work is drawn from its state, over any variant: pending keeps full strength (it is not unavailable), done
  // fills with the look's good colour, failed reads in its danger colour.
  'inline-flex items-center justify-center gap-2 whitespace-nowrap font-[number:var(--button-font-weight,500)] transition-[background-color,color,scale] motion-reduce:transition-none active:scale-[var(--button-pressed-scale)] cursor-pointer outline-hidden focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring-color)] disabled:opacity-40 disabled:cursor-not-allowed data-[work=pending]:cursor-progress data-[work=pending]:disabled:opacity-100 data-[work=done]:bg-status-success data-[work=done]:text-white data-[work=done]:shadow-none data-[work=error]:text-status-error [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary: 'border-[color:var(--button-primary-border-color,transparent)] border-[length:var(--button-primary-border-width,0px)] font-[number:var(--button-font-weight,600)] bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] bg-[image:var(--button-sheen)] shadow-[var(--button-highlight),var(--button-shadow)] active:shadow-[var(--button-pressed-highlight)]',
        /** Secondary: the primary's own face (the look's sheen, edge, top light, drop and corner) on a light fill, the look's
         *  --button-secondary-bg (else its card colour) under --button-secondary-text (else its strongest words). Hovered, the
         *  look's hover tint lies over the fill, so the face keeps its fill and its depth. One system, two fills. Its edge is the
         *  sheen's inset line, as the primary's is: it names its own border width (--button-secondary-border-width, else none),
         *  so the kit's 1px border default for a button never draws a light rim around the face (a box around the button). */
        secondary: 'border-transparent border-[length:var(--button-secondary-border-width,0px)] font-[number:var(--button-font-weight,600)] bg-[var(--button-secondary-bg,var(--bg-surface))] text-[var(--button-secondary-text,var(--text-primary))] bg-[image:var(--button-sheen)] hover:bg-[image:linear-gradient(var(--glass-bg-hover),var(--glass-bg-hover)),var(--button-sheen)] shadow-[var(--button-highlight),var(--button-shadow)] active:shadow-[var(--button-pressed-highlight)]',
        ghost: 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--glass-bg-hover)]',
        plain: 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-transparent hover:text-[var(--text-primary)]',
        /** A link in running words: the look's accent with a 1px underline set .18em under the letters, darkening toward the
         *  look's words on hover; the focus ring is the base's (--focus-ring-color). It is drawn as words, not as a pill:
         *  the compound row below drops every size's height, padding and type so it takes the sentence's own. */
        link: 'border-transparent bg-transparent text-[var(--accent-primary)] underline decoration-1 underline-offset-[.18em] hover:bg-transparent hover:text-[color-mix(in_srgb,var(--accent-primary)_78%,var(--text-primary))]',
        chevron: 'border-transparent bg-[var(--glass-bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--glass-bg-hover)] hover:text-[var(--text-primary)]',
        /** Destructive: the look's danger colour in the words and edge on a neutral face, never a fill, so it can never
         *  be mistaken for the strong action, which wears the look's accent (one-look-rules `destructive-is-never-a-fill`). */
        danger: 'border border-status-error/40 bg-transparent text-status-error font-semibold hover:bg-status-error/10',
        /** Quiet removal: the shared control's neutral face, with danger only on hover or keyboard focus. */
        'danger-hover': 'border border-[var(--border-primary)] bg-[var(--glass-bg-subtle)] text-[var(--text-secondary)] hover:border-status-error/40 hover:bg-status-error/10 hover:text-status-error focus-visible:text-status-error',
        accent: 'border-transparent bg-accent-purple/20 text-accent-purple hover:bg-accent-purple/30',
        solid: 'border-transparent font-semibold bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] bg-[image:var(--button-sheen)] shadow-[var(--button-highlight),var(--button-shadow)] active:shadow-[var(--button-pressed-highlight)]',
        success: 'border-transparent bg-status-success/20 text-status-success hover:bg-status-success/30',
        /** Quiet confirm: neutral at rest, success hue on hover (the close X's
         *  danger-hover pattern with the success hue). */
        confirm: 'border-transparent text-[var(--text-secondary)] hover:bg-status-success/15 hover:text-status-success',
      },
      size: {
        xs: 'h-6 px-2 text-[length:var(--font-size-caption)]',
        sm: 'h-7 px-2 text-[length:var(--font-size-label)]',
        md: 'h-[var(--button-height-md,2.25rem)] px-4 text-[length:var(--font-size-body)]',
        lg: 'h-[var(--button-height-lg,2.75rem)] px-6 text-[length:var(--font-size-body-lg)]',
        /** The page's call to action: --button-height-cta (54px) tall on one line, border included (it grows when its label wraps) with 26px beside its label, the program pages' size. */
        cta: 'h-auto max-w-full whitespace-normal text-center px-[26px] py-[calc((var(--button-height-cta,54px)_-_24px_-_2*var(--button-primary-border-width,0px))/2)] leading-6 text-[length:var(--font-size-cta,var(--font-size-body-lg))]',
        icon: 'h-7 w-7 p-0',
        /** Square micro icon button matched to row checkboxes/rings (18px)
         *  — inline row affordances (expand chevrons) that must not
         *  outweigh their sibling controls. */
        'icon-xs': 'h-[18px] w-[18px] p-0',
        nav: 'h-9 w-full gap-3 px-3 min-h-0 text-[length:var(--font-size-body)] justify-start text-start',
        /** Menu/option row inside popovers: full-width, LEFT-aligned (a
         *  centered menu row reads as a button, not an option). */
        menu: 'h-7 w-full gap-2 px-2 min-h-0 text-[length:var(--font-size-label)] justify-start text-start',
        /** Result/list row inside a scrollable column (command palette,
         *  search results): full-width, LEFT-aligned, TOP-aligned, and
         *  AUTO-HEIGHT so a 2-line title+description establishes real height.
         *  `shrink-0` is load-bearing — in a `flex-col` scroll container the
         *  base `sm:min-h-0` otherwise lets flex collapse every row to 0px,
         *  overlapping the rows. `min-h-11` keeps a single-line row tappable. */
        'option-row': 'w-full shrink-0 min-h-11 h-auto gap-2 px-3 py-2 items-start justify-start text-start text-[length:var(--font-size-body)]',
      },
      radius: {
        md: 'rounded-[var(--radius-control)]',
        /** Pill — fully rounded. The primary-action anatomy of calm/wellness
         *  hero cards (Calm "Start Practicing", Headspace "Play", Open "Begin →",
         *  Hers "Get started"): a large, high-contrast, fully-rounded CTA. */
        full: 'rounded-full',
        /** A call to action's corner: the look's --radius-cta, else the control corner. */
        cta: 'rounded-[var(--radius-cta,var(--radius-control))]',
        inherit: 'rounded-[inherit]',
      },
      /** Block button — spans its container. The reference primary action on a
       *  hero card is full-width; pairs with `radius:"full"` + `size:"lg"`. */
      fullWidth: {
        true: 'w-full',
        false: '',
      },
      /** A long label may wrap inside the pill instead of running past the screen: the face grows taller and keeps its label
       *  centred. Only a button that is given `wrap` does; every other label stays on one line (see whitespace-nowrap above). */
      wrap: {
        true: 'h-auto max-w-full whitespace-normal py-2 text-center',
        false: '',
      },
      /** The strong action of a section (a call to action): its label weighs what the look's --cta-font-weight says, and
       *  where the look names none, what --button-font-weight says. Any Button, in any container, takes it from its row. */
      emphasis: {
        cta: 'font-[number:var(--cta-font-weight,var(--button-font-weight,600))]',
      },
    },
    compoundVariants: [
      { variant: 'link', class: 'inline h-auto min-h-0 max-w-full p-0 gap-0 align-baseline whitespace-normal font-[number:inherit] text-[length:inherit] leading-[inherit] rounded-[var(--radius-chip)] active:scale-100' },
    ],
    defaultVariants: {
      variant: 'secondary',
      size: 'md',
      radius: 'md',
      fullWidth: false,
      wrap: false,
    },
  }
);

export const buttonClass = options => twMerge(buttonVariants(options));
