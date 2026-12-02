import { Progress as BaseProgress } from '@base-ui/react/progress';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { Check, ChevronsUpDown } from 'lucide-react';
import type { InputHTMLAttributes, Ref, TextareaHTMLAttributes } from 'react';
import { POPUP_CLASS } from './menu';

const FIELD =
  'no-drag w-full rounded-control border border-border bg-field text-fg selectable transition-colors duration-(--duration-fast) ease-(--ease-out) placeholder:text-faint hover:border-border-2 focus:border-border-strong disabled:text-faint aria-invalid:border-danger/70';

export function Input({
  className = '',
  ref,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <input ref={ref} className={`${FIELD} h-9 px-3 text-base ${className}`} {...props} />;
}

export function Textarea({
  className = '',
  ref,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  return <textarea ref={ref} className={`${FIELD} resize-none px-3 py-2 text-base ${className}`} {...props} />;
}

export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <BaseSwitch.Root
      checked={checked}
      onCheckedChange={(next) => onCheckedChange(next)}
      aria-label={label}
      disabled={disabled}
      className="no-drag relative inline-flex h-5 w-8 shrink-0 items-center rounded-full border border-border-2 bg-surface-3 p-0.5 transition-colors duration-(--duration-fast) ease-(--ease-out) data-checked:border-fg-2 data-checked:bg-fg-2 data-disabled:opacity-50"
    >
      <BaseSwitch.Thumb className="size-3.5 rounded-full bg-muted transition-[translate,background-color] duration-(--duration-fast) ease-(--ease-out) data-checked:translate-x-3 data-checked:bg-bg" />
    </BaseSwitch.Root>
  );
}

export interface SelectOption<V extends string> {
  value: V;
  label: string;
  disabled?: boolean;
}

export function Select<V extends string>({
  value,
  options,
  onValueChange,
  label,
  placeholder = 'Choose…',
  disabled,
  className = '',
}: {
  value: V | null;
  options: readonly SelectOption<V>[];
  onValueChange: (value: V) => void;
  label: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <BaseSelect.Root
      value={value}
      items={options}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next as V);
      }}
      disabled={disabled}
    >
      <BaseSelect.Trigger
        aria-label={label}
        className={`no-drag flex h-8 min-w-44 items-center justify-between gap-2 rounded-control border border-border bg-field pr-2 pl-3 text-fg text-sm hover:border-border-2 data-disabled:text-faint data-popup-open:border-border-strong ${className}`}
      >
        <BaseSelect.Value className="truncate data-placeholder:text-faint" placeholder={placeholder} />
        <BaseSelect.Icon className="text-faint">
          <ChevronsUpDown size={14} strokeWidth={1.75} />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner alignItemWithTrigger={false} sideOffset={6} collisionPadding={12} className="z-40">
          <BaseSelect.Popup className={`${POPUP_CLASS} max-h-72 min-w-(--anchor-width) overflow-y-auto`}>
            <BaseSelect.List>
              {options.map((option) => (
                <BaseSelect.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className="flex h-8 items-center gap-2 rounded-[7px] pr-2 pl-2 text-sm outline-none select-none data-disabled:text-faint data-highlighted:bg-surface-3"
                >
                  <BaseSelect.ItemText className="flex-1 truncate">{option.label}</BaseSelect.ItemText>
                  <BaseSelect.ItemIndicator className="text-fg">
                    <Check size={14} strokeWidth={2} />
                  </BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}

/** Null value means the amount is unknown; the bar then shows activity without claiming progress. */
export function Progress({
  value,
  label,
  className = '',
}: {
  value: number | null;
  label: string;
  className?: string;
}) {
  return (
    <BaseProgress.Root value={value} aria-label={label} className={className}>
      <BaseProgress.Track className="relative h-1 overflow-hidden rounded-full bg-surface-3">
        <BaseProgress.Indicator className="block h-full rounded-full bg-muted transition-[width] duration-(--duration-base) ease-(--ease-out) data-indeterminate:w-1/3 data-indeterminate:animate-[indeterminate_1.4s_ease-in-out_infinite]" />
      </BaseProgress.Track>
    </BaseProgress.Root>
  );
}
