const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { Script } = require("node:vm");
const { JSDOM } = require("jsdom");

const root = resolve(__dirname, "../..");
const { content_scripts: [entry] } = require("../../manifest.json");
const scripts = entry.js.map(file => new Script(readFileSync(resolve(root, file), "utf8"), { filename: file }));
const css = entry.css.map(file => readFileSync(resolve(root, file), "utf8")).join("\n");

function startContent(html, initialStorage = {}, url = "https://www.youtube.com/", options = {}) {
  const dom = new JSDOM(`<!doctype html><html><head><style>${css}</style></head><body>${html}</body></html>`, {
    url, runScripts: "outside-only", pretendToBeVisual: true,
  });
  const { window } = dom;
  const storage = structuredClone(initialStorage);
  const listeners = [];
  const observers = [];
  const NativeObserver = window.MutationObserver;
  window.MutationObserver = class extends NativeObserver {
    constructor(callback) {
      super(callback);
      observers.push(this);
    }
  };
  const close = window.close.bind(window);
  window.close = () => {
    observers.forEach(observer => observer.disconnect());
    close();
  };
  let writes = 0;
  window.chrome = {
    runtime: {
      id: "test-extension",
      sendMessage({ type }, callback) {
        window.queueMicrotask(() => callback({ ok: true, list: options.regex?.[type] || [] }));
      },
    },
    i18n: { getUILanguage: () => "en" },
    storage: {
      onChanged: { addListener: listener => listeners.push(listener) },
      local: {
        get(keys, callback) {
          const defaults = typeof keys === "object" && !Array.isArray(keys) ? keys : {};
          const names = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(defaults);
          const result = Object.fromEntries(names.map(key => [key, storage[key] ?? defaults[key]]));
          window.queueMicrotask(() => callback(structuredClone(result)));
        },
        set(values, callback) {
          const changes = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = { oldValue: storage[key], newValue: structuredClone(value) };
            storage[key] = changes[key].newValue;
          }
          writes++;
          window.queueMicrotask(() => {
            listeners.forEach(listener => listener(changes, "local"));
            callback?.();
          });
        },
      },
    },
  };

  const body = window.document.body;
  if (options.beforeBody) body.remove();
  const context = dom.getInternalVMContext();
  scripts.forEach(script => script.runInContext(context));
  return {
    dom, window, storage,
    get writes() { return writes; },
    attachBody() {
      window.document.documentElement.append(body);
      window.document.dispatchEvent(new window.Event("DOMContentLoaded"));
    },
    settle: () => new Promise(resolve => setTimeout(resolve, 140)),
  };
}

module.exports = { startContent };
