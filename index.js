// 洛雪音源 · YesPlayMusic 音乐来源插件
//
// 曲库是 QQ 音乐：搜索、封面与歌词走 QQ 音乐自己的公开接口，不需要登录。
// 播放地址先交给用户在设置里填写的洛雪音乐（LX Music）音源解析：
// sourceUrl 可以填一个在线音源索引地址（txt / Markdown / JSON / HTML 里的 .js
// 直链，例如 lx-music-source 的 README），插件拉取后解析成有序音源列表；也可以
// 直接填一个或多个 .js 直链。播放时按列表顺序尝试，失败或超时自动换下一个。
// 没有音源、或音源答不上时，再试 QQ 音乐给出的免费地址。
//
// 插件协议见 https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.zh-CN.md

import { runLx } from './lx.js';

const SEARCH_API = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const LYRIC_API = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg';
const VKEY_API = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const COVER_API = 'https://y.gtimg.cn/music/photo_new/T002R300x300M000';
const REFERER = 'https://y.qq.com/';
// The lyric endpoint closes the connection for non-browser agents, so every
// request presents one.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const PAGE_SIZE = 30;
const LX_SOURCE = 'tx';
const QUALITIES = ['128k', '320k', 'flac', 'flac24bit'];
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
// stream() 在宿主里最多跑 60 秒；给多音源切换留出总预算，单个音源也不让它无限等。
const STREAM_BUDGET_MS = 42000;
const SOURCE_ATTEMPT_MS = 30000;
const SCRIPT_LOAD_MS = 15000;
// 音源脚本缓存：避免每首歌都重新下载 600 KB 脚本，也让脚本下载慢时还能用旧副本。
const SCRIPT_CACHE_PREFIX = 'lx-script:';
const SCRIPT_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
// 缓存脚本解析失败时，只有缓存超过这个时长才值得重新下载（否则多半是这首歌解析不了）。
const SCRIPT_RETRY_REFRESH_AFTER_MS = 2 * 60 * 60 * 1000;
// 音源返回地址后先做一次 Range 探测，CDN 已挂或拒绝访问就换下一个音源。
const PROBE_TIMEOUT_MS = 4000;
const PROBE_MIN_BUDGET_MS = 1200;
// 在线音源索引（txt / Markdown / JSON / HTML 里的 .js 直链）缓存与限制。
const INDEX_CACHE_PREFIX = 'lx-index:';
const INDEX_REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;
const INDEX_LOAD_MS = 10000;
const MAX_INDEX_BYTES = 512 * 1024;
const MAX_LISTED_SOURCES = 20;
const MAX_URLS_PER_SOURCE = 3;
const GITHUB_RAW_MIRROR = 'https://gh-proxy.org/';
// 记录每个音源最近一次解析成功/失败，下次优先试上次成功的音源，最近失败的排到最后。
const HEALTH_KEY = 'lx-health';
const HEALTH_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_HEALTH_ENTRIES = 60;
// 在「发现 → 洛雪音源」页面里点标签停用的音源（存 canonicalKey 列表）。
const REMOVED_KEY = 'lx-removed';

// QQ 音乐关掉了网页版搜索接口（client_search_cp 一律 500），网关上的桌面包
// 搜索方法也只剩 2001；匿名请求还能用的只有移动端方法。它只接受 POST 的 JSON
// 包，查询串形式一律回 2001；每次搜索还要带一个新的 searchid，重复使用同一个
// 会被当成重放。
function searchBody(keyword, page) {
  return {
    comm: { ct: 19, cv: 1859, uin: '0' },
    req: {
      module: 'music.search.SearchCgiService',
      method: 'DoSearchForQQMusicMobile',
      param: {
        query: keyword,
        num_per_page: PAGE_SIZE,
        page_num: page,
        search_type: 0,
        searchid: String(Date.now()) + String(Math.floor(Math.random() * 1000000)),
      },
    },
  };
}

export async function search({ query, kind, offset }) {
  if (kind && kind !== 'tracks') return { tracks: [], more: false };
  const keyword = String(query || '').trim();
  if (!keyword) return { tracks: [], more: false };
  const page = Math.max(1, Math.floor((Number(offset) || 0) / PAGE_SIZE) + 1);
  const answer = await postJSON(SEARCH_API, searchBody(keyword, page));
  const songs = (answer && answer.req && answer.req.data && answer.req.data.body && answer.req.data.body.item_song) || [];
  return { tracks: songs.map(toTrack), more: songs.length >= PAGE_SIZE };
}

export async function lyrics({ id }) {
  const songmid = songID(id);
  const url = `${LYRIC_API}?format=json&nobase64=1&songmid=${encodeURIComponent(songmid)}&g_tk=5381`;
  const data = await getJSON(url);
  if (!data || (data.retcode !== 0 && data.code !== 0)) throw new Error('歌词接口没有返回歌词');
  return { lrc: String(data.lyric || ''), translation: String(data.trans || '') };
}

