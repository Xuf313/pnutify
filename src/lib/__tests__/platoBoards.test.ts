import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  boardsFromCoursePage,
  fetchBoardAnnouncements,
  parseArticleText,
  parseBoardList,
  parseKst,
  pickNoticeBoard,
  platoWebLogin,
  PlatoSessionError,
  PlatoWebLoginError,
} from '../platoBoards';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8');

describe("PLATO's 공지사항 boards (Coursemos ubboard)", () => {
  it('reads the rows of a real board list, pinned posts once', () => {
    const rows = parseBoardList(fixture('plato-board.html'));
    expect(rows.length).toBeGreaterThan(10);
    expect(rows[0]).toEqual({
      bwid: '81906',
      title: '[교양교육원] 2026학년도 2학기 독서토론대회 결승전 개최 안내',
      author: '사이트관리자',
      postedAt: Date.parse('2026-11-26T21:47:15+09:00'),
      pinned: true,
    });
    expect(new Set(rows.map((r) => r.bwid)).size).toBe(rows.length);
    expect(rows.every((r) => r.title && r.postedAt)).toBe(true);
  });

  it('reads Korea-time dates', () => {
    expect(parseKst('2026-11-26 21:47:15')).toBe(Date.parse('2026-11-26T12:47:15Z'));
    expect(parseKst('2026.11.26')).toBe(Date.parse('2026-11-25T15:00:00Z'));
    expect(parseKst('어제')).toBeNull();
  });

  it("reads a post's text, and nothing for a post that is only a picture", () => {
    expect(parseArticleText(fixture('plato-article.html'))).toBe('');
    const html = `<div class="article-content"><div class="text_to_html"><p>안녕하세요.</p><p>12월 3일(수) 수업은 <b>휴강</b>입니다.<br>보강은 12월 10일입니다.</p></div></div>`;
    expect(parseArticleText(html)).toBe('안녕하세요. 12월 3일(수) 수업은 휴강입니다. 보강은 12월 10일입니다.');
  });

  it("picks the course's announcement board, not Q&A or files", () => {
    const m = (id: number, name: string, modname = 'ubboard') => ({ id, name, modname });
    expect(pickNoticeBoard([m(1, '강의 Q&A'), m(2, '공지사항'), m(3, '강의자료')])?.id).toBe(2);
    expect(pickNoticeBoard([m(1, 'Notice'), m(2, 'assign', 'assign')])?.id).toBe(1);
    expect(pickNoticeBoard([m(1, '질문게시판'), m(2, '게시판')])?.id).toBe(2);
    expect(pickNoticeBoard([m(1, '질문게시판'), m(2, '강의자료실')])).toBeNull();
    expect(pickNoticeBoard([m(1, '공지사항', 'forum')])).toBeNull();
  });

  it('finds boards on a course page when the web service will not list them', () => {
    const html = `
      <a href="https://plato.pusan.ac.kr/mod/ubboard/view.php?id=501"><span class="instancename">공지사항<span class="accesshide"> 게시판</span></span></a>
      <a href="https://plato.pusan.ac.kr/mod/ubboard/view.php?id=502"><span class="instancename">강의 Q&amp;A</span></a>
      <a href="https://plato.pusan.ac.kr/mod/assign/view.php?id=503">Lab 1</a>`;
    expect(boardsFromCoursePage(html)).toEqual([
      { id: 501, name: '공지사항', modname: 'ubboard' },
      { id: 502, name: '강의 Q&A', modname: 'ubboard' },
    ]);
  });
});

/** A tiny stand-in for PLATO: routes by path, records requests. */
function fakePlato(routes: Record<string, (req: Request) => Response>) {
  const seen: Request[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    seen.push(req);
    const u = new URL(url);
    const route = routes[u.pathname];
    return route ? route(req) : new Response('not found', { status: 404 });
  });
  return seen;
}
const html = (body: string, headers: Record<string, string> = {}) => new Response(body, { status: 200, headers: { 'content-type': 'text/html', ...headers } });
const redirect = (to: string, cookie?: string) =>
  new Response(null, { status: 303, headers: { location: to, ...(cookie ? { 'set-cookie': `MoodleSession=${cookie}; path=/` } : {}) } });

afterEach(() => vi.unstubAllGlobals());

describe('signing in to the PLATO website', () => {
  const loginForm = () => html('<form id="form-login-sso"><input type="hidden" name="logintoken" value="tok123"></form>', { 'set-cookie': 'MoodleSession=anon; path=/' });

  it('posts the login form and keeps the new session cookie', async () => {
    const seen = fakePlato({
      '/login/index.php': (req) =>
        req.method === 'POST' ? redirect('https://plato.pusan.ac.kr/login/index.php?testsession=42', 'good') : req.url.includes('testsession') ? redirect('https://plato.pusan.ac.kr/') : loginForm(),
      '/': () => html('<a href="/login/logout.php">로그아웃</a>'),
    });
    const jar = await platoWebLogin('202312345', 'pw');
    expect(jar.MoodleSession).toBe('good');
    const post = seen.find((r) => r.method === 'POST')!;
    const body = new URLSearchParams(await post.text());
    expect(Object.fromEntries(body)).toMatchObject({ logintoken: 'tok123', logintab: 'univ', username: '202312345', password: 'pw' });
  });

  it('says so when the ID or password is wrong', async () => {
    fakePlato({
      '/login/index.php': (req) => (req.method === 'POST' ? redirect('https://plato.pusan.ac.kr/login/index.php?errorcode=3') : loginForm()),
    });
    await expect(platoWebLogin('x', 'y')).rejects.toBeInstanceOf(PlatoWebLoginError);
  });
});

describe('reading announcements', () => {
  const NOW = Date.parse('2026-11-30T09:00:00+09:00');
  const board = { cmid: 2624, name: '공지사항', courseId: 7, course: '운영체제' };

  it('keeps the last 3 weeks, newest first, with an excerpt', async () => {
    fakePlato({
      '/mod/ubboard/view.php': () => html(fixture('plato-board.html')),
      '/mod/ubboard/article.php': () => html('<div class="article-content"><div class="text_to_html"><p>12월 3일 수업은 휴강입니다.</p></div></div>'),
    });
    const posts = await fetchBoardAnnouncements({ MoodleSession: 'good' }, [board], NOW, new Map([['platoub_81904', 'already read']]));
    expect(posts[0]).toMatchObject({
      id: 'platoub_81906',
      course: '운영체제',
      postedAt: Date.parse('2026-11-26T21:47:15+09:00'),
      url: 'https://plato.pusan.ac.kr/mod/ubboard/article.php?id=2624&bwid=81906',
      excerpt: '12월 3일 수업은 휴강입니다.',
    });
    expect(posts.find((p) => p.id === 'platoub_81904')?.excerpt).toBe('already read');
    expect(posts.every((p) => p.postedAt > NOW - 21 * 86_400_000)).toBe(true);
    expect(posts.map((p) => p.postedAt)).toEqual([...posts.map((p) => p.postedAt)].sort((a, b) => b - a));
  });

  it('notices when the session has ended', async () => {
    fakePlato({
      '/mod/ubboard/view.php': () => redirect('https://plato.pusan.ac.kr/login/index.php'),
      '/login/index.php': () => html('<form></form>'),
    });
    await expect(fetchBoardAnnouncements({ MoodleSession: 'old' }, [board], NOW, new Map())).rejects.toBeInstanceOf(PlatoSessionError);
  });
});
