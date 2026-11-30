import { describe, expect, it } from 'vitest';
import { postedOn } from '../client/notices';
import type { Notice } from '../client/types';

const notice = (date: string, postedAt: number | null = null, firstSeenAt = 0) => ({ id: 'x', title: 't', source: 'cse', date, postedAt, url: '', pinned: false, firstSeenAt }) as Notice;

describe("the Briefing's today", () => {
  it("goes by the board's own date, in any of the formats boards use", () => {
    expect(postedOn(notice('2026.11.30'), '2026-11-30')).toBe(true);
    expect(postedOn(notice('2026-11-30'), '2026-11-30')).toBe(true);
    expect(postedOn(notice('2026/11/3'), '2026-11-03')).toBe(true);
    expect(postedOn(notice('2026.11.29'), '2026-11-30')).toBe(false);
  });

  it('falls back to when it was posted or first seen, in Korea time', () => {
    // 23:30 on Nov 29 in Korea is still the 29th, though it's the 29th 14:30 UTC.
    expect(postedOn(notice('', Date.parse('2026-11-29T23:30:00+09:00')), '2026-11-29')).toBe(true);
    expect(postedOn(notice('', null, Date.parse('2026-11-30T00:10:00+09:00')), '2026-11-30')).toBe(true);
  });
});
