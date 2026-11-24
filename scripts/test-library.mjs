/**
 * 参考库 + 提示词组合的测试。不连网：只验文件读写、条目解析、参考图编排和提示词拼装。
 *
 * 用法：node --experimental-transform-types --no-warnings scripts/test-library.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { addEntry, addImageToEntry, entryImages, findEntries, findEntry, removeEntry, scanLibrary, updateEntry, catalogText } =
  await import('../src/library.ts');
const { compose } = await import('../src/compose.ts');
const { defaultPresets, keywordText, loadPresets, savePresets, findPreset } = await import('../src/presets.ts');

// 1x1 透明 PNG，够用来当「图片文件」
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+p0n4AAAAAElFTkSuQmCC',
  'base64',
);

const problems = [];
const check = (ok, msg) => {
  if (!ok) problems.push(msg);
};

const root = mkdtempSync(join(tmpdir(), 'imggen-lib-'));
const seedDir = mkdtempSync(join(tmpdir(), 'imggen-seed-'));
const img = (name) => {
  const p = join(seedDir, name);
  writeFileSync(p, PNG);
  return p;
};

// ── 建条目：带图、带别名、带默认服饰 ──
const problemsAdd = [];
const id = addEntry(root, {
  category: 'characters',
  name: '小鱼',
  desc: '浅蓝色长发，猫耳，瞳色偏青，身材偏瘦',
  expressions: '开心时尾巴会左右摇摆',
  defaultOutfit: '居家针织服',
  aliases: ['鱼鱼'],
  tags: ['蓝发', '猫耳'],
  images: [img('front.png')],
}, problemsAdd);
check(!problemsAdd.length, '建条目时不该有 problem：' + problemsAdd.join('；'));

// ── 扫库 ──
let lib = scanLibrary(root);
const fish = lib.byCategory.characters.find((e) => e.id === id);
check(!!fish, '扫库应该能找到刚建的人物条目');
check(fish?.cover === 'front.png', '封面应该是唯一那张图，实际：' + fish?.cover);
check(fish?.aliases.includes('鱼鱼'), '别名应被读出来');
check(fish?.expressions.includes('尾巴'), '神态特点应被读出来');
check(entryImages(fish, 1).length === 1, '参考图应取到 1 张');

// ── 服饰与场景 ──
addEntry(root, { category: 'outfits', name: '居家针织服', desc: '米白色宽松针织上衣配浅色长裤' }, []);
addEntry(root, { category: 'outfits', name: '睡衣', desc: '浅粉棉质睡衣，袖口有兔子刺绣' }, []);
addEntry(root, { category: 'scenes', name: '卧室', desc: '小卧室，靠窗一张床，墙上是书架', defaultOutfit: '睡衣', images: [img('room.png')] }, []);

// ── 散图条目 ──
writeFileSync(join(root, 'props', '奶茶杯.png'), PNG);
lib = scanLibrary(root);
const loose = lib.byCategory.props.find((e) => e.name === '奶茶杯');
check(!!loose?.loose, '散图应该被当成条目');

// ── 按名字/别名找 ──
lib = scanLibrary(root);
check(findEntry(lib, '鱼鱼')?.name === '小鱼', '按别名应该找到小鱼');
check(findEntry(lib, '奶茶')?.name === '奶茶杯', '唯一包含匹配应该成功');
const multi = findEntries(lib, ['小鱼', '不存在的人'], 'characters');
check(multi.found.length === 1 && multi.missing[0] === '不存在的人', '批量解析应区分找到与没找到');

// ── 改条目（散图会升级成文件夹）──
const upgraded = updateEntry(root, '奶茶杯', 'props', { desc: '带吸管的透明塑料杯' });
check(!!upgraded && !upgraded.loose, '散图改过之后应升级成文件夹条目');
check(existsSync(join(root, 'props', '奶茶杯', 'entry.json')), '升级后应有 entry.json');

// ── 往条目追加图片 ──
const added = addImageToEntry(root, 'characters', id, img('side.png'));
check(added === 'side.png', '追加图片应成功，实际：' + added);

// ── 删除进回收站 ──
const trash = removeEntry(root, id, 'characters');
check(!!trash && existsSync(trash), '删除应把条目挪进回收站');
lib = scanLibrary(root);
check(!lib.byCategory.characters.some((e) => e.id === id), '删除后库里不该还有它');

// ── 词表 ──
const presetsFile = join(root, 'presets.json');
const loaded = loadPresets(presetsFile);
check(existsSync(presetsFile), '第一次读词表应写出默认文件');
check(loaded.presets.situations.length > 3, '默认情境词表不该是空的');
check(findPreset(loaded.presets.expressions, '害羞')?.id === 'shy', '按名字应能找到「害羞」');
const custom = { ...defaultPresets(), expressions: [{ id: 'x', name: '坏笑', text: '嘴角单边挑起' }] };
savePresets(presetsFile, custom);
check(loadPresets(presetsFile).presets.expressions[0].name === '坏笑', '存下来的词表应该能读回');

// ── 提示词组合：重画一张，人物 + 情境 + 神态，服饰自动搭配 ──
lib = scanLibrary(root);
const fishAgain = (() => {
  const id2 = addEntry(root, { category: 'characters', name: '小鱼', desc: '浅蓝色长发，猫耳', defaultOutfit: '居家针织服', images: [img('front2.png')] }, []);
  return scanLibrary(root).byCategory.characters.find((e) => e.id === id2);
})();
const presets = defaultPresets();
const outfit = findEntry(scanLibrary(root), '居家针织服', 'outfits');
const room = findEntry(scanLibrary(root), '卧室', 'scenes');
const prop = findEntry(scanLibrary(root), '奶茶杯', 'props');

const out = compose({
  prompt: '窝在床上刷手机，笑出声',
  situation: '在家休息',
  expression: '开心',
  pose: '趴着',
  shot: '自拍',
  characters: [fishAgain],
  outfits: [],
  scenes: [room],
  props: [prop],
  presets,
  maxRefs: 6,
});
check(out.prompt.includes('【画面】窝在床上刷手机'), '提示词应包含画面');
check(out.prompt.includes('【情境】在家休息'), '提示词应包含情境');
check(out.prompt.includes('【神态】'), '提示词应包含神态');
check(out.prompt.includes('【人物神态特点】') === false, '这张的人物没有神态特点，不该出现该行');
check(out.prompt.includes('【参考图说明'), '有参考图时应包含编号说明');
check(out.refs.length >= 2, '至少应带人物和场景两张参考图，实际 ' + out.refs.length);
check(out.refs[0].note.startsWith('图1：人物「小鱼」'), '第一张应是人物，实际：' + out.refs[0].note);
check(out.refs.some((r) => r.note.includes('场景「卧室」')), '应带上场景参考图');
check(out.refs.some((r) => r.note.includes('道具「奶茶杯」')), '应带上道具参考图');
check(/图\d/.test(out.prompt), '说明里应有图号');
check(out.prompt.includes('不要沿用任何一张参考图'), '默认应要求重画，不照抄姿势');
check(out.usedKeywords.some((k) => k.value === '在家休息'), '回执应记录用到的情境');
check(out.prompt.includes('服饰') && out.prompt.includes('居家针织服'), '没指定服饰时应按人物默认搭配出针织服');

// 上限为 0 → 不带参考图，也不该出现参考图说明
const noRefs = compose({ prompt: '一只猫', presets, maxRefs: 0, characters: [fishAgain] });
check(noRefs.refs.length === 0, 'maxRefs=0 时不该带参考图');
check(!noRefs.prompt.includes('【参考图说明'), '没有参考图时不该写编号说明');

// 库目录文本
const catalog = catalogText(scanLibrary(root));
check(catalog.includes('人物'), '库目录应列出人物分类');
check(catalog.includes('小鱼'), '库目录应包含小鱼');
check(keywordText(presets).includes('在家休息'), '关键词文本应列出情境');

if (problems.length) {
  console.log('不合格 ' + problems.length + ' 项：');
  for (const p of problems) console.log(' - ' + p);
  process.exit(1);
}
console.log('参考库与提示词组合：全部通过（建/改/删/散图/别名/参考图排序/自动搭配/上限）');
