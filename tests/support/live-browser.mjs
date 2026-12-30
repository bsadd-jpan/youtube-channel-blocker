import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, firefox } from 'playwright';

const firefoxAddon = 'yt-channel-blocker@yourdomain.dev';
export const wait = milliseconds => new Promise(done => setTimeout(done, milliseconds));

export async function readLiveCorpus(project) {
  if (process.env.YCB_LIVE !== '1') return [];
  const path = join(project, 'data', 'local', 'verified-collaborations.json');
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('No live collaboration data in data/local/verified-collaborations.json');
  }
}

function isVideoStream(url) {
  return url.hostname.endsWith('.googlevideo.com') || url.hostname === 'googlevideo.com' ||
    url.pathname === '/videoplayback';
}

export function blockVideoStreams(context) {
  return context.route(isVideoStream, route => route.abort());
}

export async function blockFirefoxVideoStreams(socket, command, fixture) {
  await command('session.subscribe', { events: ['network.beforeRequestSent'] });
  socket.addEventListener('message', event => {
    const { method, params } = JSON.parse(event.data);
    if (method !== 'network.beforeRequestSent' || !params.isBlocked) return;
    const { url, request } = params.request;
    const target = new URL(url);
    const localDocument = fixture && url === fixture.url && params.navigation;
    const blocked = isVideoStream(target) || (fixture && ['http:', 'https:'].includes(target.protocol));
    const action = localDocument ? 'network.provideResponse' : blocked ? 'network.failRequest' : 'network.continueRequest';
    const details = localDocument ? {
      request, statusCode: 200,
      headers: [{ name: 'Content-Type', value: { type: 'string', value: 'text/html; charset=utf-8' } }],
      body: { type: 'base64', value: Buffer.from(fixture.html, 'utf8').toString('base64') },
    } : { request };
    command(action, details).catch(error => {
      if (socket.readyState === WebSocket.OPEN && !/Blocked request with id .* not found/.test(error.message)) {
        console.warn('Firefox network interception did not complete');
      }
    });
  });
  const intercept = { phases: ['beforeRequestSent'] };
  if (!fixture) {
    intercept.urlPatterns = [{ type: 'pattern', pathname: '/videoplayback' }];
  }
  await command('network.addIntercept', intercept);
}

export async function setYouTubeLocale(observer, code) {
  function setLanguage(value) {
    document.cookie = 'PREF=; Path=/; Max-Age=0';
    document.cookie = 'PREF=; Path=/; Domain=.youtube.com; Max-Age=0';
    document.cookie = `PREF=hl=${encodeURIComponent(value)}; Path=/; Domain=.youtube.com; Secure; SameSite=Lax`;
    return true;
  }
  await observer.evaluate(`JSON.stringify((${setLanguage})(${JSON.stringify(code)}))`);
}

