/**
 * Krea 2 自然语言提示词导演：
 * - 当桌宠给 Krea 2 传来的提示词过短或仍是旧式英文 tag 堆时，按 Krea 2（Qwen3-VL）
 *   自然语言框架自动补全镜头焦段、光线方向、材质细节、构图留白与防畸变成对禁令。
 * - 支持四档模式：
 *   - auto（默认）：配置了兼容 OpenAI 的导演接口与密钥时优先 AI 润色，否则自动走纯本地零延迟增强；
 *   - local：仅走纯本地规则增强；
 *   - llm：优先走 AI 导演（失败时安全兜底本地增强）；
 *   - off：关闭，原样透传。
 */

export type DirectorMode = 'auto' | 'local' | 'llm' | 'off';

export interface CharacterPromptDetail {
  name: string;
  desc?: string;
  trigger?: string;
}

export interface DirectorInput {
  prompt: string;
  arch: 'krea2' | 'anima' | 'moss';
  mode?: DirectorMode;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  characters?: string[];
  characterDetails?: CharacterPromptDetail[];
  situation?: string;
  fetchImpl?: typeof fetch;
}

export interface DirectorResult {
  prompt: string;
  negative?: string;
  modeUsed: 'none' | 'local' | 'llm';
  note: string;
}

interface ScenePreset {
  test: RegExp;
  zhDetail: string;
}

const SCENE_PRESETS: ScenePreset[] = [
  {
    test: /做饭|炒菜|厨房|下厨|煮|煎|蛋|汤|菜|kitchen|cook|frying|apron/i,
    zhDetail: '场景设在温暖整洁的居家厨房中，木质台面上放着新鲜食材与瓷碗，锅里热气轻轻升起；她穿着合身居家服并系着织纹细腻的围裙，侧窗洒入柔和自然日光，勾勒出发丝与肩线轮廓',
  },
  {
    test: /游戏|电脑|手柄|键盘|电竞|屏幕|书桌|打字|game|gaming|controller|desk|monitor/i,
    zhDetail: '场景设在温馨的书桌前，显示器散发出柔和微光，桌面摆着水杯与耳机，她微倾身体拿着无线手柄或轻搭键盘，细软衣物褶皱与发丝在屏幕光和窗边暖阳的交织下层次分明',
  },
  {
    test: /逛街|买菜|菜场|街|奶茶|出门|散步|商店|shop|street|milk tea|outing|walk/i,
    zhDetail: '场景设在明朗清爽的街头步道或市集小巷旁，她穿戴清爽日常外出服并拎着纸袋或冰饮，斑驳树影与午后斜阳落在发梢和裙摆上，远处店招与绿植柔和虚化',
  },
  {
    test: /睡|床|枕头|晚安|早安|醒|卧室|睡衣|bed|sleep|pajama|nightgown|bedroom|morning|goodnight/i,
    zhDetail: '场景设在安静温柔的卧室床边，她穿着柔软透气的棉质或蕾丝睡衣，被褥与抱枕质感蓬松细腻，床头暖黄台灯或晨光透窗洒下柔光，背景呈温暖柔和的虚化光斑',
  },
  {
    test: /海|夕阳|黄昏|日落|夜景|阳台|纪念|sunset|twilight|balcony|beach|night/i,
    zhDetail: '场景设在开阔通透的黄昏窗台或海边步道，暖金色斜阳穿过半透明薄纱与漂浮微尘，在发丝、瞳孔和配饰上留下晶莹透亮的高光，远景天空与灯火化为细腻景深虚化',
  },
];

const ANTI_DISTORTION_ZH = '采用50mm标准镜头平视自然构图，人物略微偏心站位并在画面上方留出舒展留白。禁止出现广角鱼眼畸变、多余手指、画面裁切怪异或杂乱文字水印，保持人物五官通透精致、衣物材质纹理清晰与自然柔和的光影层次。';

function hasRichStructure(text: string): boolean {
  if (text.length < 160) return false;
  const hasLens = /50mm|standard lens|标准镜头|cinema lens/i.test(text);
  const hasLight = /light|sunlight|rim light|光|光线|逆光|日照|台灯/i.test(text);
  const hasAnti = /do not|avoid|禁止|不要出现|lens distortion|畸变/i.test(text);
  return (hasLens && hasLight) || (hasLight && hasAnti);
}

function isMostlyEnglishTags(text: string): boolean {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const commas = (text.match(/,/g) ?? []).length;
  return cjk <= 4 && commas >= 3;
}

const MOSS_DEFAULT_NEG = 'lowres, bad anatomy, bad hands, extra fingers, fused limbs, blurry, garbled text, watermark, signature, trait bleeding';

