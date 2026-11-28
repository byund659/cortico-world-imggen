import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { templateArch, type WorkflowArch } from './workflow-arch.ts';

/**
 * 生图工作室的配置段（worlds.imggen）。
 *
 * 分三类：调接口、参考库、发图。和具体服务商相关的东西全部留成可填项——
 * endpoint 是完整地址，requestStyle 决定请求体长什么样，extraBody 用来塞服务商独有的字段，
 * 所以换一家接口一般只改前几个值，不用改代码。
 */

/** 请求体风格。auto 按地址与模型名猜，猜错了手动指一个。comfyui = 走本地 ComfyUI。 */
export type RequestStyle = 'auto' | 'openai' | 'siliconflow' | 'gemini' | 'task65535' | 'template' | 'comfyui';

/** 有参考图时怎么发给接口。auto：按接口地址判断。 */
export type RefMode = 'auto' | 'edits' | 'json' | 'none';

export interface ImggenConfig {
  enabled: boolean;

  /* ── 接口 ── */
  /** 生图接口的完整地址。 */
  endpoint: string;
  /** 模型名，原样发给接口。 */
  model: string;
  /** 请求体风格，见 RequestStyle。 */
  requestStyle: RequestStyle;
  /** 有参考图时怎么发，见 RefMode。 */
  refMode: RefMode;
  /** 一次最多带几张参考图。 */
  maxRefs: number;
  /** 直接写在配置里的密钥；留空则读 apiKeySecret 指的变量。 */
  apiKey: string;
  /** 存密钥的环境变量名（部署 .env）。 */
  apiKeySecret: string;
  /** 出图尺寸，服务商写法不一，原样传给接口。 */
  size: string;
  /** 额外请求参数，JSON 文本，合并进请求体（template 风格时它就是整个请求体）。 */
  extraBody: string;
  /** 单次生成超时（毫秒）。 */
  timeoutMs: number;
  /** 单张图大小上限（字节）。 */
  maxBytes: number;
  /** 本地出图放后台跑：工具立刻返回，不卡对话，画完自动发。 */
  asyncDraw: boolean;

  /* ── 参考库与产物 ── */
  /** 参考库根目录；留空用 <数据目录>/imggen-library。 */
  libraryRoot: string;
  /** 环境提示词里库清单的详细程度：full=别名+标签+神态，alias=名字+别名，name=只名字。 */
  libraryDetail: 'full' | 'alias' | 'name';
  /** 图片保存目录；留空用 <数据目录>/imggen。 */
  saveDir: string;

  /* ── 发图 ── */
  /** 生成后自动发到 QQ。 */
  autoSend: boolean;
  /** 没指定 to 时发到哪：private:QQ号 或 group:群号。 */
  defaultTo: string;
  /** 协议端（SnowLuma / NapCat）的 OneBot v11 HTTP 地址。 */
  onebotHttpUrl: string;
  /** 协议端 HTTP 的 access token；留空则读 onebotTokenSecret。 */
  onebotToken: string;
  /** 存协议端 token 的环境变量名。 */
  onebotTokenSecret: string;

