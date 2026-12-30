import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { observeChromium, observeFirefox, setYouTubeLocale, readLiveCorpus, wait } from './support/live-browser.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'));
const catalog = await readLiveCorpus(project);
const browser = manifest.background.service_worker ? 'chromium' : 'firefox';
const observe = browser === 'firefox' ? observeFirefox : observeChromium;
const origin = 'https://www.youtube.com';
const locale = process.env.YCB_LOCALE || 'en';
const everyAuthor = process.env.YCB_ALL_AUTHORS === '1';
const surfaces = (process.env.YCB_COLLAB_SURFACES || 'search,watch,channel').split(',');
const allCards = 'ytd-video-renderer, yt-lockup-view-model, ytd-grid-video-renderer';
const owners = '#owner';
const dialog = 'yt-dialog-view-model yt-list-item-view-model, .ycb-collaboration-roster .ycb-collaboration-author';
const videoAnchors = ['a#video-title', 'a#video-title-link', 'a#thumbnail',
  'a.ytLockupViewModelContentImage', 'a.ytLockupMetadataViewModelTitle',
  'a.yt-lockup-view-model-wiz__content-image', 'a.yt-lockup-metadata-view-model-wiz__title'];
const clean = value => value?.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim();

function browserState(selector, cardSelector, expectedId, anchors) {
  const visible = node => Boolean(node?.getClientRects().length);
  const title = '.ytListItemViewModelTitle, .yt-list-item-view-model__title';
  function authorName(node) {
    const label = node?.querySelector(title) || node?.closest(title) || node;
    const copy = label?.cloneNode(true);
    copy?.querySelectorAll('button.block-btn').forEach(button => button.remove());
    return copy?.textContent.trim();
  }
  const buttonList = nodes => [...nodes].filter(visible).map(button => ({
    target: button.dataset.channelName,
    adjacent: authorName(button.nextElementSibling),
  }));
  const matching = [...document.querySelectorAll(selector)];
  function cardHasVisibleVideo(card) {
    return [...card.querySelectorAll(anchors)].some(link =>
      visible(link) && link.href && new URL(link.href).searchParams.get('v') === expectedId);
  }
  const item = matching.find(node => visible(node) && (selector === '#owner' || cardHasVisibleVideo(node)));
  const launchers = ['.ycb-collaboration-name', '#attributed-channel-name a[role="button"]',
    '.ytContentMetadataViewModelMetadataText button', '.ytContentMetadataViewModelMetadataText [role="button"]',
    'yt-avatar-stack-view-model', 'yt-collaboration-avatar-stack-view-model'];
  const nativeLauncher = launchers.find(css => [...(item?.querySelectorAll(css) || [])]
    .some(element => visible(element) && !element.matches('.block-btn')));
  const nativeRows = [...document.querySelectorAll('yt-dialog-view-model yt-list-item-view-model, .ycb-collaboration-roster .ycb-collaboration-author')].filter(visible);
  const controls = [...document.querySelectorAll(cardSelector)].filter(visible).map(card => {
    const video = [...card.querySelectorAll(anchors)].find(link => visible(link) && link.href.includes('watch?v='));
    return video?.href ? new URL(video.href).searchParams.get('v') : null;
  });
  return {
    locale: window.ytcfg?.get('HL'),
    title: document.title,
    targetPresent: matching.length > 0,
    targetVisible: Boolean(item),
    byline: item?.querySelector('.ycb-collaboration-names, #attributed-channel-name, yt-content-metadata-view-model')?.innerText.trim(),
    buttons: buttonList(item?.querySelectorAll('button.block-btn') || []),
    nativeLauncher,
    nativeAuthors: nativeRows.map(row => authorName(row.querySelector('a[href]'))).filter(Boolean),
    nativePaths: nativeRows.map(row => row.querySelector('a[href]')?.getAttribute('href')).filter(Boolean),
    nativeButtons: buttonList(nativeRows.flatMap(row => [...row.querySelectorAll('button.block-btn')])),
    controls: [...new Set(controls.filter(id => id && id !== expectedId))],
    notice: document.querySelector('#block-popup')?.innerText || '',
  };
}

function visiblePoint(scope, button, name) {
  const target = Array.from(document.querySelectorAll(scope)).filter(node => node.getClientRects().length)
    .flatMap(node => [...node.querySelectorAll(button)])
    .find(element => element.getClientRects().length && (!name || element.dataset.channelName === name));
  if (!target) throw new Error(`No visible ${button} for ${name || scope}`);
  target.scrollIntoView({ block: 'center', behavior: 'instant' });
  const box = target.getBoundingClientRect();
  const x = Math.round(box.left + box.width / 2);
  const y = Math.round(box.top + box.height / 2);
  if (!target.contains(document.elementFromPoint(x, y))) throw new Error(`Pointer is obstructed for ${name || scope}`);
  return { x, y };
}

