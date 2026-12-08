import { test, expect } from '@playwright/test';
import { loginAs } from './helpers/auth';
import { E2E_USERS, resetDatabase, seedUsers } from './helpers/season';

/**
 * The bracket fits its zoom to the width of its scroll box, and the box caps
 * its own height. When the capped height lands exactly where a vertical
 * scrollbar appears, the scrollbar narrows the box, the narrower box lowers
 * the zoom, the shorter bracket drops the scrollbar, and the loop repeats:
 * the bracket twitches forever. Sweep window heights across that boundary
 * and require the box width to hold still at each one.
 */
// Headless Chromium hides scrollbars, or draws them as overlays that take no
// width, and a scrollbar that takes width is the very thing this test needs.
test.use({
  launchOptions: {
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: ['--disable-features=OverlayScrollbar'],
  },
});

test('the bracket does not twitch at any window height', async ({ browser }) => {
  test.setTimeout(300_000);
  process.env.DATABASE_URL ??= 'postgresql://mgetf:mgetf@localhost:5433/mgetf_test';
  await resetDatabase();
  await seedUsers();

  const { context, page } = await loginAs(browser, {
    steamId: E2E_USERS.admin.steamId,
    username: E2E_USERS.admin.username,
    role: 'ADMIN',
    redirect: '/dev/brackets',
  });

  const unstable: string[] = [];
  for (const width of [600, 680, 760]) {
    for (let height = 400; height <= 800; height += 5) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(120);
      const widths = await page.evaluate(
        () =>
          new Promise<number[]>((resolve) => {
            // The first bracket on the page is the 8-team one.
            const box = document.querySelector('.bracket-viewport');
            const seen: number[] = [];
            let frames = 0;
            const tick = () => {
              seen.push(box?.clientWidth ?? 0);
              if (++frames < 12) requestAnimationFrame(tick);
              else resolve(seen);
            };
            requestAnimationFrame(tick);
          }),
      );
      if (new Set(widths).size > 1) unstable.push(`${width}x${height}: ${widths.join(',')}`);
    }
  }
  await context.close();
  expect(unstable).toEqual([]);
});