  /* ── 本地 ComfyUI（requestStyle = comfyui 时用） ── */
  /** ComfyUI 的地址，默认本机 8188。 */
  comfyUrl: string;
  /**
   * 本地模型的架构：krea2 = Krea2（质感/电影大片）；
   * anima = Anima（2B 动漫模型，30 秒快图）；
   * moss = MOSS-Image（5B DiT + Qwen3.5-9B，多人不串特征与工整汉字）。
   */
  comfyArch: 'krea2' | 'anima' | 'moss';
  /** Anima 的主模型文件名（comfyArch = anima 时用）。 */
  comfyAnimaUnet: string;
  /** Anima 的文本编码器（Qwen-3 0.6B）。 */
  comfyAnimaClip: string;
  /** MOSS-Image 的主模型文件名（comfyArch = moss 时用）。 */
  comfyMossUnet: string;
  /** MOSS-Image 的文本编码器（Qwen3.5-9B）。 */
  comfyMossClip: string;
  /** MOSS-Image 的 VAE（flux2-vae）。 */
  comfyMossVae: string;
  /** 主模型（UnetLoaderGGUF 的 unet_name）。 */
  comfyUnet: string;
  /** 文本编码器（CLIPLoader 的 clip_name）。 */
  comfyClip: string;
  /** 模板里写死的 LoRA，要不要自动补触发词：artists=只补 @画师 这种（默认）/ all=全补 / off=不补。 */
  comfyTemplateTriggerMode: string;
  /** 补模板 LoRA 触发词时，是否按屏蔽词表过滤（默认 false = 不过滤）。 */
  comfyTemplateFilterWords: boolean;
  /** 触发词屏蔽表（逗号分隔），仅在 comfyTemplateFilterWords 打开时生效。 */
  comfyTriggerBlocklist: string;
  /** 换模型架构时自动重启 ComfyUI（12GB 卡切模型必做，否则掉进 lowvram 每步 50 秒）。 */
  comfyRestartOnArchSwitch: boolean;
  /** 重启用的命令行（python + main.py + 参数）。 */
  comfyLaunchCommand: string;
  /** 重启后等就绪的超时（毫秒）。 */
  comfyRestartTimeoutMs: number;
  /** Krea2 的 GGUF 量化文本编码器（留空=不用）。4.88GB→2.33GB，12GB 卡跑 Krea2 的必要条件。 */
  comfyClipGguf: string;
  /** VAE（VAELoader 的 vae_name）。 */
  comfyVae: string;
  /** ComfyUI 的 models 目录，用来列出可选的 LoRA。 */
  comfyModelsDir: string;
  /** 可选的 LoRA 文件名，留空不挂。 */
  comfyLora: string;
  /** 自定义工作流（ComfyUI 导出的 API 格式 JSON），留空用内置 Krea2 文生图。 */
  comfyWorkflow: string;
  /** 放工作流模板的目录，工作室页面从这里列出可选项。 */
  comfyWorkflowDir: string;
  /** LoRA 强度。 */
  comfyLoraStrength: number;
  /** 采样步数。 */
  comfySteps: number;
  /** CFG。 */
  comfyCfg: number;
  /** 采样器名，如 euler / dpmpp_2m。 */
  comfySampler: string;
  /** 调度器名，如 simple / normal。 */
  comfyScheduler: string;
  /** 负面提示词。 */
  comfyNegative: string;
  /** 卡住判定：这么久没出图就中断重提（毫秒）。0 = 不重试。 */
  comfyStallMs: number;
  /** 最多自动重提几次。 */
  comfyAutoRetry: number;
  /** Krea2 的卡住判定（它一个 prompt 就要 150 秒以上，用 Anima 的阈值会误杀）。 */
  comfyStallMsKrea2: number;
  /** 卡住重提时按 0.75 倍分辨率重来（只对内置图有效，模板不动）。 */
  comfyDownscaleOnStall: boolean;

  /* ── 协议端（发 QQ 用） ── */
  /** 自动从 SnowLuma 配置里读端口和 token，省得协议端改端口后手改。 */
  onebotAutoDiscover: boolean;
  /** SnowLuma 的 config 目录（里面是 onebot_<账号>.json）。 */
  snowlumaConfigDir: string;
  /**
   * 角色 → LoRA 的对应表：填了 characters 就按这张表自动挑 LoRA，不用桌宠从上百个里猜。
   * 每项：{ names: ['小涟','八云涟'], krea2: '文件名', anima: '文件名', moss: '文件名', strength: 0.85 }
   */
  characterLoras: Array<{ names: string[]; krea2?: string; anima?: string; moss?: string; strength?: number }>;

  /** 出图后顺手复制到 QQ 世界图片库的目录（留空=自动读 qqbot.imageDir）。 */
  qqImageDir: string;
  /** 出图后复制一份到 QQ 图片库，让桌宠能用 [图片:文件名] 直接发群。 */
  copyToQqImageDir: boolean;

  /* ── 降级 ── */

  /** 本地纯提示词模式开关。 */
  comfyPlainPrompt?: boolean;
  /** Krea 2 提示词导演模式：auto / local / llm / off。 */
  comfyPromptDirector: 'auto' | 'local' | 'llm' | 'off';
  /** AI 提示词导演接口地址（OpenAI 兼容 /v1）。 */
  directorBaseUrl: string;
  /** AI 提示词导演模型名。 */
  directorModel: string;
  /** AI 提示词导演密钥（明文可选）。 */
  directorApiKey: string;
  /** AI 提示词导演密钥环境变量名。 */
  directorApiKeySecret: string;

  /* ── 工作室网页 ── */
  /** 是否在本地起一个素材库管理页面。 */
  studioEnabled: boolean;
  /** 工作室页面端口（只监听 127.0.0.1）。 */
  studioPort: number;
}

