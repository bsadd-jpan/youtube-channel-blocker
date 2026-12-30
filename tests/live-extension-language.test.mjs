import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { observeChromium, wait } from './support/live-browser.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'));

test('installed Chromium extension displays settings, popup and block notifications in ja and en', {
  skip: process.env.YCB_LIVE !== '1', timeout: 100000,
}, async t => {
  const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, 'dist/verification/v11-extension-languages'));
  const temp = await mkdtemp(join(tmpdir(), 'ycb-ui-languages-'));
  await mkdir(output, { recursive: true });
  let runtime;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { await rm(temp, { recursive: true, force: true, maxRetries: 5 }); }
  });
  runtime = await observeChromium(temp, project, manifest.version);
  const options = await runtime.openExtensionPage('settings.html');
  async function selectLanguage(code) {
    await options.locator('#tab-language').click();
    await options.locator(`#lang-${code}`).check();
    const label = code === 'ja' ? '表示言語' : 'Language Setting';
    await options.waitForFunction(value => document.querySelector('#section-language h2')?.textContent === value, label);
  }
  for (const code of ['ja', 'en']) {
    await selectLanguage(code);
    await options.screenshot({ path: join(output, `settings-${code}.png`) });
    const popup = await runtime.openExtensionPage('popup.html');
    const translated = code === 'ja' ? '非表示にするチャンネル名' : 'Blocked Channels';
    await popup.getByText(translated, { exact: true }).first().waitFor();
    await popup.screenshot({ path: join(output, `popup-${code}.png`) });
    await popup.close();
  }
  for (const [code, notification] of [['ja', 'ブロック済み: '], ['en', 'Blocked: ']]) {
    await selectLanguage(code);
    await runtime.focus();
    await runtime.navigate(`https://www.youtube.com/watch?v=${code === 'ja' ? 'Z4hVGCWH1Kc' : 'JstGCPsj9wg'}`);
    let hit;
    for (let attempt = 0; attempt < 50; attempt++) {
      hit = await runtime.evaluate(`JSON.stringify((() => {
        const button = [...document.querySelectorAll('#owner .block-btn')].find(node => node.getClientRects().length);
        if (!button) return null;
        button.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rect = button.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        return button.contains(document.elementFromPoint(x, y)) ? { x, y, name: button.dataset.channelName } : null;
      })())`);
      if (hit) break;
      await wait(200);
    }
    if (!hit) await runtime.screenshot(join(output, `notification-${code}-failure.png`));
    assert(hit?.name, 'watch owner must provide a visible ×');
    await runtime.click(hit);
    let text = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      text = await runtime.evaluate(`JSON.stringify(document.querySelector('#block-popup')?.innerText || '')`);
      if (text === notification + hit.name) break;
      await wait(100);
    }
    if (text !== notification + hit.name) await runtime.screenshot(join(output, `notification-${code}-failure.png`));
    assert.equal(text, notification + hit.name);
    await runtime.screenshot(join(output, `notification-${code}.png`));
  }
});
