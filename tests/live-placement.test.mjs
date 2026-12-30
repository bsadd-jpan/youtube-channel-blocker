import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { observeChromium, observeFirefox, wait } from './support/live-browser.mjs';

// Set YCB_LIVE=1 to collect evidence and YCB_EXPECT_FIXED=1 to require the intended placement.
// PLAYWRIGHT_BROWSERS_PATH can point at the installed browser binaries for an isolated test run.
const project = fileURLToPath(new URL('../', import.meta.url));
const origin = 'https://www.youtube.com';
const collaborationVideos = [
  ['Z4hVGCWH1Kc', 'MrBeast 2000000 People Get Clean Water For The First Time', ['MrBeast', 'Mark Rober']],
  ['KRhofr57Na8', 'Mark Rober Team Water', ['Mark Rober', 'MrBeast']],
];
const channelRoutes = ['/@BBCearth/videos', '/@AarzooKhurana/videos', '/@simon_dentremont/videos'];

function inspect(selector, authors) {
  const visible = element => Boolean(element?.getClientRects().length);
  return Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, 10).map(element => ({
    text: element.innerText.trim().split('\n').filter(Boolean).slice(0, 14),
    links: Array.from(element.querySelectorAll('a[href^="/@"],a[href^="/channel/"]')).filter(visible).map(link => link.innerText.trim()).filter(Boolean),
    buttons: Array.from(element.querySelectorAll('.block-btn')).filter(visible).map(button => ({
      title: button.title,
      previous: button.previousElementSibling?.innerText,
      next: button.nextElementSibling?.innerText,
    })),
    collaboration: Boolean(element.querySelector('yt-avatar-stack-view-model, yt-collaboration-avatar-stack-view-model')) ||
      Boolean(authors?.every(name => element.innerText.includes(name)) && /\band\s/i.test(element.innerText)),
  }));
}

