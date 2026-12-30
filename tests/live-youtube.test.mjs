import assert from 'node:assert/strict';
import { blockVideoStreams } from './support/live-browser.mjs';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { stageExtension } from '../scripts/build-extension.mjs';

// Run with YCB_LIVE=1 after `npx playwright install chromium`.
// Repeat a sample with YCB_LIVE_SEED=<printed seed>. Use YCB_LIVE_REQUIRE_AUTH=1
// to require the history and subscription fixtures, with an isolated test account
// and YCB_LIVE_SIGN_IN=1 for manual sign-in in the temporary browser profile.
// Set YCB_SCREENSHOTS_DIR to retain before/after and account-gated screen evidence.
// YCB_LIVE_WARM_HOME=1 watches a few seconds from each sampled video before Home.
const youtube = 'https://www.youtube.com';
const timeout = 20_000;
const sampleSize = 3;
const queryPool = [
  'woodworking joinery techniques', 'bird watching field guide',
  'watercolor landscape tutorial', 'sourdough bread scoring',
  'jazz piano voicings', 'wildlife photography tips',
  'space telescope images', 'urban gardening', 'origami folding',
];

const ownerLinks = 'a[href^="/@"], a[href^="/channel/"], a[href^="/c/"], a[href^="/user/"]';
const videoLinks = 'a[href^="/watch?v="]';
const recommendations = '#secondary yt-lockup-view-model, #secondary ytd-compact-video-renderer, #related yt-lockup-view-model, #related ytd-compact-video-renderer';
const videoOwner = 'ytd-watch-metadata ytd-video-owner-renderer, #owner ytd-video-owner-renderer';
const videoCards = {
  cards: 'ytd-video-renderer, yt-lockup-view-model',
  owner: `${ownerLinks}, #channel-name #text, ytd-channel-name #text`,
  key: videoLinks,
  button: 'button.block-btn',
};
const channelCards = {
  cards: 'ytd-channel-renderer',
  owner: 'ytd-channel-name #text, #channel-name #text, #channel-title',
  key: ownerLinks,
  button: 'button.block-btn',
};
const comments = {
  cards: 'ytd-comment-thread-renderer',
  owner: '#author-text span, #author-text',
  key: 'a#author-text[href]',
  button: 'button.block-user-btn',
};
const replies = {
  ...comments,
  cards: 'ytd-comment-replies-renderer ytd-comment-view-model',
  owner: '#author-comment-badge a[href], ytd-author-comment-badge-renderer a[href], #author-text span, a#author-text',
  key: 'a#author-text[href], #author-comment-badge a[href], ytd-author-comment-badge-renderer a[href]',
};