export async function stream({ id, quality }) {
  const songmid = songID(id);
  const wanted = pickQuality(quality);
  const reasons = [];
  const expanded = await expandSources(setting('sourceUrl'), Date.now() + INDEX_LOAD_MS + 2000);
  for (const error of expanded.errors) reasons.push(error);
  let active = activeEntries(expanded.entries, setting('disabledSources'));
  if (!expanded.entries.length && !expanded.errors.length) reasons.push('还没有填写洛雪音源地址');
  else if (!active.length && expanded.entries.length) reasons.push('音源全部被停用了');
  if (active.length > 1) {
    const ordered = orderByHealth(active);
    if (ordered.map((entry) => entry.number).join() !== active.map((entry) => entry.number).join()) {
      console.log(`[luoxue] 按历史结果调整尝试顺序：${ordered.map((entry) => `#${entry.number} ${entry.name}`).join(' → ')}`);
    }
    active = ordered;
  }
  const deadline = Date.now() + STREAM_BUDGET_MS;

  const scripts = new Map();
  function scriptFor(entry) {
    if (!scripts.has(entry)) {
      const promise = loadScriptFrom(entry.urls);
      promise.catch(() => {});
      scripts.set(entry, promise);
    }
    return scripts.get(entry);
  }
  if (active.length) scriptFor(active[0]);

  for (let index = 0; index < active.length; index++) {
    const remaining = deadline - Date.now();
    if (remaining < 1500) {
      reasons.push('音源切换超时');
      console.log(`[luoxue] 跳过剩余 ${active.length - index} 个音源：总时长超限`);
      break;
    }
    if (index + 1 < active.length) scriptFor(active[index + 1]);
    const budget = Math.min(SOURCE_ATTEMPT_MS, remaining);
    const entry = active[index];
    try {
      const musicInfo = {
        songmid,
        id: songmid,
        source: LX_SOURCE,
        name: '',
        singer: '',
        albumName: '',
        interval: 0,
        _types: { '128k': '128k', '320k': '320k', flac: 'flac', flac24bit: 'flac24bit' },
      };
      const url = await attemptSource(entry, scriptFor(entry), musicInfo, wanted, budget);
      recordHealth(entry, true);
      console.log(`[luoxue] 音源 #${entry.number} ${entry.name}（${hostOf(entry.urls[0])}）解析成功`);
      return { url, type: typeOf(url, wanted), quality: wanted };
    } catch (error) {
      const text = shortError(error);
      recordHealth(entry, false);
      console.log(`[luoxue] 音源 #${entry.number} ${entry.name}（${hostOf(entry.urls[0])}）失败：${text}`);
      reasons.push(`#${entry.number} ${entry.name}：${text}`);
    }
  }

  try {
    const url = secure(await withTimeout(freeURL(songmid), Math.max(3000, Math.min(10000, deadline - Date.now())), 'QQ 音乐接口超时'));
    if (url) return { url, type: 'm4a' };
    reasons.push('QQ 音乐没有给出免费地址');
  } catch (error) {
    reasons.push(shortError(error));
  }
  const detail = reasons.length > 4 ? `共 ${reasons.length} 条失败：${reasons.slice(-3).join('；')}` : reasons.join('；');
  throw new Error(`拿不到播放地址：${detail || '换一首试试'}`);
}

export async function testConnection({ settings }) {
  const raw = settings && settings.sourceUrl !== undefined ? settings.sourceUrl : setting('sourceUrl');
  const deadline = Date.now() + INDEX_LOAD_MS + 8000;
  const expanded = await expandSources(raw, deadline);
  const all = numberEntries(expanded.entries);
  const rules = compileDisabled(setting('disabledSources'));
  const active = all.filter((entry) => !isDisabled(entry, rules));
  if (!all.length) {
    if (expanded.errors.length) return `加载音源地址失败：${expanded.errors.join('；')}`;
    return '没有填写洛雪音源地址：只播放 QQ 音乐的免费地址。';
  }
  if (!active.length) {
    const errors = expanded.errors.length ? `${expanded.errors.join('；')}。` : '';
    return `${errors}共 ${all.length} 个音源，全部已停用：到侧边栏「发现 → 音源管理」点标签启用。`;
  }

  // 宿主一次调用最多等 30 秒：脚本下载用并发池（只是 fetch），初始化必须串行
  // （音源脚本都读写同一个 globalThis.lx，不能同时跑）。
  const testDeadline = Date.now() + 18000;
  const loaded = new Map();
  let cursor = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (cursor < active.length) {
      const entry = active[cursor++];
      if (Date.now() > testDeadline - 5000) {
        loaded.set(entry.number, { error: '测试超时' });
        continue;
      }
      try {
        const script = await withTimeout(loadScriptFrom(entry.urls, 6000), 6500, '音源脚本下载超时');
        loaded.set(entry.number, { text: script.text });
      } catch (error) {
        loaded.set(entry.number, { error: shortError(error) });
      }
    }
  }));

  const results = new Map();
  for (const entry of active) {
    const item = loaded.get(entry.number);
    if (!item || item.error) {
      // 下载失败多半是网络抖动，不算音源本身坏，不自动停用。
      results.set(entry.number, { ok: false, hard: false, error: item ? item.error : '测试超时' });
      continue;
    }
    if (Date.now() > testDeadline) {
      results.set(entry.number, { ok: false, hard: false, error: '测试超时' });
      continue;
    }
    let lx = null;
    try {
      lx = runLx(item.text);
      const sources = await withTimeout(lx.sources(1500), 1700, '音源初始化超时');
      if (!sources.length) throw new Error('音源没有响应初始化');
      if (sources.indexOf('tx') < 0) throw new Error(`不支持 QQ 音乐（支持 ${sources.join('/')}）`);
      results.set(entry.number, { ok: true, sources });
    } catch (error) {
      results.set(entry.number, { ok: false, hard: true, error: shortError(error) });
    } finally {
      if (lx) {
        try {
          lx.close();
        } catch (error) {
          // ignore
        }
      }
    }
  }

  // 测试不通过的音源直接在「发现 → 音源管理」里关掉。
  const autoDisabled = [];
  for (const entry of active) {
    const result = results.get(entry.number);
    if (result && !result.ok && result.hard && setRemoved(canonicalKey(entry.urls[0]), true)) autoDisabled.push(entry.number);
  }
  if (autoDisabled.length) {
    console.log(`[luoxue] 测试不通过，已自动停用 ${autoDisabled.length} 个音源：${autoDisabled.join(',')}`);
    try {
      if (host.cache && typeof host.cache.invalidate === 'function') host.cache.invalidate(['browse']);
    } catch (error) {
      // 缓存失效失败不影响本次返回
    }
  }

  const health = readHealth();
  const lines = [];
  const enabledNow = active.length - autoDisabled.length;
  const offCount = all.length - enabledNow;
  const head = `${expanded.fromIndex ? '在线索引已加载：' : ''}共 ${all.length} 个音源，启用 ${enabledNow} 个`;
  lines.push(offCount ? `${head}（停用 ${offCount} 个）。` : `${head}。`);
  for (const error of expanded.errors) lines.push(error);
  const failed = active.filter((entry) => {
    const result = results.get(entry.number);
    return !result || !result.ok;
  });
  if (!failed.length) {
    lines.push(`启用的 ${active.length} 个音源全部测试通过。`);
  } else {
    lines.push(`测试不通过 ${failed.length} 个：`);
    for (const entry of failed) {
      const result = results.get(entry.number);
      const reason = result && result.error ? `：${result.error}` : '';
      const tail = result && result.hard ? '已自动停用' : '未停用（可能是网络问题）';
      lines.push(`${entry.number}. ${entry.name} — ${tail}${reason}${healthNote(health, entry)}`);
    }
  }
  lines.push('启用/停用音源：到侧边栏「发现 → 音源管理」点 ✅/⛔ 标签。');
  let report = lines.join('\n');
  if (report.length > 900) report = `${report.slice(0, 880)}\n…`;
  return report;
}

