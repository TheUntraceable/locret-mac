import { describe, expect, test } from 'vitest';
import { anchoredScrollTop, createScrollFollow, distanceFromBottom } from './scroll-follow';

const at = (scrollTop: number, scrollHeight = 2_000, clientHeight = 600) => ({ scrollTop, scrollHeight, clientHeight });

describe('scroll follow', () => {
  test('follows from the start, so an opened chat lands at the bottom', () => {
    const follow = createScrollFollow();
    expect(follow.onGrow(at(0))).toBe(1_400);
  });

  test('keeps following within 48px of the bottom', () => {
    const follow = createScrollFollow();
    follow.onScroll(at(1_400 - 48));
    expect(follow.following).toBe(true);
    expect(follow.onGrow(at(1_352, 2_300))).toBe(1_700);
  });

  test('stops following once scrolled further up than 48px', () => {
    const follow = createScrollFollow();
    follow.onScroll(at(1_400 - 49));
    expect(follow.following).toBe(false);
    expect(follow.onGrow(at(1_351, 2_300))).toBeNull();
  });

  test('growth alone never stops following, however large the jump', () => {
    const follow = createScrollFollow();
    follow.onScroll(at(1_400));
    expect(follow.onGrow(at(1_400, 9_000))).toBe(8_400);
  });

  test('scrolling back near the bottom resumes following', () => {
    const follow = createScrollFollow();
    follow.onScroll(at(200));
    follow.onScroll(at(1_390));
    expect(follow.following).toBe(true);
  });

  test('jump to latest resumes following and targets the bottom', () => {
    const follow = createScrollFollow();
    follow.onScroll(at(0));
    expect(follow.jumpToLatest(at(0, 3_000))).toBe(2_400);
    expect(follow.following).toBe(true);
  });

  test('after jumping to a found message, new output leaves the view where it is', () => {
    const follow = createScrollFollow();
    follow.onScroll(at(1_400));
    follow.stopFollowing();
    expect(follow.onGrow(at(700, 2_400))).toBeNull();
  });

  test('distance is never negative when overscrolled', () => {
    expect(distanceFromBottom(at(1_500))).toBe(0);
  });

  test('prepending keeps the visible content in place', () => {
    expect(anchoredScrollTop(at(120, 2_000), 3_250)).toBe(1_370);
  });
});
