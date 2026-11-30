import webpush, { type PushSubscription } from 'web-push';
import { getRedis, KEYS, withLock } from './redis';
import {
  BOARD_DOWN_ALERT_MS,
  checkBoards,
  planChecks,
  readDemand,
  readMeta,
  recordDemand,
  type BoardSnapshot,
  type Notice,
} from './notices';
import { OWNER_KEYS, ownerEnabled, type LastPush } from './owner';
import { boardBySource } from './scrapeNotices';
import { isKnownBoard } from './boardList';
import { weeklyMessage, weeklyWindow } from './weekly';
import { CAL_KEYS, refreshCalendars, withCalendar, type CalendarDeadline, type CalendarRefresh } from './platoCalendar';
import { getOwnerData, getOwnerState, ownerDataStale, syncOwner, type OwnerData } from './ownerSync';

/**
 * What a device gets alerts for: the boards listed in `boards`, deadline
 * reminders, the weekly preview, and (owner devices only) PLATO/NESPA posts.
 */
export type Categories = { boards: string[]; tasks: boolean; weekly: boolean; courses: boolean };
/** Nothing is on until the student turns it on. */
export const DEFAULT_CATEGORIES: Categories = { boards: [], tasks: false, weekly: false, courses: false };
const MAX_ALERT_BOARDS = 12;

export function normalizeCategories(value: unknown): Categories {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const boards = Array.isArray(v.boards) ? v.boards.filter(isKnownBoard) : [];
  // Earlier versions stored one switch per board: { cse: true, international: false, ... }.
  for (const legacy of ['cse', 'international']) if (v[legacy] === true && !Array.isArray(v.boards)) boards.push(legacy);
  return {
    boards: [...new Set(boards)].slice(0, MAX_ALERT_BOARDS),
    tasks: v.tasks === true,
    weekly: v.weekly === true,
    courses: v.courses === true,
  };
}

export type PushPayload = { title: string; body: string; url: string; tag: string };

/** A notice only triggers a push while it's fresh: seen in the last day and posted in the last 3. */
const NOTICE_PUSH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const NOTICE_POST_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_INDIVIDUAL_NOTICE_PUSHES = 3;
const REMINDERS = [
  { key: '24h', withinMs: 24 * 60 * 60 * 1000 },
  { key: '1h', withinMs: 60 * 60 * 1000 },
] as const;

type StoredTask = { id: string; title: string; course?: string; dueDate: number | string };

function configureVapid(): boolean {
  const pub = process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return false;
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://www.pnutify.app', pub, priv);
  return true;
}

function statusOf(err: unknown): number | undefined {
  return typeof err === 'object' && err !== null && 'statusCode' in err ? (err as { statusCode?: number }).statusCode : undefined;
}

/** 404/410 mean the browser dropped the subscription. 403 usually means a VAPID key mismatch — don't delete everyone over that. */
const isGone = (err: unknown) => [404, 410].includes(statusOf(err) ?? 0);

function noticeTarget(n: Notice): string {
  return `/?tab=notices&notice=${encodeURIComponent(n.id)}`;
}

/** "Fri 26 Nov, 23:59" in Korea time. A deadline at midnight is the end of the day before: "Mon 30 Nov, 24:00". */
export function dueText(t: number): string {
  const opts = { timeZone: 'Asia/Seoul', weekday: 'short', day: 'numeric', month: 'short' } as const;
  if ((t + 9 * 3_600_000) % 86_400_000 < 60_000) return `${new Intl.DateTimeFormat('en-GB', opts).format(t - 60_000)}, 24:00`;
  return new Intl.DateTimeFormat('en-GB', { ...opts, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t);
}

export function hoursText(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 60) return `${mins} min`;
  const h = Math.round(mins / 60);
  return `${h} hour${h === 1 ? '' : 's'}`;
}

