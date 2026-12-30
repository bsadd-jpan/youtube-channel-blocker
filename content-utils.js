/*!
 * Copyright (c) 2025 AKS_Studio aki009
 * This software is licensed under the MIT License.
 * See the LICENSE file for details.
 */

// ============================================================
// content-utils.js - content.js 用ユーティリティ関数
//
// ポップアップ通知、ボタン生成、ブロック判定、
// 要素非表示、コメントブロック、汎用アイテム処理、
// ショートフラグ、正規表現パースの各機能を提供
// ============================================================

// ============================================================
// グローバル変数
// ============================================================

/** ホバー中のチャンネル名を保持 */
let hoveredChannelName = null;

/** ブロックポップアップ表示フラグ（content.js から設定） */
let showBlockPopupFlag = true;

// ============================================================
// ポップアップ通知
// ============================================================

/**
 * ポップアップ表示用要素を作成（1回だけ）
 */
function createPopup() {
  const popup = document.createElement("div");
  popup.id = "block-popup";
  popup.style.position = "fixed";
  popup.style.backgroundColor = "rgba(0,0,0,0.8)";
  popup.style.color = "white";
  popup.style.padding = "10px 10px";
  popup.style.boxSizing = "border-box";
  popup.style.width = "max-content";
  popup.style.maxWidth = "min(360px, calc(100vw - 16px))";
  popup.style.overflowWrap = "anywhere";
  popup.style.borderRadius = "10px";
  popup.style.fontSize = "18px";
  popup.style.pointerEvents = "none";
  popup.style.zIndex = 9999;
  popup.style.transition = "opacity 0.3s ease";
  popup.style.opacity = "0";
  document.body.appendChild(popup);
  return popup;
}

let popup;
let popupTimeout = null;

/**
 * 汎用ポップアップ表示
 * @param {MouseEvent} event - マウスイベント（位置取得用）
 * @param {string} message - 表示する文字列
 * @param {number} duration - 表示時間（ms, デフォルト5000）
 */
function showPopupMessage(event, message, duration = 3000) {
  if (!showBlockPopupFlag || !document.body) return;
  if (!popup?.isConnected) popup = createPopup();
  popup.textContent = message;
  const inset = 8;
  const left = Math.max(inset, Math.min(event.clientX + 15, window.innerWidth - popup.offsetWidth - inset));
  const top = Math.max(inset, Math.min(event.clientY + 15, window.innerHeight - popup.offsetHeight - inset));
  popup.style.left = `${left}px`;
  popup.style.top = `${top}px`;
  popup.style.opacity = "1";

  if (popupTimeout) clearTimeout(popupTimeout);
  popupTimeout = setTimeout(() => {
    popup.style.opacity = "0";
  }, duration);
}

// ============================================================
// ボタン生成
// ============================================================

/**
 * チャンネルブロックボタンを生成
 * @param {string} channelName
 * @param {Function} onBlock - ブロック後の再実行コールバック
 * @returns {HTMLButtonElement}
 */
function createChannelBlockButton(channelName, onBlock) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "×";
  btn.className = "block-btn";
  btn.dataset.channelName = channelName;
  btn.setAttribute("aria-label", document.documentElement.lang?.startsWith('ja') ? `${channelName}をブロック` : `Block ${channelName}`);

  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    event.preventDefault();

    saveBlockedName(event, {
      storageKey: STORAGE_KEYS.BLOCKED_CHANNELS,
      name: channelName || hoveredChannelName,
      limit: LIMITS.BLOCK_LIST,
      limitMessage: 'blockListLimitReached',
      onBlock,
    });
  });
  return btn;
}

const pendingBlockWrites = new Map();

function saveBlockedName(event, options) {
  const { storageKey } = options;
  const previousWrite = pendingBlockWrites.get(storageKey) || Promise.resolve();
  const write = () => persistBlockedName(event, options);
  const pending = previousWrite.then(write, write);
  pendingBlockWrites.set(storageKey, pending);
  const clear = () => {
    if (pendingBlockWrites.get(storageKey) === pending) pendingBlockWrites.delete(storageKey);
  };
  pending.then(clear, clear);
}

async function persistBlockedName(event, { storageKey, name, limit, limitMessage, onBlock }) {
  let lang;
  try {
    const result = await new Promise((resolve, reject) => {
      chrome.storage.local.get([storageKey, STORAGE_KEYS.LANGUAGE], (data) => {
        const error = chrome.runtime?.lastError;
        if (error || !data) reject(error);
        else resolve(data);
      });
    });
    lang = result[STORAGE_KEYS.LANGUAGE] === 'en' ? 'en' : 'ja';
    const list = result[storageKey] || [];
    if (list.includes(name)) {
      onBlock();
      return;
    }
    if (list.length >= limit) {
      showPopupMessage(event, t(limitMessage, lang));
      return;
    }
    await new Promise((resolve, reject) => {
      chrome.storage.local.set({ [storageKey]: [...list, name] }, () => {
        const error = chrome.runtime?.lastError;
        if (error) reject(error);
        else resolve();
      });
    });
  } catch {
    const locale = chrome.i18n?.getUILanguage?.() || navigator.language;
    showPopupMessage(event, t('blockSaveFailed', lang || (locale.startsWith('ja') ? 'ja' : 'en')));
    return;
  }
  onBlock();
  showPopupMessage(event, t('blocked', lang) + name);
}

// ============================================================
// ブロック判定ロジック
// ============================================================

