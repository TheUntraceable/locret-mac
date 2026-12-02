export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export const FOLLOW_THRESHOLD = 48;

export function distanceFromBottom({ scrollTop, scrollHeight, clientHeight }: ScrollMetrics): number {
  return Math.max(0, scrollHeight - clientHeight - scrollTop);
}

/**
 * Whether new output should pull the view down. Decided on the last scroll the person made, not on
 * the position after growth: a long delta lands the bottom far below without them having moved.
 */
export function createScrollFollow(threshold = FOLLOW_THRESHOLD) {
  let following = true;
  return {
    get following() {
      return following;
    },
    onScroll(metrics: ScrollMetrics): boolean {
      following = distanceFromBottom(metrics) <= threshold;
      return following;
    },
    /** Where to scroll after content changed size, or null to stay put. */
    onGrow(metrics: ScrollMetrics): number | null {
      return following ? metrics.scrollHeight - metrics.clientHeight : null;
    },
    /** The view was moved to show something else (a search result), so new output must not pull it away. */
    stopFollowing() {
      following = false;
    },
    jumpToLatest(metrics: ScrollMetrics): number {
      following = true;
      return metrics.scrollHeight - metrics.clientHeight;
    },
  };
}

/** Older messages were added above: keep the same content under the eye. */
export function anchoredScrollTop(before: ScrollMetrics, afterScrollHeight: number): number {
  return before.scrollTop + (afterScrollHeight - before.scrollHeight);
}
