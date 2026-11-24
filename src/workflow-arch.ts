/**
 * 判断一个 ComfyUI API 格式工作流是给哪个架构用的。
 *
 * 两条依据，先看文件名前缀（快且明确），再从节点里找证据：
 *   Krea2  → UnetLoaderGGUF / unet 名里有 krea2 / CLIPLoader type=krea2
 *   Anima  → unet 名里有 anima / CLIPLoader type=cosmos / 出现 AnimaLLLite 节点
 *
 * 认不出来就返回 'unknown'，调用方自己决定要不要放行。
 */
export type WorkflowArch = 'krea2' | 'anima' | 'unknown';

interface GraphNode {
  class_type?: string;
  inputs?: Record<string, unknown>;
}

function nodesOf(tpl: unknown): GraphNode[] {
  if (!tpl || typeof tpl !== 'object') return [];
  // API 格式：{ "1": { class_type, inputs }, ... }；也兼容包一层 { prompt: {...} }
  const root = tpl as Record<string, unknown>;
  const body = (root.prompt && typeof root.prompt === 'object' ? root.prompt : root) as Record<string, unknown>;
  const out: GraphNode[] = [];
  for (const v of Object.values(body)) {
    if (v && typeof v === 'object' && typeof (v as GraphNode).class_type === 'string') out.push(v as GraphNode);
  }
  return out;
}

/** 从工作流内容判断架构。 */
export function templateArchFromGraph(tpl: unknown): WorkflowArch {
  const nodes = nodesOf(tpl);
  if (!nodes.length) return 'unknown';

  let krea = 0;
  let anima = 0;
  for (const n of nodes) {
    const cls = String(n.class_type ?? '');
    const ins = n.inputs ?? {};
    const unet = String(ins.unet_name ?? '');
    const clip = String(ins.clip_name ?? '');
    const clipType = String(ins.type ?? '');

    if (cls === 'UnetLoaderGGUF') krea += 2;
    if (/krea2/i.test(unet) || /krea2/i.test(clip) || clipType === 'krea2') krea += 2;
    if (/anima/i.test(unet) || /anima/i.test(clip)) anima += 2;
    if (clipType === 'cosmos') anima += 1;
    if (/^Anima/i.test(cls)) anima += 1;
  }

  if (krea > anima) return 'krea2';
  if (anima > krea) return 'anima';
  return 'unknown';
}

/** 文件名前缀优先；前缀看不出来就交给内容判断。 */
export function templateArch(name: string, tpl?: unknown): WorkflowArch {
  const base = String(name ?? '');
  if (/^anima[-_ ]/i.test(base)) return 'anima';
  if (/^krea2?[-_ ]/i.test(base)) return 'krea2';
  if (tpl !== undefined) return templateArchFromGraph(tpl);
  return 'unknown';
}

/** 给人看的架构名。 */
export function archLabel(a: WorkflowArch): string {
  return a === 'anima' ? 'Anima' : a === 'krea2' ? 'Krea2' : '通用';
}
