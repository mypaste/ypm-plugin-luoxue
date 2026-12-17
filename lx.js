// 洛雪音源（LX Music 自定义源）运行时。
//
// 一份音源是一段读 globalThis.lx 的脚本：它用 on('request') 注册处理器，
// 收到 { action: 'musicUrl', source, info } 时返回音频地址，用 send('inited')
// 报告自己支持哪些平台。这里只给它够用的一小份 lx：on / send / request 与
// utils（buffer、md5），不传 host、文件或进程，脚本只活在这次调用里。

// Sources in the wild are often obfuscated; the popular ones reach ~640 KiB.
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const REQUEST_TIMEOUT = 20000;
const INIT_TIMEOUT = 3000;
const RESOLVE_TIMEOUT = 30000;

export async function loadLx(url) {
  const response = await fetch(url, {
    headers: { Accept: 'text/javascript, application/javascript, */*', 'User-Agent': UA },
  });
  if (!response.ok) throw new Error(`下载音源脚本失败（${response.status}）`);
  const text = await response.text();
  if (!text.trim()) throw new Error('音源脚本是空的');
  if (text.length > MAX_SCRIPT_BYTES) throw new Error('音源脚本超过 2 MiB，拒绝执行');
  return runLx(text);
}

export function runLx(text) {
  const handlers = Object.create(null);
  let declaration = null;
  let settleInit = null;
  const ready = new Promise((resolve) => { settleInit = resolve; });

  const lx = {
    version: 2,
    env: 'desktop',
    EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
    currentScriptInfo: { name: '洛雪音源', version: '0.1.0', author: 'MyPaste', description: '' },
    on(event, handler) {
      if (typeof handler === 'function') handlers[event] = handler;
    },
    send(event, data) {
      if (event === 'inited') {
        declaration = data && data.sources && typeof data.sources === 'object' ? data.sources : {};
        if (settleInit) settleInit();
      }
      return Promise.resolve();
    },
    request(url, options, callback) {
      requestOnce(url, options, callback);
    },
    utils: {
      buffer: { from, bufToString },
      crypto: {
        md5,
        randomBytes,
        aesEncrypt: unsupported('aesEncrypt'),
        rsaEncrypt: unsupported('rsaEncrypt'),
      },
      zlib: { inflate: unsupported('zlib.inflate'), deflate: unsupported('zlib.deflate') },
    },
  };

  const previous = globalThis.lx;
  globalThis.lx = lx;
  try {
    // 间接 eval 让脚本在全局作用域里跑，和它在洛雪里一样。
    (0, eval)(text);
  } catch (error) {
    restore();
    throw new Error(`音源脚本载入失败：${message(error)}`);
  }

  return {
    async resolve(source, musicInfo, quality) {
      await Promise.race([ready, sleep(INIT_TIMEOUT)]);
      const supported = declaration ? Object.keys(declaration) : [];
      if (supported.length && !declaration[source]) {
        throw new Error(`这个音源不支持 QQ 音乐（它支持 ${supported.join(' / ')}）`);
      }
      const handler = handlers.request;
      if (typeof handler !== 'function') throw new Error('这个音源没有注册 musicUrl 处理器');
      const event = { action: 'musicUrl', source, info: { type: quality, musicInfo } };
      const value = await withTimeout(callHandler(handler, event), RESOLVE_TIMEOUT, '音源解析超时');
      const url = typeof value === 'string' ? value : value && (value.url || value.data);
      if (!url || typeof url !== 'string') throw new Error('音源没有返回播放地址');
      return url;
    },
    async sources(ms) {
      await Promise.race([ready, sleep(ms || INIT_TIMEOUT)]);
      return declaration ? Object.keys(declaration) : [];
    },
    close() {
      restore();
    },
  };

  function restore() {
    if (previous === undefined) delete globalThis.lx;
    else globalThis.lx = previous;
  }
}

// callHandler supports both shapes an LX source may use: returning the address
// (a promise or a value), or answering through the callback second argument.
function callHandler(handler, event) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(new Error(message(error)));
      else resolve(value);
    };
    let returned;
    try {
      returned = handler.length >= 2 ? handler(event, done) : handler(event);
    } catch (error) {
      done(error);
      return;
    }
    if (returned && typeof returned.then === 'function') {
      returned.then((value) => done(null, value), (error) => done(error));
    } else if (returned !== undefined) {
      done(null, returned);
    }
  });
}

