const assert = require("node:assert/strict");
const test = require("node:test");
const { startContent } = require("./support/content.cjs");

const authors = ["霧の工房", "Harbor Studio", "森と星"];
const videoId = "AbCdEf12345";
const links = authors.map((name, i) => `<a href="/@collab${i}">${name}</a>`).join("、");
const thumbnail = `<a id="thumbnail" href="/watch?v=${videoId}">Collaborating</a>`;
const lockup = metadata => `<yt-lockup-view-model id="target">${thumbnail}
  <yt-content-metadata-view-model><div class="ytContentMetadataViewModelMetadataRow">
    ${metadata}
    <span class="ytContentMetadataViewModelMetadataText" role="text" aria-label="128 人が視聴中">128 人が視聴中</span>
  </div></yt-content-metadata-view-model>
</yt-lockup-view-model>`;
const byline = entries => `<span class="ytContentMetadataViewModelMetadataText">${entries}</span>`;
const surfaces = [
  ["ホーム", "/", card => `<ytd-rich-grid-renderer><ytd-rich-item-renderer>${card}</ytd-rich-item-renderer></ytd-rich-grid-renderer>`],
  ["検索", "/results?search_query=collab", card => `<ytd-video-renderer>${card}</ytd-video-renderer>`],
  ["関連動画", "/watch?v=Z4hVGCWH1Kc", card => `<div id="related">${card}</div>`],
  ["チャンネル動画タブ", "/@example/videos", card => card],
  ["Shorts棚", "/results?search_query=short", card => `<grid-shelf-view-model>${card.replace("/watch?v=", "/shorts/")}</grid-shelf-view-model>`],
  ["履歴", "/feed/history", card => card],
  ["登録チャンネル", "/feed/subscriptions", card => card],
];
const control = `<ytd-video-renderer id="control"><ytd-channel-name><a href="/@control">Control</a></ytd-channel-name></ytd-video-renderer>`;

function hidden(item) {
  for (let node = item; node; node = node.parentElement) {
    if (node.style.display === "none") return true;
  }
  return false;
}

async function settled(page, condition) {
  for (let attempt = 0; attempt < 12; attempt++) {
    if (condition()) return;
    await page.settle();
  }
  assert(condition(), "the requested state was not applied");
}

const savedRelatedBylines = [
  ["アニメ公式【公式チャンネル】", "Night Music Official"],
  ["MUSIC LAB.", "NEON STREET"],
  ["アニメ公式【公式チャンネル】", "忘れないバンド"],
  ["MUSIC LAB.", "SUGAR TUNE"],
];

function savedRelatedCard(names, avatarCount = 2) {
  const avatars = Array.from({ length: avatarCount }, () => '<div><yt-avatar-shape></yt-avatar-shape></div>').join('');
  const collaboration = avatarCount ? `<yt-avatar-stack-view-model class="ytAvatarStackViewModelTappable" role="button">
    <div class="ytAvatarStackViewModelAvatars">${avatars}</div></yt-avatar-stack-view-model>` : '';
  return `<div id="related"><yt-lockup-view-model id="target">${thumbnail}${collaboration}
    <yt-content-metadata-view-model>
      <div class="ytContentMetadataViewModelMetadataRow">${byline(names.join('、'))}</div>
      <div class="ytContentMetadataViewModelMetadataRow" id="stats">
        <span class="ytContentMetadataViewModelMetadataText" aria-label="520万回視聴">520万</span>
        <span class="ytContentMetadataViewModelDelimiter"> </span>
        <span class="ytContentMetadataViewModelMetadataText" aria-label="2 年前">2 年前</span>
      </div>
    </yt-content-metadata-view-model></yt-lockup-view-model></div>` + control;
}

