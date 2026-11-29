import { test, expect } from '@playwright/test';

const BASE = '/rebirth_website';

test('archive index stays pending until the fetch succeeds', async ({ page }) => {
  let releaseFetch: () => void = () => {};
  const waitForRelease = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  await page.route('**/rbs-manifest.json', async (route) => {
    await waitForRelease;
    await route.fulfill({ json: { archive: {}, collections: {} } });
  });

  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#archive-status')).toHaveText('ARCHIVE INDEX PENDING');
  await expect(page.locator('#terminal-archive-status')).toHaveText('▶ ARCHIVE INDEX PENDING');
  releaseFetch();
  await expect(page.locator('#archive-status')).toHaveText('ARCHIVE INDEX ONLINE');
  await expect(page.locator('#archive-status')).toHaveClass(/rb-led--online/);
  await expect(page.locator('#terminal-archive-status')).toHaveText('▶ ARCHIVE INDEX ONLINE');
});

for (const [description, status, body] of [
  ['HTTP failure', 503, 'unavailable'],
  ['invalid JSON', 200, '{'],
  ['invalid index', 200, '{}'],
] as const) {
  test(`archive index reports unavailable on ${description}`, async ({ page }) => {
    await page.route('**/rbs-manifest.json', (route) => route.fulfill({ status, body }));
    await page.goto(`${BASE}/`);
    await expect(page.locator('#archive-status')).toHaveText('ARCHIVE INDEX UNAVAILABLE');
    await expect(page.locator('#archive-status')).toHaveClass(/rb-led--offline/);
    await expect(page.locator('#terminal-archive-status')).toHaveText(
      '▶ ARCHIVE INDEX UNAVAILABLE'
    );
  });
}

test('WASM indicators follow the player mode and boot failure', async ({ page }) => {
  await page.goto(`${BASE}/`);
  const player = page.locator('.rbs-player');
  await expect(player).toHaveAttribute('data-player-mode', /^(wasm|degraded-)/, {
    timeout: 30_000,
  });
  const ready = (await player.getAttribute('data-player-mode')) === 'wasm';
  await expect(page.locator('#wasm-status')).toHaveText(ready ? 'WASM READY' : 'WASM UNAVAILABLE');
  await expect(page.locator('#terminal-wasm-status')).toHaveText(ready ? 'ready' : 'unavailable');
  await player.evaluate((el) => {
    el.dataset.playerMode = 'wasm';
  });
  await expect(page.locator('#wasm-status')).toHaveText('WASM READY');
  await expect(page.locator('#terminal-wasm-status')).toHaveText('ready');
  await player.evaluate((el) => {
    el.dataset.playerMode = 'degraded-metadata';
  });
  await expect(page.locator('#wasm-status')).toHaveText('WASM UNAVAILABLE');
  await expect(page.locator('#wasm-status')).toHaveClass(/rb-led--offline/);
  await expect(page.locator('#terminal-wasm-status')).toHaveText('unavailable');
  await player.evaluate((el) => {
    delete el.dataset.playerMode;
    el.dataset.playerBoot = 'failed';
  });
  await expect(page.locator('#wasm-status')).toHaveText('WASM UNAVAILABLE');
  await player.evaluate((el) => {
    el.dataset.playerBoot = 'ready';
  });
  await expect(page.locator('#wasm-status')).toHaveText('WASM PENDING');
  await expect(page.locator('#terminal-wasm-status')).toHaveText('pending');
});

test('WASM indicators report a real player boot failure', async ({ page }) => {
  await page.route(/RbsPlayer\.astro(\?astro&type=script|_astro_type_script)/, (route) =>
    route.fulfill({ status: 404, body: '' })
  );
  await page.goto(`${BASE}/`);
  await expect(page.locator('.rbs-player')).toHaveAttribute('data-player-boot', 'failed', {
    timeout: 30_000,
  });
  await expect(page.locator('#wasm-status')).toHaveText('WASM UNAVAILABLE');
  await expect(page.locator('#terminal-wasm-status')).toHaveText('unavailable');
});