function requestOnce(url, options, callback) {
  const done = typeof callback === 'function' ? callback : () => {};
  const init = options && typeof options === 'object' ? options : {};
  const headers = {};
  if (init.headers && typeof init.headers === 'object') {
    for (const key of Object.keys(init.headers)) headers[key] = String(init.headers[key]);
  }
  if (!Object.keys(headers).some((key) => key.toLowerCase() === 'user-agent')) headers['User-Agent'] = UA;
  const binary = init.binary === true;
  const timeout = Number(init.timeout) > 0 ? Math.min(Number(init.timeout), REQUEST_TIMEOUT) : REQUEST_TIMEOUT;
  const request = fetch(String(url), {
    method: init.method || 'GET',
    headers,
    body: typeof init.body === 'string' ? init.body : undefined,
  }).then(async (response) => {
    const type = String(response.headers.get('content-type') || '');
    const raw = binary ? await response.arrayBuffer() : await response.text();
    let body = raw;
    if (!binary && type.indexOf('json') >= 0) {
      try {
        body = JSON.parse(String(raw));
      } catch (error) {
        body = raw;
      }
    }
    return { statusCode: response.status, headers: objectFromHeaders(response.headers), body, raw };
  });
  withTimeout(request, timeout, '音源请求超时').then(
    (response) => done(null, response),
    (error) => done(error, null),
  );
}

function objectFromHeaders(headers) {
  const out = {};
  if (!headers || typeof headers.forEach !== 'function') return out;
  headers.forEach((value, key) => { out[String(key).toLowerCase()] = String(value); });
  return out;
}

function withTimeout(promise, ms, text) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(text)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error) {
  if (!error) return '未知错误';
  const text = error.message || String(error);
  return String(text).slice(0, 300);
}

function unsupported(name) {
  return () => { throw new Error(`这个音源需要 lx.utils.${name}，这里还没有支持`); };
}

// ---- utils.buffer ---------------------------------------------------------

function from(data, type) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  const text = String(data == null ? '' : data);
  if (type === 'base64') return base64Decode(text);
  if (type === 'hex') return hexDecode(text);
  return utf8Encode(text);
}

function bufToString(data, type) {
  const bytes = from(data);
  if (type === 'base64') return base64Encode(bytes);
  if (type === 'hex') {
    let out = '';
    for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
    return out;
  }
  return utf8Decode(bytes);
}

// ---- utils.crypto ---------------------------------------------------------

function randomBytes(size) {
  const length = Math.max(0, Math.min(1024, Number(size) || 0));
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

function md5(value) {
  const bytes = utf8Encode(String(value == null ? '' : value));
  const length = bytes.length;
  const total = (((length + 8) >>> 6) + 1) * 64;
  const buffer = new Uint8Array(total);
  buffer.set(bytes);
  buffer[length] = 0x80;
  const bits = length * 8;
  buffer[total - 8] = bits & 0xff;
  buffer[total - 7] = (bits >>> 8) & 0xff;
  buffer[total - 6] = (bits >>> 16) & 0xff;
  buffer[total - 5] = (bits >>> 24) & 0xff;

  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const table = [];
  for (let i = 0; i < 64; i++) table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89 | 0;
  let c0 = 0x98badcfe | 0;
  let d0 = 0x10325476;
  const words = new Array(16);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const at = offset + i * 4;
      words[i] = buffer[at] | (buffer[at + 1] << 8) | (buffer[at + 2] << 16) | (buffer[at + 3] << 24);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + table[i] + words[g]) | 0;
      const next = (b + ((sum << shifts[i]) | (sum >>> (32 - shifts[i])))) | 0;
      a = d;
      d = c;
      c = b;
      b = next;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  return [a0, b0, c0, d0].map(wordToHex).join('');
}

function wordToHex(word) {
  let out = '';
  for (let i = 0; i < 4; i++) out += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
  return out;
}

// ---- bytes ----------------------------------------------------------------

function utf8Encode(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i];
    let code;
    if (byte < 0x80) {
      code = byte;
      i += 1;
    } else if (byte >= 0xf0) {
      code = ((byte & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      i += 4;
    } else if (byte >= 0xe0) {
      code = ((byte & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      i += 3;
    } else {
      code = ((byte & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      i += 2;
    }
    if (code > 0xffff) {
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64Encode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64[a >> 2];
    out += BASE64[((a & 0x03) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? BASE64[((b & 0x0f) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? BASE64[c & 0x3f] : '=';
  }
  return out;
}

function base64Decode(text) {
  const clean = String(text).replace(/[^A-Za-z0-9+/]/g, '');
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = BASE64.indexOf(clean[i]);
    const b = BASE64.indexOf(clean[i + 1]);
    const c = BASE64.indexOf(clean[i + 2]);
    const d = BASE64.indexOf(clean[i + 3]);
    out.push((a << 2) | (b >> 4));
    if (c >= 0) out.push(((b & 0x0f) << 4) | (c >> 2));
    if (d >= 0) out.push(((c & 0x03) << 6) | d);
  }
  return new Uint8Array(out);
}

function hexDecode(text) {
  const clean = String(text).replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
