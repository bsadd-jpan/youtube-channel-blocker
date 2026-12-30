/*!
 * Copyright (c) 2025 AKS_Studio aki009
 * This software is licensed under the MIT License.
 * See the LICENSE file for details.
 */

// ============================================================
// content.js - メインロジック（runBlocker, Observer, 初期化）
//
// ユーティリティ関数は content-utils.js に分離
// 翻訳データは i18n.js に一元管理
//
// セクション:
//   - 定数定義（デバウンス・ショート・ページセレクタ）
//   - メイン処理: runBlocker
//   - ブロック解除: clearBlocks
//   - MutationObserver（DOM変更の監視）
//   - 初回実行
// ============================================================
// 定数定義
// ============================================================

const SCAN_DELAY = 100;
let scanTimer = null;
let scanInProgress = false;
let scanRequested = false;

// ============================================================
// ショート動画の非表示セレクタ定義
// ============================================================

const SHORTS_HIDE_RULES = [
  { childSelector: 'a[href^="/shorts/"]', parentSelector: "ytd-rich-shelf-renderer" },
  { childSelector: 'a[href^="/shorts/"]', parentSelector: "grid-shelf-view-model" },
  { childSelector: 'a[href^="/shorts/"]', parentSelector: "ytd-reel-shelf-renderer" },
  { childSelector: 'a[href^="/shorts/"]', parentSelector: "ytd-video-renderer" },
  { childSelector: 'a[href^="/shorts/"]', parentSelector: "ytd-compact-video-renderer" },
  { childSelector: 'a[href^="/shorts/"]', parentSelector: "yt-lockup-view-model" },
];

// ============================================================
// 各画面のセレクタ定義
// ============================================================

const PAGE_SELECTORS = [
  {
    // ホーム画面の動画
    itemSelector: "ytd-rich-grid-renderer ytd-rich-item-renderer",
    channelSelector: CHANNEL_LINK_SELECTOR,
    skipItem: hasRenderedLockup,
    parentSelectors: "ytd-rich-item-renderer, ytd-compact-video-renderer, ytd-compact-autoplay-renderer",
  },
  {
    // ホーム・登録チャンネル・関連動画などの Lockup カード
    itemSelector: "yt-lockup-view-model",
    isLockup: true,
    skipItem: item => {
      const legacyCard = item.closest("ytd-video-renderer, ytd-rich-item-renderer");
      return legacyCard && !isRenderedWithin(item, legacyCard);
    },
    parentSelectors: "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-compact-autoplay-renderer",
  },
  {
    // 関連動画サイドバー: ショート動画用
    itemSelector: "ytd-compact-video-renderer",
    channelSelector: "ytd-channel-name #text, #channel-name a, ytd-channel-name a",
    parentSelectors: "ytd-compact-video-renderer",
  },
  {
    // 検索結果動画
    itemSelector: "ytd-video-renderer",
    channelSelector: "#channel-name a, ytd-channel-name a, #attributed-channel-name",
    skipItem: hasRenderedLockup,
    parentSelectors: "ytd-video-renderer",
  },
  {
    // 検索画面のチャンネル名
    itemSelector: "ytd-channel-renderer",
    channelSelector: "ytd-channel-name #text, #channel-name a, ytd-channel-name a",
    parentSelectors: "ytd-channel-renderer",
  },
  {
    // 動画再生ページ
    itemSelector: "ytd-video-owner-renderer",
    channelSelector: "ytd-channel-name #text, ytd-channel-name a",
    parentSelectors: null,
  },
];

const CHANNEL_HEADER_SELECTOR = "yt-dynamic-text-view-model";
const COMMENT_THREAD_SELECTOR = "ytd-comment-thread-renderer";
const COMMENT_REPLY_SELECTOR = "ytd-comment-replies-renderer ytd-comment-view-model";
const WATCHED_SELECTORS = [
  ...PAGE_SELECTORS.map(({ itemSelector }) => itemSelector),
  ...SHORTS_HIDE_RULES.map(({ parentSelector }) => parentSelector),
  CHANNEL_HEADER_SELECTOR, COMMENT_THREAD_SELECTOR, COMMENT_REPLY_SELECTOR,
].join(", ");
const COLLAB_DIALOG_SELECTOR = "yt-dialog-view-model";
const COLLAB_DIALOG_TITLE = '.ytListItemViewModelTitle, .yt-list-item-view-model__title';
const OBSERVED_SELECTORS = `${WATCHED_SELECTORS}, ${COLLAB_DIALOG_SELECTOR}`;
const OWN_ELEMENTS = ".block-btn, .block-user-btn, #block-popup, .ycb-collaboration-names";
let collaboratorDialogRequestedUntil = 0;
let collaboratorDialog = null;
let collaboratorVideo = null;

function requestCollaboratorDialog(source) {
  collaboratorDialogRequestedUntil = Date.now() + 15000;
  collaboratorVideo = videoIdentifier(source);
  scheduleScan();
}

