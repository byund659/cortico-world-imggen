/**
 * 工作室页面的接口测试：真的起一个本地服务，用 HTTP 走一遍增删改、上传、存词表、试生成。
 * 不连网、不出图（generate 用假的）。
 *
 * 用法：node --experimental-transform-types --no-warnings scripts/test-studio.mjs
 */
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioServer } from '../src/studio/server.ts';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+p0n4AAAAAElFTkSuQmCC';

const root = mkdtempSync(join(tmpdir(), 'imggen-studio-'));
const libRoot = join(root, 'library');
const saveDir = join(root, 'out');
const presetsFile = join(root, 'presets.json');

const problems = [];
const check = (ok, msg) => {
  if (!ok) problems.push(msg);
};

let generated = 0;
let lastReq = null;
const server = new StudioServer({
  getConfig: () => normalizeConfig({ ...DEFAULTS, apiKey: 'sk-test', saveDir }),
  libraryRoot: () => libRoot,
  saveDir: () => saveDir,
  presetsFile: () => presetsFile,
  generate: async (req) => {
    generated++;
    lastReq = req;
    return { ok: true, message: '假的出图', prompt: '【画面】' + req.prompt, images: [{ name: 'fake.png', dataUrl: 'data:image/png;base64,' + PNG_B64 }] };
  },
  log: () => {},
});

const url = await server.start(18900 + Math.floor(Math.random() * 80));
if (!url) {
  console.log('服务没起来');
  process.exit(1);
}

const post = async (path, body) => {
  const res = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
};

// ── 新建条目（带上传图）──
let r = await post('/api/library/add', {
  category: 'characters',
  name: '小鱼',
  desc: '浅蓝长发，猫耳',
  persona: '爱睡觉',
  expressions: '开心时尾巴会摇',
  defaultOutfit: '居家针织服',
  aliases: '鱼鱼，小鱼鱼',
  tags: '蓝发，猫耳',
  files: [{ name: 'front.png', dataUrl: 'data:image/png;base64,' + PNG_B64 }],
});
check(r.status === 200 && r.json.ok, '新建条目失败：' + JSON.stringify(r.json));
check(existsSync(join(libRoot, 'characters', '小鱼', 'front.png')), '图片没落进条目目录');
const meta = existsSync(join(libRoot, 'characters', '小鱼', 'entry.json'))
  ? JSON.parse(readFileSync(join(libRoot, 'characters', '小鱼', 'entry.json'), 'utf8'))
  : {};
check(meta.aliases?.length === 2 && meta.tags?.length === 2, '别名/标签应按逗号拆开：' + JSON.stringify(meta));
check(meta.cover === 'front.png', '封面应是上传的第一张');

// ── 读状态 ──
let res = await fetch(url + '/api/state');
let state = await res.json();
check(state.library.characters.length === 1, '/api/state 人物数量不对');
check(state.library.characters[0].images[0].startsWith('/api/image?path='), '图片应通过 /api/image 提供');
const img = await fetch(url + state.library.characters[0].images[0]);
check(img.status === 200 && img.headers.get('content-type') === 'image/png', '图片接口没返回 PNG');

// ── 改条目 ──
r = await post('/api/library/update', { category: 'characters', id: '小鱼', patch: { name: '小鱼', desc: '浅蓝长发，猫耳，瞳色偏青', tags: '蓝发，猫耳，青瞳' } });
check(r.status === 200 && r.json.ok, '改条目失败：' + JSON.stringify(r.json));
state = await (await fetch(url + '/api/state')).json();
check(state.library.characters[0].desc.includes('瞳色'), '描述没改上');
check(state.library.characters[0].tags.length === 3, '标签应变成 3 个');

// ── 追加图片 ──
r = await post('/api/library/upload', { category: 'characters', id: '小鱼', files: [{ name: 'side.png', dataUrl: 'data:image/png;base64,' + PNG_B64 }] });
check(r.json.ok && r.json.added?.includes('side.png'), '追加图片失败：' + JSON.stringify(r.json));
state = await (await fetch(url + '/api/state')).json();
check(state.library.characters[0].images.length === 2, '应有 2 张图，实际 ' + state.library.characters[0].images.length);

// ── 存词表 ──
r = await post('/api/presets/save', { presets: { situations: [{ name: '在家休息', desc: '居家氛围' }], expressions: [{ name: '坏笑', text: '嘴角单边挑起' }] } });
check(r.json.ok, '存词表失败：' + JSON.stringify(r.json));
const saved = JSON.parse(readFileSync(presetsFile, 'utf8'));
check(saved.expressions[0].name === '坏笑', '词表没写进文件');
check(saved.poses.length > 0, '没填的分组应保留默认值');

// ── 试生成 ──
r = await post('/api/generate', { prompt: '窝在床上刷手机', situation: '在家休息', characters: ['小鱼'] });
check(r.json.ok && r.json.images.length === 1, '试生成失败：' + JSON.stringify(r.json).slice(0, 120));
check(generated === 1, '应调用一次 generate，实际 ' + generated);
check(lastReq?.situation === '在家休息' && lastReq?.characters?.[0] === '小鱼', '关键词/人物没传给生成器：' + JSON.stringify(lastReq));
check(r.json.prompt.includes('【画面】'), '回执应带拼好的提示词');

// ── 删条目 ──
r = await post('/api/library/remove', { category: 'characters', id: '小鱼' });
check(r.json.ok && existsSync(r.json.trash), '删条目应挪进回收站：' + JSON.stringify(r.json));
state = await (await fetch(url + '/api/state')).json();
check(state.library.characters.length === 0, '删完库里不该还有它');

// ── 越权 ──
const bad = await fetch(url + '/api/image?path=' + encodeURIComponent('C:\\Windows\\win.ini'));
check(bad.status === 403, '不该能读库外面的文件');
const notFound = await fetch(url + '/nope');
check(notFound.status === 404, '未知路径应 404');

await server.stop();
if (problems.length) {
  console.log('不合格 ' + problems.length + ' 项：');
  for (const p of problems) console.log(' - ' + p);
  process.exit(1);
}
console.log('工作室接口：全部通过（建 / 改 / 传图 / 存词表 / 试生成 / 删 / 越权拦截）');


// ── 页面内联脚本语法检查 ──
// 工作室页面是内联脚本，语法错了不会报错，只会整页白屏。这里直接解析一遍。
{
  const html = readFileSync(new URL('../src/studio/studio.html', import.meta.url), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  check(scripts.length > 0, 'studio.html 里没找到内联脚本');
  for (const [i, src] of scripts.entries()) {
    let ok = true;
    let msg = '';
    try {
      new Function(src);
    } catch (e) {
      ok = false;
      msg = e.message;
    }
    check(ok, 'studio.html 第 ' + (i + 1) + ' 段脚本语法错误：' + msg);
  }
  if (scripts.length) console.log('页面内联脚本：' + scripts.length + ' 段，语法全部通过');
}