export async function observeFirefox(root, extension, { extensionPages = false, fixture } = {}) {
  const profile = join(root, 'profile');
  await mkdir(profile);
  const extensionOrigin = extensionPages ? randomUUID() : null;
  const prefs = { 'media.volume_scale': '0.0', 'media.autoplay.default': 5 };
  if (extensionOrigin) {
    prefs['extensions.webextensions.uuids'] = JSON.stringify({ [firefoxAddon]: extensionOrigin });
  }
  await writeFile(join(profile, 'user.js'), Object.entries(prefs)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`).join(''));
  const process = spawn(firefox.executablePath(), ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank'], {
    windowsHide: true,
  });
  let log = '';
  let socket;
  const closed = once(process, 'exit');
  async function close() {
    socket?.close();
    if (process.exitCode === null) process.kill();
    await closed;
  }
  try {
    process.stderr.on('data', chunk => { log += chunk; });
    for (let attempt = 0; attempt < 100 && !log.includes('WebDriver BiDi listening'); attempt++) await wait(100);
    const address = log.match(/WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/)?.[1];
    assert(address, log);
    socket = new WebSocket(`${address}/session`);
    await Promise.race([once(socket, 'open'), wait(10000).then(() => { throw new Error('Firefox BiDi socket did not open'); })]);
    let id = 0;
    async function command(method, params = {}) {
      const request = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.removeEventListener('message', receive);
          reject(new Error(`${method} timed out`));
        }, 30000);
        function receive(event) {
          const response = JSON.parse(event.data);
          if (response.id !== request) return;
          clearTimeout(timer);
          socket.removeEventListener('message', receive);
          if (response.type === 'error') reject(new Error(`${method}: ${response.message}`));
          else resolve(response.result);
        }
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id: request, method, params }));
      });
    }
    const version = await command('session.new', { capabilities: { alwaysMatch: { browserName: 'firefox' } } });
    await blockFirefoxVideoStreams(socket, command, fixture);
    const { contexts } = await command('browsingContext.getTree');
    const context = contexts[0]?.context;
    assert(context, 'Firefox did not expose the initial tab');
    async function install() {
      const addon = await command('webExtension.install', { extensionData: { type: 'path', path: extension } });
      assert.equal(addon.extension, firefoxAddon);
    }
    await install();
    await command('browsingContext.setViewport', { context, viewport: { width: 1440, height: 1000 } });
    const navigate = url => command('browsingContext.navigate', { context, url, wait: 'interactive' });
    async function evaluate(expression) {
      const result = await command('script.evaluate', { expression, target: { context }, awaitPromise: true });
      assert.equal(result.type, 'success', result.exceptionDetails?.text);
      return JSON.parse(result.result.value);
    }
    return {
      version: version.capabilities.browserVersion,
      navigate,
      evaluate,
      async navigateExtensionPage(name) {
        assert(extensionOrigin && ['popup.html', 'settings.html'].includes(name));
        await navigate(`moz-extension://${extensionOrigin}/${name}`);
      },
      async screenshot(path) {
        const shot = await command('browsingContext.captureScreenshot', { context });
        await writeFile(path, Buffer.from(shot.data, 'base64'));
      },
      click: ({ x, y }) => command('input.performActions', { context, actions: [{
        type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
          { type: 'pointerMove', x, y, origin: 'viewport' }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
        ],
      }] }),
      escape: () => command('input.performActions', { context, actions: [{ type: 'key', id: 'keyboard', actions: [
        { type: 'keyDown', value: '\uE00C' }, { type: 'keyUp', value: '\uE00C' },
      ] }] }),
      async reset() {
        await command('webExtension.uninstall', { extension: firefoxAddon });
        await install();
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function observeChromium(root, extension, extensionVersion, { channel = 'chromium' } = {}) {
  const context = await chromium.launchPersistentContext(join(root, 'profile'), {
    channel, headless: true, locale: 'en-US', viewport: { width: 1440, height: 1000 },
    args: ['--mute-audio', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    await blockVideoStreams(context);
    const service = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 20000 });
    assert.equal(await service.evaluate(() => chrome.runtime.getManifest().version), extensionVersion);
    const [page] = context.pages();
    return {
      version: context.browser()?.version(),
      focus: () => page.bringToFront(),
      navigate: url => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 }),
      async navigateExtensionPage(name) {
        assert(['popup.html', 'settings.html'].includes(name));
        const url = new URL(service.url());
        await page.goto(`${url.protocol}//${url.hostname}/${name}`);
      },
      evaluate: async expression => JSON.parse(await page.evaluate(expression)),
      screenshot: path => page.screenshot({ path }),
      click: ({ x, y }) => page.mouse.click(x, y),
      escape: () => page.keyboard.press('Escape'),
      list: () => service.evaluate(async () => (await chrome.storage.local.get('blockedChannels')).blockedChannels || []),
      reset: () => service.evaluate(() => chrome.storage.local.clear()),
      setLanguage: code => service.evaluate(language => chrome.storage.local.set({ language }), code),
      async openExtensionPage(name) {
        assert(['popup.html', 'settings.html'].includes(name));
        const extensionPage = await context.newPage();
        const url = new URL(service.url());
        await extensionPage.goto(`${url.protocol}//${url.hostname}/${name}`);
        return extensionPage;
      },
      close: () => context.close(),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}
