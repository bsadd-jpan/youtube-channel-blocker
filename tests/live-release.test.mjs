import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { observeChromium, observeFirefox, wait } from './support/live-browser.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'));
const engine = manifest.browser_specific_settings?.gecko ? 'firefox' : 'chromium';
const channel = process.env.YCB_CHROMIUM_CHANNEL || 'chromium';
const browserName = engine === 'firefox' ? 'firefox' : channel;
const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, 'dist/verification/v17', `release-${browserName}`));
const fromWorktree = process.env.YCB_WORKTREE_ONLY === '1';
const source = fromWorktree ? 'worktree' : 'extracted ZIP';
const release = fromWorktree ? project : resolve(process.env.YCB_EXTRACTED_EXTENSION || join(project, 'dist/verification/v17/zip-extracted'));
const origin = 'https://www.youtube.com';

function locateAuthor() {
  const candidates = [...document.querySelectorAll('#owner button.block-btn')];
  const button = candidates.find(node => node.getClientRects().length);
  if (!button) return null;
  button.scrollIntoView({ block: 'center', behavior: 'instant' });
  const rect = button.getBoundingClientRect();
  const x = Math.round(rect.x + rect.width / 2);
  const y = Math.round(rect.y + rect.height / 2);
  return button.contains(document.elementFromPoint(x, y)) ? { name: button.dataset.channelName, x, y } : null;
}

function locateNativeChannelLink() {
  const video = [...document.querySelectorAll('ytd-video-renderer, yt-lockup-view-model')].find(card =>
    card.querySelector('a[href*="/watch?v=1Jl1CUbpjy4"]') && card.getClientRects().length &&
    card.querySelector('button.block-btn'));
  const link = video?.querySelector('a[href="/@marveljapan"]');
  if (!link?.getClientRects().length || !link.previousElementSibling?.matches('button.block-btn')) return null;
  link.scrollIntoView({ block: 'center', behavior: 'instant' });
  const rect = link.getBoundingClientRect();
  return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
}

test(`${source} on ${browserName}: browser load, real YouTube, all settings tabs and ja/en`, {
  skip: process.env.YCB_LIVE !== '1', timeout: 150000,
}, async t => {
  await mkdir(output, { recursive: true });
  const profile = await mkdtemp(join(tmpdir(), 'ycb-release-'));
  const report = { browser: browserName, version: manifest.version, source, settings: [], status: 'failed' };
  let browser;
  t.after(async () => {
    try {
      await writeFile(join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
      await browser?.close();
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  try {
    const shipped = JSON.parse(await readFile(join(release, 'manifest.json'), 'utf8'));
    assert.deepEqual(shipped, manifest);
    browser = engine === 'firefox' ?
      await observeFirefox(profile, release, { extensionPages: true }) :
      await observeChromium(profile, release, manifest.version, { channel });
    report.browserVersion = browser.version;
    await browser.navigate(`${origin}/watch?v=Z4hVGCWH1Kc`);
    let author;
    for (let attempt = 0; attempt < 40 && !author; attempt++) {
      author = await browser.evaluate(`JSON.stringify((${locateAuthor})())`);
      if (!author) await wait(300);
    }
    assert(author?.name, 'an installed extension must render a × on YouTube');
    await browser.screenshot(join(output, 'youtube-before.png'));
    await browser.click(author);
    let notification = '';
    for (let attempt = 0; attempt < 18 && !notification.includes(author.name); attempt++) {
      notification = await browser.evaluate(`JSON.stringify(document.querySelector('#block-popup')?.innerText || '')`);
      if (!notification.includes(author.name)) await wait(125);
    }
    assert(notification.includes(author.name));
    await browser.screenshot(join(output, 'youtube-after.png'));
    report.youtube = { status: 'passed', author: author.name, notification };
    await browser.navigate(`${origin}/results?search_query=${encodeURIComponent('マーベル公式 サンダーボルツ')}`);
    let normalLink;
    for (let attempt = 0; attempt < 28 && !normalLink; attempt++) {
      normalLink = await browser.evaluate(`JSON.stringify((${locateNativeChannelLink})())`);
      if (!normalLink) await wait(200);
    }
    if (normalLink) {
      await browser.screenshot(join(output, 'native-link-before.png'));
      await browser.click(normalLink);
      let destination;
      for (let attempt = 0; attempt < 25; attempt++) {
        destination = await browser.evaluate(`JSON.stringify(location.pathname)`);
        if (destination.startsWith('/@marveljapan')) break;
        await wait(150);
      }
      assert(destination.startsWith('/@marveljapan'));
      await browser.screenshot(join(output, 'native-link-after.png'));
      report.nativeLink = { status: 'passed', destination };
    } else {
      report.nativeLink = { status: 'not-delivered', video: '1Jl1CUbpjy4' };
    }

    for (const [code, settingsHeading, popupHeading] of [
      ['ja', '表示言語', '非表示にするチャンネル名'],
      ['en', 'Language Setting', 'Blocked Channels'],
    ]) {
      await browser.navigateExtensionPage('settings.html');
      const options = await browser.evaluate(`JSON.stringify({
        url: location.href, tabs: [...document.querySelectorAll('button.tab')].map(node => node.id)
      })`);
      assert(options.tabs.includes('tab-language'));
      await browser.evaluate(`JSON.stringify((() => {
        document.querySelector('#tab-language').click();
        document.querySelector('#lang-${code}').click();
        return true;
      })())`);
      let heading;
      for (let attempt = 0; attempt < 20 && heading !== settingsHeading; attempt++) {
        heading = await browser.evaluate(`JSON.stringify(document.querySelector('#section-language h2').textContent)`);
        if (heading !== settingsHeading) await wait(125);
      }
      assert.equal(heading, settingsHeading);
      await browser.screenshot(join(output, `settings-${code}.png`));
      if (code === 'en') {
        for (const id of [...options.tabs, 'channelRegex', 'titleRegex']) {
          const opened = await browser.evaluate(`JSON.stringify((() => {
            const element = document.getElementById(${JSON.stringify(id)});
            element.click();
            return { caption: element.textContent.trim(), active: element.classList.contains('active') };
          })())`);
          assert(opened.caption && opened.active, `settings tab ${id} activates`);
          report.settings.push({ id, ...opened });
          await browser.screenshot(join(output, `settings-${id}.png`));
        }
      }
      await browser.navigateExtensionPage('popup.html');
      let popup;
      for (let attempt = 0; attempt < 20; attempt++) {
        popup = await browser.evaluate(`JSON.stringify({
          translated: document.body.innerText.includes(${JSON.stringify(popupHeading)}),
          saved: document.querySelector('#blockList')?.value || ''
        })`);
        if (popup.translated && popup.saved.includes(author.name)) break;
        await wait(125);
      }
      assert(popup.translated);
      assert(popup.saved.includes(author.name));
      await browser.screenshot(join(output, `popup-${code}.png`));
      report[`ui-${code}`] = 'passed';
    }
    report.status = 'passed';
  } catch (error) {
    report.error = String(error);
    if (browser) await browser.screenshot(join(output, 'failure.png')).catch(() => {});
    throw error;
  }
});