/**
 * テキストがいずれかのキーワードセットのAND条件にマッチするか判定
 *
 * 各キーワードセット内のすべてのキーワードを含む場合に true を返す。
 * チャンネル名・動画タイトルどちらの判定にも使用可能。
 *
 * @param {string} text - 判定対象のテキスト
 * @param {string[][]} keywordSets - キーワードセットの配列
 * @returns {boolean}
 */
function matchesKeywordSets(text, keywordSets) {
  const lowerText = text.toLowerCase();
  for (const keywords of keywordSets) {
    if (keywords.length === 0) continue;
    if (keywords.every((kw) => lowerText.includes(kw.toLowerCase()))) return true;
  }
  return false;
}

// ============================================================
// 要素非表示ヘルパー
// ============================================================

/**
 * アイテムまたはその親を非表示にする
 */
function hideItemOrParent(item, blockParentSelectors) {
  if (blockParentSelectors == null) return;
  hideElement(item.closest(blockParentSelectors) || item);
}

const hiddenElements = new Map();

function hideElement(element) {
  if (!hiddenElements.has(element)) {
    hiddenElements.set(element, element.style.display);
  }
  element.style.display = "none";
}

/**
 * 指定した子要素セレクタを持つ要素を探し、その親要素を非表示にする
 * @param {string} childSelector
 * @param {string} parentSelector
 */
function hideParentByChildSelector(childSelector, parentSelector) {
  document.querySelectorAll(childSelector).forEach((childElem) => {
    const parent = childElem.closest(parentSelector);
    if (parent) hideElement(parent);
  });
}

// ============================================================
// コメントユーザーブロック
// ============================================================

/**
 * コメントを投稿ユーザー単位でブロック
 *
 * @param {Element} item - 対象DOM要素
 * @param {Object} options - 処理オプション
 * @param {Set<string>} options.blockedComments          - ブロック済みコメントユーザー
 * @param {string}     options.userSelector              - ユーザー名要素のセレクタ
 * @param {Function}   options.onBlock                   - ブロック後の再実行コールバック
 */
function processCommentUserBlock(item, options) {
  const {
    blockedComments = new Set(),
    userSelector,
    onBlock,
  } = options;

  const inThread = item.matches("ytd-comment-thread-renderer");
  const authorName = author => (author.innerText ?? author.textContent).trim();
  const findAuthor = selector => Array.from(item.querySelectorAll(selector))
    .find(author => (!inThread || !author.closest("ytd-comment-replies-renderer")) &&
      isRenderedWithin(author, item) && authorName(author));
  const userElem = findAuthor(userSelector) ||
    findAuthor("a#author-text, ytd-author-comment-badge-renderer a[href], #author-comment-badge a[href]");
  if (!userElem) return;

  const userName = authorName(userElem);

  // ブロックユーザーなら即非表示
  if (blockedComments.has(userName)) hideElement(item);

  // ブロックボタン追加（ユーザー名の左側）
  let button = userElem.previousElementSibling;
  if (!button?.matches(".block-user-btn")) {
    button = document.createElement("button");
    button.textContent = "×";
    button.className = "block-user-btn";
    userElem.before(button);
  }

  button.onclick = (event) => {
    event.stopPropagation();
    event.preventDefault();
    saveBlockedName(event, {
      storageKey: STORAGE_KEYS.BLOCKED_COMMENTS,
      name: userName,
      limit: LIMITS.COMMENT_LIST,
      limitMessage: 'listLimitReached',
      onBlock,
    });
  };
}

// ============================================================
// コラボ動画ユーティリティ
// ============================================================

/** コラボ接続詞（CJK系：後続空白なしでも区切るため別扱い） */
const COLLAB_CONNECTOR_CJK = { zh: /^[和與与及跟]\s*/, ko: /^[과와]\s*/, ja: /^と\s*/, ar: /^و(?=\p{L})/u, iw: /^ו[-־]/u, he: /^ו[-־]/u };
// YouTube's observed connector can differ from ICU ListFormat in this browser.
const YOUTUBE_CONJUNCTIONS = {
  az: 'və', uz: 'va', eu: 'eta', sq: 'dhe', be: 'і', ky: 'жана', kk: 'және', mn: 'ба', hy: 'և',
  as: 'আৰু', pa: 'ਅਤੇ', or: 'ଏବଂ', my: 'နှင့်', ne: 'र', si: 'සහ', lo: 'ແລະ', ka: 'და', km: 'និង',
  bs: 'i', gl: 'e', mk: 'и', is: 'og',
};

/** コラボ用テキストspanセレクタ */
const COLLAB_TEXT_SPAN_SELECTOR =
  '.ytContentMetadataViewModelMetadataText, .yt-content-metadata-view-model__metadata-text, .yt-content-metadata-view-model-wiz__metadata-text, .ytContentMetadataViewModelWizMetadataText';

const METADATA_ROW_SELECTOR =
  '.ytContentMetadataViewModelMetadataRow, .yt-content-metadata-view-model__metadata-row, .yt-content-metadata-view-model-wiz__metadata-row, .ytContentMetadataViewModelWizMetadataRow';

const METADATA_DELIMITER_SELECTOR =
  '.ytContentMetadataViewModelDelimiter, .yt-content-metadata-view-model__delimiter, .yt-content-metadata-view-model-wiz__delimiter, .ytContentMetadataViewModelWizDelimiter';

const CHANNEL_LINK_SELECTOR =
  'a[href^="/@"], a[href^="/channel/"], a[href^="/c/"], a[href^="/user/"]';

