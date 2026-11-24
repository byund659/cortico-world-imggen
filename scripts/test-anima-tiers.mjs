// 删除 turbo 后复测三个 Anima 模板
import { writeFileSync } from 'node:fs';
import { DEFAULTS, normalizeConfig, listComfyWorkflowsDetailed } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const WF = 'H:/AI/ComfyUI/workflows';
console.log('=== 模板架构判定 ===');
for (const w of listComfyWorkflowsDetailed(WF)) console.log(`  ${w.arch.padEnd(7)} ${w.name}`);

const PROMPT = 'masterpiece, best quality, 1girl, solo, silver hair, blue eyes, white dress, standing on a rooftop, city lights at night, rainy, anime style';
const NEG = 'lowres, worst quality, bad anatomy, bad hands, watermark';

const cases = [
  { tag: '快速18步', wf: 'Anima-快速版-API.json', steps: 18, cfg: 4 },
  { tag: '底图30步', wf: 'Anima-底图正式版-API.json', steps: 30, cfg: 5.5 },
  { tag: '高清放大', wf: 'Anima-高清放大-API.json', steps: 30, cfg: 5.5 },
];

for (const c of cases) {
  const cfg = normalizeConfig({
    ...DEFAULTS,
    requestStyle: 'comfyui',
    comfyUrl: 'http://127.0.0.1:8188',
    comfyArch: 'anima',
    comfyWorkflow: WF + '/' + c.wf,
    comfyNegative: NEG,
    comfySteps: c.steps,
    comfyCfg: c.cfg,
    comfySampler: 'euler_ancestral',
    comfyScheduler: 'simple',
    comfyLora: '',
  });
  const t0 = Date.now();
  try {
    const imgs = await generateImages({ cfg, key: '', prompt: PROMPT, size: '1280x720', count: 1, refs: [] });
    writeFileSync(`H:\\deepseek工作区\\.tmp\\after-del-${c.tag}.png`, imgs[0].bytes);
    console.log(`✅ ${c.tag}  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${(imgs[0].bytes.length / 1024).toFixed(0)}KB`);
  } catch (e) {
    console.log(`❌ ${c.tag}  ${String(e.message).slice(0, 180)}`);
  }
}
