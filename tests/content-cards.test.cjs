const assert = require("node:assert/strict");
const test = require("node:test");
const { startContent } = require("./support/content.cjs");
const { viewerRows } = require("./support/viewer-fixture.cjs");
const youtubeLanguages = require('./support/youtube-languages.json');

const channels = [
  "North Coast Studio", "山と珈琲", "L'Atelier Vert", "雨の標本", "Fjord Radio",
  "Patio Science", "Botánica Clara", "노을 작업실", "夜の図書室", "Morning Circuit",
  "Moss & Marble", "سفر هادئ",
];
const title = name => `A film by ${name}`;

function sampleChannels(seed) {
  const choices = [...channels];
  const selected = [];
  while (selected.length < 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    selected.push(choices.splice(seed % choices.length, 1)[0]);
  }
  return selected;
}

function legacyCard(tag, id, name) {
  return `<${tag} id="${id}"><a class="thumbnail" href="/watch?v=${id}"></a>
    <a id="video-title">${title(name)}</a>
    <ytd-channel-name><span id="text"><a href="/@creator${id}">${name}</a></span></ytd-channel-name></${tag}>`;
}

function lockup(id, name, type = "wiz", link = true) {
  const styles = {
    wiz: ["yt-content-metadata-view-model-wiz__metadata-row", "yt-content-metadata-view-model-wiz__metadata-text", "yt-lockup-metadata-view-model-wiz__title"],
    modern: ["yt-content-metadata-view-model__metadata-row", "yt-content-metadata-view-model__metadata-text", "yt-lockup-metadata-view-model__title"],
    camel: ["ytContentMetadataViewModelMetadataRow", "ytContentMetadataViewModelMetadataText", "ytLockupMetadataViewModelTitle"],
  };
  const [row, text, titleClass] = styles[type];
  return `<yt-lockup-view-model id="${id}"><a class="${titleClass}" href="/watch?v=${id}">${title(name)}</a>
    <yt-content-metadata-view-model><div class="${row}"><span class="${text}">${link ? `<a href="/@creator${id}">${name}</a>` : name}</span></div></yt-content-metadata-view-model>
    </yt-lockup-view-model>`;
}

const surfaces = [
  { name: "home legacy", path: "/", wrap: cards => `<ytd-rich-grid-renderer>${cards}</ytd-rich-grid-renderer>`, card: (id, name) => legacyCard("ytd-rich-item-renderer", id, name) },
  { name: "home Lockup", path: "/", wrap: cards => `<ytd-rich-grid-renderer>${cards}</ytd-rich-grid-renderer>`, card: (id, name) => `<ytd-rich-item-renderer>${lockup(id, name)}</ytd-rich-item-renderer>` },
  { name: "search videos", path: "/results?search_query=film", card: (id, name) => legacyCard("ytd-video-renderer", id, name) },
  { name: "search video Lockup", path: "/results?search_query=film", card: (id, name) => `<ytd-video-renderer is-search lockup="true" use-search-ui>${lockup(id, name)}</ytd-video-renderer>` },
  { name: "search channels", path: "/results?sp=EgIQAg%3D%3D", card: (id, name) => legacyCard("ytd-channel-renderer", id, name) },
  { name: "watch related Lockup", path: "/watch?v=main", card: (id, name) => lockup(id, name, "modern", false) },
  { name: "watch compact related", path: "/watch?v=main", card: (id, name) => legacyCard("ytd-compact-video-renderer", id, name) },
  { name: "watch history", path: "/feed/history", card: (id, name) => lockup(id, name, "camel") },
  { name: "subscriptions", path: "/feed/subscriptions", card: (id, name) => lockup(id, name) },
];

function isHidden(element) {
  for (let node = element; node; node = node.parentElement) {
    if (node.style.display === "none") return true;
  }
  return false;
}

function blocksButtonFor(card, name) {
  const buttons = card.querySelectorAll("button.block-btn");
  assert.equal(buttons.length, 1, `${name}: one × on the matching card`);
  assert.equal(buttons[0].textContent, "×");
  assert.equal(buttons[0].nextElementSibling?.textContent.trim(), name, `${name}: × directly precedes its channel`);
  assert.equal(buttons[0].closest("a"), null, "the button is outside navigation links");
  return buttons[0];
}