const METADATA_ONLY_PATTERNS = [
  /^(?:CC|[248]K|HD|LIVE)$/i,
  /^\p{N}+(?:[.,\s\u066b\u066c]\p{N}+)*(?:\s*[KMB万億])?(?:\s*(?:views?|watching|回(?:視聴)?|人が視聴中))?$/iu,
  /^\p{N}+\s*(?:[smhdwy]|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s*ago$/iu,
  /^\p{N}+\s*(?:秒|分|時間|日|週間|か月|ヶ月|年)前$/u,
  /^\p{N}+\s+more$/iu,
];

function isMetadataOnlyText(text) {
  return METADATA_ONLY_PATTERNS.some(pattern => pattern.test(text));
}

/** コラボ判定マーカー（複数チャンネルアバター） */
const COLLAB_MARKER_SELECTOR = 'yt-avatar-stack-view-model, yt-collaboration-avatar-stack-view-model';
const COLLAB_BYLINE_SELECTOR = '#attributed-channel-name, .ytAvatarStackViewModelAvatarStackText, .yt-avatar-stack-view-model__avatar-stack-text';
const COLLAB_ROW_CLASS = 'ycb-collaboration-names';
const ORIGINAL_BYLINE_CLASS = 'ycb-original-byline';
const COLLABORATION_STORAGE = 'blockedCollaborationAuthors';
let collaborationWrites = Promise.resolve();

function videoIdentifier(item) {
  const watchOwner = item?.closest('ytd-video-owner-renderer, #owner');
  const renderer = item?.closest('ytd-video-renderer, yt-lockup-view-model, ytd-rich-item-renderer, ytd-compact-video-renderer');
  const href = watchOwner ? location.href : renderer?.querySelector('a[href^="/watch?v="]')?.href;
  if (!href) return null;
  const id = new URL(href, location.origin).searchParams.get('v');
  return /^[a-zA-Z0-9_-]{11}$/.test(id || '') ? id : null;
}

function rememberBlockedCollaborator(id, name) {
  if (!id || !name) return Promise.resolve();
  collaborationWrites = collaborationWrites.catch(() => {}).then(() => new Promise(resolve => {
    chrome.storage.local.get([COLLABORATION_STORAGE], values => {
      if (chrome.runtime.lastError) return resolve();
      const videos = values?.[COLLABORATION_STORAGE] || {};
      const previous = Array.isArray(videos[id]) ? videos[id] : [];
      if (previous.includes(name)) return resolve();
      chrome.storage.local.set({ [COLLABORATION_STORAGE]: { ...videos, [id]: [...previous, name] } }, () => {
        if (chrome.runtime.lastError) console.warn('Could not record a blocked collaborator for this video');
        resolve();
      });
    });
  }));
  return collaborationWrites;
}

/**
 * コラボ動画の2つ目以降のチャンネル名から先頭の接続詞を除去
 * 例: "、エルコレ~宗右衛門超TV~" → "エルコレ~宗右衛門超TV~"   (日)
 *     "and Some Channel"        → "Some Channel"             (英)
 *     "및 エルコレ~宗右衛門超TV~"  → "エルコレ~宗右衛門超TV~"   (韓)
 *     "和エルコレ~宗右衛門超TV~"   → "エルコレ~宗右衛門超TV~"   (中)
 */
function localeConjunction() {
  const locale = document.documentElement.lang || 'en';
  const language = locale.split('-')[0].toLowerCase();
  if (YOUTUBE_CONJUNCTIONS[language]) return YOUTUBE_CONJUNCTIONS[language];
  try {
    return new Intl.ListFormat(locale).formatToParts(['A', 'B'])
      .find(part => part.type === 'literal')?.value.trim().replace(/^[,،、]\s*/u, '');
  } catch {
    return '';
  }
}

function stripCollabConnector(text) {
  const result = text.replace(/^[\s　、，,;；&+・]+/, '').trim();
  if (result !== text.trim()) return result;
  const conjunction = localeConjunction();
  if (conjunction && result === conjunction) return '';
  if (conjunction && result.startsWith(conjunction) && /^\s/u.test(result.slice(conjunction.length))) {
    return result.slice(conjunction.length).trim();
  }
  const language = (document.documentElement.lang || 'en').split('-')[0].toLowerCase();
  const separators = { es: /^(?:y|e)\s+/i, it: /^(?:e|ed)\s+/i };
  const fallback = COLLAB_CONNECTOR_CJK[language] || separators[language];
  return fallback ? result.replace(fallback, '').trim() : result;
}

function cleanBylineText(text) {
  return text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim();
}

function cleanAuthorName(name) {
  const language = document.documentElement.lang;
  if (/^zu(?:-|$)/i.test(language)) return name.replace(/^(?:i|ne|no)-(?=\p{L})/iu, '');
  if (/^zh(?:-[a-z]{4})?-HK$/i.test(language)) return name.replace(/^[「『]+|[」』]+$/gu, '').trim();
  return name;
}

function isHiddenCollaboratorCount(text) {
  return /^(?:(?:other|plus|mais|más|weitere|and|他|ほか|あと|另|及)\s*)?\p{N}+(?:\s*(?:more(?: channels?)?|名|人|チャンネル|más|autres?|weitere|mais|ещ[её]|개|명|个|位))$/iu.test(text) ||
    /^(?:other|plus|mais|más|weitere|and|他|ほか|あと|另|及)\s*\p{N}+$/iu.test(text);
}

/**
 * ytd-video-renderer など #attributed-channel-name 形式のコラボから
 * 各チャンネル名を抽出する。テキストノードを巡回し、空文字列や接続詞単独ノードを除外。
 * @param {Element} item
 * @returns {string[]} - チャンネル名の配列（2以上ならコラボ確定）
 */
function readCollaborationByline(item) {
  const source = Array.from(item.querySelectorAll(COLLAB_BYLINE_SELECTOR))
    .find(element => isRenderedWithin(element.parentElement, item) &&
      (element.classList.contains(ORIGINAL_BYLINE_CLASS) || isRenderedWithin(element, item)));
  if (!source) return null;
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  const entries = [];
  let trailing = '';
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement.closest('[role="img"], [aria-hidden="true"], .block-btn, .ycb-collaboration-names')) continue;
    const text = cleanBylineText(node.textContent || '');
    if (!text) continue;
    const name = cleanAuthorName(entries.length ? stripCollabConnector(text) : text);
    const linkedName = node.parentElement.closest(CHANNEL_LINK_SELECTOR);
    if (!name || (!linkedName && (/^[\p{P}\s]+$/u.test(name) ||
      (/^ml(?:-|$)/i.test(document.documentElement.lang) && name === 'എന്നിവ')))) continue;
    const hiddenCount = entries.length > 0 && (isHiddenCollaboratorCount(text) || isHiddenCollaboratorCount(name));
    if (!linkedName && (isMetadataOnlyText(name) || hiddenCount)) {
      if (hiddenCount) trailing = text;
      continue;
    }
    if (entries.some(entry => entry.name === name)) continue;
    const badge = node.nextSibling?.nodeType === 1 && node.nextSibling.querySelector('[role="img"]');
    entries.push({ name, prefix: text.slice(0, text.indexOf(name)), linkedName, badge });
  }
  const trigger = source.querySelector('a[role="button"], button, [role="button"]') ||
    item.querySelector(COLLAB_MARKER_SELECTOR);
  if (entries.length === 1 && trigger && !trailing &&
      item.querySelectorAll('yt-avatar-stack-view-model yt-avatar-shape, yt-collaboration-avatar-stack-view-model yt-avatar-shape').length === 2) {
    const conjunction = localeConjunction();
    const value = entries[0].name;
    const delimiter = [conjunction && ` ${conjunction} `, '、'].find(separator => separator && value.split(separator).length === 2);
    if (delimiter) {
      const [first, second] = value.split(delimiter).map(cleanAuthorName);
      entries[0].name = first;
      entries.push({ name: second, prefix: delimiter.trim() });
    }
  }
  return entries.length >= 2 || (entries.length === 1 && trailing && trigger) ? { source, entries, trailing, trigger } : null;
}

