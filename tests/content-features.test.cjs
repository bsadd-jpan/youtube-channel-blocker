const assert = require("node:assert/strict");
const test = require("node:test");
const { startContent } = require("./support/content.cjs");

async function mount(t, html, initialStorage, path = "/") {
  const page = await startContent(html, initialStorage, `https://www.youtube.com${path}`);
  t.after(() => page.window.close());
  await page.settle();
  return page;
}

function readSetting(window, key) {
  return new Promise((resolve) => {
    window.chrome.storage.local.get([key], (values) => resolve(values[key]));
  });
}

async function updateSettings({ window, settle }, settings) {
  await new Promise((resolve) => window.chrome.storage.local.set(settings, resolve));
  await settle();
}

function expectVisible(window, element, expected) {
  assert.ok(element, "the target element exists");
  let visible = true;
  for (let node = element; node; node = node.parentElement) {
    if (window.getComputedStyle(node).display === "none") {
      visible = false;
      break;
    }
  }
  assert.equal(visible, expected, `visibility of ${element.id || element.localName}`);
}

function recommendation(id, channel, videoPath = "/watch?v=video") {
  return `<ytd-compact-video-renderer id="${id}">
    <a class="thumbnail" href="${videoPath}">Thumbnail</a>
    <ytd-channel-name><span id="text">${channel}</span></ytd-channel-name>
    <span id="video-title">A video from ${channel}</span>
  </ytd-compact-video-renderer>`;
}

test("watch owner × registers its channel and hides matching sidebars without hiding the owner", async (t) => {
  const page = await mount(t, `
    <ytd-video-owner-renderer id="owner">
      <ytd-channel-name><span id="text"><a href="/@swallow">Swallow Cinema</a></span></ytd-channel-name>
      <button class="subscribe">Subscribe</button>
    </ytd-video-owner-renderer>
    <section id="related">
      ${recommendation("related-a", "Swallow Cinema")}
      ${recommendation("related-b", "Rain Sound Lab")}
      ${recommendation("related-c", "Swallow Cinema")}
    </section>
  `, {}, "/watch?v=initial");
  const { window, settle } = page;
  const owner = window.document.querySelector("#owner");
  const button = owner.querySelector(".block-btn");
  assert.equal(button.textContent, "×");
  assert.equal(button.nextElementSibling?.textContent.trim(), "Swallow Cinema");
  assert.equal(owner.querySelectorAll(".block-btn").length, 1);
  button.click();
  await settle();
  assert.deepEqual(Array.from(await readSetting(window, "blockedChannels")), ["Swallow Cinema"]);
  expectVisible(window, owner, true);
  expectVisible(window, window.document.querySelector("#related-a"), false);
  expectVisible(window, window.document.querySelector("#related-b"), true);
  expectVisible(window, window.document.querySelector("#related-c"), false);
});

test("channel page heading has a single working × and ignores unrelated dynamic text", async (t) => {
  const page = await mount(t, `
    <header class="ytPageHeaderViewModelHeadlineInfo">
      <yt-dynamic-text-view-model id="channel-heading">
        <span role="text">Tea &amp; Timber</span>
      </yt-dynamic-text-view-model>
      <yt-content-metadata-view-model>@teaandtimber</yt-content-metadata-view-model>
    </header>
    <aside>
      <yt-dynamic-text-view-model id="sidebar-heading">
        <span role="text">Other channels</span>
      </yt-dynamic-text-view-model>
    </aside>
  `, {}, "/@teaandtimber/videos");
  const { window, settle } = page;
  const heading = window.document.querySelector("#channel-heading");
  const button = heading.querySelector(".block-btn");
  assert.ok(button);
  assert.equal(button.nextElementSibling, heading.querySelector('[role="text"]'));
  assert.equal(window.document.querySelectorAll(".block-btn").length, 1);
  button.click();
  await settle();
  assert.deepEqual(Array.from(await readSetting(window, "blockedChannels")), ["Tea & Timber"]);
  expectVisible(window, heading, true);
  assert.equal(window.document.querySelectorAll(".block-btn").length, 1);
});

