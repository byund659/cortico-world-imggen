/**
 * 用本地假接口验证生图响应解析与参考图发送：
 * b64_json、data[].url、images[].url、Gemini inlineData、multipart /images/edits、
 * JSON image 数组、65535 异步任务（提交 + 轮询）。
 * 不起真服务、不花钱。
 *
 * 用法：node --experimental-transform-types --no-warnings scripts/test-providers.mjs
 */
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { generateImages, resolveUrls } from '../src/providers.ts';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';

// ── 地址推导：填完整地址 / 只填 /v1 / 只填域名 / 误填 edits，都得能用 ──
let bad = 0;
{
  const table = [
    ['https://api.siliconflow.cn/v1/images/generations', 'https://api.siliconflow.cn/v1/images/generations', 'https://api.siliconflow.cn/v1/images/edits'],
    ['https://api.siliconflow.cn/v1', 'https://api.siliconflow.cn/v1/images/generations', 'https://api.siliconflow.cn/v1/images/edits'],
    ['https://api.siliconflow.cn/v1/', 'https://api.siliconflow.cn/v1/images/generations', 'https://api.siliconflow.cn/v1/images/edits'],
    ['https://api.siliconflow.cn', 'https://api.siliconflow.cn/v1/images/generations', 'https://api.siliconflow.cn/v1/images/edits'],
    ['https://x.com/openai/v1', 'https://x.com/openai/v1/images/generations', 'https://x.com/openai/v1/images/edits'],
    ['https://x.com/api', 'https://x.com/api/images/generations', 'https://x.com/api/images/edits'],
    ['https://x.com/v1/images', 'https://x.com/v1/images/generations', 'https://x.com/v1/images/edits'],
    ['https://x.com/v1/images/edits', 'https://x.com/v1/images/generations', 'https://x.com/v1/images/edits'],
    ['https://x.com/v1/images/generations?k=1', 'https://x.com/v1/images/generations?k=1', 'https://x.com/v1/images/edits?k=1'],
    ['  https://x.com/v1  ', 'https://x.com/v1/images/generations', 'https://x.com/v1/images/edits'],
    // 百炼业务空间：兼容前缀是 /compatible-mode/v1，且没有 /images/edits
    ['https://ws-abc.cn-beijing.maas.aliyuncs.com/', 'https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/images/generations', null],
    ['https://ws-abc.cn-beijing.maas.aliyuncs.com/v1', 'https://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/images/generations', null],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://dashscope.aliyuncs.com/compatible-mode/v1/images/generations', null],
  ];
  let n = 0;
  for (const [input, gen, edits] of table) {
    const r = resolveUrls(input);
    const ok = r.generate === gen && r.edits === edits;
    if (!ok) {
      console.log('FAIL  地址推导 ' + input + ' → ' + r.generate + ' / ' + r.edits);
      n++;
    }
  }
  if (!n) console.log('PASS  地址推导 13 种写法（含 /v1、裸域名、误填 edits、带 query、带空格、百炼业务空间）');
  bad += n;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
function makePng(w = 8, h = 8) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let p = 0;
  for (let y = 0; y < h; y++) {
    raw[p++] = 0;
    for (let x = 0; x < w; x++) {
      raw[p++] = (x * 8) & 255;
      raw[p++] = (y * 8) & 255;
      raw[p++] = 128;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG = makePng();
const B64 = PNG.toString('base64');
const refDir = mkdtempSync(join(tmpdir(), 'imggen-ref-'));
const REF = join(refDir, 'ref.png');
writeFileSync(REF, PNG);

let mode = 'b64';
let pollCount = 0;
const seen = { multipart: false, imageField: null, taskBody: null, lastPath: '' };

const server = createServer((req, res) => {
  const url = req.url || '/';
  if (req.method === 'POST' && url !== '/img.png') seen.lastPath = url;
  if (url === '/img.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(PNG);
    return;
  }
  const send = (o, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(o));
  };
  const base = 'http://127.0.0.1:' + server.address().port;

  // 65535 的轮询（真实接口用 done / failed）
  if (req.method === 'GET' && /^\/v1\/tasks\/[^/]+$/.test(url)) {
    pollCount++;
    if (pollCount < 2) return send({ id: 't1', status: 'running' });
    return send({ id: 't1', status: 'done', result: { data: [{ b64_json: B64 }] }, result_urls: [] });
  }

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const rawBuf = Buffer.concat(chunks);
    const ct = String(req.headers['content-type'] || '');
    const raw = rawBuf.toString('utf8');

    if (mode === 'edits') {
      seen.multipart = ct.startsWith('multipart/form-data');
      const hasImage = raw.includes('name="image"') && raw.includes('image/png');
      const hasPrompt = raw.includes('name="prompt"');
      if (!seen.multipart || !hasImage || !hasPrompt) return send({ error: 'bad multipart' }, 400);
      return send({ data: [{ b64_json: B64 }] });
    }

    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return send({ error: 'not json: ' + raw.slice(0, 40) }, 400);
    }

    if (mode === 'json-refs') {
      seen.imageField = body.image ?? null;
      const arr = Array.isArray(body.image) ? body.image : [body.image];
      if (!arr[0] || !String(arr[0]).startsWith('data:image/')) return send({ error: 'no data uri' }, 400);
      return send({ data: [{ b64_json: B64 }] });
    }
    if (mode === 'none-refs') {
      if ('image' in body) return send({ error: '不该带 image 字段' }, 400);
      return send({ data: [{ b64_json: B64 }] });
    }
    if (mode === 'task') {
      if (url.endsWith('/v1/tasks')) {
        seen.taskBody = body;
        if (body.kind !== 'image') return send({ error: 'no kind' }, 400);
        if (!body.input || !Array.isArray(body.input.image_urls) || !body.input.image_urls.length) {
          return send({ error: 'no image_urls' }, 400);
        }
        if (!body.input.image_urls[0].startsWith('data:image/')) return send({ error: 'not data uri' }, 400);
        if (body.input.response_format !== 'b64_json') return send({ error: 'no response_format in input' }, 400);
        return send({ id: 't1', status: 'queued' });
      }
      return send({ error: 'unexpected path ' + url }, 404);
    }
    if (mode === 'b64') return send({ data: [{ b64_json: B64 }] });
    if (mode === 'url') return send({ data: [{ url: base + '/img.png' }] });
    if (mode === 'siliconflow') {
      if (!('image_size' in body) || !('batch_size' in body)) return send({ code: 40001, message: 'wrong body: ' + raw });
      return send({ images: [{ url: base + '/img.png' }], timings: { inference: 1 } });
    }
    if (mode === 'gemini') {
      if (!body.contents) return send({ error: 'no contents' });
      return send({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: B64 } }] } }] });
    }
    if (mode === 'error') return send({ error: { message: 'rate limited' } }, 429);
    return send({});
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const cases = [
  { mode: 'b64', style: 'openai', endpoint: base + '/v1/images/generations' },
  { mode: 'b64', style: 'openai', endpoint: base + '/v1', expectPath: '/v1/images/generations', label: '只填到 /v1 → 自动补 /images/generations' },
  { mode: 'b64', style: 'openai', endpoint: base, expectPath: '/v1/images/generations', label: '只填域名 → 自动补 /v1/images/generations' },
  { mode: 'b64', style: 'openai', endpoint: base + '/v1/images/edits', expectPath: '/v1/images/generations', label: '误填 /images/edits → 纯文字回推 generations' },
  { mode: 'url', style: 'openai', endpoint: base + '/v1/images/generations' },
  { mode: 'siliconflow', style: 'siliconflow', endpoint: base + '/v1/images/generations' },
  { mode: 'gemini', style: 'gemini', endpoint: base + '/v1beta' },
  { mode: 'auto-siliconflow', style: 'auto', realMode: 'siliconflow', autoPath: '/siliconflow/v1/images/generations' },
  // 有参考图：multipart 的 edits
  { mode: 'edits', style: 'openai', endpoint: base + '/v1/images/generations', refs: [REF], refMode: 'edits', label: '参考图 → /images/edits（multipart）' },
  { mode: 'edits', style: 'openai', endpoint: base + '/v1', refs: [REF], refMode: 'edits', expectPath: '/v1/images/edits', label: '只填到 /v1 → 参考图自动推 /images/edits' },
  // 有参考图：JSON 里塞 data URI
  { mode: 'json-refs', style: 'openai', endpoint: base + '/v1/images/generations', refs: [REF], refMode: 'json', label: '参考图 → JSON image 数组' },
  // 有参考图但明确不用
  { mode: 'none-refs', style: 'openai', endpoint: base + '/v1/images/generations', refs: [REF], refMode: 'none', label: '参考图 → 明确不带' },
  // 65535 异步任务
  { mode: 'task', style: 'task65535', endpoint: base + '/v1', refs: [REF], label: '65535 提交任务 + 轮询', slow: true },
];

