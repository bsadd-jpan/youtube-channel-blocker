import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../", import.meta.url));
const manifestPath = resolve(repository, "manifest.json");
const files = [
  "_locales", "LICENSE", "background.js", "config.js", "content-utils.js", "content.css",
  "content.js", "i18n.js", "icon128.png", "icon48.png", "popup.html",
  "popup.js", "settings.css", "settings.html", "settings.js",
];

export async function stageExtension(destination, browser = "chromium") {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (browser === "chromium") {
    delete manifest.browser_specific_settings;
    manifest.background = { service_worker: "background.js" };
  } else if (browser !== "firefox") {
    throw new Error(`Unsupported browser: ${browser}`);
  } else if (!manifest.browser_specific_settings?.gecko || !manifest.background?.scripts) {
    throw new Error("Build Firefox using the firefox worktree.");
  }
  await mkdir(destination, { recursive: true });
  await Promise.all(files.map(file => cp(resolve(repository, file), resolve(destination, file), { recursive: true })));
  await writeFile(resolve(destination, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const browser = process.argv[2] || (manifest.browser_specific_settings?.gecko ? "firefox" : "chromium");
  const destination = resolve(repository, "dist", browser);
  await stageExtension(destination, browser);
  console.log(destination);
}
