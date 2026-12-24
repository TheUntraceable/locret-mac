import { type ReactNode, useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../lib/opening';
import { type Arrival, type KeyScene, mountKeyScene } from './key-scene';

export const QUIET_LINK = 'no-drag rounded-control px-2 py-1 text-muted text-sm hover:text-fg';

export function InsecureDevBadge() {
  return (
    <div className="no-drag fixed top-3.5 left-1/2 z-30 -translate-x-1/2 rounded-full border border-warning bg-bg px-2.5 py-0.5 font-medium text-warning text-xs">
      Insecure dev key
    </div>
  );
}

/** The window's top strip: lets the hidden-inset title bar drag the window and clears the traffic lights. */
export function TitleBar({ children }: { children?: ReactNode }) {
  return <div className="drag-region flex h-13 shrink-0 items-center pl-20">{children}</div>;
}

export interface MarkState {
  /** How the key first appears; read once, when the screen mounts. */
  arrival: Arrival;
  waiting: boolean;
  /** Counts failed attempts; each new one shakes the key. */
  failures: number;
  opening: boolean;
}

/** The same key, drawn, for when WebGL is unavailable. */
function DrawnKey({ failures, opening }: Pick<MarkState, 'failures' | 'opening'>) {
  return (
    <div key={failures} className={`h-full ${failures > 0 ? 'animate-key-shake' : ''}`}>
      <svg
        viewBox="0 0 48 48"
        className="size-full animate-enter text-fg"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <g transform="rotate(-31.5 24 24)">
          <g className={`origin-center [transform-box:fill-box] ${opening ? 'animate-key-turn' : ''}`}>
            <circle cx="11" cy="24" r="7.5" vectorEffect="non-scaling-stroke" />
            <circle cx="11" cy="24" r="3" vectorEffect="non-scaling-stroke" />
            <path d="M18.5 24H43M34 24v4.5M39 24v6" vectorEffect="non-scaling-stroke" />
          </g>
        </g>
      </svg>
    </div>
  );
}

function KeyStage({ arrival, waiting, failures, opening, compact }: MarkState & { compact: boolean }) {
  const anchor = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<KeyScene | null>(null);
  const firstArrival = useRef(arrival);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const box = anchor.current;
    const element = host.current;
    if (!box || !element) return;
    const mounted = mountKeyScene(element, {
      markHeight: () => box.clientHeight,
      arrival: firstArrival.current,
      reduced: prefersReducedMotion(),
      onLost: () => setDrawn(true),
    });
    if (!mounted) {
      setDrawn(true);
      return;
    }
    scene.current = mounted;
    return () => {
      scene.current = null;
      mounted.dispose();
    };
  }, []);

  useEffect(() => scene.current?.setWaiting(waiting), [waiting]);
  useEffect(() => {
    if (failures > 0) scene.current?.shake();
  }, [failures]);
  useEffect(() => {
    if (opening) scene.current?.open();
  }, [opening]);

  return (
    <div
      ref={anchor}
      className={`relative flex h-(--mark) w-full shrink-0 items-center justify-center ${compact ? '[--mark:clamp(64px,12vh,112px)]' : '[--mark:clamp(120px,21vh,168px)]'}`}
    >
      {/* Wider and taller than the key so the lattice around it has room to fade out. */}
      <div
        ref={host}
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 left-1/2 h-[calc(var(--mark)*1.6)] w-[min(calc(var(--mark)*4),100vw)] -translate-x-1/2 -translate-y-1/2 ${drawn ? 'hidden' : firstArrival.current === 'fade' ? 'animate-fade-in' : ''}`}
      />
      {drawn && <DrawnKey failures={failures} opening={opening} />}
    </div>
  );
}

const FACTS = ['Encrypted with AES-256', 'Key in the Secure Enclave', 'Chats stored only on this Mac'];

export function AuthLayout({
  title,
  body,
  action,
  status,
  secondary,
  mark,
  compact = false,
  wide = false,
}: {
  title: string;
  body: string;
  action: ReactNode;
  /** Leave out where nothing can go wrong before the screen moves on, and the slot is not reserved. */
  status?: ReactNode;
  /** A quieter way forward, under the status line. */
  secondary?: ReactNode;
  mark: MarkState;
  /** A taller form below: the key steps back to make room. */
  compact?: boolean;
  /** Room for share words. */
  wide?: boolean;
}) {
  // Over the shell, which mounts underneath the moment the vault opens and rises in as this clears.
  const words = mark.opening ? 'animate-recede' : 'animate-enter';
  return (
    <div data-auth-screen className="fixed inset-0 z-20 flex flex-col" inert={mark.opening}>
      <TitleBar />
      <main className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 pb-4">
        <div className={`my-auto flex w-full flex-col items-center text-center ${wide ? 'max-w-104' : 'max-w-72'}`}>
          <KeyStage {...mark} compact={compact} />
          <div className={`flex w-full flex-col items-center ${words}`}>
            <h1 className="mt-8 font-serif text-[28px] text-fg leading-9 tracking-[-0.01em]">{title}</h1>
            <p className="mt-1 text-base text-muted">{body}</p>
            <div className="mt-7 w-full">{action}</div>
            {/* Fixed height so a status message never shifts the layout. */}
            {status !== undefined && (
              <div className="mt-3 min-h-10 text-sm" aria-live="polite">
                {status}
              </div>
            )}
            {secondary}
          </div>
        </div>
      </main>
      <footer className={`flex shrink-0 flex-wrap justify-center gap-x-2 px-6 pb-5 text-2xs text-faint ${words}`}>
        {FACTS.map((fact, index) => (
          <span key={fact} className="flex gap-x-2">
            {index > 0 && (
              <span aria-hidden="true" className="text-border-strong">
                ·
              </span>
            )}
            {fact}
          </span>
        ))}
      </footer>
    </div>
  );
}
