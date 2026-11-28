/**
 * 冒烟测试：把 cortico/* 指到 Coopanion 自带的框架源码，按假部署构造这个 World，
 * 跑一遍 tools() / envPromptVars() / webUi()，再真起一次工作室页面抓 /api/state。
 *
 * 用法：node --experimental-transform-types --no-warnings --import ./scripts/smoke-loader.mjs scripts/smoke.mjs
 * 不连 QQ、不出图（机器上没 Key，出图那半交给 selftest），只验证装配、参数和本地页面。
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mod = await import('../src/definition.ts');
const def = mod.default ?? mod.IMGGEN;

const dataDir = mkdtempSync(join(tmpdir(), 'imggen-smoke-'));
const ctx = {
  id: 'imggen',
  cfg: {
    ...def.defaults(),
    enabled: true,
    apiKey: 'sk-test',
    defaultTo: 'private:10001',
    onebotHttpUrl: 'http://127.0.0.1:1', // 故意连不上，避免测试里去戳真协议端
    studioPort: 18700 + Math.floor(Math.random() * 200),
  },
  timezone: 'Asia/Shanghai',
  botName: 'companion',
  botDir: dataDir,
  packageDir: dataDir,
  dataDir,
  repoRoot: dataDir,
  secret: () => '',
  storeSecret: () => {},
  persist: () => {},
  restart: async () => {},
};

const problems = [];
const check = (ok, msg) => {
  if (!ok) problems.push(msg);
};

const world = def.create(ctx);
check(world.id === 'imggen', 'id 不是 imggen：' + world.id);

// ── 工具与自描述一致 ──
const tools = world.tools();
const names = tools.map((t) => t.name).sort().join(',');
const declared = def.describe.tools.map((t) => t.name).sort().join(',');
check(names === declared, 'tools() 与 describe.tools 不一致：' + names + ' vs ' + declared);
check(tools.length === 7, '应该有 7 个工具，实际 ' + tools.length);

// ── 提示词变量 ──
const vars = world.envPromptVars();
for (const k of ['imggen.model', 'imggen.dir', 'imggen.target', 'imggen.status', 'imggen.library', 'imggen.keywords', 'imggen.studio']) {
  check(k in vars, 'envPromptVars 缺 ' + k);
}
check(vars['imggen.keywords'].includes('在家休息'), '关键词变量里应有默认情境');
check(vars['imggen.library'].includes('参考库'), '库变量应说明库为空');

// ── 设置页声明 ──
const ui = world.webUi('zh');
const props = Object.keys(ui.config?.[0]?.schema?.properties ?? {});
for (const k of ['endpoint', 'model', 'refMode', 'maxRefs', 'libraryRoot', 'studioPort']) {
  check(props.some((p) => p.endsWith('.' + k)), '设置页缺字段 ' + k);
}
const styleProp = ui.config?.[0]?.schema?.properties?.['worlds.imggen.requestStyle'];
check(Array.isArray(styleProp?.enum) && styleProp.enum.includes('task65535'), 'requestStyle 应带 enum 且含 task65535');
check(ui.promptDocs?.[0]?.vars?.length === 8, '提示词变量应声明 8 个，实际 ' + ui.promptDocs?.[0]?.vars?.length);
check((ui.lamps ?? []).length >= 2, '应至少有两个状态灯');

// ── 列表工具 ──
const listTool = world.tools().find((t) => t.name === 'imggen_list');
const listOut = await listTool.handler({}, { role: 'test', log: console });
check(String(listOut).includes('imggen'), 'imggen_list 回执不对劲：' + String(listOut).slice(0, 120));

// ── 没配 Key 时 draw 应直接拒绝，而不是发请求 ──
const noKeyWorld = def.create({ ...ctx, cfg: { ...ctx.cfg, apiKey: '', apiKeySecret: 'NOT_SET_XYZ' } });
const noKeyOut = await noKeyWorld.tools().find((t) => t.name === 'imggen_draw').handler({ prompt: '猫' }, { role: 'test', log: console });
const noKeyText = typeof noKeyOut === 'string' ? noKeyOut : noKeyOut.text;
check(/API Key/.test(noKeyText) && typeof noKeyOut !== 'string' && noKeyOut.failed === true, '没配 Key 时没有正确拒绝：' + noKeyText);

// ── 参考库工具：空库 list / add / get / update ──
const libTool = world.tools().find((t) => t.name === 'imggen_library');
let out = await libTool.handler({ action: 'list' });
let text = typeof out === 'string' ? out : out.text;
check(text.includes('空'), '空库 list 应说明是空的：' + text);

const seed = join(dataDir, 'seed.png');
writeFileSync(seed, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+p0n4AAAAAElFTkSuQmCC', 'base64'));
out = await libTool.handler({ action: 'add', category: 'characters', name: '小鱼', description: '浅蓝长发，猫耳', aliases: ['鱼鱼'], file: seed });
text = typeof out === 'string' ? out : out.text;
check(/已加进人物库/.test(text), 'add 应成功：' + text);
check(existsSync(join(dataDir, 'imggen-library', 'characters', '小鱼', 'entry.json')), 'add 之后应有 entry.json');

out = await libTool.handler({ action: 'get', name: '鱼鱼' });
text = typeof out === 'string' ? out : out.text;
check(text.includes('浅蓝长发') && text.includes('参考图'), 'get 应按别名取到描述：' + text);

out = await libTool.handler({ action: 'update', category: 'characters', name: '小鱼', expressions: '开心时尾巴会摇' });
text = typeof out === 'string' ? out : out.text;
check(/已更新/.test(text), 'update 应成功：' + text);

check(world.envPromptVars()['imggen.library'].includes('小鱼'), '库里加了人之后，提示词里的库目录应包含它');

// ── 起页面，真抓一次 /api/state ──
const host = { log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } };
await world.start(host);
const studio = world.webUi('zh').links?.[0]?.href;
check(!!studio && studio.startsWith('http://127.0.0.1:'), '应该挂上工作室页面链接，实际：' + studio);
if (studio) {
  try {
    const res = await fetch(studio + '/api/state');
    const state = await res.json();
    check(res.ok, 'GET /api/state 不是 200');
    check(state?.library?.characters?.length === 1, '/api/state 里人物应为 1 个，实际 ' + state?.library?.characters?.length);
    check(state?.presets?.situations?.length > 3, '/api/state 应带默认词表');
    check(state?.config?.libraryRoot?.includes('imggen-library'), '/api/state 应带库目录');
    const page = await fetch(studio + '/');
    const html = await page.text();
    check((html.includes('画师工作室') || html.includes('生图工作室')) && html.includes('/api/state'), '页面 HTML 不对');
    const bad = await fetch(studio + '/api/image?path=' + encodeURIComponent('C:\\Windows\\win.ini'));
    check(bad.status === 403, '页面不该能读库目录以外的文件，实际 ' + bad.status);
  } catch (e) {
    problems.push('抓工作室页面失败：' + String(e?.message ?? e));
  }
}
await world.stop();
check(!world.webUi('zh').links?.length, 'stop 之后链接应撤掉');

for (const c of ['characters', 'outfits', 'scenes', 'props']) {
  check(existsSync(join(dataDir, 'imggen-library', c)), '库子目录没建：' + c);
}
check(existsSync(join(dataDir, 'imggen-presets.json')), '第一次启动应写出默认词表');

console.log('工具：' + names);
console.log('配置字段：' + props.length + ' 个');
console.log('库目录变量：\n' + vars['imggen.library']);
if (problems.length) {
  console.log('\n不合格 ' + problems.length + ' 项：');
  for (const p of problems) console.log(' - ' + p);
  process.exit(1);
}
console.log('\n装配冒烟：全部通过（7 个工具 / 8 个提示词变量 / 库增删改查 / 工作室页面）');
