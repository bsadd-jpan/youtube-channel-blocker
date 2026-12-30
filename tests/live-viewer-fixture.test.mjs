import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { observeChromium, observeFirefox } from './support/live-browser.mjs';
import viewerFixture from './support/viewer-fixture.cjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const extension = project;
const manifest = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'));
const browserName = manifest.browser_specific_settings?.gecko ? 'firefox' : 'chromium';
const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, 'dist/verification/v17/live-viewer-fixture'));
const { live: subject, control } = viewerFixture;
const { channel, audience } = subject;

function markup(id, title, name, path, statistic) {
  return `<yt-lockup-view-model id="${id}"><h2>${title}</h2>
    <yt-content-metadata-view-model><div class="ytContentMetadataViewModelMetadataRow" role="group">
      <span class="ytContentMetadataViewModelMetadataText"><span>
        <a class="ytAttributedStringLink" href="${path}" force-new-state="true">${name}</a>
      </span></span>
      <span class="ytContentMetadataViewModelDelimiter" aria-hidden="true">・</span>
      <span class="ytContentMetadataViewModelMetadataText" aria-label="${statistic}" role="text">${statistic}</span>
    </div></yt-content-metadata-view-model></yt-lockup-view-model>`;
}

test(`synthetic single-live viewer metadata in ${browserName}`, {
  skip: process.env.YCB_LIVE !== '1', timeout: 90000,
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ycb-viewer-fixture-'));
  await mkdir(output, { recursive: true });
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await rm(temp, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const observe = browserName === 'firefox' ? observeFirefox : observeChromium;
  browser = await observe(temp, extension, browserName === 'firefox' ? {} : manifest.version);
  const [css, ...scripts] = await Promise.all(['content.css', 'config.js', 'i18n.js', 'content-utils.js']
    .map(file => readFile(join(extension, file), 'utf8')));
  const html = `<!doctype html><html lang="ja"><meta charset="utf-8"><base href="https://www.youtube.com/">
    <style>body{font:21px system-ui;margin:40px;color:#171717}main{display:grid;gap:24px;grid-template-columns:1fr 1fr}
    yt-lockup-view-model{display:block;padding:20px;border:1px solid #ddd;border-radius:10px}
    a.ytAttributedStringLink{color:#606060;text-decoration:none} ${css}</style>
    <h1>単独ライブの投稿者行</h1><p>架空の投稿者と視聴者数を使った検証。</p>
    <main>
      ${markup(subject.id, '単独ライブ', channel, subject.path, audience)}
      ${markup(control.id, '通常動画・対照', control.channel, control.path, control.audience)}
    </main><p id="notice" role="status"></p>
    ${scripts.map(code => `<script>${code}</script>`).join('')}
    <script>
      const storage = { blockedChannels: [], language: 'ja' };
      (window.chrome ||= {}).storage = { local: {
        get(keys, callback) { callback(storage); },
        set(values, callback) { Object.assign(storage, values); callback(); }
      }};
      const live = document.querySelector('#fixture-live');
      const original = live.querySelector('a');
      function render() {
        for (const item of document.querySelectorAll('yt-lockup-view-model')) {
          processVideoItem(item, { isLockup: true, parentSelectors: 'yt-lockup-view-model',
            blockedChannels: new Set(storage.blockedChannels), onBlock() {
              render();
              document.querySelector('#notice').textContent = 'ブロック対象: ' + storage.blockedChannels.at(-1);
            }
          });
        }
      }
      render();
      document.addEventListener('click', event => {
        if (event.target !== original) return;
        event.preventDefault();
        document.querySelector('#notice').textContent = 'リンク先: ' + original.href;
      });
    </script>`;
  await browser.navigate('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  const inspect = () => browser.evaluate(`JSON.stringify((() => ({
    nativeLink: original.getAttribute('href'),
    sameNode: document.querySelector('#fixture-live a') === original,
    generated: live.querySelectorAll('.ycb-collaboration-names, .ycb-original-byline').length,
    buttons: [...live.querySelectorAll('button.block-btn')].map(node => node.dataset.channelName),
    adjacent: original.previousElementSibling?.classList.contains('block-btn'),
    audience: live.querySelector('[role=text]').textContent,
    subjectVisible: Boolean(live.getClientRects().length),
    controlVisible: Boolean(document.querySelector('#fixture-control').getClientRects().length),
    notice: document.querySelector('#notice').textContent
  }))())`);
  async function click(selector) {
    const position = await browser.evaluate(`JSON.stringify((() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    })())`);
    await browser.click(position);
  }
  const before = await inspect();
  assert.equal(before.nativeLink, subject.path);
  assert(before.sameNode && before.adjacent);
  assert.deepEqual(before.buttons, [channel]);
  assert.equal(before.generated, 0);
  assert.equal(before.audience, audience);
  await browser.screenshot(join(output, 'before.png'));
  await click('#fixture-live a');
  const link = await inspect();
  assert.equal(link.notice, 'リンク先: ' + new URL(subject.path, 'https://www.youtube.com/').href);
  assert(link.subjectVisible);
  await browser.screenshot(join(output, 'link-target.png'));
  await click('#fixture-live button.block-btn');
  const after = await inspect();
  assert(!after.subjectVisible && after.controlVisible);
  assert(after.notice.includes(channel));
  await browser.screenshot(join(output, 'after.png'));
  await writeFile(join(output, 'results.json'), JSON.stringify({ mode: 'fixture', browserName, version: manifest.version, before, link, after }, null, 2) + '\n');
});