function searchUrl(query, channelsOnly = false) {
  const url = new URL('/results', youtube);
  url.searchParams.set('search_query', query);
  if (channelsOnly) url.searchParams.set('sp', 'EgIQAg==');
  return url.href;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function shuffled(values, random) {
  const copy = [...values];
  for (let i = copy.length - 1; i > 0; i--) {
    const index = Math.floor(random() * (i + 1));
    [copy[i], copy[index]] = [copy[index], copy[i]];
  }
  return copy;
}

async function openYouTube(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  assert(response?.ok(), `YouTube HTTP ${response?.status() ?? 'no response'}: ${url}`);
  assert.equal(new URL(page.url()).hostname, 'www.youtube.com', `YouTube redirected away: ${page.url()}`);
  await page.locator('ytd-app').waitFor({ state: 'attached', timeout });
}

async function captureSignedOut(page, path, label, capture) {
  await page.goto(`${youtube}${path}`, { waitUntil: 'domcontentloaded', timeout });
  const heading = page.locator('ytd-page-manager').getByText(/sign in|keep track of what you watch|don.t miss new videos/i).first();
  await heading.waitFor({ state: 'visible', timeout });
  await capture(page, label);
}

async function warmHome(page, samples, t) {
  let played = 0;
  for (const sample of samples.slice(0, sampleSize)) {
    try {
      await openYouTube(page, new URL(sample.href, youtube).href);
      const video = page.locator('video.html5-main-video').first();
      await video.waitFor({ state: 'visible', timeout: 10_000 });
      await video.evaluate(async element => {
        element.muted = true;
        await element.play();
      });
      await page.waitForFunction(() => {
        const player = document.querySelector('#movie_player');
        const video = player?.querySelector('video.html5-main-video');
        return video?.currentTime >= 4 && !player.classList.contains('ad-showing');
      }, undefined, { timeout: 12_000 });
      played++;
      t.diagnostic(`Home warm-up played ${sample.name} for at least four seconds`);
    } catch (error) {
      t.diagnostic(`Home warm-up could not play ${sample.name}: ${error.message.split('\n')[0]}`);
    }
  }
  t.diagnostic(`Home warm-up completed ${played}/${sampleSize} videos`);
}

async function readCards(page, spec) {
  return page.locator(spec.cards).evaluateAll((cards, { owner, key }) => cards.flatMap(card => {
    if (!card.getClientRects().length || card.querySelector('yt-collection-thumbnail-view-model')) return [];
    const link = card.querySelector(key);
    const explicitOwner = owner.split(',').flatMap(selector => Array.from(card.querySelectorAll(selector.trim())))
      .find(element => element.textContent.trim() && element.getClientRects().length);
    // Related videos can render a non-linked channel in their first metadata row.
    const metadataOwner = card.querySelector([
      '.ytContentMetadataViewModelMetadataRow:first-child .ytContentMetadataViewModelMetadataText',
      '.yt-content-metadata-view-model__metadata-row:first-child .yt-content-metadata-view-model__metadata-text',
      '.yt-content-metadata-view-model-wiz__metadata-row:first-child .yt-content-metadata-view-model-wiz__metadata-text',
      'yt-content-metadata-view-model [class*="metadata-row"]:first-child [class*="metadata-text"]',
    ].join(', '));
    const author = explicitOwner || metadataOwner;
    const nameElement = author?.cloneNode(true);
    const buttons = nameElement?.querySelectorAll('button.block-btn, button.block-user-btn');
    buttons?.forEach(button => button.remove());
    const rawName = (buttons?.length ? nameElement.textContent : author?.innerText || nameElement?.textContent)?.trim();
    const href = link?.getAttribute('href');
    if (!rawName || !href || /^\d/.test(rawName) && /views|回視聴/i.test(rawName)) return [];
    const authorLink = author.closest('a[href]') ?? author.querySelector('a[href]');
    const badge = Boolean(author.closest('#author-comment-badge, ytd-author-comment-badge-renderer') || author.classList.contains('channel-owner'));
    return [{ name: rawName, href, channel: authorLink?.getAttribute('href') ?? null, renderer: card.localName, badge }];
  }), spec);
}

async function readStatsOnlyCards(page) {
  const cards = page.locator('yt-lockup-view-model');
  await cards.first().waitFor({ state: 'attached', timeout });
  return cards.evaluateAll((items, { links, watchLinks }) => items.flatMap((item, index) => {
    const metadata = item.querySelector('yt-content-metadata-view-model, yt-content-metadata-view-model-wiz');
    if (!metadata || !item.getClientRects().length || metadata.querySelector(links)) return [];
    const stats = metadata.innerText?.trim();
    const lines = stats?.replaceAll('×', '').split(/\n|[·•]/).map(line => line.trim()).filter(Boolean);
    const statistics = /^(?:[▶▷]?\s*\d[\d.,\s]*[kmb万億]?\s*(?:views?|回視聴)?|\d+(?:[dhmyw]|\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?))\s+ago|\d+\s*(?:日|時間|週間|か月|年)前|CC|4K|HD)$/i;
    if (!lines?.length || !lines.some(line => /\d/.test(line)) || !lines.every(line => statistics.test(line))) return [];
    const href = item.querySelector(watchLinks)?.getAttribute('href');
    if (!href) return [];
    const sampleId = String(index);
    item.setAttribute('data-ycb-test-stats-sample', sampleId);
    return [{ href, stats, sampleId }];
  }), { links: ownerLinks, watchLinks: videoLinks });
}

