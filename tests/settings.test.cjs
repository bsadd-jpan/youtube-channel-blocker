const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { Blob } = require('node:buffer');
const { runInContext } = require('node:vm');
const { JSDOM } = require('jsdom');

const root = resolve(__dirname, '..');
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const flush = () => new Promise((done) => setImmediate(done));

function createStorage(initial) {
  const values = structuredClone(initial);
  const runtime = {
    optionsOpened: 0,
    openOptionsPage() { this.optionsOpened += 1; },
    onMessage: { addListener(listener) { runtime.onMessage.listener = listener; } },
  };
  let nextWriteError;
  const local = {
    get(keys, callback) {
      const names = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      const useDefaults = typeof keys === 'object' && !Array.isArray(keys);
      const result = Object.fromEntries(names.map((key) => [key, key in values ? values[key] : useDefaults ? keys[key] : undefined]));
      queueMicrotask(() => callback(structuredClone(result)));
    },
    set(update, callback) {
      const error = nextWriteError;
      nextWriteError = undefined;
      if (!error) Object.assign(values, structuredClone(update));
      queueMicrotask(() => {
        runtime.lastError = error;
        try { callback?.(); } finally { runtime.lastError = undefined; }
      });
    },
  };
  return {
    values,
    chrome: { runtime, storage: { local } },
    rejectNextWrite(message) { nextWriteError = { message }; },
  };
}

function createIndexedDB() {
  const lists = new Map();
  const failures = new Map();
  let initialized = false;

  function request(type, getResult) {
    const operation = {};
    queueMicrotask(() => {
      const failure = failures.get(type);
      if (failure) {
        operation.error = failure;
        operation.onerror();
      } else {
        operation.result = getResult();
        operation.onsuccess();
      }
    });
    return operation;
  }

  const store = {
    get(type) { return request('read', () => structuredClone(lists.get(type))); },
    put(record) { return request('write', () => lists.set(record.type, structuredClone(record))); },
  };
  const db = {
    objectStoreNames: { contains: () => initialized },
    createObjectStore() { initialized = true; },
    transaction() { return { objectStore: () => store }; },
  };
  return {
    indexedDB: {
      open() {
        const operation = request('open', () => db);
        if (!initialized && !failures.has('open')) {
          queueMicrotask(() => {
            if (!initialized) operation.onupgradeneeded({ target: { result: db } });
          });
        }
        return operation;
      },
    },
    lists,
    fail(type, message) { failures.set(type, new Error(message)); },
  };
}