export type RunReport = {
  ok: boolean;
  skipped?: string;
  /** "quick": only page 1 was read and nothing was new. "full": at least one board was read fully. */
  checked?: 'quick' | 'full';
  /** Boards looked at this run, and how many of them were read fully. */
  boards?: { checked: number; full: number };
  noticeCount: number;
  freshNotices: number;
  deadlinesChecked: boolean;
  devices: number;
  sent: number;
  pruned: number;
  staleSources: string[];
  /** Boards that have failed for BOARD_DOWN_ALERT_MS or more: the scraper may need fixing. */
  boardsDown: string[];
  /** PLATO calendar links: how many were re-read this run, and how many new deadlines they had. */
  calendars?: { refreshed: number; added: number };
  /** Owner mode: whether PLATO/NESPA were re-read this run, and how many new course posts were found. */
  owner?: { synced: boolean; fresh: number };
};

type CourseItem = { id: string; title: string; source: 'PLATO' | 'NESPA'; course: string; postedAt: number | null; url: string };

/** New PLATO announcements and NESPA notices, as one list. */
function courseItems(d: OwnerData | null): CourseItem[] {
  const plato = (d?.plato.data?.announcements ?? []).map((a) => ({ id: a.id, title: a.title, source: 'PLATO' as const, course: a.course, postedAt: a.postedAt, url: a.url }));
  const nespa = (d?.nespa.data?.notices ?? []).map((n) => ({ id: n.id, title: n.title, source: 'NESPA' as const, course: 'NESPA', postedAt: n.postedAt, url: n.url }));
  return [...plato, ...nespa];
}

/** PLATO deadlines and NESPA assignments, shaped like the owner's own tasks, minus the ones marked done. */
function externalTasks(d: OwnerData | null, done: Set<string>, now: number): StoredTask[] {
  // Handed-in ones (finished) need no reminder.
  const plato = (d?.plato.data?.deadlines ?? []).filter((x) => !x.finished).map((x) => ({ id: x.id, title: x.title, course: x.course || 'PLATO', dueDate: x.dueAt }));
  const nespa = (d?.nespa.data?.assignments ?? [])
    .filter((a) => a.dueAt !== null && !a.score)
    .map((a) => ({ id: a.id, title: a.title, course: 'NESPA', dueDate: a.dueAt as number }));
  return [...plato, ...nespa].filter((t) => !done.has(t.id) && t.dueDate > now);
}

/**
 * One device's deadlines right now, from the same sources the weekly preview
 * uses: the tasks its app uploaded, its PLATO calendar link, and on owner
 * devices the owner's PLATO/NESPA deadlines.
 */
export async function deviceDeadlines(redis: NonNullable<ReturnType<typeof getRedis>>, deviceId: string, now: number): Promise<{ title: string; dueDate: number }[]> {
  const [raw, entry, owner] = await Promise.all([
    redis.get<StoredTask[]>(KEYS.tasks(deviceId)).catch(() => null),
    redis.get<{ deadlines: CalendarDeadline[]; clientSeenAt: number; error?: string | null }>(CAL_KEYS.entry(deviceId)).catch(() => null),
    redis.sismember(OWNER_KEYS.devices, deviceId).catch(() => 0),
  ]);
  const calendar = entry && entry.error !== 'expired' ? { deadlines: entry.deadlines, clientSeenAt: entry.clientSeenAt } : undefined;
  let ownerDeadlines: StoredTask[] = [];
  if (owner) {
    const [data, state] = await Promise.all([getOwnerData(), getOwnerState()]);
    ownerDeadlines = externalTasks(data, new Set(Object.entries(state.external).filter(([, x]) => x.done).map(([id]) => id)), now);
  }
  return [...withCalendar(Array.isArray(raw) ? raw : [], calendar, now), ...ownerDeadlines].map((t) => ({
    title: t.title,
    dueDate: typeof t.dueDate === 'number' ? t.dueDate : Date.parse(t.dueDate),
  }));
}

/** Deadline reminders are checked at most this often, which keeps per-minute runs cheap. */
export const DEADLINE_CHECK_EVERY_MS = 4.5 * 60 * 1000;
const DEVICE_BATCH = 50;

