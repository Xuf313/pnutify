/**
 * PLATO (Moodle) client for owner mode. Uses Moodle's mobile web service API
 * (the one the official Moodle app uses) instead of scraping pages: one login
 * returns an access key, and the password is not sent again until that key
 * stops working.
 */

export const PLATO_BASE = 'https://plato.pusan.ac.kr';
const TIMEOUT_MS = 15_000;
const UA = 'Mozilla/5.0 (compatible; PNUtify/2.0; personal use)';
const DAY = 86_400_000;

export type PlatoDeadline = {
  id: string;
  title: string;
  course: string;
  /** Epoch ms. */
  dueAt: number;
  url: string;
  /** Moodle module, e.g. "assign" or "quiz". */
  kind: string;
  /** The assignment or quiz itself (Moodle's instance id), to ask PLATO whether it's been done. */
  instance?: number;
  /** When PNUtify saw PLATO confirm it was submitted (it then leaves PLATO's to-do list). */
  finished?: number;
};

export type PlatoAnnouncement = {
  id: string;
  title: string;
  course: string;
  author: string;
  postedAt: number;
  url: string;
  excerpt: string;
};

export type PlatoData = {
  name: string;
  courses: { id: number; name: string }[];
  deadlines: PlatoDeadline[];
  announcements: PlatoAnnouncement[];
  /** Why course announcements couldn't be read this time, if they couldn't. */
  announcementsError?: string;
};

/** PLATO said the ID or password is wrong. Never retried automatically, to avoid locking the account. */
export class PlatoLoginError extends Error {}
/** The stored access key no longer works; log in again. */
export class PlatoTokenError extends Error {}

async function post(path: string, form: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${PLATO_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
    body: new URLSearchParams(form).toString(),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`PLATO answered ${res.status}`);
  return res.json();
}

export async function platoLogin(username: string, password: string): Promise<string> {
  const data = (await post('/login/token.php', { username, password, service: 'moodle_mobile_app' })) as {
    token?: string;
    errorcode?: string;
    error?: string;
  };
  if (data.token) return data.token;
  if (data.errorcode === 'invalidlogin') throw new PlatoLoginError('PLATO rejected the ID or password');
  throw new Error(`PLATO login failed: ${data.errorcode ?? 'unknown'}`);
}

/** Moodle's form encoding: arrays as name[0], objects as name[key]. */
export function flattenParams(params: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (typeof v === 'object') Object.assign(out, flattenParams(v as Record<string, unknown>, key));
    else out[key] = String(v);
  }
  return out;
}