for (const [index, surface] of surfaces.entries()) {
  const seed = 20261210 + index;
  test(`${surface.name}: four seeded creator samples, exact placement, click, save and hide (seed ${seed})`, async t => {
    const names = sampleChannels(seed);
    const cards = names.map((name, i) => surface.card(`card${i}`, name)).join("");
    const page = startContent(surface.wrap ? surface.wrap(cards) : cards, {
      blockedChannels: [names[2]], whitelistedChannels: [names[3]],
    }, `https://www.youtube.com${surface.path}`);
    t.after(() => page.window.close());
    await page.settle();
    const nodes = names.map((_, i) => page.window.document.getElementById(`card${i}`));
    const click = nodes.slice(0, 2).map((node, i) => blocksButtonFor(node, names[i]));
    assert.deepEqual(nodes.map(isHidden), [false, false, true, false]);
    assert.equal(nodes[3].querySelector(".block-btn"), null, "whitelisted channel has no ×");
    for (const [i, button] of click.entries()) {
      assert.equal(button.dispatchEvent(new page.window.MouseEvent("click", { bubbles: true, cancelable: true })), false);
      await page.settle();
      assert.deepEqual(page.storage.blockedChannels, [names[2], ...names.slice(0, i + 1)]);
      assert.equal(isHidden(nodes[i]), true);
      assert.equal(isHidden(nodes[3]), false);
    }
    assert.equal(page.writes, 2);
    page.window.chrome.storage.local.set({ blockedChannels: [] });
    await page.settle();
    assert.deepEqual(nodes.map(isHidden), [false, false, false, false]);
  });
}

test("initialization waits for the body and still inserts a clickable ×", async t => {
  const page = startContent(legacyCard("ytd-video-renderer", "video", "山と珈琲"), {}, undefined, { beforeBody: true });
  t.after(() => page.window.close());
  assert.equal(page.window.document.body, null);
  page.attachBody();
  await page.settle();
  const card = page.window.document.getElementById("video");
  blocksButtonFor(card, "山と珈琲").click();
  await page.settle();
  assert.equal(isHidden(card), true);
});

test("search Lockup uses the linked author even when the view count is in another row", async t => {
  const names = sampleChannels(4562).slice(0, 3);
  const html = names.map((name, i) => `<ytd-video-renderer is-search lockup="true">
    <yt-lockup-view-model id="view${i}">
      <yt-content-metadata-view-model>
        <div class="yt-content-metadata-view-model-wiz__metadata-row">
          <span class="yt-content-metadata-view-model-wiz__metadata-text">11K</span>
        </div>
        <div><a href="/@author${i}">${name}</a></div>
      </yt-content-metadata-view-model>
    </yt-lockup-view-model>
  </ytd-video-renderer>`).join("");
  const page = startContent(html);
  t.after(() => page.window.close());
  await page.settle();
  const cards = names.map((_, i) => page.window.document.getElementById(`view${i}`));
  const buttons = cards.map((card, i) => blocksButtonFor(card, names[i]));
  buttons[0].click();
  await page.settle();
  assert.deepEqual(page.storage.blockedChannels, [names[0]]);
  assert.deepEqual(cards.map(isHidden), [true, false, false]);
});

test("search uses the displayed author when a dormant Lockup and a second byline also exist", async t => {
  const names = sampleChannels(5512);
  const html = names.slice(0, 3).map((name, i) => `<ytd-video-renderer id="active${i}" is-search lockup="true">
    <div hidden>${lockup(`dormant${i}`, names[3])}</div>
    <div style="display:none"><ytd-channel-name><a href="/@other">${names[3]}</a></ytd-channel-name></div>
    <div id="byline-container"><ytd-channel-name><span id="text"><a href="/@real${i}">${name}</a></span></ytd-channel-name></div>
    <div class="alternate-byline" hidden><ytd-channel-name><a href="/@real${i}">${name}</a></ytd-channel-name></div>
  </ytd-video-renderer>`).join("");
  const page = startContent(html);
  t.after(() => page.window.close());
  await page.settle();
  const cards = names.slice(0, 3).map((_, i) => page.window.document.getElementById(`active${i}`));
  cards.forEach((card, i) => blocksButtonFor(card, names[i]));
  cards[0].querySelector("#byline-container").hidden = true;
  const alternate = cards[0].querySelector(".alternate-byline");
  alternate.hidden = false;
  await page.settle();
  const activeButton = blocksButtonFor(cards[0], names[0]);
  assert.equal(activeButton.closest(".alternate-byline"), alternate);
  activeButton.click();
  await page.settle();
  assert.deepEqual(page.storage.blockedChannels, [names[0]]);
  assert.deepEqual(cards.map(isHidden), [true, false, false]);
});