function selectors(id) {
  const links = videoAnchors.map(anchor => `${anchor}[href*="watch?v=${id}"]`).join(', ');
  return allCards.split(', ').map(tag => `${tag}:has(${links})`).join(', ');
}

function distinctCases(seed) {
  const rows = [...catalog];
  for (let index = rows.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const other = seed % (index + 1);
    [rows[index], rows[other]] = [rows[other], rows[index]];
  }
  assert(rows.length >= 10);
  assert.equal(new Set(rows.map(row => row.authors.map(author => author.path).sort().join('|'))).size, rows.length);
  return rows;
}

test('collaboration corpus: ten independent author groups', { skip: process.env.YCB_LIVE !== '1', timeout: 840000 }, async t => {
  const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, 'dist', 'verification', `v11-corpus-${browser}-${locale}`));
  const [part, total] = (process.env.YCB_COLLAB_SHARD || '1/1').split('/').map(Number);
  const seed = Number(process.env.YCB_SAMPLE_SEED || '2183363759');
  assert(['ja', 'en'].includes(locale));
  assert(Number.isInteger(part) && Number.isInteger(total) && part >= 1 && part <= total);
  const requestedIds = process.env.YCB_COLLAB_IDS?.split(',');
  const rows = distinctCases(seed)
    .filter(({ id }) => !requestedIds || requestedIds.includes(id))
    .filter((_, index) => index % total === part - 1);
  const root = await mkdtemp(join(tmpdir(), 'ycb-corpus-'));
  await mkdir(output, { recursive: true });
  let page;
  t.after(async () => {
    try { await page?.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  page = await observe(root, project, manifest.version);
  await page.navigate(`${origin}/watch?v=Z4hVGCWH1Kc`);
  await setYouTubeLocale(page, locale);
  const read = (selector, id) => page.evaluate(`JSON.stringify((${browserState})(${JSON.stringify(selector)}, ${JSON.stringify(allCards)}, ${JSON.stringify(id)}, ${JSON.stringify(videoAnchors.join(', '))}))`);
  async function point(scope, target, name) {
    let lastError;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await page.evaluate(`JSON.stringify((${visiblePoint})(${JSON.stringify(scope)}, ${JSON.stringify(target)}, ${JSON.stringify(name)}))`);
      } catch (error) {
        lastError = error;
        await wait(250);
      }
    }
    throw lastError;
  }
  async function poll(select, id, accept) {
    let value;
    for (let attempt = 0; attempt < 20; attempt++) {
      value = await read(select, id);
      if (accept(value)) break;
      await wait(300);
    }
    return value;
  }
  async function openWithLocale(url, select, id) {
    let state;
    for (let attempt = 0; attempt < 3; attempt++) {
      await setYouTubeLocale(page, locale);
      const target = new URL(url);
      target.searchParams.set('hl', locale);
      target.searchParams.set('ycb_case', String(attempt));
      await page.navigate(target.href);
      state = await poll(select, id, item => item.buttons.length && item.locale === locale);
      if (state.locale === locale) break;
    }
    return state;
  }
  async function findOnUploads(select, id, state) {
    const steps = Number(process.env.YCB_CHANNEL_SCROLL_STEPS || '0');
    for (let i = 0; i < steps && !state.targetVisible; i++) {
      await page.evaluate('JSON.stringify((window.scrollTo(0, document.documentElement.scrollHeight), true))');
      await wait(1000);
      state = await read(select, id);
    }
    if (state.targetVisible && !state.buttons.length) {
      await page.evaluate(`JSON.stringify((() => { document.querySelector(${JSON.stringify(select)})?.scrollIntoView({block:'center'}); return true; })())`);
      state = await poll(select, id, item => item.targetVisible && item.buttons.length > 0);
    }
    return state;
  }
  const records = [];
  for (const sample of rows) {
    const search = new URL('/results', origin);
    search.searchParams.set('search_query', sample.query);
    const watch = new URL(`/watch?v=${sample.id}`, origin);
    const channel = `${origin}${sample.authors[0].path}/videos`;
    const channelSearch = new URL(`${sample.authors[0].path}/search`, origin);
    channelSearch.searchParams.set('query', sample.title);
    const card = selectors(sample.id);
    const expected = sample.authors.map(author => clean(author.name));
    for (const surface of surfaces) {
      const result = { browser, locale, surface, version: manifest.version, id: sample.id, subjects: expected, status: 'failed' };
      records.push(result);
      try {
        await page.reset();
        const selector = surface === 'watch' ? owners : card;
        result.url = surface === 'watch' ? watch.href : surface === 'search' ? search.href : channel;
        let state = await openWithLocale(result.url, selector, sample.id);
        if (surface === 'channel' && !state.targetVisible) {
          state = await findOnUploads(selector, sample.id, state);
        }
        if (surface === 'channel' && !state.targetVisible) {
          result.channelListing = 'video not in the loaded uploads list';
          result.url = channelSearch.href;
          state = await openWithLocale(result.url, selector, sample.id);
        }
        if (surface === 'search' && !state.targetVisible) {
          result.initialSearch = result.url;
          for (const query of [sample.id, sample.title]) {
            const exact = new URL('/results', origin);
            exact.searchParams.set('search_query', query);
            result.url = exact.href;
            state = await openWithLocale(result.url, selector, sample.id);
            if (state.targetVisible) break;
          }
        }
        if (state.targetVisible && !state.buttons.length) {
          await page.evaluate(`JSON.stringify((() => {
            const card = [...document.querySelectorAll(${JSON.stringify(selector)})]
              .find(element => element.getClientRects().length);
            card?.scrollIntoView({ block: 'center', behavior: 'instant' });
            return Boolean(card);
          })())`);
          state = await poll(selector, sample.id, item => item.targetVisible && item.buttons.length > 0);
        }
        result.beforeState = state;
        if (state.locale !== locale) throw new Error(`requested ${locale}, rendered ${state.locale}`);
        assert(state.targetVisible, 'collaboration video was not rendered on this surface');
        assert(state.buttons.length > 0, 'no visible × for the displayed authors');
        for (const button of state.buttons) {
          assert(expected.some(name => clean(button.target) === name || (locale === 'ja' && clean(button.target).startsWith(`${name} `))), `wrong block identity: ${button.target}`);
          assert.equal(clean(button.adjacent), clean(button.target), '× must be beside its own name');
        }
        const imageStem = `${sample.id}-${surface}`;
        result.before = `${imageStem}-before.png`;
        await page.screenshot(join(output, result.before));
        if (everyAuthor) {
          result.actions = [];
          async function pickFrom(current, index) {
            if (current.buttons.length < expected.length && current.nativeLauncher) {
              await page.click(await point(selector, current.nativeLauncher + ':not(.block-btn)'));
              const expanded = await poll(selector, sample.id, item => item.nativeButtons.length === expected.length);
              result.expanded = { names: expanded.nativeAuthors, paths: expanded.nativePaths, buttons: expanded.nativeButtons };
              const knownPaths = sample.authors.map(author => author.path);
              const byName = expected.every(canonical => expanded.nativeAuthors.some(name =>
                clean(name) === canonical || (locale === 'ja' && clean(name).startsWith(canonical + ' '))));
              const byPath = knownPaths.every(path => expanded.nativePaths.includes(path));
              assert.equal(new Set(expanded.nativeAuthors).size, expected.length);
              assert.equal(expanded.nativeAuthors.length, expected.length);
              assert(byName || byPath, 'the expanded authors must match independent video identities');
              assert.deepEqual(expanded.nativeButtons.map(b => clean(b.target)), expanded.nativeAuthors.map(clean));
              assert(expanded.nativeButtons.every(b => clean(b.target) === clean(b.adjacent)));
              await page.screenshot(join(output, `${imageStem}-${index + 1}-expanded.png`));
              return { scope: dialog, names: expanded.nativeAuthors.map(clean) };
            }
            return { scope: selector, names: current.buttons.map(button => clean(button.target)) };
          }
          const first = await pickFrom(state, 0);
          for (const [index, author] of first.names.entries()) {
            const action = { author, status: 'failed' };
            result.actions.push(action);
            const current = index === 0 ? first : await (async () => {
              await page.reset();
              const reloaded = await openWithLocale(result.url, selector, sample.id);
              return pickFrom(surface === 'channel' ? await findOnUploads(selector, sample.id, reloaded) : reloaded, index);
            })();
            assert(current.names.includes(author), `the reloaded row is missing ${author}`);
            await point(current.scope, 'button.block-btn', author);
            action.before = `${imageStem}-${index + 1}-before.png`;
            await page.screenshot(join(output, action.before));
            await page.click(await point(current.scope, 'button.block-btn', author));
            let after = await poll(selector, sample.id, item =>
              item.notice.includes(author) && (surface === 'watch' || !item.targetVisible));
            action.notification = after.notice;
            action.after = `${imageStem}-${index + 1}-after.png`;
            await page.screenshot(join(output, action.after));
            assert(after.notice.includes(author), 'the notification identifies the clicked channel');
            if (page.list) {
              action.saved = (await page.list()).map(clean);
              assert.deepEqual(action.saved, [author]);
            }
            if (surface === 'watch') {
              assert(after.targetVisible, 'the watch page stays visible');
              for (const query of [sample.title, sample.id, sample.query].filter(Boolean)) {
                const exact = new URL('/results', origin);
                exact.searchParams.set('search_query', query);
                await page.navigate(exact.href);
                after = await poll(card, sample.id, item => item.targetPresent && !item.targetVisible && item.controls.length > 0);
                action.deliveredAt = exact.href;
                if (after.targetPresent && !after.targetVisible && after.controls.length > 0) {
                  action.delivery = `${imageStem}-${index + 1}-delivery.png`;
                  await page.screenshot(join(output, action.delivery));
                  break;
                }
              }
            }
            action.targetHidden = !after.targetVisible;
            action.control = after.controls.find(id => surface === 'watch' || state.controls.includes(id));
            assert(action.targetHidden && after.targetPresent, 'the delivered video must be hidden');
            assert(action.control, 'a control card remains visible');
            action.status = 'passed';
          }
          assert.equal(new Set(first.names).size, expected.length, 'each independently verified author needs a ×');
          result.status = 'passed';
          continue;
        }
        let clicked = clean(state.buttons.at(-1).target);
        let clickScope = selector;
        if (surface === 'watch' && state.nativeLauncher) {
          await page.click(await point(selector, state.nativeLauncher));
          const expanded = await poll(selector, sample.id, item => item.nativeButtons.length >= expected.length);
          result.expanded = expanded.nativeButtons;
          assert.deepEqual(expanded.nativePaths, sample.authors.map(author => author.path), 'the native dialog must list all independently verified collaborator channels');
          assert.deepEqual(expanded.nativeButtons.map(button => clean(button.target)), expanded.nativeAuthors.map(clean), 'every expanded collaborator gets a × beside its displayed name');
          clicked = clean(expanded.nativeAuthors.at(-1));
          clickScope = dialog;
          await page.screenshot(join(output, `${imageStem}-expanded.png`));
        }
        result.clicked = clicked;
        await page.click(await point(clickScope, 'button.block-btn', clicked));
        const after = await poll(selector, sample.id, item => item.notice.includes(clicked) && (surface === 'watch' || !item.targetVisible));
        result.afterState = after;
        assert(after.notice.includes(clicked), 'block notification must name the clicked author');
        if (page.list) {
          result.saved = (await page.list()).map(clean);
          assert.deepEqual(result.saved, [clicked]);
        }
        result.after = `${imageStem}-after.png`;
        await page.screenshot(join(output, result.after));
        assert.equal(after.targetVisible, surface === 'watch', 'listing hides the target; the current watch page stays visible');
        if (surface !== 'search' || !page.list) {
          await page.navigate(surface === 'search' ? result.url : search.href);
          let persisted = await poll(card, sample.id, item => item.targetPresent && !item.targetVisible && item.controls.length > 0);
          if (!persisted.targetPresent) {
            const exact = new URL('/results', origin);
            exact.searchParams.set('search_query', sample.id);
            await page.navigate(exact.href);
            persisted = await poll(card, sample.id, item => item.targetPresent && !item.targetVisible && item.controls.length > 0);
          }
          let persistenceSurface = 'global search';
          if (!persisted.targetPresent) {
            await page.navigate(channelSearch.href);
            persisted = await poll(card, sample.id, item => item.targetPresent && !item.targetVisible && item.controls.length > 0);
            persistenceSurface = 'channel search';
          }
          result.persistence = { surface: persistenceSurface, targetPresent: persisted.targetPresent, targetVisible: persisted.targetVisible, controls: persisted.controls.slice(0, 3) };
          assert(persisted.targetPresent, 'the video must be delivered to verify persistence');
          assert(!persisted.targetVisible, 'the delivered card must be hidden after navigation');
          assert(persisted.controls.length, 'an unblocked card must still be visible');
        } else {
          assert(state.controls.some(id => after.controls.includes(id)), 'an unblocked card must remain visible');
        }
        result.status = 'passed';
      } catch (error) {
        result.error = String(error).split('\n')[0];
        if (error.actual !== undefined) result.actual = error.actual;
        if (error.expected !== undefined) result.expected = error.expected;
        try {
          result.failureImage = `${sample.id}-${surface}-failure.png`;
          await page.screenshot(join(output, result.failureImage));
        } catch { /* The observation still contains the original failure. */ }
      } finally {
        t.diagnostic(`${sample.id} ${surface}: ${result.status}${result.error ? ` ${result.error}` : ''}`);
        await writeFile(join(output, `results-${part}-of-${total}.json`), JSON.stringify({ browser, locale, seed, catalogSize: catalog.length, records }, null, 2));
      }
    }
  }
  assert.deepEqual(records.filter(row => row.status !== 'passed').map(row => `${row.id}/${row.surface}`), []);
});