function readLinkedCollaborators(item) {
  for (const byline of item.querySelectorAll(`ytd-channel-name, ${METADATA_ROW_SELECTOR}`)) {
    const authors = new Map();
    for (const link of byline.querySelectorAll(CHANNEL_LINK_SELECTOR)) {
      const name = cleanBylineText(link.textContent);
      if (name && !link.closest(`.${COLLAB_ROW_CLASS}`) && isRenderedWithin(link, item)) authors.set(name, link);
    }
    if (authors.size >= 2) return authors;
  }
  return null;
}

function channelPageOwner() {
  if (!/^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)(?:\/|$)/.test(location.pathname)) return '';
  const headline = document.querySelector('.yt-page-header-view-model__page-header-headline-info, .ytPageHeaderViewModelHeadlineInfo');
  const title = headline?.querySelector('yt-dynamic-text-view-model [role="text"]')?.textContent ||
    document.title.replace(/ - YouTube$/u, '');
  return cleanBylineText(title);
}

function readChannelPagePlainAuthors(source, raw, owner) {
  const conjunction = localeConjunction();
  for (const separator of ['、', conjunction && ` ${conjunction} `].filter(Boolean)) {
    const ownerFirst = raw.startsWith(owner + separator);
    const ownerLast = raw.endsWith(separator + owner);
    if (!ownerFirst && !ownerLast) continue;
    const otherNames = (ownerFirst ? raw.slice(owner.length + separator.length) :
      raw.slice(0, -owner.length - separator.length)).split(separator).map(cleanBylineText);
    if (otherNames.some(name => !name || name === owner || isMetadataOnlyText(name) || isHiddenCollaboratorCount(name))) continue;
    const names = ownerFirst ? [owner, ...otherNames] : [...otherNames, owner];
    return { source, entries: names.map((name, index) => ({ name, prefix: index ? separator.trim() : '' })) };
  }
  return null;
}

function readRelatedPlainAuthors(item, stack, source) {
  if (!stack || location.pathname !== '/watch' || !item.closest('#related')) return null;
  const count = stack.querySelectorAll('yt-avatar-shape').length;
  if (count < 2) return null;

  const label = cleanBylineText(source.textContent);
  const conjunction = localeConjunction();
  const separators = ['、', conjunction && ` ${conjunction} `].filter(Boolean);
  for (const separator of separators) {
    const names = label.split(separator).map(part => cleanAuthorName(cleanBylineText(part)));
    if (names.length !== count || new Set(names).size !== count ||
        names.some(name => !name || isMetadataOnlyText(name) || isHiddenCollaboratorCount(name))) continue;
    return { source, entries: names.map((name, index) => ({ name, source, prefix: index ? separator.trim() : '' })) };
  }
  return null;
}

