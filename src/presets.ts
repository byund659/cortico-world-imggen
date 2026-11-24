/**
 * 关键词词表：情境 / 神态 / 动作 / 镜头 / 光线。
 *
 * 为什么不把这些直接写进参考图：参考图会把姿势和表情一起带进去，出来每张都一个样。
 * 所以神态、动作、取景交给文字决定，模型只填关键词名字，这里再展开成具体描写。
 * 词表存在 <数据目录>/imggen-presets.json，第一次运行时写入下面这套默认值。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const PRESET_GROUPS = ['situations', 'expressions', 'poses', 'shots', 'lights'] as const;
export type PresetGroup = (typeof PRESET_GROUPS)[number];

export const GROUP_LABEL: Record<PresetGroup, string> = {
  situations: '情境',
  expressions: '神态',
  poses: '动作',
  shots: '镜头',
  lights: '光线',
};

export interface Preset {
  id: string;
  name: string;
  /** 展开后的描写。情境不用它，用下面的 desc。 */
  text?: string;
  /** 情境专用：默认场景（场景条目的名字）。 */
  scene?: string;
  /** 情境专用：默认服饰（服饰条目的名字）。 */
  outfit?: string;
  /** 情境专用：默认光线（光线关键词的名字）。 */
  light?: string;
  /** 情境专用：氛围描写。 */
  desc?: string;
  aliases?: string[];
}

export type Presets = Record<PresetGroup, Preset[]>;

export function defaultPresets(): Presets {
  return {
    situations: [
      { id: 'home', name: '在家休息', scene: '卧室', outfit: '居家针织服', light: '午后暖阳', desc: '放松慵懒的居家氛围，周围有生活感的小物件', aliases: ['宅家', '休息'] },
      { id: 'sleep', name: '睡前', scene: '卧室', outfit: '睡衣', light: '夜晚台灯', desc: '刚洗漱完的安静时刻，被子和枕头柔软蓬松', aliases: ['准备睡觉'] },
      { id: 'wake', name: '刚睡醒', scene: '卧室', outfit: '睡衣', light: '清晨柔光', desc: '头发有点乱，眼神还带着睡意的迷糊感', aliases: ['起床'] },
      { id: 'work', name: '工作学习', scene: '书房', outfit: '通勤衬衫', light: '室内白光', desc: '桌面上摊着书和笔记，专注安静的氛围', aliases: ['学习', '写东西'] },
      { id: 'outing', name: '外出', scene: '街道', outfit: '外出外套', light: '阴天柔光', desc: '街上有行人和店铺，日常城市的空气感', aliases: ['出门', '逛街'] },
      { id: 'cooking', name: '做饭', scene: '厨房', outfit: '围裙', light: '午后暖阳', desc: '台面上有食材和锅具，带点烟火气', aliases: ['下厨'] },
      { id: 'rain', name: '雨天窗边', scene: '窗边', outfit: '居家针织服', light: '阴天柔光', desc: '窗外细雨，玻璃上有水痕，室内安静', aliases: ['下雨'] },
      { id: 'night', name: '深夜', scene: '卧室', outfit: '居家针织服', light: '霓虹夜色', desc: '屋里只留一点微光，安静而私密的氛围', aliases: ['半夜'] },
    ],
    expressions: [
      { id: 'happy', name: '开心', text: '眼睛弯成月牙，嘴角明显上扬，整张脸都亮起来' },
      { id: 'shy', name: '害羞', text: '脸颊泛红，眼神躲闪、微微低头，嘴角含着不好意思的笑' },
      { id: 'sleepy', name: '困倦', text: '眼皮半垂，眼角带一点湿意，嘴巴微张像要打哈欠' },
      { id: 'wronged', name: '委屈', text: '眉头轻轻皱起，下唇微抿，眼眶有点泛红' },
      { id: 'proud', name: '得意', text: '下巴微抬，眼睛半眯，嘴角挑起一点自满的弧度' },
      { id: 'surprised', name: '惊讶', text: '眼睛睁大，眉毛抬高，嘴巴微微张开' },
      { id: 'calm', name: '平静', text: '表情放松，眼神柔和，嘴角几乎没有弧度' },
      { id: 'angry', name: '生气', text: '眉心收紧，嘴唇抿成一条线，脸颊鼓起' },
      { id: 'puzzled', name: '疑惑', text: '头微微歪着，一只眉毛挑起，眼神带着不解' },
    ],
    poses: [
      { id: 'hug-knees', name: '抱膝坐', text: '抱着膝盖坐在那里，身体微微蜷起' },
      { id: 'lying', name: '趴着', text: '趴在床上或桌上，小腿翘起来轻轻晃' },
      { id: 'chin', name: '托腮', text: '单手托着腮，手肘撑在桌面上' },
      { id: 'stretch', name: '伸懒腰', text: '双手举过头顶伸了个懒腰，身体拉长' },
      { id: 'look-back', name: '回头', text: '侧过身站着，回头看向镜头' },
      { id: 'sit-floor', name: '坐在地上', text: '随意地坐在地上，双腿自然收在一侧' },
      { id: 'sprawl', name: '躺平', text: '整个人摊平躺着，四肢放松地摊开' },
      { id: 'peace', name: '比耶', text: '抬手在脸旁比了个剪刀手' },
    ],
    shots: [
      { id: 'selfie', name: '自拍', text: '手机自拍视角：人物一只手臂伸向镜头举着手机（手机在画面外），轻微俯拍' },
      { id: 'closeup', name: '近景', text: '近景，胸部以上，背景轻微虚化' },
      { id: 'half', name: '半身', text: '半身构图，腰部以上，能看清衣服和手部动作' },
      { id: 'full', name: '全身', text: '全身构图，从头到脚完整入画，留一点环境' },
      { id: 'high', name: '俯视', text: '明显的俯视角度，从上往下看，能看到地面或床面' },
      { id: 'pov', name: '第一人称', text: '第一人称视角，像是从对面看过去，人物正对着镜头' },
      { id: 'profile', name: '侧脸特写', text: '侧脸特写，只拍半边脸和肩线，背景大面积留白' },
    ],
    lights: [
      { id: 'afternoon', name: '午后暖阳', text: '午后温暖的阳光从窗户斜照进来，有柔和的光斑，整体暖色调' },
      { id: 'lamp', name: '夜晚台灯', text: '只有一盏台灯的暖黄光，四周暗下去，阴影柔和' },
      { id: 'dusk', name: '黄昏逆光', text: '黄昏的逆光把轮廓勾出一圈金边，画面偏橙紫' },
      { id: 'morning', name: '清晨柔光', text: '清晨的冷调柔光，空气干净通透，阴影很淡' },
      { id: 'overcast', name: '阴天柔光', text: '阴天的漫射光，没有硬阴影，颜色偏灰调' },
      { id: 'neon', name: '霓虹夜色', text: '夜晚的霓虹灯色，青蓝与品红交错的冷暖对比' },
      { id: 'indoor', name: '室内白光', text: '室内均匀的白光，明亮但不刺眼' },
      { id: 'candle', name: '烛光', text: '烛火般的低色温光源，画面偏暗、暖得很集中' },
    ],
  };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function normalizeGroup(raw: unknown, fallback: Preset[]): Preset[] {
  if (!Array.isArray(raw)) return fallback;
  const out: Preset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const name = str(r.name);
    if (!name) continue;
    out.push({
      id: str(r.id) || name,
      name,
      text: str(r.text),
      scene: str(r.scene),
      outfit: str(r.outfit),
      light: str(r.light),
      desc: str(r.desc),
      aliases: Array.isArray(r.aliases) ? r.aliases.map((a) => String(a).trim()).filter(Boolean) : [],
    });
  }
  return out.length ? out : fallback;
}

