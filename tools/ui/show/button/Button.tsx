// bitfield-studio/frontends/web/src/packages/ui/button/Button.tsx
//
// =============================================================================
// PURPOSE
// =============================================================================
//
// Canonical Button component for Bitfield Studio. Every button
// in the application uses this component. Built on class-variance-authority for
// type-safe variant composition, with glassmorphism design system tokens.
//
// Consumer files MUST NOT pass styling classes (bg-*, text-*, border-*) via
// className. All visual states are handled through variant, size, and active
// props. className is ONLY for layout (flex, gap, w-*, h-*, absolute, etc.).
//
// =============================================================================
// NON-NEGOTIABLE INVARIANTS
// =============================================================================
//
// 1. ALL colors use CSSOT design tokens (status-*, accent-*, glass-*, bdr-*)
// 2. Variant + size composition via CVA — no manual class string building
// 3. Loading state disables interaction and shows accessible spinner. A press whose handler returns a promise is the
//    button's work, said in the button itself (./press-work.tsx): pending, then a check or a mark, then its label
// 4. Mobile a11y: 44px min touch target on small screens, natural height on desktop
// 5. Forward ref for DOM access and composition with other libraries
// 6. Active/pressed state via `active` prop — consumer NEVER styles active state
// 7. Labeled icon buttons expose their label on hover and keyboard focus
// 8. Consumer className is for LAYOUT ONLY — never bg-*, text-*, border-*
//
// =============================================================================
// =============================================================================
//
// The extensive documentation in this codebase is a critical design feature.
// You are forbidden from simplifying or removing it.
// =============================================================================

import React from 'react';
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import type { VariantProps } from 'class-variance-authority';
import { buttonVariants } from './button-variants.mjs';
import { ArrowRight } from 'lucide-react';
import { cn } from '../cn';
import { PressWorkFace, usePressWork, type ButtonWork } from './press-work';
import { InsideTooltipContext, Tooltip } from '../tooltip/Tooltip';
import {
  controlTargetAttributes,
  controlTargetClass,
  type ControlTargetRole,
} from '../control-target';

// ---------------------------------------------------------------------------
// VARIANT DEFINITIONS — the class list is ./button-variants.mjs (one owner, shared with pages drawn as plain HTML)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ACTIVE STATE — applied when button is toggled/pressed/selected
// ---------------------------------------------------------------------------

// Selected reads at a glance on every look: the active fill plus an inset outline in the look's firmer line colour, so a
// chosen chip differs from its neighbours even where the active and resting fills are close.
const ACTIVE_CLASS = 'bg-[var(--glass-bg-active)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--border-secondary)]';


// ---------------------------------------------------------------------------
// PROPS
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// NAMES FROM OTHER KITS — the words other kits used for the same faces and sizes
// ---------------------------------------------------------------------------

// The coss kit (../coss/ui/button.tsx, now this Button) named its faces and sizes its own way. Each of its names is a row
// here pointing at this Button's own face or size, so a part written against either set of words draws the one face.
const NAMES_FROM_OTHER_KITS = {
  variant: { default: 'primary', outline: 'secondary', destructive: 'danger', 'destructive-outline': 'danger' },
  size: { default: 'md', xl: 'lg', 'icon-sm': 'icon', 'icon-lg': 'icon', 'icon-xl': 'icon' },
} as const;

type OwnVariant = NonNullable<VariantProps<typeof buttonVariants>['variant']>;
type OwnSize = NonNullable<VariantProps<typeof buttonVariants>['size']>;
type ButtonVariant = OwnVariant | keyof typeof NAMES_FROM_OTHER_KITS.variant;
type ButtonSize = OwnSize | keyof typeof NAMES_FROM_OTHER_KITS.size;

const ownVariant = (name: ButtonVariant | null | undefined): OwnVariant | undefined =>
  name == null ? undefined : (NAMES_FROM_OTHER_KITS.variant as Record<string, OwnVariant>)[name] ?? (name as OwnVariant);
// `null` is a caller's "no size" (the face takes the size of the words around it, as buttonClass({ size: null }) draws it on a
// server-sent page); only a size left out takes the default.
const ownSize = (name: ButtonSize | null | undefined): OwnSize | null | undefined =>
  name == null ? name : (NAMES_FROM_OTHER_KITS.size as Record<string, OwnSize>)[name] ?? (name as OwnSize);