for (const c of cases) {
  mode = c.realMode ?? c.mode;
  pollCount = 0;
  const cfg = normalizeConfig({
    ...DEFAULTS,
    endpoint: c.autoPath ? base + c.autoPath : c.endpoint,
    model: 'test-model',
    requestStyle: c.style,
    refMode: c.refMode ?? 'auto',
    maxBytes: 4_000_000,
    timeoutMs: c.slow ? 20_000 : 30_000,
  });
  try {
    const out = await generateImages({ cfg, key: 'sk-test', prompt: '猫', size: '1024x1024', count: 1, refs: c.refs });
    const png = out[0].bytes.slice(0, 4).toString('hex') === '89504e47';
    const ok = png && out.length === 1;
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + (c.label ?? c.mode + ' / style=' + c.style) + '  → ' + out[0].ext + ' ' + out[0].bytes.length + 'B');
    if (!ok) bad++;
    else if (c.expectPath && seen.lastPath !== c.expectPath) {
      console.log('FAIL  实际 POST 了 ' + seen.lastPath + '，期望 ' + c.expectPath);
      bad++;
    }
  } catch (e) {
    console.log('FAIL  ' + (c.label ?? c.mode) + '  → ' + e.message);
    bad++;
  }
}

// 失败路径：非 2xx 应该抛带状态码的 GenError
mode = 'error';
try {
  await generateImages({
    cfg: normalizeConfig({ ...DEFAULTS, endpoint: base + '/x', requestStyle: 'openai' }),
    key: 'sk-test',
    prompt: '猫',
    size: '1024x1024',
    count: 1,
  });
  console.log('FAIL  非 2xx 没有抛错');
  bad++;
} catch (e) {
  const ok = /429/.test(e.message) && /rate limited/.test(e.message);
  console.log((ok ? 'PASS' : 'FAIL') + '  非 2xx → ' + e.message.slice(0, 60));
  if (!ok) bad++;
}

// 参考图都不存在时，应该直接说清楚，而不是发一个没有图的请求
try {
  await generateImages({
    cfg: normalizeConfig({ ...DEFAULTS, endpoint: base + '/v1/images/generations', requestStyle: 'openai' }),
    key: 'sk-test',
    prompt: '猫',
    size: '1024x1024',
    count: 1,
    refs: [join(refDir, 'nope.png')],
  });
  console.log('FAIL  参考图不存在时没有报错');
  bad++;
} catch (e) {
  const ok = /参考图都读不到/.test(e.message);
  console.log((ok ? 'PASS' : 'FAIL') + '  参考图缺失 → ' + e.message.slice(0, 60));
  if (!ok) bad++;
}

server.close();
console.log(bad ? '\n' + bad + ' 项失败' : '\n全部通过');
process.exit(bad ? 1 : 0);
