import { expect, test } from '@playwright/test';

const base = '/rebirth_website';

test('player is reachable from navigation and offers demos', async ({ page }) => {
  await page.goto(`${base}/`);
  const nav = page.getByRole('navigation', { name: 'Primary navigation' });
  if (await page.locator('#rb-mobile-toggle').isVisible()) {
    await page.locator('#rb-mobile-toggle').click();
  }
  await nav.getByRole('link', { name: 'Player' }).click();
  await expect(page).toHaveURL(new RegExp(`${base}/play/?$`));
  await expect(page.locator('.rbs-player')).toBeVisible();
  await expect(page.locator('#rbsDemoSelect option')).toHaveCount(9);
});

test('homepage quick search updates its results', async ({ page }) => {
  await page.goto(`${base}/`);
  await page.locator('#quickAccessSearch').fill('cavey');
  await expect(page.locator('#quickAccessResultCount')).toHaveText('Showing 1 result');
  await expect(page.locator('#quickAccessResults')).toContainText('Cavey');
  await page.locator('#quickAccessSearch').fill('no-such-archive-entry');
  await expect(page.locator('#quickAccessResultCount')).toHaveText('Showing 0 results');
});

test('song index search loads and filters results', async ({ page }) => {
  const indexResponse = page.waitForResponse((response) =>
    response.url().endsWith(`${base}/data/songs-search-index.json`)
  );
  await page.goto(`${base}/archive/songs`);
  expect((await indexResponse).ok()).toBe(true);
  await expect(page.locator('#songCount')).not.toHaveText('Loading index…');
  await page.locator('#songSearch').fill('cavey');
  // A broad term passes the result cap, which words the counter differently.
  await expect(page.locator('#songCount')).toContainText(/of [\d,]+ files|[\d,]+ matches/);
  await expect(page.locator('#songResults')).toContainText(/cavey/i);
  await page.locator('#songSearch').fill('zzqxvnonexistent');
  await expect(page.locator('#songCount')).toContainText('0 of');
});

test('anchor targets clear the sticky header', async ({ page }) => {
  await page.goto(`${base}/`);
  await page.locator('#player-zone').evaluate((target) => target.scrollIntoView());
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const header = document.querySelector('.site-header')!.getBoundingClientRect();
        const target = document.querySelector('#player-zone')!.getBoundingClientRect();
        return target.top - header.bottom;
      })
    )
    .toBeGreaterThanOrEqual(-1);
});

for (const archive of ['songs', 'mods']) {
  test(`${archive} search bar clears the sticky header`, async ({ page }) => {
    await page.goto(`${base}/archive/${archive}`);
    const search = page.locator('.sticky-search');
    await search.evaluate((el) =>
      window.scrollTo(0, el.getBoundingClientRect().top + scrollY + 100)
    );
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const header = document.querySelector('.site-header')!.getBoundingClientRect();
          const searchBar = document.querySelector('.sticky-search')!.getBoundingClientRect();
          return searchBar.top - header.bottom;
        })
      )
      .toBeGreaterThanOrEqual(-1);
  });
}
