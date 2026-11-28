/**
 * 本地参考库：人物 / 服饰 / 场景 / 道具。
 *
 * 一个子文件夹 = 一个条目，可选的 entry.json 写名字、别名、标签、外观描述、人设、默认服饰；
 * 文件夹里的图片就是参考图，第一张当封面。散在外面的单张图片也算一个条目，名字取文件名
 * （和 dsh-image-studio 的目录约定一致，手工整理素材也友好）。
 *
 * 这里只做文件读写，不碰网络和 World，方便单独跑测试。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

export const CATEGORIES = ['characters', 'outfits', 'scenes', 'props'] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABEL: Record<Category, string> = {
  characters: '人物',
  outfits: '服饰',
  scenes: '场景',
  props: '道具',
};

/** 参考图在提示词里的用法说明：每类只取它能确定的那部分，免得整张图被照抄。 */
export const CATEGORY_ROLE: Record<Category, string> = {
  characters: '只用来确定长相：脸型五官、发型发色、瞳色、体型比例和标志性特征。参考图里的姿势、表情、视角和背景都不要照搬。',
  outfits: '只参考服装设计（款式、颜色、材质、细节），穿在人物身上，随动作自然起褶变形。',
  scenes: '只参考空间、陈设、配色与风格；镜头角度和取景按文字描述重新安排。',
  props: '只参考道具的造型、材质与配色，大小和摆放按画面需要调整。',
};

/** 组合时的优先级：人物最不能走样，其次服饰，再场景，最后道具。 */
export const REF_ORDER: Record<Category, number> = { characters: 0, outfits: 1, scenes: 2, props: 3 };

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const ENTRY_FILE = 'entry.json';
const TRASH = '.trash';

export interface LoraBinding {
  file: string;
  strength?: number;
  trigger?: string;
}

export type ArchLoraMap = Partial<Record<'anima' | 'krea2' | 'moss', LoraBinding>>;

export interface Entry {
  /** 目录名（散图条目是文件名去扩展名），在库内唯一。 */
  id: string;
  category: Category;
  name: string;
  aliases: string[];
  tags: string[];
  /** 外观描述，会进生图提示词。 */
  desc: string;
  /** 人设，只给对话模型看，不发接口。 */
  persona: string;
  /** 神态特点，例如「开心时尾巴会摇」，会进提示词。 */
  expressions: string;
  /** 默认服饰（服饰条目的名字）。 */
  defaultOutfit: string;
  /** 情境 → 服饰名，例如 {"home":"居家针织服"}。 */
  outfitByContext: Record<string, string>;
  /** 按本地架构绑定的角色 LoRA（anima / krea2 / moss）。 */
  loras?: ArchLoraMap;
  /** 封面文件名；空则取第一张图。 */
  cover: string;
  /** 目录里的图片文件名，封面在前。 */
  images: string[];
  /** 条目所在绝对目录；散图条目是它所在的那一级目录。 */
  dir: string;
  /** 散图条目（单个文件，没有 entry.json）。 */
  loose: boolean;
  mtime: number;
}

export interface Library {
  root: string;
  /** 按分类分组，各分类内按名字排序。 */
  byCategory: Record<Category, Entry[]>;
  /** 扫库时遇到的问题，例如 entry.json 不是合法 JSON。 */
  problems: string[];
}

function safeName(raw: string): string {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,，、]/).map((x) => x.trim()).filter(Boolean);
  return [];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function imageFiles(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => IMAGE_EXT.test(n))
    .filter((n) => {
      try {
        return statSync(join(dir, n)).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.localeCompare(b));
}

function parseLorasMap(raw: unknown): ArchLoraMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: ArchLoraMap = {};
  for (const arch of ['anima', 'krea2', 'moss'] as const) {
    const item = (raw as Record<string, unknown>)[arch];
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const file = str(o.file);
    if (!file) continue;
    const binding: LoraBinding = { file };
    if (typeof o.strength === 'number' && Number.isFinite(o.strength)) binding.strength = o.strength;
    if (typeof o.trigger === 'string' && o.trigger.trim()) binding.trigger = o.trigger.trim();
    out[arch] = binding;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseEntryFile(file: string, problems: string[]): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      problems.push(file + ' 里不是 JSON 对象，按没有配置处理');
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    problems.push(file + ' 不是合法 JSON（' + String((e as Error)?.message ?? e) + '），按没有配置处理');
    return {};
  }
}

/** 确保四个分类目录存在。 */
export function ensureLibrary(root: string): void {
  mkdirSync(root, { recursive: true });
  for (const c of CATEGORIES) mkdirSync(join(root, c), { recursive: true });
}