test("Shorts setting updates all supported shelves, preserves normal videos, and restores display when cleared", async (t) => {
  const shelfTags = ["ytd-rich-shelf-renderer", "grid-shelf-view-model", "ytd-reel-shelf-renderer"];
  const shelves = shelfTags.map((tag, index) => `<${tag} id="shelf-${index}">
    <a href="/shorts/clip${index}">Short clip ${index}</a>
  </${tag}>`).join("");
  const page = await mount(t, `
    ${shelves}
    <ytd-video-renderer id="search-short"><a href="/shorts/search">Search short</a></ytd-video-renderer>
    <yt-lockup-view-model id="sidebar-short"><a href="/shorts/sidebar">Sidebar short</a></yt-lockup-view-model>
    ${recommendation("compact-short", "Paper Craft Corner", "/shorts/compact")}
    ${recommendation("full-video", "Urban Botany")}
  `, { hideShortsFlag: true }, "/results?search_query=clips");
  const { window } = page;
  const { document } = window;
  const shorts = [...shelfTags.map((tag) => document.querySelector(tag)),
    document.querySelector("#search-short"), document.querySelector("#sidebar-short"),
    document.querySelector("#compact-short")];
  const normalVideo = document.querySelector("#full-video");
  shorts.forEach((element) => expectVisible(window, element, false));
  expectVisible(window, normalVideo, true);
  await updateSettings(page, { hideShortsFlag: false });
  shorts.forEach((element) => expectVisible(window, element, true));
  expectVisible(window, normalVideo, true);
});

test("the whitelist controls whether a listed creator's Shorts stay visible", async (t) => {
  const page = await mount(t, `
    ${recommendation("listed", "River Atlas", "/shorts/listed")}
    ${recommendation("unlisted", "Rooftop Jazz", "/shorts/unlisted")}
  `, {
    hideShortsFlag: true,
    whitelistedChannels: ["River Atlas"],
    whitelistHideShorts: false,
  }, "/watch?v=source");
  const { window } = page;
  const listed = window.document.querySelector("#listed");
  const unlisted = window.document.querySelector("#unlisted");
  assert.equal(listed.querySelector(".block-btn"), null);
  expectVisible(window, listed, true);
  expectVisible(window, unlisted, false);

  await updateSettings(page, { whitelistHideShorts: true });
  expectVisible(window, listed, false);
  await updateSettings(page, { whitelistHideShorts: false, whitelistBypassAll: false });
  expectVisible(window, listed, false);
  assert.ok(listed.querySelector(".block-btn"));
});

function commentThread(id, author, replies = "") {
  return `<ytd-comment-thread-renderer id="${id}">
    <a id="author-text" href="/@example"><span>${author}</span></a>
    <p>First-level comment</p>
    ${replies}
  </ytd-comment-thread-renderer>`;
}

function reply(id, author) {
  return `<ytd-comment-view-model id="${id}">
    <div id="header-author">
      <a id="author-text" href="/@example"><span>${author}</span></a>
    </div>
    <p>Reply</p>
  </ytd-comment-view-model>`;
}