// 「发现 → 洛雪音源」这一页：每个音源一个可点击的标签，点一下启用/停用，
// 序号与设置弹窗里「测试连接」列出的列表一致。
export async function browse({ page }) {
  const action = String(page || '');
  let changed = false;
  if (action.indexOf('off:') === 0) changed = setRemoved(action.slice(4), true);
  else if (action.indexOf('on:') === 0) changed = setRemoved(action.slice(3), false);
  if (changed) {
    console.log(`[luoxue] 音源管理更新 ${action} -> ${JSON.stringify(removedList())}`);
    try {
      if (host.cache && typeof host.cache.invalidate === 'function') host.cache.invalidate(['browse']);
    } catch (error) {
      // 缓存失效失败不影响本次返回
    }
  }
  let expanded;
  try {
    expanded = await expandSources(setting('sourceUrl'), Date.now() + INDEX_LOAD_MS + 4000);
  } catch (error) {
    expanded = { entries: [], errors: [shortError(error)], fromIndex: false };
  }
  const all = numberEntries(expanded.entries);
  const rules = compileDisabled(setting('disabledSources'));
  const chips = all.map((entry) => {
    const off = isDisabled(entry, rules);
    return {
      title: `${off ? '⛔' : '✅'} ${entry.number}. ${entry.name}`,
      page: `${off ? 'on' : 'off'}:${canonicalKey(entry.urls[0])}`,
      selected: !off,
    };
  });
  const enabled = all.filter((entry) => !isDisabled(entry, rules)).length;
  const sections = [];
  if (!all.length) {
    const detail = expanded.errors.length ? `加载失败：${expanded.errors.join('；')}` : '还没有填写在线音源索引地址，请先到插件设置里填写。';
    sections.push({ title: '还没有音源', subtitle: detail });
  } else {
    sections.push({
      title: `${all.length} 个音源，启用 ${enabled} 个`,
      subtitle: '点上面的标签启用或停用，停用的音源播放时直接跳过；序号与「测试连接」一致。',
    });
  }
  return {
    filters: chips.length ? [chips] : [],
    sections,
  };
}

function toTrack(song) {
  const singers = Array.isArray(song.singer) ? song.singer : [];
  const album = song.album || {};
  const albummid = String(album.mid || song.albummid || '');
  return {
    id: `tx:${song.mid || song.songmid}`,
    name: String(song.name || song.songname || ''),
    artists: singers.map((singer) => ({ id: String(singer.mid || singer.id || ''), name: String(singer.name || '') })),
    album: {
      id: albummid,
      name: String(album.name || song.albumname || ''),
      imageUrl: albummid ? `${COVER_API}${albummid}.jpg` : '',
    },
    duration: (Number(song.interval) || 0) * 1000,
  };
}

function songID(value) {
  const text = String(value == null ? '' : value);
  const cut = text.indexOf(':');
  return (cut >= 0 ? text.slice(cut + 1) : text).trim();
}

function pickQuality(value) {
  const asked = String(value || '');
  if (QUALITIES.indexOf(asked) >= 0) return asked;
  if (asked === 'lossless') return 'flac';
  if (asked === 'high') return '320k';
  if (asked === 'standard') return '128k';
  const configured = setting('quality');
  return QUALITIES.indexOf(configured) >= 0 ? configured : '320k';
}