export function scanLibrary(root: string): Library {
  const problems: string[] = [];
  const byCategory = { characters: [], outfits: [], scenes: [], props: [] } as Record<Category, Entry[]>;
  ensureLibrary(root);

  for (const category of CATEGORIES) {
    const base = join(root, category);
    let names: string[] = [];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = join(base, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        const meta = parseEntryFile(join(full, ENTRY_FILE), problems);
        const images = imageFiles(full);
        const cover = str(meta.cover);
        const ordered = cover && images.includes(cover) ? [cover, ...images.filter((i) => i !== cover)] : images;
        byCategory[category].push({
          id: name,
          category,
          name: str(meta.name) || name,
          aliases: strList(meta.aliases),
          tags: strList(meta.tags),
          desc: str(meta.desc),
          persona: str(meta.persona),
          expressions: str(meta.expressions),
          defaultOutfit: str(meta.defaultOutfit),
          outfitByContext: (meta.outfitByContext && typeof meta.outfitByContext === 'object' && !Array.isArray(meta.outfitByContext)
            ? Object.fromEntries(Object.entries(meta.outfitByContext as Record<string, unknown>).map(([k, v]) => [k, str(v)]).filter(([, v]) => v))
            : {}) as Record<string, string>,
          loras: parseLorasMap(meta.loras),
          cover: ordered[0] ?? '',
          images: ordered,
          dir: full,
          loose: false,
          mtime: st.mtimeMs,
        });
        continue;
      }
      if (!IMAGE_EXT.test(name) || !st.isFile()) continue;
      const id = basename(name, extname(name));
      byCategory[category].push({
        id,
        category,
        name: id,
        aliases: [],
        tags: [],
        desc: '',
        persona: '',
        expressions: '',
        defaultOutfit: '',
        outfitByContext: {},
        cover: name,
        images: [name],
        dir: base,
        loose: true,
        mtime: st.mtimeMs,
      });
    }
    byCategory[category].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  return { root, byCategory, problems };
}

/** 库里所有条目，扁平。 */
export function allEntries(lib: Library): Entry[] {
  return CATEGORIES.flatMap((c) => lib.byCategory[c]);
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[\s_\-·・]/g, '');
}

/**
 * 按 id、名字、别名找条目；先精确，再唯一包含匹配。
 * category 缺省时在四类里一起找，允许模型只写「小鱼」不写分类。
 */
export function findEntry(lib: Library, query: string, category?: Category | null): Entry | null {
  const q = norm(String(query ?? ''));
  if (!q) return null;
  const pool = category ? lib.byCategory[category] : allEntries(lib);
  const exact = pool.find((e) => norm(e.id) === q)
    ?? pool.find((e) => norm(e.name) === q);
  if (exact) return exact;
  const byAlias = pool.filter((e) => e.aliases.some((a) => norm(a) === q));
  if (byAlias.length === 1) return byAlias[0]!;
  if (byAlias.length > 1) {
    // 别名撞车（例如「大肥鱼」同时是 八云涟 / 秋装八云涟 / 冬装八云涟 的别名）时，
    // 取名字最短的那个：基础角色名字最短，带装扮的名字更长。
    return [...byAlias].sort((a, b) => [...a.name].length - [...b.name].length)[0]!;
  }
  const partial = pool.filter((e) => norm(e.name).includes(q) || norm(e.id).includes(q) || e.aliases.some((a) => norm(a).includes(q)));
  return partial.length === 1 ? partial[0]! : null;
}

/** 一次解析多个查询，去重且保持顺序；解析不到的返回原名，供回执里提示。 */
export function findEntries(
  lib: Library,
  queries: readonly string[],
  category?: Category | null,
): { found: Entry[]; missing: string[] } {
  const found: Entry[] = [];
  const missing: string[] = [];
  for (const raw of queries) {
    const q = String(raw ?? '').trim();
    if (!q) continue;
    const hit = findEntry(lib, q, category);
    if (!hit) {
      missing.push(q);
      continue;
    }
    if (!found.some((e) => e.id === hit.id && e.category === hit.category)) found.push(hit);
  }
  return { found, missing };
}

/** 条目的参考图绝对路径，封面在前；最多 limit 张。 */
export function entryImages(entry: Entry, limit = 2): string[] {
  return entry.images.slice(0, Math.max(1, limit)).map((n) => join(entry.dir, n));
}

export interface AddInput {
  category: Category;
  name: string;
  desc?: string;
  persona?: string;
  expressions?: string;
  aliases?: string[];
  tags?: string[];
  /** 要复制进条目的本地图片路径。 */
  images?: string[];
  defaultOutfit?: string;
  /** 情境 → 服饰名，例如 { 睡前: '睡衣' }。 */
  outfitByContext?: Record<string, string>;
  /** 按架构绑定的 LoRA。 */
  loras?: ArchLoraMap;
}

