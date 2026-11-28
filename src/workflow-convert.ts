/**
 * ComfyUI 网页端 UI 工作流（LiteGraph JSON）→ API 格式模板转换器。
 *
 * 支持拖入/导入 ComfyUI 网页端保存的 .json（含 nodes[] / links[]）：
 * - 跳过被 Bypass/Mute（mode === 2 或 4）的节点并自动接通下游；
 * - 正确剥离 KSampler / RandomNoise 的 UI 控制项（randomize / fixed / increment / decrement）；
 * - 自动将正负提示词、宽高、步数、seed 替换为生图包标准占位符 {{prompt}} / {{negative}} / {{width}} / {{height}} / {{seed}}；
 * - 识别工作流所属架构（anima / krea2 / moss / unknown）。
 */
import { templateArchFromGraph, type WorkflowArch } from './workflow-arch.ts';

interface UiLink {
  id: number;
  originId: number;
  originSlot: number;
  targetId: number;
  targetSlot: number;
  type: string;
}

interface UiNode {
  id: number;
  type?: string;
  mode?: number;
  inputs?: Array<{ name?: string; type?: string; link?: number | null }>;
  outputs?: Array<{ name?: string; type?: string; links?: number[] | null }>;
  widgets_values?: unknown;
  title?: string;
}

export interface ConvertResult {
  apiGraph: Record<string, { class_type: string; inputs: Record<string, unknown>; _meta?: { title: string } }>;
  arch: WorkflowArch;
  summary: {
    nodeCount: number;
    loras: string[];
    hasPositive: boolean;
    hasNegative: boolean;
  };
}

export function isUiWorkflow(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const o = obj as Record<string, unknown>;
  return Array.isArray(o.nodes) && Array.isArray(o.links);
}

const CONTROL_AFTER_GEN = new Set(['randomize', 'fixed', 'increment', 'decrement']);

function mapWidgets(type: string, rawValues: unknown): Record<string, unknown> {
  const vals = Array.isArray(rawValues) ? rawValues : [];
  switch (type) {
    case 'UNETLoader':
      return { unet_name: vals[0] ?? '', weight_dtype: vals[1] ?? 'default' };
    case 'UnetLoaderGGUF':
      return { unet_name: vals[0] ?? '' };
    case 'CheckpointLoaderSimple':
      return { ckpt_name: vals[0] ?? '' };
    case 'CLIPLoader':
      return { clip_name: vals[0] ?? '', type: vals[1] ?? 'cosmos', device: vals[2] ?? 'default' };
    case 'CLIPLoaderGGUF':
      return { clip_name: vals[0] ?? '', type: vals[1] ?? 'krea2' };
    case 'VAELoader':
      return { vae_name: vals[0] ?? '' };
    case 'UpscaleModelLoader':
      return { model_name: vals[0] ?? '' };
    case 'LoraLoaderModelOnly':
      return { lora_name: vals[0] ?? '', strength_model: vals[1] ?? 1.0 };
    case 'LoraLoader':
      return { lora_name: vals[0] ?? '', strength_model: vals[1] ?? 1.0, strength_clip: vals[2] ?? 1.0 };
    case 'CLIPTextEncode':
      return { text: String(vals[0] ?? '') };
    case 'EmptyLatentImage':
    case 'EmptyFlux2LatentImage':
      return { width: vals[0] ?? 1024, height: vals[1] ?? 1024, batch_size: vals[2] ?? 1 };
    case 'Flux2Scheduler':
      return { steps: vals[0] ?? 28, width: vals[1] ?? 1024, height: vals[2] ?? 1024 };
    case 'KSamplerSelect':
      return { sampler_name: vals[0] ?? 'euler' };
    case 'RandomNoise': {
      const seed = vals[0] ?? 0;
      return { noise_seed: seed };
    }
    case 'CFGGuider':
      return { cfg: vals[0] ?? 3.0 };
    case 'ModelSamplingAuraFlow':
      return { shift: vals[0] ?? 5.0 };
    case 'LatentUpscaleBy':
      return { upscale_method: vals[0] ?? 'nearest-exact', scale_by: vals[1] ?? 1.5 };
    case 'KSampler': {
      const hasCtrl = typeof vals[1] === 'string' && CONTROL_AFTER_GEN.has(vals[1]);
      const off = hasCtrl ? 1 : 0;
      return {
        seed: vals[0] ?? 0,
        steps: vals[1 + off] ?? 20,
        cfg: vals[2 + off] ?? 5.0,
        sampler_name: vals[3 + off] ?? 'euler',
        scheduler: vals[4 + off] ?? 'simple',
        denoise: vals[5 + off] ?? 1.0,
      };
    }
    case 'SaveImage':
      return { filename_prefix: vals[0] ?? 'ComfyUI' };
    default:
      return {};
  }
}