// secure upgrades a plain-http address on a music CDN to https. The player runs
// in a web view that refuses cleartext media from some builds, and every CDN
// here serves TLS; any other host is left exactly as the source gave it.
function secure(url) {
  const text = String(url || '');
  const match = /^http:\/\/([^/?#]+)/.exec(text);
  if (!match) return text;
  const host = match[1].replace(/:\d+$/, '').toLowerCase();
  const trusted = /(^|\.)(qq\.com|gtimg\.cn|music\.126\.net|kugou\.com|kuwo\.cn|migu\.cn)$/.test(host);
  return trusted ? `https://${text.slice(7)}` : text;
}

function typeOf(url, quality) {
  if (quality === 'flac' || quality === 'flac24bit') return 'flac';
  const path = String(url).split('?')[0].toLowerCase();
  if (path.endsWith('.flac')) return 'flac';
  if (path.endsWith('.m4a') || path.endsWith('.mp4')) return 'm4a';
  return 'mp3';
}

function setting(key) {
  try {
    const value = host.setting(key);
    return typeof value === 'string' ? value.trim() : '';
  } catch (error) {
    return '';
  }
}

// 把 sourceUrl 拆成若干条“音源规格”：.js 结尾的是脚本直链，其余当作在线索引。
function parseSourceSpecs(text) {
  const seen = new Set();
  const out = [];
  for (const part of String(text || '').split(/[\s,;，；]+/)) {
    const url = part.trim().replace(/[),.;]+$/, '');
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ kind: isScriptUrl(url) ? 'script' : 'index', url });
  }
  return out;
}

function isScriptUrl(url) {
  const text = String(url || '').split(/[?#]/)[0];
  return /\.js$/i.test(text);
}

function nameFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    let base = (parts.pop() || '').replace(/\.js$/i, '');
    if (!base || /^(latest|index|main|dist|source|sources|bundle|all)$/i.test(base)) base = parts.pop() || base;
    return base || hostOf(url);
  } catch (error) {
    return hostOf(url);
  }
}

