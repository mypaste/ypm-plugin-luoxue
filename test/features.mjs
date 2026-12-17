// 音源索引 / 自动切换 / 镜像 / 发现页管理 / 测试连接 的离线检查：不联网，全部用假的 fetch。
// node test/features.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLx } from '../lx.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = JSON.parse(fs.readFileSync(path.join(here, '../plugin.json'), 'utf8'));
const rules = plugin.permissions.network.map((p) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i'));
const allowedHost = (host) => rules.some((rule) => rule.test(host));

const settings = { sourceUrl: '', quality: '' };
const storage = new Map();
let invalidated = 0;
globalThis.host = {
  setting: (key) => settings[key] || '',
  storage: { get: (key) => storage.get(key), set: (key, value) => storage.set(key, value), remove: (key) => storage.delete(key) },
  cache: { invalidate: () => { invalidated += 1; } },
};

const INDEX = JSON.stringify([
  { name: 'Alpha', url: 'https://raw.githubusercontent.com/fake/alpha.js' },
  { name: 'Beta', url: 'https://raw.githubusercontent.com/fake/beta.js' },
  { name: 'Gamma', url: 'https://raw.githubusercontent.com/fake/gamma.js' },
]);
const BROKEN = JSON.stringify([
  { name: 'Alpha', url: 'https://raw.githubusercontent.com/fake/alpha.js' },
  { name: 'Omega', url: 'https://raw.githubusercontent.com/fake/omega.js' },
  { name: 'Sigma', url: 'https://raw.githubusercontent.com/fake/sigma.js' },
]);
const GOOD = "globalThis.lx.on('request', (e, done) => done(null, 'https://isure.stream.qqmusic.qq.com/a.m4a')); globalThis.lx.send('inited', { sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } });";
const DEAD = "globalThis.lx.on('request', (e, done) => done(new Error('后端全挂'))); globalThis.lx.send('inited', { sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } });";
const NO_TX = "globalThis.lx.send('inited', { sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } });";

const net = { mirrorDown: false, rawDown: false };
const hits = [];
globalThis.fetch = async (url) => {
  const text = String(url);
  const host = new URL(text).hostname;
  assert.ok(allowedHost(host), `fetch: ${host} is not in plugin.json's network permission`);
  hits.push(text);
  const isMirror = /^(gh-proxy\.org|ghfast\.top)$/.test(host);
  if (isMirror && net.mirrorDown) throw new Error('mirror down');
  if (host === 'raw.githubusercontent.com' && net.rawDown) throw new Error('raw down');
  if (/fake\/index\.json$/.test(text)) return new Response(INDEX, { status: 200 });
  if (/fake\/broken\.json$/.test(text)) return new Response(BROKEN, { status: 200 });
  if (/fake\/sigma\.js$/.test(text)) return new Response('not found', { status: 404 });
  if (/fake\/omega\.js$/.test(text)) return new Response(NO_TX, { status: 200 });
  if (/fake\/dead\.js$/.test(text)) return new Response(DEAD, { status: 200 });
  if (/fake\/(alpha|beta|gamma)\.js$/.test(text)) return new Response(GOOD, { status: 200 });
  if (/\.m4a$/.test(text)) return new Response('x', { status: 206 });
  throw new Error(`unexpected fetch ${text}`);
};

const mod = await import('../index.js');
let passed = 0;
async function check(name, run) {
  await run();
  passed += 1;
  console.log(`ok   ${name}`);
}

const chips = (page) => page.filters[0].map((item) => `${item.selected ? '+' : '-'}${item.title}`);
const RAW = 'https://raw.githubusercontent.com/fake/index.json';

await check('在线索引：拉取、去重、编号与直接 .js 直链混排', async () => {
  settings.sourceUrl = `https://gh-proxy.org/${RAW}，https://raw.githubusercontent.com/fake/alpha.js,${RAW}`;
  const page = await mod.browse({ page: '' });
  assert.deepEqual(chips(page), ['+✅ 1. Alpha', '+✅ 2. Beta', '+✅ 3. Gamma']);
});

await check('直链挂了走 gh-proxy 镜像；填镜像挂了退回直链', async () => {
  settings.sourceUrl = 'https://raw.githubusercontent.com/fake/index.json';
  net.rawDown = true;
  const viaMirror = await mod.testConnection({ settings: { sourceUrl: settings.sourceUrl } });
  assert.match(viaMirror, /共 3 个音源，启用 3 个/);
  net.rawDown = false;
  net.mirrorDown = true;
  storage.clear();
  settings.sourceUrl = 'https://gh-proxy.org/https://raw.githubusercontent.com/fake/index.json';
  const viaDirect = await mod.testConnection({ settings: { sourceUrl: settings.sourceUrl } });
  assert.match(viaDirect, /共 3 个音源，启用 3 个/);
  settings.sourceUrl = 'https://ghfast.top/raw.githubusercontent.com/fake/index.json';
  const noScheme = await mod.testConnection({ settings: { sourceUrl: settings.sourceUrl } });
  assert.match(noScheme, /共 3 个音源，启用 3 个/);
  net.mirrorDown = false;
});

await check('多音源自动切换：失败/探不通就换下一个', async () => {
  storage.clear();
  settings.sourceUrl = 'https://raw.githubusercontent.com/fake/index.json';
  await mod.browse({ page: '' });
  settings.sourceUrl = 'https://raw.githubusercontent.com/fake/index.json';
  // Alpha 正常；把 index 换成 [dead, alpha] 的索引来验证切换
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init) => (/fake\/index\.json$/.test(String(url))
    ? new Response(JSON.stringify([{ name: 'Dead', url: 'https://raw.githubusercontent.com/fake/dead.js' }, { name: 'Alpha', url: 'https://raw.githubusercontent.com/fake/alpha.js' }]), { status: 200 })
    : saved(url, init));
  const result = await mod.stream({ id: 'tx:abc', quality: '320k' });
  assert.equal(result.url, 'https://isure.stream.qqmusic.qq.com/a.m4a');
  globalThis.fetch = saved;
});