document.addEventListener('click', event => {
  if (!(event.target instanceof Element) || event.target.closest('.block-btn')) return;
  const trigger = event.target.closest(`${COLLAB_MARKER_SELECTOR}, #attributed-channel-name a[role="button"]`);
  if (trigger) {
    requestCollaboratorDialog(trigger);
    return;
  }
  const control = event.target.closest('button, [role="button"]');
  const metadata = control?.closest(METADATA_ROW_SELECTOR);
  if (metadata?.closest('yt-lockup-view-model') &&
      isHiddenCollaboratorCount(stripCollabConnector(cleanBylineText(control.textContent)))) {
    requestCollaboratorDialog(control);
  }
}, true);

function updateCollaboratorDialog({ showCloseButton, whitelistedChannels, whitelistBypassAll, onBlock }) {
  const visibleAuthor = 'yt-list-item-view-model a[href^="/channel/"], yt-list-item-view-model a[href^="/@"]';
  const visibleAuthors = dialog => Array.from(dialog.querySelectorAll(visibleAuthor)).filter(link => link.getClientRects().length);
  if (collaboratorDialog && (!collaboratorDialog.isConnected || !visibleAuthors(collaboratorDialog).length)) {
    collaboratorDialog.querySelectorAll('.block-btn').forEach(button => button.remove());
    collaboratorDialog = null;
  }
  if (!collaboratorDialog && Date.now() < collaboratorDialogRequestedUntil) {
    collaboratorDialog = Array.from(document.querySelectorAll(COLLAB_DIALOG_SELECTOR)).find(dialog => visibleAuthors(dialog).length >= 2);
    if (collaboratorDialog) collaboratorDialogRequestedUntil = 0;
  }
  if (!collaboratorDialog) return;
  const video = collaboratorVideo;
  for (const row of collaboratorDialog.querySelectorAll('yt-list-item-view-model')) {
    const author = row.querySelector(CHANNEL_LINK_SELECTOR);
    const heading = author?.querySelector(COLLAB_DIALOG_TITLE) || author?.closest(COLLAB_DIALOG_TITLE) || author;
    const existing = row.querySelector('.block-btn');
    const nameParts = heading?.cloneNode(true);
    nameParts?.querySelectorAll('.block-btn').forEach(button => button.remove());
    const name = nameParts?.textContent.trim();
    if (!name || !showCloseButton || (whitelistBypassAll && whitelistedChannels.has(name))) {
      existing?.remove();
    } else if (existing?.dataset.channelName !== name) {
      existing?.remove();
      author.before(createChannelBlockButton(name, () => rememberBlockedCollaborator(video, name).catch(() => {}).then(onBlock)));
    }
  }
}

function hasRenderedLockup(item) {
  return Array.from(item.querySelectorAll("yt-lockup-view-model"))
    .some(lockup => isRenderedWithin(lockup, item));
}

// ============================================================
// メイン処理: runBlocker
// ============================================================

/**
 * 各画面ごとにアイテムを処理し、ボタン追加＆ブロック判定
 */
async function runBlocker() {
  if (!chrome.runtime?.id || !document.body) return;
  if (scanInProgress) {
    scanRequested = true;
    return;
  }
  scanInProgress = true;
  try {
    await scanPage();
  } finally {
    scanInProgress = false;
    if (scanRequested) {
      scanRequested = false;
      scheduleScan();
    }
  }
}

