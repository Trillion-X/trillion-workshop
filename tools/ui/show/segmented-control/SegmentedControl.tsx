import * as React from 'react';

import { cn } from '../cn';
import { CheckCircle2, Circle } from 'lucide-react';
import { Icon } from '../icon/Icon';

export type SegmentedControlItem = {
  id: string;
  label: string;
  icon?: React.ReactNode;
  /** A second, quieter line under the label (a change over the range, a count). Any choice with one makes every choice two lines tall. */
  note?: string;
  /** What the note means, for the look to colour (rise, fall): written as `data-note-tone`, never a colour. */
  noteTone?: string;
  disabled?: boolean;
};

export type SegmentedControlProps = {
  items: SegmentedControlItem[];
  value: string;
  ariaLabel: string;
  /** Price and plan choices need room to wrap, unlike a compact toolbar switch. */
  layout?: 'segmented' | 'cards';
  className?: string;
  disabled?: boolean;
  onValueChange: (value: string) => void;
};

export function SegmentedControl({
  items,
  value,
  ariaLabel,
  layout = 'segmented',
  className,
  disabled,
  onValueChange,
}: SegmentedControlProps) {
  const noted = items.some((item) => item.note);
  const cards = layout === 'cards';
  const group = React.useRef<HTMLDivElement>(null);
  function move(event: React.KeyboardEvent<HTMLButtonElement>, id: string) {
    if (!cards || disabled || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const available = items.filter(item => !item.disabled);
    if (!available.length) return;
    event.preventDefault();
    const index = available.findIndex(item => item.id === id);
    const next = event.key === 'Home' ? available[0] : event.key === 'End' ? available.at(-1)! : available[(index + (['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1) + available.length) % available.length];
    onValueChange(next.id);
    const indexInGroup = items.findIndex(item => item.id === next.id);
    group.current?.querySelectorAll<HTMLButtonElement>('[role=radio]')[indexInGroup]?.focus();
  }
  return (
    // A corner holder (screen-look nested-corners.css): its choices' corners follow its own, less the line and padding.
    <div
      ref={group}
      role="radiogroup"
      aria-label={ariaLabel}
      data-layout={layout}
      data-segmented-control=""
      data-corner-holder=""
      data-noted={noted ? 'true' : undefined}
      className={cn(
        cards ? 'grid w-full min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2' : 'inline-flex max-w-full items-center gap-0.5 border border-[var(--border-primary)] bg-[var(--glass-bg-subtle)] p-0.5',
        !cards && (noted ? 'h-12' : 'h-9'),
        disabled && 'opacity-50',
        className,
      )}
    >
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={item.note ? `${item.label}, ${item.note}` : item.label}
            title={item.note ? `${item.label}, ${item.note}` : item.label}
            disabled={disabled || item.disabled}
            data-corner-follows=""
            data-option-id={item.id}
            onKeyDown={event => move(event, item.id)}
            tabIndex={cards ? (selected || (!items.some(choice => choice.id === value && !choice.disabled) && items.find(choice => !choice.disabled)?.id === item.id) ? 0 : -1) : undefined}
            className={cn(
              cards ? 'inline-flex min-h-11 min-w-0 w-full items-center justify-start gap-2 px-3 py-3 text-left text-[length:var(--font-size-body)] font-semibold text-[var(--text-secondary)] border border-[var(--border-primary)] rounded-[var(--radius-control)] transition-colors' : 'inline-flex h-full shrink-0 items-center justify-center gap-2 px-3 text-xs font-semibold text-[var(--text-muted)] transition-colors',
              'hover:bg-[var(--glass-bg-hover)] hover:text-[var(--text-primary)] focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-focus)] disabled:cursor-not-allowed disabled:opacity-40',
              selected && 'bg-[var(--glass-bg-active)] text-[var(--text-primary)] shadow-sm',
              cards && selected && 'border-[var(--text-primary)]',
            )}
            onClick={() => onValueChange(item.id)}
          >
            {cards ? <Icon icon={selected ? CheckCircle2 : Circle} size="lg" aria-hidden="true" /> : null}
            {item.icon ? <span className="shrink-0" aria-hidden="true">{item.icon}</span> : null}
            {item.note ? (
              <span className="flex flex-col items-center leading-tight">
                <span className="whitespace-nowrap">{item.label}</span>
                <span className="whitespace-nowrap text-[0.9em] font-medium" data-segmented-note="" data-note-tone={item.noteTone}>{item.note}</span>
              </span>
            ) : <span className={cards ? 'min-w-0 whitespace-normal break-words leading-snug' : 'whitespace-nowrap'}>{item.label}</span>}
          </button>
        );
      })}
    </div>
  );
}
