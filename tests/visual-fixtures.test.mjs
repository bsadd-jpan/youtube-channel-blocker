import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { chromium } from "playwright";
import { stageExtension } from "../scripts/build-extension.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(repository, "dist", "verification", "fixtures"));
const origin = "https://www.youtube.com";
const authors = ["雨の標本", "North Coast Studio", "Patio Science", "夜の図書室"];

function fixture(title) {
  const cards = authors.map((name, i) => `<ytd-rich-item-renderer id="card-${i}"><yt-lockup-view-model>
    <div class="thumbnail" aria-hidden="true">${i + 1}</div>
    <h2 class="yt-lockup-metadata-view-model-wiz__title">フィクスチャ動画 ${i + 1}</h2>
    <yt-content-metadata-view-model>
      <div class="yt-content-metadata-view-model-wiz__metadata-row"><a href="/@fixture${i}">${name}</a></div>
    </yt-content-metadata-view-model></yt-lockup-view-model></ytd-rich-item-renderer>`).join("");
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title>
    <style>
      body { background:#f5f7fb; color:#162031; font:17px system-ui,sans-serif; margin:0; padding:32px }
      h1 { margin:0 0 8px } p { margin:0 0 24px } h2 { font-size:18px; margin:12px 0 }
      ytd-rich-grid-renderer { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:20px }
      ytd-rich-item-renderer { display:block; background:white; border:1px solid #bbc6d4; border-radius:10px; padding:16px }
      yt-lockup-view-model { display:block } a { color:#22497a }
      .thumbnail { display:grid; place-items:center; border-radius:8px; height:104px; background:#dce6f4; font-weight:bold; color:#355073 }
    </style></head><body><main><h1>${title}</h1>
    <p>画面構造を再現したテスト用ページ。YouTube の実アカウントや視聴データは使っていません。</p>
    <ytd-rich-grid-renderer>${cards}</ytd-rich-grid-renderer>
    </main></body></html>`;
}

test("Chromium screenshots of feed fixtures", { timeout: 90_000 }, async t => {
  const temp = await realpath(tmpdir());
  const workspace = await mkdtemp(join(temp, "ycb-fixture-"));
  assert.equal(dirname(resolve(workspace)), temp);
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const extension = join(workspace, "extension");
  await stageExtension(extension);
  await mkdir(output, { recursive: true });
  browser = await chromium.launchPersistentContext(join(workspace, "profile"), {
    channel: "chromium", headless: true, viewport: { width: 1000, height: 680 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent("serviceworker");
  const page = browser.pages()[0] ?? await browser.newPage();
  for (const [key, path, label] of [
    ["home", "/", "ホーム"],
    ["history", "/feed/history", "再生履歴"],
    ["subscriptions", "/feed/subscriptions", "登録チャンネル"],
  ]) {
    await t.test(key, async () => {
      await worker.evaluate(() => chrome.storage.local.clear());
      const url = origin + path;
      await page.route(url, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: fixture(label) }));
      await page.goto(url);
      const cards = authors.map((_, i) => page.locator(`#card-${i}`));
      for (const [i, card] of cards.entries()) {
        const button = card.locator("button.block-btn");
        await button.waitFor({ state: "visible" });
        assert.equal(await button.evaluate(node => node.nextElementSibling.textContent), authors[i]);
      }
      await page.screenshot({ path: join(output, `${key}-before.png`) });
      for (const card of cards.slice(0, 3)) {
        await card.locator("button.block-btn").click();
        await card.waitFor({ state: "hidden" });
      }
      assert.equal(await cards[3].isVisible(), true);
      assert.deepEqual(await worker.evaluate(async () => (await chrome.storage.local.get("blockedChannels")).blockedChannels), authors.slice(0, 3));
      await page.screenshot({ path: join(output, `${key}-after.png`) });
    });
  }
});