test("channel carousel stats and badges never get a ×; title and explicit authors still work", async t => {
  const metadata = ["2.5K", "8K", "6.1K", "4.3K", "3.9K", "CC", "120K\n8d ago\nCC"];
  const html = metadata.map((label, i) => `<yt-lockup-view-model id="count${i}">
    <a class="yt-lockup-metadata-view-model-wiz__title">${i === 0 ? "Blocked title" : "Visible title"}</a>
    <div class="yt-content-metadata-view-model-wiz__metadata-row">
      <span class="yt-content-metadata-view-model-wiz__metadata-text">${label}</span>
    </div>
  </yt-lockup-view-model>`).join("") + lockup("author", "山と珈琲");
  const page = startContent(html, { blockedChannels: metadata, titleKeywordSets: [["blocked"]] }, "https://www.youtube.com/@fixture");
  t.after(() => page.window.close());
  await page.settle();
  for (const i of metadata.keys()) {
    const card = page.window.document.getElementById(`count${i}`);
    assert.equal(card.querySelector(".block-btn"), null);
    assert.equal(isHidden(card), i === 0);
  }
  const authored = page.window.document.getElementById("author");
  blocksButtonFor(authored, "山と珈琲").click();
  await page.settle();
  assert.equal(isHidden(authored), true);
});

test("collaboration buttons bind to the correct creators and hiding either hides every matching copy", async t => {
  const [host, guest, other] = sampleChannels(441);
  const collab = id => `<yt-lockup-view-model id="${id}"><yt-avatar-stack-view-model></yt-avatar-stack-view-model>
    <div class="yt-content-metadata-view-model-wiz__metadata-row">
      <span class="yt-content-metadata-view-model-wiz__metadata-text"><a href="/@host">${host}</a></span>
      <span class="yt-content-metadata-view-model-wiz__metadata-text">and ${guest}</span>
    </div></yt-lockup-view-model>`;
  const page = startContent(collab("one") + collab("two") + lockup("control", other));
  t.after(() => page.window.close());
  const { document } = page.window;
  await page.settle();
  const buttons = [...document.querySelectorAll("#one .block-btn")];
  assert.deepEqual(buttons.map(button => button.nextElementSibling.textContent.trim()), [host, guest]);
  buttons[1].click();
  await page.settle();
  assert.deepEqual(page.storage.blockedChannels, [guest]);
  assert.equal(isHidden(document.getElementById("one")), true);
  assert.equal(isHidden(document.getElementById("two")), true);
  assert.equal(isHidden(document.getElementById("control")), false);
});

test("mixed channel-page metadata keeps the authors and excludes view count, badges and age", async t => {
  const html = `<yt-lockup-view-model id="mixed"><yt-content-metadata-view-model>
    <div class="ytContentMetadataViewModelMetadataRow" role="group">
      <span class="ytContentMetadataViewModelMetadataText">Studio A</span>
      <span class="ytContentMetadataViewModelDelimiter" aria-hidden="true"></span>
      <span class="ytContentMetadataViewModelMetadataText">and Studio B</span>
      <span class="ytContentMetadataViewModelMetadataText" aria-label="134 thousand views">134K</span>
      <span class="ytContentMetadataViewModelMetadataText" aria-label="2 months ago">2mo ago</span>
    </div></yt-content-metadata-view-model></yt-lockup-view-model>`;
  const page = startContent(html, {}, "https://www.youtube.com/@owner/videos");
  t.after(() => page.window.close());
  await page.settle();
  const item = page.window.document.getElementById('mixed');
  const buttons = Array.from(item.querySelectorAll('.block-btn'));
  assert.deepEqual(buttons.map(button => button.nextElementSibling.textContent.trim()), ['Studio A', 'Studio B']);
  buttons[1].click();
  await page.settle();
  assert.deepEqual(page.storage.blockedChannels, ['Studio B']);
  assert(isHidden(item));
});