export const DEFAULTS: ImggenConfig = {
  enabled: false,
  endpoint: 'https://api.siliconflow.cn/v1/images/generations',
  model: 'Kwai-Kolors/Kolors',
  requestStyle: 'auto',
  refMode: 'auto',
  maxRefs: 6,
  apiKey: '',
  apiKeySecret: 'IMGGEN_API_KEY',
  size: '1024x1024',
  extraBody: '',
  timeoutMs: 180_000,
  maxBytes: 8_000_000,
  asyncDraw: true,
  libraryRoot: '',
  libraryDetail: 'alias',
  saveDir: '',
  autoSend: false,
  // 发布默认留空：装的人自己填目标，别把别人的 QQ 号写死进包里。
  defaultTo: '',
  onebotHttpUrl: 'http://127.0.0.1:3000',
  onebotToken: '',
  onebotTokenSecret: 'SNOWLUMA_HTTP_TOKEN',
  comfyUrl: 'http://127.0.0.1:8188',
  comfyArch: 'krea2',
  comfyAnimaUnet: 'anima-base-v1.0.safetensors',
  comfyAnimaClip: 'qwen_3_06b_base.safetensors',
  comfyMossUnet: 'moss_image_sft_int8_convrot.safetensors',
  comfyMossClip: 'qwen3.5_9b_w4a8_gptq.safetensors',
  comfyMossVae: 'flux2-vae.safetensors',
  comfyUnet: 'krea2_turbo-Q4_K_M.gguf',
  comfyClip: 'qwen3vl_4b_fp8_scaled.safetensors',
  comfyTemplateTriggerMode: 'all',
  comfyTemplateFilterWords: false,
  comfyTriggerBlocklist: '',
  comfyRestartOnArchSwitch: true,
  comfyLaunchCommand: '',
  comfyRestartTimeoutMs: 90_000,
  comfyClipGguf: '',
  comfyVae: 'qwen_image_vae.safetensors',
  comfyModelsDir: '',
  comfyLora: '',
  comfyWorkflow: '',
  comfyWorkflowDir: '',
  comfyLoraStrength: 0.9,
  comfySteps: 8,
  comfyCfg: 1,
  comfySampler: 'euler',
  comfyScheduler: 'simple',
  comfyNegative: '',
  comfyStallMs: 300_000,
  comfyAutoRetry: 1,
  comfyStallMsKrea2: 420_000,
  comfyDownscaleOnStall: true,
  onebotAutoDiscover: true,
  snowlumaConfigDir: '',
  characterLoras: [],
  qqImageDir: '',
  copyToQqImageDir: true,
  comfyPlainPrompt: true,
  comfyPromptDirector: 'auto',
  directorBaseUrl: '',
  directorModel: 'deepseek-chat',
  directorApiKey: '',
  directorApiKeySecret: 'IMGGEN_DIRECTOR_API_KEY',
  studioEnabled: true,
  studioPort: 8788,
};

const STYLES: readonly RequestStyle[] = ['auto', 'openai', 'siliconflow', 'gemini', 'task65535', 'template', 'comfyui'];
const REF_MODES: readonly RefMode[] = ['auto', 'edits', 'json', 'none'];