async function sampleCards(page, spec, random, count) {
  const deadline = Date.now() + timeout;
  let unique = [];
  do {
    const cards = await readCards(page, spec);
    unique = [...new Map(cards.map(card => [card.name, card])).values()];
    if (unique.length >= count) return shuffled(unique, random).slice(0, count);
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  assert.fail(`${page.url()}: expected ${count} distinct creators, found ${unique.length} (${unique.map(card => card.name).join(', ')})`);
}

function cardLinkSelector(href) {
  const url = new URL(href, youtube);
  const videoId = url.pathname === '/watch' && url.searchParams.get('v');
  if (!videoId) return `a[href=${JSON.stringify(href)}]`;
  const watch = `/watch?v=${videoId}`;
  return `a[href=${JSON.stringify(watch)}], a[href^=${JSON.stringify(`${watch}&`)}]`;
}

function locateCards(page, spec, card) {
  return page.locator(spec.cards).filter({ has: page.locator(cardLinkSelector(card.href)) });
}

function locateCard(page, spec, card) {
  return locateCards(page, spec, card).first();
}

async function describeCard(card, spec) {
  return card.evaluate((element, { selectedOwner, links }) => ({
    tag: element.localName,
    selectedName: element.dataset.blockChannelName ?? null,
    nestedLockups: Array.from(element.querySelectorAll('yt-lockup-view-model'))
      .map(node => ({ visible: !!node.getClientRects().length, metadata: !!node.querySelector('yt-content-metadata-view-model, yt-content-metadata-view-model-wiz') })),
    collections: Array.from(element.querySelectorAll('yt-collection-thumbnail-view-model'))
      .map(node => ({ visible: !!node.getClientRects().length })),
    metadata: Array.from(element.querySelectorAll('yt-content-metadata-view-model, ytd-channel-name, [class*="metadata-row"]'))
      .slice(0, 5).map(node => [node.localName, node.className]),
    owners: Array.from(element.querySelectorAll(`${selectedOwner}, ${links}`))
      .filter(node => node.textContent.trim()).slice(0, 5).map(node => {
        const ancestors = [];
        for (let parent = node; parent && parent !== element && ancestors.length < 6; parent = parent.parentElement) {
          ancestors.push([parent.localName, parent.id, String(parent.className), !!parent.getClientRects().length]);
        }
        return { text: node.textContent.trim().slice(0, 100), href: node.getAttribute('href'), ancestors };
      }),
    buttons: element.querySelectorAll('button.block-btn, button.block-user-btn').length,
    display: getComputedStyle(element).display,
  }), { selectedOwner: spec.owner, links: ownerLinks }, { timeout: 2000 }).catch(() => null);
}

async function assertButton(card, spec, name) {
  const button = card.locator(spec.button).first();
  try {
    await button.waitFor({ state: 'visible', timeout });
  } catch (error) {
    throw new Error(`${name}: visible × missing; render=${JSON.stringify(await describeCard(card, spec))}`, { cause: error });
  }
  assert.equal(await button.textContent(), '×', name);
  const placed = await button.evaluate((element, ownerSelector) => {
    if (element.closest('ytd-thumbnail, yt-thumbnail-view-model')) return false;
    const vicinity = element.closest([
      '#channel-info', '#channel-name', 'ytd-channel-name', '#channel-title',
      'yt-content-metadata-view-model', '#author-text', 'ytd-video-owner-renderer',
      'yt-page-header-view-model', '#page-header', 'yt-dynamic-text-view-model',
    ].join(', '));
    return Boolean(vicinity || element.parentElement?.querySelector(ownerSelector));
  }, spec.owner);
  assert(placed, `${name}: × is outside the owner metadata`);
  return button;
}

async function clearLists(worker) {
  await worker.evaluate(() => chrome.storage.local.clear());
}

async function assertStored(worker, key, names) {
  const expected = [...names].sort();
  const deadline = Date.now() + timeout;
  let actual;
  do {
    const stored = await worker.evaluate(field => chrome.storage.local.get(field), key);
    actual = [...(stored[key] ?? [])].sort();
    if (JSON.stringify(actual) === JSON.stringify(expected)) return;
    if (actual.some(name => !expected.includes(name))) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected, key);
}

async function verifyHiding(page, worker, spec, random, t, { storageKey = 'blockedChannels', capture, selected, alreadyBlocked = [], controlPage = page } = {}) {
  const samples = selected ? [...selected] : await sampleCards(page, spec, random, sampleSize + 1);
  const control = samples.pop();
  const visibleControl = locateCards(controlPage, spec, control).filter({ visible: true }).first();
  t.diagnostic(`sample=${JSON.stringify(samples.map(({ name, renderer }) => ({ name, renderer })))} control=${JSON.stringify(control.name)}`);
  for (const [index, sample] of samples.entries()) {
    const card = locateCard(page, spec, sample);
    try {
      await assertButton(card, spec, sample.name);
    } catch (error) {
      if (capture) {
        await card.scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => {});
        await capture(page, `${t.name}-${index + 1}-missing-button`).catch(() => {});
      }
      throw error;
    }
  }
  const blocked = [...alreadyBlocked];
  for (const sample of samples) {
    const card = locateCard(page, spec, sample);
    const button = await assertButton(card, spec, sample.name);
    if (capture && blocked.length) {
      await page.mouse.move(1, 1);
      await page.waitForFunction(() => {
        const popup = document.querySelector('#block-popup');
        return !popup || Number(getComputedStyle(popup).opacity) === 0;
      }, undefined, { timeout });
    }
    await capture?.(page, `${t.name}-${blocked.length + 1}-before`, card);
    if (capture) await capture(page, `${t.name}-${blocked.length + 1}-before-viewport`);
    await button.click({ timeout });
    blocked.push(sample.name);
    await card.waitFor({ state: 'hidden', timeout });
    assert(await card.count(), `${sample.name}: card disappeared from the DOM instead of being hidden`);
    try {
      await assertStored(worker, storageKey, blocked);
    } catch (error) {
      t.diagnostic(`incorrect click target: ${JSON.stringify(await describeCard(card, spec))}`);
      throw error;
    }
    assert(await visibleControl.isVisible(), `unblocked control was hidden: ${control.name}`);
    const notice = page.locator('#block-popup').filter({ hasText: sample.name });
    await notice.waitFor({ state: 'visible', timeout });
    const noticeFits = await notice.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
    });
    assert(noticeFits, `${sample.name}: notification extends outside the visual viewport`);
    await capture?.(page, `${t.name}-${blocked.length}-after`);
  }
  const controlLabel = selected ? `unblocked-control-${blocked.length}` : 'unblocked-control';
  await capture?.(controlPage, `${t.name}-${controlLabel}`, visibleControl);
  return samples;
}

