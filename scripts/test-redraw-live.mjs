// 直接测 providers.ts 的图生图分支：走真实 ComfyUI
import { readFileSync, writeFileSync } from 'node:fs';
import { DEFAULTS, normalizeConfig } from '../src/config.ts';
import { generateImages } from '../src/providers.ts';

const SRC = 'H:\\大肥鱼桌宠\\壁纸\\wp-fin-20261172.png';
const cfg = normalizeConfig({
  ...DEFAULTS,
  requestStyle: 'comfyui',
  comfyUrl: 'http://127.0.0.1:8188',
  comfyLora: 'xiaolian_v3.safetensors',
  comfyLoraStrength: 0.9,
  comfyWorkflow: '',
  comfyNegative: '低质量, 模糊, 畸形的手',
});

const bytes = readFileSync(SRC);
console.log('底图:', SRC, (bytes.length / 1024).toFixed(0) + 'KB');

const t0 = Date.now();
const imgs = await generateImages({
  cfg,
  key: '',
  prompt: '深夜书房，蓝发少女坐在鲸鱼沙发上，女仆装，雨窗暖灯，细节更精致',
  size: '1536x864',
  count: 1,
  refs: [],
  initImage: { bytes, filename: 'probe.png' },
  denoise: 0.45,
});

const out = 'H:\\deepseek工作区\\.tmp\\ext-redraw.png';
writeFileSync(out, imgs[0].bytes);
console.log('✅ 扩展代码路径成功', ((Date.now() - t0) / 1000).toFixed(0) + 's', (imgs[0].bytes.length / 1024).toFixed(0) + 'KB →', out);