test('live placement evidence from the packaged extension', { skip: process.env.YCB_LIVE !== '1', timeout: 180000 }, async t => {
  const sourceManifest = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'));
  const browser = process.env.YCB_BROWSER || (sourceManifest.background.service_worker ? 'chromium' : 'firefox');
  assert(['firefox', 'chromium'].includes(browser));
  const extension = join(project, 'dist', browser);
  const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, sourceManifest.version);
  const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, 'dist', 'verification', `v10-placement-${browser}`));
  const root = await mkdtemp(join(tmpdir(), 'ycb-placement-'));
  let observer;
  t.after(async () => {
    await observer?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  observer = await (browser === 'firefox' ? observeFirefox : observeChromium)(root, extension, manifest.version);
  await mkdir(output, { recursive: true });
  const observations = { browser, browserVersion: observer.version, extensionVersion: manifest.version, pages: [] };
  const collect = async (label, url, selector, clickIndex, authors) => {
    const result = { label, url };
    observations.pages.push(result);
    try {
      await observer.navigate(url);
      const expression = `JSON.stringify((${inspect})(${JSON.stringify(selector)}, ${JSON.stringify(authors)}))`;
      for (let attempt = 0; attempt < 12; attempt++) {
        await wait(500);
        result.cards = await observer.evaluate(expression);
        if (result.cards.length && attempt >= 5) break;
      }
      result.image = `${label}.png`;
      await observer.screenshot(join(output, result.image));
      if (Number.isInteger(clickIndex) && result.cards[0]?.buttons[clickIndex]) {
        const buttonPoint = (selector, buttonIndex) => {
          const card = document.querySelector(selector);
          card?.scrollIntoView({ block: 'center' });
          const buttons = [...card.querySelectorAll('.block-btn')].filter(button => button.getClientRects().length);
          const button = buttons[buttonIndex];
          const bounds = button.getBoundingClientRect();
          const x = Math.round(bounds.left + bounds.width / 2);
          const y = Math.round(bounds.top + bounds.height / 2);
          if (!button.contains(document.elementFromPoint(x, y))) throw new Error('The × button is not the visible pointer target');
          return { x, y };
        };
        const point = await observer.evaluate(`JSON.stringify((${buttonPoint})(${JSON.stringify(selector)}, ${clickIndex}))`);
        await observer.click(point);
        await wait(700);
        result.afterCards = await observer.evaluate(expression);
        result.notification = await observer.evaluate(`JSON.stringify(document.querySelector('#block-popup')?.innerText || '')`);
        result.afterImage = `${label}-after.png`;
        await observer.screenshot(join(output, result.afterImage));
        if (observer.list) result.stored = await observer.list();
      }
      t.diagnostic(`${label}: ${result.cards.length} visible elements`);
    } catch (error) {
      result.error = String(error);
    }
    await writeFile(join(output, 'observations.json'), JSON.stringify(observations, null, 2));
  };
  const searchCard = id => ['ytd-video-renderer', 'yt-lockup-view-model']
    .map(renderer => `${renderer}:has(a[href*="watch?v=${id}"])`).join(',');
  for (const [id, query, authors] of collaborationVideos) {
    const search = new URL('/results', origin);
    search.searchParams.set('search_query', query);
    await collect(`watch-${id}`, `${origin}/watch?v=${id}`, '#owner', undefined, authors);
    await collect(`search-${id}`, search.href, searchCard(id), undefined, authors);
  }
  for (const [index, [id, query, authors]] of collaborationVideos.entries()) {
    if (observer.reset) await observer.reset();
    else if (index > 0) {
      await observer.close();
      observer = undefined;
      const profileRoot = join(root, `case-${index}`);
      await mkdir(profileRoot);
      observer = await observeFirefox(profileRoot, extension);
    }
    const search = new URL('/results', origin);
    search.searchParams.set('search_query', query);
    await collect(`click-${id}`, search.href, searchCard(id), 1, authors);
  }
  for (const route of channelRoutes) {
    await collect(`channel-${route.split('/')[1].slice(1)}`, origin + route, 'yt-lockup-view-model');
  }
  assert(observations.pages.every(page => !page.error), 'some pages could not be captured; see observations.json');
  assert.equal(observations.pages.filter(page => /^(watch|search)-/.test(page.label) && page.cards.some(card => card.collaboration)).length,
    4, 'both videos must actually render the collaboration UI in search and on the watch page');
  for (const [id, , authors] of collaborationVideos) {
    const click = observations.pages.find(page => page.label === `click-${id}`);
    if (click?.afterImage) {
      if (click.stored) assert.deepEqual(click.stored, [authors[1]], 'only the clicked collaborator must be saved');
      else assert(click.notification?.includes(authors[1]), 'the notification must name the clicked collaborator');
      assert.deepEqual(click.afterCards, [], 'the selected collaboration card should be hidden');
    }
  }
  const statsPages = observations.pages.filter(page => page.label.startsWith('channel-'));
  for (const page of statsPages) {
    const statsCards = page.cards.filter(card => !card.links.length && card.text.some(line => /(?:ago|views|前|視聴)/i.test(line)));
    assert(statsCards.length >= 3, `${page.label}: expected at least three cards with views but without a byline`);
    assert(statsCards.every(card => !card.buttons.length), `${page.label}: unexpected × on statistics`);
  }
  if (process.env.YCB_EXPECT_FIXED === '1') {
    const failures = [];
    for (const [id, , authors] of collaborationVideos) {
      for (const surface of ['watch', 'search']) {
        const before = observations.pages.find(page => page.label === `${surface}-${id}`);
        const adjacent = before.cards[0].buttons.map(button => button.next?.trim());
        if (JSON.stringify(adjacent) !== JSON.stringify(authors)) failures.push(`${surface} ${id}: ${JSON.stringify(adjacent)}`);
      }
    }
    assert.deepEqual(failures, [], 'each × must be next to its own collaborator');
  }
});
