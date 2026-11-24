// 用扩展自己的代码，分别用 krea2 / anima 出图，验证切换是否真的生效
import { writeFileSync } from 'node:fs';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const base = {
  ...DEFAULTS,
  requestStyle: 'comfyui',
  comfyUrl: 'http://127.0.0.1:8188',
  comfyLora: 'xiaolian_v3.safetensors',
  comfyLoraStrength: 0.9,
  comfyWorkflow: 'H:/AI/ComfyUI/workflows/Krea2-眯眯眼小涟-API.json',
  comfyNegative: 'lowres, bad hands, watermark',
  size: '1536x864',
};

const CASE = [
  {
    arch: 'krea2',
    prompt: 'xiaolian, 1girl, sitting on the floor, hugging knees, white maid dress, night study room, rainy window, warm lamp light',
    note: 'Krea2（带 LoRA + 眯眯眼工作流）',
  },
  {
    arch: 'anima',
    prompt: 'masterpiece, best quality, 1girl, solo, blue hair, long hair, white maid dress, sitting on the floor, hugging knees, night, rainy window, warm lamp light, anime style',
    note: 'Anima（无 LoRA、无模板）',
  },
];

for (const c of CASE) {
  const cfg = normalizeConfig({ ...base, comfyArch: c.arch });
  const t0 = Date.now();
  try {
    const imgs = await generateImages({
      cfg,
      key: '',
      prompt: c.prompt,
      size: '1536x864',
      count: 1,
      refs: [],
    });
    const out = `H:\\deepseek工作区\\.tmp\\arch-${c.arch}.png`;
    writeFileSync(out, imgs[0].bytes);
    console.log(`✅ ${c.note}  ${((Date.now() - t0) / 1000).toFixed(1)}s  →  ${out}`);
  } catch (e) {
    console.log(`❌ ${c.note}  ${String(e.message).slice(0, 200)}`);
  }
}
