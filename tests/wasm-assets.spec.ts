import { test, expect } from '@playwright/test';

const BASE = '/rebirth_website';
const EMSCRIPTEN_VERSION = '6.0.3';
const ARTIFACT_KEYS = ['glue', 'wasm', 'worklet'] as const;

interface WasmBuildManifest {
  emscripten: {
    pinned: string;
    installed: string;
  };
  build: {
    mode: string;
    initialMemory: number;
    maximumMemory: number;
    allowMemoryGrowth: number;
  };
  files: Record<(typeof ARTIFACT_KEYS)[number], { path: string; bytes: number }>;
}

test('WASM manifest and declared assets are valid under the site base path', async ({
  request,
}) => {
  const manifestUrl = `${BASE}/wasm/wasm-build.json`;
  const manifestResponse = await request.get(manifestUrl);
  expect(manifestResponse.ok(), `${manifestUrl} should be reachable`).toBe(true);

  const manifest = (await manifestResponse.json()) as WasmBuildManifest;
  expect(manifest.emscripten).toEqual({
    pinned: EMSCRIPTEN_VERSION,
    installed: EMSCRIPTEN_VERSION,
  });
  expect(manifest.build.mode).toBe('release');
  expect(manifest.build.initialMemory).toBe(67108864);
  expect(manifest.build.maximumMemory).toBe(67108864);
  expect(manifest.build.allowMemoryGrowth).toBe(0);

  const glueText = await (await request.get(`${BASE}/wasm/rbsParser.js`)).text();
  expect(glueText).toContain('locateFile(');

  const workletText = await (await request.get(`${BASE}/wasm/rbsWorklet.js`)).text();
  expect(workletText.trim()).toBe("import './rbsParser.js';");

  for (const key of ARTIFACT_KEYS) {
    const artifact = manifest.files[key];
    expect(artifact.path).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(artifact.bytes).toBeGreaterThan(0);

    const url = `${BASE}/wasm/${artifact.path}`;
    const response = await request.get(url);
    expect(response.ok(), `${url} should be reachable`).toBe(true);
    expect((await response.body()).byteLength, `${url} should match its manifest size`).toBe(
      artifact.bytes
    );
  }
});

test('built homepage reports the runtime WASM engine state', async ({ page }) => {
  await page.goto(`${BASE}/`);
  const player = page.locator('.rbs-player');
  await expect(player).toHaveAttribute('data-player-mode', /^(wasm|degraded-)/, {
    timeout: 30_000,
  });
  const ready = (await player.getAttribute('data-player-mode')) === 'wasm';
  await expect(page.locator('#wasm-status')).toHaveText(ready ? 'WASM READY' : 'WASM UNAVAILABLE');
  await expect(page.locator('#terminal-wasm-status')).toHaveText(ready ? 'ready' : 'unavailable');
});
