/**
 * 把「画面描述 + 关键词 + 库条目」拼成最终提示词，并排好参考图顺序。
 *
 * 参考图不是甩给接口就完事：每张都要说明「这张是什么、只取哪部分」，否则模型会连姿势、
 * 表情、背景一起照抄，同一套参考图出来的每张都是一个模子。所以默认写死「只还原长相和服装设计，
 * 构图姿势表情一律按文字重新安排」。
 */
import { CATEGORY_ROLE, REF_ORDER, entryImages, type Category, type Entry } from './library.ts';
import { findPreset, type Preset, type Presets } from './presets.ts';

export interface ComposeInput {
  prompt: string;
  situation?: string;
  expression?: string;
  pose?: string;
  shot?: string;
  light?: string;
  characters?: Entry[];
  outfits?: Entry[];
  scenes?: Entry[];
  props?: Entry[];
  presets: Presets;
  maxRefs: number;
  /** 参考图只当设定用（默认 true）；关掉就退回「尽量贴近参考图」。 */
  redraw?: boolean;
}

export interface RefPlan {
  path: string;
  category: Category;
  entryId: string;
  name: string;
  /** 提示词里那句「图 N：…」。 */
  note: string;
}

export interface ComposeResult {
  prompt: string;
  refs: RefPlan[];
  /** 实际用上的关键词，给回执用。 */
  usedKeywords: Array<{ group: string; value: string }>;
  /** 库与词表里没找到、只能原样当描写用的名字。 */
  missing: string[];
  /** 没带参考图的条目名字。 */
  noImage: string[];
  /** 自动搭配出来的服饰说明。 */
  outfitNote: string;
}

function roleFor(entry: Entry): string {
  return CATEGORY_ROLE[entry.category];
}

function keywordOf(group: keyof Presets, query: string | undefined, presets: Presets): { preset: Preset | null; raw: string } {
  const raw = String(query ?? '').trim();
  if (!raw) return { preset: null, raw: '' };
  return { preset: findPreset(presets[group], raw), raw };
}

/** 情境 → 服饰的搭配顺序：人物情境穿搭 > 情境默认 > 场景默认 > 人物默认。 */
function resolveOutfit(
  input: ComposeInput,
  situation: Preset | null,
  explicit: Entry[],
  missing: string[],
): { entries: Entry[]; note: string } {
  if (explicit.length) return { entries: explicit, note: '' };
  const character = input.characters?.[0];
  const scene = input.scenes?.[0];
  const pool = [...(input.outfits ?? [])];
  const pick = (name: string | undefined, why: string): { entries: Entry[]; note: string } | null => {
    const q = String(name ?? '').trim();
    if (!q) return null;
    const hit = pool.find((o) => o.name === q || o.id === q || o.aliases.includes(q));
    if (hit) return { entries: [hit], note: '服饰按' + why + '选了「' + hit.name + '」' };
    return { entries: [], note: '服饰「' + q + '」（' + why + '）' };
  };
  if (character && situation) {
    const byCtx = character.outfitByContext[situation.id] ?? character.outfitByContext[situation.name];
    const hit = pick(byCtx, '人物的情境穿搭');
    if (hit) return hit;
  }
  const bySituation = pick(situation?.outfit, '情境默认');
  if (bySituation) return bySituation;
  const byScene = pick(scene?.defaultOutfit, '场景默认');
  if (byScene) return byScene;
  if (character) {
    const byChar = pick(character.defaultOutfit, '人物默认');
    if (byChar) return byChar;
  }
  if (missing.length) return { entries: [], note: '' };
  return { entries: [], note: '' };
}