/** 读词表；文件不存在就写一份默认值，坏了就用默认值并记一条问题。 */
export function loadPresets(file: string): { presets: Presets; problems: string[] } {
  const problems: string[] = [];
  const fallback = defaultPresets();
  if (!existsSync(file)) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(fallback, null, 2) + '\n', 'utf8');
    } catch (e) {
      problems.push('写不了默认词表：' + String((e as Error)?.message ?? e));
    }
    return { presets: fallback, problems };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const out = { ...fallback } as Presets;
    for (const g of PRESET_GROUPS) out[g] = normalizeGroup(parsed?.[g], fallback[g]);
    return { presets: out, problems };
  } catch (e) {
    problems.push(file + ' 不是合法 JSON（' + String((e as Error)?.message ?? e) + '），先用默认词表');
    return { presets: fallback, problems };
  }
}

export function savePresets(file: string, presets: Presets): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(presets, null, 2) + '\n', 'utf8');
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[\s_\-·・]/g, '');
}

/** 按名字、id、别名找一个词；找不到返回 null（调用方会把它当原样描写用）。 */
export function findPreset(list: readonly Preset[], query: string): Preset | null {
  const q = norm(query);
  if (!q) return null;
  return list.find((p) => norm(p.name) === q)
    ?? list.find((p) => norm(p.id) === q)
    ?? list.find((p) => (p.aliases ?? []).some((a) => norm(a) === q))
    ?? null;
}

/** 词表清单文本，进系统提示：模型据此挑词，而不是自己编。 */
export function keywordText(presets: Presets): string {
  const names = (g: PresetGroup): string => presets[g].map((p) => p.name).join('、');
  return [
    '- 情境 situation：' + names('situations'),
    '- 神态 expression：' + names('expressions'),
    '- 动作 pose：' + names('poses'),
    '- 镜头 shot：' + names('shots'),
    '- 光线 light：' + names('lights') + '（不填就用情境的默认光线）',
  ].join('\n');
}
