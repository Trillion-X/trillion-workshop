// tools/ui/show/button/button-variants.d.mts
//
// Types of ./button-variants.mjs, so the React Button (./Button.tsx) reads the class list typed.
import type { cva } from 'class-variance-authority';

type Words<K extends string> = { [Name in K]: string };

declare const buttonVariants: ReturnType<typeof cva<{
  variant: Words<'primary' | 'secondary' | 'ghost' | 'plain' | 'link' | 'chevron' | 'danger' | 'danger-hover' | 'accent' | 'solid' | 'success' | 'confirm'>;
  size: Words<'xs' | 'sm' | 'md' | 'lg' | 'cta' | 'icon' | 'icon-xs' | 'nav' | 'menu' | 'option-row'>;
  radius: Words<'md' | 'full' | 'cta' | 'inherit'>;
  fullWidth: Words<'true' | 'false'>;
  wrap: Words<'true' | 'false'>;
  emphasis: Words<'cta'>;
}>>;

declare function buttonClass(options?: Parameters<typeof buttonVariants>[0]): string;

export { buttonClass, buttonVariants };