async function confirmSavedChannelsHide(page, worker, samples) {
  await assertStored(worker, 'blockedChannels', samples.map(sample => sample.name));
  for (const sample of samples) {
    const card = locateCard(page, videoCards, sample);
    await card.waitFor({ state: 'attached', timeout });
    await card.waitFor({ state: 'hidden', timeout });
  }
}

test('live YouTube: sampled channels and supported surfaces', {
  skip: process.env.YCB_LIVE !== '1' && 'set YCB_LIVE=1 to test actual YouTube pages',
  timeout: 12 * 60_000,
}, async t => {
  const seed = process.env.YCB_LIVE_SEED === undefined
    ? randomBytes(4).readUInt32LE()
    : Number(process.env.YCB_LIVE_SEED);
  assert(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'YCB_LIVE_SEED must be a uint32');
  const random = seededRandom(seed);
  const [query] = shuffled(queryPool, random);
  t.diagnostic(`YCB_LIVE_SEED=${seed} query=${query}`);
  const screenshotDirectory = process.env.YCB_SCREENSHOTS_DIR && resolve(process.env.YCB_SCREENSHOTS_DIR);
  let capture;
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory, { recursive: true });
    t.diagnostic(`screenshots=${screenshotDirectory}`);
    capture = async (page, label, subject) => {
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const options = { path: join(screenshotDirectory, `${slug}.png`), animations: 'disabled', caret: 'hide', timeout };
      if (subject) {
        await subject.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }), undefined, { timeout });
        await subject.screenshot(options);
      } else {
        await page.screenshot(options);
      }
    };
  }
  const { chromium } = await import('playwright');
  const temporaryDirectory = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryDirectory, 'ycb-live-'));
  assert.equal(dirname(resolve(root)), temporaryDirectory);
  const extension = join(root, 'extension');
  let context;
  t.after(async () => {
    try {
      await context?.close();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await stageExtension(extension);
  const manualSignIn = process.env.YCB_LIVE_SIGN_IN === '1';
  const requireAuth = process.env.YCB_LIVE_REQUIRE_AUTH === '1';
  context = await chromium.launchPersistentContext(resolve(root, 'profile'), {
    channel: 'chromium',
    headless: !manualSignIn,
    locale: 'en-US',
    viewport: { width: 1440, height: 1000 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--mute-audio'],
  });
  await blockVideoStreams(context);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout });
  assert.match(worker.url(), /^chrome-extension:\/\/[^/]+\/background\.js$/);
  t.diagnostic(`extension version=${await worker.evaluate(() => chrome.runtime.getManifest().version)}`);
  const page = context.pages()[0] ?? await context.newPage();
  if (manualSignIn) {
    await openYouTube(page, youtube);
    console.info('Sign in with a test YouTube account in the temporary browser, then return to YouTube.');
    await page.locator('button#avatar-btn').first().waitFor({ state: 'visible', timeout: 120_000 });
  }
  const authRequired = (caseTest, message) => {
    if (requireAuth) assert.fail(message);
    caseTest.skip(message);
  };
  const selectedSurfaces = process.env.YCB_LIVE_SURFACES?.split(',').map(name => name.trim()).filter(Boolean);
  const surface = (name, verify) => t.test(name, { skip: Boolean(selectedSurfaces && !selectedSurfaces.some(selected => name.startsWith(selected))) }, async caseTest => {
    await clearLists(worker);
    await verify(caseTest);
  });
  async function withSearchReference(verify) {
    const reference = await context.newPage();
    try {
      await openYouTube(reference, searchUrl(query));
      const samples = await sampleCards(reference, videoCards, random, sampleSize + 1);
      await verify(reference, samples);
    } finally {
      await reference.close();
    }
  }

  let discovery;
  await surface('search videos: three creators and an unblocked control', async caseTest => {
    await openYouTube(page, searchUrl(query));
    discovery = await sampleCards(page, videoCards, random, sampleSize + 1);
    await verifyHiding(page, worker, videoCards, random, caseTest, { capture });
  });

  await surface('search channel cards: three channels and an unblocked control', async caseTest => {
    await openYouTube(page, searchUrl(query, true));
    await verifyHiding(page, worker, channelCards, random, caseTest, { capture });
  });

  await surface('homepage: three creators and an unblocked control', async caseTest => {
    if (process.env.YCB_LIVE_WARM_HOME === '1' && discovery) await warmHome(page, discovery, caseTest);
    await openYouTube(page, youtube);
    const home = { ...videoCards, cards: 'ytd-rich-grid-renderer ytd-rich-item-renderer' };
    try {
      await page.locator(home.cards).first().waitFor({ state: 'visible', timeout });
    } catch (error) {
      if (manualSignIn || !(await page.getByText(/start watching|watch history/i).first().isVisible())) throw error;
      await capture?.(page, 'homepage-no-recommendations');
      return authRequired(caseTest, 'Homepage has no recommendations in this signed-out profile');
    }
    await verifyHiding(page, worker, home, random, caseTest, { capture });
  });

  await surface('watch owner: three sampled channels save and match search videos', caseTest => withSearchReference(async (reference, samples) => {
    const owners = samples.slice(0, sampleSize);
    const names = [];
    for (const sample of owners) {
      await openYouTube(page, new URL(sample.href, youtube).href);
      const candidate = page.locator(videoOwner).first();
      const button = await assertButton(candidate, videoCards, sample.name);
      assert((await candidate.innerText()).includes(sample.name), 'watch owner must match search creator');
      await capture?.(page, `watch-owner-${names.length + 1}-before`, candidate);
      await button.click({ timeout });
      names.push(sample.name);
      await assertStored(worker, 'blockedChannels', names);
      assert(await candidate.isVisible(), 'watch owner remains visible while viewing the video');
      if (capture) {
        await page.locator('#block-popup').filter({ hasText: sample.name }).waitFor({ state: 'visible', timeout });
        await capture(page, `watch-owner-${names.length}-registered-viewport`);
      }
      await capture?.(page, `watch-owner-${names.length}-registered`, candidate);
    }
    caseTest.diagnostic(`sample=${JSON.stringify(names)}`);
    await confirmSavedChannelsHide(reference, worker, owners);
    assert(await locateCard(reference, videoCards, samples[3]).isVisible(), 'other creator should remain visible');
    await capture?.(reference, 'watch-owner-search-after');
    await capture?.(reference, 'watch-owner-search-unblocked-control', locateCard(reference, videoCards, samples[3]));
  }));

  await surface('YouTube in-page navigation: search → watch → back preserves filtering', async caseTest => {
    await openYouTube(page, searchUrl(query));
    const [sample] = await sampleCards(page, videoCards, random, 1);
    const card = locateCard(page, videoCards, sample);
    const link = card.locator(cardLinkSelector(sample.href)).first();
    await link.click({ timeout });
    await page.waitForURL(url => url.pathname === '/watch', { timeout });
    const owner = page.locator(videoOwner).first();
    const button = await assertButton(owner, videoCards, sample.name);
    await capture?.(page, 'spa-watch-owner-before', owner);
    await button.click({ timeout });
    await assertStored(worker, 'blockedChannels', [sample.name]);
    await page.goBack({ waitUntil: 'domcontentloaded', timeout });
    await card.waitFor({ state: 'attached', timeout });
    await card.waitFor({ state: 'hidden', timeout });
    await capture?.(page, 'spa-search-after');
    caseTest.diagnostic(`sample=${sample.name}`);
  });

  await surface('channel page header: three sampled channels save and match search videos', caseTest => withSearchReference(async (reference, samples) => {
    const channels = samples.filter(card => card.channel).slice(0, sampleSize);
    assert.equal(channels.length, sampleSize, 'search must provide three distinct channel links');
    const names = [];
    let statsCardsChecked = 0;
    for (const sample of channels) {
      await openYouTube(page, new URL(sample.channel, youtube).href);
      const header = page.locator('yt-page-header-view-model, ytd-c4-tabbed-header-renderer').first();
      const headerSpec = { ...videoCards, owner: 'h1, yt-dynamic-text-view-model, #channel-name' };
      const button = await assertButton(header, headerSpec, sample.name);
      assert((await header.innerText()).includes(sample.name), 'channel header must match search creator');
      await capture?.(page, `channel-header-${names.length + 1}-before`, header);
      const statsCards = await readStatsOnlyCards(page);
      for (const [index, statsCard] of statsCards.slice(0, sampleSize).entries()) {
        const card = page.locator(`yt-lockup-view-model[data-ycb-test-stats-sample="${statsCard.sampleId}"]`);
        const buttons = await card.locator(videoCards.button).count();
        if (buttons) {
          caseTest.diagnostic(`incorrect stats card target: ${JSON.stringify(await describeCard(card, videoCards))}`);
          await capture?.(page, `channel-header-${names.length + 1}-stats-only-unexpected-button-${index}`, card);
        }
        assert.equal(buttons, 0, `view counts are not creators: ${statsCard.stats}`);
        if (index === 0) await capture?.(page, `channel-header-${names.length + 1}-stats-only-no-button`, card);
        statsCardsChecked++;
      }
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await button.click({ timeout });
      names.push(sample.name);
      await assertStored(worker, 'blockedChannels', names);
      assert(await header.isVisible(), 'channel header remains visible after adding to the list');
      if (capture) {
        await page.locator('#block-popup').filter({ hasText: sample.name }).waitFor({ state: 'visible', timeout });
        await capture(page, `channel-header-${names.length}-registered-viewport`);
      }
      await capture?.(page, `channel-header-${names.length}-registered`, header);
    }
    assert(statsCardsChecked >= sampleSize, 'expected at least three own-video cards without a printed channel name');
    caseTest.diagnostic(`sample=${JSON.stringify(names)}`);
    caseTest.diagnostic(`checked ${statsCardsChecked} channel videos with views/date but no author link`);
    await confirmSavedChannelsHide(reference, worker, channels);
    const control = samples.find(sample => !names.includes(sample.name));
    assert(await locateCard(reference, videoCards, control).isVisible(), 'other creator should remain visible');
    await capture?.(reference, 'channel-header-search-after');
    await capture?.(reference, 'channel-header-search-unblocked-control', locateCard(reference, videoCards, control));
  }));

  await surface('related videos: three creators and an unblocked control', async caseTest => {
    assert(discovery, 'Search discovery is required for related-video samples');
    await openYouTube(page, new URL(discovery[0].href, youtube).href);
    await verifyHiding(page, worker, { ...videoCards, cards: recommendations }, random, caseTest, { capture });
  });

  await surface('search filters: allowlist, channel keyword, close button setting and master switch', async caseTest => {
    await openYouTube(page, searchUrl(query));
    const samples = await sampleCards(page, videoCards, random, sampleSize + 1);
    const [blocked, allowed, control] = samples;
    const groups = blocked.name.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 3)
      .map(word => word.slice(0, 10));
    assert(groups.length > 0, 'sample channel needs a usable keyword');
    // Keep the control clear of the same AND rule and explicitly exempt another listed channel.
    const unblocked = [control, samples[3]].find(card =>
      groups.some(keyword => !card.name.toLowerCase().includes(keyword)));
    assert(unblocked, 'sample needs an unrelated creator');
    await capture?.(page, 'filters-before', locateCard(page, videoCards, blocked));
    await worker.evaluate(({ allowedName, keywords }) => chrome.storage.local.set({
      blockedChannels: [allowedName],
      whitelistedChannels: [allowedName],
      channelKeywordSets: [keywords],
      showCloseButton: false,
    }), { allowedName: allowed.name, keywords: groups });
    const hidden = locateCard(page, videoCards, blocked);
    await hidden.waitFor({ state: 'attached', timeout });
    await hidden.waitFor({ state: 'hidden', timeout });
    const permitted = locateCard(page, videoCards, allowed);
    await permitted.waitFor({ state: 'visible', timeout });
    const visibleControl = locateCard(page, videoCards, unblocked);
    await visibleControl.waitFor({ state: 'visible', timeout });
    assert.equal(await visibleControl.locator(videoCards.button).count(), 0);
    await capture?.(page, 'filters-after-unblocked-control', visibleControl);
    await worker.evaluate(() => chrome.storage.local.set({ blockerEnabled: false }));
    await hidden.waitFor({ state: 'visible', timeout });
    await capture?.(page, 'filters-master-off-restored', hidden);
    caseTest.diagnostic(`filtered=${blocked.name} allowlisted=${allowed.name} control=${unblocked.name}`);
  });

  await surface('Shorts search shelf: visible before and hidden after the toggle', async () => {
    const shelves = 'ytd-rich-shelf-renderer, grid-shelf-view-model, ytd-reel-shelf-renderer';
    const url = searchUrl(`${query} shorts`);
    await openYouTube(page, url);
    const shorts = page.locator(shelves).filter({ has: page.locator('a[href^="/shorts/"]'), hasText: 'Shorts' }).first();
    await shorts.waitFor({ state: 'visible', timeout });
    await capture?.(page, 'shorts-shelf-before', shorts);
    await capture?.(page, 'shorts-shelf-before-viewport');
    await worker.evaluate(() => chrome.storage.local.set({ hideShortsFlag: true }));
    await shorts.waitFor({ state: 'attached', timeout });
    await shorts.waitFor({ state: 'hidden', timeout });
    await capture?.(page, 'shorts-shelf-after');
  });

  await surface('comments: three authors and an unblocked control', async caseTest => {
    assert(discovery, 'Search discovery is required for comment samples');
    for (const sample of discovery) {
      await openYouTube(page, new URL(sample.href, youtube).href);
      const region = page.locator('ytd-comments').first();
      try {
        await region.waitFor({ state: 'attached', timeout });
        await region.scrollIntoViewIfNeeded({ timeout });
        await page.locator(comments.cards).first().waitFor({ state: 'visible', timeout });
      } catch {
        continue;
      }
      await verifyHiding(page, worker, comments, random, caseTest, { capture, storageKey: 'blockedComments' });
      return;
    }
    assert.fail('No sampled video loaded visible comments');
  });

  await surface('comment replies: three new authors and an unblocked control', async caseTest => {
    await openYouTube(page, searchUrl(query));
    const sources = await sampleCards(page, videoCards, random, 6);
    const blocked = [];
    let control;
    let controlPage;
    let replyPage = await context.newPage();
    caseTest.after(async () => {
      if (controlPage && controlPage !== replyPage) await controlPage.close();
      await replyPage.close();
    });
    let opened = 0;
    for (const sample of sources) {
      await openYouTube(replyPage, new URL(sample.href, youtube).href);
      const region = replyPage.locator('ytd-comments').first();
      try {
        await region.waitFor({ state: 'attached', timeout: 5_000 });
        await region.scrollIntoViewIfNeeded({ timeout: 5_000 });
        await replyPage.locator(comments.cards).first().waitFor({ state: 'visible', timeout: 7_000 });
      } catch (error) {
        caseTest.diagnostic(`No visible threads for ${sample.name}: ${error.message.split('\n')[0]}`);
        continue;
      }
      const threads = replyPage.locator(comments.cards);
      for (let index = 0, limit = Math.min(await threads.count(), 12); index < limit; index++) {
        const thread = threads.nth(index);
        const toggle = thread.getByRole('button', { name: /\d+\s+repl(?:y|ies)\b|\d+\s*件?の?返信/iu }).first();
        if (!(await toggle.isVisible())) continue;
        try {
          await toggle.click({ timeout: 3_000 });
          await thread.locator(replies.cards).first().waitFor({ state: 'visible', timeout: 3_000 });
          opened++;
        } catch (error) {
          caseTest.diagnostic(`Reply thread did not open for ${sample.name}: ${error.message.split('\n')[0]}`);
        }
      }
      const visible = [...new Map((await readCards(replyPage, replies)).map(reply => [reply.name, reply])).values()]
        .filter(reply => !blocked.includes(reply.name));
      caseTest.diagnostic(`${sample.name}: ${visible.length} eligible authors in expanded replies`);
      const authorShapes = await replyPage.locator(replies.cards).evaluateAll(cards => cards.slice(0, 6).map(card => ({
        authors: [...card.querySelectorAll('#author-text, #author-comment-badge a, ytd-author-comment-badge-renderer a, .channel-owner')]
          .map(author => ({
            name: author.innerText.trim(), href: author.getAttribute('href'), tag: author.localName, id: author.id,
            display: getComputedStyle(author).display, visible: Boolean(author.getClientRects().length),
            parent: author.parentElement?.localName, children: [...author.children].map(child => [child.localName, child.id, child.className]),
          })),
        visibleButtons: [...card.querySelectorAll('button.block-user-btn')].filter(button => button.getClientRects().length).length,
      })));
      caseTest.diagnostic(`${sample.name} reply author DOM: ${JSON.stringify(authorShapes)}`);
      const order = shuffled(visible, random).sort((left, right) => Number(right.badge) - Number(left.badge));
      if (!control && order.length) {
        control = order.pop();
        controlPage = replyPage;
      }
      const selected = order.filter(reply => reply.name !== control?.name).slice(0, sampleSize - blocked.length);
      if (control && selected.length) {
        caseTest.diagnostic(`Selected owner-badged replies: ${JSON.stringify(selected.filter(reply => reply.badge).map(reply => reply.name))}`);
        await verifyHiding(replyPage, worker, replies, random, caseTest, {
          capture, storageKey: 'blockedComments', selected: [...selected, control], alreadyBlocked: blocked, controlPage,
        });
        blocked.push(...selected.map(reply => reply.name));
      }
      if (blocked.length === sampleSize) break;
      if (replyPage === controlPage) replyPage = await context.newPage();
    }
    caseTest.diagnostic(`opened=${opened} blocked=${JSON.stringify(blocked)} control=${JSON.stringify(control?.name)}`);
    assert.equal(blocked.length, sampleSize, 'three distinct reply authors must pass the click and hide checks');
  });

  await surface('history: three creators and an unblocked control', async caseTest => {
    if (!manualSignIn) {
      if (capture) await captureSignedOut(page, '/feed/history', 'history-signed-out', capture);
      return authRequired(caseTest, 'Needs a test account with populated YouTube history');
    }
    await openYouTube(page, `${youtube}/feed/history`);
    await verifyHiding(page, worker, videoCards, random, caseTest, { capture });
  });

  await surface('subscriptions: three creators and an unblocked control', async caseTest => {
    if (!manualSignIn) {
      if (capture) await captureSignedOut(page, '/feed/subscriptions', 'subscriptions-signed-out', capture);
      return authRequired(caseTest, 'Needs a test account subscribed to at least four active channels');
    }
    await openYouTube(page, `${youtube}/feed/subscriptions`);
    const subscriptions = { ...videoCards, cards: 'ytd-rich-item-renderer, ytd-grid-video-renderer, ytd-video-renderer' };
    await verifyHiding(page, worker, subscriptions, random, caseTest, { capture });
  });

  await surface('extension pages in Chromium: popup document, saved rows and every settings tab', async caseTest => {
    assert(discovery, 'Search discovery supplies names for popup entry');
    const names = discovery.slice(0, sampleSize).map(sample => sample.name);
    const address = `chrome-extension://${new URL(worker.url()).hostname}`;
    await page.goto(`${address}/popup.html`, { waitUntil: 'domcontentloaded', timeout });
    await page.locator('#blockList').fill(names.join('\n'));
    await capture?.(page, 'popup-before-save', page.locator('body'));
    await page.locator('#save').click({ timeout });
    await assertStored(worker, 'blockedChannels', names);
    await page.getByText(/^(保存しました|Saved)$/).waitFor({ state: 'visible', timeout });
    await capture?.(page, 'popup-after-save', page.locator('body'));

    await page.goto(`${address}/settings.html`, { waitUntil: 'domcontentloaded', timeout });
    for (const name of names) {
      await page.locator('#blockListContainer').getByText(name, { exact: true }).waitFor({ state: 'visible', timeout });
    }
    const tabs = [
      'list', 'channel-filter', 'keywords', 'blocked-comments', 'whitelist', 'import-export',
      'hide-shorts', 'language', 'help', 'donation',
    ];
    for (const tab of tabs) {
      await page.locator(`#tab-${tab}`).click({ timeout });
      await page.locator(`#section-${tab}`).waitFor({ state: 'visible', timeout });
      await capture?.(page, `settings-${tab}`);
    }
    await page.locator('#tab-advanced-settings').click({ timeout });
    await page.locator('#advancedSubtabs').waitFor({ state: 'visible', timeout });
    await page.locator('#section-advanced-settings #regexAddInput').waitFor({ state: 'visible', timeout });
    assert(await page.locator('#channelRegex.active').count(), 'advanced settings opens the channel regex editor by default');
    await capture?.(page, 'settings-advanced-settings');
    for (const subtab of ['channelRegex', 'titleRegex']) {
      const expression = `/^ycb-live-${subtab}$/u`;
      await page.locator(`#${subtab}`).click({ timeout });
      await page.locator('#regexAddInput').fill(expression);
      await page.locator('#regexAddBtn').click({ timeout });
      await page.locator('#advancedTabContent').getByText(expression, { exact: true }).waitFor({ state: 'visible', timeout });
      await capture?.(page, `settings-${subtab}`);
    }
    caseTest.diagnostic(`popup entries=${JSON.stringify(names)} settings tabs=${tabs.length + 1} regex subtabs=2`);
  });
});