function readLockupCollaborators(item) {
  const stack = item.querySelector(COLLAB_MARKER_SELECTOR);
  for (const row of item.querySelectorAll(METADATA_ROW_SELECTOR)) {
    const candidates = [];
    let identified = Boolean(stack);
    for (const source of row.querySelectorAll(COLLAB_TEXT_SPAN_SELECTOR)) {
      const link = source.querySelector(CHANNEL_LINK_SELECTOR);
      const raw = cleanBylineText(link?.textContent ?? source.textContent);
      if (!raw) continue;
      const name = cleanAuthorName(candidates.length ? stripCollabConnector(raw) : raw);
      if (!link && candidates.length && (isHiddenCollaboratorCount(raw) || isHiddenCollaboratorCount(name))) {
        const label = cleanBylineText(source.getAttribute('aria-label') || '');
        if (!isMetadataOnlyText(label) || isHiddenCollaboratorCount(label)) {
          const nativeControl = 'button:not(.block-btn), [role="button"]';
          if (!source.closest(nativeControl) && !source.querySelector(nativeControl)) {
            return { entries: candidates, more: { source, entries: [], trailing: raw, trigger: stack, loadRoster: !stack } };
          }
          return { entries: candidates };
        }
      }
      if (!link && (source.hasAttribute('aria-label') || isMetadataOnlyText(raw) || /^\p{N}+(?=\s|$)/u.test(raw))) break;
      if (!name || isMetadataOnlyText(name)) break;
      if (candidates.length && name !== raw) identified = true;
      if (candidates.some(entry => entry.name === name)) continue;
      candidates.push({ source, name, prefix: raw.slice(0, raw.indexOf(name)), linkedName: link });
    }
    if (identified && candidates.length >= 2) return { entries: candidates };
    const [candidate] = candidates;
    if (candidates.length === 1 && !candidate.linkedName) {
      const related = readRelatedPlainAuthors(item, stack, candidate.source);
      if (related) return { entries: related.entries, combined: related };
      const owner = channelPageOwner();
      if (owner) {
        const combined = readChannelPagePlainAuthors(candidate.source, candidate.name, owner);
        if (combined) return { entries: combined.entries, combined };
      }
    }
  }
  return null;
}

function clearCollaborationByline(item) {
  item.querySelectorAll(`.${COLLAB_ROW_CLASS}`).forEach(row => row.remove());
  item.querySelectorAll(`.${ORIGINAL_BYLINE_CLASS}`).forEach(source => source.classList.remove(ORIGINAL_BYLINE_CLASS));
}

async function fetchCollaboratorRoster(id) {
  const response = await fetch(new URL(`/watch?v=${id}`, location.origin), { signal: AbortSignal.timeout(8000) });
  if (!response.ok || new URL(response.url).searchParams.get('v') !== id) return [];
  const html = await response.text();
  const raw = html.match(/\b(?:var\s+)?ytInitialData\s*=\s*(\{[^\r\n]*?\})\s*;\s*<\/script>/u)?.[1];
  if (!raw) return [];
  const contents = JSON.parse(raw).contents?.twoColumnWatchNextResults?.results?.results?.contents;
  const owner = contents?.find(row => row.videoSecondaryInfoRenderer)?.videoSecondaryInfoRenderer.owner?.videoOwnerRenderer;
  const dialog = owner?.navigationEndpoint?.showDialogCommand?.panelLoadingStrategy?.inlineContent?.dialogViewModel;
  return (dialog?.customContent?.listViewModel?.listItems || []).flatMap(({ listItemViewModel: entry }) => {
    const name = entry?.title?.content?.trim();
    const id = entry?.title?.commandRuns?.[0]?.onTap?.innertubeCommand?.browseEndpoint?.browseId;
    return name && /^UC[\w-]{22}$/u.test(id || '') ? [{ name, path: `/channel/${id}` }] : [];
  });
}

function appendCollaboratorRoster(item, row, label, onBlock) {
  const id = videoIdentifier(item);
  if (!id) {
    row.append(label);
    return;
  }
  const details = document.createElement('details');
  details.className = 'ycb-collaboration-roster';
  const summary = document.createElement('summary');
  summary.className = 'ycb-collaboration-name';
  summary.textContent = label;
  const list = document.createElement('div');
  details.append(summary, list);
  row.append(details);
  const ja = document.documentElement.lang.startsWith('ja');
  let loading = false;
  details.addEventListener('click', event => event.stopPropagation());
  details.addEventListener('toggle', async () => {
    if (!details.open || loading || list.querySelector('a')) return;
    loading = true;
    list.textContent = ja ? '投稿者を読み込み中…' : 'Loading collaborators…';
    try {
      const authors = await fetchCollaboratorRoster(id);
      if (authors.length < 2) throw new Error('Collaborator list unavailable');
      const settings = await readSettings();
      if (!details.isConnected || details.closest('[hidden]') || videoIdentifier(item) !== id) return;
      if (!settings || settings[STORAGE_KEYS.BLOCKER_ENABLED] === false || settings[STORAGE_KEYS.SHOW_CLOSE_BUTTON] === false) return;
      const whitelist = new Set(settings[STORAGE_KEYS.WHITELISTED_CHANNELS] || []);
      list.replaceChildren();
      for (const { name, path } of authors) {
        const author = document.createElement('span');
        author.className = 'ycb-collaboration-author';
        const link = document.createElement('a');
        link.href = path;
        link.textContent = name;
        if (settings[STORAGE_KEYS.WHITELIST_BYPASS_ALL] === false || !whitelist.has(name)) {
          author.append(createChannelBlockButton(name, () => rememberBlockedCollaborator(id, name).then(onBlock)));
        }
        author.append(link);
        list.append(author);
      }
    } catch {
      list.textContent = ja ? '投稿者一覧を取得できませんでした。閉じて開き直すと再試行できます。' :
        'Could not load collaborators. Close and reopen to retry.';
    } finally {
      loading = false;
    }
  });
}