async function openPage(t, page, initial = {}) {
  const dom = new JSDOM(read(page + '.html'), { runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;
  const run = (code) => runInContext(code, dom.getInternalVMContext());
  t.after(() => window.close());

  const storage = createStorage({ language: 'en', ...initial });
  const database = createIndexedDB();
  const alerts = [];
  const downloads = [];
  let downloadBlob;
  let fileInput;
  Object.defineProperty(window, 'indexedDB', { value: database.indexedDB });
  window.chrome = storage.chrome;
  window.Blob = Blob;
  window.alert = (message) => alerts.push(message);
  window.setTimeout = () => 0;
  window.URL.createObjectURL = (blob) => { downloadBlob = blob; return 'blob:download'; };
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () {
    downloads.push({ name: this.download, blob: downloadBlob });
  };
  const clickInput = window.HTMLInputElement.prototype.click;
  window.HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') fileInput = this;
    else clickInput.call(this);
  };
  window.FileReader = class {
    readAsText(file) {
      queueMicrotask(() => this.onload({ target: { result: file.text } }));
    }
  };

  if (document.readyState === 'loading') {
    await new Promise((done) => document.addEventListener('DOMContentLoaded', done, { once: true }));
  }
  for (const file of ['config.js', 'i18n.js', page + '.js']) {
    run(read(file));
  }
  document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await flush();

  function find(selector) {
    const node = document.querySelector(selector);
    assert.ok(node, 'Expected ' + selector + ' on ' + page + '.html');
    return node;
  }
  async function chooseFile(text) {
    assert.ok(fileInput, 'The import button must open a file picker');
    Object.defineProperty(fileInput, 'files', { value: [{ text }], configurable: true });
    fileInput.dispatchEvent(new window.Event('change'));
    await flush();
  }
  return { ...storage, database, window, document, alerts, downloads, find, chooseFile, run };
}

async function click(page, selector) {
  page.find(selector).click();
  await flush();
}

async function fill(page, selector, value) {
  const input = page.find(selector);
  input.value = value;
  input.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  await flush();
}

async function verifyDownload(page, filename, value) {
  const download = page.downloads.at(-1);
  assert.equal(download.name, filename);
  assert.deepEqual(JSON.parse(await download.blob.text()), value);
}

const simpleLists = [
  { key: 'blockedChannels', field: 'blockChannelInput', add: 'addBlockChannelBtn', search: 'searchInput', list: 'blockListContainer', limit: 100_000 },
  { key: 'blockedComments', field: 'commentUserInput', add: 'addCommentUserBtn', search: 'commentSearchInput', list: 'commentListContainer', limit: 50_000 },
  { key: 'whitelistedChannels', field: 'whitelistChannelInput', add: 'addWhitelistChannelBtn', search: 'whitelistSearchInput', list: 'whitelistContainer', limit: 50_000 },
];

for (const { key, field, add, search, list, limit } of simpleLists) {
  test('Settings ' + key + ': add, duplicate, blank, search, cancel, edit, remove and limit', async (t) => {
    const page = await openPage(t, 'settings');
    await click(page, '#' + add);
    assert.equal(page.values[key], undefined);

    await fill(page, '#' + field, '  Azalea Studio  ');
    await click(page, '#' + add);
    await fill(page, '#' + field, 'Elm Sound');
    await click(page, '#' + add);
    await fill(page, '#' + field, 'Azalea Studio');
    await click(page, '#' + add);
    assert.deepEqual(page.values[key], ['Azalea Studio', 'Elm Sound']);
    assert.ok(page.find('#status').classList.contains('error'));

    await fill(page, '#' + search, 'azalea');
    assert.equal(page.find('#' + list).querySelectorAll('li button.editBtn').length, 1);
    await click(page, '#' + list + ' .editBtn');
    await click(page, '#' + list + ' .cancelBtn');
    assert.deepEqual(page.values[key], ['Azalea Studio', 'Elm Sound']);

    await click(page, '#' + list + ' .editBtn');
    await fill(page, '#' + list + ' li input', 'Azalea Film');
    await click(page, '#' + list + ' .saveBtn');
    assert.deepEqual(page.values[key], ['Azalea Film', 'Elm Sound']);
    await click(page, '#' + list + ' .removeBtn');
    assert.deepEqual(page.values[key], ['Elm Sound']);
    assert.match(page.find('#' + list).textContent, /No match/);

    page.values[key] = Array.from({ length: limit }, (_, index) => 'Entry ' + index);
    await fill(page, '#' + field, 'Overflow');
    await click(page, '#' + add);
    assert.equal(page.values[key].length, limit);
    assert.ok(page.find('#status').classList.contains('error'));
    assert.equal(page.find('#' + field).value, 'Overflow');
  });
}

const keywordLists = [
  { key: 'channelKeywordSets', field: 'channelFilter', add: 'addChannelFilterBtn', search: 'channelFilterSearchInput', list: 'channelFilterListContainer', length: 10 },
  { key: 'titleKeywordSets', field: 'keyword', add: 'addKeywordBtn', search: 'keywordSearchInput', list: 'keywordListContainer', length: 30 },
];

for (const { key, field, add, search, list, length } of keywordLists) {
  test('Settings ' + key + ': add, trim, duplicate, search, cancel, edit, remove and limits', async (t) => {
    const page = await openPage(t, 'settings');
    await click(page, '#' + add);
    assert.equal(page.values[key], undefined);
    await fill(page, '#' + field + '1', 'x'.repeat(length + 1));
    assert.equal(page.find('#' + field + '1').value, 'x'.repeat(length));
    assert.ok(page.find('#status').classList.contains('error'));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await fill(page, '#' + field + '1', '  Night ');
      await fill(page, '#' + field + '2', 'Clip');
      await click(page, '#' + add);
    }
    assert.deepEqual(page.values[key], [['Night', 'Clip']]);
    await fill(page, '#' + search, 'absent');
    assert.match(page.find('#' + list).textContent, /No match/);
    await fill(page, '#' + search, 'night');
    await click(page, '#' + list + ' .editBtn');
    await click(page, '#' + list + ' .cancelBtn');
    assert.deepEqual(page.values[key], [['Night', 'Clip']]);
    await click(page, '#' + list + ' .editBtn');
    await fill(page, '#' + list + ' li input:first-child', 'Day');
    await click(page, '#' + list + ' .saveBtn');
    assert.deepEqual(page.values[key], [['Day', 'Clip']]);
    await fill(page, '#' + search, 'day');
    await click(page, '#' + list + ' .removeBtn');
    assert.deepEqual(page.values[key], []);

    page.values[key] = Array.from({ length: 10_000 }, (_, index) => [String(index)]);
    await fill(page, '#' + field + '1', 'Overflow');
    await click(page, '#' + add);
    assert.equal(page.values[key].length, 10_000);
    assert.ok(page.find('#status').classList.contains('error'));
  });
}