test("single live cards keep their native author link and never treat viewer counts as collaborators", async t => {
  const viewers = viewerRows;
  const names = viewers.map((_, index) => `検証用チャンネル ${index + 1}`);
  const cards = viewers.map(([text, label], index) => `<yt-lockup-view-model id="live${index}">
    <yt-content-metadata-view-model><div class="ytContentMetadataViewModelMetadataRow" role="group">
      <span class="ytContentMetadataViewModelMetadataText"><span>
        <a href="/@live${index}" force-new-state="true" tabindex="0">${names[index]}</a>
      </span></span>
      <span class="ytContentMetadataViewModelDelimiter" aria-hidden="true"></span>
      <span class="ytContentMetadataViewModelMetadataText" role="text" aria-label="${label}">${text}</span>
    </div></yt-content-metadata-view-model></yt-lockup-view-model>`);
  const page = startContent(cards.join("") + lockup("control", "Other creator"), {}, "https://www.youtube.com/");
  t.after(() => page.window.close());
  const { document } = page.window;
  const nativeLinks = names.map((_, index) => document.querySelector(`a[href="/@live${index}"]`));
  await page.settle();

  for (const [index, name] of names.entries()) {
    const card = document.getElementById(`live${index}`);
    const button = blocksButtonFor(card, name);
    assert.equal(button.nextElementSibling, nativeLinks[index], "the original YouTube anchor remains in use");
    assert.equal(card.querySelector(".ycb-original-byline, .ycb-collaboration-names"), null);
    assert.equal(card.querySelector('[role="text"]').textContent, viewers[index][0]);
    button.click();
    await page.settle();
    assert(isHidden(card));
    assert(!isHidden(document.getElementById("control")));
  }
  assert.deepEqual(page.storage.blockedChannels, names);
});

test("the Japanese collapsed collaborator count stays out of the channel block targets", async t => {
  const html = `<yt-lockup-view-model id="collapsed">
    <yt-avatar-stack-view-model></yt-avatar-stack-view-model>
    <yt-content-metadata-view-model><div class="ytContentMetadataViewModelMetadataRow">
      <span class="ytContentMetadataViewModelMetadataText"><a href="/@host">Studio A</a></span>
      <span class="ytContentMetadataViewModelMetadataText" aria-label="他 3 チャンネルとコラボレーション">、 他 3 チャンネル</span>
      <span class="ytContentMetadataViewModelMetadataText" role="text" aria-label="3万回視聴">3万</span>
    </div></yt-content-metadata-view-model></yt-lockup-view-model>`;
  const page = startContent(html);
  t.after(() => page.window.close());
  page.window.document.documentElement.lang = "ja";
  await page.settle();
  const card = page.window.document.getElementById("collapsed");
  blocksButtonFor(card, "Studio A");
  assert.equal(card.querySelector('[aria-label="他 3 チャンネルとコラボレーション"]').textContent.trim(), "、 他 3 チャンネル");
});

test('blocks a compact collaboration copy when the selected author came from the expanded roster', async t => {
  const html = `<ytd-video-renderer id="collapsed"><a href="/watch?v=12345678901">Collaboration</a>
    <ytd-channel-name><a href="/@host">Visible host</a></ytd-channel-name></ytd-video-renderer>
    <yt-lockup-view-model id="noByline"><a href="/watch?v=12345678901">18K</a></yt-lockup-view-model>
    <ytd-video-renderer id="control"><a href="/watch?v=12345678902">Control</a>
    <ytd-channel-name><a href="/@host">Visible host</a></ytd-channel-name></ytd-video-renderer>`;
  const page = startContent(html, {
    blockedChannels: ['Hidden guest'], blockedCollaborationAuthors: { '12345678901': ['Hidden guest'] },
  });
  t.after(() => page.window.close());
  await page.settle();
  const { document } = page.window;
  for (const id of ['collapsed', 'noByline']) assert(isHidden(document.getElementById(id)));
  assert(!isHidden(document.getElementById('control')));
  assert.equal(document.querySelector('#noByline .block-btn'), null);
  page.window.chrome.storage.local.set({ blockedChannels: [] });
  await page.settle();
  for (const id of ['collapsed', 'noByline']) assert(!isHidden(document.getElementById(id)));
});

