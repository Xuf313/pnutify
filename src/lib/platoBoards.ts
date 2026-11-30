/**
 * PLATO course announcements (owner mode). PNU's PLATO runs Coursemos, and
 * professors post 공지사항 to its own board module (mod/ubboard), which the
 * Moodle web service API doesn't cover. So this signs in to the PLATO website
 * with the owner's ID and password, keeps that session, and reads each
 * course's 공지사항 board page.
 */
import * as cheerio from 'cheerio';
import { PLATO_BASE, type PlatoAnnouncement } from './plato';

const TIMEOUT_MS = 15_000;
const UA = 'Mozilla/5.0 (compatible; PNUtify/2.0; personal use)';
const DAY = 86_400_000;

export type Jar = Record<string, string>;
/** The PLATO website said the ID or password is wrong. */
export class PlatoWebLoginError extends Error {}
/** The stored website session has ended; sign in again. */
export class PlatoSessionError extends Error {}

const jarHeader = (jar: Jar) =>
  Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
function absorb(jar: Jar, res: Response) {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const m = c.match(/^([^=;]+)=([^;]*)/);
    if (m) jar[m[1].trim()] = m[2].trim();
  }
}
const isLoginUrl = (url: string) => /\/login\/index\.php/.test(url) && !/testsession=/.test(url);

/** One request, following redirects by hand so every cookie along the way is kept. */
async function request(path: string, jar: Jar, init: { method?: string; body?: string } = {}): Promise<{ html: string; url: string; status: number }> {
  let url = path.startsWith('http') ? path : `${PLATO_BASE}${path}`;
  let method = init.method ?? 'GET';
  let body = init.body;
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetch(url, {
      method,
      redirect: 'manual',
      headers: {
        'User-Agent': UA,
        ...(Object.keys(jar).length ? { Cookie: jarHeader(jar) } : {}),
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', Origin: PLATO_BASE, Referer: `${PLATO_BASE}/login/index.php` } : {}),
      },
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    absorb(jar, res);
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url).toString();
      method = 'GET';
      body = undefined;
      continue;
    }
    if (res.status >= 400) throw new Error(`PLATO answered ${res.status}`);
    return { html: await res.text(), url, status: res.status };
  }
  throw new Error('PLATO redirected too many times');
}

/** A page that needs the session. A detour to the login page means the session has ended. */
async function page(path: string, jar: Jar): Promise<string> {
  const r = await request(path, jar);
  if (isLoginUrl(r.url)) throw new PlatoSessionError('PLATO session ended');
  return r.html;
}

/** Signs in to the PLATO website (the 부산대학교 tab of its login form) and returns the session cookies. */
export async function platoWebLogin(username: string, password: string): Promise<Jar> {
  const jar: Jar = {};
  const form = await request('/login/index.php', jar);
  const logintoken = cheerio.load(form.html)('#form-login-sso input[name="logintoken"], input[name="logintoken"]').first().attr('value') ?? '';
  const r = await request('/login/index.php', jar, {
    method: 'POST',
    body: new URLSearchParams({ anchor: '', logintoken, logintab: 'univ', username, password }).toString(),
  });
  if (!isLoginUrl(r.url)) return jar;
  // Back on the login form: Moodle shows "invalid login" there (errorcode=3).
  if (/errorcode=3/.test(r.url) || /loginerrormessage|alert-danger|아이디 또는 비밀번호/.test(r.html)) throw new PlatoWebLoginError('PLATO rejected the ID or password');
  throw new Error("PLATO's login page didn't let PNUtify in");
}

