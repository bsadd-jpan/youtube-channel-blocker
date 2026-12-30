import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const output = fileURLToPath(new URL('../../data/local/', import.meta.url));
const origin = 'https://www.youtube.com';
const queries = [
  'MrBeast 2000000 People Get Clean Water For The First Time', 'Mark Rober Team Water',
  'TeamWater creator collaboration science water 2025', '#teamwater I tested clean water',
  'Espen Helland OMSYSTEM wildlife photography Namibia', 'OM SYSTEM wildlife photography collaboration',
  'MKBHD collaboration with Mrwhosetheboss', 'Linus Tech Tips Gamers Nexus collaboration',
  '2026 YouTube collaboration creator official video', 'JOLLY Sorted Food Try Guys collaboration',
  '2026 コラボ YouTuber はじめしゃちょー ヒカキン', '2026 コラボ 配信 にじさんじ ホロライブ 公式',
  '2026 collab music official video feat live creators', '2026 kpop official collab artist music video',
  '2026 collab video gaming minecraft hardcore creators', 'Hermitcraft 2026 collaboration',
  '2026 collaboration creators trailer Grian Smallishbeans', '2026 collab cooking Gordon Ramsay Japanese',
  '2026 collab YouTuber français Squeezie Inoxtag', '2026 colaboración youtubers España Ibai',
  '2026 collab deutsch Rezo Julien Bam', '2026 콜라보 유튜버 협업',
  'コラボ ゲーム 実況 2026 公式 配信', '猫 コラボ チャンネル 2026',
];

function readCards() {
  const cards = document.querySelectorAll('ytd-video-renderer, yt-lockup-view-model');
  return [...cards].flatMap(card => {
    const author = card.querySelector('#attributed-channel-name, .ytAvatarStackViewModelAvatarStackText, .yt-avatar-stack-view-model__avatar-stack-text');
    const evidence = card.querySelector('yt-avatar-stack-view-model, yt-collaboration-avatar-stack-view-model') || author;
    if (!author || !evidence || !card.getClientRects().length) return [];
    const children = [...author.querySelectorAll('span, a')].filter(node => !node.querySelector('span,a') && node.textContent.trim());
    const walker = document.createTreeWalker(author, NodeFilter.SHOW_TEXT);
    const pieces = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent.trim();
      if (text && !pieces.includes(text)) pieces.push(text);
    }
    const id = card.querySelector('a[href^="/watch?v="]')?.href?.match(/[?&]v=([^&]+)/)?.[1];
    if (!id || pieces.length < 2) return [];
    const title = card.querySelector('#video-title, .ytLockupMetadataViewModelTitle, .yt-lockup-metadata-view-model__title')?.textContent?.trim();
    return [{ id, title, pieces, author: author.innerText.trim(), html: author.outerHTML.slice(0, 5500), leaves: children.map(node => node.outerHTML.slice(0, 200)) }];
  });
}

await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium' });
try {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1100 } });
  const watch = await context.newPage();
  await watch.goto(`${origin}/watch?v=Z4hVGCWH1Kc&hl=en`, { waitUntil: 'domcontentloaded' });
  await watch.locator('#owner').waitFor({ timeout: 15000 });
  const watchMarkup = await watch.locator('#owner').innerHTML();
  await writeFile(resolve(output, 'watch-owner.html'), watchMarkup);
  await watch.close();
  const results = await Promise.allSettled(queries.map((query, index) => ({ query, index })).reduce((lanes, current) => {
    lanes[current.index % lanes.length].push(current.query);
    return lanes;
  }, [[], [], []]).map(async lane => {
    const page = await context.newPage();
    const samples = [];
    for (const query of lane) {
      try {
        const url = `${origin}/results?search_query=${encodeURIComponent(query)}&hl=en`;
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.locator('ytd-video-renderer, yt-lockup-view-model').first().waitFor({ timeout: 8000 });
        const cards = await page.evaluate(readCards);
        samples.push({ query, url, cards });
        console.log(query, cards.map(({ id, author }) => `${id}: ${author}`));
      } catch (error) {
        samples.push({ query, error: String(error) });
      }
    }
    await page.close();
    return samples;
  }));
  await writeFile(resolve(output, 'search-candidates.json'), JSON.stringify(results, null, 2));
} finally {
  await browser.close();
}
