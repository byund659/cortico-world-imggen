// Anima base v1.0 vs turbo v1.1 对比 + 高清模板验证
import { writeFileSync } from 'node:fs';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const WF = 'H:/AI/ComfyUI/workflows';
const PROMPT = [
  'masterpiece, best quality, 1girl, solo, deep blue gradient long hair, whale fin ears, white lace maid headdress,',
  'navy maid dress with white whale apron, white thighhighs, barefoot, sitting on a navy whale cushion,',
  'hugging knees, night study room, wooden desk, pink white mechanical keyboard, black monitor,',
  'rainy window with city lights, warm desk lamp, detailed background, anime style',
].join(' ');

const NEG = 'lowres, worst quality, bad anatomy, extra legs, bad hands, missing fingers, watermark, text';

const base = {
  ...DEFAULTS,
  requestStyle: 'comfyui',
  comfyUrl: 'http://127.0.0.1:8188',
  comfyWorkflowDir: WF,
  comfyNegative: NEG,
  comfyLora: '',
};

const cases = [
  { tag: 'turbo-12步', wf: WF + '/Anima-快速试构图-API.json', w: 1280, h: 720, steps: 12, cfg: 1, sampler: 'euler', sched: 'simple' },
  { tag: 'base-30步', wf: WF + '/Anima-底图正式版-API.json', w: 1280, h: 720, steps: 30, cfg: 5.5, sampler: 'euler_ancestral', sched: 'simple' },
  { tag: 'base高清-放大2x', wf: WF + '/Anima-高清放大-API.json', w: 1280, h: 720, steps: 30, cfg: 5.5, sampler: 'euler_ancestral', sched: 'simple' },
];

for (const c of cases) {
  const cfg = normalizeConfig({
    ...base,
    comfyArch: 'anima',
    comfyWorkflow: c.wf,
    comfySteps: c.steps,
    comfyCfg: c.cfg,
    comfySampler: c.sampler,
    comfyScheduler: c.sched,
  });
  const t0 = Date.now();
  try {
    const imgs = await generateImages({
      cfg,
      key: '',
      prompt: PROMPT,
      size: `${c.w} x ${c.h}`.replace(/\s/g, ''),
      count: 1,
      refs: [],
    });
    const out = `H:\\deepseek工作区\\.tmp\\ab-${c.tag}.png`;
    writeFileSync(out, imgs[0].bytes);
    console.log(`✅ ${c.tag}  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${(imgs[0].bytes.length / 1024).toFixed(0)}KB  → ${out}`);
  } catch (e) {
    console.log(`❌ ${c.tag}  ${String(e.message).slice(0, 200)}`);
  }
}
