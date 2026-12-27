const BARS = [
  { above: 0.08, height: 'h-1.5' },
  { above: 0.22, height: 'h-2' },
  { above: 0.4, height: 'h-2.5' },
  { above: 0.6, height: 'h-3' },
  { above: 0.8, height: 'h-3.5' },
];

/** That the microphone hears something: `level` is 0 to 1. */
export function LevelMeter({ level }: { level: number }) {
  return (
    <span className="flex h-4 items-center gap-0.5" aria-hidden>
      {BARS.map((bar) => (
        <span
          key={bar.above}
          className={`w-0.5 rounded-full transition-colors duration-(--duration-fast) ${bar.height} ${level >= bar.above ? 'bg-fg-2' : 'bg-border-strong'}`}
        />
      ))}
    </span>
  );
}