for (const [index, names] of savedRelatedBylines.entries()) {
  test(`保存HTMLの関連動画 ${index + 1}：連結名から投稿者ごとの×を付ける`, async t => {
    const page = startContent(savedRelatedCard(names), {}, `https://www.youtube.com/watch?v=${videoId}`);
    t.after(() => page.window.close());
    const { document } = page.window;
    document.documentElement.lang = 'ja';
    const target = document.querySelector('#target');
    const buttons = () => [...target.querySelectorAll('.block-btn')];
    await settled(page, () => buttons().length === names.length);
    assert.deepEqual(buttons().map(button => button.dataset.channelName), names);
    assert.deepEqual(buttons().map(button => button.nextElementSibling.textContent), names);
    assert.equal(document.querySelectorAll('#stats .block-btn').length, 0);
    for (const [i, name] of names.entries()) {
      buttons()[i].click();
      await settled(page, () => hidden(target));
      assert.deepEqual(page.storage.blockedChannels, [name]);
      assert(!hidden(document.querySelector('#control')));
      page.window.chrome.storage.local.set({ blockedChannels: [] });
      await settled(page, () => !hidden(target));
    }
  });
}

for (const avatarCount of [0, 3]) {
  test(`関連動画：投稿者の根拠がない連結名は分けない（アバター ${avatarCount} 件）`, async t => {
    const names = ['書店', '珈琲店'];
    const page = startContent(savedRelatedCard(names, avatarCount), {}, `https://www.youtube.com/watch?v=${videoId}`);
    t.after(() => page.window.close());
    const target = page.window.document.querySelector('#target');
    await settled(page, () => target.querySelectorAll('.block-btn').length === 1);
    assert.equal(target.querySelector('.block-btn').dataset.channelName, names.join('、'));
  });
}

for (const [name, path, wrap] of surfaces) {
  test(`コラボ ${name}：同じ投稿者行の3リンクと各×の個別操作`, async t => {
    const page = startContent(wrap(lockup(byline(links))) + control, {}, `https://www.youtube.com${path}`);
    t.after(() => page.window.close());
    const doc = page.window.document;
    const target = doc.querySelector("#target");
    const originalLinks = [...target.querySelectorAll('a[href^="/@"]')];
    await settled(page, () => target.querySelectorAll(".block-btn").length > 0);
    const buttons = [...target.querySelectorAll(".block-btn")];
    assert.deepEqual(buttons.map(btn => btn.dataset.channelName), authors);
    for (const [i, button] of buttons.entries()) {
      assert.equal(button.nextElementSibling, originalLinks[i]);
      assert.equal(button.closest("a"), null);
      button.click();
      await settled(page, () => hidden(target));
      assert.deepEqual(page.storage.blockedChannels, [authors[i]]);
      assert(hidden(target));
      assert(!hidden(doc.querySelector("#control")));
      page.window.chrome.storage.local.set({ blockedChannels: [] });
      await settled(page, () => !hidden(target));
      assert(!hidden(target));
    }
    page.window.chrome.storage.local.set({ showCloseButton: false });
    await settled(page, () => target.querySelectorAll(".block-btn").length === 0);
    assert.equal(target.querySelectorAll(".block-btn").length, 0);
    page.window.chrome.storage.local.set({ showCloseButton: true, whitelistedChannels: [authors[1]] });
    await settled(page, () => target.querySelectorAll(".block-btn").length === 0);
    assert.equal(target.querySelectorAll(".block-btn").length, 0);
    assert(!hidden(target));
  });
}

test("再生投稿者欄の3リンクは元の行に個別の×を持ち、視聴ページを保持する", async t => {
  const page = startContent(`<ytd-video-owner-renderer id="owner"><ytd-channel-name>${links}</ytd-channel-name>
    </ytd-video-owner-renderer>` + lockup(byline(links)) + control, {}, `https://www.youtube.com/watch?v=${videoId}`);
  t.after(() => page.window.close());
  const doc = page.window.document;
  await page.settle();
  const buttons = [...doc.querySelectorAll("#owner .block-btn")];
  assert.deepEqual(buttons.map(btn => btn.dataset.channelName), authors);
  for (const [i, button] of buttons.entries()) {
    button.click();
    await settled(page, () => hidden(doc.querySelector("#target")));
    assert.deepEqual(page.storage.blockedChannels, [authors[i]]);
    assert(!hidden(doc.querySelector("#owner")));
    assert(hidden(doc.querySelector("#target")));
    assert(!hidden(doc.querySelector("#control")));
    page.window.chrome.storage.local.set({ blockedChannels: [] });
    await settled(page, () => !hidden(doc.querySelector("#target")));
  }
});

