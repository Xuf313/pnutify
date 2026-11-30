import { expect, mockApis, noticeSnapshot, test, visible } from './fixtures';

test.beforeEach(async ({ page }) => {
  await mockApis(page);
});

const noSidewaysScroll = async (page: import('@playwright/test').Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

test.describe('Briefing', () => {
  test('shows the painting, caption, summary and sections', async ({ page }) => {
    await page.goto('/');
    const brief = visible(page, '.brief');
    await expect(brief.locator('h1.brief-day')).toHaveText(/^\w+day Brief$/);

    // The painting actually loads (through the image optimizer).
    const img = brief.locator('.brief-frame img');
    await expect(img).toHaveClass(/is-loaded/);
    expect(await img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);

    // Dateline, then the summary line (before the painting, so it's on the first screen), then the caption.
    const order = await brief.locator('header p').evaluateAll((ps) => ps.map((p) => p.className));
    expect(order).toEqual(['brief-dateline', 'brief-blurb', 'brief-caption']);
    await expect(brief.locator('.brief-blurb')).toContainText('new notice');

    for (const h of [/Today's notices/, /Looking ahead/]) await expect(brief.getByRole('heading', { name: h })).toBeVisible();
    // To-dos live in Tasks, not the Briefing.
    await expect(brief.getByRole('heading', { name: /To-dos/ })).toHaveCount(0);
    // No "Add to your home screen" card in the Briefing (it's in Settings).
    await expect(brief.getByText('Add to your home screen')).toHaveCount(0);
    // Only notices posted today (Korea time) on this device's boards, newest first. Older ones are in Notices.
    const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, '.');
    const posted = noticeSnapshot().notices.filter((n) => ['cse', 'international'].includes(n.source) && n.date === today);
    await expect(brief.locator('.brief-item')).toHaveCount(posted.length);
    await expect(brief.locator('.brief-item', { hasText: 'Visa document review hours' })).toHaveCount(0);
    await expect(brief.locator('.brief-item__num').first()).toHaveText('01');
    // Class announcements are the owner's (PLATO/NESPA); visitors don't get the section.
    await expect(brief.locator('section[aria-labelledby="brief-classes"]')).toHaveCount(0);
    await noSidewaysScroll(page);

    // The count in the summary line goes to Notices.
    await brief.locator('.brief-blurb').getByRole('button', { name: /new notice/ }).click();
    await expect(visible(page, 'main').getByRole('heading', { name: 'Notices' })).toBeVisible();
  });
});

test.describe('Deadlines in the Briefing', () => {
  test('a deadline at midnight tonight is D-DAY; Looking ahead shows the next 7 days from tomorrow and a day\'s deadlines', async ({ page }) => {
    const DAY = 86_400_000;
    const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
    const startOfToday = Date.parse(`${today}T00:00:00+09:00`);
    const task = (id: string, title: string, dueDate: number) => ({ id, title, course: 'General', dueDate, status: 'pending', createdAt: Date.now() - DAY, source: 'own' });
    const tasks = [
      task('t0', 'Tonight at midnight', startOfToday + DAY), // 12:00 AM tomorrow = the end of today
      task('t1', 'Tomorrow lab', startOfToday + DAY + 15 * 3_600_000),
      task('t2', 'Essay draft', startOfToday + 2 * DAY + 10 * 3_600_000),
      task('t3', 'Quiz 4', startOfToday + 2 * DAY + 13 * 3_600_000),
      task('t4', 'Slides', startOfToday + 2 * DAY + 18 * 3_600_000),
    ];
    await page.addInitScript((t) => localStorage.setItem('tasks_v3', JSON.stringify(t)), tasks);
    await page.goto('/');
    const brief = visible(page, '.brief');

    // Tonight's midnight deadline is today's, not tomorrow's.
    await expect(brief.locator('.brief-dayparts')).toContainText('Tonight at midnight');
    await expect(brief.locator('.brief-dayparts')).toContainText('Midnight');

    const ahead = brief.locator('section[aria-labelledby="brief-ahead"]');
    const pills = ahead.getByRole('group', { name: 'The next 7 days' }).getByRole('button');
    await expect(pills).toHaveCount(7);
    // Starts tomorrow, and tomorrow is picked (the first day with something due).
    await expect(pills.first()).toContainText('Tmrw');
    await expect(pills.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(ahead.getByRole('list', { name: 'Due tomorrow' }).getByRole('listitem')).toHaveCount(1);
    await expect(ahead.getByRole('list', { name: 'Due tomorrow' })).toContainText('Tomorrow lab');
    await expect(ahead.getByRole('list', { name: 'Due tomorrow' })).toContainText('D-1');

    // The day after has three: two here, the rest in the Calendar.
    await pills.nth(1).click();
    const rows = ahead.getByRole('list', { name: /^Due on / }).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Essay draft');
    await ahead.getByRole('button', { name: /1 more in Calendar/ }).click();
    await expect(visible(page, 'main').getByText('Slides')).toBeVisible();

    await page.goto('/?tab=tasks');
    const row = visible(page, 'main').getByRole('listitem').filter({ hasText: 'Tonight at midnight' });
    await expect(row).toContainText('Today midnight');
    await expect(row).toContainText('D-DAY');
  });
});

test.describe('Notices', () => {
  test('lists, searches and marks notices read', async ({ page }) => {
    await page.goto('/?tab=notices');
    const main = visible(page, 'main');
    await expect(main.getByText('[장학] 국가장학금 신청 안내')).toBeVisible();

    await main.getByPlaceholder('Search notices').fill('visa');
    await expect(main.getByText('Visa document review hours')).toBeVisible();
    await expect(main.getByText('[장학] 국가장학금 신청 안내')).toHaveCount(0);
    await main.getByPlaceholder('Search notices').fill('');

    await main.getByRole('button', { name: 'Mark "건물 출입 통제 알림" as read' }).click();
    await expect(main.getByRole('button', { name: 'Mark "건물 출입 통제 알림" as unread' })).toBeVisible();
    await noSidewaysScroll(page);
  });

  test('reads a notice inside the app', async ({ page }) => {
    await page.goto('/?tab=notices');
    const main = visible(page, 'main');
    await main.getByText('[장학] 국가장학금 신청 안내').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('.notice-body')).toContainText('신청기간: 11/24 ~ 1/7');
    await expect(dialog.locator('.notice-body table')).toBeVisible();
    await expect(dialog.getByRole('link', { name: '붙임1. 안내문.pdf' })).toHaveAttribute('href', /download\.do$/);
    await expect(dialog.getByText('Posted 2026.11.19 · 정*랑')).toBeVisible();
    await expect(dialog.getByRole('link', { name: /Open on the CSE site/ })).toBeVisible();
    // Reading it marks it read.
    await expect(dialog.getByRole('button', { name: 'Mark unread' })).toBeVisible();
    // Long tables scroll inside the sheet rather than widening the page.
    await noSidewaysScroll(page);
  });
});

test.describe('Tasks', () => {
  test('add, tick off and clear a task', async ({ page }) => {
    await page.goto('/?tab=tasks');
    const main = visible(page, 'main');

    // "+ Add" stays on one line even on a narrow phone.
    const add = main.getByRole('button', { name: /^Add$/ });
    expect((await add.boundingBox())!.height).toBeLessThan(60);
    // The reminders line is left-aligned.
    expect(await main.getByRole('button', { name: /Reminders (on|off)/ }).evaluate((el) => getComputedStyle(el).textAlign)).toBe('left');

    await add.click();
    await main.getByLabel("What's due").fill('OS homework 3');
    await main.getByRole('button', { name: 'Add task' }).click();
    await expect(main.getByText('OS homework 3')).toBeVisible();

    await main.getByRole('button', { name: 'Mark "OS homework 3" as done' }).click();
    await expect(main.getByRole('heading', { name: /^Done \(1\)$/i })).toBeVisible();
    await main.getByRole('button', { name: 'Clear done' }).click();
    await expect(main.getByText('OS homework 3')).toHaveCount(0);

    // Survives a reload (saved on the device).
    await page.reload();
    await expect(visible(page, 'main').getByText('OS homework 3')).toHaveCount(0);
  });

  test('deleting a task can be undone', async ({ page }) => {
    await page.goto('/?tab=tasks');
    const main = visible(page, 'main');
    await main.getByRole('button', { name: /^Add$/ }).click();
    await main.getByLabel("What's due").fill('Lab report');
    await main.getByRole('button', { name: 'Add task' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Added "Lab report"' })).toBeVisible();

    // Delete lives in the edit form, not next to the pencil.
    await main.getByRole('button', { name: 'Edit "Lab report"' }).click();
    await main.getByRole('button', { name: 'Delete' }).click();
    await expect(main.getByText('Lab report')).toHaveCount(0);
    await page.getByRole('status').getByRole('button', { name: 'Undo' }).click();
    await expect(main.getByText('Lab report')).toBeVisible();
  });

  test('the Calendar adds a task on the chosen day', async ({ page }) => {
    await page.goto('/?tab=calendar');
    const main = visible(page, 'main');
    await main.getByRole('button', { name: /Add a task for this day/ }).click();
    await expect(main.getByLabel("What's due")).toBeFocused();
    const today = await page.evaluate(() => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date()));
    await expect(main.getByLabel('Due (KST)')).toHaveValue(today);
  });
});

test.describe('Settings and privacy', () => {
  test('a visitor sees no PLATO, NESPA or owner data', async ({ page }) => {
    await page.goto('/');
    await expect(visible(page, '.brief')).toBeVisible();
    await expect(page.getByText(/PLATO|NESPA|From your courses/)).toHaveCount(0);

    await visible(page, 'button[aria-label="Settings"], button:has-text("Settings & alerts")').first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Owner sign-in')).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'PLATO & NESPA' })).toHaveCount(0);
  });

  test('the server refuses owner data to a visitor', async ({ request }) => {
    // Straight to the server, no mocks: these must never answer a visitor.
    for (const path of ['/api/owner/data', '/api/owner/state', '/api/owner/alerts?deviceId=abcdefgh123']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(401);
      expect(await res.text()).not.toMatch(/plato|nespa/i);
    }
    expect((await request.get('/api/push/send')).status()).toBe(401);
  });

  test('the status bar colour follows the theme', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('theme_v1', 'night'));
    await page.goto('/');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#121826');
  });
});

test.describe('Boards', () => {
  test('a board can be hidden, and it disappears from the lists', async ({ page }) => {
    await page.goto('/?tab=notices');
    const main = visible(page, 'main');
    await expect(main.getByRole('tab', { name: /Intl/ })).toBeVisible();
    await expect(main.getByText('Visa document review hours')).toBeVisible();

    await visible(page, 'button[aria-label="Settings"], button:has-text("Settings & alerts")').first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove International' }).click();
    await page.keyboard.press('Escape');

    await expect(main.getByRole('tab', { name: /Intl/ })).toHaveCount(0);
    await expect(main.getByText('Visa document review hours')).toHaveCount(0);
    // Remembered on this device.
    await page.reload();
    await expect(visible(page, 'main').getByRole('tab', { name: /Intl/ })).toHaveCount(0);
  });

  test('a department board can be found by search and added', async ({ page }) => {
    await page.goto('/?tab=notices');
    const main = visible(page, 'main');
    await expect(main.getByText('2027학년도 수학과 졸업시험 안내')).toHaveCount(0);

    await visible(page, 'button[aria-label="Settings"], button:has-text("Settings & alerts")').first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Search departments').fill('수학');
    await dialog.getByRole('button', { name: 'Add 수학과' }).click();
    await expect(dialog.getByRole('button', { name: 'Remove 수학과' })).toBeVisible();
    await page.keyboard.press('Escape');

    await expect(main.getByRole('tab', { name: /수학과/ })).toBeVisible();
    await expect(main.getByText('2027학년도 수학과 졸업시험 안내')).toBeVisible();
  });

  test('departments are listed by college', async ({ page }) => {
    await page.goto('/');
    await visible(page, 'button[aria-label="Settings"], button:has-text("Settings & alerts")').first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /^공과대학/ }).click();
    await expect(dialog.getByRole('button', { name: 'Add 항공우주공학과' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Add 수학과' })).toHaveCount(0);
  });
});

test.describe('PLATO calendar link', () => {
  test('a student links PLATO without a password, sees the deadlines in Tasks, and can remove the link', async ({ page }) => {
    const now = Date.now();
    const calendar = {
      checkedAt: now,
      okAt: now,
      error: null,
      deadlines: [
        { id: 'platocal_aaaaaaaaaaaaaaaa', title: 'OS HW 3', course: '운영체제', dueAt: now + 2 * 86_400_000, firstSeen: now },
        { id: 'platocal_bbbbbbbbbbbbbbbb', title: 'Quiz 2', course: '자료구조', dueAt: now + 5 * 86_400_000, firstSeen: now },
      ],
    };
    let linked = false;
    let sentLink = '';
    await page.route('**/api/plato-calendar**', async (r) => {
      const method = r.request().method();
      if (method === 'POST') {
        sentLink = r.request().postDataJSON().url;
        linked = true;
        return r.fulfill({ json: { key: 'k'.repeat(24), calendar } });
      }
      if (method === 'DELETE') {
        linked = false;
        return r.fulfill({ json: { ok: true } });
      }
      // Reading needs the device's key, never the link.
      expect(r.request().headers()['x-calendar-key']).toBe('k'.repeat(24));
      return linked ? r.fulfill({ json: { calendar } }) : r.fulfill({ status: 404, json: { error: 'not-linked' } });
    });

    await page.goto('/?tab=tasks');
    await visible(page, 'button[aria-label="Settings"], button:has-text("Settings & alerts")').first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('link', { name: /달력 내보냄 page/ })).toHaveAttribute('href', 'https://plato.pusan.ac.kr/calendar/export.php');
    const link = 'https://plato.pusan.ac.kr/calendar/export_execute.php?userid=1&authtoken=0123456789abcdef0123456789abcdef01234567&preset_what=all&preset_time=recentupcoming';
    await dialog.getByLabel('PLATO calendar link').fill(link);
    await dialog.getByRole('button', { name: 'Link PLATO' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Linked. Found 2 upcoming deadlines.');
    expect(sentLink).toBe(link);
    await expect(dialog.getByText(/Linked · 2 upcoming deadlines/)).toBeVisible();
    // The link isn't kept in the browser, only the device's key.
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('authtoken');
    await page.keyboard.press('Escape');

    const main = visible(page, 'main');
    await expect(main.getByText('OS HW 3')).toBeVisible();
    await expect(main.getByText(/PLATO · 운영체제/)).toBeVisible();
    // PLATO items can be ticked off but not edited.
    await expect(main.getByRole('button', { name: 'Edit "OS HW 3"' })).toHaveCount(0);

    await visible(page, 'button[aria-label="Settings"], button:has-text("Settings & alerts")').first().click();
    await dialog.getByRole('button', { name: 'Remove link' }).click();
    await expect(dialog.getByRole('status')).toContainText('Removed');
    await page.keyboard.press('Escape');
    await expect(main.getByText('OS HW 3')).toHaveCount(0);
  });

  test('the owner sees no PLATO link section (owner mode reads PLATO already)', async ({ page }) => {
    await mockApis(page, { owner: true });
    await page.addInitScript(() => localStorage.setItem('owner_device_v1', 'true'));
    await page.goto('/');
    await visible(page, 'button[aria-label="Settings"], button:has-text("Settings & alerts")').first().click();
    await expect(page.getByRole('dialog').getByText('PLATO deadlines', { exact: true })).toHaveCount(0);
  });
});

test.describe('A new device', () => {
  test('starts with International only and asks for the department', async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockApis(page, { newDevice: true });
    await page.addInitScript(() => localStorage.removeItem('boards_v1'));
    await page.goto('/');
    const brief = visible(page, '.brief');
    await expect(brief.getByText('Add your department', { exact: true })).toBeVisible();
    // The credit line names what this device actually shows.
    await expect(brief.locator('.brief-footer__credit')).not.toContainText('CSE');

    await brief.getByRole('button', { name: 'Choose my department' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('#settings-boards')).toBeInViewport();
    await expect(dialog.getByRole('button', { name: 'Remove International' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Remove CSE' })).toHaveCount(0);
    await dialog.getByLabel('Search departments').fill('정보컴퓨터');
    await dialog.getByRole('button', { name: 'Add CSE' }).click();
    await page.keyboard.press('Escape');
    await expect(brief.getByText('Add your department', { exact: true })).toHaveCount(0);
  });

  test('a device that used PNUtify before keeps CSE', async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockApis(page, { newDevice: true });
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.removeItem('boards_v1');
        localStorage.setItem('read_seed_v1', JSON.stringify('done'));
        sessionStorage.setItem('seeded', '1');
      }
    });
    await page.goto('/?tab=notices');
    await expect(visible(page, 'main').getByRole('tab', { name: /CSE/ })).toBeVisible();
  });
});

test.describe('Phone tab bar', () => {
  test('slide a finger along it to pick a tab', async ({ page }, info) => {
    test.skip(info.project.name !== 'phone');
    await page.goto('/');
    const bar = page.locator('nav[aria-label="Sections"] >> visible=true').first();
    const tab = (name: string) => bar.getByRole('button', { name, exact: true });
    const from = await tab('Briefing').boundingBox();
    const to = await tab('Tasks').boundingBox();
    if (!from || !to) throw new Error('no tabs');
    const y = from.y + from.height / 2;
    await page.mouse.move(from.x + from.width / 2, y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(from.x + from.width / 2 + ((to.x - from.x) * i) / 10, y);
    // While held, nothing has switched yet.
    await expect(tab('Briefing')).toHaveAttribute('aria-current', 'page');
    await page.mouse.up();
    await expect(tab('Tasks')).toHaveAttribute('aria-current', 'page');
    await expect(visible(page, 'main').getByRole('heading', { name: 'Tasks' })).toBeVisible();

    // A plain tap still works.
    await tab('Notices').click();
    await expect(tab('Notices')).toHaveAttribute('aria-current', 'page');
  });

  test('sliding works with a real finger (touch), not just a mouse', async ({ page }, info) => {
    test.skip(info.project.name !== 'phone');
    await page.goto('/');
    const bar = page.locator('nav[aria-label="Sections"] >> visible=true').first();
    const tab = (name: string) => bar.getByRole('button', { name, exact: true });
    const from = (await tab('Briefing').boundingBox())!;
    const to = (await tab('Tasks').boundingBox())!;
    const y = from.y + from.height / 2;
    // Touch events go through the browser's touch handling, which gives the touched tab the pointer first.
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const x0 = from.x + from.width / 2;
    await touch('touchStart', x0);
    for (let i = 1; i <= 12; i++) {
      await touch('touchMove', x0 + ((to.x - from.x) * i) / 12);
      await page.waitForTimeout(16);
    }
    // Mid-slide, the pill is under the finger (over Tasks), not back on Briefing.
    const pill = (await bar.locator('.nav-pill').boundingBox())!;
    expect(Math.abs(pill.x - to.x)).toBeLessThan(12);
    await touch('touchEnd', 0);
    await expect(tab('Tasks')).toHaveAttribute('aria-current', 'page');
  });

  test('the highlight never goes outside the bar, even while held at either end', async ({ page }, info) => {
    test.skip(info.project.name !== 'phone');
    await page.goto('/');
    const bar = page.locator('nav[aria-label="Sections"] >> visible=true').first();
    const card = bar.locator('.cozy-card');
    const pill = bar.locator('.nav-pill');
    const inside = async () => {
      const c = (await card.boundingBox())!;
      const p = (await pill.boundingBox())!;
      expect(p.x).toBeGreaterThanOrEqual(c.x);
      expect(p.x + p.width).toBeLessThanOrEqual(c.x + c.width);
      expect(p.y + p.height).toBeLessThanOrEqual(c.y + c.height);
    };
    for (const name of ['Calendar', 'Briefing']) {
      const t = (await bar.getByRole('button', { name, exact: true }).boundingBox())!;
      await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2);
      await page.mouse.down();
      // Slide past the end of the bar.
      await page.mouse.move(name === 'Calendar' ? t.x + t.width + 60 : t.x - 60, t.y + t.height / 2, { steps: 5 });
      await page.waitForTimeout(300);
      await inside();
      await page.mouse.up();
      await page.waitForTimeout(500);
      await inside();
      await expect(bar.locator('.nav-wrap')).not.toHaveAttribute('data-held');
    }
  });
});