type Outgoing = { payload: PushPayload; urgency: 'high' | 'normal' };

const pushedKey = (board: string) => `push:pushed:${board}`;

/**
 * Notices on these boards that nobody has been alerted about, if they're
 * still fresh. Each board's list is marked pushed up front: a notice is
 * offered once, even if some device fails.
 */
async function freshNotices(redis: NonNullable<ReturnType<typeof getRedis>>, boards: BoardSnapshot[], now: number): Promise<Notice[]> {
  const lists = await redis.mget<(string[] | null)[]>(...boards.map((b) => pushedKey(b.board)));
  let legacy: string[] | null | undefined;
  const fresh: Notice[] = [];
  for (const [i, snap] of boards.entries()) {
    let pushed = lists[i];
    if (!Array.isArray(pushed)) {
      // First read of a board, or the first run of this version: carry over the
      // old shared list (core boards), or count everything already there as
      // pushed, so nobody gets a flood of old notices.
      if (boardBySource(snap.board)?.core) {
        if (legacy === undefined) {
          const [a, b] = await redis.mget<(string[] | null)[]>(KEYS.pushedNotices, KEYS.legacySeen);
          legacy = Array.isArray(a) ? a : Array.isArray(b) && b.length > 0 ? b : null;
        }
        pushed = legacy ?? snap.notices.map((n) => n.id);
      } else pushed = snap.notices.map((n) => n.id);
    }
    const pushedSet = new Set(pushed);
    fresh.push(
      ...snap.notices.filter(
        (n) =>
          !pushedSet.has(n.id) &&
          now - n.firstSeenAt <= NOTICE_PUSH_MAX_AGE_MS &&
          (n.postedAt === null || now - n.postedAt <= NOTICE_POST_MAX_AGE_MS),
      ),
    );
    if (snap.failingSince != null) continue; // kept from before: nothing to update
    const current = snap.notices.map((n) => n.id);
    const currentSet = new Set(current);
    await redis.set(pushedKey(snap.board), [...new Set([...pushed.filter((id) => currentSet.has(id)), ...current])], { ex: 60 * 86_400 });
  }
  return fresh;
}