test('Settings: all tabs, disclosures, links, language and five switches', async (t) => {
  const page = await openPage(t, 'settings');
  const tabs = ['list', 'channel-filter', 'keywords', 'blocked-comments', 'whitelist', 'advanced-settings',
    'import-export', 'hide-shorts', 'language', 'help', 'donation'];
  for (const name of tabs) {
    await click(page, '#tab-' + name);
    assert.ok(page.find('#tab-' + name).classList.contains('active'));
    assert.equal(page.find('#section-' + name).style.display, 'block');
    for (const other of tabs.filter((tab) => tab !== name)) {
      assert.equal(page.find('#section-' + other).style.display, 'none');
    }
  }

  await click(page, '#tab-help');
  const disclosures = [...page.document.querySelectorAll('.accordion-title')];
  assert.equal(disclosures.length, 9);
  for (const button of disclosures) {
    button.click();
    assert.equal(button.nextElementSibling.style.display, 'block');
    assert.equal(disclosures.filter((item) => item.nextElementSibling.style.display === 'block').length, 1);
    button.click();
    assert.equal(button.nextElementSibling.style.display, 'none');
  }

  await click(page, '#tab-donation');
  for (const link of ['#paypal-button', '#kofi-button']) assert.equal(page.find(link).protocol, 'https:');
  await click(page, '#tab-language');
  const englishTitle = page.find('#section-language h2').textContent;
  await click(page, '#lang-ja');
  assert.equal(page.values.language, 'ja');
  assert.notEqual(page.find('#section-language h2').textContent, englishTitle);
  await click(page, '#lang-en');
  assert.equal(page.values.language, 'en');
  assert.equal(page.find('#section-language h2').textContent, englishTitle);

  await click(page, '#tab-hide-shorts');
  const switches = [
    ['hideShorts', 'hideShortsFlag', false],
    ['whitelistBypass', 'whitelistBypassAll', true],
    ['whitelistHideShorts', 'whitelistHideShorts', false],
    ['showBlockPopup', 'showBlockPopup', true],
    ['showCloseButton', 'showCloseButton', true],
  ];
  for (const [id, key, defaultValue] of switches) {
    const selector = '#' + id + 'Button';
    assert.equal(page.find(selector).classList.contains('on'), defaultValue);
    await click(page, selector);
    assert.equal(page.values[key], !defaultValue, key + ' must switch on its first click');
    assert.equal(page.find(selector).classList.contains('on'), !defaultValue);
    await click(page, selector);
    assert.equal(page.values[key], defaultValue);
  }
});

