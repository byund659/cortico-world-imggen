/**
 * v0.5.0 专项回归测试：覆盖 MOSS 架构、UI->API 工作流转换、多 LoRA 串联、
 * secret profiles 保留、换行符转义、LoRA 递归扫描与 Studio 新接口。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { templateArchFromGraph, archLabel } from '../src/workflow-arch.ts';
import { isUiWorkflow, convertUiWorkflowToApi } from '../src/workflow-convert.ts';
import { saveSecretKey, loadSecretKey, saveProfileKey, listProfileKeyMasks } from '../src/secret.ts';
import { enhancePrompt } from '../src/prompt-director.ts';
import { addEntry, updateEntry, scanLibrary, removeImageFromEntry } from '../src/library.ts';
import { scanLoraCatalog } from '../src/lora-catalog.ts';
import { comfyGraph, applyCharacterLoras, renderWorkflowTemplate, pruneEmptyLoraNodes } from '../src/providers.ts';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';
import { StudioServer } from '../src/studio/server.ts';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+p0n4AAAAAElFTkSuQmCC';

// 1. workflow-arch: MOSS detection
{
  const mossGraph = {
    '1': { class_type: 'EmptyFlux2LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '2': { class_type: 'Flux2Scheduler', inputs: { steps: 20, width: 1024, height: 1024 } },
    '3': { class_type: 'CFGGuider', inputs: { cfg: 4 } },
  };
  assert.equal(templateArchFromGraph(mossGraph), 'moss');
  assert.ok(archLabel('moss').includes('MOSS'));
  console.log('PASS  workflow-arch MOSS 识别');
}

// 2. workflow-convert: UI JSON -> API JSON (including bypassed node passthrough)
{
  const ui = {
    nodes: [
      { id: 1, type: 'UNETLoader', mode: 0, widgets_values: ['moss_model.safetensors', 'default'], outputs: [{ name: 'MODEL', links: [10] }] },
      { id: 2, type: 'LoraLoaderModelOnly', mode: 4, widgets_values: ['bypassed.safetensors', 1], inputs: [{ name: 'model', link: 10 }], outputs: [{ name: 'MODEL', links: [11] }] },
      { id: 3, type: 'EmptyFlux2LatentImage', mode: 0, widgets_values: [1024, 1024, 1], outputs: [{ name: 'LATENT', links: [12] }] },
      { id: 4, type: 'CLIPTextEncode', mode: 0, widgets_values: ['test positive'], outputs: [{ name: 'CONDITIONING', links: [13] }] },
      { id: 5, type: 'CFGGuider', mode: 0, widgets_values: [3], inputs: [{ name: 'model', link: 11 }, { name: 'positive', link: 13 }], outputs: [{ name: 'GUIDER', links: [] }] },
    ],
    links: [
      [10, 1, 0, 2, 0, 'MODEL'],
      [11, 2, 0, 5, 0, 'MODEL'],
      [12, 3, 0, 5, 1, 'LATENT'],
      [13, 4, 0, 5, 1, 'CONDITIONING'],
    ],
  };
  assert.equal(isUiWorkflow(ui), true);
  const conv = convertUiWorkflowToApi(ui);
  assert.equal(conv.arch, 'moss');
  assert.ok(!conv.apiGraph['2'], '被 Bypass 的节点应被剥离');
  assert.deepEqual(conv.apiGraph['5'].inputs.model, ['1', 0], 'Bypass 节点应直通上游连接');
  console.log('PASS  workflow-convert UI->API 与 Bypass 剥离');
}

// 3. secret.ts: saveSecretKey preserves profiles
{
  const dir = mkdtempSync(join(tmpdir(), 'imggen-sec-'));
  saveProfileKey(dir, 'work', 'sk-work-9999');
  saveProfileKey(dir, 'personal', 'sk-pers-8888');
  saveSecretKey(dir, 'sk-new-2222');
  assert.equal(loadSecretKey(dir), 'sk-new-2222');
  const masks = listProfileKeyMasks(dir);
  assert.ok(masks.work && masks.personal, '保存主 Key 时必须保留 profiles');
  console.log('PASS  secret.ts profiles 保留与脱敏');
}

// 4. providers.ts: MOSS comfyGraph, multi-LoRA, template newline escaping, CLIPLoader guard
{
  const cfg = normalizeConfig({ ...DEFAULTS, comfyArch: 'moss' });
  const g = comfyGraph(cfg, 'hello', '1024x1024', 1, 123, [
    { file: 'a.safetensors', strength: 0.8 },
    { file: 'b.safetensors', strength: 0.6 },
  ]);
  const types = Object.values(g).map((n) => n.class_type);
  assert.ok(types.includes('EmptyFlux2LatentImage'), 'MOSS 图应包含 EmptyFlux2LatentImage');
  assert.ok(types.includes('SamplerCustomAdvanced'), 'MOSS 图应包含 SamplerCustomAdvanced');
  assert.equal(types.filter((t) => t === 'LoraLoaderModelOnly').length, 2, '应串联 2 个 LoRA 节点');

  // template newline escaping & empty lora cleanup + applyCharacterLoras
  const tpl = {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
    '2': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['10', 0], lora_name: '{{lora}}', strength_model: 1 } },
    '3': { class_type: 'CFGGuider', inputs: { model: ['2', 0], cfg: 3 } },
    '10': { class_type: 'UNETLoader', inputs: { unet_name: 'x.safetensors' } },
  };
  const rendered = renderWorkflowTemplate(tpl, { prompt: 'line1\nline2', negative: '', width: 1024, height: 1024, seed: 42, lora: '' });
  assert.equal(rendered['1'].inputs.text, 'line1\nline2');
  pruneEmptyLoraNodes(rendered);
  assert.ok(!rendered['2'], '空 {{lora}} 节点应被裁剪');
  assert.deepEqual(rendered['3'].inputs.model, ['10', 0], '下游应直连回上游');

  applyCharacterLoras(rendered, [{ file: 'c1.safetensors', strength: 0.9 }, { file: 'c2.safetensors', strength: 0.7 }], 'moss', '');
  const addedLoras = Object.values(rendered).filter((n) => n.class_type === 'LoraLoaderModelOnly');
  assert.equal(addedLoras.length, 2, 'applyCharacterLoras 应挂载 2 个角色 LoRA');

  // MOSS graph uses CLIPLoader (type: flux2), not CLIPLoaderGGUF even if comfyUnet ends with .gguf
  const ggufCfg = normalizeConfig({ ...DEFAULTS, comfyArch: 'moss', comfyUnet: 'foo.gguf' });
  const mossG = comfyGraph(ggufCfg, 'hello', '1024x1024', 1, 123);
  const clipNodes = Object.values(mossG).filter((n) => n.class_type === 'CLIPLoader');
  assert.equal(clipNodes.length, 1, 'MOSS 图应使用原生 CLIPLoader');
  console.log('PASS  providers MOSS 图构建、多 LoRA 串联、换行转义与 CLIPLoader 守卫');
}

// 5. prompt-director: MOSS trait firewall
{
  const res = await enhancePrompt({
    arch: 'moss',
    mode: 'local',
    prompt: '两人在玄关贴春联',
    characters: ['八云汐', '八云沫'],
    characterDetails: [
      { name: '八云汐', desc: '白发蓝瞳' },
      { name: '八云沫', desc: '蓝发黄瞳' },
    ],
  });
  assert.equal(res.modeUsed, 'local');
  assert.ok(res.prompt.includes('On camera left') || res.prompt.includes('without') || res.prompt.includes('画面左侧'), 'MOSS 本地增强应包含空间分栏或特征隔离');
  console.log('PASS  prompt-director MOSS 本地增强');
}

// 6. library.ts + lora-catalog.ts
{
  const root = mkdtempSync(join(tmpdir(), 'imggen-lib-'));
  const tmpA = join(root, 'a.png');
  const tmpB = join(root, 'b.png');
  writeFileSync(tmpA, Buffer.from(PNG_B64, 'base64'));
  writeFileSync(tmpB, Buffer.from(PNG_B64, 'base64'));
  const id = addEntry(root, {
    category: 'characters',
    name: '小汐',
    desc: '白发蓝瞳猫娘',
    loras: { moss: { file: 'MOSS/shio.safetensors', strength: 0.85 } },
    images: [tmpA, tmpB],
  }, []);
  assert.equal(id, '小汐');
  updateEntry(root, '小汐', 'characters', {
    loras: {
      moss: { file: 'MOSS/shio_v2.safetensors', strength: 0.9 },
      anima: { file: 'anima/shio.safetensors', strength: 0.8 },
    },
  });
  const lib = scanLibrary(root);
  assert.equal(lib.byCategory.characters[0].loras?.anima?.file, 'anima/shio.safetensors');
  const rm = removeImageFromEntry(root, 'characters', '小汐', 'b.png');
  assert.equal(rm, true);
  assert.equal(scanLibrary(root).byCategory.characters[0].images.length, 1);

  const loraDir = join(root, 'loras');
  mkdirSync(join(loraDir, 'MOSS'), { recursive: true });
  writeFileSync(join(loraDir, 'MOSS', 'demo_moss.safetensors'), Buffer.from([8, 0, 0, 0, 0, 0, 0, 0, 0x7b, 0x7d]));
  writeFileSync(join(loraDir, 'MOSS', 'demo_moss.preview.png'), Buffer.from(PNG_B64, 'base64'));
  const cat = scanLoraCatalog(loraDir);
  assert.equal(cat.length, 1);
  assert.equal(cat[0].arch, 'moss');
  assert.ok(!!cat[0].preview);
  console.log('PASS  library entry.loras / removeImageFromEntry 与 lora-catalog 递归扫描');
}

// 7. studio/server.ts new endpoints
{
  const root = mkdtempSync(join(tmpdir(), 'imggen-st2-'));
  const wfDir = join(root, 'workflows');
  const outDir = join(root, 'out');
  mkdirSync(wfDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'delme.png'), Buffer.from(PNG_B64, 'base64'));
  const server = new StudioServer({
    getConfig: () => normalizeConfig({ ...DEFAULTS, comfyWorkflowDir: wfDir, saveDir: outDir }),
    libraryRoot: () => join(root, 'lib'),
    saveDir: () => outDir,
    presetsFile: () => join(root, 'presets.json'),
    generate: async () => ({ ok: true, message: 'ok', prompt: 'ok', images: [] }),
    testCloud: async () => ({ ok: true, detail: 'mock ok' }),
    comfyLive: async () => ({ online: true, gpuName: 'RTX 4090', vramTotal: 24e9, vramFree: 16e9, running: 0, pending: 0, residentArch: 'moss' }),
    importWorkflow: (filename, jsonText) => {
      const parsed = JSON.parse(jsonText);
      const conv = convertUiWorkflowToApi(parsed);
      const savedName = filename.replace(/\.json$/i, '') + '-API.json';
      writeFileSync(join(wfDir, savedName), JSON.stringify(conv.apiGraph, null, 2));
      return { savedName, arch: conv.arch, convertedFromUi: true, summary: conv.summary };
    },
    workflowDetail: (name) => '模板：' + name,
    log: () => {},
  });
  const url = await server.start(18990 + Math.floor(Math.random() * 50));
  const cloud = await (await fetch(url + '/api/cloud/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  assert.equal(cloud.ok, true);
  const live = await (await fetch(url + '/api/comfy/live')).json();
  assert.equal(live.online, true);
  const imp = await (await fetch(url + '/api/workflows/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      filename: 'test-moss.json',
      content: JSON.stringify({
        nodes: [{ id: 1, type: 'EmptyFlux2LatentImage', mode: 0, widgets_values: [1024, 1024, 1] }],
        links: [],
      }),
    }),
  })).json();
  assert.equal(imp.ok, true);
  assert.equal(imp.savedName, 'test-moss-API.json');
  assert.equal(imp.arch, 'moss');
  assert.equal(imp.convertedFromUi, true);
  const det = await (await fetch(url + '/api/workflows/detail?name=test-moss-API.json')).json();
  assert.equal(det.ok, true);
  assert.ok(det.detail.includes('test-moss-API.json'));
  const delOut = await (await fetch(url + '/api/outputs/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: join(outDir, 'delme.png') }),
  })).json();
  assert.equal(delOut.ok, true);
  assert.equal(existsSync(join(outDir, 'delme.png')), false);
  await server.stop();
  console.log('PASS  studio/server v0.5.0 新接口 (/api/cloud/test, /api/comfy/live, /api/workflows/import, /api/outputs/delete)');
}

console.log('\n🎉 v0.5.0 专项测试全部通过！');