export async function runNotificationCycle(now = Date.now()): Promise<RunReport> {
  const redis = getRedis();
  const empty: RunReport = {
    ok: false,
    noticeCount: 0,
    freshNotices: 0,
    deadlinesChecked: false,
    devices: 0,
    sent: 0,
    pruned: 0,
    staleSources: [],
    boardsDown: [],
  };
  if (!redis) return { ...empty, skipped: 'redis-not-configured' };

  const result = await withLock(redis, KEYS.runLock, 55, async (): Promise<RunReport> => {
    // Only boards that someone uses: core boards always, department boards on demand.
    const [metas, demand] = await Promise.all([readMeta(redis), readDemand(redis, now)]);
    const plan = planChecks(now, metas, demand);
    const { refreshed, checked, metas: after } = await checkBoards(redis, now, plan, metas);
    const changed = refreshed.length > 0;
    const coreDown = Object.entries(after)
      .filter(([id, m]) => boardBySource(id)?.core && m.failingSince != null && now - m.failingSince >= BOARD_DOWN_ALERT_MS)
      .map(([id]) => id);
    const staleSources = checked.filter((id) => after[id]?.failingSince != null);

    // ---- Which notices haven't been pushed yet? Only boards read fully this run can have any. ----
    const fresh: Notice[] = changed ? await freshNotices(redis, refreshed, now) : [];

    const lastDeadlineCheck = Number(await redis.get<number>(KEYS.deadlinesCheckedAt)) || 0;
    const checkDeadlines = now - lastDeadlineCheck >= DEADLINE_CHECK_EVERY_MS;

    // ---- Owner mode: re-read PLATO/NESPA every 20 minutes, find new course posts. ----
    let ownerData: OwnerData | null = null;
    let ownerSynced = false;
    let ownerFresh: CourseItem[] = [];
    if (ownerEnabled()) {
      ownerData = await getOwnerData();
      if (ownerDataStale(ownerData, now)) {
        ownerData = await syncOwner(now);
        ownerSynced = true;
        const items = courseItems(ownerData);
        let pushedOwner = await redis.get<string[]>(OWNER_KEYS.pushed);
        // First run: everything already there counts as seen.
        if (!Array.isArray(pushedOwner)) pushedOwner = items.map((i) => i.id);
        // The first time PLATO's own 공지사항 boards are read, what's already there counts as seen too.
        else if (!pushedOwner.some((id) => id.startsWith('platoub_'))) pushedOwner = [...pushedOwner, ...items.filter((i) => i.id.startsWith('platoub_')).map((i) => i.id)];
        const seen = new Set(pushedOwner);
        ownerFresh = items.filter((i) => !seen.has(i.id) && (i.postedAt === null || now - i.postedAt <= NOTICE_POST_MAX_AGE_MS));
        const current = new Set(items.map((i) => i.id));
        await redis.set(OWNER_KEYS.pushed, [...new Set([...pushedOwner.filter((id) => current.has(id)), ...items.map((i) => i.id)])]);
      }
    }

    const report: RunReport = {
      ok: true,
      checked: changed ? 'full' : 'quick',
      boards: { checked: checked.length, full: refreshed.length },
      noticeCount: Object.values(after).reduce((sum, m) => sum + (m.ids?.length ?? 0), 0),
      freshNotices: fresh.length,
      deadlinesChecked: checkDeadlines,
      devices: 0,
      sent: 0,
      pruned: 0,
      staleSources,
      boardsDown: coreDown,
      ...(ownerEnabled() ? { owner: { synced: ownerSynced, fresh: ownerFresh.length } } : {}),
    };
    // Most runs end here: nothing new and reminders were checked recently.
    if (fresh.length === 0 && ownerFresh.length === 0 && !checkDeadlines) return report;
    if (checkDeadlines) await redis.set(KEYS.deadlinesCheckedAt, now);

    // PLATO calendar links (students' own deadlines), re-read with the deadline check.
    const calendars: CalendarRefresh = checkDeadlines ? await refreshCalendars(redis, now) : { current: new Map(), added: new Map(), refreshed: 0 };
    if (calendars.refreshed > 0) report.calendars = { refreshed: calendars.refreshed, added: [...calendars.added.values()].reduce((n, l) => n + l.length, 0) };

    const hasVapid = configureVapid();
    const deviceIds = (await redis.smembers(KEYS.devices).catch(() => [])) as string[];
    report.devices = deviceIds.length;

    // Owner devices get course posts and PLATO/NESPA deadlines on top of everything else.
    const ownerDevices = new Set<string>();
    let ownerDeadlines: StoredTask[] = [];
    if (ownerData && (ownerFresh.length > 0 || checkDeadlines)) {
      for (const id of (await redis.smembers(OWNER_KEYS.devices).catch(() => [])) as string[]) ownerDevices.add(id);
      if (ownerDevices.size > 0 && checkDeadlines) {
        const state = await getOwnerState();
        const done = new Set(Object.entries(state.external).filter(([, x]) => x.done).map(([id]) => id));
        ownerDeadlines = externalTasks(ownerData, done, now);
      }
    }

    /**
     * A device's deadlines: its own tasks as the app last uploaded them, brought
     * up to date with its PLATO calendar link (see withCalendar), plus the
     * owner's PLATO/NESPA deadlines on owner devices.
     */
    const allDeadlines = (rawTasks: unknown, isOwner: boolean, deviceId: string): StoredTask[] => {
      const own = Array.isArray(rawTasks) ? (rawTasks as StoredTask[]) : [];
      return [...withCalendar(own, calendars.current.get(deviceId), now), ...(isOwner ? ownerDeadlines : [])];
    };

    // Sunday evening (KST): the coming week's preview, once per device per week. Checked with deadlines.
    const week = checkDeadlines ? weeklyWindow(now) : null;

    const handleDevice = async (
      deviceId: string,
      subscription: unknown,
      rawCategories: unknown,
      rawTasks: unknown,
      rawNotified: unknown,
      weeklySentFor: unknown,
    ) => {
      if (!subscription || typeof subscription !== 'object' || !('endpoint' in subscription)) {
        await redis.srem(KEYS.devices, deviceId);
        report.pruned++;
        return;
      }
      const categories = normalizeCategories(rawCategories);
      if (!hasVapid) {
        if (checkDeadlines) alertBoards.push(...categories.boards);
        return;
      }
      const outgoing: Outgoing[] = [];

      if (checkDeadlines) alertBoards.push(...categories.boards);
      const mine = fresh.filter((n) => categories.boards.includes(n.source));
      if (mine.length > MAX_INDIVIDUAL_NOTICE_PUSHES) {
        outgoing.push({
          payload: {
            title: `${mine.length} new PNU notices`,
            body: mine.slice(0, 3).map((n) => `• ${n.title}`).join('\n'),
            url: '/?tab=notices',
            tag: 'notices-summary',
          },
          urgency: 'high',
        });
      } else {
        for (const n of mine) {
          outgoing.push({
            payload: {
              title: `New ${boardBySource(n.source)?.label ?? 'PNU'} notice`,
              body: n.title,
              url: noticeTarget(n),
              tag: `notice-${n.id}`,
            },
            urgency: 'high',
          });
        }
      }

      const isOwner = ownerDevices.has(deviceId);
      if (isOwner && categories.courses && ownerFresh.length > 0) {
        if (ownerFresh.length > MAX_INDIVIDUAL_NOTICE_PUSHES) {
          outgoing.push({
            payload: {
              title: `${ownerFresh.length} new course posts`,
              body: ownerFresh.slice(0, 3).map((i) => `• ${i.title}`).join('\n'),
              url: '/?tab=briefing',
              tag: 'course-summary',
            },
            urgency: 'high',
          });
        } else {
          for (const i of ownerFresh) {
            outgoing.push({
              payload: { title: `${i.source}${i.course && i.course !== i.source ? ` · ${i.course}` : ''}`, body: i.title, url: '/?tab=briefing', tag: i.id },
              urgency: 'high',
            });
          }
        }
      }

      // New on PLATO (from the student's calendar link).
      const newOnPlato = calendars.added.get(deviceId) ?? [];
      if (categories.tasks && newOnPlato.length > 0) {
        if (newOnPlato.length > MAX_INDIVIDUAL_NOTICE_PUSHES) {
          outgoing.push({
            payload: { title: `${newOnPlato.length} new on PLATO`, body: newOnPlato.slice(0, 3).map((d) => `• ${d.title}`).join('\n'), url: '/?tab=tasks', tag: 'platocal-summary' },
            urgency: 'high',
          });
        } else {
          for (const d of newOnPlato) {
            outgoing.push({
              payload: { title: 'New on PLATO', body: `${d.title} · ${d.course} · due ${dueText(d.dueAt)}`, url: '/?tab=tasks', tag: `new-${d.id}` },
              urgency: 'high',
            });
          }
        }
      }

      if (checkDeadlines && categories.tasks) {
        const tasks = allDeadlines(rawTasks, isOwner, deviceId);
        const notified = Array.isArray(rawNotified) ? (rawNotified as string[]) : [];
        const notifiedSet = new Set(notified);
        const newlyNotified: string[] = [];
        for (const task of tasks) {
          const due = typeof task.dueDate === 'number' ? task.dueDate : Date.parse(task.dueDate);
          if (Number.isNaN(due) || due <= now) continue;
          const left = due - now;
          // Only the tightest reminder that applies, and only once per (task, due date, reminder).
          const reminder = [...REMINDERS].reverse().find((r) => left <= r.withinMs);
          if (!reminder) continue;
          const key = `${task.id}@${due}@${reminder.key}`;
          if (notifiedSet.has(key)) continue;
          newlyNotified.push(key);
          // Mark the looser reminder as done too, so a task added 30 min before
          // its deadline doesn't get the 24h one on the next run.
          if (reminder.key === '1h') newlyNotified.push(`${task.id}@${due}@24h`);
          outgoing.push({
            payload: {
              title: `Due in ${hoursText(left)}`,
              body: task.course && task.course !== 'General' ? `${task.title} · ${task.course}` : task.title,
              url: '/?tab=tasks',
              tag: `task-${task.id}`,
            },
            urgency: reminder.key === '1h' ? 'high' : 'normal',
          });
        }
        if (newlyNotified.length > 0) {
          // Saved before sending, like notices: if two runs ever overlap, the
          // second one sees these and doesn't send the same reminder again.
          await redis.set(KEYS.notifiedDeadlines(deviceId), [...notified, ...newlyNotified].slice(-300), { ex: 45 * 24 * 60 * 60 });
        }
      }

      // Owner devices keep a record of their last push for the Alerts check in Settings.
      const remember = (r: LastPush) =>
        isOwner ? redis.set(OWNER_KEYS.lastPush(deviceId), r, { ex: 30 * 86_400 }).catch(() => null) : Promise.resolve(null);

      if (week && categories.weekly && weeklySentFor !== week.weekKey) {
        const all = allDeadlines(rawTasks, isOwner, deviceId).map((t) => ({
          title: t.title,
          dueDate: typeof t.dueDate === 'number' ? t.dueDate : Date.parse(t.dueDate),
        }));
        const msg = weeklyMessage(all, week);
        // Recorded before sending, like reminders, so overlapping runs never send it twice.
        await redis.set(KEYS.weeklySent(deviceId), week.weekKey, { ex: 14 * 86_400 });
        outgoing.push({ payload: { ...msg, url: '/?tab=briefing', tag: 'weekly-preview' }, urgency: 'normal' });
      }

      for (const { payload, urgency } of outgoing) {
        try {
          await webpush.sendNotification(subscription as PushSubscription, JSON.stringify(payload), { TTL: 6 * 60 * 60, urgency });
          report.sent++;
          await remember({ at: now, ok: true, title: payload.title });
        } catch (err) {
          await remember({ at: now, ok: false, status: statusOf(err), title: payload.title });
          if (isGone(err)) {
            await Promise.all([
              redis.del(KEYS.subscription(deviceId)),
              redis.del(KEYS.categories(deviceId)),
              redis.srem(KEYS.devices, deviceId),
            ]);
            report.pruned++;
            return;
          }
          console.error(`[push] send failed for ${deviceId}: ${statusOf(err) ?? ''}`);
        }
      }
    };

    // Boards with alerts on stay on the checking schedule (refreshed with each deadline check).
    const alertBoards: string[] = [];

    // One read per batch of devices instead of five per device.
    for (let i = 0; i < deviceIds.length; i += DEVICE_BATCH) {
      const ids = deviceIds.slice(i, i + DEVICE_BATCH);
      const keys = ids.flatMap((id) => [KEYS.subscription(id), KEYS.categories(id), KEYS.tasks(id), KEYS.notifiedDeadlines(id), KEYS.weeklySent(id)]);
      const values = await redis.mget<unknown[]>(...keys);
      await Promise.all(
        ids.map((id, j) =>
          handleDevice(id, values[j * 5], values[j * 5 + 1], values[j * 5 + 2], values[j * 5 + 3], values[j * 5 + 4]).catch((e) =>
            console.error('[push] device error', e),
          ),
        ),
      );
    }

    if (alertBoards.length > 0) await recordDemand(alertBoards, 'alert', now);
    return report;
  });

  return result ?? { ...empty, ok: true, skipped: 'another-run-in-progress' };
}
