import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { chromium, firefox } from 'playwright';
import { blockFirefoxVideoStreams, blockVideoStreams, readLiveCorpus, wait } from './support/live-browser.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(join(project, 'manifest.json'), 'utf8'));
const catalog = await readLiveCorpus(project);
const browser = manifest.background.service_worker ? 'chromium' : 'firefox';
const origin = 'https://www.youtube.com';
const selectors = { search: 'ytd-search', related: '#related' };
const cardSelector = 'yt-lockup-view-model, ytd-video-renderer, ytd-compact-video-renderer, ytd-watch-card-compact-video-renderer';
const knownType = new Map(catalog.map(({ id, authors }) => [id, authors.length > 1 ? 'collaboration' : 'single']));

async function observeMutedFirefox(root) {
  const profile = join(root, 'profile');
  const extensionId = manifest.browser_specific_settings.gecko.id;
  const uuid = randomUUID();
  await mkdir(profile);
  const prefs = {
    'extensions.webextensions.uuids': JSON.stringify({ [extensionId]: uuid }),
    'media.volume_scale': '0.0',
    'media.autoplay.default': 5,
  };
  await writeFile(join(profile, 'user.js'), Object.entries(prefs)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`).join(''));
  const child = spawn(firefox.executablePath(), [
    '--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank',
  ], { windowsHide: true });
  const exited = once(child, 'exit');
  let socket;
  async function close() {
    socket?.close();
    if (child.exitCode === null) child.kill();
    await exited;
  }
  try {
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    for (let index = 0; index < 100 && !log.includes('WebDriver BiDi listening'); index++) await wait(100);
    const address = log.match(/WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/)?.[1];
    assert(address, log);
    socket = new WebSocket(`${address}/session`);
    await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
    let nextId = 0;
    function command(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.removeEventListener('message', receive);
          reject(new Error(`${method} timed out`));
        }, 30000);
        function receive(event) {
          const response = JSON.parse(event.data);
          if (response.id !== id) return;
          socket.removeEventListener('message', receive);
          clearTimeout(timer);
          if (response.type === 'error') reject(new Error(`${method}: ${response.message}`));
          else resolve(response.result);
        }
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id, method, params }));
      });
    }
    const session = await command('session.new', { capabilities: { alwaysMatch: { browserName: 'firefox' } } });
    await blockFirefoxVideoStreams(socket, command);
    const context = (await command('browsingContext.getTree')).contexts[0]?.context;
    assert(context);
    await command('browsingContext.setViewport', { context, viewport: { width: 1440, height: 1000 } });
    const navigate = url => command('browsingContext.navigate', { context, url, wait: 'interactive' });
    async function evaluate(expression) {
      const result = await command('script.evaluate', { expression, target: { context }, awaitPromise: true });
      assert.equal(result.type, 'success', result.exceptionDetails?.text);
      return JSON.parse(result.result.value);
    }
    await navigate('about:config');
    const audioSetup = await evaluate(`JSON.stringify({
      volume: Services.prefs.getStringPref('media.volume_scale'),
      autoplay: Services.prefs.getIntPref('media.autoplay.default'),
    })`);
    assert.deepEqual(audioSetup, { volume: '0.0', autoplay: 5 });
    const installed = await command('webExtension.install', { extensionData: { type: 'path', path: project } });
    assert.equal(installed.extension, extensionId);
    return {
      version: session.capabilities.browserVersion,
      audioSetup,
      navigate,
      navigateExtensionPage: () => navigate(`moz-extension://${uuid}/settings.html`),
      evaluate,
      async screenshot(path) {
        const shot = await command('browsingContext.captureScreenshot', { context });
        await writeFile(path, Buffer.from(shot.data, 'base64'));
      },
      click: ({ x, y }) => command('input.performActions', { context, actions: [{
        type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
          { type: 'pointerMove', x, y, origin: 'viewport' }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
        ],
      }] }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function observeChromiumTabs(root) {
  const context = await chromium.launchPersistentContext(join(root, 'profile'), {
    channel: 'chromium', headless: true, locale: 'en-US', viewport: { width: 1440, height: 1000 },
    args: ['--mute-audio', `--disable-extensions-except=${project}`, `--load-extension=${project}`],
  });
  try {
    await blockVideoStreams(context);
    const service = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 20000 });
    assert.equal(await service.evaluate(() => chrome.runtime.getManifest().version), manifest.version);
    const tabs = { search: context.pages()[0], related: await context.newPage(), settings: await context.newPage() };
    await tabs.search.goto('chrome://version', { waitUntil: 'domcontentloaded' });
    const commandLine = await tabs.search.locator('#command_line').textContent();
    assert.match(commandLine, /(?:^|\s)--mute-audio(?=\s|$)/u);
    const reloadTab = await context.newPage();
    let current = tabs.search;
    function selectSurface(surface, fresh = false) {
      current = fresh ? reloadTab : tabs[surface];
    }
    async function navigate(url, fresh = false) {
      const path = new URL(url).pathname;
      selectSurface(path === '/results' ? 'search' : path === '/watch' ? 'related' : 'settings', fresh);
      await current.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    }
    return {
      version: context.browser()?.version(),
      audioSetup: { muteAudioFlag: true },
      selectSurface,
      currentUrl: () => current.url(),
      navigate,
      navigateExtensionPage: () => navigate(new URL('/settings.html', service.url()).href),
      focus: () => current.bringToFront(),
      evaluate: async expression => JSON.parse(await current.evaluate(expression)),
      screenshot: path => current.screenshot({ path }),
      async click({ x, y }) {
        await current.bringToFront();
        await current.mouse.click(x, y);
      },
      list: () => service.evaluate(async () => (await chrome.storage.local.get('blockedChannels')).blockedChannels || []),
      close: () => context.close(),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

function inspect(scope, cardSelector) {
  const visible = node => Boolean(node.getClientRects().length && getComputedStyle(node).visibility === 'visible');
  const cards = [...(document.querySelector(scope)?.querySelectorAll(cardSelector) || [])]
    .filter(card => !card.querySelector(cardSelector));
  const videos = cards.flatMap(card => {
    const links = [...card.querySelectorAll('a[href*="/watch?v="]')];
    const titleLink = links.find(link => link.matches('#video-title, #video-title-link, h3 a, h4 a, [class*="MetadataViewModelTitle"]'));
    const video = titleLink || links[0];
    if (!video) return [];
    const params = new URL(video.href).searchParams;
    const id = params.get('v');
    if (!id) return [];
    const buttons = [...card.querySelectorAll('button.block-btn')].filter(visible);
    const inlineHidden = [card, ...ancestorsInside(card, scope)].some(node => node.style.display === 'none');
    return [{
      id, playlist: params.get('list'), renderer: card.localName, href: new URL(video.href).pathname + new URL(video.href).search,
      title: titleLink?.textContent.trim() || video.getAttribute('aria-label') || '',
      visible: visible(video), inlineHidden,
      authors: [...new Set(buttons.map(button => button.dataset.channelName).filter(Boolean))],
      collapsed: Boolean(card.querySelector('.ycb-collaboration-name, yt-avatar-stack-view-model, yt-collaboration-avatar-stack-view-model')),
    }];
  });
  return { url: location.href, notice: document.querySelector('#block-popup')?.innerText || '', videos };

  function ancestorsInside(card, region) {
    const ancestors = [];
    for (let node = card.parentElement; node && !node.matches(region); node = node.parentElement) ancestors.push(node);
    return ancestors;
  }
}

function bringIntoView(scope, cardSelector, id, author) {
  const links = document.querySelector(scope)?.querySelectorAll('a[href*="/watch?v="]') || [];
  for (const link of links) {
    const params = new URL(link.href).searchParams;
    if (params.get('v') !== id || params.has('list') || !link.getClientRects().length) continue;
    const card = link.closest(cardSelector);
    const button = [...(card?.querySelectorAll('button.block-btn') || [])]
      .find(node => node.dataset.channelName === author && node.getClientRects().length);
    (button || card || link).scrollIntoView({ block: 'center', behavior: 'instant' });
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    if (button.contains(document.elementFromPoint(x, y))) return { x, y };
  }
  return null;
}

function collaborationControl(scope, cardSelector, id, author, expanded) {
  const links = document.querySelector(scope)?.querySelectorAll('a[href*="/watch?v="]') || [];
  const link = [...links].find(item => {
    const params = new URL(item.href).searchParams;
    return item.getClientRects().length && params.get('v') === id && !params.has('list');
  });
  const card = link?.closest(cardSelector);
  if (!card) return null;
  const candidates = expanded ? [
    ...card.querySelectorAll('button.block-btn'),
    ...document.querySelectorAll('yt-dialog-view-model button.block-btn'),
  ] : [...card.querySelectorAll('.ycb-collaboration-name, yt-avatar-stack-view-model, yt-collaboration-avatar-stack-view-model')];
  const control = candidates.find(node => node.getClientRects().length
    && (!expanded || node.dataset.channelName === author));
  if (!control) return null;
  control.scrollIntoView({ block: 'center', behavior: 'instant' });
  const box = control.getBoundingClientRect();
  const x = Math.round(box.left + box.width / 2);
  const y = Math.round(box.top + box.height / 2);
  return control.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
}

function showPlaylistEntry(scope, id) {
  const links = document.querySelector(scope)?.querySelectorAll('a[href*="/watch?v="]') || [];
  const entry = [...links].find(link => {
    const params = new URL(link.href).searchParams;
    return params.get('v') === id && params.has('list') && link.getClientRects().length;
  });
  entry?.scrollIntoView({ block: 'center', behavior: 'instant' });
  return Boolean(entry);
}

function readSettings(author, click = false) {
  const list = document.querySelector('#blockListContainer');
  if (!list?.children.length || !['chrome-extension:', 'moz-extension:'].includes(location.protocol)) return null;
  const rows = [...list.querySelectorAll('li')].filter(row => row.querySelector('button.removeBtn'));
  const row = rows.find(item => item.firstElementChild?.textContent.trim() === author);
  const button = row?.querySelector('button.removeBtn');
  if (!button) return { names: rows.map(item => item.firstElementChild.textContent.trim()), point: null };
  if (click) {
    button.click();
    return true;
  }
  button.scrollIntoView({ block: 'center', behavior: 'instant' });
  const box = button.getBoundingClientRect();
  const x = Math.round(box.left + box.width / 2);
  const y = Math.round(box.top + box.height / 2);
  const point = button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  return { names: rows.map(item => item.firstElementChild.textContent.trim()), point };
}

const matches = (state, id) => state.videos.filter(video => video.id === id && !video.playlist);
const visibleMatch = (state, id) => matches(state, id).find(video => video.visible && video.authors.length);
const controls = (state, id, author) => [...new Set(state.videos
  .filter(video => video.visible && video.id !== id && (!author || !video.authors.includes(author)))
  .map(video => video.id))];
const classifyType = video => knownType.get(video.id) || (video.authors.length > 1 || video.collapsed ? 'collaboration' : 'single');
const searchUrl = query => {
  const url = new URL('/results', origin);
  url.searchParams.set('search_query', query);
  return url.href;
};

test('blocking and removing the same channel hides and restores both YouTube surfaces', {
  skip: process.env.YCB_LIVE !== '1',
  timeout: 1_200_000,
}, async t => {
  const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, 'dist/verification/v28', browser));
  await mkdir(output, { recursive: true });
  const temp = await mkdtemp(join(tmpdir(), 'ycb-cross-surface-'));
  let page;
  t.after(async () => {
    try { await page?.close(); }
    finally { await rm(temp, { recursive: true, force: true, maxRetries: 5 }); }
  });
  if (browser === 'firefox') {
    assert.equal(process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS, '1', 'enable Firefox WebDriver access to the settings page in the temporary profile');
    page = await observeMutedFirefox(temp);
  } else {
    page = await observeChromiumTabs(temp);
  }
  const audio = { browser, browserVersion: page.version, beforeYouTube: true, ...page.audioSetup };
  await writeFile(join(output, 'audio-preflight.json'), JSON.stringify(audio, null, 2) + '\n');
  if (process.env.YCB_AUDIO_PREFLIGHT_ONLY === '1') return;
  const limit = Number(process.env.YCB_CROSS_LIMIT || '10');
  assert(Number.isInteger(limit) && limit > 0);
  const surfaces = ['search', 'related'];
  const directions = process.env.YCB_CROSS_DIRECTIONS?.split(',') || surfaces;
  assert(directions.every(surface => surfaces.includes(surface)) && new Set(directions).size === directions.length);
  const successes = { search: new Set(), related: new Set() };
  const successfulTypes = { search: new Set(), related: new Set() };
  const goalMet = surface => successes[surface].size >= limit;
  const records = [];
  const discovery = [];
  const run = { browser, browserVersion: page.version, version: manifest.version, mode: 'live', directions, expectedCasesPerDirection: limit, discovery, records };
  const persist = () => writeFile(join(output, 'results.json'), JSON.stringify(run, null, 2) + '\n');
  const evaluate = (fn, ...args) => page.evaluate(`JSON.stringify((${fn})(${args.map(arg => JSON.stringify(arg)).join(',')}))`);
  const read = surface => evaluate(inspect, selectors[surface], cardSelector);
  const position = (surface, id, author) => evaluate(bringIntoView, selectors[surface], cardSelector, id, author);
  const collaborator = (surface, id, author, expanded) =>
    evaluate(collaborationControl, selectors[surface], cardSelector, id, author, expanded);
  const scroll = () => page.evaluate('JSON.stringify((window.scrollBy(0, 1150), true))');

  async function poll(surface, predicate, ticks = 14) {
    let state;
    for (let attempt = 0; attempt < ticks; attempt++) {
      state = await read(surface);
      if (predicate(state)) break;
      await wait(220);
    }
    return state;
  }

  async function open(surface, url, accept, scrolls, reuse = false, fresh = false) {
    page.selectSurface?.(surface, fresh);
    if (!reuse || page.currentUrl?.() !== url) await page.navigate(url, fresh);
    await page.focus?.();
    let state = await poll(surface, accept);
    for (let step = 0; step < scrolls && !accept(state); step++) {
      await scroll();
      await wait(450);
      state = await read(surface);
    }
    return state;
  }

  async function verifyHidden(surface, url, candidate, baseline, image, load = true) {
    const id = candidate.id;
    const accept = state => {
      const delivered = matches(state, id);
      return delivered.length && delivered.every(video => !video.visible && video.inlineHidden);
    };
    const state = load
      ? await open(surface, url, accept, surface === 'related' ? 5 : 2)
      : await poll(surface, accept);
    const target = matches(state, id);
    const survivingControls = controls(state, id).filter(control => baseline.includes(control));
    const status = !target.length ? 'not-delivered' : target.some(video => video.visible) ? 'still-visible'
      : !accept(state) ? 'hidden-without-inline-filter' : !survivingControls.length ? 'control-not-delivered' : 'passed';
    if (status === 'still-visible') await position(surface, candidate.id, candidate.author);
    await page.screenshot(join(output, image));
    const visiblePlaylistEntries = state.videos.filter(video => video.id === id && video.playlist && video.visible);
    let playlistImage;
    if (visiblePlaylistEntries.length && await evaluate(showPlaylistEntry, selectors[surface], id)) {
      playlistImage = image.replace(/\.png$/u, '-playlist.png');
      await page.screenshot(join(output, playlistImage));
    }
    return { surface, url: state.url, status, target, visiblePlaylistEntries, playlistImage, survivingControls, image, notice: state.notice };
  }

  async function verifyNavigation(surface, url, candidate, baseline, imageBase) {
    const attempts = [];
    const limit = surface === 'related' ? 3 : 2;
    for (let index = 1; index <= limit; index++) {
      const image = `${imageBase}${index > 1 ? `-retry-${index}` : ''}.png`;
      const check = await verifyHidden(surface, url, candidate, baseline, image);
      attempts.push(check);
      if (!['not-delivered', 'control-not-delivered'].includes(check.status)) break;
    }
    return { ...attempts.at(-1), attempts };
  }

  async function settingsState(author, predicate) {
    let state;
    for (let attempt = 0; attempt < 28; attempt++) {
      state = await evaluate(readSettings, author);
      if (state && predicate(state)) break;
      await wait(180);
    }
    return state;
  }

  async function removeInSettings(candidate, prefix, cleanup = false) {
    await page.navigateExtensionPage('settings.html');
    const before = await settingsState(candidate.author, state => state.point || (cleanup && !state.names.length));
    const beforeImage = `${prefix}-settings-before.png`;
    await page.screenshot(join(output, beforeImage));
    if (!before?.point) {
      if (cleanup && before && !before.names.length) return { status: 'already-clear', before, beforeImage };
      return { status: 'settings-remove-button-missing', before, beforeImage };
    }
    const cursor = await evaluate(readSettings, candidate.author);
    assert(cursor?.point, 'settings removal button must receive the click');
    if (browser === 'firefox') {
      assert.equal(await evaluate(readSettings, candidate.author, true), true);
    } else {
      await page.click(cursor.point);
    }
    const after = await settingsState(candidate.author, state => !state.names.includes(candidate.author));
    const afterImage = `${prefix}-settings-after.png`;
    await page.screenshot(join(output, afterImage));
    const saved = page.list ? await page.list() : null;
    const status = after && !after.names.includes(candidate.author) && (!saved || !saved.includes(candidate.author))
      ? 'passed' : 'settings-entry-still-present';
    return { status, before, after, saved, beforeImage, afterImage };
  }

  async function verifyRestored(surface, url, candidate, imageBase, load = true) {
    const attempts = [];
    const ready = state => matches(state, candidate.id).some(video => video.visible && !video.inlineHidden);
    const limit = load ? (surface === 'related' ? 3 : 2) : 1;
    page.selectSurface?.(surface);
    if (!load) await page.focus?.();
    for (let index = 1; index <= limit; index++) {
      const state = load ? await open(surface, url, ready, surface === 'related' ? 5 : 2, false, true) : await poll(surface, ready);
      const target = matches(state, candidate.id);
      const status = ready(state) ? 'passed' : target.length ? 'still-hidden-after-removal' : 'restore-not-delivered';
      if (status === 'passed') await position(surface, candidate.id, candidate.author);
      const image = `${imageBase}-${index}.png`;
      await page.screenshot(join(output, image));
      attempts.push({ surface, url: state.url, status, target, image });
      if (status !== 'restore-not-delivered') break;
    }
    return { ...attempts.at(-1), attempts };
  }

  async function exercise(candidate, first, search, related) {
    const other = first === 'search' ? 'related' : 'search';
    const phase = { from: first, to: other, status: 'not-started' };
    candidate.directions.push(phase);
    const urls = { search, related };
    const prefix = `${candidate.id}-${first}-to-${other}`;
    const baselines = {};
    let expanded = false;
    try {
      for (const surface of [other, first]) {
        const findReady = current => matches(current, candidate.id).some(video => video.visible);
        let state = await open(surface, urls[surface], findReady, surface === 'related' ? 5 : 2, true);
        if (!findReady(state) && surface === 'related') {
          state = await open(surface, urls[surface], findReady, 5);
        }
        if (findReady(state)) {
          await position(surface, candidate.id, candidate.author);
          if (surface === first) {
            state = await poll(surface, current => matches(current, candidate.id).some(video =>
              video.visible && video.authors.includes(candidate.author)), 8);
            if (!matches(state, candidate.id).some(video => video.authors.includes(candidate.author))) {
              const launcher = await collaborator(surface, candidate.id, candidate.author, false);
              if (launcher) {
                await page.click(launcher);
                for (let attempt = 0; attempt < 12 && !expanded; attempt++) {
                  expanded = Boolean(await collaborator(surface, candidate.id, candidate.author, true));
                  if (!expanded) await wait(200);
                }
              }
            }
          }
        }
        const delivered = matches(state, candidate.id);
        const target = delivered.find(video => video.visible && video.authors.includes(candidate.author))
          || delivered.find(video => video.visible);
        const image = `${prefix}-${surface}-before.png`;
        await page.screenshot(join(output, image));
        baselines[surface] = {
          url: state.url, target: target || null, delivered, controls: controls(state, candidate.id, candidate.author), image,
        };
      }
      phase.before = baselines;
      if (Object.values(baselines).some(state => !state.target)) {
        phase.status = Object.values(baselines).some(state => !state.target && state.delivered.length)
          ? 'baseline-target-hidden' : 'baseline-target-not-delivered';
        return;
      }
      if (!expanded && !baselines[first].target.authors.includes(candidate.author)) {
        phase.status = 'author-button-missing';
        return;
      }
      if (Object.values(baselines).some(state => !state.controls.length)) {
        phase.status = 'baseline-control-not-delivered';
        return;
      }
      phase.expandedAuthor = expanded;
      const cursor = expanded ? await collaborator(first, candidate.id, candidate.author, true)
        : await position(first, candidate.id, candidate.author);
      if (!cursor) {
        phase.status = 'author-button-obstructed';
        return;
      }
      phase.clickAttempted = true;
      await page.click(cursor);
      const toastState = await poll(first, state => state.notice.includes(candidate.author));
      phase.notification = toastState.notice;
      if (page.list) phase.saved = await page.list();
      phase.current = await verifyHidden(first, urls[first], candidate, baselines[first].controls, `${prefix}-after-click.png`, false);
      if (!phase.notification.includes(candidate.author) || (phase.saved && (phase.saved.length !== 1 || phase.saved[0] !== candidate.author))) {
        phase.status = 'block-not-saved';
        return;
      }
      if (page.selectSurface) {
        page.selectSurface(other);
        await page.focus?.();
        phase.destination = await verifyHidden(other, urls[other], candidate, baselines[other].controls, `${prefix}-destination.png`, false);
      } else {
        phase.destination = await verifyNavigation(other, urls[other], candidate, baselines[other].controls, `${prefix}-destination`);
      }
      phase.removal = await removeInSettings(candidate, prefix);
      if (phase.removal.status !== 'passed') {
        phase.status = phase.removal.status;
        return;
      }
      phase.restored = {};
      if (page.selectSurface) {
        phase.reappearedInOpenTabs = {};
        for (const surface of surfaces) {
          phase.reappearedInOpenTabs[surface] = await verifyRestored(
            surface, urls[surface], candidate, `${prefix}-${surface}-open-tab-restored`, false);
        }
      }
      for (const surface of surfaces) {
        phase.restored[surface] = await verifyRestored(surface, urls[surface], candidate, `${prefix}-${surface}-restored`);
      }
      const checks = [phase.current, phase.destination, ...Object.values(phase.restored)];
      phase.status = checks.find(check => ['still-visible', 'still-hidden-after-removal', 'hidden-without-inline-filter'].includes(check.status))?.status
        || checks.find(check => check.status !== 'passed')?.status || 'passed';
    } catch (error) {
      phase.status = 'test-error';
      phase.error = String(error).split('\n')[0];
      phase.failureImage = `${prefix}-failure.png`;
      await page.screenshot(join(output, phase.failureImage)).catch(() => {});
    } finally {
      await persist();
    }
  }

  const selectedSeeds = (process.env.YCB_CROSS_SEEDS || [
    'Z4hVGCWH1Kc', 'JstGCPsj9wg', '6p3gDKfsF0o', 'tX7RDvVkxzU', 'RlY3SMoPUoY',
    'ZDeaO8OvjSk', 'Xe26DxKwYxQ', 'LOjyRUspEDk', 'Y1Lah0BM0KQ', 'n_G4dQMKYN0',
  ].join(',')).split(',');
  assert(selectedSeeds.every(id => /^[\w-]{11}$/u.test(id)));
  const testedIds = new Set(process.env.YCB_CROSS_EXCLUDE_IDS?.split(',').filter(Boolean) || []);
  const replayPath = process.env.YCB_CROSS_REPLAY;
  const ids = process.env.YCB_CROSS_IDS?.split(',');
  const [shard, totalShards] = (process.env.YCB_CROSS_SHARD || '1/1').split('/').map(Number);
  assert(Number.isInteger(shard) && Number.isInteger(totalShards) && shard >= 1 && shard <= totalShards);
  const isCollaboration = video => (video.type || classifyType(video)) === 'collaboration';
  const collaborationsOnly = process.env.YCB_CROSS_COLLAB_ONLY === '1';
  async function* candidates() {
    if (!ids) {
      for (const seed of selectedSeeds) {
        const url = `${origin}/watch?v=${seed}`;
        let options;
        try {
          let state = await open('related', url, current => current.videos.filter(video => video.authors.length).length >= 12, 0);
          for (let step = 0; step < 3; step++) {
            await scroll();
            await wait(500);
            state = await read('related');
          }
          options = state.videos.filter(video => video.visible && !video.playlist && video.authors.length && video.title && video.id !== seed);
          discovery.push({ url: state.url, cards: options.length, collaborators: options.filter(isCollaboration).map(video => video.id) });
        } catch (error) {
          discovery.push({ url, error: String(error).split('\n')[0] });
        }
        await persist();
        if (options) {
          options.sort((a, b) => Number(isCollaboration(b)) - Number(isCollaboration(a)));
          yield* options.map(video => ({ ...video, related: url }));
        }
      }
    }
    if (replayPath) {
      for (const path of replayPath.split('|')) {
        const previous = JSON.parse(await readFile(path, 'utf8'));
        const rows = previous.records.filter(row => row.author && (!ids || ids.includes(row.id)));
        const score = row => row.directions.filter(phase => phase.status === 'passed').length;
        rows.sort((a, b) => score(b) - score(a) || Number(isCollaboration(b)) - Number(isCollaboration(a)));
        yield* rows.map(row => ({ ...row, authors: [row.author] }));
      }
    }
  }
  const belongsToShard = id => [...id].reduce((sum, character) => (sum * 31 + character.charCodeAt(0)) >>> 0, 0) % totalShards === shard - 1;
  let cleanupFailed = false;
  for await (const option of candidates()) {
    if (cleanupFailed) break;
    if (directions.every(goalMet)) break;
    if (collaborationsOnly && (!isCollaboration(option) || option.authors.length < 2)) continue;
    if (!belongsToShard(option.id) || testedIds.has(option.id)) continue;
    if (directions.every(surface => goalMet(surface) || option.authors.every(author => successes[surface].has(author)))) continue;
    testedIds.add(option.id);
    const candidate = {
      id: option.id, title: option.title, type: option.type || classifyType(option),
      related: option.related, directions: [], searches: [],
    };
    records.push(candidate);
    try {
      const searches = [...new Set([option.search, searchUrl(option.title), searchUrl(option.id)].filter(Boolean))];
      for (const url of searches) {
        const state = await open('search', url, item => Boolean(visibleMatch(item, option.id)), 2);
        const target = visibleMatch(state, option.id);
        candidate.searches.push({ url: state.url, target: target || null, controls: controls(state, option.id).length });
        if (!target || !controls(state, option.id).length) continue;
        const author = option.authors.slice().reverse().find(name => target.authors.includes(name)
          && directions.some(surface => !goalMet(surface) && !successes[surface].has(name)));
        if (!author) continue;
        candidate.search = state.url;
        candidate.author = author;
        break;
      }
      if (candidate.author) {
        for (const first of directions) {
          if (goalMet(first) || successes[first].has(candidate.author)) continue;
          await exercise(candidate, first, candidate.search, candidate.related);
          const phase = candidate.directions.at(-1);
          const status = phase.status;
          if (status === 'passed') {
            successes[first].add(candidate.author);
            successfulTypes[first].add(candidate.type);
          }
          t.diagnostic(`${candidate.id} ${candidate.author} ${first}: ${status}`);
          if (phase.clickAttempted && phase.removal?.status !== 'passed') {
            try {
              phase.cleanup = await removeInSettings(candidate, `${candidate.id}-${first}-cleanup`, true);
            } catch (error) {
              phase.cleanup = { status: 'test-error', error: String(error).split('\n')[0] };
            }
            if (!['passed', 'already-clear'].includes(phase.cleanup.status)) {
              cleanupFailed = true;
              break;
            }
          }
        }
      } else {
        candidate.rejected = 'no matching author and control in live search';
      }
    } catch (error) {
      candidate.error = String(error).split('\n')[0];
    }
    await persist();
  }
  const unexpected = new Set(['still-visible', 'still-hidden-after-removal', 'hidden-without-inline-filter',
    'settings-remove-button-missing', 'settings-entry-still-present', 'author-button-missing', 'block-not-saved', 'test-error']);
  assert.deepEqual(records.flatMap(record => record.directions.filter(phase => unexpected.has(phase.status))
    .map(phase => `${record.id} ${phase.from}: ${phase.status}`)), []);
  for (const surface of directions) {
    assert.equal(successes[surface].size, limit, `${surface}: enough independent videos completed blocking and restoration`);
    if (!collaborationsOnly && !ids && totalShards === 1 && limit > 1) {
      assert(successfulTypes[surface].has('single'), 'at least one single-author video is required');
      assert(successfulTypes[surface].has('collaboration'), 'at least one collaboration is required');
    }
  }
});