test("comment and reply buttons appear beside each author, block repeats and restore after removal", async (t) => {
  const page = await mount(t, `
    ${commentThread("topic", "Mika", `<ytd-comment-replies-renderer>
      ${reply("reply-a", "Emil")}
      ${reply("reply-b", "Sora")}
    </ytd-comment-replies-renderer>`)}
    ${commentThread("repeated-author", "Emil")}
    ${commentThread("blocked-author", "Rae")}
    ${commentThread("blank-author", " ")}
  `, { blockedComments: ["Rae"] }, "/watch?v=comments");
  const { window, settle } = page;
  const { document } = window;
  const topic = document.querySelector("#topic");
  const replyA = document.querySelector("#reply-a");
  const replyB = document.querySelector("#reply-b");
  const repeatedAuthor = document.querySelector("#repeated-author");
  const blockedAuthor = document.querySelector("#blocked-author");

  for (const [item, author] of [[topic, "Mika"], [replyA, "Emil"], [replyB, "Sora"], [repeatedAuthor, "Emil"]]) {
    const button = item.querySelector("#author-text > .block-user-btn");
    assert.equal(button.textContent, "×");
    assert.equal(button.nextElementSibling?.textContent, author);
    expectVisible(window, item, true);
  }
  assert.equal(document.querySelector("#blank-author .block-user-btn"), null);
  expectVisible(window, blockedAuthor, false);

  replyA.querySelector(".block-user-btn").click();
  await settle();
  assert.deepEqual(Array.from(await readSetting(window, "blockedComments")), ["Rae", "Emil"]);
  assert.equal(replyA.querySelectorAll(".block-user-btn").length, 1);
  expectVisible(window, topic, true);
  expectVisible(window, replyA, false);
  expectVisible(window, repeatedAuthor, false);
  expectVisible(window, replyB, true);

  await updateSettings(page, { blockedComments: ["Rae"] });
  expectVisible(window, replyA, true);
  expectVisible(window, repeatedAuthor, true);
  expectVisible(window, blockedAuthor, false);

  topic.querySelector("#author-text > .block-user-btn").click();
  await settle();
  assert.deepEqual(Array.from(await readSetting(window, "blockedComments")), ["Rae", "Mika"]);
  expectVisible(window, topic, false);
  expectVisible(window, replyA, false);
  expectVisible(window, repeatedAuthor, true);
});

test("badged and direct-text reply authors use the displayed name rather than hidden duplicate text", async (t) => {
  const page = startContent(`
    <ytd-comment-replies-renderer>
      <ytd-comment-view-model id="badged"><div id="header-author">
        <a id="author-text" href="/@old" hidden><span>@old</span></a>
        <ytd-author-comment-badge-renderer><a href="/@creator">@creator<span hidden>@creator</span></a></ytd-author-comment-badge-renderer>
      </div></ytd-comment-view-model>
      <ytd-comment-view-model id="direct"><div id="header-author">
        <a id="author-text" href="/@direct">@direct</a>
      </div></ytd-comment-view-model>
    </ytd-comment-replies-renderer>
  `, {}, "https://www.youtube.com/watch?v=replies");
  const { window, settle } = page;
  t.after(() => window.close());
  const badged = window.document.getElementById("badged");
  const direct = window.document.getElementById("direct");
  Object.defineProperty(badged.querySelector('a[href="/@creator"]'), "innerText", { value: "@creator" });
  await settle();
  for (const [reply, name] of [[badged, "@creator"], [direct, "@direct"]]) {
    const button = reply.querySelector(".block-user-btn");
    assert.equal((button.nextElementSibling.innerText ?? button.nextElementSibling.textContent).trim(), name);
    button.click();
    await settle();
  }
  assert.deepEqual(Array.from(await readSetting(window, "blockedComments")), ["@creator", "@direct"]);
  expectVisible(window, badged, false);
  expectVisible(window, direct, false);
});

test("comment author blocking reaches its 50,000-entry limit and keeps the next author's comment visible", async (t) => {
  const existingAuthors = Array.from({ length: 49_999 }, (_, index) => `Author ${index + 1}`);
  const page = await mount(t, `
    ${commentThread("last-allowed", "Glass Orchard")}
    ${commentThread("over-limit", "Ocean Relay")}
  `, { blockedComments: existingAuthors, language: "en" }, "/watch?v=comment-limit");
  const { window, settle } = page;
  const lastAllowed = window.document.querySelector("#last-allowed");
  const overLimit = window.document.querySelector("#over-limit");

  lastAllowed.querySelector(".block-user-btn").click();
  await settle();
  expectVisible(window, lastAllowed, false);
  overLimit.querySelector(".block-user-btn").click();
  await settle();

  const blocked = await readSetting(window, "blockedComments");
  assert.equal(blocked.length, 50_000);
  assert.equal(blocked.at(-1), "Glass Orchard");
  assert.equal(blocked.includes("Ocean Relay"), false);
  expectVisible(window, overLimit, true);
  assert.match(window.document.querySelector("#block-popup").textContent, /limit/i);
});