export function compose(input: ComposeInput): ComposeResult {
  const presets = input.presets;
  const missing: string[] = [];
  const usedKeywords: Array<{ group: string; value: string }> = [];

  const sit = keywordOf('situations', input.situation, presets);
  if (input.situation && !sit.preset) missing.push('情境「' + sit.raw + '」');
  const expr = keywordOf('expressions', input.expression, presets);
  if (input.expression && !expr.preset) missing.push('神态「' + expr.raw + '」');
  const pose = keywordOf('poses', input.pose, presets);
  if (input.pose && !pose.preset) missing.push('动作「' + pose.raw + '」');
  const shot = keywordOf('shots', input.shot, presets);
  if (input.shot && !shot.preset) missing.push('镜头「' + shot.raw + '」');
  const light = keywordOf('lights', input.light, presets);
  if (input.light && !light.preset) missing.push('光线「' + light.raw + '」');

  const outfitPick = resolveOutfit(input, sit.preset, input.outfits ?? [], missing);
  const outfits = outfitPick.entries;

  // ── 参考图排序：人物 > 服饰 > 场景 > 道具，每类各取封面，总数不超过上限 ──
  const candidates: Entry[] = [
    ...(input.characters ?? []),
    ...outfits,
    ...(input.scenes ?? []),
    ...(input.props ?? []),
  ]
    .filter((e) => e.images.length > 0)
    .sort((a, b) => REF_ORDER[a.category] - REF_ORDER[b.category]);

  const noImage = [
    ...(input.characters ?? []),
    ...outfits,
    ...(input.scenes ?? []),
    ...(input.props ?? []),
  ]
    .filter((e) => e.images.length === 0)
    .map((e) => e.name);

  const refs: RefPlan[] = [];
  const cap = Math.max(0, input.maxRefs);
  for (const entry of candidates) {
    if (refs.length >= cap) break;
    const path = entryImages(entry, 1)[0];
    if (!path) continue;
    refs.push({
      path,
      category: entry.category,
      entryId: entry.id,
      name: entry.name,
      note: '图' + (refs.length + 1) + '：' + CATEGORY_LABEL_FOR_NOTE[entry.category] + '「' + entry.name + '」——' + roleFor(entry),
    });
  }

  const lines: string[] = [];
  lines.push('【画面】' + input.prompt.trim());

  if (sit.preset) {
    usedKeywords.push({ group: '情境', value: sit.preset.name });
    lines.push('【情境】' + sit.preset.name + (sit.preset.desc ? '：' + sit.preset.desc : ''));
  } else if (sit.raw) {
    lines.push('【情境】' + sit.raw);
  }

  if (expr.preset) {
    usedKeywords.push({ group: '神态', value: expr.preset.name });
    lines.push('【神态】' + (expr.preset.text || expr.preset.name));
  } else if (expr.raw) {
    lines.push('【神态】' + expr.raw);
  }

  if (pose.preset) {
    usedKeywords.push({ group: '动作', value: pose.preset.name });
    lines.push('【动作】' + (pose.preset.text || pose.preset.name));
  } else if (pose.raw) {
    lines.push('【动作】' + pose.raw);
  }

  if (shot.preset) {
    usedKeywords.push({ group: '镜头', value: shot.preset.name });
    lines.push('【镜头】' + (shot.preset.text || shot.preset.name));
  } else if (shot.raw) {
    lines.push('【镜头】' + shot.raw);
  }

  const lightPreset = light.preset ?? (sit.preset?.light ? findPreset(presets.lights, sit.preset.light) : null);
  if (lightPreset) {
    usedKeywords.push({ group: '光线', value: lightPreset.name });
    lines.push('【光线氛围】' + (lightPreset.text || lightPreset.name));
  } else if (light.raw) {
    lines.push('【光线氛围】' + light.raw);
  }

  const traits = (input.characters ?? [])
    .filter((c) => c.expressions)
    .map((c) => c.name + '：' + c.expressions);
  if (traits.length) lines.push('【人物神态特点】' + traits.join('；'));

  const look = [
    ...(input.characters ?? []).filter((c) => c.desc).map((c) => c.name + '——' + c.desc),
    ...outfits.filter((o) => o.desc).map((o) => o.name + '——' + o.desc),
    ...(input.scenes ?? []).filter((s) => s.desc).map((s) => s.name + '——' + s.desc),
    ...(input.props ?? []).filter((p) => p.desc).map((p) => p.name + '——' + p.desc),
  ];
  if (look.length) lines.push('【外观设定】' + look.join('；'));

  const outfitLine = [
    outfits.length ? '服饰：' + outfits.map((o) => o.name).join('、') : '',
    outfitPick.entries.length ? '' : outfitPick.note,
  ].filter(Boolean).join('；');
  if (outfitLine) lines.push('【搭配】' + outfitLine);

  if (refs.length) {
    lines.push('');
    lines.push('【参考图说明（按上传顺序编号）】');
    for (const r of refs) lines.push(r.note);
    lines.push('');
    lines.push(
      input.redraw === false
        ? '要求：尽量贴近参考图的长相、服装和氛围，同时按上面的文字组织画面。'
        : '要求：画一张全新的画面。人物的长相、服装设计、场景风格按参考图，但构图、视角、景别、姿势、动作、表情'
          + '一律按上面的文字重新安排，不要沿用任何一张参考图里的站姿、坐姿、表情或取景。',
    );
  }

  return {
    prompt: lines.join('\n'),
    refs,
    usedKeywords,
    missing,
    noImage,
    outfitNote: outfitPick.note,
  };
}

const CATEGORY_LABEL_FOR_NOTE: Record<Category, string> = {
  characters: '人物',
  outfits: '服饰',
  scenes: '场景',
  props: '道具',
};