test('all 83 YouTube display locales preserve named collaborators and ignore statistics in renderer fixtures', async t => {
  assert.equal(new Set(youtubeLanguages.map(({ code }) => code)).size, 83);
  const page = startContent('');
  t.after(() => page.window.close());
  const { window } = page;
  const { document } = window;
  await page.settle();
  for (const { code } of youtubeLanguages) {
    document.documentElement.lang = code;
    document.body.replaceChildren();
    const collab = document.createElement('ytd-video-renderer');
    const byline = document.createElement('span');
    byline.id = 'attributed-channel-name';
    const observed = window.eval('localeConjunction()');
    byline.append(document.createTextNode('Studio North'));
    const guest = document.createElement('span');
    guest.textContent = observed ? `${observed} Studio South` : '、Studio South';
    byline.append(guest);
    collab.append(byline);
    const stats = document.createElement('yt-lockup-view-model');
    const count = new Intl.NumberFormat(code).format(1230);
    stats.innerHTML = `<yt-content-metadata-view-model><div class="ytContentMetadataViewModelMetadataRow"><span aria-label="count" class="ytContentMetadataViewModelMetadataText">${count}</span></div></yt-content-metadata-view-model>`;
    document.body.append(collab, stats);
    window.eval(`processVideoItem(document.querySelector('ytd-video-renderer'), {channelSelector:'#attributed-channel-name'});
      processVideoItem(document.querySelector('yt-lockup-view-model'), {isLockup:true});`);
    assert.deepEqual(Array.from(collab.querySelectorAll('.block-btn'), button => button.dataset.channelName), ['Studio North', 'Studio South'], code);
    assert.equal(stats.querySelector('.block-btn'), null, code);
  }
  await page.settle();
});

test("attributed collaborators have distinct action targets in search, watch and channel cards", async t => {
  const pairs = Array.from({ length: 10 }, (_, index) => [`Creator ${index} A`, `Creator ${index} B`]);
  for (const [surface, card] of [
    ["results", (byline, index) => `<ytd-video-renderer id="case${index}">${byline}</ytd-video-renderer>`],
    ["watch", (byline, index) => `<ytd-video-owner-renderer id="case${index}">${byline}</ytd-video-owner-renderer>`],
    ["@owner/videos", (byline, index) => `<yt-lockup-view-model id="case${index}"><yt-content-metadata-view-model><div class="ytContentMetadataViewModelMetadataRow">${byline}<span class="ytContentMetadataViewModelMetadataText">1.2K</span></div></yt-content-metadata-view-model></yt-lockup-view-model>`],
  ]) {
    await t.test(surface, async t => {
      const html = pairs.map(([first, second], index) => card(`<yt-avatar-stack-view-model></yt-avatar-stack-view-model>
        <div id="attributed-channel-name"><a role="button"><span>${first}<span role="img" aria-hidden="true"></span> and ${second}</span></a></div>`, index)).join("");
      const page = startContent(html + lockup("control", "Other creator"), {}, `https://www.youtube.com/${surface}`);
      t.after(() => page.window.close());
      await page.settle();
      const { document } = page.window;
      for (const [index, pair] of pairs.entries()) {
        const item = document.getElementById(`case${index}`);
        const buttons = Array.from(item.querySelectorAll('.block-btn'));
        assert.deepEqual(buttons.map(button => button.nextElementSibling?.textContent.trim()), pair);
        assert(buttons.every(button => !button.closest('a')));
        buttons[1].click();
        await page.settle();
        assert.deepEqual(page.storage.blockedChannels, pairs.slice(0, index + 1).map(names => names[1]));
        assert.equal(isHidden(item), surface !== "watch");
        assert.equal(isHidden(document.getElementById("control")), false);
      }
    });
  }
});

