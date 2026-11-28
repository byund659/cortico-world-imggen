/**
 * LoRA 目录：扫 models/loras，把「架构 + 触发词 + 推荐强度」读出来。
 *
 * 触发词有三个来源，优先级从高到低：
 *   1. 同名的 `.info`（ComfyUI Manager / Civitai 下载时生成，trainedWords 是作者标注的官方触发词）
 *   2. safetensors 头部元数据里的 ss_tag_frequency（训练集高频标签）
 *   3. 无
 */
import { openSync, readSync, closeSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export interface LoraInfo {
  /** 文件名（ComfyUI 下拉里用的相对路径，含子目录如 MOSS\xxx.safetensors）。 */
  name: string;
  /** anima / krea2 / moss / ''（读不出来）。 */
  arch: 'anima' | 'krea2' | 'moss' | '';
  /** 触发词，多个用逗号分隔；没有就空串。 */
  trigger: string;
  /** 主触发词（自动注入用）。 */
  mainTrigger: string;
  /** 全部触发词（.info 的 trainedWords，或元数据高频标签）。 */
  trainedWords: string[];
  /** 触发词来源：info / meta / ''。 */
  triggerSource: string;
  /** 网络维度，读不到为 0。 */
  dim: number;
  /** 文件大小（字节）。 */
  size: number;
  mtimeMs: number;
  /** 同级预览图绝对路径（.preview.png/.png/.webp/.jpg），没有则空串。 */
  preview: string;
}

/** 泛用词不作为触发词。 */
const GENERIC = new Set([
  '1girl', '1boy', '2girls', 'solo', 'masterpiece', 'best quality', 'high quality', 'highres',
  'safe', 'score_7', 'score_9', 'anime', 'anime style', 'illustration', 'absurdres',
  'long hair', 'blush', 'smile', 'looking at viewer', 'simple background',
]);

let cache: { dir: string; count: number; latest: number; items: LoraInfo[] } | null = null;

function readHeader(file: string): { meta: Record<string, unknown> } | null {
  try {
    const fd = openSync(file, 'r');
    try {
      const len = Buffer.alloc(8);
      readSync(fd, len, 0, 8, 0);
      const n = Number(len.readBigUInt64LE(0));
      if (!n || n > 8 * 1024 * 1024) return null;
      const head = Buffer.alloc(n);
      readSync(fd, head, 0, n, 8);
      const j = JSON.parse(head.toString('utf8')) as Record<string, unknown>;
      return { meta: (j.__metadata__ ?? {}) as Record<string, unknown> };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 读同名 .info 里的元数据（trainedWords 与 baseModel）。 */
function readInfoMeta(loraPath: string): { trainedWords: string[]; baseModel: string } {
  const p = loraPath.replace(/\.safetensors$/i, '.info');
  if (!existsSync(p)) return { trainedWords: [], baseModel: '' };
  try {
    const j = JSON.parse(readFileSync(p, 'utf8')) as { trainedWords?: unknown; baseModel?: unknown };
    const arr = Array.isArray(j.trainedWords) ? j.trainedWords : [];
    return {
      trainedWords: arr.map((x) => String(x).trim()).filter((x) => x.length > 0 && x.length < 120),
      baseModel: typeof j.baseModel === 'string' ? j.baseModel.trim().toLowerCase() : '',
    };
  } catch {
    return { trainedWords: [], baseModel: '' };
  }
}

const PREVIEW_EXTS = ['.preview.png', '.preview.webp', '.preview.jpg', '.preview.jpeg', '.png', '.webp', '.jpg', '.jpeg'];

function findPreview(loraPath: string): string {
  const stem = loraPath.replace(/\.safetensors$/i, '');
  for (const ext of PREVIEW_EXTS) {
    const candidate = stem + ext;
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

function walkSafetensors(rootDir: string, curDir = rootDir, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(curDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = join(curDir, ent.name);
    if (ent.isDirectory()) {
      walkSafetensors(rootDir, full, out);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.safetensors')) {
      const rel = relative(rootDir, full);
      out.push(sep === '\\' ? rel.replace(/\//g, '\\') : rel);
    }
  }
  return out;
}

function pickFromMeta(meta: Record<string, unknown>): string[] {
  const raw = meta.ss_tag_frequency;
  if (typeof raw !== 'string') return [];
  let freq: Record<string, Record<string, number>>;
  try {
    freq = JSON.parse(raw) as Record<string, Record<string, number>>;
  } catch {
    return [];
  }
  const scores = new Map<string, number>();
  for (const tags of Object.values(freq ?? {})) {
    for (const [tag, cnt] of Object.entries(tags ?? {})) {
      const t = String(tag).trim();
      if (!t || /^\d+$/.test(t)) continue;
      if (GENERIC.has(t.toLowerCase())) continue;
      const core = t.replace(/^@+\s*/, '').trim();
      if (core.length < 2 || !/[A-Za-z0-9\u4e00-\u9fff]/.test(core)) continue;
      scores.set(t, (scores.get(t) ?? 0) + Number(cnt));
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => t)
    .filter((t) => !GENERIC.has(t.toLowerCase()))
    .slice(0, 8);
}

/** 递归扫一遍 loras 目录（按目录 mtime + 文件数缓存）。 */
export function scanLoraCatalog(modelsDir: string): LoraInfo[] {
  const dir = String(modelsDir ?? '').trim();
  if (!dir) return [];
  const loraDir = /loras$/i.test(dir) ? dir : join(dir, 'loras');
  const files = walkSafetensors(loraDir);
  if (!files.length) return [];
  let latest = 0;
  for (const f of files) {
    try {
      latest = Math.max(latest, statSync(join(loraDir, f)).mtimeMs);
    } catch { /* ignore */ }
  }
  if (cache && cache.dir === loraDir && cache.count === files.length && cache.latest === latest) return cache.items;

  const items: LoraInfo[] = [];
  for (const f of files.sort((a, b) => a.localeCompare(b))) {
    const p = join(loraDir, f);
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = statSync(p);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    const head = readHeader(p);
    const meta = head?.meta ?? {};
    const archMeta = `${meta['modelspec.architecture'] ?? ''} ${meta.ss_base_model_version ?? ''}`.toLowerCase();
    const fromMeta = head ? pickFromMeta(meta) : [];
    const infoMeta = readInfoMeta(p);
    const words = infoMeta.trainedWords.length ? infoMeta.trainedWords : fromMeta;
    const source = infoMeta.trainedWords.length ? 'info' : fromMeta.length ? 'meta' : '';
    const main = words.find((w) => !GENERIC.has(w.toLowerCase())) ?? '';
    const dimRaw = Number(meta.ss_network_dim ?? 0);

    let arch: 'anima' | 'krea2' | 'moss' | '' = '';
    const relLower = f.toLowerCase();
    if (infoMeta.baseModel.includes('moss') || archMeta.includes('moss') || /^moss[\\/]/.test(relLower)) arch = 'moss';
    else if (infoMeta.baseModel.includes('anima') || archMeta.includes('anima') || /^anima[\\/]/.test(relLower)) arch = 'anima';
    else if (infoMeta.baseModel.includes('krea') || archMeta.includes('krea') || /^krea2?[\\/]/.test(relLower)) arch = 'krea2';

    items.push({
      name: f,
      arch,
      trigger: words.join(', '),
      mainTrigger: main,
      trainedWords: words,
      triggerSource: source,
      dim: Number.isFinite(dimRaw) ? dimRaw : 0,
      size,
      mtimeMs,
      preview: findPreview(p),
    });
  }
  cache = { dir: loraDir, count: files.length, latest, items };
  return items;
}

/** 按文件名找一条。 */
export function findLora(modelsDir: string, name: string): LoraInfo | null {
  const n = String(name ?? '').trim();
  if (!n) return null;
  return scanLoraCatalog(modelsDir).find((x) => x.name === n) ?? null;
}

/** 格式化一行，给 list 输出用。 */
export function formatLoraLine(x: LoraInfo): string {
  const bits: string[] = [];
  if (x.arch) bits.push(x.arch);
  bits.push((x.size / 1024 / 1024).toFixed(0) + 'MB');
  const head = x.name + (bits.length ? '（' + bits.join('，') + '）' : '');
  if (!x.trigger) return head + ' → （无触发词）';
  return head + ' → 触发：' + x.trigger + (x.triggerSource === 'info' ? '（官方标注）' : '');
}