function renderCollaborationByline(item, { source, entries, trailing, trigger, loadRoster }, onBlock, keepOtherRows = false) {
  const previous = source.nextElementSibling;
  if (previous?.classList.contains(COLLAB_ROW_CLASS)) return;
  if (!keepOtherRows) clearCollaborationByline(item);
  const row = document.createElement('span');
  row.className = COLLAB_ROW_CLASS;
  function openNativeList(event) {
    event.stopPropagation();
    event.preventDefault();
    requestCollaboratorDialog(source);
    trigger.click();
  }
  function appendNativeControl(label) {
    const part = document.createElement('button');
    part.type = 'button';
    part.className = 'ycb-collaboration-name';
    part.textContent = label;
    part.addEventListener('click', openNativeList);
    return part;
  }
  for (const { name, prefix, linkedName, badge } of entries) {
    if (prefix) row.append(` ${prefix} `);
    const group = document.createElement('span');
    group.className = 'ycb-collaboration-author';
    let label;
    if (linkedName) {
      label = document.createElement('a');
      label.href = linkedName.href;
    } else {
      label = trigger ? appendNativeControl(name) : document.createElement('span');
    }
    label.textContent = name;
    if (badge) label.append(badge.cloneNode(true));
    group.append(createChannelBlockButton(name, () => rememberBlockedCollaborator(videoIdentifier(item), name).then(onBlock)), label);
    row.append(group, ' ');
  }
  if (trailing && trigger) row.append(appendNativeControl(trailing));
  if (trailing && loadRoster) appendCollaboratorRoster(item, row, trailing, onBlock);
  source.classList.add(ORIGINAL_BYLINE_CLASS);
  source.after(row);
}

// ============================================================
// 動画アイテム処理
// ============================================================

/** 動画タイトル要素のセレクタ（YouTube DOM 固有） */
const VIDEO_TITLE_SELECTOR = [
  "#video-title",
  "h3 a",
  "#title",
  "yt-formatted-string#description-text",
  "ytd-video-renderer #video-title",
  "yt-formatted-string#video-title",
  ".ytLockupMetadataViewModelTitle",
  ".yt-lockup-metadata-view-model__title",
  ".yt-lockup-metadata-view-model-wiz__title",
  ".ytLockupMetadataViewModelWizTitle",
].join(", ");

function filterVideoTitle(item, { titleKeywords, titleRegexList, parentSelectors }) {
  const title = item.querySelector(VIDEO_TITLE_SELECTOR)?.textContent;
  if (title && (matchesKeywordSets(title, titleKeywords) || titleRegexList.some(regex => matchesRegex(regex, title)))) {
    hideItemOrParent(item, parentSelectors);
  }
}

function matchesRegex(regex, value) {
  regex.lastIndex = 0;
  return regex.test(value);
}

function isRenderedWithin(element, container) {
  if (window.getComputedStyle(element).visibility === "hidden") return false;
  for (let node = element; node && node !== container; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.contentVisibility === "hidden") return false;
  }
  return true;
}

function findLockupChannel(item) {
  const metadata = item.querySelector("yt-content-metadata-view-model, yt-content-metadata-view-model-wiz") || item;
  const owner = Array.from(metadata.querySelectorAll(CHANNEL_LINK_SELECTOR))
    .find(link => link.textContent.trim() && isRenderedWithin(link, item));
  if (owner) return owner;

  const onChannelPage = /^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)(?:\/|$)/.test(window.location.pathname);
  if (onChannelPage && !item.querySelector(COLLAB_MARKER_SELECTOR)) return null;

  const rows = Array.from(item.querySelectorAll(METADATA_ROW_SELECTOR));
  const channelRow = rows.find(row => !row.querySelector(METADATA_DELIMITER_SELECTOR));
  let candidate;
  if (channelRow) {
    candidate = channelRow.querySelector(COLLAB_TEXT_SPAN_SELECTOR) ||
      channelRow.querySelector(".yt-core-attributed-string, .ytAttributedString, .yt-attributed-string") ||
      channelRow;
  } else {
    candidate = rows[0]?.querySelector(COLLAB_TEXT_SPAN_SELECTOR);
  }
  // チャンネルの動画一覧などでは、投稿者名がなく再生数だけが表示される。
  if (!candidate) return null;
  const text = cleanBylineText(candidate.textContent);
  if (isMetadataOnlyText(text) || (candidate.hasAttribute('aria-label') && /\p{N}/u.test(text))) return null;
  return candidate;
}

function clearCardButtons(item) {
  item.querySelectorAll(".block-btn").forEach(button => button.remove());
  clearCollaborationByline(item);
  delete item.dataset.blockChannelName;
  item.onmouseenter = null;
}