export function convertUiWorkflowToApi(uiJson: unknown, opts?: { templatize?: boolean }): ConvertResult {
  if (!isUiWorkflow(uiJson)) {
    throw new Error('不是有效的 ComfyUI 网页端工作流 JSON（缺少 nodes/links）');
  }
  const root = uiJson as { nodes: UiNode[]; links: unknown[] };
  const linkMap = new Map<number, UiLink>();
  for (const rawLink of root.links) {
    if (!Array.isArray(rawLink) || rawLink.length < 6) continue;
    linkMap.set(Number(rawLink[0]), {
      id: Number(rawLink[0]),
      originId: Number(rawLink[1]),
      originSlot: Number(rawLink[2]),
      targetId: Number(rawLink[3]),
      targetSlot: Number(rawLink[4]),
      type: String(rawLink[5] ?? ''),
    });
  }

  const nodeMap = new Map<number, UiNode>();
  for (const n of root.nodes) {
    if (n && typeof n.id === 'number') nodeMap.set(n.id, n);
  }

  // Resolve origin skipping muted/bypassed nodes (mode === 2 or 4)
  function resolveOrigin(originId: number, originSlot: number, seen = new Set<number>()): [string, number] | null {
    if (seen.has(originId)) return null;
    seen.add(originId);
    const node = nodeMap.get(originId);
    if (!node) return null;
    if (node.mode === 2 || node.mode === 4) {
      // Find first input with matching type or slot 0
      const outType = node.outputs?.[originSlot]?.type;
      const passthrough =
        node.inputs?.find((inp) => inp.link != null && (!outType || inp.type === outType)) ??
        node.inputs?.find((inp) => inp.link != null);
      if (!passthrough || passthrough.link == null) return null;
      const upstream = linkMap.get(passthrough.link);
      if (!upstream) return null;
      return resolveOrigin(upstream.originId, upstream.originSlot, seen);
    }
    return [String(originId), originSlot];
  }

  const apiGraph: ConvertResult['apiGraph'] = {};
  const loras: string[] = [];

  for (const node of root.nodes) {
    if (!node || typeof node.id !== 'number' || !node.type) continue;
    if (node.mode === 2 || node.mode === 4) continue;
    const inputs: Record<string, unknown> = mapWidgets(node.type, node.widgets_values);
    for (const inp of node.inputs ?? []) {
      if (!inp.name || inp.link == null) continue;
      const link = linkMap.get(inp.link);
      if (!link) continue;
      const origin = resolveOrigin(link.originId, link.originSlot);
      if (origin) inputs[inp.name] = origin;
    }
    if ((node.type === 'LoraLoaderModelOnly' || node.type === 'LoraLoader') && typeof inputs.lora_name === 'string' && inputs.lora_name) {
      loras.push(inputs.lora_name);
    }
    const entry: ConvertResult['apiGraph'][string] = { class_type: node.type, inputs };
    if (node.title) entry._meta = { title: node.title };
    apiGraph[String(node.id)] = entry;
  }

  // Identify positive / negative CLIPTextEncode nodes via KSampler or CFGGuider links
  const posIds = new Set<string>();
  const negIds = new Set<string>();
  for (const node of Object.values(apiGraph)) {
    if (node.class_type === 'KSampler' || node.class_type === 'CFGGuider') {
      const p = node.inputs.positive;
      const n = node.inputs.negative;
      if (Array.isArray(p) && typeof p[0] === 'string') posIds.add(p[0]);
      if (Array.isArray(n) && typeof n[0] === 'string') negIds.add(n[0]);
    }
  }

  if (opts?.templatize !== false) {
    for (const pid of posIds) {
      const n = apiGraph[pid];
      if (n?.class_type === 'CLIPTextEncode' && !String(n.inputs.text ?? '').includes('{{prompt}}')) {
        n.inputs.text = '{{prompt}}';
      }
    }
    for (const nid of negIds) {
      const n = apiGraph[nid];
      if (n?.class_type === 'CLIPTextEncode' && !String(n.inputs.text ?? '').includes('{{negative}}')) {
        n.inputs.text = '{{negative}}';
      }
    }
    for (const n of Object.values(apiGraph)) {
      if (n.class_type === 'EmptyLatentImage' || n.class_type === 'EmptyFlux2LatentImage') {
        n.inputs.width = '{{width}}';
        n.inputs.height = '{{height}}';
      } else if (n.class_type === 'Flux2Scheduler') {
        n.inputs.width = '{{width}}';
        n.inputs.height = '{{height}}';
      } else if (n.class_type === 'KSampler') {
        n.inputs.seed = '{{seed}}';
      } else if (n.class_type === 'RandomNoise') {
        n.inputs.noise_seed = '{{seed}}';
      }
    }
  }

  const arch = templateArchFromGraph(apiGraph);
  return {
    apiGraph,
    arch,
    summary: {
      nodeCount: Object.keys(apiGraph).length,
      loras,
      hasPositive: posIds.size > 0,
      hasNegative: negIds.size > 0,
    },
  };
}
