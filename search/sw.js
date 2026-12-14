/* 产物库检索站 — 分片缓存 Service Worker
 * 只缓存 data/products.*.json 与 data/fp.*.bin 这类分片文件;
 * HTML/JS/manifest/stats/category_shards 一律走网络, 保证代码与元数据即时更新。
 * ★ 分片并非"内容不变": 同名文件会被原地重建。因此页面请求一律带 ?v=<内容指纹>,
 *   缓存按完整 URL 精确匹配(cache-first 才安全); 同名路径只保留最新指纹那一条。
 * 缓存名带 CACHE_VER: 站点结构升级时改这个数字即可整体失效旧缓存。
 */
'use strict';
const CACHE_VER = 13;   // 2026-12-14: 纳入 RDKit WASM 缓存(7.1MB, 慢网 30s); 顺便清掉旧版规则缓存
const CACHE_NAME = 'cocrystal-shards-v' + CACHE_VER;
// 接管 products 分片 + RDKit WASM(内容不变, 带 ?v= 指纹, cache-first 安全, 回访秒开)。
// fp.*.bin 不接管: 它靠 ETag 重校验(structsearch.js 里 cache:'no-cache'),
// 交给 SW 做 cache-first 会让相似度检索用上旧指纹库。
const DATA_RE = /\/data\/(products\.\d+\.json)$|\/lib\/rdkit\/(RDKit_minimal\.js|RDKit_minimal\.wasm)$/;

self.addEventListener('install', (ev) => {
  self.skipWaiting();
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('cocrystal-shards-') && k !== CACHE_NAME).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!DATA_RE.test(url.pathname)) return;   // 非分片: 不介入, 走浏览器默认缓存

  ev.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    // ★ 2026-12-05d: 必须**精确匹配**。分片是"同名原地改内容"的(重建库/命名修复/删条目),
    //   旧版这里用 ignoreSearch:true 而且还按路径缓存 —— 分片内容一变, 用户仍然命中旧副本,
    //   现象就是"下拉选了某个库, 匹配 0 条"(旧分片里没有这个类别的任何记录)。
    //   现在页面侧请求 URL 带 ?v=<内容指纹>(manifest.bytes / fp_chunks.counts),
    //   指纹变了 URL 就变, 缓存自然取不到旧条目。
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok){
      await cache.put(req, res.clone());       // clone 后再返回给页面
      // 同一路径只保留最新指纹那一条, 否则每次数据更新都会多留一整份旧分片(428 个 10MB 级文件)
      try {
        const keys = await cache.keys();
        await Promise.all(keys.filter(k => {
          try { const u = new URL(k.url); return u.pathname === url.pathname && u.search !== url.search; }
          catch(e){ return false; }
        }).map(k => cache.delete(k)));
      } catch(e){}
    }
    return res;
  })());
});
