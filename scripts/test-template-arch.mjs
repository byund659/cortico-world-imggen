// 验证「模板按架构放行」：Anima 模板要能用，Krea2 模式选它要报错
import { writeFileSync } from 'node:fs';
import { DEFAULTS, normalizeConfig, listComfyWorkflowsDetailed } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const WF_DIR = 'H:/AI/ComfyUI/workflows';
console.log('=== 目录里的模板与判定 ===');
for (const w of listComfyWorkflowsDetailed(WF_DIR)) console.log(`  ${w.arch.padEnd(7)} ${w.name}`);

const base = {
  ...DEFAULTS,
  requestStyle: 'comfyui',
  comfyUrl: 'http://127.0.0.1:8188',
  comfyWorkflowDir: WF_DIR,
  comfyNegative: 'lowres, worst quality, bad anatomy, watermark',
  size: '1280x720',
  comfySteps: 10,
  comfyCfg: 1,
};

const detailed = listComfyWorkflowsDetailed(WF_DIR);
const animaItem = detailed.find((w) => w.arch === 'anima');
const kreaItem = detailed.find((w) => w.arch === 'krea2');
const ANIMA_TPL = animaItem ? animaItem.path : WF_DIR + '/Anima-快速试构图-API.json';
const KREA_TPL = kreaItem ? kreaItem.path : WF_DIR + '/Krea2-BArtstyle-API.json';
const PROMPT = 'masterpiece, best quality, 1girl, solo, blue hair, white maid dress, sitting on floor, rainy window at night, warm lamp, anime style';

console.log('\n=== A. anima + Anima 模板（应该成功）===');
try {
  const cfg = normalizeConfig({ ...base, comfyArch: 'anima', comfyWorkflow: ANIMA_TPL, comfyLora: '' });
  const t0 = Date.now();
  const imgs = await generateImages({ cfg, key: '', prompt: PROMPT, size: '1280x720', count: 1, refs: [] });
  writeFileSync('H:\\deepseek工作区\\.tmp\\tpl-anima.png', imgs[0].bytes);
  console.log(`  ✅ ${((Date.now() - t0) / 1000).toFixed(1)}s → .tmp\\tpl-anima.png`);
} catch (e) {
  console.log('  ❌ ' + String(e.message).slice(0, 220));
}

console.log('\n=== B. krea2 + Anima 模板（应该被拦下）===');
try {
  const cfg = normalizeConfig({ ...base, comfyArch: 'krea2', comfyWorkflow: ANIMA_TPL, comfyLora: 'xiaolian_v3.safetensors' });
  await generateImages({ cfg, key: '', prompt: PROMPT, size: '1280x720', count: 1, refs: [] });
  console.log('  ⚠️ 没被拦住（应该报错才对）');
} catch (e) {
  console.log('  ✅ 拦住了：' + String(e.message).slice(0, 200));
}

console.log('\n=== C. anima + Krea2 模板（应该被拦下）===');
try {
  const cfg = normalizeConfig({ ...base, comfyArch: 'anima', comfyWorkflow: KREA_TPL, comfyLora: '' });
  await generateImages({ cfg, key: '', prompt: PROMPT, size: '1280x720', count: 1, refs: [] });
  console.log('  ⚠️ 没被拦住（应该报错才对）');
} catch (e) {
  console.log('  ✅ 拦住了：' + String(e.message).slice(0, 200));
}
