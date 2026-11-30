import { describe, expect, it } from 'vitest';
import { dday, dueDay, dueHour, formatDue, isMidnight } from '../client/time';
import { weeklyMessage } from '../weekly';
import { dueText } from '../push';

const at = (iso: string) => Date.parse(iso);
// Monday Nov 30, 2 pm in Korea.
const NOW = at('2026-11-30T14:00:00+09:00');

describe('a deadline at 12:00 AM is the end of the day before', () => {
  const tonight = at('2026-12-01T00:00:00+09:00');

  it('is due today, D-DAY, at "midnight"', () => {
    expect(isMidnight(tonight)).toBe(true);
    expect(dueDay(tonight)).toBe('2026-11-30');
    expect(dueHour(tonight)).toBe(24);
    expect(dday(tonight, NOW)).toEqual({ label: 'D-DAY', tone: 'today' });
    expect(formatDue(tonight, NOW)).toBe('Today midnight');
    expect(dueText(tonight)).toBe('Mon 30 Nov, 24:00');
  });

  it('leaves other times alone', () => {
    const late = at('2026-11-30T23:59:00+09:00');
    const early = at('2026-12-01T00:01:00+09:00');
    expect(dueDay(late)).toBe('2026-11-30');
    expect(dueDay(early)).toBe('2026-12-01');
    expect(dday(early, NOW).label).toBe('D-1');
    expect(formatDue(early, NOW)).toMatch(/^Tomorrow 12:01/);
    expect(formatDue(at('2026-12-02T00:00:00+09:00'), NOW)).toBe('Tomorrow midnight');
    // Sunday 00:00 is Saturday night's.
    expect(formatDue(at('2026-12-06T00:00:00+09:00'), NOW)).toBe('Sat, Dec 5, midnight');
  });

  it('counts in the week it ends, in the weekly preview', () => {
    const from = at('2026-11-30T00:00:00+09:00');
    const win = { weekKey: '2026-11-30', from, to: from + 7 * 86_400_000 };
    const msg = weeklyMessage(
      [
        { title: 'Last week', dueDate: from }, // Sunday night's
        { title: 'Lab', dueDate: at('2026-12-01T00:00:00+09:00') }, // Monday night's
        { title: 'Essay', dueDate: win.to }, // this Sunday night's
      ],
      win,
    );
    expect(msg).toEqual({ title: 'Your week: 2 deadlines', body: 'Mon: Lab · Sun: Essay' });
  });
});