function hostOf(url) {
  const match = /^https?:\/\/([^/?#]+)/i.exec(String(url || ''));
  return match ? match[1] : String(url || '');
}

// 同一个音源经常同时有 GitHub Raw、github.com、jsDelivr 和 gh-proxy 镜像链接，
// 归一化后只算一个音源，镜像链接留作下载失败时的备用地址。
function canonicalKey(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch (error) {
    return String(raw || '').toLowerCase();
  }
  let host = url.hostname.toLowerCase();
  let path = url.pathname;
  const rest = path.replace(/^\/+/, '');
  const embedded = /^(?:https?:\/\/)?((?:raw\.githubusercontent\.com|github\.com|gist\.githubusercontent\.com|gist\.github\.com|cdn\.jsdelivr\.net|fastly\.jsdelivr\.net)\/.+)$/i.exec(rest);
  if (embedded && !/(^|\.)(githubusercontent\.com|github\.com|jsdelivr\.net)$/i.test(host)) {
    const inner = embedded[1];
    const cut = inner.indexOf('/');
    host = inner.slice(0, cut).toLowerCase();
    path = inner.slice(cut);
  }
  if (host === 'github.com') {
    const raw = /^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/i.exec(path);
    if (raw) {
      host = 'raw.githubusercontent.com';
      path = `/${raw[1]}/${raw[2]}/${raw[3]}`;
    }
  }
  if (host === 'cdn.jsdelivr.net' || host === 'fastly.jsdelivr.net') {
    const gh = /^\/gh\/([^/@]+)\/([^/@]+)@([^/]+)\/(.+)$/i.exec(path);
    if (gh) {
      host = 'raw.githubusercontent.com';
      path = `/${gh[1]}/${gh[2]}/${gh[3]}/${gh[4]}`;
    }
  }
  return (host + path).toLowerCase();
}

// 把配置里的直链和在线索引展开成去重后的有序音源列表。
async function expandSources(rawText, deadline) {
  const specs = parseSourceSpecs(rawText);
  const entries = [];
  const errors = [];
  let fromIndex = false;
  for (const spec of specs) {
    if (spec.kind === 'script') {
      mergeEntry(entries, { name: nameFromUrl(spec.url), urls: [spec.url] });
      continue;
    }
    const remaining = Math.max(2000, deadline - Date.now());
    try {
      const list = await loadIndex(spec.url, Math.min(INDEX_LOAD_MS, remaining));
      fromIndex = true;
      console.log(`[luoxue] 在线索引 ${spec.url} 解析出 ${list.length} 个音源`);
      for (const item of list) mergeEntry(entries, item);
    } catch (error) {
      const text = shortError(error);
      errors.push(`索引 ${hostOf(spec.url)} 加载失败：${text}`);
      console.log(`[luoxue] 在线索引 ${spec.url} 加载失败：${text}`);
    }
  }
  return { entries: entries.slice(0, MAX_LISTED_SOURCES), errors, fromIndex };
}

function mergeEntry(entries, item) {
  if (!item || !Array.isArray(item.urls) || !item.urls.length) return;
  const primary = item.urls[0];
  const key = canonicalKey(primary);
  let existing = null;
  for (const entry of entries) {
    const entryKey = canonicalKey(entry.urls[0]);
    if (entryKey === key) {
      existing = entry;
      break;
    }
  }
  if (existing) {
    for (const url of item.urls) {
      if (existing.urls.indexOf(url) < 0 && existing.urls.length < MAX_URLS_PER_SOURCE) existing.urls.push(url);
    }
    if (!existing.name && item.name) existing.name = cleanLabel(item.name);
    return;
  }
  if (entries.length >= MAX_LISTED_SOURCES) return;
  const urls = [];
  for (const url of item.urls) {
    if (urls.indexOf(url) < 0 && urls.length < MAX_URLS_PER_SOURCE) urls.push(url);
  }
  entries.push({ name: cleanLabel(item.name) || nameFromUrl(primary), urls });
}

function numberEntries(entries) {
  return entries.map((entry, index) => ({ name: entry.name, urls: entry.urls, number: index + 1 }));
}

function activeEntries(entries, disabledText) {
  const rules = compileDisabled(disabledText);
  return numberEntries(entries).filter((entry) => !isDisabled(entry, rules));
}

function parseDisabled(text) {
  return String(text || '')
    .split(/[\s,;，；、]+/)
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

// 停用规则：序号、序号范围（1-5）、名称/主机/URL 片段，例如 "2,5"、"fish"；
// "*" 或 "all" 停用全部；"+fish" / "only:fish" 表示只保留匹配的音源。
function compileDisabled(text) {
  const rules = { all: false, only: false, blacklist: [], whitelist: [], removed: removedList() };
  let onlyMode = false;
  for (const token of parseDisabled(text)) {
    if (token === '*' || token === 'all' || token === '全部') {
      rules.all = true;
      continue;
    }
    if (token.indexOf('+') === 0 || token.indexOf('only:') === 0) {
      const value = token.indexOf('+') === 0 ? token.slice(1) : token.slice(5);
      rules.only = true;
      onlyMode = true;
      for (const item of expandToken(value)) rules.whitelist.push(item);
      continue;
    }
    const value = token.charAt(0) === '-' ? token.slice(1) : token;
    for (const item of expandToken(value)) {
      if (onlyMode) rules.whitelist.push(item);
      else rules.blacklist.push(item);
    }
  }
  if (rules.only && !rules.whitelist.length) rules.only = false;
  return rules;
}

function expandToken(token) {
  const range = /^(\d+)\s*[-~–—]\s*(\d+)$/.exec(token);
  if (!range) return token ? [token] : [];
  let low = Number(range[1]);
  let high = Number(range[2]);
  if (low > high) {
    const swap = low;
    low = high;
    high = swap;
  }
  if (high - low > 100) high = low + 100;
  const out = [];
  for (let value = low; value <= high; value++) out.push(String(value));
  return out;
}

function removedList() {
  try {
    const value = host.storage.get(REMOVED_KEY);
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
  } catch (error) {
    return [];
  }
}

// 把某个音源设为停用（true）或启用（false），返回是否真的改动了，重复调用不会再翻转。
function setRemoved(key, removed) {
  if (!key) return false;
  const list = removedList();
  const at = list.indexOf(key);
  if (removed) {
    if (at >= 0) return false;
    list.push(key);
  } else {
    if (at < 0) return false;
    list.splice(at, 1);
  }
  try {
    host.storage.set(REMOVED_KEY, list);
  } catch (error) {
    // storage 不可用时忽略
  }
  return true;
}

function readHealth() {
  try {
    const value = host.storage.get(HEALTH_KEY);
    return value && typeof value === 'object' ? value : {};
  } catch (error) {
    return {};
  }
}

function writeHealth(map) {
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX_HEALTH_ENTRIES) {
      keys.sort((a, b) => healthTime(map[a]) - healthTime(map[b]));
      for (let index = 0; index < keys.length - MAX_HEALTH_ENTRIES; index++) delete map[keys[index]];
    }
    host.storage.set(HEALTH_KEY, map);
  } catch (error) {
    // storage 不可用或已满时不影响播放
  }
}

function healthTime(item) {
  if (!item || typeof item !== 'object') return 0;
  return Math.max(Number(item.okAt) || 0, Number(item.failAt) || 0);
}

function recordHealth(entry, ok) {
  const key = canonicalKey(entry.urls[0]);
  const map = readHealth();
  const item = map[key] && typeof map[key] === 'object' ? map[key] : {};
  const now = Date.now();
  if (ok) {
    item.okAt = now;
    item.fails = 0;
  } else {
    item.failAt = now;
    item.fails = (Number(item.fails) || 0) + 1;
  }
  map[key] = item;
  writeHealth(map);
}

function healthNote(health, entry) {
  const item = health[canonicalKey(entry.urls[0])];
  if (!item || typeof item !== 'object') return '';
  const okAt = Number(item.okAt) || 0;
  const failAt = Number(item.failAt) || 0;
  if (okAt && okAt >= failAt) return '（上次成功）';
  if (failAt) return '（上次失败）';
  return '';
}

// 尝试顺序：上次成功的 → 没试过的 → 最近失败的 → 失败已过冷却的；组内保持列表原顺序。
function orderByHealth(entries) {
  if (entries.length < 2) return entries;
  const health = readHealth();
  const now = Date.now();
  const groups = [[], [], [], []];
  for (const entry of entries) {
    const item = health[canonicalKey(entry.urls[0])];
    let group = 1;
    if (item && typeof item === 'object') {
      const okAt = Number(item.okAt) || 0;
      const failAt = Number(item.failAt) || 0;
      if (okAt && okAt >= failAt) group = 0;
      else if (failAt && now - failAt < HEALTH_COOLDOWN_MS) group = 2;
      else group = 3;
    }
    groups[group].push(entry);
  }
  return groups[0].concat(groups[1], groups[2], groups[3]);
}

function matchToken(entry, haystack, token) {
  if (/^\d+$/.test(token)) return Number(token) === entry.number;
  return haystack.indexOf(token) >= 0;
}

// 停用项支持序号（按完整列表编号）、序号范围、名称/主机/URL 片段，也支持在
// 「发现 → 洛雪音源」里点标签停用（存在 storage 里）。
function isDisabled(entry, rules) {
  if (!rules) return false;
  if (rules.removed.indexOf(canonicalKey(entry.urls[0])) >= 0) return true;
  const haystack = [entry.name, nameFromUrl(entry.urls[0]), hostOf(entry.urls[0])].concat(entry.urls).join(' ').toLowerCase();
  if (rules.only) return !rules.whitelist.some((token) => matchToken(entry, haystack, token));
  if (rules.all) return true;
  return rules.blacklist.some((token) => matchToken(entry, haystack, token));
}

async function loadIndex(url, ms) {
  const cached = readCachedIndex(url);
  if (cached && Date.now() - cached.at <= INDEX_REFRESH_AFTER_MS) return cached.entries;
  try {
    const text = await fetchIndexText(url, ms);
    const entries = parseIndex(text, url);
    if (!entries.length) throw new Error('索引里没有找到 .js 音源链接');
    writeCachedIndex(url, entries);
    return entries;
  } catch (error) {
    if (cached) {
      console.log(`[luoxue] 在线索引刷新失败，改用缓存：${shortError(error)}`);
      return cached.entries;
    }
    throw error;
  }
}

async function fetchIndexText(url, ms) {
  return fetchWithCandidates(url, Math.max(1500, ms), readIndex, '索引下载超时');
}

async function readIndex(url) {
  const response = await fetch(url, {
    headers: { Accept: 'text/plain, text/markdown, application/json, text/html, */*', 'User-Agent': UA },
  });
  if (!response.ok) throw new Error(`索引返回 ${response.status}`);
  const text = await response.text();
  if (!text.trim()) throw new Error('索引内容是空的');
  if (text.length > MAX_INDEX_BYTES) throw new Error('索引超过 512 KiB，拒绝加载');
  return text;
}

// 国内加速镜像（形如 https://gh-proxy.org/https://raw.githubusercontent.com/... 或
// https://gh-proxy.org/raw.githubusercontent.com/...）。用户填镜像链接时，把它拆出
// 真正的直链，直链和 gh-proxy 互为备用候选：哪个能通就用哪个。
const PROXY_HOSTS = /^(gh-proxy\.org|ghfast\.top|gh\.llkk\.cc|github\.moeyy\.xyz|ghproxy\.cn|gh\.api\.99988866\.xyz|ghp\.ci|ghproxy\.net)$/i;
const EMBEDDABLE_HOSTS = 'raw\\.githubusercontent\\.com|github\\.com|gist\\.githubusercontent\\.com|gist\\.github\\.com|cdn\\.jsdelivr\\.net|fastly\\.jsdelivr\\.net';

function embeddedTarget(url) {
  try {
    const parsed = new URL(url);
    if (!PROXY_HOSTS.test(parsed.hostname)) return '';
    const rest = (parsed.pathname + parsed.search).replace(/^\/+/, '');
    if (/^https?:\/\//i.test(rest)) return rest;
    if (new RegExp('^(?:' + EMBEDDABLE_HOSTS + ')/', 'i').test(rest)) return 'https://' + rest;
    return '';
  } catch (error) {
    return '';
  }
}

function ghProxyOf(url) {
  try {
    const parsed = new URL(url);
    if (/(^|\.)raw\.githubusercontent\.com$/i.test(parsed.hostname)) {
      return GITHUB_RAW_MIRROR + String(url).replace(/^https?:\/\//i, '');
    }
  } catch (error) {
    // ignore
  }
  return '';
}

// GitHub Raw 在部分网络下会直接断开，失败时顺带试一下 gh-proxy 镜像；反过来，
// 填的是 gh-proxy 这类加速链接时，镜像挂了也能退回直链。
function fetchCandidates(url) {
  const out = [];
  function push(item) {
    if (item && out.indexOf(item) < 0) out.push(item);
  }
  push(url);
  const direct = embeddedTarget(url);
  if (direct) {
    push(direct);
    push(ghProxyOf(direct));
  } else {
    push(ghProxyOf(url));
  }
  return out;
}

// 直连和镜像各有独立限时：直连卡住时不能把预算全耗光，镜像还要有机会试。
async function fetchWithCandidates(url, ms, read, timeoutText) {
  const candidates = fetchCandidates(url);
  const deadline = Date.now() + Math.max(1000, ms);
  let lastError = null;
  for (let index = 0; index < candidates.length; index++) {
    const remaining = deadline - Date.now();
    if (remaining < 800) break;
    const hasFallback = index + 1 < candidates.length;
    const budget = hasFallback ? Math.min(remaining, Math.max(1500, Math.min(6000, Math.floor(remaining * 0.6)))) : remaining;
    try {
      return await withTimeout(read(candidates[index]), budget, timeoutText);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(timeoutText);
}

function parseIndex(text, indexUrl) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const trimmed = source.trim();
  if (trimmed.charAt(0) === '{' || trimmed.charAt(0) === '[') {
    const parsed = parseIndexJSON(trimmed);
    if (parsed && parsed.length) return parsed;
  }
  const entries = [];
  const byKey = new Map();
  let section = '';

  function add(name, rawUrl) {
    const url = normalizeHttpUrl(rawUrl, indexUrl);
    if (!url || !isScriptUrl(url)) return;
    const key = canonicalKey(url);
    let entry = byKey.get(key);
    if (!entry) {
      if (entries.length >= MAX_LISTED_SOURCES) return;
      entry = { name: cleanLabel(name) || nameFromUrl(url), urls: [] };
      byKey.set(key, entry);
      entries.push(entry);
    } else if (!entry.name && name) {
      entry.name = cleanLabel(name);
    }
    if (entry.urls.indexOf(url) < 0 && entry.urls.length < MAX_URLS_PER_SOURCE) entry.urls.push(url);
  }

  for (const line of source.split(/\r?\n/)) {
    const heading = headingOf(line);
    if (heading !== null) {
      if (heading) section = heading;
      continue;
    }
    for (const link of scriptLinksInLine(line)) add(section, link);
  }
  return entries.filter((entry) => entry.urls.length);
}

function parseIndexJSON(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return null;
  }
  let list = data;
  if (data && !Array.isArray(data) && typeof data === 'object') {
    for (const key of ['sources', 'list', 'items', 'data', 'musicSources']) {
      if (Array.isArray(data[key])) {
        list = data[key];
        break;
      }
    }
  }
  if (!Array.isArray(list)) return null;
  const entries = [];
  const byKey = new Map();
  for (const item of list) {
    let name = '';
    let raw = '';
    if (typeof item === 'string') {
      raw = item;
    } else if (item && typeof item === 'object') {
      name = cleanLabel(item.name || item.title || item.label || '');
      raw = String(item.url || item.link || item.script || item.src || (Array.isArray(item.urls) ? item.urls[0] : '') || '');
    }
    const url = normalizeHttpUrl(raw, '');
    if (!url || !isScriptUrl(url)) continue;
    const key = canonicalKey(url);
    let entry = byKey.get(key);
    if (!entry) {
      if (entries.length >= MAX_LISTED_SOURCES) continue;
      entry = { name: name || nameFromUrl(url), urls: [] };
      byKey.set(key, entry);
      entries.push(entry);
    } else if (!entry.name && name) {
      entry.name = name;
    }
    if (entry.urls.indexOf(url) < 0 && entry.urls.length < MAX_URLS_PER_SOURCE) entry.urls.push(url);
  }
  return entries;
}

function headingOf(line) {
  const md = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
  if (md) return cleanLabel(md[2]);
  const html = /^\s*<h([1-6])[^>]*>([\s\S]*?)<\/h\1>\s*$/i.exec(line);
  if (html) return cleanLabel(html[2]);
  return null;
}

function scriptLinksInLine(line) {
  const out = [];
  const absolute = /https?:\/\/[^\s<>"'`()\[\]{}，。；、]+?\.js(?:\?[^\s<>"'`()\[\]{}，。；、]*)?/gi;
  let match;
  while ((match = absolute.exec(line))) out.push(match[0]);
  const relative = /(?:\]\(|href\s*=\s*["'])([^"'()\s]+?\.js(?:\?[^"'()\s]*)?)/gi;
  while ((match = relative.exec(line))) {
    if (!/^https?:\/\//i.test(match[1])) out.push(match[1]);
  }
  return out;
}

function normalizeHttpUrl(raw, base) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const url = base ? new URL(text, base) : new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.href;
  } catch (error) {
    return /^https?:\/\//i.test(text) ? text : '';
  }
}

function cleanLabel(text) {
  return String(text || '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

function readCachedIndex(url) {
  try {
    const entry = host.storage.get(INDEX_CACHE_PREFIX + url);
    if (!entry || !Array.isArray(entry.entries) || !entry.entries.length) return null;
    const entries = [];
    for (const item of entry.entries) {
      if (!item || !Array.isArray(item.urls) || !item.urls.length) continue;
      entries.push({ name: String(item.name || nameFromUrl(item.urls[0])), urls: item.urls.slice(0, MAX_URLS_PER_SOURCE) });
    }
    if (!entries.length) return null;
    return { at: Number(entry.at) || 0, entries };
  } catch (error) {
    return null;
  }
}

function writeCachedIndex(url, entries) {
  try {
    host.storage.set(INDEX_CACHE_PREFIX + url, { at: Date.now(), entries });
  } catch (error) {
    // storage 不可用或已满时不影响播放
  }
}

// 按直链顺序读取音源脚本：新鲜缓存 → 逐个下载（含镜像）→ 过期缓存兜底。
async function loadScriptFrom(urls, ms) {
  for (const url of urls) {
    const cached = readCachedScript(url);
    if (cached && Date.now() - cached.at <= SCRIPT_REFRESH_AFTER_MS) return { text: cached.text, cached: true, at: cached.at };
  }
  try {
    const text = await fetchEntryScript(urls, ms || SCRIPT_LOAD_MS);
    writeCachedScript(urls[0], text);
    return { text, cached: false };
  } catch (error) {
    for (const url of urls) {
      const cached = readCachedScript(url);
      if (cached) return { text: cached.text, cached: true, at: cached.at };
    }
    throw error;
  }
}

async function loadScriptFresh(urls, ms) {
  const text = await fetchEntryScript(urls, ms);
  writeCachedScript(urls[0], text);
  return text;
}

function entryCandidates(urls) {
  const out = [];
  for (const url of urls) {
    for (const candidate of fetchCandidates(url)) {
      if (out.indexOf(candidate) < 0) out.push(candidate);
    }
  }
  return out;
}

async function fetchEntryScript(urls, ms) {
  const candidates = entryCandidates(urls);
  const deadline = Date.now() + Math.max(1000, ms);
  let lastError = null;
  for (let index = 0; index < candidates.length; index++) {
    const remaining = deadline - Date.now();
    if (remaining < 800) break;
    const hasFallback = index + 1 < candidates.length;
    const budget = hasFallback ? Math.min(remaining, Math.max(1500, Math.min(6000, Math.floor(remaining * 0.6)))) : remaining;
    try {
      return await withTimeout(fetchScript(candidates[index]), budget, '音源脚本下载超时');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('音源脚本下载超时');
}

async function attemptSource(entry, scriptPromise, musicInfo, wanted, budget) {
  const deadline = Date.now() + budget;
  const loaded = await scriptPromise;
  try {
    return await resolveWithText(loaded.text, musicInfo, wanted, deadline - Date.now());
  } catch (error) {
    if (!loaded.cached || error.unplayable) throw error;
    if (Date.now() - (loaded.at || 0) < SCRIPT_RETRY_REFRESH_AFTER_MS) throw error;
    const remaining = deadline - Date.now();
    if (remaining < 2500) throw error;
    console.log(`[luoxue] 缓存的音源脚本解析失败，改为重新下载：${shortError(error)}`);
    const text = await loadScriptFresh(entry.urls, Math.min(SCRIPT_LOAD_MS, remaining - 500));
    return resolveWithText(text, musicInfo, wanted, deadline - Date.now());
  }
}

async function resolveWithText(text, musicInfo, wanted, timeoutMs) {
  if (timeoutMs < 800) throw new Error('音源解析超时');
  const deadline = Date.now() + timeoutMs;
  const lx = runLx(text);
  let url = '';
  try {
    url = await withTimeout(lx.resolve(LX_SOURCE, musicInfo, wanted), timeoutMs, '音源解析超时');
  } finally {
    try {
      lx.close();
    } catch (error) {
      // ignore
    }
  }
  if (!url) throw new Error('音源没有返回播放地址');
  const finalUrl = secure(url);
  const remaining = deadline - Date.now();
  if (remaining >= PROBE_MIN_BUDGET_MS) {
    try {
      await probePlayable(finalUrl, Math.min(PROBE_TIMEOUT_MS, remaining));
    } catch (error) {
      error.unplayable = true;
      throw error;
    }
  }
  return finalUrl;
}

// 探测播放地址是否真的能取到数据。416 表示 Range 越界但文件存在，也算可用。
async function probePlayable(url, ms) {
  let timer = null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  try {
    const request = fetch(url, {
      headers: { Range: 'bytes=0-1', 'User-Agent': UA, Referer: REFERER, Accept: '*/*' },
      redirect: 'follow',
      signal: controller ? controller.signal : undefined,
    });
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (controller) {
          try {
            controller.abort();
          } catch (error) {
            // ignore
          }
        }
        reject(new Error('探测超时'));
      }, Math.max(1000, ms));
    });
    const response = await Promise.race([request, timeout]);
    if (!response) throw new Error('探测失败');
    try {
      if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
    } catch (error) {
      // ignore
    }
    const status = response.status;
    if (status === 200 || status === 206 || status === 416) return;
    throw new Error(`返回 ${status}`);
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || /探测超时/.test(String((error && error.message) || '')));
    throw new Error(`播放地址不可用（${aborted ? '探测超时' : shortError(error)}）`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchScript(url) {
  const response = await fetch(url, {
    headers: { Accept: 'text/javascript, application/javascript, */*', 'User-Agent': UA },
  });
  if (!response.ok) throw new Error(`下载音源脚本失败（${response.status}）`);
  const text = await response.text();
  if (!text.trim()) throw new Error('音源脚本是空的');
  if (text.length > MAX_SCRIPT_BYTES) throw new Error('音源脚本超过 2 MiB，拒绝执行');
  return text;
}

function readCachedScript(url) {
  try {
    const entry = host.storage.get(SCRIPT_CACHE_PREFIX + url);
    if (!entry || typeof entry.text !== 'string' || !entry.text) return null;
    if (entry.text.length > MAX_SCRIPT_BYTES) return null;
    return { text: entry.text, at: Number(entry.at) || 0 };
  } catch (error) {
    return null;
  }
}

function writeCachedScript(url, text) {
  try {
    host.storage.set(SCRIPT_CACHE_PREFIX + url, { at: Date.now(), text });
  } catch (error) {
    // storage 不可用或已满时不影响播放
  }
}

function shortError(error) {
  const text = error && error.message ? error.message : String(error || '未知错误');
  return String(text).replace(/\s+/g, ' ').slice(0, 160);
}

function withTimeout(promise, ms, text) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(text)), Math.max(1, ms));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function postJSON(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: REFERER, 'User-Agent': UA },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`接口返回 ${response.status}`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error('接口没有返回 JSON');
  }
}

async function getJSON(url) {
  const response = await fetch(url, { headers: { Referer: REFERER, 'User-Agent': UA } });
  if (!response.ok) throw new Error(`接口返回 ${response.status}`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error('接口没有返回 JSON');
  }
}

// freeURL asks QQ Music for the address it hands out without a login. Most
// paid songs answer with an empty purl; the LX source above is the real path.
async function freeURL(songmid) {
  const guid = String(Math.floor(Math.random() * 9000000000) + 1000000000);
  const payload = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: { guid, songmid: [songmid], songtype: [0], uin: '0', loginflag: 1, platform: '20' },
    },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
  };
  const response = await fetch(VKEY_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: REFERER, 'User-Agent': UA },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`QQ 音乐接口返回 ${response.status}`);
  const data = await response.json();
  const answer = (data && data.req_0 && data.req_0.data) || {};
  const row = (answer.midurlinfo && answer.midurlinfo[0]) || {};
  if (!row.purl) return '';
  const base = (answer.sip && answer.sip[0]) || 'https://ws.stream.qqmusic.qq.com/';
  return `${base}${row.purl}`;
}
