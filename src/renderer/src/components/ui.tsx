import type { ButtonHTMLAttributes, ReactNode } from 'react';

type ButtonVariant = 'primary' | 'secondary';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-accent-fg hover:bg-fg/90 disabled:bg-fg/70',
  secondary: 'border border-border bg-surface text-fg hover:bg-surface-2 disabled:text-muted',
};

export function Button({
  variant = 'primary',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button
      type="button"
      className={`inline-flex h-9 items-center justify-center gap-2 rounded-control px-4 font-medium text-base transition-colors duration-(--duration-fast) ease-(--ease-out) disabled:cursor-default ${BUTTON_VARIANTS[variant]} ${className}`}
      {...props}
    />
  );
}

export function KeyMark() {
  return (
    <div className="flex size-14 items-center justify-center rounded-card border border-border bg-surface">
      <svg
        viewBox="0 0 24 24"
        className="size-7 text-fg"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="7.5" cy="12" r="4" />
        <path d="M11.5 12H21M17.5 12v3M20.5 12v2" />
      </svg>
    </div>
  );
}

export function InsecureDevBadge() {
  return (
    <div className="no-drag fixed top-3.5 right-4 rounded-full border border-warning px-2.5 py-0.5 font-medium text-warning text-xs">
      Insecure dev key
    </div>
  );
}

/** The window's top strip: lets the hidden-inset title bar drag the window and clears the traffic lights. */
export function TitleBar({ children }: { children?: ReactNode }) {
  return <div className="drag-region flex h-13 shrink-0 items-center pl-20">{children}</div>;
}

export function AuthLayout({
  title,
  body,
  action,
  status,
}: {
  title: string;
  body: string;
  action: ReactNode;
  status: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col">
      <TitleBar />
      <main className="flex flex-1 items-center justify-center px-6 pb-13">
        <div className="flex w-full max-w-80 animate-enter flex-col items-center text-center">
          <KeyMark />
          <h1 className="mt-6 font-semibold text-fg text-xl tracking-[-0.01em]">{title}</h1>
          <p className="mt-1.5 text-muted text-base">{body}</p>
          <div className="mt-8 w-full">{action}</div>
          {/* Fixed height so a status message never shifts the layout. */}
          <div className="mt-3 min-h-10 text-sm" aria-live="polite">
            {status}
          </div>
        </div>
      </main>
    </div>
  );
}
