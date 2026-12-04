// 洛雪音源 · YesPlayMusic 音乐来源插件
//
// 曲库是 QQ 音乐：搜索、封面与歌词走 QQ 音乐自己的公开接口，不需要登录。
// 播放地址先交给用户在设置里填写的洛雪音乐（LX Music）自定义音源解析；
// 没有音源、或音源答不上时，再试 QQ 音乐给出的免费地址。
//
// 插件协议见 https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.zh-CN.md

import { loadLx } from './lx.js';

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
  const sourceUrl = setting('sourceUrl');
  const reasons = [];

  if (sourceUrl) {
    try {
      const lx = await loadLx(sourceUrl);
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
        const url = secure(await lx.resolve(LX_SOURCE, musicInfo, wanted));
        return { url, type: typeOf(url, wanted), quality: wanted };
      } finally {
        lx.close();
      }
    } catch (error) {
      reasons.push(error.message);
    }
  } else {
    reasons.push('还没有填写洛雪音源地址');
  }

  try {
    const url = secure(await freeURL(songmid));
    if (url) return { url, type: 'm4a' };
    reasons.push('QQ 音乐没有给出免费地址');
  } catch (error) {
    reasons.push(error.message);
  }
  throw new Error(`拿不到播放地址：${reasons.join('；') || '换一首试试'}`);
}

export async function testConnection({ settings }) {
  const sourceUrl = String((settings && settings.sourceUrl) || setting('sourceUrl')).trim();
  if (!sourceUrl) return '没有填写洛雪音源地址：只播放 QQ 音乐的免费地址。';
  const lx = await loadLx(sourceUrl);
  try {
    const sources = await lx.sources();
    return sources.length ? `音源已载入，支持 ${sources.join(' / ')}` : '音源已载入';
  } finally {
    lx.close();
  }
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
