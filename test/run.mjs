// 插件的自检：node test/run.mjs
//
// 一部分是不联网的单元检查（lx 垫片、md5、回调式音源），另一部分是真实请求
// （QQ 音乐搜索与歌词）；网络不通时那几项会失败，联网检查可以加 --offline 跳过。

import assert from 'node:assert/strict';
import { runLx } from '../lx.js';

const offline = process.argv.includes('--offline');
const settings = {};
globalThis.host = { setting: (key) => settings[key] || '' };

const index = await import('../index.js');
let passed = 0;

async function check(name, run) {
  try {
    await run();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    const cause = error && error.cause ? ` (${error.cause.code || error.cause.message})` : '';
    console.error(`FAIL ${name}: ${error && error.stack ? error.stack : error}${cause}`);
    process.exitCode = 1;
  }
}

await check('md5 matches RFC 1321 vectors', () => {
  const lx = runLx('globalThis.__md5 = globalThis.lx.utils.crypto.md5;');
  assert.equal(globalThis.__md5(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(globalThis.__md5('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(globalThis.__md5('消息摘要'), globalThis.__md5('消息摘要'));
  lx.close();
});

await check('a source that returns a promise resolves', async () => {
  const lx = runLx(`
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, ({ action, source, info }) => {
      if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
      return Promise.resolve('https://cdn.example.com/' + source + '/' + info.musicInfo.songmid + '.mp3')
    })
    send(EVENT_NAMES.inited, { sources: { tx: { name: '测试', type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } })
  `);
  const url = await lx.resolve('tx', { songmid: 'abc123' }, '320k');
  assert.equal(url, 'https://cdn.example.com/tx/abc123.mp3');
  lx.close();
});

await check('a source that answers through its callback resolves', async () => {
  const lx = runLx(`
    globalThis.lx.on('request', (event, done) => {
      done(null, 'https://cdn.example.com/cb.mp3')
    })
  `);
  const url = await lx.resolve('tx', { songmid: 'x' }, '128k');
  assert.equal(url, 'https://cdn.example.com/cb.mp3');
  lx.close();
});

await check('a source that does not support QQ says so', async () => {
  const lx = runLx(`
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, () => 'https://cdn.example.com/wy.mp3')
    send(EVENT_NAMES.inited, { sources: { kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } })
  `);
  await assert.rejects(() => lx.resolve('tx', { songmid: 'x' }, '320k'), /不支持 QQ 音乐/);
  lx.close();
});

await check('a broken script reports where it failed', async () => {
  assert.throws(() => runLx('const { on } = globalThis.lx; on('), /音源脚本载入失败/);
});

await check('buffer round-trips base64 and utf8', () => {
  const lx = runLx(`
    const { buffer } = globalThis.lx.utils
    const bytes = buffer.from('你好', 'utf8')
    globalThis.__round = buffer.bufToString(bytes, 'utf8')
    globalThis.__b64 = buffer.bufToString(buffer.from('abc'), 'base64')
    globalThis.__back = buffer.bufToString(buffer.from('YWJj', 'base64'), 'utf8')
  `);
  assert.equal(globalThis.__round, '你好');
  assert.equal(globalThis.__b64, 'YWJj');
  assert.equal(globalThis.__back, 'abc');
  lx.close();
});

await check('stream asks the configured LX source first', async () => {
  const script = `
    const { EVENT_NAMES, on, send } = globalThis.lx
    on(EVENT_NAMES.request, ({ source, action, info }) => {
      if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
      // 真实音源常常给 QQ CDN 的 http 地址，插件要把它升成 https。
      return Promise.resolve('http://isure6.stream.qqmusic.qq.com/lx/' + info.musicInfo.songmid + '.flac')
    })
    send(EVENT_NAMES.inited, { sources: { tx: { name: '测试', type: 'music', actions: ['musicUrl'], qualitys: ['320k', 'flac'] } } })
  `;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target === 'https://example.com/source.js') {
      return Promise.resolve(new Response(script, { status: 200, headers: { 'content-type': 'text/javascript' } }));
    }
    // 插件会先探测播放地址能否取到数据，这里直接给一个 Range 响应。
    if (target === 'https://isure6.stream.qqmusic.qq.com/lx/0027oMO61wWi55.flac') {
      return Promise.resolve(new Response('', { status: 206 }));
    }
    return realFetch(url, init);
  };
  settings.sourceUrl = 'https://example.com/source.js';
  try {
    const answer = await index.stream({ id: 'tx:0027oMO61wWi55', quality: 'lossless' });
    assert.equal(answer.url, 'https://isure6.stream.qqmusic.qq.com/lx/0027oMO61wWi55.flac');
    assert.equal(answer.type, 'flac');
  } finally {
    globalThis.fetch = realFetch;
    settings.sourceUrl = '';
  }
});

await check('stream without a source reports what to do', async () => {
  await assert.rejects(
    () => index.stream({ id: 'tx:0027oMO61wWi55', quality: 'high' }),
    /拿不到播放地址/,
  );
});

if (!offline) {
  await check('search returns QQ tracks with covers', async () => {
    const answer = await index.search({ query: '周杰伦', kind: 'tracks', offset: 0 });
    assert.ok(answer.tracks.length > 0, '没有搜索结果');
    const track = answer.tracks[0];
    assert.match(track.id, /^tx:/);
    assert.ok(track.name.length > 0);
    assert.ok(track.artists.length > 0);
    assert.match(track.album.imageUrl, /^https:\/\/y\.gtimg\.cn\//);
    assert.ok(track.duration > 0);
  });

  await check('lyrics come back as LRC', async () => {
    const answer = await index.lyrics({ id: 'tx:0027oMO61wWi55' });
    assert.match(answer.lrc, /^\[/);
  });
}

console.log(`\n${passed} passed`);