test('Settings: backup and restore every list, preserving state on invalid files and overflow', async (t) => {
  const page = await openPage(t, 'settings');
  await click(page, '#tab-import-export');
  const backups = [
    ['Channels', 'blockedChannels', 'blocked_channels_backup.json', ['Spruce Audio', 'Birch Post'], 100_000],
    ['TitleKeywords', 'titleKeywordSets', 'title_keyword_ng_backup.json', [['Day', 'Long']], null],
    ['ChannelKeywords', 'channelKeywordSets', 'channel_keyword_ng_backup.json', [['Maple', 'Art']], null],
    ['BlockedComments', 'blockedComments', 'blocked_comments_users_backup.json', ['Pine Voice'], 50_000],
    ['Whitelist', 'whitelistedChannels', 'whitelist_backup.json', ['Cedar Travel'], 50_000],
  ];
  for (const [suffix, key, filename, value, limit] of backups) {
    await click(page, '#import' + suffix + 'Btn');
    await page.chooseFile(JSON.stringify(value));
    assert.deepEqual(page.values[key], value);
    assert.ok(page.find('#status').classList.contains('success'));
    await click(page, '#export' + suffix + 'Btn');
    await verifyDownload(page, filename, value);
    for (const badInput of ['{', '[7]', '{"entry": []}']) {
      await click(page, '#import' + suffix + 'Btn');
      await page.chooseFile(badInput);
      assert.deepEqual(page.values[key], value);
      assert.ok(page.find('#status').classList.contains('error'));
    }
    if (limit) {
      await click(page, '#import' + suffix + 'Btn');
      await page.chooseFile(JSON.stringify(Array(limit + 1).fill('Overflow')));
      assert.deepEqual(page.values[key], value);
      assert.ok(page.find('#status').classList.contains('error'));
    }
  }
});

test('Settings and background: both regex tabs persist independently and handle limits and database errors', async (t) => {
  const page = await openPage(t, 'settings');
  await click(page, '#tab-advanced-settings');
  assert.equal(page.find('#advancedSubtabs').style.display, 'block');
  assert.ok(page.find('#channelRegex').classList.contains('active'));
  assert.match(page.find('#regexSectionTitle').textContent, /Channel/i);
  const values = [['channelRegex', '/^Spruce/i'], ['titleRegex', '/Moon$/']];
  for (const [key, pattern] of values) {
    await click(page, '#' + key);
    assert.match(page.find('#advancedTabContent ul').textContent, /No matching patterns/);
    await click(page, '#regexAddBtn');
    assert.equal(page.database.lists.has(key), false);
    await fill(page, '#regexAddInput', 'x'.repeat(201));
    await click(page, '#regexAddBtn');
    assert.match(page.alerts.at(-1), /200/);
    await fill(page, '#regexAddInput', pattern);
    await click(page, '#regexAddBtn');
    await fill(page, '#regexAddInput', pattern);
    await click(page, '#regexAddBtn');
    assert.deepEqual(page.database.lists.get(key).list, [pattern]);
    await fill(page, '#regexSearchInput', 'absent');
    assert.match(page.find('#advancedTabContent ul').textContent, /No matching patterns/);
    await fill(page, '#regexSearchInput', '');
    await click(page, '#advancedTabContent .editBtn');
    const cancel = [...page.find('#advancedTabContent li').querySelectorAll('button')]
      .find((button) => button.textContent === page.run("t('cancel', 'en')"));
    assert.ok(cancel, 'Regex editing must provide a cancel action');
    cancel.click();
    assert.deepEqual(page.database.lists.get(key).list, [pattern]);
    await click(page, '#advancedTabContent .editBtn');
    await fill(page, '#advancedTabContent li input', '/edited/');
    await click(page, '#advancedTabContent li button:first-child');
    assert.deepEqual(page.database.lists.get(key).list, ['/edited/']);
    await click(page, '#advancedTabContent .removeBtn');
    assert.deepEqual(page.database.lists.get(key).list, []);

    page.database.lists.set(key, { type: key, list: Array.from({ length: 5000 }, (_, index) => '/' + index + '/') });
    await fill(page, '#regexAddInput', '/Overflow/');
    await click(page, '#regexAddBtn');
    assert.match(page.alerts.at(-1), /5000/);
    assert.equal(page.database.lists.get(key).list.length, 5000);
  }

  page.run(read('background.js'));
  const listener = page.chrome.runtime.onMessage.listener;
  const message = (input) => new Promise((done) => assert.equal(listener(input, {}, done), true));

  assert.equal(listener({ action: 'unrecognized' }, {}, () => assert.fail('Unexpected response')), undefined);
  assert.equal(listener(null, {}, () => assert.fail('Unexpected response')), undefined);
  for (const [type, pattern] of values) {
    assert.equal((await message({ action: 'setRegexList', type, list: [pattern] })).ok, true);
    const response = await message({ action: 'getRegexList', type });
    assert.equal(response.ok, true);
    assert.deepEqual(Array.from(response.list), [pattern]);
  }
  assert.deepEqual(Array.from((await message({ action: 'getRegexList', type: 'empty' })).list), []);
  for (const [type, action] of [['read', 'getRegexList'], ['write', 'setRegexList'], ['open', 'getRegexList']]) {
    page.database.fail(type, 'Database ' + type + ' unavailable');
    const response = await message({ action, type: 'channelRegex', list: [] });
    assert.equal(response.ok, false);
    assert.equal(response.error, 'Database ' + type + ' unavailable');
  }
});