test("an avatar stack with one linked author and two stats gets one × with the author's name", async t => {
  const names = sampleChannels(20261211).slice(0, 3);
  const html = names.map((name, i) => `<yt-lockup-view-model id="avatar${i}">
    <yt-content-metadata-view-model class="ytContentMetadataViewModelHost">
      <div class="ytContentMetadataViewModelMetadataRow ytContentMetadataViewModelMetadataRowPadding ytContentMetadataViewModelMetadataRowWrap">
        <yt-avatar-stack-view-model><span class="ytAvatarStackViewModelAvatarStackText">
          <a class="ytAttributedStringLink" href="/@avatar${i}">${name}</a>
        </span></yt-avatar-stack-view-model>
        <span class="ytContentMetadataViewModelMetadataText">285K</span>
        <span class="ytContentMetadataViewModelMetadataText">1y ago</span>
      </div>
    </yt-content-metadata-view-model>
  </yt-lockup-view-model>`).join("");
  const page = startContent(html, {}, "https://www.youtube.com/results?search_query=avatar");
  t.after(() => page.window.close());
  await page.settle();
  const cards = names.map((_, i) => page.window.document.getElementById(`avatar${i}`));
  const buttons = cards.map((card, i) => blocksButtonFor(card, names[i]));
  buttons[0].click();
  await page.settle();
  assert.deepEqual(page.storage.blockedChannels, [names[0]]);
  assert.deepEqual(cards.map(isHidden), [true, false, false]);
});

test("title-only filters work without channel metadata; regex flags and keyword AND work across multiple cards", async t => {
  const views = `<div class="yt-content-metadata-view-model-wiz--medium-text"><div class="yt-content-metadata-view-model-wiz__metadata-row">
    <span class="yt-content-metadata-view-model-wiz__metadata-text">300 views</span><span class="yt-content-metadata-view-model-wiz__delimiter">·</span></div></div>`;
  const noChannel = (id, label, metadata = "") => `<yt-lockup-view-model id="${id}"><a class="yt-lockup-metadata-view-model-wiz__title">${label}</a>${metadata}</yt-lockup-view-model>`;
  const page = startContent([
    noChannel("both", "Winter Alpine walk", views), noChannel("regex1", "Orbit flight"),
    noChannel("regex2", "Orbit launch"), noChannel("control", "Winter coast"),
    lockup("channel1", "Fjord Radio"), lockup("channel2", "Fjord Studio"),
    lockup("keywords", "North Coast Studio"), lockup("partial", "North Coast"),
  ].join(""), {
    blockedChannels: ["300 views"], channelKeywordSets: [["north", "studio"]],
    titleKeywordSets: [["Alpine", "Winter"]],
  }, undefined, { regex: { titleRegex: ["/^Orbit/g", "/[/u"], channelRegex: ["/^Fjord/g"] } });
  t.after(() => page.window.close());
  await page.settle();
  for (const id of ["both", "regex1", "regex2", "channel1", "channel2", "keywords"]) {
    assert.equal(isHidden(page.window.document.getElementById(id)), true, id);
  }
  for (const id of ["control", "partial"]) assert.equal(isHidden(page.window.document.getElementById(id)), false, id);
  assert.equal(page.window.document.querySelector("#both .block-btn"), null, "view count is not a channel");
});

test("a full channel list refuses another entry, retains display and shows feedback", async t => {
  const full = Array.from({ length: 100000 }, (_, i) => `Saved ${i}`);
  const page = startContent(lockup("limit", "山と珈琲"), { blockedChannels: full });
  t.after(() => page.window.close());
  await page.settle();
  const card = page.window.document.getElementById("limit");
  blocksButtonFor(card, "山と珈琲").click();
  await page.settle();
  assert.equal(page.writes, 0);
  assert.equal(page.storage.blockedChannels.length, 100000);
  assert.equal(isHidden(card), false);
  assert.ok(page.window.document.querySelector("#block-popup").textContent.trim());
});

test("block notifications fit inside the viewport when the × is near the lower right edge", async t => {
  const names = sampleChannels(8187).slice(0, 2);
  const page = startContent(names.map((name, i) => lockup(`toast${i}`, name)).join(""));
  t.after(() => page.window.close());
  const { window } = page;
  await page.settle();
  window.document.querySelector("#toast0 .block-btn").click();
  await page.settle();
  const popup = window.document.getElementById("block-popup");
  Object.defineProperties(popup, { offsetWidth: { value: 280 }, offsetHeight: { value: 45 } });
  window.document.querySelector("#toast1 .block-btn").dispatchEvent(new window.MouseEvent("click", {
    bubbles: true, cancelable: true, clientX: window.innerWidth - 10, clientY: window.innerHeight - 10,
  }));
  await page.settle();
  assert.equal(popup.style.left, `${window.innerWidth - 280 - 8}px`);
  assert.equal(popup.style.top, `${window.innerHeight - 45 - 8}px`);
  assert.ok(popup.textContent.includes(names[1]));
});