test("Lockupの元の省略ボタンで開いた一覧に全投稿者の×が付き、指定した1人だけ保存する", async t => {
  const page = startContent(lockup(byline('<a href="/@collab0">霧の工房</a>') +
    byline('<button id="native-more">他 2 チャンネル</button>')) + control);
  t.after(() => page.window.close());
  const { document } = page.window;
  const more = document.querySelector("#native-more");
  more.addEventListener("click", () => {
    const dialog = document.createElement("yt-dialog-view-model");
    dialog.innerHTML = authors.map((name, i) => `<yt-list-item-view-model><span class="ytListItemViewModelTitle"><a href="/@collab${i}">${name}</a></span></yt-list-item-view-model>`).join("");
    dialog.querySelectorAll("a").forEach(link => { link.getClientRects = () => [{ width: 50 }]; });
    document.body.append(dialog);
  });
  await page.settle();
  more.click();
  await page.settle();
  const buttons = [...document.querySelectorAll("yt-dialog-view-model .block-btn")];
  assert.deepEqual(buttons.map(btn => btn.dataset.channelName), authors);
  page.window.chrome.storage.local.set({ blockedChannels: [] });
  await page.settle();
  assert.deepEqual([...document.querySelectorAll("yt-dialog-view-model .block-btn")], buttons);
  buttons[2].click();
  await page.settle();
  assert.deepEqual(page.storage.blockedChannels, [authors[2]]);
  assert(hidden(document.querySelector("#target")));
  assert(!hidden(document.querySelector("#control")));
});

test("動画タブの実画面と同じ単一の名前行からチャンネル所有者と共同投稿者を区別する", async t => {
  const page = startContent(lockup(byline("Espen Helland and OMSYSTEM.Cameras")) + control, {},
    "https://www.youtube.com/@EspenHelland/videos");
  t.after(() => page.window.close());
  const doc = page.window.document;
  doc.documentElement.lang = "en";
  doc.title = "Espen Helland - YouTube";
  await page.settle();
  const buttons = [...doc.querySelectorAll("#target .block-btn")];
  assert.deepEqual(buttons.map(button => button.dataset.channelName), ["Espen Helland", "OMSYSTEM.Cameras"]);
  buttons[1].click();
  await page.settle();
  assert.deepEqual(page.storage.blockedChannels, ["OMSYSTEM.Cameras"]);
  assert(hidden(doc.querySelector("#target")));
  assert(!hidden(doc.querySelector("#control")));
});

test("文字だけの省略表示から、対象動画の公開コラボ一覧をオンデマンドで開く", async t => {
  const page = startContent(lockup(byline('<a href="/@collab0">霧の工房</a>') + byline("、他 2 チャンネル")) + control);
  t.after(() => page.window.close());
  const listItems = authors.map((name, index) => ({ listItemViewModel: {
    title: { content: name, commandRuns: [{ onTap: { innertubeCommand: {
      browseEndpoint: { browseId: "UC" + String(index).repeat(22) },
    } } }] },
  } }));
  const owner = { navigationEndpoint: { showDialogCommand: { panelLoadingStrategy: { inlineContent: {
    dialogViewModel: { customContent: { listViewModel: { listItems } } },
  } } } } };
  const state = { contents: { twoColumnWatchNextResults: { results: { results: { contents: [
    { videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: owner } } },
  ] } } } } };
  page.window.fetch = async url => {
    assert.equal(url.href, `https://www.youtube.com/watch?v=${videoId}`);
    return { ok: true, url: url.href, text: async () => `<script>var ytInitialData = ${JSON.stringify(state)};</script>` };
  };
  const doc = page.window.document;
  await settled(page, () => Boolean(doc.querySelector(".ycb-collaboration-roster")));
  const details = doc.querySelector(".ycb-collaboration-roster");
  details.open = true;
  await settled(page, () => details.querySelectorAll(".block-btn").length === 3);
  const buttons = [...details.querySelectorAll(".block-btn")];
  assert.deepEqual(buttons.map(button => button.dataset.channelName), authors);
  buttons[1].click();
  await settled(page, () => hidden(doc.querySelector("#target")));
  assert.deepEqual(page.storage.blockedChannels, [authors[1]]);
  assert(!hidden(doc.querySelector("#control")));
});