let alphaKey;
await check('发现页音源管理：点标签幂等停用/启用，状态写入 storage', async () => {
  storage.clear();
  settings.sourceUrl = 'https://raw.githubusercontent.com/fake/index.json';
  let page = await mod.browse({ page: '' });
  assert.deepEqual(chips(page), ['+✅ 1. Alpha', '+✅ 2. Beta', '+✅ 3. Gamma']);
  const offBeta = page.filters[0][1].page;
  assert.equal(offBeta, 'off:raw.githubusercontent.com/fake/beta.js');
  page = await mod.browse({ page: offBeta });
  assert.deepEqual(chips(page), ['+✅ 1. Alpha', '-⛔ 2. Beta', '+✅ 3. Gamma']);
  assert.deepEqual(storage.get('lx-removed'), ['raw.githubusercontent.com/fake/beta.js']);
  assert.ok(invalidated > 0);
  const before = invalidated;
  page = await mod.browse({ page: offBeta }); // 宿主可能用同一个 page 重放一次
  assert.deepEqual(chips(page), ['+✅ 1. Alpha', '-⛔ 2. Beta', '+✅ 3. Gamma']);
  assert.equal(invalidated, before);
  page = await mod.browse({ page: 'on:raw.githubusercontent.com/fake/beta.js' });
  assert.deepEqual(chips(page), ['+✅ 1. Alpha', '+✅ 2. Beta', '+✅ 3. Gamma']);
  alphaKey = page.filters[0][0].page;
  assert.equal(alphaKey, 'off:raw.githubusercontent.com/fake/alpha.js');
});

await check('测试连接：测所有启用音源，只列不通过的，坏的自动停用，下载失败不误停用', async () => {
  storage.clear();
  settings.sourceUrl = 'https://raw.githubusercontent.com/fake/broken.json';
  const before = JSON.stringify(chips(await mod.browse({ page: '' })));
  assert.equal(before, JSON.stringify(['+✅ 1. Alpha', '+✅ 2. Omega', '+✅ 3. Sigma']));
  const report = await mod.testConnection({ settings: { sourceUrl: settings.sourceUrl } });
  assert.match(report, /共 3 个音源，启用 2 个（停用 1 个）/);
  assert.match(report, /测试不通过 2 个/);
  assert.match(report, /2\. Omega — 已自动停用：不支持 QQ 音乐/);
  assert.match(report, /3\. Sigma — 未停用（可能是网络问题）/);
  assert.ok(!report.includes('Alpha'), '通过的音源不该列出来');
  assert.deepEqual(chips(await mod.browse({ page: '' })), ['+✅ 1. Alpha', '-⛔ 2. Omega', '+✅ 3. Sigma']);
});

await check('测试连接：全部通过时只显示一行“全部测试通过”', async () => {
  storage.clear();
  settings.sourceUrl = 'https://raw.githubusercontent.com/fake/index.json';
  const report = await mod.testConnection({ settings: { sourceUrl: settings.sourceUrl } });
  assert.match(report, /启用的 3 个音源全部测试通过/);
  assert.ok(!report.includes('Alpha'));
});

await check('lx.js：runLx 的 sources() 支持指定等待时间', async () => {
  const lx = runLx("globalThis.lx.send('inited', { sources: { tx: {} } });");
  try {
    assert.deepEqual(await lx.sources(200), ['tx']);
  } finally {
    lx.close();
  }
});

console.log(`\n全部 ${passed} 项通过`);