export function normalizeConfig(raw: unknown): ImggenConfig {
  const c: ImggenConfig = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return c;
  const r = raw as Record<string, unknown>;
  const str = (k: keyof ImggenConfig): void => {
    const v = r[k as string];
    if (typeof v === 'string') (c as Record<string, unknown>)[k as string] = v.trim();
  };
  const num = (k: keyof ImggenConfig, min: number, max: number): void => {
    const v = r[k as string];
    if (typeof v === 'number' && Number.isFinite(v)) {
      (c as Record<string, unknown>)[k as string] = Math.min(max, Math.max(min, Math.round(v)));
    }
  };
  if (typeof r.enabled === 'boolean') c.enabled = r.enabled;
  if (typeof r.autoSend === 'boolean') c.autoSend = r.autoSend;
  if (typeof r.asyncDraw === 'boolean') c.asyncDraw = r.asyncDraw;
  if (typeof r.studioEnabled === 'boolean') c.studioEnabled = r.studioEnabled;
  if (typeof r.comfyDownscaleOnStall === 'boolean') c.comfyDownscaleOnStall = r.comfyDownscaleOnStall;
  if (typeof r.onebotAutoDiscover === 'boolean') c.onebotAutoDiscover = r.onebotAutoDiscover;
  str('snowlumaConfigDir');
  if (Array.isArray(r.characterLoras)) {
    c.characterLoras = (r.characterLoras as unknown[])
      .map((x) => {
        const o = (x ?? {}) as { names?: unknown; krea2?: unknown; anima?: unknown; moss?: unknown; strength?: unknown };
        const names = Array.isArray(o.names) ? o.names.map((n) => String(n).trim()).filter(Boolean) : [];
        if (!names.length) return null;
        return {
          names,
          krea2: typeof o.krea2 === 'string' && o.krea2.trim() ? o.krea2.trim() : undefined,
          anima: typeof o.anima === 'string' && o.anima.trim() ? o.anima.trim() : undefined,
          moss: typeof o.moss === 'string' && o.moss.trim() ? o.moss.trim() : undefined,
          strength: typeof o.strength === 'number' && Number.isFinite(o.strength) ? o.strength : undefined,
        };
      })
      .filter((x): x is { names: string[]; krea2?: string; anima?: string; moss?: string; strength?: number } => !!x);
  }
  str('qqImageDir');
  if (typeof r.copyToQqImageDir === 'boolean') c.copyToQqImageDir = r.copyToQqImageDir;
  str('endpoint');
  str('model');
  str('apiKey');
  str('apiKeySecret');
  str('size');
  str('extraBody');
  str('libraryRoot');
  str('saveDir');
  str('defaultTo');
  str('onebotHttpUrl');
  str('onebotToken');
  str('onebotTokenSecret');
  str('comfyUrl');
  if (r.comfyArch === 'krea2' || r.comfyArch === 'anima' || r.comfyArch === 'moss') c.comfyArch = r.comfyArch;
  str('comfyAnimaUnet');
  str('comfyAnimaClip');
  str('comfyMossUnet');
  str('comfyMossClip');
  str('comfyMossVae');
  str('comfyUnet');
  str('comfyClip');
  // 0.4.2 的旧字段 comfyTemplateTriggers 不再读取：那时默认是 artists，
  // 老用户的 config 里存了 artists 会覆盖新默认值，所以换名重来。
  str('comfyTemplateTriggerMode');
  if (typeof r.comfyTemplateFilterWords === 'boolean') c.comfyTemplateFilterWords = r.comfyTemplateFilterWords;
  str('comfyTriggerBlocklist');
  str('comfyLaunchCommand');
  if (typeof r.comfyRestartOnArchSwitch === 'boolean') c.comfyRestartOnArchSwitch = r.comfyRestartOnArchSwitch;
  num('comfyRestartTimeoutMs', 20_000, 300_000);
  str('comfyClipGguf');
  str('comfyVae');
  str('comfyModelsDir');
  str('comfyLora');
  str('comfyWorkflow');
  str('comfyWorkflowDir');
  str('comfySampler');
  str('comfyScheduler');
  str('comfyNegative');
  if (typeof r.requestStyle === 'string' && (STYLES as readonly string[]).includes(r.requestStyle)) {
    c.requestStyle = r.requestStyle as RequestStyle;
  }
  if (r.libraryDetail === 'full' || r.libraryDetail === 'alias' || r.libraryDetail === 'name') {
    c.libraryDetail = r.libraryDetail;
  }
  if (typeof r.refMode === 'string' && (REF_MODES as readonly string[]).includes(r.refMode)) {
    c.refMode = r.refMode as RefMode;
  }
  num('maxRefs', 0, 12);
  num('timeoutMs', 5_000, 900_000);
  num('maxBytes', 100_000, 20_000_000);
  num('studioPort', 1024, 65_535);
  // ComfyUI 的数值项：小数要单独处理，不能走 num()。
  if (typeof r.comfyLoraStrength === 'number' && Number.isFinite(r.comfyLoraStrength)) {
    c.comfyLoraStrength = Math.min(2, Math.max(0, r.comfyLoraStrength));
  }
  if (typeof r.comfySteps === 'number' && Number.isFinite(r.comfySteps)) {
    c.comfySteps = Math.min(60, Math.max(1, Math.round(r.comfySteps)));
  }
  if (typeof r.comfyCfg === 'number' && Number.isFinite(r.comfyCfg)) {
    c.comfyCfg = Math.min(20, Math.max(0, r.comfyCfg));
  }
  if (typeof r.comfyStallMs === 'number' && Number.isFinite(r.comfyStallMs)) {
    const v = Math.round(r.comfyStallMs);
    c.comfyStallMs = v <= 0 ? 0 : Math.min(900_000, Math.max(60_000, v));
  }
  if (typeof r.comfyStallMsKrea2 === 'number' && Number.isFinite(r.comfyStallMsKrea2)) {
    c.comfyStallMsKrea2 = Math.min(1_800_000, Math.max(120_000, Math.round(r.comfyStallMsKrea2)));
  }
  if (typeof r.comfyPlainPrompt === 'boolean') c.comfyPlainPrompt = r.comfyPlainPrompt;
  if (r.comfyPromptDirector === 'auto' || r.comfyPromptDirector === 'local' || r.comfyPromptDirector === 'llm' || r.comfyPromptDirector === 'off') {
    c.comfyPromptDirector = r.comfyPromptDirector;
  }
  str('directorBaseUrl');
  str('directorModel');
  str('directorApiKey');
  str('directorApiKeySecret');
  if (!c.directorModel) c.directorModel = DEFAULTS.directorModel;
  if (!c.directorApiKeySecret) c.directorApiKeySecret = DEFAULTS.directorApiKeySecret;
  if (typeof r.comfyAutoRetry === 'number' && Number.isFinite(r.comfyAutoRetry)) {
    c.comfyAutoRetry = Math.min(3, Math.max(0, Math.round(r.comfyAutoRetry)));
  }
  // 粘贴时经常带空格或尾部斜杠，推导地址前先收拾干净。
  c.endpoint = String(c.endpoint ?? '').trim();
  // 没填地址就没法用，回落到默认值而不是留空。
  if (!c.endpoint) c.endpoint = DEFAULTS.endpoint;
  if (!c.model) c.model = DEFAULTS.model;
  if (!c.onebotHttpUrl) c.onebotHttpUrl = DEFAULTS.onebotHttpUrl;
  if (!c.size) c.size = DEFAULTS.size;
  if (!c.timeoutMs) c.timeoutMs = DEFAULTS.timeoutMs;
  if (!c.maxBytes) c.maxBytes = DEFAULTS.maxBytes;
  if (!c.studioPort) c.studioPort = DEFAULTS.studioPort;
  return c;
}

