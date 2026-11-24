// 6 个 Anima LoRA 逐个测，同一段提示词、同一个种子
import { writeFileSync, mkdirSync } from 'node:fs';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const OUT = 'H:\\大肥鱼桌宠\\生图文件\\Anima-LoRA测试';
mkdirSync(OUT, { recursive: true });

const BASE_PROMPT = 'masterpiece, best quality, 1girl, solo, silver hair, blue eyes, white dress, sitting by the window, rainy night city lights, detailed background, anime style';
const NEG = 'lowres, worst quality, bad anatomy, bad hands, extra fingers, watermark, text';

// 触发词来自各 LoRA 的训练元数据
const CASES = [
  {
    lora: 'AddMicroDetails_Anima_v2.safetensors',
    trigger: 'addmicrodetails',
    strength: 0.7,
    note: '细节增强（trigger: addmicrodetails）',
  },
  {
    lora: 'EnchantingEyesAnima.safetensors',
    trigger: 'enchanting eyes',
    strength: 0.85,
    note: '眼睛增强（trigger: enchanting eyes）',
  },
  {
    lora: 'Niji_semi_realism_v5.safetensors',
    trigger: '',
    strength: 0.8,
    note: '半写实画风（无触发词）',
  },
  {
    lora: 'S1_Dramatic Lighting Anima_V2.safetensors',
    trigger: '',
    strength: 0.8,
    note: '戏剧光效（无触发词）',
  },
  {
    lora: 'aigrilsV1.0.safetensors',
    trigger: 'aigirls',
    strength: 0.85,
    note: 'AI 娘角色（trigger: aigirls）',
  },
  {
    lora: 'nijireol-lora2k-nb22-comfy.safetensors',
    trigger: '',
    strength: 0.8,
    note: 'LyCORIS 画风（无元数据）',
  },
];

const SEED = 20261117;

for (const c of CASES) {
  const prompt = c.trigger ? `${c.trigger}, ${BASE_PROMPT}` : BASE_PROMPT;
  const cfg = normalizeConfig({
    ...DEFAULTS,
    requestStyle: 'comfyui',
    comfyUrl: 'http://127.0.0.1:8188',
    comfyArch: 'anima',
    comfyWorkflow: 'H:/AI/ComfyUI/workflows/Anima-LoRA测试-API.json',
    comfyLora: c.lora,
    comfyLoraStrength: c.strength,
    comfyNegative: NEG,
    comfySteps: 24,
    comfyCfg: 5,
    comfySampler: 'euler_ancestral',
    comfyScheduler: 'simple',
  });

  const t0 = Date.now();
  try {
    const imgs = await generateImages({ cfg, key: '', prompt, size: '1024x576', count: 1, refs: [] });
    const safe = c.lora.replace(/[^\w\-]+/g, '_').replace(/_safetensors$/, '');
    const out = `${OUT}\\${safe}.png`;
    writeFileSync(out, imgs[0].bytes);
    console.log(`✅ ${c.note}  ${((Date.now() - t0) / 1000).toFixed(1)}s  → ${safe}.png`);
  } catch (e) {
    console.log(`❌ ${c.note}  ${String(e.message).slice(0, 160)}`);
  }
}
