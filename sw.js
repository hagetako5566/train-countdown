/*
 * 圏外でも開けるように、アプリのファイルを端末に保存する（Service Worker）。
 *
 * 版が混ざらない仕組み:
 *   - index.html は train.js を「train.js?v=（中身から計算した値）」という名前で読み込む。
 *   - 新しい index.html を見つけたら、先にその train.js を取り、中身が v= の値と合うことを確かめて保存し、
 *     最後に index.html を差し替える。途中で失敗したら、前の版の組をそのまま使う。
 *   - 前の版の train.js も 1 つ残す（前の index.html を開いている途中の画面のため）。
 *
 * localStorage（登録内容）には触れない（Service Worker からは読み書きできない）。
 * 同じサイトにあるほかのアプリのために、扱うのはこのフォルダのファイルと、PREFIX で始まる保存場所だけにする。
 */
"use strict";

const BASE = new URL("./", self.location.href);
const PREFIX = "train-countdown:" + BASE.pathname + ":";
const CACHE = PREFIX + "v1";
const WAIT_MS = 2000; // 電波が弱いとき、新しい版を待つ上限。過ぎたら保存した版を表示する
const GIVE_UP_MS = 30000; // 裏で続けている取得をあきらめるまで

const INDEX = new URL("index.html", BASE).href;
const SCRIPT_PATH = new URL("train.js", BASE).pathname;
const EXTRAS = [
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/maskable-512.png",
  "icons/apple-touch-icon.png",
].map((name) => new URL(name, BASE).href);

/** 中身から決まる値。改行の違い（CRLF / LF）は無視する */
async function versionOf(text) {
  const bytes = new TextEncoder().encode(text.replace(/\r/g, ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** index.html が読み込む train.js。このアプリの index.html でなければ null */
function scriptOf(html) {
  const m = /<script src="(train\.js\?v=([0-9a-f]{16}))">/.exec(html);
  return m && { url: new URL(m[1], BASE).href, version: m[2] };
}

function page(html) {
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/** 新しい版があれば、そろったことを確かめてから保存する。戻り値は最新の index.html の中身 */
async function refresh() {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), GIVE_UP_MS);
  async function download(url) {
    const response = await fetch(url, { cache: "no-cache", signal: abort.signal });
    if (!response.ok) throw new Error(url + ": " + response.status);
    return response.text();
  }
  try {
    const cache = await caches.open(CACHE);
    const html = await download(INDEX);
    const script = scriptOf(html);
    if (!script) throw new Error("このアプリの index.html ではありません");
    if (!(await cache.match(script.url))) {
      const js = await download(script.url);
      if ((await versionOf(js)) !== script.version) throw new Error("index.html と train.js の版が合いません");
      await cache.put(script.url, new Response(js, { headers: { "Content-Type": "text/javascript; charset=utf-8" } }));
    }
    const saved = await cache.match(INDEX);
    const before = saved ? await saved.text() : null;
    if (before === html) return html;
    await cache.put(INDEX, page(html));
    const previous = before && scriptOf(before);
    for (const request of await cache.keys()) {
      const isScript = new URL(request.url).pathname === SCRIPT_PATH;
      if (isScript && request.url !== script.url && !(previous && request.url === previous.url)) await cache.delete(request);
    }
    return html;
  } finally {
    clearTimeout(timer);
  }
}

let refreshing = null;
/** 同時に何度呼ばれても、取得は 1 つにまとめる */
function refreshOnce() {
  if (!refreshing) {
    refreshing = refresh().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

/** 画面を開くとき: 新しい版を優先し、取れない・遅いときは保存した版 */
async function openPage(update) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(INDEX);
  if (!saved) return page(await update);
  const html = await Promise.race([update.catch(() => null), new Promise((resolve) => setTimeout(resolve, WAIT_MS, null))]);
  return html === null ? saved : page(html);
}

async function openScript(request) {
  const cache = await caches.open(CACHE);
  return (await cache.match(request.url)) || fetch(request);
}

/** アイコンなど: 新しいものを取り、取れなければ保存したもの */
async function openExtra(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request.url, response.clone()).catch(() => {});
    return response;
  } catch (e) {
    const saved = await cache.match(request.url);
    if (saved) return saved;
    throw e;
  }
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    refreshOnce().then(async () => {
      const cache = await caches.open(CACHE);
      // アイコンなどは、取れなくてもアプリは動くので失敗を無視する
      await Promise.all(EXTRAS.map((url) => cache.add(new Request(url, { cache: "no-cache" })).catch(() => {})));
    })
  );
});

self.addEventListener("activate", (event) => {
  // 消すのは、このフォルダのこのアプリの古い保存場所だけ
  event.waitUntil(
    caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith(PREFIX) && n !== CACHE).map((n) => caches.delete(n))))
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const address = url.origin + url.pathname;
  if (request.mode === "navigate" && (address === BASE.href || address === INDEX)) {
    const update = refreshOnce();
    event.waitUntil(update.catch(() => {})); // 保存した版を表示したあとも、次に開くときのために取得を続ける
    event.respondWith(openPage(update).catch(() => fetch(request)));
  } else if (url.origin === BASE.origin && url.pathname === SCRIPT_PATH && url.search) {
    event.respondWith(openScript(request).catch(() => fetch(request)));
  } else if (EXTRAS.includes(url.href)) {
    event.respondWith(openExtra(request));
  }
});