export interface FieldMeta {
  title: string;
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  'x-path'?: { kind: 'file' | 'directory'; recommendedDir?: string };
  'x-suffix'?: string;
}

/** 扫 ComfyUI 的 models/loras，给设置页的下拉框当选项。扫不到就只留「不挂」。 */
export function listComfyLoras(modelsDir: string): string[] {
  const dir = String(modelsDir || '').trim();
  if (!dir) return [];
  const roots = [dir];
  try {
    const abs = isAbsolute(dir) ? dir : resolve(dir);
    if (existsSync(join(abs, 'loras'))) {
      return readdirSync(join(abs, 'loras'))
        .filter((f) => f.toLowerCase().endsWith('.safetensors'))
        .sort((a, b) => a.localeCompare(b));
    }
    // 也支持直接填到 loras 目录
    if (existsSync(abs) && /loras$/i.test(abs)) {
      return readdirSync(abs).filter((f) => f.toLowerCase().endsWith('.safetensors')).sort((a, b) => a.localeCompare(b));
    }
  } catch {
    return [];
  }
  return [];
}

/** 递归列出工作流模板目录里的 *.json（跳过 _停用），返回相对路径。 */
export function listComfyWorkflows(dir: string): string[] {
  const d = String(dir || '').trim();
  if (!d) return [];
  try {
    const abs = isAbsolute(d) ? d : resolve(d);
    if (!existsSync(abs)) return [];
    const out: string[] = [];
    const walk = (cur: string, prefix: string): void => {
      for (const ent of readdirSync(cur, { withFileTypes: true })) {
        if (ent.name.startsWith('.') || ent.name === '_停用') continue;
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(join(cur, ent.name), rel);
        else if (ent.isFile() && ent.name.toLowerCase().endsWith('.json')) out.push(rel);
      }
    };
    walk(abs, '');
    return out.sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** 工作流下拉：第一项是空 = 用内置。 */
export function workflowEnum(): string[] {
  return ['', ...listComfyWorkflows(DEFAULTS.comfyWorkflowDir)];
}

/** 列出工作流文件 + 各自的架构判定（文件名前缀优先，读不出再扫节点）。 */
export function listComfyWorkflowsDetailed(dir: string): Array<{ name: string; arch: WorkflowArch }> {
  return listComfyWorkflows(dir).map((name) => {
    let arch: WorkflowArch = templateArch(name);
    if (arch === 'unknown') {
      const abs = isAbsolute(dir) ? join(dir, name) : resolve(join(dir, name));
      try {
        arch = templateArch(name, JSON.parse(readFileSync(abs, 'utf8')) as unknown);
      } catch {
        arch = 'unknown';
      }
    }
    return { name, arch };
  });
}

/** LoRA 下拉选项：第一项是空 = 不挂。 */
function loraEnum(): string[] {
  return ['', ...listComfyLoras(DEFAULTS.comfyModelsDir)];
}

/** 面板里每个字段的标题与说明；autoWebUi 按字段名取。顺序即表单顺序。 */
export const FIELD_META: Record<string, FieldMeta> = {
  endpoint: {
    title: '接口地址',
    description: '可以直接填短名：ark（火山方舟）、dashscope（阿里百炼）、siliconflow、openai；也可以填完整地址。只填到 /v1、/api 或只填域名会自动补全路径。65535 异步接口填 https://api.65535.space/v1，会自动接 /tasks',
  },
  model: {
    title: '模型名',
    description: '原样发给接口，例如 Kwai-Kolors/Kolors、cogview-3-flash、doubao-seedream-4-0-250828、gpt-image-1',
  },
  requestStyle: {
    title: '请求体风格',
    description: 'auto 按地址和模型名自动判断；comfyui = 走本机 ComfyUI 出图（此时「接口地址」不用管）。换服务商后报参数错误就在这里指一个',
    enum: ['auto', 'openai', 'siliconflow', 'gemini', 'task65535', 'template', 'comfyui'],
  },
  comfyUrl: {
    title: 'ComfyUI 地址',
    description: '本机 ComfyUI 的地址，默认 http://127.0.0.1:8188。启动用 ComfyUI 目录下的 start.cmd',
  },
  comfyArch: {
    title: '本地模型架构',
    description:
      '本机文生图模型的架构。内置两个：krea2（成品、慢）和 anima（快速）；'
      + '用别的模型就往工作流目录放 API 格式 JSON，再 set workflow 选它（认不出架构会自动放行）',
  },
  comfyAnimaUnet: { title: 'Anima 主模型', description: 'models/diffusion_models 里的文件名，例如 anima-base-v1.0.safetensors' },
  comfyAnimaClip: { title: 'Anima 文本编码器', description: 'models/text_encoders 里的 Qwen-3 0.6B，例如 qwen_3_06b_base.safetensors' },
  comfyMossUnet: { title: 'MOSS 主模型', description: 'models/diffusion_models 里的文件名，例如 moss_image_sft_int8_convrot.safetensors' },
  comfyMossClip: { title: 'MOSS 文本编码器', description: 'models/text_encoders 里的 Qwen3.5-9B，例如 qwen3.5_9b_w4a8_gptq.safetensors' },
  comfyMossVae: { title: 'MOSS VAE', description: 'models/vae 里的文件名，例如 flux2-vae.safetensors' },
  comfyUnet: { title: '主模型文件名', description: 'models/unet 或 models/diffusion_models 里的文件名，例如 krea2_turbo-Q4_K_M.gguf' },
  comfyClipGguf: {
    title: 'Krea2 用的 GGUF 文本编码器',
    description: '留空=用上面的 fp8。填 Qwen3VL-4B-Instruct-Q4_K_M.gguf 能省 2.3 GB 显存（12GB 显卡跑 Krea2 必须开）',
  },
  comfyRestartOnArchSwitch: {
    title: '换模型时自动重启 ComfyUI',
    description: '开（默认）：从 Anima 切到 Krea2（或反过来）自动重启一次 ComfyUI，约 25 秒，换掉 lowvram 每步 50 秒的坑',
  },
  comfyLaunchCommand: {
    title: 'ComfyUI 启动命令',
    description: '重启时用。python 路径 + main.py + 参数，一行写完',
  },
  comfyRestartTimeoutMs: {
    title: '重启等待上限（毫秒）',
    description: '默认 90000；超时就报「没就绪」并让用户手动处理',
    minimum: 20000,
    maximum: 300000,
  },
  comfyTemplateFilterWords: {
    title: '按屏蔽词表过滤触发词',
    description: '默认关。开：补触发词时跳过下面词表里出现的词。',
  },
  comfyTriggerBlocklist: {
    title: '触发词屏蔽表',
    description: '逗号分隔。只有上面那个开关打开时才生效。',
  },
  comfyTemplateTriggerMode: {
    title: '模板 LoRA 自动补触发词',
    description: 'artists（默认）：只把 @画师名 这种补进提示词；all：有触发词就补；off：不补',
  },
  comfyClip: { title: '文本编码器文件名', description: 'models/text_encoders 里的文件名，例如 qwen3vl_4b_fp8_scaled.safetensors' },
  comfyVae: { title: 'VAE 文件名', description: 'models/vae 里的文件名，例如 qwen_image_vae.safetensors' },
  comfyLora: {
    title: '人物 LoRA（本地出图用）',
    description: '下拉里是 models\\loras 里扫到的文件，第一项「（不挂）」表示不用。扫不到就手动填文件名；也能让桌宠用 imggen_comfy 改',
    enum: loraEnum(),
  },
  comfyWorkflow: {
    title: '工作流（画风/姿势）',
    description: '下拉里是「工作流模板目录」中的 *.json；留空 = 内置 Krea2 文生图。模板里可用 {{prompt}} {{negative}} {{width}} {{height}} {{seed}} {{lora}} {{lora_strength}} 占位',
    'x-path': { kind: 'file' },
    enum: workflowEnum(),
  },
  comfyWorkflowDir: {
    title: '工作流模板目录',
    description: '这个目录里的 *.json 会出现在工作流下拉里；默认 H:/AI/ComfyUI/workflows',
    'x-path': { kind: 'directory' },
  },
  comfyModelsDir: {
    title: 'ComfyUI models 目录',
    description: '用来扫 LoRA 列表，默认 H:/AI/ComfyUI/ComfyUI/models',
    'x-path': { kind: 'directory' },
  },
  comfyLoraStrength: { title: '人物 LoRA 强度', description: '默认 0.9；1.0 以上角色特征更强，但也可能压过画风', minimum: 0, maximum: 2 },
  comfySteps: { title: '采样步数', description: 'Turbo 模型 8 步够用；普通模型要 20~30', minimum: 1, maximum: 60 },
  comfyCfg: { title: 'CFG', description: 'Turbo 模型用 1；普通模型 4~7', minimum: 0, maximum: 20 },
  comfySampler: { title: '采样器', description: '默认 euler，可选 dpmpp_2m、dpmpp_sde 等' },
  comfyScheduler: { title: '调度器', description: '默认 simple，可选 normal、karras' },
  comfyNegative: { title: '负面提示词', description: '本地出图的负面词，CFG=1 时基本不起作用' },
  comfyPlainPrompt: {
    title: '本地纯提示词模式',
    description: '开（默认）：走本地 ComfyUI 时把 prompt 原样提交——不套【画面】【神态】这些分节，也不加参考图说明，桌宠自己写完整英文提示词。关：仍然用云端那套中文 compose',
  },
  comfyPromptDirector: {
    title: 'Krea2 提示词导演',
    description: '自动把简短想法/标签扩写成 Krea2 擅长的自然语言长段（含 50mm 防畸变镜头与光线材质）：auto=配了 AI 接口就走 AI，否则本地秒级扩写；local=只走本地；llm=优先 AI；off=关闭',
    enum: ['auto', 'local', 'llm', 'off'],
  },
  directorBaseUrl: {
    title: '提示词导演 API 地址',
    description: '可选：填 OpenAI 兼容接口地址（如 https://api.deepseek.com/v1 或中转 /v1），留空则只用本地导演',
  },
  directorModel: {
    title: '提示词导演模型名',
    description: '可选：如 deepseek-chat 或 gemini-2.5-flash，默认 deepseek-chat',
  },
  directorApiKey: {
    title: '提示词导演 API Key',
    description: '可选：填在这里明文保存，或留空走下方环境变量名',
  },
  directorApiKeySecret: {
    title: '提示词导演 Key 变量名',
    description: '环境变量名，默认 IMGGEN_DIRECTOR_API_KEY',
  },
  comfyStallMs: {
    title: '卡住多久自动重提（毫秒）',
    description: '显存抖动时会卡在 Model Initializing，设 300000 表示卡 300 秒就中断重跑',
    minimum: 60000,
    maximum: 900000,
  },
  comfyStallMsKrea2: {
    title: 'Krea2 卡住判定（毫秒）',
    description: 'Krea2 一张要 150 秒以上，阈值太小会被误判成卡死然后重跑（反而更慢）。默认 420000 = 7 分钟',
    minimum: 120000,
    maximum: 1800000,
  },
  comfyAutoRetry: {
    title: '自动重提次数',
    description: '默认 1 次；0 = 关掉自动重试',
    minimum: 0,
    maximum: 3,
  },
  comfyDownscaleOnStall: {
    title: '卡住时自动降分辨率',
    description: '开（默认）：卡住重提时把宽高按 0.75 倍重来，避免同一个大图卡第二次。只对内置图生效，自定义模板不动',
  },
  onebotAutoDiscover: {
    title: '自动跟随协议端配置',
    description: '开（默认）：从 SnowLuma 的配置文件里读 HTTP 端口和 token，协议端换端口后不用手改。关：只用下面手填的地址和 token',
  },
  snowlumaConfigDir: {
    title: 'SnowLuma 配置目录',
    description: '里面有 onebot_<账号>.json 的那个目录；自动跟随会从这里读 httpServers 的端口与 token',
    'x-path': { kind: 'directory' },
  },
  characterLoras: {
    title: '角色 → LoRA 对应表',
    description: '填了 characters 就按这张表自动挑 LoRA。每项形如 {"names":["小涟"],"krea2":"xiaolian_v3.safetensors","anima":"ds_whalemaid.safetensors","moss":"MOSS\\\\DeepseekChan_Moss-000006.safetensors"}',
  },
  qqImageDir: {
    title: 'QQ 图片库目录',
    description: '出图后复制一份到这里，桌宠就能直接用 [图片:文件名] 发群。留空=自动读 QQ 世界的 imageDir',
    'x-path': { kind: 'directory' },
  },
  copyToQqImageDir: {
    title: '出图后复制到 QQ 图片库',
    description: '开（默认）：每张图复制进 QQ 图片库，回执里给出可直接贴进 qq_send 的 [图片:…] 标记',
  },
  refMode: {
    title: '参考图发送方式',
    description: 'auto：OpenAI 走 /images/edits 表单上传，硅基流动走 image 数组；这家模型不支持参考图（比如 Kolors）就选 none，只按文字画',
    enum: ['auto', 'edits', 'json', 'none'],
  },
  maxRefs: { title: '最多参考图张数', description: '一次出图最多带几张参考图，默认 6，0 表示不带', minimum: 0, maximum: 12 },
  apiKey: {
    title: 'API Key（不推荐，明文）',
    description: '填在这里会明文写进 config.json，导出配置就会泄露。推荐留空，改用工作室页面的「接口密钥」（只存本机、只显示尾号），或填下面的变量名把 key 放进 .env',
  },
  apiKeySecret: { title: 'API Key 变量名', description: '部署 .env 里的变量名，默认 IMGGEN_API_KEY' },
  size: { title: '出图尺寸', description: '服务商写法不一，原样传过去，例如 1024x1024、1024x1536、1280x720、1:1' },
  extraBody: {
    title: '额外请求参数（JSON）',
    description: '合并进请求体，用来塞服务商独有字段，例如 {"negative_prompt":"lowres"}；template 风格时这里就是整个请求体，可用 {{prompt}} {{size}} {{n}} {{model}} 占位',
  },
  timeoutMs: { title: '超时（毫秒）', description: '一次生成最多等多久，默认 180000；异步任务接口算的是提交与单次轮询的等待' },
  maxBytes: { title: '单图大小上限（字节）', description: '超过就丢弃，默认 8000000' },
  asyncDraw: {
    title: '后台出图（不卡对话）',
    description: '打开后：本地 ComfyUI 出图会先把工具交回去（立刻能接着聊），画完自动发到 QQ，可以问 imggen_jobs 查进度。关掉就恢复成「等图画完再回」。云端接口本来就快，不受这个开关影响',
  },
  libraryRoot: {
    title: '参考库根目录',
    description: '留空 = <数据目录>/imggen-library，下面分 characters / outfits / scenes / props 四个子目录',
    'x-path': { kind: 'directory' },
  },
  libraryDetail: {
    title: '库清单详细度',
    description: '写进环境提示词的参考库清单有多细。full=别名+标签+神态（最占上下文），alias=名字+别名（默认，省约 180 tok），name=只名字（库很大时用，细节让她用 imggen_library get 现查）',
    enum: ['full', 'alias', 'name'],
  },
  saveDir: {
    title: '生成图保存目录',
    description: '留空 = <数据目录>/imggen，按日期分子目录',
    'x-path': { kind: 'directory' },
  },
  autoSend: { title: '生成后自动发 QQ', description: '关掉就只存本地，之后用 imggen_send 手动发' },
  defaultTo: { title: '默认发送目标', description: '模型没给 to 时发到这里：private:QQ号 或 group:群号' },
  onebotHttpUrl: { title: '协议端 HTTP 地址', description: 'SnowLuma / NapCat 的 OneBot v11 HTTP 服务，默认 http://127.0.0.1:3000' },
  onebotToken: { title: '协议端 Token', description: '明文存本机；想稳妥就留空，改用下面的变量名' },
  onebotTokenSecret: { title: '协议端 Token 变量名', description: '部署 .env 里的变量名，默认 SNOWLUMA_HTTP_TOKEN' },
  studioEnabled: { title: '开工作室网页', description: '在本机起一个素材库管理页面，入口在 World 页的链接里；只监听 127.0.0.1' },
  studioPort: { title: '工作室端口', description: '默认 8788；被占用时会自动往后试一个', minimum: 1024, maximum: 65535 },
};
