import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { observeChromium, observeFirefox, readLiveCorpus, setYouTubeLocale, wait } from './support/live-browser.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const catalog = JSON.parse(await readFile(new URL('./support/youtube-languages.json', import.meta.url), 'utf8'));
const version = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'));
const browser = version.background.service_worker ? 'chromium' : 'firefox';
const observe = browser === 'firefox' ? observeFirefox : observeChromium;
const languageVideo = 'Z4hVGCWH1Kc';
const localizedNames = new Set(['ar', 'ja', 'ko', 'ta', 'th', 'zh-CN', 'zh-TW', 'zh-HK']);

function readWatch() {
  const watch = location.pathname === '/watch';
  const result = watch ? null : [...document.querySelectorAll('yt-lockup-view-model, ytd-video-renderer')]
    .find(card => card.querySelector('a[href*="Z4hVGCWH1Kc"]') && card.getClientRects().length);
  const owner = watch ? document.querySelector('ytd-watch-metadata #owner, #owner') : result;
  const controls = Array.from(owner?.querySelectorAll('.block-btn') || []).filter(button => button.getClientRects().length);
  const statistics = watch ? document.querySelector('#info-container, #info-text') :
    result?.querySelector('#metadata-line, .ytContentMetadataViewModelMetadataText[aria-label], [aria-label*="views"]');
  return {
    language: document.documentElement.lang,
    locale: window.ytcfg?.get('HL'),
    targetFound: Boolean(owner),
    authors: controls.map(button => button.dataset.channelName),
    adjacent: controls.map(button => button.nextElementSibling?.textContent.trim()),
    statistics: statistics?.innerText.trim().slice(0, 180) || '',
    statisticsButtons: statistics?.querySelectorAll('.block-btn').length || 0,
  };
}

function nativeAuthors() {
  return [...document.querySelectorAll('yt-dialog-view-model yt-list-item-view-model')]
    .filter(row => row.getClientRects().length)
    .map(row => row.querySelector('a[href]')?.textContent.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim())
    .filter(Boolean);
}

function launcherPoint() {
  const result = [...document.querySelectorAll('yt-lockup-view-model, ytd-video-renderer')]
    .find(card => card.querySelector('a[href*="watch?v=Z4hVGCWH1Kc"]') && card.getClientRects().length);
  const launcher = (document.querySelector('#owner') || result)?.querySelector('.ycb-collaboration-name');
  if (!launcher) throw new Error('Native collaborator launcher is missing');
  launcher.scrollIntoView({ block: 'center', behavior: 'instant' });
  const rect = launcher.getBoundingClientRect();
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  return launcher.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
}

const canonical = code => Intl.getCanonicalLocales(code)[0];

test('live YouTube display language coverage', { skip: process.env.YCB_LIVE !== '1', timeout: 600000 }, async t => {
  const [index, shards] = (process.env.YCB_LANGUAGE_SHARD || '1/1').split('/').map(Number);
  assert(Number.isInteger(index) && Number.isInteger(shards) && index >= 1 && index <= shards);
  assert.equal(new Set(catalog.map(({ code }) => code)).size, catalog.length);
  const filter = process.env.YCB_LANGUAGE_CODES?.split(',');
  const languages = catalog.filter(({ code }) => !filter || filter.includes(code)).filter((_, position) => position % shards === index - 1);
  const example = (await readLiveCorpus(project)).find(video => video.id === languageVideo);
  assert(example?.authors.length, 'language test requires its author sample in the local collaboration data');
  const standardAuthors = example.authors.map(({ name }) => name);
  const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, 'dist', 'verification', `v11-languages-${browser}`));
  await mkdir(output, { recursive: true });
  const temp = await mkdtemp(join(tmpdir(), 'ycb-languages-'));
  let context;
  t.after(async () => {
    try { await context?.close(); }
    finally { await rm(temp, { recursive: true, force: true, maxRetries: 5 }); }
  });
  context = await observe(temp, project, version.version);
  await context.navigate('https://www.youtube.com/watch?v=Z4hVGCWH1Kc');
  const results = [];
  for (const { code, label } of languages) {
    const surface = process.env.YCB_LANGUAGE_SURFACE === 'search' && !localizedNames.has(code) ? 'search' : 'watch';
    const href = surface === 'search' ? 'https://www.youtube.com/results?search_query=MrBeast+2000000+People+Get+Clean+Water+For+The+First+Time' :
      'https://www.youtube.com/watch?v=Z4hVGCWH1Kc';
    const url = `${href}&hl=${encodeURIComponent(code)}`;
    const result = { code, label, url, surface };
    results.push(result);
    try {
      for (let load = 0; load < 3; load++) {
        await setYouTubeLocale(context, code);
        await context.navigate(`${url}&ycb_locale_attempt=${load}`);
        for (let attempt = 0; attempt < 20; attempt++) {
          result.observed = await context.evaluate(`JSON.stringify((${readWatch})())`);
          if (result.observed.authors.length && result.observed.statistics) break;
          await wait(250);
        }
        if (result.observed.locale && canonical(result.observed.locale) === canonical(code) &&
            result.observed.authors.length && result.observed.statistics) break;
      }
      const { language, locale, authors, adjacent, statistics, statisticsButtons } = result.observed;
      if (!locale || canonical(locale) !== canonical(code)) throw new Error(`requested ${code}, rendered ${locale || language}`);
      let expected = standardAuthors;
      if (localizedNames.has(code)) {
        let point;
        for (let attempt = 0; attempt < 12 && !point; attempt++) {
          point = await context.evaluate(`JSON.stringify((${launcherPoint})())`);
          if (!point) await wait(250);
        }
        assert(point, 'localized collaborator launcher must be clickable');
        await context.click(point);
        for (let attempt = 0; attempt < 16; attempt++) {
          result.nativeAuthors = await context.evaluate(`JSON.stringify((${nativeAuthors})())`);
          if (result.nativeAuthors.length === 2) break;
          await wait(250);
        }
        assert.equal(result.nativeAuthors?.length, 2, 'localized native collaborator list must be visible');
        expected = result.nativeAuthors;
        await context.escape();
      }
      assert.deepEqual(authors, expected);
      assert.deepEqual(adjacent, expected);
      assert(statistics, 'view-count region did not load');
      assert.equal(statisticsButtons, 0);
      result.status = 'passed';
    } catch (error) {
      result.status = 'failed';
      result.error = String(error);
    }
    if (result.status !== 'passed' || ['ja', 'en', 'ar', 'zh-CN', 'fr', 'ko'].includes(code)) {
      try { await context.screenshot(join(output, `${code}.png`)); }
      catch (error) { result.screenshotError = String(error); }
    }
    await writeFile(join(output, `results-${index}-of-${shards}.json`), JSON.stringify({ browser, version: version.version, results }, null, 2));
    t.diagnostic(`${code}: ${result.status}${result.error ? ` (${result.error.split('\n')[0]})` : ''}`);
  }
  assert.deepEqual(results.filter(record => record.status !== 'passed').map(record => record.code), []);
});
