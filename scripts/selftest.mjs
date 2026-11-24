/**
 * 自检：不经过 Coopanion，直接验证「图片能不能发到 QQ」。
 *
 * 用法（在包目录下）：
 *   ONEBOT_TOKEN=xxx node --experimental-strip-types --no-warnings scripts/selftest.mjs
 *   ONEBOT_TOKEN=xxx IMGGEN_KEY=sk-xxx node --experimental-strip-types --no-warnings scripts/selftest.mjs
 *
 * 有 IMGGEN_KEY 时会真的调一次生图接口并发出去；没有就发一张本地生成的渐变图，只验证发送链路。
 * Token 只从环境变量读，不会打印。
 */
import { deflateSync } from 'node:zlib';
import { loginInfo, parseTarget, sendImages } from '../src/onebot.ts';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const ONEBOT_URL = process.env.ONEBOT_URL || DEFAULTS.onebotHttpUrl;
const ONEBOT_TOKEN = process.env.ONEBOT_TOKEN || '';
const TARGET = parseTarget(process.env.IMGGEN_TARGET || DEFAULTS.defaultTo);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** 生成一张 w×h 的渐变 PNG，用来验证发送链路。 */
function makePng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let p = 0;
  for (let y = 0; y < h; y++) {
    raw[p++] = 0;
    for (let x = 0; x < w; x++) {
      raw[p++] = Math.round((x / w) * 255);
      raw[p++] = Math.round((y / h) * 255);
      raw[p++] = 160;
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

const cfg = normalizeConfig({ ...DEFAULTS, onebotHttpUrl: ONEBOT_URL });

if (!TARGET) {
  console.error('发送目标无效：' + (process.env.IMGGEN_TARGET || DEFAULTS.defaultTo));
  process.exit(1);
}

const login = await loginInfo(cfg, ONEBOT_TOKEN);
console.log('协议端：' + (login.ok ? '在线 ' + login.detail : '连不上 —— ' + login.detail));
if (!login.ok) process.exit(1);

let images;
if (process.env.IMGGEN_KEY) {
  const key = process.env.IMGGEN_KEY;
  const endpoint = process.env.IMGGEN_ENDPOINT || DEFAULTS.endpoint;
  const model = process.env.IMGGEN_MODEL || DEFAULTS.model;
  const refs = (process.env.IMGGEN_REFS || '').split(';').map((s) => s.trim()).filter(Boolean);
  console.log('调接口出图：' + model + ' @ ' + endpoint + (refs.length ? '（' + refs.length + ' 张参考图）' : ''));
  const started = Date.now();
  images = await generateImages({
    cfg: normalizeConfig({
      ...cfg,
      endpoint,
      model,
      apiKey: key,
      apiKeySecret: '',
      requestStyle: (process.env.IMGGEN_STYLE || DEFAULTS.requestStyle),
      refMode: (process.env.IMGGEN_REFMODE || DEFAULTS.refMode),
    }),
    key,
    prompt: process.env.IMGGEN_PROMPT || '一只橘猫趴在窗台上晒太阳，日系水彩，柔和逆光',
    size: process.env.IMGGEN_SIZE || DEFAULTS.size,
    count: 1,
    refs,
  });
  console.log('出图成功：' + images.length + ' 张，' + ((Date.now() - started) / 1000).toFixed(1) + 's，' + Math.round(images[0].bytes.length / 1024) + 'KB');
} else {
  console.log('没给 IMGGEN_KEY，跳过生图，只发一张本地生成的渐变图。');
  images = [{ bytes: makePng(320, 200), ext: 'png' }];
}

const sent = await sendImages(cfg, ONEBOT_TOKEN, TARGET, images, '（自检）生图扩展发送链路测试');
console.log('发送结果：' + (sent.ok ? '成功 —— ' + sent.detail : '失败 —— ' + sent.detail));
process.exit(sent.ok ? 0 : 1);