async function scanPage() {
  // background 経由で正規表現リストを取得
  const [channelPatterns, titlePatterns] = await Promise.all([
    getRegexListFromBackground("channelRegex"),
    getRegexListFromBackground("titleRegex"),
  ]);

  if (!chrome.runtime?.id) return;

  const channelRegexList = channelPatterns.map(parseUserRegex).filter(Boolean);
  const titleRegexList = titlePatterns.map(parseUserRegex).filter(Boolean);

  const result = await readSettings();
  if (!result) return;

  clearBlocks();
  if (result[STORAGE_KEYS.BLOCKER_ENABLED] === false) {
    document.querySelectorAll(OWN_ELEMENTS).forEach(element => element.remove());
    document.querySelectorAll(`.${ORIGINAL_BYLINE_CLASS}`).forEach(source => source.classList.remove(ORIGINAL_BYLINE_CLASS));
    return;
  }

  const blockedChannels = new Set(result[STORAGE_KEYS.BLOCKED_CHANNELS] || []);
  const whitelistedChannels = new Set(result[STORAGE_KEYS.WHITELISTED_CHANNELS] || []);
  const whitelistBypassAll = result[STORAGE_KEYS.WHITELIST_BYPASS_ALL] !== false;
  const whitelistHideShorts = !!result[STORAGE_KEYS.WHITELIST_HIDE_SHORTS];
  showBlockPopupFlag = result[STORAGE_KEYS.SHOW_BLOCK_POPUP] !== false;
  const showCloseButton = result[STORAGE_KEYS.SHOW_CLOSE_BUTTON] !== false;
  const hideShortsFlag = !!result[STORAGE_KEYS.HIDE_SHORTS_FLAG];

  // チャンネル名フィルター用キーワードセット
  const channelKeywords = (result[STORAGE_KEYS.CHANNEL_KEYWORD_SETS] || [])
    .slice(0, LIMITS.KEYWORD_SETS)
    .map((set) => set.slice(0, LIMITS.KEYWORDS_PER_SET));

  // タイトルフィルター用キーワードセット
  const titleKeywords = (result[STORAGE_KEYS.TITLE_KEYWORD_SETS] || [])
    .slice(0, LIMITS.KEYWORD_SETS)
    .map((set) => set.slice(0, LIMITS.KEYWORDS_PER_SET));

  // ショート動画非表示
  if (hideShortsFlag) {
    SHORTS_HIDE_RULES.forEach(({ childSelector, parentSelector }) => {
      hideParentByChildSelector(childSelector, parentSelector);
    });
  }

  // フィルターコンテキスト（全ページセレクタ共通）
  const filterContext = {
    blockedChannels,
    blockedCollaborations: result[COLLABORATION_STORAGE] || {},
    onBlock: runBlocker,
    channelKeywords,
    titleKeywords,
    channelRegexList,
    titleRegexList,
    whitelistedChannels,
    whitelistBypassAll,
    hideShortsFlag,
    whitelistHideShorts,
    showCloseButton,
  };

  // 各ページセレクタのアイテムを処理
  PAGE_SELECTORS.forEach(({ itemSelector, skipItem, ...selectorConfig }) => {
    document.querySelectorAll(itemSelector).forEach((item) => {
      if (skipItem?.(item)) return;
      processVideoItem(item, { ...filterContext, ...selectorConfig });
    });
  });
  updateCollaboratorDialog(filterContext);

  // チャンネルページ
  document.querySelectorAll(CHANNEL_HEADER_SELECTOR).forEach((item) => {
    const isChannelPage = !!item
      .closest(".yt-page-header-view-model__page-header-headline-info, .ytPageHeaderViewModelHeadlineInfo")
      ?.querySelector("yt-content-metadata-view-model");

    if (isChannelPage) {
      processVideoItem(item, {
        ...filterContext,
        channelSelector: '[role="text"]',
        channelRegexList: [],
        titleRegexList: [],
      });
    }
  });

  // コメント欄処理（ユーザー単位で非表示）
  const blockedComments = new Set(result[STORAGE_KEYS.BLOCKED_COMMENTS] || []);

  // 親コメント用
  document.querySelectorAll(COMMENT_THREAD_SELECTOR).forEach((item) => {
    processCommentUserBlock(item, {
      blockedComments,
      userSelector: "#author-text span",
      onBlock: runBlocker,
    });
  });

  // 返信コメント用
  document.querySelectorAll(COMMENT_REPLY_SELECTOR).forEach((item) => {
    processCommentUserBlock(item, {
      blockedComments,
      userSelector: "#header-author #author-text span",
      onBlock: runBlocker,
    });
  });
}

function readSettings() {
  return new Promise(resolve => {
    try {
      chrome.storage.local.get([...Object.values(STORAGE_KEYS), COLLABORATION_STORAGE], result => {
        resolve(chrome.runtime.lastError ? null : result);
      });
    } catch {
      resolve(null);
    }
  });
}

// ============================================================
// ブロック解除
// ============================================================

/**
 * すべてのブロックを解除（無効化時）
 */
function clearBlocks() {
  for (const element of hiddenElements.keys()) restoreElement(element);
}

function restoreElement(element) {
  if (!hiddenElements.has(element)) return;
  if (element.style.display === "none") element.style.display = hiddenElements.get(element);
  hiddenElements.delete(element);
}

// ============================================================
// MutationObserver（DOM変更の監視）
// ============================================================

const observer = new MutationObserver((mutationsList) => {
  for (const mutation of mutationsList) {
    const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
    if (target?.closest(OWN_ELEMENTS)) continue;
    const changed = [...mutation.addedNodes, ...mutation.removedNodes];
    if (changed.length && changed.every(node => node.nodeType === 1 && node.matches(OWN_ELEMENTS))) continue;
    if (target?.closest(OBSERVED_SELECTORS) || [...mutation.addedNodes].some(node =>
      node.nodeType === 1 && (node.matches(OBSERVED_SELECTORS) || node.querySelector(OBSERVED_SELECTORS))
    )) {
      scheduleScan();
      return;
    }
  }
});

window.addEventListener('yt-navigate-finish', () => {
  hoveredChannelName = null;
  collaboratorDialogRequestedUntil = 0;
  collaboratorVideo = null;
  scheduleScan();
});

function scheduleScan() {
  if (scanTimer !== null) return;
  scanTimer = setTimeout(() => {
    scanTimer = null;
    runBlocker();
  }, SCAN_DELAY);
}

// ============================================================
// ストレージ変更の監視
// ============================================================

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.values(STORAGE_KEYS).some(key => key in changes)) scheduleScan();
});

// ============================================================
// 初回実行
// ============================================================

function initializeBlocker() {
  observer.observe(document.body, {
    childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href", "hidden"],
  });
  runBlocker();
}

if (document.body) {
  initializeBlocker();
} else {
  document.addEventListener("DOMContentLoaded", initializeBlocker, { once: true });
}