test("changing × and notification preferences leaves the filter active and disabling restores the page", async (t) => {
  const page = await mount(t, `
    ${recommendation("already-blocked", "Map Room")}
    ${recommendation("clickable", "Sunbeam Studio")}
    ${recommendation("click-with-notification", "Forest Frequencies")}
    <div style="display: none">
      ${recommendation("hidden-by-page", "Quiet Observatory")}
    </div>
    ${commentThread("blocked-comment", "Rae")}
  `, { blockedChannels: ["Map Room"], blockedComments: ["Rae"], showBlockPopup: false }, "/watch?v=controls");
  const { window, settle } = page;
  const { document } = window;
  const alreadyBlocked = document.querySelector("#already-blocked");
  const clickable = document.querySelector("#clickable");
  const blockedComment = document.querySelector("#blocked-comment");

  await updateSettings(page, { showCloseButton: false });
  assert.equal(document.querySelectorAll(".block-btn").length, 0);
  expectVisible(window, alreadyBlocked, false);
  await updateSettings(page, { showCloseButton: true });
  clickable.querySelector(".block-btn").click();
  await settle();
  assert.deepEqual(Array.from(await readSetting(window, "blockedChannels")), ["Map Room", "Sunbeam Studio"]);
  expectVisible(window, clickable, false);
  assert.notEqual(document.querySelector("#block-popup")?.style.opacity, "1");

  await updateSettings(page, { showBlockPopup: true });
  document.querySelector("#click-with-notification .block-btn").click();
  await settle();
  const notification = document.querySelector("#block-popup");
  assert.equal(notification.style.opacity, "1");
  assert.match(notification.textContent, /Forest Frequencies/);

  await updateSettings(page, { blockerEnabled: false });
  expectVisible(window, alreadyBlocked, true);
  expectVisible(window, clickable, true);
  expectVisible(window, blockedComment, true);
  expectVisible(window, document.querySelector("#hidden-by-page"), false);
  assert.equal(document.querySelectorAll(".block-btn, .block-user-btn").length, 0);
  await updateSettings(page, { blockerEnabled: true });
  expectVisible(window, alreadyBlocked, false);
  expectVisible(window, clickable, false);
  expectVisible(window, blockedComment, false);
});

test("dynamic insertions and recycled cards on SPA navigation use the current channel", async (t) => {
  const page = await mount(t, `
    <section id="related">${recommendation("reused", "Field Guide")}</section>
  `, { blockedChannels: ["Field Guide", "Granite Studio"] }, "/watch?v=first");
  const { window, settle } = page;
  const { document } = window;
  const reused = document.querySelector("#reused");
  expectVisible(window, reused, false);

  window.history.pushState({}, "", "/watch?v=second");
  reused.querySelector("ytd-channel-name #text").textContent = "Metro Miniatures";
  window.dispatchEvent(new window.Event("yt-navigate-finish"));
  document.querySelector("#related").insertAdjacentHTML("beforeend", recommendation("new-blocked", "Granite Studio"));
  document.querySelector("#related").insertAdjacentHTML("beforeend", recommendation("new-visible", "Cloud Archive"));
  await settle();

  expectVisible(window, reused, true);
  expectVisible(window, document.querySelector("#new-blocked"), false);
  expectVisible(window, document.querySelector("#new-visible"), true);
  assert.equal(reused.querySelectorAll(".block-btn").length, 1);
  reused.querySelector(".block-btn").click();
  await settle();
  assert.deepEqual(Array.from(await readSetting(window, "blockedChannels")), [
    "Field Guide", "Granite Studio", "Metro Miniatures",
  ]);
  expectVisible(window, reused, false);
});

