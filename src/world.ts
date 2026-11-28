/**
 * 生图工作室 World 本体。
 *
 * 一条链路：关键词展开 → 参考库选图 → 拼提示词 → 调接口 → 存本地 → 直接发到 QQ。
 * 之所以自己发而不是让 QQ World 发：Cortico 禁止 World 之间互相调用，而 QQ World 的图片库索引
 * 存在它自己的内存里，外部写文件它不认。所以这边直接用协议端的 OneBot HTTP 接口发图片消息。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, ToolOutcome, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldContext } from 'cortico/world.ts';
import { compose, type ComposeResult } from './compose.ts';
import { DEFAULTS, FIELD_META, listComfyLoras, listComfyWorkflows, listComfyWorkflowsDetailed, normalizeConfig, type ImggenConfig } from './config.ts';
import {
  CATEGORIES,
  CATEGORY_LABEL,
  addEntry,
  catalogText,
  findEntries,
  removeEntry,
  removeImageFromEntry,
  scanLibrary,
  updateEntry,
  type Category,
  type Entry,
  formatOutfitByContext,
  parseOutfitByContext,
} from './library.ts';
import { describeTarget, loginInfo, parseTarget, sendImages } from './onebot.ts';
import { configGroupFor } from './panel.ts';
import { keywordText, loadPresets, savePresets } from './presets.ts';
import { freeComfyMemory, GenError, generateImages, resolveComfyArch, sniffImage, testCloudConnection, REDRAW_DENOISE_DEFAULT } from './providers.ts';
import { enhancePrompt } from './prompt-director.ts';
import { detectResidentArch, getComfyQueue, getComfySystemStats, interruptComfy, restartComfy } from './comfy-process.ts';
import { findLora, formatLoraLine, scanLoraCatalog } from './lora-catalog.ts';
import { archLabel, templateArch, type WorkflowArch } from './workflow-arch.ts';
import { convertUiWorkflowToApi, isUiWorkflow } from './workflow-convert.ts';

/** 从一个工作流文件的绝对/相对路径判断它属于哪个架构。 */function workflowArchOfFile(file: string): WorkflowArch {
  const name = basename(String(file ?? ''));
  const byName = templateArch(name);
  if (byName !== 'unknown') return byName;
  try {
    if (!existsSync(file)) return 'unknown';
    return templateArch(name, JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch {
    return 'unknown';
  }
}
import { StudioServer, type StudioGenerateRequest, type StudioGenerateResult } from './studio/server.ts';
import { loadProfileKey, loadSecretKey, maskKey, saveProfileKey, saveSecretKey } from './secret.ts';
import { activeOverrides, listProfiles, readBackend, readPref, removeProfile, switchProfile, upsertProfile, writeBackend, writePref, type Backend, type BackendPref } from './backend.ts';
import { decl } from './tools.ts';

/** 截断一段报错，别把整段堆栈塞进回执。 */
function brief2(text: string, n: number): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/**
 * 从 SnowLuma 的配置目录里读出实际在用的 HTTP 端口和 token。 * 取最新改过的 onebot_<账号>.json，读 networks.httpServers 的第一项。
 * 读不到就返回 null，调用方回退到手填的地址。
 */
function discoverSnowluma(dir: string): { host: string; port: number; token: string } | null {
  try {
    const d = String(dir ?? '').trim();
    if (!d || !existsSync(d)) return null;
    const files = readdirSync(d)
      .filter((f) => /^onebot_\d+\.json$/.test(f))
      .map((f) => ({ f, t: statSync(join(d, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (!files.length) return null;
    const raw = JSON.parse(readFileSync(join(d, files[0].f), 'utf8')) as {
      networks?: { httpServers?: Record<string, unknown> };
    };
    const servers = raw?.networks?.httpServers ?? {};
    const first = Object.values(servers).find(
      (v) => v && typeof v === 'object' && Number((v as { port?: unknown }).port) > 0,
    ) as { host?: unknown; port?: unknown; accessToken?: unknown } | undefined;
    if (!first) return null;
    const port = Number(first.port);
    if (!Number.isFinite(port) || port <= 0) return null;
    return {
      host: String(first.host || '127.0.0.1'),
      port,
      token: String(first.accessToken || ''),
    };
  } catch {
    return null;
  }
}

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

interface StoredImage {
  path: string;
  name: string;
  size: number;
  mtime: number;
}

/** 后台出图任务的状态。 */
interface DrawJob {
  id: string;
  startedAt: number;
  status: 'running' | 'done' | 'failed';
  paths: string[];
  note: string;
}

interface DrawOptions {
  prompt: string;
  situation?: string;
  expression?: string;
  pose?: string;
  shot?: string;
  light?: string;
  characters?: string[];
  /** 本次专用 LoRA（覆盖档案里的）。 */
  lora?: string;
  /** 本次多 LoRA 列表（优先于单 lora）。 */
  loras?: Array<{ file: string; strength?: number } | string>;
  workflow?: string;
  arch?: 'krea2' | 'anima' | 'moss';
  negative?: string;
  steps?: number;
  cfgScale?: number;
  sampler?: string;
  scheduler?: string;
  seed?: number;
  outfits?: string[];
  scene?: string;
  props?: string[];
  size?: string;
  count?: number;
  signal?: AbortSignal;
}

interface DrawResult {
  ok: boolean;
  message: string;
  paths: string[];
  images: Array<{ bytes: Buffer; ext: string }>;
  composed?: ComposeResult;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 从 PNG / JPEG 头里读宽高，读不出来就 null（不影响出图）。 */
function imageSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1]!;
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
  }
  return null;
}

function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + 'MB' : Math.round(bytes / 1024) + 'KB';
}

export class ImggenWorld implements World {
  readonly id = 'imggen';
  private host: WorldHost | null = null;
  private ping: { ok: boolean; detail: string } = { ok: false, detail: '还没连过协议端' };
  /** 上次本地出图用的架构，切回来时用来决定要不要先卸模型。 */
  private lastArch = '';
  private lastError = '';
  /** 上一次出图前切过本地模型时留下的提醒，回执开头会带上。 */
  private lastSwitchNote = '';
  private studio: StudioServer | null = null;
  private studioUrl: string | null = null;
  /** 后台出图任务表：本地出图慢，别把对话卡住。 */
  private jobs = new Map<string, DrawJob>();
  private jobAborts = new Map<string, AbortController>();
  private drawQueue: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: WorldContext<ImggenConfig>) {}

  private cfg(): ImggenConfig {
    // 每次现读 ctx.cfg 并归一化，设置页改完立即生效，不用重挂 World。
    return normalizeConfig(this.ctx.cfg);
  }

  private dir(): string {
    return this.cfg().saveDir || join(this.ctx.dataDir, 'imggen');
  }

  private libraryRoot(): string {
    return this.cfg().libraryRoot || join(this.ctx.dataDir, 'imggen-library');
  }

  private presetsFile(): string {
    return join(this.ctx.dataDir, 'imggen-presets.json');
  }

  /** 「云端 / 本地」开关的存储位置，工作室页面点一下改的就是它。 */
  private backendFile(): string {
    return join(this.ctx.dataDir, 'imggen-backend.json');
  }

  /** 现在实际用的后端：工作室的开关优先，没设过就看设置里的 requestStyle。 */
  backend(): Backend {
    const o = readBackend(this.backendFile());
    if (o) return o;
    return this.cfg().requestStyle === 'comfyui' ? 'local' : 'cloud';
  }

  setBackend(b: Backend): void {
    writeBackend(this.backendFile(), b);
  }

  /** 本地出图当前的偏好（工作室/桌宠改的那份）。 */
  comfyPref(): BackendPref {
    return readPref(this.backendFile()) ?? {};
  }

  /** 改偏好：backend / comfyLora / comfyWorkflow，传 undefined 的字段不动。 */
  setComfyPref(patch: BackendPref): BackendPref {
    return writePref(this.backendFile(), patch);
  }

  /** 列出后端档案。 */
  listProfiles() {
    return listProfiles(readPref(this.backendFile()));
  }

  /** 切到某个档案（整组参数一起换）。 */
  switchProfile(name: string) {
    const next = switchProfile(this.backendFile(), name);
    this.log?.info?.('切到后端档案', { name, backend: next.backend });
    return next;
  }

  /** 把当前设置存成档案；key 一起存进 secret 里。 */
  saveProfile(name: string, patch: Record<string, unknown>, key?: string) {
    const clean: Record<string, unknown> = {};
    const strKeys = ['endpoint', 'model', 'requestStyle', 'size', 'comfyUrl', 'comfyArch', 'comfyWorkflow', 'comfyLora', 'comfyUnet', 'comfyClip', 'comfyVae'];
    const isLocal = patch.backend === 'local';
    const cloudOnly = new Set(['endpoint', 'model', 'refMode']);
    for (const k of strKeys) {
      if (isLocal && cloudOnly.has(k)) continue;
      if (typeof patch[k] === 'string' && String(patch[k]).trim()) clean[k] = String(patch[k]).trim();
    }
    if (patch.backend === 'local' || patch.backend === 'cloud') clean.backend = patch.backend;
    if (patch.refMode && ['auto', 'edits', 'json', 'none'].includes(String(patch.refMode))) clean.refMode = patch.refMode;
    if (typeof patch.comfyLoraStrength === 'number' && Number.isFinite(patch.comfyLoraStrength)) clean.comfyLoraStrength = patch.comfyLoraStrength;
    if (Array.isArray(patch.comfyLoras)) clean.comfyLoras = patch.comfyLoras;
    const next = upsertProfile(this.backendFile(), name, clean as never);
    if (key) saveProfileKey(this.dir(), name, key);
    this.log?.info?.('存了后端档案', { name, fields: Object.keys(clean).length, withKey: !!key });
    return next;
  }

  removeProfile(name: string) {
    return removeProfile(this.backendFile(), name);
  }

  /** 出图用的配置：工作室/桌宠的偏好优先，其次是设置页。 */
  private effectiveCfgWith(opts?: { lora?: string; workflow?: string; arch?: 'krea2' | 'anima' | 'moss' }): ImggenConfig {
    const ef = this.effectiveCfg();
    if (opts?.arch) ef.comfyArch = opts.arch;
    if (opts?.workflow !== undefined && String(opts.workflow).trim()) ef.comfyWorkflow = String(opts.workflow).trim();
    const want = String(opts?.lora ?? '').trim();
    if (want) ef.comfyLora = want;
    return ef;
  }

  private effectiveCfg(): ImggenConfig {
    const c = this.cfg();
    const pref = readPref(this.backendFile()) ?? {};
    const out: ImggenConfig = { ...c };

    // 档案里的覆盖项先铺上去（后端各自的接口/模型/参数互不污染）
    const ov = activeOverrides(pref);
    for (const [k, v] of Object.entries(ov)) {
      if (k === 'backend' || k === 'comfyLoras' || v === undefined) continue;
      if (k === 'refMode') out.refMode = v as ImggenConfig['refMode'];
      else if (k === 'requestStyle') out.requestStyle = v as ImggenConfig['requestStyle'];
      else (out as unknown as Record<string, unknown>)[k] = v;
    }

    if (pref.backend === 'local') out.requestStyle = 'comfyui';
    else if (pref.backend === 'cloud' && c.requestStyle === 'comfyui') out.requestStyle = 'auto';
    if (pref.comfyLora !== undefined) out.comfyLora = pref.comfyLora;
    if (pref.comfyWorkflow !== undefined) out.comfyWorkflow = pref.comfyWorkflow;
    if (pref.comfyArch === 'krea2' || pref.comfyArch === 'anima' || pref.comfyArch === 'moss') out.comfyArch = pref.comfyArch;

    // 档案自己的 key 优先（存在 imggen-secret.json 的 profiles 里）
    if (pref.activeProfile) {
      const pk = loadProfileKey(this.dir(), pref.activeProfile);
      if (pk) out.apiKey = pk;
    }

    // 协议端地址自动跟随 SnowLuma（它换端口时不用手改）
    if (out.onebotAutoDiscover !== false) {
      const sl = discoverSnowluma(out.snowlumaConfigDir);
      if (sl) {
        out.onebotHttpUrl = 'http://' + sl.host + ':' + sl.port;
        out.onebotToken = sl.token;
      }
    }
    return out;
  }

  /**
   * 按「角色列表 + 当前架构」收集全部匹配的人物 LoRA（先查人设卡 entry.loras，再兜底 config.characterLoras）。
   */
  private lorasForCharacters(
    c: ImggenConfig,
    names: ReadonlyArray<string>,
    charEntries: ReadonlyArray<Entry>,
  ): { loras: Array<{ file: string; strength: number; trigger?: string; name: string }>; why: string[] } {
    const arch = resolveComfyArch(c);
    const defStr = Number(c.comfyLoraStrength ?? 0.9);
    const out: Array<{ file: string; strength: number; trigger?: string; name: string }> = [];
    const why: string[] = [];
    const seen = new Set<string>();
    const table = Array.isArray(c.characterLoras) ? c.characterLoras : [];

    for (const raw of names) {
      const q = String(raw ?? '').trim();
      if (!q) continue;
      // 1) 优先从参考库人设卡读取绑定
      const entry = charEntries.find((e) => e.name === q || e.id === q || e.aliases.includes(q));
      const bound = entry?.loras?.[arch];
      if (bound?.file && !seen.has(bound.file)) {
        seen.add(bound.file);
        out.push({ file: bound.file, strength: bound.strength ?? defStr, trigger: bound.trigger, name: entry?.name || q });
        why.push(`按人设「${entry?.name || q}」自动配了 ${arch} LoRA`);
        continue;
      }
      // 2) 兜底 config.characterLoras
      const row = table.find((r) => r.names.some((alias) => q === alias || q.includes(alias) || alias.includes(q)));
      const file = row ? (arch === 'anima' ? row.anima : arch === 'moss' ? row.moss : row.krea2) : undefined;
      if (file && !seen.has(file)) {
        seen.add(file);
        out.push({ file, strength: row?.strength ?? defStr, name: q });
        why.push(`按「${q}」自动配了 ${arch} 人物 LoRA`);
      }
    }
    return { loras: out, why };
  }

  /**
   * 把当前模板「要求你选的提示词」列出来：
   * 每个 LoRA 一行（文件名 / 强度 / 触发词），互斥组单独标出来，角色位也标出来。
   */
  private workflowDetail(c: ImggenConfig): string {
    const wf = String(c.comfyWorkflow ?? '').trim();
    if (!wf) return '当前用内置图（没有模板），提示词随便写。';
    let graph: Record<string, { class_type?: string; inputs?: Record<string, unknown> }> = {};
    try {
      graph = JSON.parse(readFileSync(wf, 'utf8')) as typeof graph;
    } catch (e) {
      return '读不到模板：' + String((e as Error)?.message ?? e);
    }
    const rows: string[] = [];
    const holders = new Set<string>();
    for (const [id, node] of Object.entries(graph)) {
      const type = String(node?.class_type ?? '');
      if (type.includes('CLIPTextEncode')) {
        const txt = String(node?.inputs?.text ?? '');
        if (txt.includes('{{prompt}}')) holders.add('{{prompt}}');
        if (txt.includes('{{negative}}')) holders.add('{{negative}}');
        continue;
      }
      if (!type.includes('Lora')) continue;
      const name = String(node?.inputs?.lora_name ?? '').trim();
      const strength = node?.inputs?.strength_model ?? node?.inputs?.strength_clip ?? '';
      if (name.includes('{{')) {
        rows.push('  #' + id + ' 角色位 {{lora}}（强度 ' + String(strength) + '）——填 characters / lora 时自动挂');
        continue;
      }
      const info = findLora(c.comfyModelsDir, name);
      const words = info?.trainedWords ?? [];
      if (!words.length) {
        rows.push('  #' + id + ' ' + basename(name) + ' @' + String(strength) + ' → 无触发词，直接生效');
      } else if (words.length === 1) {
        rows.push('  #' + id + ' ' + basename(name) + ' @' + String(strength) + ' → 触发：' + words[0]);
      } else {
        const show = words.slice(0, 4).join(' / ') + (words.length > 4 ? ' …（共 ' + words.length + ' 个）' : '');
        rows.push('  #' + id + ' ' + basename(name) + ' @' + String(strength) + ' → 互斥，选一个：' + show);
      }
    }
    const head = '模板 ' + basename(wf) + ' 里有 ' + rows.length + ' 个 LoRA：';
    const tail = [
      '  占位符：' + ([...holders].join(' ') || '（没有 {{prompt}}，模板写死的词会盖掉你写的）'),
      '  写 prompt 时互斥组挑一个写进去，程序就不再补默认值；不写就补第一个。',
    ];
    return [head, ...rows, ...tail].join('\n');
  }

  /**
   * 把模板里写死的 LoRA 的触发词捞出来（模板自己没有这个词，得去 LoRA 元数据里查）。
   * mode: artists = 只认 @ 开头的画师 tag；all = 有就补；off = 不补。
   */
  /**
   * 把模板里写死的 LoRA 的触发词捞出来（模板自己没有这个词，得去 LoRA 元数据 / .info 里查）。
   * mode: all（默认）= 有触发词就补；artists = 只补 @ 开头的；off = 不补。
   * filterWords：为 true 时按配置里的屏蔽词表过滤触发词。
   */
  /**
   * 把模板里写死的 LoRA 的触发词捞出来（模板自己没有，得去 LoRA 的 .info / 元数据里查）。
   *
   * mode: all（默认）= 有触发词就补；artists = 只补 @ 开头的；off = 不补。
   * 规则：每个 LoRA 只取一个触发词；作者标的整串提示词只留前两段；@ 开头的排前面。
   */
  /**
   * 把模板里写死的 LoRA 的触发词捞出来（模板自己没有，得去 LoRA 的 .info / 元数据里查）。
   *
   * 关键规则（互斥选项靠这里解决）：
   *   - prompt 里已经出现这个 LoRA 的任意一个触发词 → 整条不补（说明对方自己选了变体）
   *   - 一个都没出现 → 补第一个（@ 开头的画师词优先）
   *
   * mode: all（默认）= 有触发词就补；artists = 只补 @ 开头的；off = 不补。
   */
  private templateTriggers(c: ImggenConfig, promptText = ''): { loras: string[]; triggers: string[] } {
    const mode = String(c.comfyTemplateTriggerMode ?? 'all').toLowerCase();
    const wf = String(c.comfyWorkflow ?? '').trim();
    if (mode === 'off' || !wf) return { loras: [], triggers: [] };
    let graph: Record<string, { class_type?: string; inputs?: Record<string, unknown> }> = {};
    try {
      graph = JSON.parse(readFileSync(wf, 'utf8')) as typeof graph;
    } catch {
      return { loras: [], triggers: [] };
    }
    const loras: string[] = [];
    for (const node of Object.values(graph)) {
      if (!String(node?.class_type ?? '').includes('Lora')) continue;
      const name = String(node?.inputs?.lora_name ?? '').trim();
      if (name && !name.includes('{{')) loras.push(name);
    }
    const filterWords = c.comfyTemplateFilterWords === true;
    // 过滤词表由配置提供（默认空），代码里不内置任何具体词
    const blockWords = String(c.comfyTriggerBlocklist ?? '')
      .split(/[,，\s]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    const blocked = (w: string): boolean => blockWords.some((b) => w.toLowerCase().includes(b));
    const hay = String(promptText ?? '').toLowerCase();
    const picked: string[] = [];

    for (const name of loras) {
      const info = findLora(c.comfyModelsDir, name);
      if (!info) continue;
      const cand = (info.trainedWords.length ? info.trainedWords : [info.mainTrigger])
        .map((x) => String(x ?? '').trim())
        .filter(Boolean);
      if (!cand.length) continue;

      // prompt 里已经点了这个 LoRA 的某个变体 → 整条都不补，别跟对方的选择打架
      const already = cand.some((w) => hay.includes(w.toLowerCase()));
      if (already) continue;
      // 互斥组（同一个 LoRA 的多个变体）：对方哪怕写的是表里没有的形容词
      // ，只要提到了那个核心名词，就当他已经选了，不补默认值
      if (cand.length >= 2) {
        const nouns = new Set(
          cand
            .map((w) => w.toLowerCase().split(/[\s,]+/).filter(Boolean).pop() ?? '')
            .filter((n) => n.length > 3),
        );
        if ([...nouns].some((n) => hay.includes(n))) continue;
      }

      for (const raw of cand) {
        let trig = raw;
        if (mode === 'artists' && !trig.startsWith('@')) continue;
        if (filterWords && blocked(trig)) continue;
        // 作者常把整段提示词塞进 trainedWords，只留前两段
        const parts = trig.split(',').map((x) => x.trim()).filter(Boolean);
        if (parts.length > 2) trig = parts.slice(0, 2).join(', ');
        if (!trig) continue;
        if (picked.some((x) => x.toLowerCase() === trig.toLowerCase())) break;
        picked.push(trig);
        break;
      }
    }

    const artists = picked.filter((x) => x.startsWith('@'));
    const others = picked.filter((x) => !x.startsWith('@'));
    return { loras, triggers: [...artists, ...others] };
  }

  /** 在数据目录写一个 Windows .url 快捷方式，双击就能开工作室页面。 */
  private writeStudioShortcut(url: string): void {
    try {
      const dir = this.dir();
      mkdirSync(dir, { recursive: true });
      const body = '[InternetShortcut]\r\nURL=' + url + '\r\nIconIndex=0\r\n';
      writeFileSync(join(dir, '打开生图工作室.url'), body, { encoding: 'utf8' });
      this.host?.log.info('生图工作室快捷方式已写入', { file: join(dir, '打开生图工作室.url') });
    } catch (e) {
      this.host?.log.warn('生图工作室快捷方式写入失败', { error: String((e as Error)?.message ?? e) });
    }
  }

  private apiKey(c: ImggenConfig): string {
    // 档案里存了 key 就用它的（effectiveCfg 已经写进 c.apiKey，这里再兜一层）
    {
      const pref = readPref(this.backendFile());
      if (pref?.activeProfile) {
        const k = loadProfileKey(this.dir(), pref.activeProfile);
        if (k) return k;
      }
    }
    // 优先级：配置里手填的（旧用法）> 工作室页面存的 > 部署 .env 里的变量
    if (c.apiKey) return c.apiKey;
    const stored = loadSecretKey(this.dir());
    if (stored) return stored;
    const name = c.apiKeySecret || DEFAULTS.apiKeySecret;
    try {
      return this.ctx.secret(name)?.trim() ?? '';
    } catch {
      return '';
    }
  }

  private onebotToken(c: ImggenConfig): string {
    // 自动跟随优先：协议端换了端口/token 也能直接用
    if (c.onebotAutoDiscover !== false) {
      const sl = discoverSnowluma(c.snowlumaConfigDir);
      if (sl && sl.token) return sl.token;
    }
    if (c.onebotToken) return c.onebotToken;
    const name = c.onebotTokenSecret || DEFAULTS.onebotTokenSecret;
    try {
      return this.ctx.secret(name)?.trim() ?? '';
    } catch {
      return '';
    }
  }

  private ensureDir(): string {
    const dir = this.dir();
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 列出已生成的图，新的在前。 */
  private list(): StoredImage[] {
    const root = this.dir();
    const out: StoredImage[] = [];
    const walk = (dir: string, depth: number): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (depth < 2) walk(full, depth + 1);
          continue;
        }
        if (!IMAGE_EXT.test(entry)) continue;
        out.push({ path: full, name: entry, size: st.size, mtime: st.mtimeMs });
      }
    };
    walk(root, 0);
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  /**
   * QQ 世界的图片库目录：优先用配置里手填的 qqImageDir，
   * 否则从部署 config.json 的 worlds.qqbot.imageDir 读（相对路径按部署目录解析）。
   * 读不到就返回空串——那就不复制，调用方也不报错。
   */
  private qqImageDir(): string {
    const c = this.cfg();
    const typed = String(c.qqImageDir ?? '').trim();
    if (typed) return typed;
    try {
      const cfgFile = join(this.ctx.botDir, 'config.json');
      if (!existsSync(cfgFile)) return '';
      const j = JSON.parse(readFileSync(cfgFile, 'utf8')) as { worlds?: { qqbot?: { imageDir?: unknown } } };
      const raw = String(j?.worlds?.qqbot?.imageDir ?? '').trim();
      if (!raw) return join(this.ctx.dataDir, '..', 'images');
      const abs = /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/') ? raw : join(this.ctx.botDir, raw);
      return abs;
    } catch {
      return '';
    }
  }

  /**
   * 把一张图复制进 QQ 的图片库，返回可以直接塞进 qq_send 的 `[图片:文件名]` 标记。
   * 失败就返回空串（不影响出图本身）。
   */
  private mirrorToQq(file: string): string {
    if (this.cfg().copyToQqImageDir === false) return '';
    const dir = this.qqImageDir();
    if (!dir) return '';
    try {
      mkdirSync(dir, { recursive: true });
      // QQ 世界是按文件名找的，名字里不能带目录分隔符；用原文件名的最后一段
      const name = basename(file);
      const dst = join(dir, name);
      if (!existsSync(dst)) copyFileSync(file, dst);
      return '[图片:' + name + ']';
    } catch {
      return '';
    }
  }

  private save(bytes: Buffer, ext: string): string {
    const root = this.ensureDir();
    const now = new Date();
    const day = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
    const dir = join(root, day);
    mkdirSync(dir, { recursive: true });
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    const stamp = pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    const file = join(dir, 'img-' + stamp + '-' + hash + '.' + ext);
    writeFileSync(file, bytes);
    return file;
  }

  /** 按文件名或路径找一张已存的图；只认目录里的文件，所以不存在越权读盘。 */
  private resolveStored(name: string): StoredImage | null {
    const files = this.list();
    if (!files.length) return null;
    const q = String(name ?? '').trim();
    if (!q) return files[0]!;
    const norm = q.replace(/\\/g, '/');
    const byPath = files.find((f) => f.path.replace(/\\/g, '/').endsWith(norm));
    if (byPath) return byPath;
    const base = norm.split('/').pop() ?? norm;
    return files.find((f) => f.name === base) ?? files.find((f) => f.name.toLowerCase() === base.toLowerCase()) ?? null;
  }

  /**
   * 出图主流程：解析条目 → 组合提示词 → 调接口 → 存盘。
   * 聊天工具和工作室网页共用这一段，保证两边行为一致。
   */
  private enqueueLocal<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.drawQueue.then(fn, fn);
    this.drawQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 开一个后台出图任务：立刻返回，画完自己发（本地 ComfyUI 自动 FIFO 串行排队）。 */
  private startDrawJob(opts: DrawOptions, sendArgs: Record<string, unknown>): DrawJob {
    const id = 'draw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const job: DrawJob = { id, startedAt: Date.now(), status: 'running', paths: [], note: '' };
    if (this.jobs.size >= 20) {
      const oldest = [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
      if (oldest) this.jobs.delete(oldest.id);
    }
    this.jobs.set(id, job);

    const ac = new AbortController();
    this.jobAborts.set(id, ac);
    void this.enqueueLocal(async () => {
      try {
        const r = await this.draw({ ...opts, signal: ac.signal });
        if (!r.ok) {
          job.status = 'failed';
          job.note = r.message;
          await this.notifyJobDone(job, '');
          return;
        }
        job.paths = r.paths;
        job.note = r.message;
        const sent = await this.sendTo(sendArgs, r.images, this.cfg());
        job.note += sent.note;
        job.status = 'done';
        await this.notifyJobDone(job, sent.note);
      } catch (e) {
        job.status = 'failed';
        job.note = String((e as Error)?.message ?? e);
        await this.notifyJobDone(job, '');
      } finally {
        this.jobAborts.delete(id);
      }
    });

    return job;
  }

  /**
   * 后台任务结束后，往会话里推一条内部事件。
   * 不这么做的话，Coo 只知道自己「交出去了」，图什么时候画好、发没发出去它都不知道，
   * 得等用户提醒才反应。
   */
  private async notifyJobDone(job: DrawJob, sentNote: string): Promise<void> {
    const host = this.host;
    if (!host?.pushEvent) return;
    const secs = Math.round((Date.now() - job.startedAt) / 1000);
    const lines: string[] = [];
    if (job.status === 'done') {
      lines.push('【生图完成】后台任务 ' + job.id + ' 画好了，用时 ' + secs + ' 秒。');
      if (job.paths.length) lines.push('图片：\n' + job.paths.join('\n'));
      if (sentNote) lines.push('发送：' + sentNote.replace(/^\n*/, ''));
      else lines.push('发送：没发（send=false 或没配目标），需要时用 imggen_send。');
      lines.push('可以直接跟用户说画好了；要再发一次用 imggen_send。');
    } else {
      lines.push('【生图失败】后台任务 ' + job.id + ' 没画出来，用时 ' + secs + ' 秒。');
      lines.push('原因：' + (job.note || '未知'));
      lines.push('可以跟用户说明原因；换个描述或稍后重试。');
    }
    try {
      await host.pushEvent(
        {
          type: 'imggen.draw.done',
          ts: new Date().toISOString(),
          source: 'imggen',
          origin: 'internal',
          senderKey: 'imggen',
          text: lines.join('\n'),
          meta: { jobId: job.id, status: job.status, paths: job.paths },
        },
        { trigger: 'debounce' },
      );
    } catch (e) {
      this.host?.log?.warn?.('生图完成通知推送失败', { error: String((e as Error)?.message ?? e) });
    }
  }

  /** 任务列表（新的在前）。 */
  private listJobs(limit: number): DrawJob[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  }

  private async draw(opts: DrawOptions): Promise<DrawResult> {
    const c = this.cfg();
    let prompt = String(opts.prompt ?? '').trim();
    if (!prompt) return { ok: false, message: '没给要画什么，prompt 是空的。', paths: [], images: [] };

    const key = this.apiKey(c);
    // 走本地 ComfyUI 不需要 API Key，别在这儿拦。
    if (!key && this.effectiveCfg().requestStyle !== 'comfyui') {
      return {
        ok: false,
        message: '还没配生图 API Key，现在画不了。请在「设置 → 生图工作室」里填 API Key，或把 key 写进部署 .env 的 ' + c.apiKeySecret + '，保存后再试。',
        paths: [],
        images: [],
      };
    }

    const lib = scanLibrary(this.libraryRoot());
    const { presets } = loadPresets(this.presetsFile());
    const chars = findEntries(lib, opts.characters ?? [], 'characters');
    const outfits = findEntries(lib, opts.outfits ?? [], 'outfits');
    const scenes = findEntries(lib, opts.scene ? [opts.scene] : [], 'scenes');
    const props = findEntries(lib, opts.props ?? [], 'props');

    const efBase = this.effectiveCfgWith({ lora: opts.lora, workflow: opts.workflow, arch: opts.arch });
    const prefNow = readPref(this.backendFile());
    const explicitLoras: Array<{ file: string; strength?: number }> = [];
    if (opts.loras?.length) {
      for (const x of opts.loras) {
        if (typeof x === 'string' && x.trim()) explicitLoras.push({ file: x.trim() });
        else if (x && typeof x === 'object' && x.file) explicitLoras.push({ file: String(x.file).trim(), strength: x.strength });
      }
    } else if (String(opts.lora ?? '').trim()) {
      explicitLoras.push({ file: String(opts.lora).trim(), strength: efBase.comfyLoraStrength });
    }

    const autoChar = explicitLoras.length
      ? { loras: [] as Array<{ file: string; strength: number; trigger?: string; name: string }>, why: [] as string[] }
      : this.lorasForCharacters(efBase, (opts.characters ?? []).map(String), chars.found);

    const activeLoras: Array<{ file: string; strength: number; trigger?: string; name?: string }> = explicitLoras.length
      ? explicitLoras.map((x) => ({ file: x.file, strength: x.strength ?? efBase.comfyLoraStrength }))
      : autoChar.loras.length
        ? autoChar.loras
        : (prefNow?.comfyLoras?.length
            ? prefNow.comfyLoras.map((x) => ({ file: x.file, strength: x.strength ?? efBase.comfyLoraStrength }))
            : (efBase.comfyLora ? [{ file: efBase.comfyLora, strength: efBase.comfyLoraStrength }] : []));

    const drawNotes: string[] = [...autoChar.why];

    // 模板里写死的 LoRA：把它们的触发词补上
    {
      const tt = this.templateTriggers(efBase, prompt);
      const miss = tt.triggers.filter((x) => !prompt.toLowerCase().includes(x.toLowerCase())).slice(0, 6);
      if (miss.length) {
        prompt = miss.join(', ') + ', ' + prompt;
        drawNotes.push('模板自带 LoRA 的触发词：' + miss.join('、'));
      }
    }

    // 所有已挂角色/画师 LoRA 的触发词全部检查并补全
    for (const item of activeLoras) {
      const info = findLora(efBase.comfyModelsDir, item.file);
      const trig = String(item.trigger || info?.mainTrigger || '').trim();
      if (trig && !prompt.toLowerCase().includes(trig.toLowerCase())) {
        prompt = trig + ', ' + prompt;
        drawNotes.push('已自动补触发词「' + trig + '」（' + item.file + '）');
      }
    }

    // 本地纯提示词模式
    const localPlain = this.backend() === 'local' && this.cfg().comfyPlainPrompt !== false;
    if (localPlain) {
      const size = String(opts.size ?? '').trim() || efBase.size;
      const count = Math.min(4, Math.max(1, Math.round(Number(opts.count ?? 1)) || 1));
      const startedLocal = Date.now();
      let localImages: Array<{ bytes: Buffer; ext: string; note?: string }>;
      const archNow = resolveComfyArch(efBase);
      let switchNote = '';
      this.lastSwitchNote = '';

      const resident = await detectResidentArch(efBase.comfyUrl);
      if (efBase.comfyRestartOnArchSwitch !== false && resident && resident !== archNow) {
        const wr = await restartComfy({
          comfyUrl: efBase.comfyUrl,
          launchCommand: String(efBase.comfyLaunchCommand ?? ''),
          logFile: 'H:\\AI\\ComfyUI\\run-log.txt',
          timeoutMs: Number(efBase.comfyRestartTimeoutMs ?? 90_000),
        });
        if (!wr.ok) {
          this.lastError = wr.detail;
          return {
            ok: false,
            message: '切换本地模型失败：' + wr.detail + '。ComfyUI 现在跑的是 ' + resident
              + '，要画 ' + archNow + ' 需要重启它；请手动启动后再试。',
            paths: [],
            images: [],
            composed: null as never,
          };
        }
        switchNote = '\n⏳ 刚把本地模型从 ' + resident + ' 换成 ' + archNow + '，ComfyUI 重启了（'
          + Math.round(wr.ms / 1000) + ' 秒）。**第一张还要 20~40 秒装载模型，这是正常的，别重画、也别当成失败**。';
        drawNotes.push('已从 ' + resident + ' 切到 ' + archNow + '（重启 ComfyUI ' + Math.round(wr.ms / 1000) + ' 秒）');
        this.lastSwitchNote = switchNote;
      } else {
        const freed = await freeComfyMemory(efBase);
        if (!freed) this.log?.warn?.('清显存失败（不影响出图）', { arch: archNow });
      }
      this.lastArch = archNow;

      if (activeLoras.length) {
        const list = listComfyLoras(efBase.comfyModelsDir);
        if (list.length) {
          for (const item of activeLoras) {
            if (!list.includes(item.file)) {
              const near = list.filter((n) => n.toLowerCase().includes(item.file.toLowerCase().slice(0, 4))).slice(0, 5);
              return {
                ok: false,
                message: '没有这个 LoRA：' + item.file + (near.length ? '。差不多的有：' + near.join('、') : '（imggen_comfy list 可以查全部）'),
                paths: [],
                images: [],
                composed: null as never,
              };
            }
          }
        }
      }

      let directorNote = '';
      let finalLocalPrompt = prompt;
      let finalNeg = opts.negative;
      if ((archNow === 'krea2' || archNow === 'moss') && efBase.comfyPromptDirector !== 'off') {
        const dirKey = String(efBase.directorApiKey || '').trim()
          || (efBase.directorApiKeySecret ? String(process.env[efBase.directorApiKeySecret] ?? '').trim() : '');
        const dirRes = await enhancePrompt({
          prompt,
          arch: archNow,
          mode: efBase.comfyPromptDirector,
          baseUrl: efBase.directorBaseUrl,
          model: efBase.directorModel,
          apiKey: dirKey,
          characters: opts.characters,
          characterDetails: chars.found.map((e) => ({
            name: e.name,
            desc: e.desc,
            trigger: e.loras?.[archNow]?.trigger || findLora(efBase.comfyModelsDir, e.loras?.[archNow]?.file ?? '')?.mainTrigger,
          })),
          situation: opts.situation,
        });
        finalLocalPrompt = dirRes.prompt;
        if (!finalNeg && dirRes.negative) finalNeg = dirRes.negative;
        directorNote = dirRes.note;
      }

      try {
        localImages = await generateImages({
          cfg: efBase,
          key: '',
          prompt: finalLocalPrompt,
          size,
          count,
          loras: activeLoras.map((l) => ({ file: l.file, strength: l.strength })),
          negative: finalNeg,
          steps: opts.steps,
          cfgScale: opts.cfgScale,
          sampler: opts.sampler,
          scheduler: opts.scheduler,
          seed: opts.seed,
          refs: [],
          signal: opts.signal,
        });
      } catch (e) {
        const msg = e instanceof GenError ? e.message : String((e as Error)?.message ?? e);
        this.lastError = msg;
        return { ok: false, message: '生成失败：' + msg, paths: [], images: [], composed: null as never };
      }
      this.lastError = '';
      const secs = (Date.now() - startedLocal) / 1000;
      const paths = localImages.map((img) => this.save(img.bytes, img.ext));
      const qqMarks = paths.map((p) => this.mirrorToQq(p)).filter((m) => !!m);
      const dims = localImages.map((img) => imageSize(img.bytes)).filter((d): d is { w: number; h: number } => !!d).map((d) => d.w + 'x' + d.h);
      const totalLocal = localImages.reduce((n, img) => n + img.bytes.length, 0);
      const head = '画好了 ' + localImages.length + ' 张'
        + (dims.length ? '（' + dims.join(' / ') + '）' : '')
        + '，共 ' + kb(totalLocal) + '，用时 ' + secs.toFixed(1) + ' 秒。';
      const noteLine = [...drawNotes, ...localImages.map((img) => img.note).filter((n): n is string => !!n)].filter(Boolean).join('；');
      const plainNote = '\n本地模式（' + archLabel(archNow) + '，LoRA ' + activeLoras.length + ' 个）'
        + (directorNote ? '；' + directorNote : '')
        + (noteLine ? '；' + noteLine : '');
      return {
        ok: true,
        message: head + switchNote + plainNote
          + (qqMarks.length ? '\n发 QQ 可以直接贴：' + qqMarks.join(' ') : '')
          + '\n存到：\n' + paths.join('\n'),
        paths,
        images: localImages,
        composed: null as never,
      };
    }

    const composed = compose({
      prompt,
      situation: opts.situation,
      expression: opts.expression,
      pose: opts.pose,
      shot: opts.shot,
      light: opts.light,
      characters: chars.found,
      outfits: outfits.found,
      scenes: scenes.found,
      props: props.found,
      presets,
      maxRefs: c.maxRefs,
    });

    const size = String(opts.size ?? '').trim() || c.size;
    const count = Math.min(4, Math.max(1, Math.round(Number(opts.count ?? 1)) || 1));
    const started = Date.now();
    let images: Array<{ bytes: Buffer; ext: string }>;
    try {
      images = await generateImages({
        cfg: efBase,
        key,
        prompt: composed.prompt,
        size,
        count,
        refs: composed.refs.map((r) => r.path),
        signal: opts.signal,
      });
    } catch (e) {
      const msg = e instanceof GenError ? e.message : String((e as Error)?.message ?? e);
      this.lastError = msg;
      return { ok: false, message: '生成失败：' + msg, paths: [], images: [], composed };
    }
    this.lastError = '';
    const seconds = (Date.now() - started) / 1000;
    const paths = images.map((img) => this.save(img.bytes, img.ext));
    const qqMarks = paths.map((p) => this.mirrorToQq(p)).filter((m) => !!m);

    const dims = images
      .map((img) => imageSize(img.bytes))
      .filter((d): d is { w: number; h: number } => !!d)
      .map((d) => d.w + 'x' + d.h);
    const total = images.reduce((n, img) => n + img.bytes.length, 0);

    const used: string[] = [];
    if (composed.usedKeywords.length) {
      used.push('关键词：' + composed.usedKeywords.map((k) => k.value).join(' / '));
    }
    const refNames = composed.refs.map((r) => r.name);
    if (refNames.length) used.push('参考图 ' + refNames.length + ' 张：' + refNames.join('、'));
    else if (c.maxRefs > 0) used.push('没用参考图（纯文字生成）');
    const missingNote = chars.missing.length || outfits.missing.length || scenes.missing.length || props.missing.length
      ? '\n库里没找到：' + [...chars.missing, ...outfits.missing, ...scenes.missing, ...props.missing].join('、')
      : '';
    const keywordMissing = composed.missing.length ? '\n词表里没找到（已原样当描写）：' + composed.missing.join('、') : '';
    const noImage = composed.noImage.length ? '\n这些条目还没有参考图：' + composed.noImage.join('、') : '';

    const head = '画好了 ' + images.length + ' 张'
      + (dims.length ? '（' + dims.join(' / ') + '）' : '')
      + '，共 ' + kb(total) + '，用时 ' + seconds.toFixed(1) + ' 秒。';
    const body = (used.length ? '\n' + used.join('\n') : '') + missingNote + keywordMissing + noImage;
    const tail = (qqMarks.length ? '\n发 QQ 可以直接贴：' + qqMarks.join(' ') : '')
      + '\n存到：\n' + paths.join('\n');

    return { ok: true, message: head + body + tail, paths, images, composed };
  }

  /** 把 http(s) 图片下载到临时文件，给「从链接加进参考库」用。 */
  private async downloadToTemp(url: string): Promise<string> {
    const c = this.cfg();
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(25_000), headers: { 'user-agent': 'Mozilla/5.0 Coopanion-imggen' } });
    } catch (e) {
      throw new Error('下载失败：' + String((e as Error)?.message ?? e));
    }
    if (!res.ok) throw new Error('下载失败：HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > Math.min(c.maxBytes, 12_000_000)) throw new Error('图片太大（' + kb(buf.length) + '）');
    const ext = sniffImage(buf);
    if (!ext) throw new Error('链接不是图片');
    const dir = join(tmpdir(), 'imggen-studio');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'dl-' + Date.now().toString(36) + '.' + ext);
    writeFileSync(file, buf);
    return file;
  }

  private async libraryTool(args: Record<string, unknown>): Promise<ToolOutcome | string> {
    const root = this.libraryRoot();
    const action = String(args.action ?? 'list');
    const catRaw = String(args.category ?? '').trim();
    const category = (CATEGORIES as readonly string[]).includes(catRaw) ? (catRaw as Category) : null;
    const name = String(args.name ?? '').trim();
    const lib = scanLibrary(root);

    if (action === 'list') {
      const cats = category ? [category] : [...CATEGORIES];
      const blocks = cats.map((c) => {
        const items = lib.byCategory[c];
        if (!items.length) return CATEGORY_LABEL[c] + '：空';
        return CATEGORY_LABEL[c] + '（' + items.length + '）：\n' + items.map((e) => {
          const bits = [
            e.aliases.length ? '别名 ' + e.aliases.join('/') : '',
            e.tags.length ? '标签 ' + e.tags.join('、') : '',
            e.images.length ? e.images.length + ' 张图' : '无图',
          ].filter(Boolean);
          const ctx = formatOutfitByContext(e.outfitByContext);
          const extra = [
            e.defaultOutfit ? '默认服饰：' + e.defaultOutfit : '',
            ctx ? '情境穿搭：' + ctx : '',
          ].filter(Boolean);
          return '  ' + e.name + '（' + bits.join('；') + '）' + (e.desc ? '：' + e.desc.slice(0, 40) : '')
            + (extra.length ? '\n      ' + extra.join('\n      ') : '');
        }).join('\n');
      });
      return '参考库 ' + root + '\n' + blocks.join('\n');
    }

    if (action === 'get') {
      if (!name) return { text: '要看哪个条目？给个名字。', failed: true };
      const found = findEntries(lib, [name], category).found[0];
      if (!found) return { text: '库里没有「' + name + '」。用 imggen_library action=list 看看有哪些。', failed: true };
      const e = found;
      return [
        '【' + CATEGORY_LABEL[e.category] + '】' + e.name + (e.aliases.length ? '（别名：' + e.aliases.join('、') + '）' : ''),
        e.tags.length ? '标签：' + e.tags.join('、') : '',
        e.desc ? '外观描述：' + e.desc : '',
        e.persona ? '人设：' + e.persona : '',
        e.expressions ? '神态特点：' + e.expressions : '',
        e.defaultOutfit ? '默认服饰：' + e.defaultOutfit : '',
        formatOutfitByContext(e.outfitByContext) ? '情境穿搭：' + formatOutfitByContext(e.outfitByContext) : '',
        '参考图：' + (e.images.length ? e.images.join('、') : '（没有）'),
        '路径：' + e.dir,
      ].filter(Boolean).join('\n');
    }

    if (action === 'add') {
      if (!category) return { text: 'add 要给 category：characters / outfits / scenes / props。', failed: true };
      if (!name) return { text: 'add 要给 name（条目的名字）。', failed: true };
      const problems: string[] = [];
      const file = String(args.file ?? '').trim();
      const images: string[] = [];
      if (file) {
        if (/^https?:\/\//i.test(file)) {
          try {
            images.push(await this.downloadToTemp(file));
          } catch (e) {
            problems.push(String((e as Error)?.message ?? e));
          }
        } else if (existsSync(file)) images.push(file);
        else problems.push('这个路径没有文件：' + file);
      }
      const id = addEntry(root, {
        category,
        name,
        desc: String(args.description ?? ''),
        persona: String(args.persona ?? ''),
        expressions: String(args.expressions ?? ''),
        defaultOutfit: String(args.defaultOutfit ?? ''),
        outfitByContext: parseOutfitByContext(args.outfitByContext),
        aliases: Array.isArray(args.aliases) ? args.aliases.map(String) : [],
        tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        images,
      }, problems);
      return '已加进' + CATEGORY_LABEL[category] + '库：' + name + '（id ' + id + '，参考图 ' + images.length + ' 张）'
        + (problems.length ? '\n注意：' + problems.join('；') : '')
        + '\n目录：' + join(root, category, id);
    }

    if (action === 'update') {
      if (!category || !name) return { text: 'update 要给 category 和 name。', failed: true };
      const found = findEntries(lib, [name], category).found[0];
      if (!found) return { text: '库里没有「' + name + '」。', failed: true };
      const patch: Record<string, unknown> = {};
      if (args.description !== undefined) patch.desc = String(args.description);
      if (args.persona !== undefined) patch.persona = String(args.persona);
      if (args.expressions !== undefined) patch.expressions = String(args.expressions);
      if (args.defaultOutfit !== undefined) patch.defaultOutfit = String(args.defaultOutfit);
      if (args.outfitByContext !== undefined) patch.outfitByContext = parseOutfitByContext(args.outfitByContext);
      if (Array.isArray(args.aliases)) patch.aliases = args.aliases.map(String);
      if (Array.isArray(args.tags)) patch.tags = args.tags.map(String);
      if (!Object.keys(patch).length) return { text: '没给要改的字段。', failed: true };
      const updated = updateEntry(root, found.id, category, patch);
      return updated ? '已更新「' + updated.name + '」：' + Object.keys(patch).join('、') : { text: '更新失败，条目可能刚被删了。', failed: true };
    }

    if (action === 'remove') {
      if (!category || !name) return { text: 'remove 要给 category 和 name。', failed: true };
      const found = findEntries(lib, [name], category).found[0];
      if (!found) return { text: '库里没有「' + name + '」。', failed: true };
      const where = removeEntry(root, found.id, category);
      return where ? '已把「' + found.name + '」挪进回收站：' + where : { text: '删除失败。', failed: true };
    }

    return { text: '不认识的 action：' + action + '（可用 list / get / add / update / remove）', failed: true };
  }

  envPromptVars(): Record<string, string> {
    const c = this.cfg();
    const hasKey = !!this.apiKey(c);
    const status = !hasKey
      ? '还没配 API Key，画不了图（设置 → 生图工作室 → API Key）'
      : this.lastError
        ? '上次出错：' + this.lastError
        : '可用，模型 ' + c.model;
    const lib = scanLibrary(this.libraryRoot());
    const { presets } = loadPresets(this.presetsFile());
    return {
      'imggen.backend': this.backend() === 'local'
        ? '本地 ComfyUI（纯提示词模式，自己写完整英文提示词，参考库用不上）'
        : '云端接口（可以用参考库和关键词，走中文 compose）',
      'imggen.model': this.backend() === 'local' ? (c.comfyWorkflow ? '本地 ComfyUI：' + c.comfyWorkflow : '本地 ComfyUI：内置工作流') : c.model + '（' + c.endpoint + '）',
      'imggen.dir': this.dir(),
      'imggen.target': c.defaultTo || '（没配）',
      'imggen.status': status + '；协议端 ' + (this.ping.ok ? '在线 ' + this.ping.detail : '未连上：' + this.ping.detail),
      'imggen.library': catalogText(lib, 30, c.libraryDetail),
      'imggen.keywords': keywordText(presets),
      'imggen.studio': this.studioUrl ?? '（没开）',
    };
  }

  private async sendTo(args: Record<string, unknown>, images: ReadonlyArray<{ bytes: Buffer }>, c: ImggenConfig): Promise<{ ok: boolean; note: string }> {
    const wantSend = args.send === undefined ? c.autoSend : args.send !== false;
    if (!wantSend) return { ok: true, note: '\n按你的要求只存了文件，没发 QQ；要发用 imggen_send。' };
    const target = parseTarget(String(args.to ?? '').trim() || c.defaultTo);
    if (!target) return { ok: false, note: '\n没发出去：发送目标没配好（defaultTo / to 都不是 private:QQ号 或 group:群号）。' };
    const r = await sendImages(c, this.onebotToken(c), target, images, String(args.caption ?? ''));
    if (!r.ok) {
      this.ping = { ok: false, detail: r.detail };
      this.lastError = r.detail;
      return { ok: false, note: '\n没发出去：' + r.detail };
    }
    return { ok: true, note: '\n' + r.detail + '（' + describeTarget(target) + '）。' };
  }

  tools(): ToolDef[] {
    const draw: ToolDef = {
      ...decl('imggen_draw'),
      handler: async (args, call) => {
        const opts = {
          prompt: String(args.prompt ?? ''),
          situation: args.situation ? String(args.situation) : undefined,
          expression: args.expression ? String(args.expression) : undefined,
          pose: args.pose ? String(args.pose) : undefined,
          shot: args.shot ? String(args.shot) : undefined,
          light: args.light ? String(args.light) : undefined,
          characters: Array.isArray(args.characters) ? args.characters.map(String) : [],
          lora: typeof args.lora === 'string' ? args.lora : undefined,
          loras: Array.isArray(args.loras) ? args.loras.map(String) : undefined,
          workflow: typeof args.workflow === 'string' ? args.workflow : undefined,
          arch: (args.arch === 'krea2' || args.arch === 'anima' || args.arch === 'moss') ? args.arch : undefined,
          outfits: Array.isArray(args.outfits) ? args.outfits.map(String) : [],
          scene: args.scene ? String(args.scene) : undefined,
          props: Array.isArray(args.props) ? args.props.map(String) : [],
          size: args.size ? String(args.size) : undefined,
          count: Number(args.count ?? 1),
          signal: call?.signal,
        };

        // 本地出图很慢：开了后台开关就先把工具交回去，画完自己发，不堵住对话。
        if (this.cfg().asyncDraw && this.backend() === 'local') {
          const job = this.startDrawJob(opts, args as Record<string, unknown>);
          return {
            text: '已经开工了（任务 ' + job.id + '），本地出图大概要一到两分钟。'
              + '这期间可以正常聊别的，画好会自动发出去；想确认进度就用 imggen_jobs。',
          } as ToolOutcome;
        }

        const r = await this.draw(opts);
        if (!r.ok) {
          call?.log?.warn?.('生图失败', { error: r.message });
          return { text: (this.lastSwitchNote ? this.lastSwitchNote + '\n' : '') + r.message, failed: true } as ToolOutcome;
        }
        const sent = await this.sendTo(args, r.images, this.cfg(), r.paths);
        return { text: (this.lastSwitchNote ? this.lastSwitchNote + '\n' : '') + r.message + sent.note, failed: !sent.ok } as ToolOutcome;
      },
    };

    const comfy: ToolDef = {
      ...decl('imggen_comfy'),
      handler: async (args) => {
        const c = this.cfg();
        const pref = this.comfyPref();
        const ef = this.effectiveCfg();
        const action = String(args.action ?? 'status');

        if (action === 'workflow') {
          return { text: this.workflowDetail(ef) } as ToolOutcome;
        }

        if (action === 'freeMemory') {
          const ok = await freeComfyMemory(ef);
          return { text: ok ? '已向 ComfyUI 发送释放显存指令。' : '释放显存失败（ComfyUI 可能未启动）。', failed: !ok } as ToolOutcome;
        }

        if (action === 'interrupt') {
          for (const ac of this.jobAborts.values()) ac.abort();
          const ok = await interruptComfy(ef.comfyUrl);
          return { text: ok ? '已中断 ComfyUI 当前生成任务。' : '中断失败（ComfyUI 可能未启动）。', failed: !ok } as ToolOutcome;
        }

        if (action === 'restart') {
          const wr = await restartComfy({
            comfyUrl: ef.comfyUrl,
            launchCommand: String(ef.comfyLaunchCommand ?? ''),
            logFile: 'H:\\AI\\ComfyUI\\run-log.txt',
            timeoutMs: Number(ef.comfyRestartTimeoutMs ?? 90_000),
          });
          if (!wr.ok) return { text: '重启失败：' + wr.detail, failed: true } as ToolOutcome;
          const after = await detectResidentArch(ef.comfyUrl);
          return {
            text: 'ComfyUI 已重启（' + Math.round(wr.ms / 1000) + ' 秒）。'
              + (after ? '\n现在驻留：' + after : '\n（还没跑过图，驻留架构未知）'),
          } as ToolOutcome;
        }

        if (action === 'list') {
          const allLoras = listComfyLoras(c.comfyModelsDir);
          const wfs = listComfyWorkflowsDetailed(c.comfyWorkflowDir);
          const parts: string[] = [];
          const archNow0 = resolveComfyArch(ef);
          // 角色 LoRA 单独列在最前面
          const roleRows: string[] = [];
          for (const row of (Array.isArray(c.characterLoras) ? c.characterLoras : [])) {
            const file = archNow0 === 'anima' ? row.anima : archNow0 === 'moss' ? row.moss : row.krea2;
            if (!file || !allLoras.includes(file)) continue;
            roleRows.push('  ' + row.names.slice(0, 3).join(' / ') + ' → ' + file);
          }
          if (roleRows.length) {
            parts.push('角色 LoRA（画这些角色时自动挂，不用你挑；当前架构 ' + archNow0 + '）：\n' + roleRows.join('\n'));
          }
          // 带上触发词：画师 LoRA 靠 `@画师名` 触发，桌宠得看得见
          const catalog = scanLoraCatalog(c.comfyModelsDir);
          const lineOf = (name: string): string => {
            const info = catalog.find((x) => x.name === name);
            return info ? formatLoraLine(info) : name;
          };
          const q = String(args.q ?? '').trim().toLowerCase();
          const picked = q
            ? allLoras.filter((n) => {
                if (n.toLowerCase().includes(q)) return true;
                const info = catalog.find((x) => x.name === n);
                return !!info && (info.trigger.toLowerCase().includes(q) || info.arch.toLowerCase() === q);
              })
            : allLoras;
          const cap = 30;
          const shown = picked.slice(0, cap).map(lineOf);
          parts.push(!allLoras.length
            ? '没扫到 LoRA。检查设置里的「ComfyUI models 目录」（现在是 ' + c.comfyModelsDir + '）。'
            : (q
              ? '匹配「' + q + '」的 LoRA（' + picked.length + ' 个）：\n' + shown.join('\n') + (picked.length > cap ? '\n…还有 ' + (picked.length - cap) + ' 个，用 q=关键词 缩小范围' : '')
              : '全部 LoRA（' + allLoras.length + ' 个，当前挂：' + (ef.comfyLora || '（不挂）') + '）：\n' + shown.join('\n')
                + (allLoras.length > cap ? '\n…只列前 ' + cap + ' 个；其它用 q=关键词 过滤（比如 q=anima、q=style）' : '')));
          if (wfs.length) {
            const archNow = resolveComfyArch(ef);
            const mine = wfs.filter((w) => w.arch === archNow || w.arch === 'unknown');
            const other = wfs.filter((w) => w.arch !== archNow && w.arch !== 'unknown');
            const fmt = (list: typeof wfs) => list.map((w) => '  ' + w.name + '（' + archLabel(w.arch) + '）').join('\n');
            const lines = [
              '可用工作流（' + wfs.length + ' 个，当前模型 ' + archLabel(archNow)
                + '，正在用：' + (ef.comfyWorkflow ? basename(ef.comfyWorkflow) : '内置' + archLabel(archNow) + '图') + '）',
            ];
            if (mine.length) lines.push('能用（' + mine.length + '）：\n' + fmt(mine));
            if (other.length) lines.push('当前架构不能用（' + other.length + '，切模型才能用）：\n' + fmt(other));
            parts.push(lines.join('\n'));
          } else {
            parts.push('工作流模板目录里没有 json（现在是 ' + c.comfyWorkflowDir + '）。');
          }
          return { text: parts.join('\n\n') } as ToolOutcome;
        }

        if (action === 'profiles') {
          const list = this.listProfiles();
          if (!list.length) {
            return {
              text: '还没有后端档案。用 imggen_comfy saveProfile 存一份（比如 profile=cloud-ark），之后就能整组切换。',
            } as ToolOutcome;
          }
          const lines = list.map((p) => {
            const bits: string[] = [];
            if (p.profile.backend) bits.push(p.profile.backend);
            if (p.profile.endpoint) bits.push(p.profile.endpoint);
            if (p.profile.model) bits.push(p.profile.model);
            if (p.profile.comfyWorkflow) bits.push(basename(p.profile.comfyWorkflow));
            return (p.active ? '▶ ' : '  ') + p.name + '（' + bits.join(' | ') + '）';
          });
          return { text: '后端档案：\n' + lines.join('\n') } as ToolOutcome;
        }

        if (action === 'useProfile') {
          const name = String(args.profile ?? '').trim();
          if (!name) return { text: 'useProfile 要带 profile（档案名）。', failed: true } as ToolOutcome;
          try {
            const next = this.switchProfile(name);
            const ov = next.profiles?.[name] ?? {};
            return {
              text: '已切到档案 ' + name + '（' + (ov.backend ?? next.backend ?? '未标后端') + '）。'
                + (ov.endpoint ? '\n接口：' + ov.endpoint : '')
                + (ov.model ? '\n模型：' + ov.model : '')
                + (ov.comfyWorkflow ? '\n工作流：' + basename(ov.comfyWorkflow) : ''),
            } as ToolOutcome;
          } catch (e) {
            return { text: String((e as Error)?.message ?? e), failed: true } as ToolOutcome;
          }
        }

        if (action === 'saveProfile') {
          const name = String(args.profile ?? '').trim();
          if (!name) return { text: 'saveProfile 要带 profile（档案名）。', failed: true } as ToolOutcome;
          const ef = this.effectiveCfg();
          this.saveProfile(name, {
            backend: this.backend(),
            endpoint: ef.endpoint,
            model: ef.model,
            refMode: ef.refMode,
            size: ef.size,
            comfyUrl: ef.comfyUrl,
            comfyWorkflow: ef.comfyWorkflow,
            comfyLora: ef.comfyLora,
            comfyLoraStrength: ef.comfyLoraStrength,
            comfyUnet: ef.comfyUnet,
            comfyClip: ef.comfyClip,
            comfyVae: ef.comfyVae,
          }, typeof args.apiKey === 'string' ? args.apiKey : undefined);
          return {
            text: '已存档案 ' + name + '（' + this.backend()
              + (typeof args.apiKey === 'string' && args.apiKey ? '，含 key' : '')
              + '）。之后 useProfile 就能整组切过去。',
          } as ToolOutcome;
        }

        if (action === 'set') {
          const archNow = resolveComfyArch(this.effectiveCfg());
          const archNext = (args.model === 'anima' || args.model === 'krea2' || args.model === 'moss') ? args.model : archNow;
          if (args.model && archNext !== archNow) {
            const freed = await freeComfyMemory(this.effectiveCfg());
            this.log?.info?.('切换架构，先卸载旧模型', { from: archNow, to: archNext, freed });
          }
          const patch: BackendPref = {};
          if (args.lora !== undefined) patch.comfyLora = String(args.lora).trim();
          if (Array.isArray(args.loras)) {
            patch.comfyLoras = args.loras.map((x) => ({ file: String(x).trim() })).filter((x) => !!x.file);
          }
          if (args.workflow !== undefined) patch.comfyWorkflow = String(args.workflow).trim();
          if (args.model !== undefined) {
            const a = String(args.model).trim().toLowerCase();
            if (a !== 'krea2' && a !== 'anima' && a !== 'moss') {
              return { text: 'model 只能是 krea2、anima 或 moss。', failed: true } as ToolOutcome;
            }
            patch.comfyArch = a;
          }
          if (args.backend !== undefined) {
            const b = String(args.backend).trim().toLowerCase();
            if (b !== 'local' && b !== 'cloud') {
              return { text: 'backend 只能是 local 或 cloud。', failed: true } as ToolOutcome;
            }
            this.setBackend(b as 'local' | 'cloud');
          }
          if (!Object.keys(patch).length && args.backend === undefined) {
            return { text: 'set 要带 backend、model、lora 或 workflow，都没给就没得改。', failed: true } as ToolOutcome;
          }
          if (!Object.keys(patch).length) {
            const cur = this.backend();
            const mode = cur === 'local' ? '本地 ComfyUI（纯提示词模式：自己写完整英文提示词）' : '云端接口（可用参考库和关键词）';
            return { text: '已切到 ' + mode + '。' } as ToolOutcome;
          }
          if (patch.comfyLora) {
            const loras = listComfyLoras(c.comfyModelsDir);
            if (loras.length && !loras.includes(patch.comfyLora)) {
              return { text: '没有这个 LoRA：' + patch.comfyLora + '。用 imggen_comfy list 看可选项。', failed: true } as ToolOutcome;
            }
          }
          if (patch.comfyWorkflow) {
            // 允许只写文件名：先在模板目录里找
            if (!existsSync(patch.comfyWorkflow)) {
              const dir = c.comfyWorkflowDir || 'H:/AI/ComfyUI/workflows';
              const cand1 = join(dir, patch.comfyWorkflow);
              const cand2 = join(dir, patch.comfyWorkflow + '.json');
              if (existsSync(cand1)) patch.comfyWorkflow = cand1.replace(/\\/g, '/');
              else if (existsSync(cand2)) patch.comfyWorkflow = cand2.replace(/\\/g, '/');
              else return { text: '工作流文件不存在：' + patch.comfyWorkflow + '（模板目录：' + dir + '）。用 imggen_comfy list 看可选项。', failed: true } as ToolOutcome;
            } else {
              patch.comfyWorkflow = String(patch.comfyWorkflow).replace(/\\/g, '/');
            }
            // 架构对不上就别让人白等一分钟
            const archNow = (patch.comfyArch ?? resolveComfyArch(this.effectiveCfg()));
            const archOfFile = workflowArchOfFile(patch.comfyWorkflow);
            if (archOfFile !== 'unknown' && archOfFile !== archNow) {
              return {
                text: '这个工作流是给 ' + archLabel(archOfFile) + ' 用的，当前本地模型是 '
                  + archLabel(archNow as WorkflowArch) + '。'
                  + '要么换一个 ' + archLabel(archNow as WorkflowArch) + ' 的工作流，要么先 set model=' + archOfFile + '。',
                failed: true,
              } as ToolOutcome;
            }
          }
          this.setComfyPref(patch);
          const now = this.effectiveCfg();
          const bits: string[] = [];
          if (patch.comfyArch !== undefined) bits.push('本地模型 = ' + archLabel(patch.comfyArch as WorkflowArch));
          if (patch.comfyLora !== undefined) bits.push('LoRA = ' + (patch.comfyLora || '（不挂）'));
          if (patch.comfyLoras !== undefined) bits.push('多 LoRA = ' + (patch.comfyLoras.map((x) => x.file).join(' + ') || '（清空）'));
          if (patch.comfyWorkflow !== undefined) bits.push('工作流 = ' + (patch.comfyWorkflow || '内置'));
          return { text: '改好了：' + bits.join('，') + '。当前后端：' + (this.backend() === 'local' ? '本地 ComfyUI' : '云端接口') + '（本地模型 ' + archLabel(resolveComfyArch(now)) + '，LoRA ' + (now.comfyLora || '无') + '）' } as ToolOutcome;
        }

        // status
        const archStatus = resolveComfyArch(ef);
        const residentArch = this.backend() === 'local' ? ((await detectResidentArch(ef.comfyUrl)) || '没跑过') : '';
        const lines = [
          '后端：' + (this.backend() === 'local' ? '本地 ComfyUI' : '云端接口')
            + (residentArch ? '（ComfyUI 里驻留：' + residentArch + '）' : ''),
          '本地模型：' + archLabel(archStatus),
          'ComfyUI 地址：' + ef.comfyUrl,
          '主模型：' + ef.comfyUnet,
          'LoRA：' + (ef.comfyLora || '（不挂）') + (ef.comfyLora ? ' @ ' + ef.comfyLoraStrength : ''),
          '工作流：' + (ef.comfyWorkflow ? basename(ef.comfyWorkflow) : '内置 Krea2 文生图')
            + (() => {
                const tt = this.templateTriggers(ef);
                if (!tt.loras.length) return '';
                return '\n模板里的 LoRA（' + tt.loras.length + ' 个）：' + tt.loras.map((x) => basename(x)).join('、')
                  + (tt.triggers.length ? '\n  需要补的触发词：' + tt.triggers.join('、') + '（出图时自动补）' : '\n  这些 LoRA 没有触发词，直接生效');
              })(),
          '档案：' + (() => {
            const p = readPref(this.backendFile());
            return p?.activeProfile ? p.activeProfile : '（没选档案，用设置页的值）';
          })(),
          '提示词写法：' + (this.backend() === 'local'
            ? (ef.comfyPlainPrompt !== false ? '纯提示词（自己写完整英文，别用参考库）' : '中文 compose（会套【】分节）')
            : '中文 compose + 参考图'),
          '尺寸/步数：' + ef.size + ' / ' + ef.comfySteps + ' 步',
          pref.backend || pref.comfyLora !== undefined || pref.comfyWorkflow !== undefined
            ? '（这些有工作室/桌宠改过的偏好，优先于设置页）'
            : '（全部跟随设置页）',
        ];
        return { text: lines.join('\n') } as ToolOutcome;
      },
    };

    const redraw: ToolDef = {
      ...decl('imggen_redraw'),
      handler: async (args, call) => {
        const c = this.cfg();
        if (this.effectiveCfg().requestStyle !== 'comfyui') {
          return { text: '以图改图现在只支持本地 ComfyUI：先把后端切到本地（imggen_comfy 或设置 → 生图工作室）。', failed: true } as ToolOutcome;
        }
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) return { text: '要说改成什么样，prompt 不能空。', failed: true } as ToolOutcome;

        // 底图：先按本地图片目录找，找不到再当绝对路径试一次。
        const raw = String(args.file ?? '').trim();
        let srcPath = '';
        let srcSize = 0;
        const found = raw ? this.resolveStored(raw) : this.list()[0] ?? null;
        if (found) {
          srcPath = found.path;
          srcSize = found.size;
        } else if (raw && existsSync(raw)) {
          try {
            const st = statSync(raw);
            srcPath = raw;
            srcSize = st.size;
          } catch {
            srcPath = '';
          }
        }
        if (!srcPath) {
          return { text: '没找到底图：' + (raw || '（本地图片目录是空的）') + '。先 imggen_draw 画一张，或用 imggen_list 看看有哪些。', failed: true } as ToolOutcome;
        }
        if (srcSize > c.maxBytes) {
          return { text: '底图 ' + kb(srcSize) + '，超过大小上限 ' + kb(c.maxBytes) + '，先换张小点的。', failed: true } as ToolOutcome;
        }

        let bytes: Buffer;
        try {
          bytes = readFileSync(srcPath);
        } catch (e) {
          return { text: '读不到底图：' + srcPath + '（' + String((e as Error)?.message ?? e) + '）', failed: true } as ToolOutcome;
        }
        const ext = sniffImage(bytes);
        if (!ext) return { text: '这个文件不是图片：' + srcPath, failed: true } as ToolOutcome;

        const denoiseRaw = Number(args.denoise ?? REDRAW_DENOISE_DEFAULT);
        const denoise = Math.min(0.95, Math.max(0.1, Number.isFinite(denoiseRaw) ? denoiseRaw : REDRAW_DENOISE_DEFAULT));

        const started = Date.now();
        let images: Array<{ bytes: Buffer; ext: string }>;
        try {
          images = await generateImages({
            cfg: this.effectiveCfg(),
            key: '',
            prompt,
            size: String(args.size ?? '').trim() || c.size,
            count: 1,
            refs: [],
            initImage: { bytes, filename: basename(srcPath) || 'init.png' },
            denoise,
            signal: call?.signal,
          });
        } catch (e) {
          const msg = e instanceof GenError ? e.message : String((e as Error)?.message ?? e);
          this.lastError = msg;
          call?.log?.warn?.('改图失败', { error: msg });
          return { text: '改图失败：' + msg, failed: true } as ToolOutcome;
        }
        this.lastError = '';

        const paths = images.map((img) => this.save(img.bytes, img.ext));
        const qqMarks = paths.map((p) => this.mirrorToQq(p)).filter((m) => !!m);
        const dims = images
          .map((img) => imageSize(img.bytes))
          .filter((d): d is { w: number; h: number } => !!d)
          .map((d) => d.w + 'x' + d.h);
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        const head = '改好了 ' + images.length + ' 张'
          + (dims.length ? '（' + dims.join(' / ') + '）' : '')
          + '，底图 ' + basename(srcPath) + '，重绘幅度 ' + denoise.toFixed(2)
          + '，用时 ' + secs + ' 秒。'
          + (qqMarks.length ? '\n发 QQ 可以直接贴：' + qqMarks.join(' ') : '')
          + '\n存到：\n' + paths.join('\n');
        const sent = await this.sendTo(args, images, c, paths);
        return { text: head + sent.note, failed: !sent.ok } as ToolOutcome;
      },
    };

    const jobs: ToolDef = {
      ...decl('imggen_jobs'),
      handler: async (args) => {
        const list = this.listJobs(Math.max(1, Math.min(20, Number(args.limit ?? 5) || 5)));
        if (!list.length) return { text: '没有后台出图任务。' } as ToolOutcome;
        const lines = list.map((j) => {
          const secs = Math.round((Date.now() - j.startedAt) / 1000);
          const state = j.status === 'running' ? '还在画（' + secs + ' 秒）' : j.status === 'done' ? '画好了' : '失败了';
          const tail = j.paths.length ? '\n  图：' + j.paths.join('、') : '';
          const note = j.status === 'failed' && j.note ? '\n  原因：' + j.note : '';
          return j.id + ' — ' + state + tail + note;
        });
        return { text: '后台任务：\n' + lines.join('\n') } as ToolOutcome;
      },
    };

    const send: ToolDef = {
      ...decl('imggen_send'),
      handler: async (args) => {
        const c = this.cfg();
        const found = this.resolveStored(String(args.file ?? ''));
        if (!found) {
          return { text: '本地图片目录里没找到这张图：' + this.dir() + '。先 imggen_draw 画一张，或用 imggen_list 看看有哪些。', failed: true } as ToolOutcome;
        }
        let bytes: Buffer;
        try {
          if (found.size > c.maxBytes) return { text: '这张图 ' + kb(found.size) + '，超过大小上限 ' + kb(c.maxBytes) + '，发不了。', failed: true } as ToolOutcome;
          bytes = readFileSync(found.path);
        } catch (e) {
          return { text: '读不到文件：' + found.path + '（' + String((e as Error)?.message ?? e) + '）', failed: true } as ToolOutcome;
        }
        const ext = sniffImage(bytes);
        if (!ext) return { text: '这个文件不是能发的图片：' + found.path, failed: true } as ToolOutcome;
        const target = parseTarget(String(args.to ?? '').trim() || c.defaultTo);
        if (!target) return { text: '发送目标没配好：to / defaultTo 都不是 private:QQ号 或 group:群号。', failed: true } as ToolOutcome;
        const r = await sendImages(c, this.onebotToken(c), target, [{ bytes }], String(args.caption ?? ''), [found.path]);
        if (!r.ok) {
          this.ping = { ok: false, detail: r.detail };
          return { text: '没发出去：' + r.detail, failed: true } as ToolOutcome;
        }
        return { text: '这张（' + basename(found.path) + '，' + kb(found.size) + '）' + r.detail + '。' } as ToolOutcome;
      },
    };

    const list: ToolDef = {
      ...decl('imggen_list'),
      handler: async (args) => {
        const files = this.list();
        if (!files.length) return '图片目录还是空的：' + this.dir();
        const limit = Math.min(50, Math.max(1, Math.round(Number(args.limit ?? 10)) || 10));
        const lines = files.slice(0, limit).map((f) => {
          const when = new Date(f.mtime);
          return f.name + '（' + kb(f.size) + '，' + when.getMonth() + 1 + '月' + when.getDate() + '日 ' + pad(when.getHours()) + ':' + pad(when.getMinutes()) + '）';
        });
        return '共 ' + files.length + ' 张，目录 ' + this.dir() + '：\n' + lines.join('\n');
      },
    };

    const library: ToolDef = {
      ...decl('imggen_library'),
      handler: async (args) => this.libraryTool(args as Record<string, unknown>),
    };

    return [draw, redraw, send, list, library, jobs, comfy];
  }

  /** 工作室网页的生成入口：同一套流程，只是不发 QQ，把图回给页面。 */
  private async studioGenerate(req: StudioGenerateRequest): Promise<StudioGenerateResult> {
    const r = await this.draw({
      prompt: req.prompt,
      situation: req.situation,
      expression: req.expression,
      pose: req.pose,
      shot: req.shot,
      light: req.light,
      characters: req.characters,
      outfits: req.outfits,
      scene: req.scene,
      props: req.props,
      size: req.size,
      count: req.count,
      lora: req.lora,
      loras: req.loras,
      workflow: req.workflow,
      arch: req.arch,
      negative: req.negative,
      steps: req.steps,
      cfgScale: req.cfgScale,
      sampler: req.sampler,
      scheduler: req.scheduler,
      seed: req.seed,
    });
    if (!r.ok) return { ok: false, message: (this.lastSwitchNote ? this.lastSwitchNote.trim() + ' / ' : '') + r.message };
    return {
      ok: true,
      message: (this.lastSwitchNote ? this.lastSwitchNote.trim() + ' / ' : '') + (r.message.split('\n')[0] ?? 'ok'),
      prompt: r.composed?.prompt,
      keywords: r.composed?.usedKeywords,
      refs: r.composed?.refs.map((x) => x.name),
      images: r.images.map((img, i) => ({
        name: basename(r.paths[i] ?? 'image'),
        dataUrl: 'data:image/' + (img.ext === 'jpg' ? 'jpeg' : img.ext) + ';base64,' + img.bytes.toString('base64'),
      })),
    };
  }

  private async studioRedraw(req: { file: string; prompt: string; denoise?: number; lora?: string; loras?: Array<{ file: string; strength?: number }> }): Promise<StudioGenerateResult> {
    const found = this.resolveStored(req.file);
    if (!found) return { ok: false, message: '找不到底图：' + req.file };
    const bytes = readFileSync(found.path);
    const ef = this.effectiveCfg();
    try {
      const imgs = await generateImages({
        cfg: ef,
        key: '',
        prompt: req.prompt,
        size: ef.size,
        count: 1,
        loras: req.loras ?? (req.lora ? [{ file: req.lora, strength: ef.comfyLoraStrength }] : undefined),
        initImage: { bytes, filename: found.name },
        denoise: req.denoise ?? REDRAW_DENOISE_DEFAULT,
      });
      const paths = imgs.map((img) => this.save(img.bytes, img.ext));
      return {
        ok: true,
        message: '重绘完成（' + imgs.length + ' 张）',
        images: imgs.map((img, i) => ({
          name: basename(paths[i] ?? 'redraw'),
          dataUrl: 'data:image/' + (img.ext === 'jpg' ? 'jpeg' : img.ext) + ';base64,' + img.bytes.toString('base64'),
        })),
      };
    } catch (e) {
      return { ok: false, message: String((e as Error)?.message ?? e) };
    }
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = String(language).toLowerCase().startsWith('en');
    const label = en ? "Fish's Image Pack" : '鱼的生图包';
    const c = this.cfg();
    const hasKey = !!this.apiKey(c);
    const lib = scanLibrary(this.libraryRoot());
    const total = CATEGORIES.reduce((n, cat) => n + lib.byCategory[cat].length, 0);
    const refs = CATEGORIES.reduce((n, cat) => n + lib.byCategory[cat].filter((e) => e.images.length).length, 0);
    return {
      label,
      lamps: [
        {
          label: en ? 'Image API' : '生图接口',
          state: hasKey ? 'online' : 'offline',
          hint: hasKey ? c.model + ' · ' + c.endpoint : '没填 API Key',
        },
        {
          label: en ? 'Protocol side' : '协议端',
          state: this.ping.ok ? 'online' : 'offline',
          hint: this.ping.detail,
        },
        {
          label: en ? 'Library' : '参考库',
          state: total ? 'online' : 'offline',
          hint: total + ' 个条目，' + refs + ' 个有参考图',
        },
      ],
      badges: [
        { label: en ? 'items' : '条目', value: total, tone: 'plain' },
      ],
      // 只在工作室真的起来后给链接：端口号会变，停下之后留一个打不开的链接更糟。
      // 需要「随时能点开」的入口时，用数据目录里的「打开生图工作室.url」快捷方式。
      links: this.studioUrl ? [{ label: en ? 'Open Image Studio' : '打开生图工作室', href: this.studioUrl }] : [],
      config: [
        configGroupFor(
          'imggen',
          label,
          DEFAULTS as unknown as Record<string, unknown>,
          FIELD_META,
          en
            ? 'Click "Open Image Studio" above (or "打开生图工作室.url" in your data folder) for the visual setup & character card UI. Not sure how to configure? Just send your API URL, key, or character images to your companion (DSH) and let her set it up for you! Changes apply immediately on save.'
            : '🎨 新手指引：点上方「打开生图工作室」按钮（或双击数据目录里的「打开生图工作室.url」）即可进入可视化网页配置 API、上传人设卡和试画。觉得配置麻烦？直接把接口地址、API Key 或人设图发给桌宠（DSH），让她帮你配好就行！改完保存立即生效，不用重挂扩展。',
        ),
      ],
      promptDocs: [{
        key: 'worlds.imggen.envPrompt',
        title: label,
        description: en ? 'When and how to draw, and where the picture goes.' : '什么时候画、怎么画，以及画好的图发到哪。',
        path: ENV_PROMPT_FILE,
        role: 'envPrompt',
        vars: [
          { name: 'imggen.backend', description: en ? 'Whether generation runs on the local ComfyUI or a cloud API.' : '出图走的是本地 ComfyUI 还是云端接口，以及该用哪套提示词写法。' },
          { name: 'imggen.model', description: en ? 'The image model and endpoint in use.' : '当前用的生图模型与接口地址。' },
          { name: 'imggen.dir', description: en ? 'Where generated images are saved.' : '生成结果保存到哪里。' },
          { name: 'imggen.target', description: en ? 'The default chat to send to.' : '默认发送目标。' },
          { name: 'imggen.status', description: en ? 'Whether the key is set and the protocol side is online.' : 'Key 是否配好、协议端是否在线。' },
          { name: 'imggen.library', description: en ? 'Reference library catalog (characters, outfits, scenes, props).' : '参考库里有哪些人物、服饰、场景、道具。', multiline: true },
          { name: 'imggen.keywords', description: en ? 'Available keyword presets.' : '可用的情境、神态、动作、镜头、光线关键词。', multiline: true },
          { name: 'imggen.studio', description: en ? 'Local studio page URL.' : '本地工作室页面地址。' },
        ],
      }],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    const c = this.cfg();
    try {
      this.ping = await loginInfo(c, this.onebotToken(c));
    } catch (e) {
      this.ping = { ok: false, detail: String((e as Error)?.message ?? e) };
    }

    // 参考库和词表先落一次盘，第一次启用时目录和默认词表就都在了。
    const lib = scanLibrary(this.libraryRoot());
    const { presets, problems } = loadPresets(this.presetsFile());
    if (problems.length) host.log.warn('生图词表有问题', { problems });
    if (!existsSync(this.presetsFile())) savePresets(this.presetsFile(), presets);

    if (c.studioEnabled) {
      try {
        const studio = new StudioServer({
          getConfig: () => this.cfg(),
          getEffectiveConfig: () => this.effectiveCfg(),
          getBackend: () => this.backend(),
          setBackend: (b) => this.setBackend(b),
          getComfyPref: () => this.comfyPref(),
          setComfyPref: (patch) => this.setComfyPref(patch),
          getProfiles: () => this.listProfiles(),
          useProfile: (name) => this.switchProfile(name),
          saveProfile: (name, patch, key) => this.saveProfile(name, patch, key),
          removeProfile: (name) => this.removeProfile(name),
          loraCatalog: () => scanLoraCatalog(this.effectiveCfg().comfyModelsDir),
          workflowDetail: (name) => {
            const ef = this.effectiveCfg();
            const wf = name ? join(ef.comfyWorkflowDir, name) : ef.comfyWorkflow;
            return this.workflowDetail({ ...ef, comfyWorkflow: wf });
          },
          importWorkflow: (filename, jsonText) => {
            const dir = this.effectiveCfg().comfyWorkflowDir;
            if (!dir) throw new Error('未配置工作流目录 comfyWorkflowDir');
            mkdirSync(dir, { recursive: true });
            const parsed = JSON.parse(jsonText) as unknown;
            const ui = isUiWorkflow(parsed);
            const conv = ui ? convertUiWorkflowToApi(parsed) : null;
            const outGraph = conv ? conv.apiGraph : parsed;
            const arch = conv ? conv.arch : templateArch(filename, parsed);
            const cleanBase = basename(filename).replace(/\.json$/i, '').replace(/-API$/i, '');
            const savedName = `${cleanBase}-API.json`;
            writeFileSync(join(dir, savedName), JSON.stringify(outGraph, null, 2), 'utf8');
            return {
              savedName,
              arch,
              convertedFromUi: ui,
              summary: conv?.summary ?? { nodeCount: Object.keys((outGraph as object) ?? {}).length, loras: [], hasPositive: false, hasNegative: false },
            };
          },
          comfyLive: async () => {
            const ef = this.effectiveCfg();
            const [stats, queue, residentArch] = await Promise.all([
              getComfySystemStats(ef.comfyUrl),
              getComfyQueue(ef.comfyUrl),
              detectResidentArch(ef.comfyUrl),
            ]);
            return { ...stats, ...queue, residentArch };
          },
          comfyFree: () => freeComfyMemory(this.effectiveCfg()),
          comfyInterrupt: async () => {
            for (const ac of this.jobAborts.values()) ac.abort();
            return interruptComfy(this.effectiveCfg().comfyUrl);
          },
          comfyRestart: () => {
            const ef = this.effectiveCfg();
            return restartComfy({ comfyUrl: ef.comfyUrl, launchCommand: ef.comfyLaunchCommand, timeoutMs: ef.comfyRestartTimeoutMs });
          },
          testCloud: (patch, key) => {
            const ef = this.effectiveCfg();
            const testCfg: ImggenConfig = { ...ef, ...patch };
            const useKey = (typeof key === 'string' && key.trim()) ? key.trim() : this.apiKey(testCfg);
            return testCloudConnection(testCfg, useKey);
          },
          libraryRoot: () => this.libraryRoot(),
          saveDir: () => this.dir(),
          presetsFile: () => this.presetsFile(),
          generate: (req) => this.studioGenerate(req),
          redraw: (req) => this.studioRedraw(req),
          log: (msg, extra) => host.log.info(msg, extra as never),
        });
        const url = await studio.start(c.studioPort);
        if (url) {
          this.studio = studio;
          this.studioUrl = url;
          this.writeStudioShortcut(url);
        } else {
          host.log.warn('工作室页面没起来，端口都被占了', { port: c.studioPort });
        }
      } catch (e) {
        host.log.warn('工作室页面启动失败', { error: String((e as Error)?.message ?? e) });
      }
    }

    host.log.info('生图工作室已启动', {
      dir: this.dir(),
      library: this.libraryRoot(),
      items: CATEGORIES.reduce((n, cat) => n + lib.byCategory[cat].length, 0),
      model: c.model,
      onebot: this.ping.detail,
      studio: this.studioUrl,
    });
  }

  async stop(): Promise<void> {
    for (const ac of this.jobAborts.values()) ac.abort();
    this.jobAborts.clear();
    if (this.studio) {
      await this.studio.stop().catch(() => {});
      this.studio = null;
      this.studioUrl = null;
    }
    this.host = null;
  }
}