function enhanceMossLocally(input: DirectorInput): DirectorResult {
  const raw = String(input.prompt ?? '').trim();
  const details = input.characterDetails ?? [];
  const names = details.length ? details.map((d) => d.name) : (input.characters ?? []);
  const multi = names.length >= 2 || details.length >= 2;

  if (!multi) {
    // 单人或纯场景：保留原长段，补齐触发词与清晰质感说明（不截断）
    const triggers = details.map((d) => d.trigger).filter((x): x is string => !!x);
    const prefix = triggers.length ? triggers.join(', ') + ', ' : '';
    const hasPrefix = triggers.some((t) => raw.toLowerCase().includes(t.toLowerCase()));
    const out = (hasPrefix ? raw : prefix + raw).trim();
    return {
      prompt: out,
      negative: MOSS_DEFAULT_NEG,
      modeUsed: 'local',
      note: 'MOSS 本地导演：保留自然语言并补全负面约束',
    };
  }

  // 多人同框：按 prompt-craft 原则做左右空间分栏 + 特征防火墙 + 四手动作安排
  const zones = details.length === 2
    ? ['On camera left, occupying two fifths of the frame width', 'On camera right, occupying two fifths of the frame width']
    : ['On the left side of the frame', 'In the center of the frame', 'On the right side of the frame'];

  const allDescText = details.map((d) => (d.desc ?? '') + ' ' + (d.trigger ?? '')).join(' ').toLowerCase();
  const hasCat = /cat\s*ear|猫耳|geminicat/.test(allDescText);
  const hasWhale = /whale\s*fin|鲸鱼|deepseekchan|xiaolian/.test(allDescText);

  const charBlocks = details.map((d, idx) => {
    const zone = zones[idx] ?? `Position ${idx + 1}`;
    const selfText = ((d.desc ?? '') + ' ' + (d.trigger ?? '')).toLowerCase();
    const exclusions: string[] = [];
    if (hasCat && !/cat\s*ear|猫耳|geminicat/.test(selfText)) exclusions.push('without cat ears');
    if (hasWhale && !/whale\s*fin|鲸鱼|deepseekchan|xiaolian/.test(selfText)) exclusions.push('without whale fins');
    const exStr = exclusions.length ? `, ${exclusions.join(', ')}` : '';
    const trig = d.trigger ? `${d.trigger}, ` : '';
    const desc = d.desc ? `${d.desc}` : d.name;
    return `${zone}, ${trig}${desc}${exStr}.`;
  });

  const out = [
    raw,
    ...charBlocks,
    'Keep each character strictly in their own spatial zone with clear separate hands and clean crisp details.',
  ].join(' ');

  return {
    prompt: out,
    negative: MOSS_DEFAULT_NEG,
    modeUsed: 'local',
    note: `MOSS 多人导演：已为 ${names.length} 位角色注入空间分栏与特征防火墙`,
  };
}

const MOSS_DIRECTOR_SYSTEM_PROMPT = `你是 MOSS-Image（Qwen3.5-9B 文本编码器）的专业多模态提示词导演。
你的任务是把用户的简短想法扩写成 MOSS-Image 最擅长的丰富自然语言（英文为主，若有需要写入画面的汉字/春联/招牌请用英文双引号原样保留中文字符，例如 reading "八云家"）。

必须严格遵守：
1. 保留所有角色触发词（如 DeepseekChan、geminicat、@softglow_anime 等）。
2. 多人同框时必须执行「空间分栏 + 四手清点 + 特征防火墙」：明确写出谁在画面左侧（On camera left）、谁在右侧（On camera right），写清每个人两只手分别在做什么，并加上排他性声明（如没有猫耳 without cat ears / 没有鲸鱼耳鳍 without whale fins）防止串特征。
3. 不限制 300 字上限，可写 2~4 段结构清晰的画面描述（环境光影、机位、人物站位、动作细节、色调收尾）。
4. 只输出最终提示词正文，不加任何解释或 Markdown 标题。`;

export function enhanceLocally(input: DirectorInput): DirectorResult {
  const raw = String(input.prompt ?? '').trim();
  if (!raw || input.mode === 'off') {
    return { prompt: raw, modeUsed: 'none', note: '' };
  }
  if (input.arch === 'moss') return enhanceMossLocally(input);
  if (input.arch !== 'krea2') {
    return { prompt: raw, modeUsed: 'none', note: '' };
  }

  // 如果桌宠已经写出结构完整的长稿，仅温和补齐防畸变镜头，不破坏原句。
  if (hasRichStructure(raw)) {
    if (/50mm|standard lens|标准镜头|cinema lens/i.test(raw)) {
      return { prompt: raw, modeUsed: 'none', note: '' };
    }
    const suffix = /[\u4e00-\u9fff]/.test(raw)
      ? ' 使用50mm标准镜头自然透视，避免广角鱼眼畸变，保持画面清晰精致。'
      : ' Shot on a 50mm standard lens with natural perspective; do not introduce wide-angle or fisheye distortion.';
    return {
      prompt: raw + suffix,
      modeUsed: 'local',
      note: '本地导演微调：补充 50mm 标准焦段防畸变约束',
    };
  }

  const parts: string[] = [];
  const charHint = input.characters?.length ? `主角为${input.characters.join('与')}，` : '';
  const sitHint = input.situation ? `（情境：${input.situation}）` : '';

  if (isMostlyEnglishTags(raw)) {
    parts.push(`这是一张精致细腻的日系轻厚涂二次元插画，保留核心元素与触发设定：${raw}。`);
  } else {
    const cleaned = raw.replace(/[，。；,;\s]+$/, '');
    parts.push(`这是一张精致细腻的日系清透日常插画，${charHint}${cleaned}${sitHint}。`);
  }

  const sceneHit = SCENE_PRESETS.find((s) => s.test.test(raw + ' ' + (input.situation ?? '')));
  if (sceneHit) {
    parts.push(sceneHit.zhDetail + '。');
  } else {
    parts.push('衣物纹理、发丝高光与身边小物件刻画细腻，柔和的自然光线斜照在人物肩头与面部，背景呈现出舒适干净的景深虚化。');
  }

  parts.push(ANTI_DISTORTION_ZH);

  return {
    prompt: parts.join(''),
    modeUsed: 'local',
    note: 'Krea2 本地导演：已自动补全自然语言场景、光线与 50mm 防畸变约束',
  };
}