export async function callPlato<T>(token: string, wsfunction: string, params: Record<string, unknown> = {}): Promise<T> {
  const data = (await post('/webservice/rest/server.php', {
    wstoken: token,
    wsfunction,
    moodlewsrestformat: 'json',
    ...flattenParams(params),
  })) as T & { exception?: string; errorcode?: string; message?: string };
  if (data && typeof data === 'object' && 'exception' in data && data.exception) {
    if (data.errorcode === 'invalidtoken' || data.errorcode === 'accessexception') throw new PlatoTokenError(String(data.errorcode));
    throw new Error(`${wsfunction}: ${data.errorcode ?? data.message ?? 'error'}`);
  }
  return data;
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

type SiteInfo = { userid: number; fullname: string };
type Course = { id: number; fullname: string; shortname?: string; visible?: number; hidden?: boolean; enddate?: number };
type ActionEvent = { id: number; name: string; timesort: number; url?: string; modulename?: string; instance?: number; course?: { id: number; fullname: string } };
type CalendarEvent = { id: number; name: string; timestart: number; modulename?: string; instance?: number; eventtype?: string; courseid?: number; url?: string };
type Forum = { id: number; course: number; type: string };
type Discussion = { id: number; discussion: number; name?: string; subject?: string; created?: number; timemodified?: number; userfullname?: string; message?: string };

async function discussions(token: string, forumId: number): Promise<Discussion[]> {
  try {
    const r = await callPlato<{ discussions?: Discussion[] }>(token, 'mod_forum_get_forum_discussions', { forumid: forumId, sortorder: 0, page: 0, perpage: 6 });
    return r.discussions ?? [];
  } catch (e) {
    if (e instanceof PlatoTokenError) throw e;
    // Older Moodle versions only have the paginated call.
    const r = await callPlato<{ discussions?: Discussion[] }>(token, 'mod_forum_get_forum_discussions_paginated', {
      forumid: forumId,
      sortby: 'timemodified',
      sortdirection: 'DESC',
      page: 0,
      perpage: 6,
    });
    return r.discussions ?? [];
  }
}

type ContentSection = { modules?: { id: number; name: string; modname: string }[] };

/** A course's activities (boards, assignments, …) without their files. */
export async function courseModules(token: string, courseId: number): Promise<{ id: number; name: string; modname: string }[]> {
  const sections = await callPlato<ContentSection[]>(token, 'core_course_get_contents', {
    courseid: courseId,
    options: [{ name: 'excludecontents', value: 1 }],
  });
  return (Array.isArray(sections) ? sections : []).flatMap((s) => s.modules ?? []).map((m) => ({ id: m.id, name: text(m.name), modname: m.modname }));
}

/** Did the owner submit this assignment, or finish an attempt at this quiz? null when PLATO won't say. */
async function isDone(token: string, kind: string, instance: number): Promise<boolean | null> {
  try {
    if (kind === 'assign') {
      const r = await callPlato<{ lastattempt?: { submission?: { status?: string }; teamsubmission?: { status?: string } } }>(token, 'mod_assign_get_submission_status', { assignid: instance });
      const status = r.lastattempt?.submission?.status ?? r.lastattempt?.teamsubmission?.status;
      return status === undefined ? null : status === 'submitted';
    }
    if (kind === 'quiz') {
      const r = await callPlato<{ attempts?: unknown[] }>(token, 'mod_quiz_get_user_attempts', { quizid: instance, status: 'finished' });
      return Array.isArray(r.attempts) ? r.attempts.length > 0 : null;
    }
  } catch (e) {
    if (e instanceof PlatoTokenError) throw e;
  }
  return null;
}

/** Done ones stay in Tasks this long past their due date, then drop off like other finished work. */
const KEEP_FINISHED_MS = 14 * DAY;

/**
 * PLATO's to-do list drops an assignment once it's submitted. Rather than let it
 * vanish from Tasks, PNUtify asks PLATO whether it was done, and keeps it as done:
 * - ones that were on the list last time and aren't now (if PLATO won't say,
 *   leaving the list before the due date counts as done);
 * - assignment/quiz due dates in the owner's courses that aren't on the list
 *   (only when PLATO confirms, so an assignment with nothing to hand in isn't ticked off).
 */
async function finishedDeadlines(
  token: string,
  open: PlatoDeadline[],
  courseEvents: CalendarEvent[],
  courseName: Map<number, string>,
  previous: PlatoDeadline[],
  now: number,
): Promise<PlatoDeadline[]> {
  const openIds = new Set(open.map((d) => d.id));
  const keep = (d: { dueAt: number }) => d.dueAt > now - KEEP_FINISHED_MS;
  const out: PlatoDeadline[] = previous.filter((d) => d.finished && !openIds.has(d.id) && keep(d));
  const known = new Set([...openIds, ...out.map((d) => d.id)]);

  const left = previous.filter((d) => !d.finished && !known.has(d.id) && keep(d)).map((d) => ({ d, wasListed: true }));
  const fromCalendar = courseEvents
    .filter((e) => (e.modulename === 'assign' || e.modulename === 'quiz') && (e.eventtype === 'due' || e.eventtype === 'close') && e.instance)
    .map((e) => ({
      d: {
        id: `plato_${e.id}`,
        title: text(e.name).replace(/\s*(마감|종료|is due|due|closes)\s*$/i, '') || text(e.name),
        course: (e.courseid && courseName.get(e.courseid)) || '',
        dueAt: e.timestart * 1000,
        url: e.url || PLATO_BASE,
        kind: e.modulename as string,
        instance: e.instance,
      } satisfies PlatoDeadline,
      wasListed: false,
    }))
    .filter(({ d }) => !known.has(d.id) && keep(d) && !left.some((x) => x.d.id === d.id));

  const candidates = [...left, ...fromCalendar].slice(0, 20);
  const answers = await Promise.all(candidates.map(({ d }) => (d.instance ? isDone(token, d.kind, d.instance) : Promise.resolve(null))));
  candidates.forEach(({ d, wasListed }, i) => {
    const done = answers[i] ?? (wasListed && d.dueAt > now ? true : null);
    if (done) out.push({ ...d, finished: now });
  });
  return out;
}

/** Everything the Briefing needs from PLATO, in a handful of API calls. */
export async function fetchPlato(token: string, now = Date.now(), previous: PlatoDeadline[] = []): Promise<PlatoData> {
  const site = await callPlato<SiteInfo>(token, 'core_webservice_get_site_info');
  const allCourses = await callPlato<Course[]>(token, 'core_enrol_get_users_courses', { userid: site.userid });
  // Current courses: visible, and not ended more than two weeks ago.
  const courses = (Array.isArray(allCourses) ? allCourses : [])
    .filter((c) => c.visible !== 0 && !c.hidden && (!c.enddate || c.enddate * 1000 > now - 14 * DAY))
    .map((c) => ({ id: c.id, name: text(c.fullname) }));
  const courseName = new Map(courses.map((c) => [c.id, c.name]));

  // Assignments, quizzes etc. still waiting for action (submitted work drops off by itself).
  const events = await callPlato<{ events?: ActionEvent[] }>(token, 'core_calendar_get_action_events_by_timesort', {
    timesortfrom: Math.floor((now - 3 * DAY) / 1000),
    timesortto: Math.floor((now + 60 * DAY) / 1000),
    limitnum: 50,
    limittononsuspendedevents: 1,
  });
  const deadlines: PlatoDeadline[] = (events.events ?? []).map((e) => ({
    id: `plato_${e.id}`,
    title: text(e.name).replace(/\s*(마감|is due|due)\s*$/i, '') || text(e.name),
    course: e.course ? courseName.get(e.course.id) ?? text(e.course.fullname) : '',
    dueAt: e.timesort * 1000,
    url: e.url || PLATO_BASE,
    kind: e.modulename || 'activity',
    instance: e.instance,
  }));
  // Due dates in the owner's courses, to find work already handed in.
  const courseEvents =
    courses.length === 0
      ? []
      : await callPlato<{ events?: CalendarEvent[] }>(token, 'core_calendar_get_calendar_events', {
          events: { courseids: courses.map((c) => c.id) },
          options: { userevents: 0, siteevents: 0, timestart: Math.floor((now - KEEP_FINISHED_MS) / 1000), timeend: Math.floor((now + 60 * DAY) / 1000) },
        })
          .then((r) => r.events ?? [])
          .catch((e) => {
            if (e instanceof PlatoTokenError) throw e;
            return [] as CalendarEvent[];
          });
  deadlines.push(...(await finishedDeadlines(token, deadlines, courseEvents, courseName, previous, now)));

  // Course announcements: the "news" forum of each current course, last 3 weeks.
  let announcements: PlatoAnnouncement[] = [];
  if (courses.length > 0) {
    const forums = await callPlato<Forum[]>(token, 'mod_forum_get_forums_by_courses', { courseids: courses.map((c) => c.id) }).catch((e) => {
      if (e instanceof PlatoTokenError) throw e;
      return [] as Forum[];
    });
    const news = (Array.isArray(forums) ? forums : []).filter((f) => f.type === 'news');
    const lists = await Promise.all(
      news.map((f) =>
        discussions(token, f.id)
          .then((ds) => ds.map((d) => ({ d, course: courseName.get(f.course) ?? '' })))
          .catch((e) => {
            if (e instanceof PlatoTokenError) throw e;
            return [];
          }),
      ),
    );
    announcements = lists
      .flat()
      .map(({ d, course }) => ({
        id: `platonews_${d.discussion || d.id}`,
        title: text(d.name || d.subject || ''),
        course,
        author: d.userfullname ?? '',
        postedAt: (d.created || d.timemodified || 0) * 1000,
        url: `${PLATO_BASE}/mod/forum/discuss.php?d=${d.discussion || d.id}`,
        excerpt: text(d.message ?? '').slice(0, 320),
      }))
      .filter((a) => a.title && a.postedAt > now - 21 * DAY)
      .sort((a, b) => b.postedAt - a.postedAt)
      .slice(0, 20);
  }

  return { name: text(site.fullname), courses, deadlines: deadlines.sort((a, b) => a.dueAt - b.dueAt), announcements };
}
