import type { Notice } from './types';
import { kstDay } from './time';

const DAY = 86_400_000;

/** Posted in the last 2 days, or first seen by PNUtify in the last day. Drives the "New" badge. */
export function isNewNotice(n: Notice, now: number): boolean {
  const posted = n.postedAt ?? n.firstSeenAt;
  return now - posted < 2 * DAY || now - n.firstSeenAt < DAY;
}

/** What the Briefing counts as new: arrived since the last visit, or new by the rule above. */
export function isFreshNotice(n: Notice, now: number, sinceTs: number): boolean {
  return n.firstSeenAt > sinceTs || isNewNotice(n, now);
}

/** Posted on the given Korea-time day ("2026-11-30"), going by the board's own date. */
export function postedOn(n: Notice, day: string): boolean {
  const m = n.date?.match(/(\d{4})\D(\d{1,2})\D(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` === day;
  return kstDay(n.postedAt ?? n.firstSeenAt) === day;
}
