import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { blockVideoStreams } from './live-browser.mjs';

const privateData = fileURLToPath(new URL('../../data/local/', import.meta.url));
const source = resolve(process.argv[2] || privateData);
const origin = 'https://www.youtube.com';
const raw = JSON.parse(await readFile(join(source, 'search-candidates.json'), 'utf8'));
const candidates = new Map();
for (const batch of raw) {
  for (const search of batch.value || []) {
    for (const item of search.cards || []) {
      if (!candidates.has(item.id)) candidates.set(item.id, { id: item.id, query: search.query, title: item.title });
    }
  }
}
candidates.set('6p3gDKfsF0o', { id: '6p3gDKfsF0o', query: '6 days in Namibia photography assignment Espen Helland', title: '6 Days in Namibia Photography Assignment for OM SYSTEM' });
const cases = [...candidates.values()];
const results = [];
await mkdir(privateData, { recursive: true });
const browser = await chromium.launch({ channel: 'chromium', args: ['--mute-audio'] });
try {
  await Promise.all([0, 1, 2].map(async lane => {
    const page = await browser.newPage({ locale: 'en-US' });
    await blockVideoStreams(page.context());
    for (const sample of cases.filter((_, index) => index % 3 === lane)) {
      const record = { ...sample, url: `${origin}/watch?v=${sample.id}&hl=en` };
      try {
        await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        const owner = page.locator('#owner #attributed-channel-name');
        await owner.first().waitFor({ timeout: 8000 });
        record.displayed = (await owner.first().innerText()).trim();
        await owner.locator('a[role="button"]').first().click({ timeout: 5000 });
        const roster = page.locator('yt-dialog-view-model:visible yt-list-item-view-model a[href^="/channel/"]');
        await roster.first().waitFor({ timeout: 6000 });
        record.authors = await roster.evaluateAll(anchors => anchors.map(link => ({ name: link.textContent.trim(), path: link.getAttribute('href') })));
        record.title = await page.locator('ytd-watch-metadata h1').first().innerText();
      } catch (error) {
        record.error = String(error).split('\n')[0];
      }
      results.push(record);
      console.log(record.id, record.authors?.map(author => author.name) || record.error);
    }
    await page.close();
  }));
  const unique = new Map();
  for (const sample of results) {
    if (sample.authors?.length >= 2) {
      const roster = sample.authors.map(author => author.path).sort().join('|');
      if (!unique.has(roster)) unique.set(roster, sample);
    }
  }
  await writeFile(join(privateData, 'corpus-observations.json'), JSON.stringify(results, null, 2));
  await writeFile(join(privateData, 'verified-collaborations.json'), JSON.stringify([...unique.values()], null, 2));
  console.log(`${unique.size} distinct collaborator rosters`);
} finally {
  await browser.close();
}
