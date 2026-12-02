/** The lock screen's greeting for an hour of the local day (0–23). */
export function greeting(hour: number): string {
  if (hour >= 5 && hour < 12) return 'Good morning.';
  if (hour >= 12 && hour < 18) return 'Good afternoon.';
  if (hour >= 18 && hour < 23) return 'Good evening.';
  return 'Still up?';
}
