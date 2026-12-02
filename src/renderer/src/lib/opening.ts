/**
 * How long the vault takes to open on screen, from the moment main says it is open. The key scene
 * (`components/key-scene.ts`) and the shell's rise (`--animate-shell-in` in styles.css) are timed
 * to fit inside it.
 */
export const OPENING_MS = 440;

export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Asks main to open the vault and, once it has, plays the opening before handing over. `onOpening`
 * runs the moment the vault is open, so the shell's code and data load while the animation plays
 * rather than after it. A request that fails throws before anything opens.
 */
export async function openVault<T>(
  request: () => Promise<T>,
  {
    onOpening,
    onOpened,
    reducedMotion,
  }: { onOpening: () => void; onOpened: (result: T) => void; reducedMotion: boolean },
): Promise<void> {
  const result = await request();
  onOpening();
  if (!reducedMotion) await new Promise((resolve) => setTimeout(resolve, OPENING_MS));
  onOpened(result);
}
