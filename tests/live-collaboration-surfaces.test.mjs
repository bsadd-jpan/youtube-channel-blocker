import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { observeChromium, observeFirefox, readLiveCorpus, wait } from "./support/live-browser.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(await readFile(join(project, "manifest.json"), "utf8"));
const catalog = await readLiveCorpus(project);
const browser = manifest.background.service_worker ? "chromium" : "firefox";
const origin = "https://www.youtube.com";
const watch = id => `${origin}/watch?v=${id}`;
const output = resolve(process.env.YCB_SCREENSHOTS_DIR || join(project, "dist/verification/v26/surfaces"));

function scan(scope) {
  const container = document.querySelector(scope);
  const visible = element => Boolean(element?.getClientRects().length);
  const cards = [...(container?.querySelectorAll("yt-lockup-view-model, ytd-video-renderer, ytd-compact-video-renderer, ytd-rich-item-renderer, yt-shorts-lockup-view-model, ytd-reel-item-renderer") || [])];
  const results = cards.filter(visible).filter(card => !card.querySelector("yt-lockup-view-model")).map(card => {
    const thumbnail = card.querySelector('a[href^="/watch?v="], a[href^="/shorts/"]');
    const id = thumbnail ? new URL(thumbnail.href).searchParams.get("v") || new URL(thumbnail.href).pathname.split("/")[2] : null;
    const buttons = [...card.querySelectorAll("button.block-btn")].filter(visible);
    return { id, names: buttons.map(b => b.dataset.channelName), adjacent: buttons.map(b => b.nextElementSibling?.textContent.trim()) };
  }).filter(row => row.id);
  return { url: location.href, results, text: container?.innerText.slice(0, 250) || "" };
}

function point(scope, id, name) {
  const region = document.querySelector(scope);
  const links = [...region.querySelectorAll('a[href^="/watch?v="]')].filter(a => new URL(a.href).searchParams.get("v") === id);
  for (const link of links) {
    const card = link.closest("yt-lockup-view-model, ytd-video-renderer, ytd-compact-video-renderer, ytd-rich-item-renderer");
    const target = [...(card?.querySelectorAll("button.block-btn") || [])].find(button => button.dataset.channelName === name && button.getClientRects().length);
    if (!target) continue;
    target.scrollIntoView({ block: "center", behavior: "instant" });
    const rect = target.getBoundingClientRect();
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    if (target.contains(document.elementFromPoint(x, y))) return { x, y };
  }
  return null;
}

test("actual YouTube related, home, Shorts, history and subscriptions", {
  skip: process.env.YCB_LIVE !== "1", timeout: 420000,
}, async t => {
  await mkdir(output, { recursive: true });
  const temp = await mkdtemp(join(tmpdir(), "ycb-surface-"));
  let page;
  t.after(async () => {
    try { await page?.close(); }
    finally {
      assert.equal(dirname(temp), resolve(tmpdir()));
      await rm(temp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  page = browser === "firefox" ? await observeFirefox(temp, project) : await observeChromium(temp, project, manifest.version);
  const rows = [];
  const sites = [
    ["related", "#related", catalog.map(item => watch(item.id))],
    ["home", "ytd-rich-grid-renderer", [origin + "/"]],
    ["shorts", "ytd-reel-shelf-renderer, grid-shelf-view-model", [origin + "/results?search_query=collaboration+shorts"]],
    ["history", "ytd-browse", [origin + "/feed/history"]],
    ["subscriptions", "ytd-browse", [origin + "/feed/subscriptions"]],
  ];
  const read = scope => page.evaluate(`JSON.stringify((${scan})(${JSON.stringify(scope)}))`);
  async function observe(scope, url) {
    await page.navigate(url);
    let state;
    for (let attempt = 0; attempt < 18; attempt++) {
      state = await read(scope);
      if (state.results.some(item => item.names.length >= 2) || (attempt >= 7 && state.results.length >= 10)) break;
      await wait(300);
    }
    return state;
  }
  async function preload(scope, state, match) {
    for (let i = 0; i < 5 && !state.results.some(match); i++) {
      await page.evaluate('JSON.stringify((window.scrollBy(0, 1200), true))');
      await wait(800);
      state = await read(scope);
    }
    return state;
  }
  for (const [surface, scope, urls] of sites) {
    const row = { name: surface, scope, mode: "live", status: "not-observed", attempts: [], actions: [] };
    rows.push(row);
    try {
      for (const url of urls) {
        let before = await observe(scope, url);
        if (surface === "related") before = await preload(scope, before, card => card.names.length >= 2);
        const match = before.results.find(card => card.names.length >= 2);
        row.attempts.push({ url: before.url, visibleCards: before.results.length, candidates: before.results.filter(card => card.names.length >= 2) });
        if (!match) continue;
        row.match = match;
        for (const [i, author] of match.names.entries()) {
          if (i > 0) {
            await page.reset();
            const reloaded = await observe(scope, url);
            if (surface === "related") await preload(scope, reloaded, card => card.id === match.id && card.names.includes(author));
          }
          const action = { author, status: "failed" };
          row.actions.push(action);
          const cursor = await page.evaluate(`JSON.stringify((${point})(${JSON.stringify(scope)}, ${JSON.stringify(match.id)}, ${JSON.stringify(author)}))`);
          assert(cursor, "the visible author needs its own clickable ×");
          assert.equal(match.adjacent[i], author);
          action.before = `${surface}-${i + 1}-before.png`;
          await page.screenshot(join(output, action.before));
          await page.click(cursor);
          let notice, after;
          for (let attempt = 0; attempt < 20; attempt++) {
            notice = await page.evaluate('JSON.stringify(document.querySelector("#block-popup")?.innerText || "")');
            after = await read(scope);
            if (notice.includes(author) && !after.results.some(card => card.id === match.id)) break;
            await wait(250);
          }
          action.after = `${surface}-${i + 1}-after.png`;
          await page.screenshot(join(output, action.after));
          action.notice = notice;
          action.targetHidden = !after.results.some(card => card.id === match.id);
          action.control = before.results.find(card => card.id !== match.id && after.results.some(other => other.id === card.id))?.id;
          if (page.list) {
            action.saved = await page.list();
          }
          assert(notice.includes(author));
          assert(action.targetHidden && action.control);
          if (action.saved) assert.deepEqual(action.saved, [author]);
          action.status = "passed";
        }
        row.status = "passed";
        await page.reset();
        break;
      }
      if (row.status !== "passed") {
        row.before = `${surface}-observed.png`;
        await page.screenshot(join(output, row.before));
      }
    } catch (error) {
      row.status = "failed";
      row.error = String(error).split("\n")[0];
      row.failure = `${surface}-failure.png`;
      await page.screenshot(join(output, row.failure)).catch(() => {});
      await page.reset().catch(() => {});
    }
    t.diagnostic(`${surface}: ${row.status}; ${row.actions.length} author operations`);
    await writeFile(join(output, "results.json"), JSON.stringify({ browser, version: manifest.version, rows }, null, 2) + "\n");
  }
  assert(!rows.some(row => row.status === "failed"), "see the individual failures in the saved results");
});
