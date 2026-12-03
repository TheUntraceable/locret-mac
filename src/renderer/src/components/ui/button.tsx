import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { Tip } from './tooltip';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
type ButtonSize = 'md' | 'sm' | 'xs';

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-accent-fg hover:bg-accent/90 disabled:bg-accent/70',
  secondary:
    'border border-border-2 bg-surface text-fg hover:border-border-strong hover:bg-surface-2 disabled:border-border disabled:bg-surface disabled:text-faint',
  ghost: 'text-muted hover:bg-surface hover:text-fg disabled:text-faint disabled:hover:bg-transparent',
  danger: 'bg-danger text-fg hover:bg-danger/85 disabled:bg-danger/50',
};

const SIZES: Record<ButtonSize, string> = {
  md: 'h-9 px-4 text-base',
  sm: 'h-8 px-3 text-sm',
  xs: 'h-7 px-2.5 text-sm',
};

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  ref?: Ref<HTMLButtonElement>;
};

export function buttonClass(variant: ButtonVariant = 'primary', size: ButtonSize = 'md') {
  return `no-drag inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control font-medium transition-colors duration-(--duration-fast) ease-(--ease-out) disabled:cursor-default ${VARIANTS[variant]} ${SIZES[size]}`;
}

export function Button({ variant = 'primary', size = 'md', className = '', ...props }: ButtonProps) {
  return <button type="button" className={`${buttonClass(variant, size)} ${className}`} {...props} />;
}

type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** Names the button for screen readers and in its tooltip. */
  label: string;
  shortcut?: string;
  size?: 'sm' | 'md';
  /** Pressed or open: shown in the hover style. */
  active?: boolean;
  tooltip?: boolean;
  children: ReactNode;
  ref?: Ref<HTMLButtonElement>;
};

export function IconButton({
  label,
  shortcut,
  size = 'md',
  active = false,
  tooltip = true,
  className = '',
  children,
  ...props
}: IconButtonProps) {
  const button = (
    <button
      type="button"
      aria-label={label}
      className={`no-drag inline-flex shrink-0 items-center justify-center rounded-control transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-surface-2 hover:text-fg disabled:text-border-strong disabled:hover:bg-transparent data-popup-open:bg-surface-2 data-popup-open:text-fg ${size === 'md' ? 'size-8' : 'size-7'} ${active ? 'bg-surface-2 text-fg' : 'text-muted'} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
  return tooltip ? (
    <Tip label={label} shortcut={shortcut}>
      {button}
    </Tip>
  ) : (
    button
  );
}