const DIRECTOR_SYSTEM_PROMPT = `你是 Krea 2（Qwen3-VL 文本编码器）的专业二次元生图提示词导演。
你的任务是把桌宠发来的简短画面想法或零散标签，改写成一段高质量、可直接送入 Krea 2 的流畅自然语言提示词（优先使用流畅细腻的中文自然语言；若原输入全为英文则可用自然流畅的英文长段）。

必须严格遵守：
1. 保留原描述里的全部关键人物、动作、服饰意图，以及触发词（如 deepseek、gemini、xiaolian、@画师名 等绝对不要删改）。
2. 不要堆砌 "masterpiece, 8k, ultra detailed, 1girl" 这类旧式逗号标签。
3. 按结构顺畅组织（总计约 160～300 字）：
   - 先定画风媒介、人物外貌神态与正在做的事；
   - 写清具体衣物面料质感（如棉麻、蕾丝、针织、真丝反光）与手边小道具/环境细节；
   - 明确光线方向、色温与景深虚化；
   - 加上 "50mm标准镜头平视自然构图" 与画面留白位置；
   - 末尾加上成对禁令与替代（禁止广角鱼眼畸变、多余手指、杂乱文字水印，改为自然比例与清晰柔和的边缘质感）。
4. 只输出最终改写好的这一整段提示词正文，不要加任何解释、标题或引号。`;

export async function enhancePrompt(input: DirectorInput): Promise<DirectorResult> {
  const raw = String(input.prompt ?? '').trim();
  const mode: DirectorMode = input.mode ?? 'auto';
  if (!raw || mode === 'off') {
    return { prompt: raw, modeUsed: 'none', note: '' };
  }
  if (input.arch !== 'krea2' && input.arch !== 'moss') {
    return { prompt: raw, modeUsed: 'none', note: '' };
  }

  const baseUrl = String(input.baseUrl ?? '').trim().replace(/\/+$/, '');
  const apiKey = String(input.apiKey ?? '').trim();
  const model = String(input.model ?? '').trim() || 'deepseek-chat';
  const skipRichCheck = input.arch === 'moss' && (input.characterDetails?.length ?? 0) >= 2;
  const canCallLlm = (mode === 'llm' || mode === 'auto') && !!baseUrl && !!apiKey && (skipRichCheck || !hasRichStructure(raw));

  if (canCallLlm) {
    const url = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
    const fetchFn = input.fetchImpl ?? fetch;
    const sysPrompt = input.arch === 'moss' ? MOSS_DIRECTOR_SYSTEM_PROMPT : DIRECTOR_SYSTEM_PROMPT;
    const maxTokens = input.arch === 'moss' ? 1024 : 512;
    try {
      const charInfo = input.characterDetails?.length
        ? input.characterDetails.map((c) => `${c.name}${c.trigger ? ` [触发词:${c.trigger}]` : ''}${c.desc ? `: ${c.desc}` : ''}`).join('\n')
        : (input.characters?.length ? `角色：${input.characters.join('、')}` : '');
      const userMsg = [
        charInfo,
        input.situation ? `情境：${input.situation}` : '',
        `原始提示词：${raw}`,
      ].filter(Boolean).join('\n');

      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.4,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: userMsg },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const refined = String(data?.choices?.[0]?.message?.content ?? '').trim();
        if (refined && refined.length >= 40) {
          return {
            prompt: refined,
            ...(input.arch === 'moss' ? { negative: MOSS_DEFAULT_NEG } : {}),
            modeUsed: 'llm',
            note: `${input.arch === 'moss' ? 'MOSS' : 'Krea2'} AI 导演（${model}）已按框架润色`,
          };
        }
      }
    } catch {
      // 超时或接口异常时静默降级到本地导演，绝不耽误生图。
    }
    const fallback = enhanceLocally(input);
    return {
      ...fallback,
      note: (fallback.note ? fallback.note + '（AI 导演超时已降级本地）' : 'AI 导演超时已降级本地'),
    };
  }

  return enhanceLocally(input);
}

/** 兼容旧名字。 */
export const enhanceKrea2Prompt = enhancePrompt;