/**
 * 動画アイテムにブロックボタンを追加し、各フィルターで非表示判定を行う
 *
 * @param {Element} item - 対象DOM要素
 * @param {Object} options - 処理オプション
 * @param {Set<string>} options.blockedChannels      - ブロックリスト
 * @param {string}     options.channelSelector      - チャンネル名要素のセレクタ
 * @param {string|null} options.parentSelectors      - 非表示対象の親要素セレクタ
 * @param {Function}   options.onBlock               - ブロック後の再実行コールバック
 * @param {string[][]} options.channelKeywords       - チャンネルNGキーワードセット
 * @param {string[][]} options.titleKeywords         - タイトルNGキーワードセット
 * @param {RegExp[]}   options.channelRegexList      - チャンネル名正規表現リスト
 * @param {RegExp[]}   options.titleRegexList        - タイトル正規表現リスト
 * @param {Set<string>} options.whitelistedChannels   - ホワイトリスト
 * @param {boolean}    options.whitelistBypassAll    - ホワイトリスト全フィルターバイパスフラグ
 * @param {boolean}    options.hideShortsFlag        - ショート動画非表示フラグ
 * @param {boolean}    options.whitelistHideShorts   - ホワイトリストチャンネルのショートも非表示にするフラグ
 */
function processVideoItem(item, options) {
  const {
    blockedChannels = new Set(),
    channelSelector,
    isLockup = false,
    parentSelectors = null,
    onBlock,
    channelKeywords = [],
    titleKeywords = [],
    channelRegexList = [],
    titleRegexList = [],
    whitelistedChannels = new Set(),
    blockedCollaborations = {},
    whitelistBypassAll = false,
    hideShortsFlag = false,
    whitelistHideShorts = false,
    showCloseButton = true,
  } = options;

  // プレイリスト特有のタグがあれば処理スキップ
  if (item.querySelector("yt-collection-thumbnail-view-model")) {
    clearCardButtons(item);
    return;
  }

  const titleFilters = { titleKeywords, titleRegexList, parentSelectors };
  const linkedCollaborators = readLinkedCollaborators(item);
  const attributed = !linkedCollaborators ? readCollaborationByline(item) : null;
  const lockupGroup = !linkedCollaborators && !attributed && isLockup ? readLockupCollaborators(item) : null;
  const lockupCollaborators = lockupGroup?.entries;
  const channelNameElem = attributed?.source || linkedCollaborators?.values().next().value || lockupCollaborators?.[0].source || (isLockup ? findLockupChannel(item) :
    Array.from(item.querySelectorAll(channelSelector)).find(candidate => isRenderedWithin(candidate, item)));

  // チャンネルリンク（/@ または /channel/）が取れていれば確実にチャンネル名なので、行の誤検出判定は不要
  const channelNameLink = channelNameElem?.matches(CHANNEL_LINK_SELECTOR)
    ? channelNameElem
    : channelNameElem?.querySelector(CHANNEL_LINK_SELECTOR);

  if (!channelNameLink && !attributed && !lockupCollaborators) {
    // 再生数・日付行（•区切りがある行）を誤検出した場合はスキップ
    // ただし履歴等でチャンネル名と再生数が同じ行の場合はスキップしない
    const metadataRow = channelNameElem?.closest(METADATA_ROW_SELECTOR);
    if (metadataRow?.querySelector(METADATA_DELIMITER_SELECTOR)) {
      const container = metadataRow.parentElement;
      const allRows = container?.querySelectorAll(METADATA_ROW_SELECTOR) || [];
      const hasChannelRow = Array.from(allRows).some(row =>
        row !== metadataRow && !row.querySelector(METADATA_DELIMITER_SELECTOR)
      );
      const isStatsOnly = channelNameElem === metadataRow ||
        container?.matches('.ytContentMetadataViewModelMediumText, .yt-content-metadata-view-model--medium-text, .ytContentMetadataViewModelWizMediumText, .yt-content-metadata-view-model-wiz--medium-text');
      if (hasChannelRow || isStatsOnly) {
        clearCardButtons(item);
        filterVideoTitle(item, titleFilters);
        return;
      }
    }
  }

  let channelName = attributed?.entries[0].name || lockupCollaborators?.[0].name || (channelNameLink || channelNameElem)?.textContent.trim();
  const id = videoIdentifier(item);
  const remembered = id && Array.isArray(blockedCollaborations[id]) ? blockedCollaborations[id] : [];
  if (!channelName) {
    clearCardButtons(item);
    if (parentSelectors && remembered.some(name => blockedChannels.has(name)) &&
        !(whitelistBypassAll && remembered.some(name => whitelistedChannels.has(name)))) hideItemOrParent(item, parentSelectors);
    filterVideoTitle(item, titleFilters);
    return;
  }

  // コラボ動画検出：複数のチャンネル名を持つアバタースタック
  const isCollab = !!item.querySelector(COLLAB_MARKER_SELECTOR);
  let collabSpans = null;
  let allChannelNames = linkedCollaborators ? [...linkedCollaborators.keys()] :
    (attributed?.entries || lockupCollaborators)?.map(entry => entry.name) || [channelName];

  if (isCollab && !linkedCollaborators && !attributed && !lockupCollaborators) {
    // 形式1: Lockup（関連動画サイドバー等）—— 行内の複数 text span
    const channelRow = channelNameElem.closest(METADATA_ROW_SELECTOR);
    if (channelRow) {
      const candidates = Array.from(channelRow.querySelectorAll(COLLAB_TEXT_SPAN_SELECTOR))
        .map((span, idx) => {
          const raw = (span.textContent || '').trim();
          return { span, name: idx === 0 ? raw : stripCollabConnector(raw) };
        })
        .filter(({ span, name }) => name && !isMetadataOnlyText(name) && !isHiddenCollaboratorCount(name) &&
          (!span.hasAttribute('aria-label') || span.querySelector(CHANNEL_LINK_SELECTOR)))
        .filter(({ name }, index, entries) => entries.findIndex(entry => entry.name === name) === index);
      if (candidates.length >= 2 && (!channelNameLink || candidates.some(({ name }) => name === channelName))) {
        collabSpans = candidates.map(({ span }) => span);
        allChannelNames = candidates.map(({ name }) => name);
        channelName = allChannelNames[0];
      }
    }

  }

  // SPA遷移でチャンネル名が変わった場合、ボタンとホバー状態をリセット
  const channelNames = JSON.stringify(allChannelNames);
  if (item.dataset.blockChannelName !== channelNames) clearCardButtons(item);
  item.dataset.blockChannelName = channelNames;

  // ホワイトリスト判定（ホワイトリストが有効かつ登録済みの場合のみ適用）
  // コラボの場合はいずれかのチャンネルがホワイトリスト登録されていれば適用
  const isWhitelisted = whitelistBypassAll &&
    allChannelNames.some(name => whitelistedChannels.has(name));

  // ×ボタン処理
  if (isWhitelisted || !showCloseButton) {
    // ホワイトリスト登録チャンネル、または×ボタン非表示設定：既存の×ボタンがあれば全て削除
    item.querySelectorAll('.block-btn').forEach(btn => btn.remove());
    clearCollaborationByline(item);
  } else if (attributed) {
    renderCollaborationByline(item, attributed, onBlock);
  } else if (linkedCollaborators) {
    for (const [name, link] of linkedCollaborators) {
      if (link.previousElementSibling?.dataset.channelName !== name) {
        link.before(createChannelBlockButton(name, () => rememberBlockedCollaborator(id, name).then(onBlock)));
      }
    }
  } else if (lockupCollaborators) {
    if (lockupGroup.combined) {
      renderCollaborationByline(item, lockupGroup.combined, onBlock);
    } else {
      for (const entry of lockupCollaborators) {
        renderCollaborationByline(item, { source: entry.source, entries: [entry] }, onBlock, true);
      }
    }
    if (lockupGroup.more) renderCollaborationByline(item, lockupGroup.more, onBlock, true);
  } else if (collabSpans) {
    // コラボ動画（Lockup形式）：各チャンネル名 span の直前に × を1つずつ挿入
    collabSpans.forEach((span, idx) => {
      const name = allChannelNames[idx];
      if (!name) return;
      const prev = span.previousElementSibling;
      if (prev?.classList?.contains('block-btn')) return;
      const btn = createChannelBlockButton(name, onBlock);
      span.parentElement.insertBefore(btn, span);
    });
  } else {
    // 未登録チャンネル：×ボタンを挿入
    if (!channelNameElem.previousElementSibling?.matches('.block-btn')) {
      item.querySelectorAll('.block-btn').forEach(button => button.remove());
      const btn = createChannelBlockButton(channelName, onBlock);
      channelNameElem.before(btn);
    }
  }

  // 常に最新のチャンネル名でホバーイベントを設定
  item.onmouseenter = () => {
    hoveredChannelName = channelName;
  };

  // ホワイトリスト登録チャンネルのフィルター分岐
  if (isWhitelisted) {
    // ショート動画かどうか判定
    const isShortsItem = !!item.querySelector('a[href^="/shorts/"]');

    // ショート非表示がONかつホワイトリストのショートも非表示がONの場合、復元しない
    if (hideShortsFlag && whitelistHideShorts && isShortsItem) {
      hideItemOrParent(item, parentSelectors);
      return;
    }

    // 非表示になっていた場合は復元
    restoreElement(item);
    if (parentSelectors) restoreElement(item.closest(parentSelectors));
    // ホワイトリスト有効：全フィルターをスキップ
    return;
  }

  // ブロックリストによる非表示（コラボ動画はいずれかのチャンネルがマッチすれば非表示）
  if ([...allChannelNames, ...remembered].some(name => blockedChannels.has(name))) {
    if (parentSelectors == null) return;
    hideItemOrParent(item, parentSelectors);
    return;
  }

  // チャンネル名キーワードセットによるブロック判定（AND条件）
  if (allChannelNames.some(name => matchesKeywordSets(name, channelKeywords))) {
    hideItemOrParent(item, parentSelectors);
    return;
  }

  // チャンネル名正規表現によるブロック判定
  if (allChannelNames.some(name => channelRegexList.some(regex => matchesRegex(regex, name)))) {
    if (parentSelectors == null) return;
    hideItemOrParent(item, parentSelectors);
    return;
  }

  filterVideoTitle(item, titleFilters);
}

// ============================================================
// 正規表現パース
// ============================================================

/**
 * background 経由で正規表現リストを取得
 */
function getRegexListFromBackground(type) {
  return new Promise((resolve) => {
    if (!chrome.runtime?.id) {
      resolve([]);
      return;
    }
    try {
      chrome.runtime.sendMessage({ action: 'getRegexList', type }, (res) => {
        if (chrome.runtime.lastError) {
          resolve([]);
          return;
        }
        if (!res || res.ok === false) {
          resolve([]);
        } else {
          resolve(res.list || []);
        }
      });
    } catch (e) {
      resolve([]);
    }
  });
}

/**
 * ユーザー入力の正規表現文字列を RegExp に変換
 * /pattern/flags の形式を前提
 * @param {string} input
 * @returns {RegExp|null}
 */
function parseUserRegex(input) {
  if (!input) return null;
  const m = input.match(/^\/(.+)\/([a-z]*)$/i);
  if (!m) return null;

  let [, pattern, flags] = m;
  if (!flags.includes('u')) flags += 'u';
  try {
    return new RegExp(pattern, flags);
  } catch (e) {
    return null;
  }
}
