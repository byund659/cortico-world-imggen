// A) S1 光效 LoRA 三个强度  B) AddMicroDetails 作为默认画质 LoRA 的三个强度 + 无 LoRA 基线
import { writeFileSync, mkdirSync } from 'node:fs';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const OUT = 'H:\\大肥鱼桌宠\\生图文件\\Anima-LoRA测试-第二轮';
mkdirSync(OUT, { recursive: true });

const BASE = 'masterpiece, best quality, 1girl, solo, silver hair, blue eyes, white dress, sitting by the window, rainy night city lights, detailed background, anime style';
const NEG = 'lowres, worst quality, bad anatomy, bad hands, extra fingers, watermark, text';
const SEED = 20261117;

const CASES = [
  { tag: '00-无LoRA基线', lora: '', strength: 0, prompt: BASE },
  { tag: '01-细节045', lora: 'AddMicroDetails_Anima_v2.safetensors', strength: 0.45, prompt: 'addmicrodetails, ' + BASE },
  { tag: '02-细节055', lora: 'AddMicroDetails_Anima_v2.safetensors', strength: 0.55, prompt: 'addmicrodetails, ' + BASE },
  { tag: '03-细节070', lora: 'AddMicroDetails_Anima_v2.safetensors', strength: 0.7, prompt: 'addmicrodetails, ' + BASE },
  { tag: '04-S1光效040', lora: 'S1_Dramatic Lighting Anima_V2.safetensors', strength: 0.4, prompt: BASE },
  { tag: '05-S1光效055', lora: 'S1_Dramatic Lighting Anima_V2.safetensors', strength: 0.55, prompt: BASE },
  { tag: '06-S1光效070', lora: 'S1_Dramatic Lighting Anima_V2.safetensors', strength: 0.7, prompt: BASE },
];

for (const c of CASES) {
  const cfg = normalizeConfig({
    ...DEFAULTS,
    requestStyle: 'comfyui',
    comfyUrl: 'http://127.0.0.1:8188',
    comfyArch: 'anima',
    comfyWorkflow: 'H:/AI/ComfyUI/workflows/Anima-底图正式版-API.json',
    comfyLora: c.lora,
    comfyLoraStrength: c.strength || 0.9,
    comfyNegative: NEG,
    comfySteps: 30,
    comfyCfg: 5.5,
    comfySampler: 'euler_ancestral',
    comfyScheduler: 'simple',
  });
  const t0 = Date.now();
  try {
    const imgs = await generateImages({
      cfg,
      key: '',
      prompt: c.prompt,
      size: '1024x576',
      count: 1,
      refs: [],
      // 固定种子以便对比
    });
    writeFileSync(`${OUT}\\${c.tag}.png`, imgs[0].bytes);
    console.log(`✅ ${c.tag}  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    console.log(`❌ ${c.tag}  ${String(e.message).slice(0, 160)}`);
  }
}