interface ButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'>,
    Omit<VariantProps<typeof buttonVariants>, 'variant' | 'size'> {
  /** The face: this Button's own names, or another kit's word for one of them (NAMES_FROM_OTHER_KITS). */
  variant?: ButtonVariant | null;
  size?: ButtonSize | null;
  /** A button that goes somewhere is a link wearing the same face: given an address, the Button is drawn as an anchor. */
  href?: string;
  target?: string;
  rel?: string;
  /** Draw the face on another element (Base UI's render): a face inside something that is itself pressed. */
  render?: useRender.RenderProp;
  /** Loading state — shows spinner, disables button */
  loading?: boolean;
  /** Let a long label wrap inside the button (see the `wrap` face above). */
  wrap?: boolean;
  /** `cta`: the label's weight is the look's --cta-font-weight (else --button-font-weight), see the `emphasis` face above. */
  emphasis?: 'cta' | null;
  /** A trailing arrow after the label (a call to action that goes on). */
  arrow?: boolean;
  /** The work this button runs elsewhere, said in the button; a press that returns a promise needs none. `null`: the
   *  button draws its own work, so a promise its press returns is not said again. */
  work?: ButtonWork | null;
  /** Words while the work runs (else the button's own), when it worked ("Done") and when it failed ("Try again"). */
  pendingLabel?: React.ReactNode;
  doneLabel?: React.ReactNode;
  errorLabel?: React.ReactNode;
  /** Active/pressed/selected state — overrides variant colors with active styling */
  active?: boolean;
  /** Compatibility alias for account-style action tones; ignored when `variant` is explicit. */
  tone?: 'primary' | 'quiet' | 'danger';
  /** Compatibility alias for older solid action buttons; ignored by non-solid variants. */
  color?: 'primary' | 'secondary' | 'accent' | 'success' | 'danger' | 'error';
  /** Shared hit-geometry role. Reorder/reference controls expand to 44×44 on
   * coarse input; all controls retain at least a 24×24 actionable rectangle. */
  targetRole?: ControlTargetRole;
}

function variantForTone(tone: ButtonProps['tone']) {
  if (tone === 'danger') return 'danger';
  if (tone === 'quiet') return 'ghost';
  return 'primary';
}

function variantForSolidColor(color: ButtonProps['color']) {
  if (color === 'success') return 'success';
  if (color === 'danger' || color === 'error') return 'danger';
  if (color === 'accent') return 'accent';
  if (color === 'secondary') return 'secondary';
  return 'primary';
}

// ---------------------------------------------------------------------------
// COMPONENT
// ---------------------------------------------------------------------------

/**
 * Canonical button for Bitfield Studio.
 *
 * Supports six visual variants (primary, secondary, ghost, danger, accent,
 * success), four sizes (sm, md, lg, icon), active toggle state, and a
 * loading state with accessible spinner. A press that returns a promise says its work in the button.
 *
 * @example
 * ```tsx
 * <Button variant="primary" size="md">Save</Button>
 * <Button variant="danger" loading>Deleting...</Button>
 * <Button variant="ghost" size="icon"><Trash2 className="h-4 w-4" /></Button>
 * <Button variant="ghost" size="sm" active={isSelected}>Filter</Button>
 * <Button variant="success" size="sm">Live</Button>
 * ```
 */
const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant: givenVariant, size: givenSize, radius, fullWidth, wrap, emphasis, arrow, loading, work: givenWork, pendingLabel, doneLabel, errorLabel, disabled, active, tone, color, targetRole = 'action', children, onClick, href, render, ...props }, ref) => {
    const insideTooltip = React.useContext(InsideTooltipContext);
    const named = ownVariant(givenVariant);
    const variant: OwnVariant = named === 'solid' ? variantForSolidColor(color) : named ?? (tone ? variantForTone(tone) : 'secondary');
    const size = ownSize(givenSize);
    const iconOnly = size === 'icon' || size === 'icon-xs';
    const { work, onClick: press } = usePressWork(onClick, givenWork, loading);
    const pending = work === 'pending';
    const link = href != null;
    // One element for every face (Base UI's useRender, as the coss kit drew it): a button, or an anchor when the
    // Button goes somewhere, or the element a caller renders it on. A link that cannot be followed now keeps its face
    // and drops its address.
    const button = useRender({
      defaultTagName: link ? 'a' : 'button',
      render,
      ref,
      props: mergeProps<'button'>({
        className: cn(
          buttonVariants({ variant, size, radius, fullWidth, wrap, emphasis }),
          controlTargetClass(targetRole),
          active && ACTIVE_CLASS,
          className,
        ),
        ...controlTargetAttributes(targetRole),
        // The face this button wears, named on it: a page's face sheet (./button-face-css.mjs) starts every Button
        // from the same blank, and a check reads which face a page drew.
        'data-button-face': variant,
        'data-tone': tone,
        'data-work': work,
        'aria-busy': pending || undefined,
        'aria-pressed': active != null ? active : undefined,
        ...(link
          ? { href: disabled || pending ? undefined : href, 'aria-disabled': disabled || pending || undefined }
          : { disabled: disabled || pending }),
        children: <PressWorkFace work={work} iconOnly={iconOnly} pendingLabel={pendingLabel} doneLabel={doneLabel} errorLabel={errorLabel}>{children}{arrow ? <ArrowRight aria-hidden="true" /> : null}</PressWorkFace>,
      } as Record<string, unknown>, { ...props, onClick: press } as Record<string, unknown>),
    });
    const label = props['aria-label'];

    return !insideTooltip && iconOnly && typeof label === 'string' && label.trim()
      ? <Tooltip label={label}>{button}</Tooltip>
      : button;
  }
);

Button.displayName = 'Button';

// ---------------------------------------------------------------------------
// EXPORTS
// ---------------------------------------------------------------------------

export { Button, buttonVariants };
export type { ButtonProps };
