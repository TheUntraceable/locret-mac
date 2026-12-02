export type Latest<R> = { current: true; value: R } | { current: false };

/**
 * Wraps an async call so only the most recent one's answer counts. Search replies can arrive out of
 * order; an older, slower one must never replace the results of what was typed since.
 */
export function latestOnly<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  let sequence = 0;
  return async (...args: A): Promise<Latest<R>> => {
    const mine = ++sequence;
    try {
      const value = await fn(...args);
      return mine === sequence ? { current: true, value } : { current: false };
    } catch (error) {
      if (mine !== sequence) return { current: false };
      throw error;
    }
  };
}