test("an unavailable extension runtime leaves newly loaded cards untouched until reinjection or recovery", async (t) => {
  const page = await mount(t, `
    <section id="related">${recommendation("initial", "Harbor Wire")}</section>
  `, { blockedChannels: ["Archive Restoration"] }, "/watch?v=runtime");
  const { window, settle } = page;
  const { chrome, document } = window;
  const runtimeId = chrome.runtime.id;
  delete chrome.runtime.id;
  document.querySelector("#related").insertAdjacentHTML("beforeend",
    recommendation("new-card", "Archive Restoration"));
  await settle();

  const addedCard = document.querySelector("#new-card");
  assert.equal(addedCard.querySelector(".block-btn"), null);
  expectVisible(window, addedCard, true);

  chrome.runtime.id = runtimeId;
  window.dispatchEvent(new window.Event("yt-navigate-finish"));
  await settle();
  assert.ok(addedCard.querySelector(".block-btn"));
  expectVisible(window, addedCard, false);
});

for (const fixture of [
  {
    label: "channel",
    html: recommendation("target", "Bronze Sky"),
    buttonSelector: ".block-btn",
    storageKey: "blockedChannels",
    name: "Bronze Sky",
  },
  {
    label: "comment author",
    html: commentThread("target", "Moonlit Workshop"),
    buttonSelector: ".block-user-btn",
    storageKey: "blockedComments",
    name: "Moonlit Workshop",
  },
]) {
  test(`${fixture.label} × preserves state on a storage error and can retry`, async (t) => {
    const page = await mount(t, fixture.html, { [fixture.storageKey]: [], language: "en" }, "/watch?v=retry");
    const { window, settle } = page;
    const { chrome, document } = window;
    const target = document.querySelector("#target");
    const button = target.querySelector(fixture.buttonSelector);
    const local = chrome.storage.local;

    for (const operation of ["get", "set"]) {
      const saved = local[operation];
      local[operation] = (_argument, callback) => {
        window.queueMicrotask(() => {
          chrome.runtime.lastError = { message: "Storage denied the block request" };
          try {
            callback();
          } finally {
            delete chrome.runtime.lastError;
          }
        });
      };
      button.click();
      await settle();
      local[operation] = saved;

      assert.equal((await readSetting(window, fixture.storageKey)).length, 0);
      expectVisible(window, target, true);
      assert.equal(document.querySelector("#block-popup").textContent, "Could not save the block. Click × to retry.");
    }

    const get = local.get;
    local.get = () => {
      throw new Error("Extension context invalidated");
    };
    button.click();
    await settle();
    local.get = get;
    assert.equal((await readSetting(window, fixture.storageKey)).length, 0);
    expectVisible(window, target, true);
    assert.equal(document.querySelector("#block-popup").textContent, "Could not save the block. Click × to retry.");

    button.click();
    await settle();
    assert.deepEqual(Array.from(await readSetting(window, fixture.storageKey)), [fixture.name]);
    expectVisible(window, target, false);
    assert.ok(document.querySelector("#block-popup").textContent.includes(fixture.name));
  });
}

test("rapid clicks keep every distinct channel and comment author in their respective lists", async (t) => {
  const page = await mount(t, `
    ${recommendation("video-a", "Wildflower Science")}
    ${recommendation("video-b", "Small Batch Kitchen")}
    ${recommendation("video-c", "Wildflower Science")}
    ${commentThread("thread-a", "Cedar Bell")}
    ${commentThread("thread-b", "Fresh Press")}
  `, {}, "/watch?v=rapid-clicks");
  const { window, settle } = page;
  const { document } = window;
  for (const id of ["video-a", "thread-a", "video-b", "thread-b", "video-c"]) {
    document.querySelector(`#${id} button`).click();
  }
  await settle();

  assert.deepEqual(Array.from(await readSetting(window, "blockedChannels")), [
    "Wildflower Science", "Small Batch Kitchen",
  ]);
  assert.deepEqual(Array.from(await readSetting(window, "blockedComments")), ["Cedar Bell", "Fresh Press"]);
  assert.equal(page.writes, 4);
  for (const id of ["video-a", "video-b", "video-c", "thread-a", "thread-b"]) {
    expectVisible(window, document.querySelector(`#${id}`), false);
  }
});