test('Popup: read, save, remove, toggle, back up, restore and open settings', async (t) => {
  const page = await openPage(t, 'popup', { blockedChannels: ['Bamboo Lab', 'Juniper Film'] });
  const buttons = [...page.document.querySelectorAll('button')];
  const byLabel = (label) => {
    const button = buttons.find((item) => item.textContent === label);
    assert.ok(button, 'Expected popup button ' + label);
    return button;
  };
  const press = async (label) => { byLabel(label).click(); await flush(); };
  const list = page.find('#blockList');
  assert.equal(list.value, 'Bamboo Lab\nJuniper Film');
  list.value = '  Birch Media \n\n Cedar Tape  ';
  await click(page, '#save');
  assert.deepEqual(page.values.blockedChannels, ['Birch Media', 'Cedar Tape']);
  await press('Remove Last');
  assert.equal(list.value, 'Birch Media');
  await press('Export');
  await verifyDownload(page, 'blocked_channels_backup.json', ['Birch Media']);
  await press('Remove Last');
  await press('Remove Last');
  assert.deepEqual(page.values.blockedChannels, []);
  assert.match(page.document.body.textContent, /list is empty/i);
  await press('Import');
  await page.chooseFile('["Fir Motion","Cypress Desk"]');
  assert.equal(list.value, 'Fir Motion\nCypress Desk');
  const invalidBackups = [
    ['{', 'importFail'],
    ['{}', 'importFail'],
    ['[7]', 'importFail'],
    [JSON.stringify(Array(100_001).fill('Overflow')), 'importListLimit'],
  ];
  for (const [badInput, errorKey] of invalidBackups) {
    await press('Import');
    await page.chooseFile(badInput);
    assert.deepEqual(page.values.blockedChannels, ['Fir Motion', 'Cypress Desk']);
    assert.ok(page.document.body.textContent.includes(page.run('t(' + JSON.stringify(errorKey) + ', "en")')));
  }
  list.value = Array(100_001).fill('Overflow').join('\n');
  await click(page, '#save');
  assert.deepEqual(page.values.blockedChannels, ['Fir Motion', 'Cypress Desk']);
  const switchButton = byLabel(page.run("t('blockerOn', 'en')"));
  switchButton.click();
  await flush();
  assert.equal(page.values.blockerEnabled, false);
  switchButton.click();
  await flush();
  assert.equal(page.values.blockerEnabled, true);
  await press('Settings');
  assert.equal(page.chrome.runtime.optionsOpened, 1);
  await press(page.run("t('langSwitch', 'en')"));
  assert.equal(page.values.language, 'ja');
  assert.equal(page.find('#save').textContent, page.run("t('save', 'ja')"));
});

test('Popup: storage write failure retains input and shows an error before retrying', async (t) => {
  const page = await openPage(t, 'popup', { blockedChannels: ['Fir Motion', 'Cypress Desk'] });
  const list = page.find('#blockList');
  list.value = 'Saved after retry';
  page.rejectNextWrite('Storage unavailable');
  await click(page, '#save');
  assert.deepEqual(page.values.blockedChannels, ['Fir Motion', 'Cypress Desk']);
  assert.match(page.document.body.textContent, /Failed to save/);
  assert.equal(list.value, 'Saved after retry');
  await click(page, '#save');
  assert.deepEqual(page.values.blockedChannels, ['Saved after retry']);
});