/** 新建条目：建目录、复制图片、写 entry.json。返回条目 id。 */
export function addEntry(root: string, input: AddInput, problems: string[] = []): string {
  ensureLibrary(root);
  const base = join(root, input.category);
  const wanted = safeName(input.name) || '未命名';
  let id = wanted;
  let n = 2;
  while (existsSync(join(base, id))) id = wanted + '-' + n++;
  const dir = join(base, id);
  mkdirSync(dir, { recursive: true });

  const images: string[] = [];
  for (const src of input.images ?? []) {
    try {
      if (!existsSync(src) || !IMAGE_EXT.test(src)) {
        problems.push('跳过不是图片的文件：' + src);
        continue;
      }
      const st = statSync(src);
      if (!st.isFile()) continue;
      const target = join(dir, basename(src));
      if (existsSync(target)) {
        problems.push('同名文件已存在，跳过：' + basename(src));
        continue;
      }
      copyFileSync(src, target);
      images.push(basename(src));
    } catch (e) {
      problems.push('复制失败：' + src + '（' + String((e as Error)?.message ?? e) + '）');
    }
  }

  writeEntryFile(dir, {
    name: input.name.trim() || id,
    aliases: input.aliases ?? [],
    tags: input.tags ?? [],
    desc: input.desc ?? '',
    persona: input.persona ?? '',
    expressions: input.expressions ?? '',
    defaultOutfit: input.defaultOutfit ?? '',
    outfitByContext: input.outfitByContext ?? {},
    ...(parseLorasMap(input.loras) ? { loras: parseLorasMap(input.loras) } : {}),
    cover: images[0] ?? '',
  });
  return id;
}

export function writeEntryFile(dir: string, meta: Record<string, unknown>): void {
  writeFileSync(join(dir, 'entry.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

/** 把 entry.json 里的 outfitByContext 归一成 { 情境: 服饰名 }；脏数据丢弃。 */
export function parseOutfitByContext(raw: unknown): Record<string, string> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>)
        .map(([k, v]) => [String(k).trim(), String(v ?? '').trim()] as const)
        .filter(([k, v]) => k && v),
    );
  }
  // 也接受 "睡前=睡衣, 刚睡醒=睡衣" 这种文本写法。
  const text = String(raw ?? '').trim();
  if (!text) return {};
  const out: Record<string, string> = {};
  for (const part of text.split(/[,，;；\n]/)) {
    const m = /^(.+?)\s*(?:=|→|：|:|->)\s*(.+)$/.exec(part.trim());
    if (m) out[m[1]!.trim()] = m[2]!.trim();
  }
  return out;
}

/** outfitByContext → 一行文本，给工具输出和面板回显用。 */
export function formatOutfitByContext(map: Record<string, string>): string {
  return Object.entries(map ?? {}).map(([k, v]) => k + '→' + v).join('；');
}

export type EntryPatch = Partial<Omit<AddInput, 'category' | 'images'>> & { cover?: string };

/** 改条目：只改给到的字段，其余保持。散图条目会先升级成文件夹。 */
export function updateEntry(root: string, id: string, category: Category, patch: EntryPatch): Entry | null {
  const lib = scanLibrary(root);
  const entry = lib.byCategory[category].find((e) => e.id === id);
  if (!entry) return null;

  let dir = entry.dir;
  if (entry.loose) {
    // 散图升级：建同名目录，把图挪进去。
    const target = join(root, category, entry.id);
    mkdirSync(target, { recursive: true });
    const src = join(entry.dir, entry.images[0]!);
    const dst = join(target, entry.images[0]!);
    if (existsSync(src)) renameSync(src, dst);
    dir = target;
  }

  const meta = parseEntryFile(join(dir, ENTRY_FILE), []);
  const next: Record<string, unknown> = {
    name: patch.name !== undefined ? patch.name.trim() || entry.name : (str(meta.name) || entry.name),
    aliases: patch.aliases ?? strList(meta.aliases),
    tags: patch.tags ?? strList(meta.tags),
    desc: patch.desc ?? str(meta.desc),
    persona: patch.persona ?? str(meta.persona),
    expressions: patch.expressions ?? str(meta.expressions),
    defaultOutfit: patch.defaultOutfit ?? str(meta.defaultOutfit),
    outfitByContext: patch.outfitByContext !== undefined
      ? parseOutfitByContext(patch.outfitByContext)
      : parseOutfitByContext(meta.outfitByContext),
    ...(patch.loras !== undefined
      ? (parseLorasMap(patch.loras) ? { loras: parseLorasMap(patch.loras) } : {})
      : (parseLorasMap(meta.loras) ? { loras: parseLorasMap(meta.loras) } : {})),
    cover: patch.cover ?? str(meta.cover) ?? '',
  };
  writeEntryFile(dir, next);
  return scanLibrary(root).byCategory[category].find((e) => e.id === entry.id) ?? null;
}

