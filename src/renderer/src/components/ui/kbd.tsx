import type { ReactNode } from 'react';

export function Kbd({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <kbd className={`font-sans text-faint text-xs tabular-nums tracking-[0.04em] ${className}`}>{children}</kbd>;
}

type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger';

const TONES: Record<BadgeTone, string> = {
  neutral: 'border-border-2 text-muted',
  success: 'border-success/60 text-success-fg',
  warning: 'border-warning/45 text-warning',
  danger: 'border-danger/60 text-danger-fg',
};

export function Badge({ tone = 'neutral', children }: { tone?: BadgeTone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full border px-2 font-medium text-2xs ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}