/** "2026-11-26 21:47:15" (Korea time) → epoch ms. */
export function parseKst(s: string): number | null {
  const m = s.trim().match(/^(\d{4})[-.](\d{2})[-.](\d{2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}+09:00`);
  return Number.isNaN(t) ? null : t;
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

export type BoardRow = { bwid: string; title: string; author: string; postedAt: number | null; pinned: boolean };

/** The rows of a board list page (mod/ubboard/view.php), pinned 공지 rows included. */
export function parseBoardList(html: string): BoardRow[] {
  const $ = cheerio.load(html);
  const rows: BoardRow[] = [];
  $('#ubboard-list-form .grid-row').each((_, el) => {
    const row = $(el);
    if (row.hasClass('grid-row-header')) return;
    const link = row.find('.grid-cell-subject a[href*="article.php"]').first();
    const bwid = (link.attr('href') ?? '').match(/[?&;]bwid=(\d+)/)?.[1];
    const title = clean(link.find('.text').first().text() || link.text());
    if (!bwid || !title) return;
    const date = row.find('.grid-cell-date [title]').first().attr('title') ?? row.find('.grid-cell-date').text();
    rows.push({
      bwid,
      title,
      author: clean(row.find('.grid-cell-writer .text-truncate').last().text()),
      postedAt: parseKst(clean(date)),
      pinned: row.hasClass('grid-row-notice'),
    });
  });
  // A pinned post also appears again in the normal list.
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.bwid) && seen.add(r.bwid));
}

/** The text of a post (mod/ubboard/article.php), for the Briefing's one-line summary. */
export function parseArticleText(html: string): string {
  const $ = cheerio.load(html);
  const body = $('.article-content .text_to_html').first();
  body.find('script, style').remove();
  body.find('br, p, div, li, tr').each((_, el) => {
    $(el).append(' ');
  });
  return clean(body.text());
}

export type CourseBoard = { cmid: number; name: string; courseId: number; course: string };
type Module = { id: number; name: string; modname: string };

/**
 * The course's announcement board: one whose name says 공지/notice, else its only
 * board that isn't Q&A, files or discussion. Courses without one are skipped.
 */
export function pickNoticeBoard(modules: Module[]): Module | null {
  const boards = modules.filter((m) => m.modname === 'ubboard');
  const named = boards.find((m) => /공지|notice|announce/i.test(m.name));
  if (named) return named;
  const other = boards.filter((m) => !/q\s*&?\s*a|질문|질의|자료|토론|과제|qna|discussion|자유/i.test(m.name));
  return other.length === 1 ? other[0] : null;
}

/** Posts from the last `days` days on the given boards, newest first, with a short excerpt each. */
export async function fetchBoardAnnouncements(
  jar: Jar,
  boards: CourseBoard[],
  now: number,
  /** Excerpts already read, by announcement id: posts don't change often, so they aren't re-read. */
  known: Map<string, string>,
  days = 21,
): Promise<PlatoAnnouncement[]> {
  const lists = await Promise.all(
    boards.map(async (b) => {
      const rows = parseBoardList(await page(`/mod/ubboard/view.php?id=${b.cmid}&listsize=15`, jar));
      return rows
        .filter((r) => r.postedAt !== null && r.postedAt > now - days * DAY)
        .map((r) => ({
          id: `platoub_${r.bwid}`,
          title: r.title,
          course: b.course,
          author: r.author,
          postedAt: r.postedAt as number,
          url: `${PLATO_BASE}/mod/ubboard/article.php?id=${b.cmid}&bwid=${r.bwid}`,
          excerpt: '',
        }));
    }),
  );
  const posts = lists
    .flat()
    .sort((a, b) => b.postedAt - a.postedAt)
    .slice(0, 20);
  // Excerpts for the newest posts that don't have one yet; a failed read just leaves it empty.
  await Promise.all(
    posts.map(async (p, i) => {
      const had = known.get(p.id);
      if (had !== undefined) p.excerpt = had;
      else if (i < 10) p.excerpt = await page(p.url.replace(PLATO_BASE, ''), jar).then((h) => parseArticleText(h).slice(0, 320)).catch(() => '');
    }),
  );
  return posts;
}

/** Fallback when the web service won't list a course's contents: the board links on the course page. */
export function boardsFromCoursePage(html: string): Module[] {
  const $ = cheerio.load(html);
  const out: Module[] = [];
  $('a[href*="/mod/ubboard/view.php?id="]').each((_, el) => {
    const a = $(el);
    const id = Number((a.attr('href') ?? '').match(/view\.php\?id=(\d+)/)?.[1]);
    const name = clean((a.find('.instancename').first().clone().children('.accesshide').remove().end().text() || a.text()).replace(/게시판$/, ''));
    if (id && !out.some((m) => m.id === id)) out.push({ id, name, modname: 'ubboard' });
  });
  return out;
}

/** Each course's announcement board, from the web service, or the course page when that isn't allowed. */
export async function findCourseBoards(
  listModules: (courseId: number) => Promise<Module[]>,
  jar: Jar,
  courses: { id: number; name: string }[],
): Promise<CourseBoard[]> {
  const found = await Promise.all(
    courses.map(async (c) => {
      let modules: Module[];
      try {
        modules = await listModules(c.id);
      } catch {
        modules = boardsFromCoursePage(await page(`/course/view.php?id=${c.id}`, jar));
      }
      const b = pickNoticeBoard(modules);
      return b ? { cmid: b.id, name: b.name, courseId: c.id, course: c.name } : null;
    }),
  );
  return found.filter((b): b is CourseBoard => b !== null);
}