/** 删条目：挪进 .trash，不做硬删除。返回挪到哪。 */
export function removeEntry(root: string, id: string, category: Category): string | null {
  const lib = scanLibrary(root);
  const entry = lib.byCategory[category].find((e) => e.id === id);
  if (!entry) return null;
  const trash = join(root, TRASH);
  mkdirSync(trash, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = join(trash, stamp + '-' + category + '-' + id);
  if (entry.loose) {
    const src = join(entry.dir, entry.images[0]!);
    renameSync(src, target + extname(entry.images[0]!));
    return target + extname(entry.images[0]!);
  }
  renameSync(entry.dir, target);
  return target;
}

/** 往已有条目里再加图片（工作室页面上传用）。散图条目自动升级成文件夹。返回文件名。 */
export function addImageToEntry(root: string, category: Category, id: string, src: string): string | null {
  const lib = scanLibrary(root);
  let entry = lib.byCategory[category].find((e) => e.id === id);
  if (!entry) return null;
  if (entry.loose) {
    entry = updateEntry(root, id, category, {}) ?? undefined;
    if (!entry || entry.loose) return null;
  }
  if (!existsSync(src) || !IMAGE_EXT.test(src)) return null;
  const file = basename(src);
  const target = join(entry.dir, file);
  if (existsSync(target)) return file;
  copyFileSync(src, target);
  if (!entry.cover) {
    const meta = parseEntryFile(join(entry.dir, ENTRY_FILE), []);
    writeEntryFile(entry.dir, { ...meta, cover: file });
  }
  return file;
}

/** 从条目里移除单张图片（如删除的是封面，自动把剩余第一张设为封面）。 */
export function removeImageFromEntry(root: string, category: Category, id: string, filename: string): boolean {
  const lib = scanLibrary(root);
  const entry = lib.byCategory[category].find((e) => e.id === id);
  if (!entry || entry.loose) return false;
  const safeFile = basename(String(filename ?? '').trim());
  if (!safeFile || !entry.images.includes(safeFile)) return false;
  const target = join(entry.dir, safeFile);
  if (!existsSync(target)) return false;
  unlinkSync(target);
  if (entry.cover === safeFile) {
    const remaining = imageFiles(entry.dir);
    const meta = parseEntryFile(join(entry.dir, ENTRY_FILE), []);
    writeEntryFile(entry.dir, { ...meta, cover: remaining[0] ?? '' });
  }
  return true;
}

/** 库目录文本，进系统提示：让模型知道库里有什么，别去猜名字。 */
/** 库清单的详细程度；alias 是默认档，名字 + 别名，够她挑条目又不占上下文。 */
export type CatalogDetail = 'full' | 'alias' | 'name';

export function catalogText(lib: Library, maxPerCategory = 30, detail: CatalogDetail = 'alias'): string {
  const lines: string[] = [];
  for (const category of CATEGORIES) {
    const entries = lib.byCategory[category];
    if (!entries.length) continue;
    // 手工条目优先，图库批量导入的（tags 带「图库」）排后面，免得把列表挤满
    const ordered = [...entries].sort((a, b) => Number(a.tags.includes('图库')) - Number(b.tags.includes('图库')));
    const shown = ordered.slice(0, maxPerCategory).map((e) => {
      // name 档：只给名字，细节让她用 imggen_library get 现查。
      if (detail === 'name') return e.images.length ? e.name : e.name + '（无参考图）';
      const bits: string[] = [];
      if (e.aliases.length) bits.push((detail === 'full' ? '别名 ' : '') + e.aliases.join('/'));
      if (detail === 'full') {
        if (e.tags.length) bits.push('标签 ' + e.tags.join('、'));
        if (e.category === 'characters' && e.expressions) bits.push('神态 ' + e.expressions);
      }
      if (e.category === 'characters' && e.defaultOutfit) bits.push('默认服饰 ' + e.defaultOutfit);
      if (e.category === 'characters' && Object.keys(e.outfitByContext).length) {
        bits.push('情境穿搭 ' + formatOutfitByContext(e.outfitByContext));
      }
      if (!e.images.length) bits.push('无参考图');
      return bits.length ? e.name + '（' + bits.join('；') + '）' : e.name;
    });
    const more = entries.length > shown.length ? '，另有 ' + (entries.length - shown.length) + ' 个' : '';
    lines.push('- ' + CATEGORY_LABEL[category] + '：' + shown.join('、') + more);
  }
  return lines.length ? lines.join('\n') : '- （参考库还是空的）';
}
