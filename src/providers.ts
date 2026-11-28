/**
 * 调生图接口。
 *
 * 各家的返回值形状差别很大：OpenAI 给 data[0].b64_json，智谱和火山给 data[0].url，
 * 硅基流动给 images[0].url，Gemini 给 candidates[0].content.parts[].inlineData.data，
 * 65535 是「先提交任务再轮询」。这里统一成「拿字节」，上游不关心图是怎么回来的。
 *
 * 带参考图时按 refMode 分三条路：multipart 的 /images/edits、JSON 里的 image 数组、
 * 以及任务接口的 input.image_urls（data URI）。三条路都试不出结果时，报错会明确指向
 * 设置里的「参考图发送方式」，别让人去猜。
 */
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ImggenConfig, RefMode, RequestStyle } from './config.ts';
import { archLabel, templateArch } from './workflow-arch.ts';

export class GenError extends Error {}

export interface GenImage {
  bytes: Buffer;
  ext: string;
  /** 出图过程中的说明（比如「卡住后自动降了分辨率」），调用方可以拼进回执。 */
  note?: string;
}

export interface GenInput {
  cfg: ImggenConfig;
  key: string;
  prompt: string;
  size: string;
  count: number;
  /** 可选多角色/多 LoRA 列表（优先于 cfg.comfyLora）。 */
  loras?: Array<{ file: string; strength?: number }>;
  /** 可选单次负面提示词/采样参数覆盖。 */
  negative?: string;
  steps?: number;
  cfgScale?: number;
  sampler?: string;
  scheduler?: string;
  seed?: number;
  /** 参考图绝对路径，按提示词里的编号顺序。 */
  refs?: string[];
  /** 底图：给了就走图生图（先上传到 ComfyUI，再编码成 latent）。只有本地 ComfyUI 支持。 */
  initImage?: { bytes: Buffer; filename: string };
  /** 图生图重绘幅度 0~1：越小越像原图。不给按 0.55。 */
  denoise?: number;
  signal?: AbortSignal;
}

/** 图生图的默认重绘幅度。 */
export const REDRAW_DENOISE_DEFAULT = 0.55;

const MAX_JSON = 8_000_000;

/** 按配置和地址判断实际用哪种请求体。 */
export function resolveStyle(cfg: ImggenConfig): Exclude<RequestStyle, 'auto'> {
  if (cfg.requestStyle !== 'auto') return cfg.requestStyle;
  const url = cfg.endpoint.toLowerCase();
  const model = cfg.model.toLowerCase();
  // 地址写着 comfy 或端口 8188 就当本地 ComfyUI。
  if (url.includes('comfy') || model === 'comfyui' || /:8188(\/|$)/.test(url)) return 'comfyui';
  if (url.includes('65535') || /\/tasks(\/|$)/.test(url)) return 'task65535';
  if (url.includes('generativelanguage') || url.includes(':generatecontent') || model.startsWith('gemini')) return 'gemini';
  // 硅基流动的 /images/generations 用 image_size / batch_size，不认 n / size。
  if (url.includes('siliconflow') || model.includes('kolors')) return 'siliconflow';
  return 'openai';
}

/** 按文件头判断图片类型；不是图片就 null。 */
export function sniffImage(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.slice(0, 2).toString('ascii') === 'BM') return 'bmp';
  return null;
}

function mimeOf(ext: string): string {
  return ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
}

function stripDataUri(s: string): string {
  const i = s.indexOf('base64,');
  return i >= 0 ? s.slice(i + 7) : s;
}

function parseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** 从任意形状的响应里挖出候选图（base64 或 url）。 */
function collectCandidates(json: unknown): Array<{ b64?: string; url?: string }> {
  const out: Array<{ b64?: string; url?: string }> = [];
  const seen = new Set<unknown>();
  const push = (o: unknown): void => {
    if (!o || typeof o !== 'object' || seen.has(o)) return;
    seen.add(o);
    const r = o as Record<string, unknown>;
    const b64Raw = [r.b64_json, r.b64, r.base64, r.image_base64, r.imageBase64].find((v) => typeof v === 'string' && v.length > 64);
    const urlRaw = [r.url, r.image_url, r.imageUrl, r.imageURL].find((v) => typeof v === 'string' && /^https?:\/\//i.test(v));
    if (typeof b64Raw === 'string') out.push({ b64: stripDataUri(b64Raw) });
    if (typeof urlRaw === 'string') out.push({ url: urlRaw });
    for (const v of Object.values(r)) {
      // 数组和套嵌对象都往下走：任务接口常把结果放在 output.images[0] 这种层级里。
      if (Array.isArray(v)) for (const item of v) push(item);
      else if (v && typeof v === 'object') push(v);
    }
  };
  push(json);
  return out;
}

/** 挖 Gemini 的 inlineData。 */
function collectGeminiParts(json: unknown): Array<{ b64: string; mime: string }> {
  const out: Array<{ b64: string; mime: string }> = [];
  const walk = (o: unknown): void => {
    if (!o || typeof o !== 'object') return;
    const r = o as Record<string, unknown>;
    const inline = (r.inlineData ?? r.inline_data) as Record<string, unknown> | undefined;
    if (inline && typeof inline.data === 'string') {
      out.push({ b64: inline.data, mime: typeof inline.mimeType === 'string' ? inline.mimeType : 'image/png' });
    }
    for (const v of Object.values(r)) {
      if (Array.isArray(v)) for (const item of v) walk(item);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(json);
  return out;
}

function brief(text: string, n = 300): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + 'MB' : Math.round(bytes / 1024) + 'KB';
}

async function readLimited(res: Response, limit: number): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.from(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new GenError('返回内容超过大小上限（' + Math.round(limit / 1024) + 'KB）。');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function withTimeout(timeoutMs: number, signal: AbortSignal | undefined): AbortSignal {
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  return AbortSignal.any(signals);
}

/** 把 fetch 的底层错误翻成大白话，别只给一句 fetch failed。 */
function explainFetch(e: unknown): string {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  const code = err?.cause?.code || '';
  const causeMsg = String(err?.cause?.message ?? '');
  const byCode: Record<string, string> = {
    ENOTFOUND: '域名解析失败（DNS 或断网）',
    EAI_AGAIN: 'DNS 暂时解析不了（网络抖动）',
    ECONNREFUSED: '对方拒绝连接（地址或端口不对）',
    ECONNRESET: '连接被对方重置（网络抖动或被墙）',
    ETIMEDOUT: '连接超时（网络不通）',
    UND_ERR_CONNECT_TIMEOUT: '连接超时（网络不通）',
    UND_ERR_SOCKET: '连接中途断开',
    UND_ERR_HEADERS_TIMEOUT: '等响应头超时',
    CERT_HAS_EXPIRED: '证书过期',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: '证书校验失败（可能被代理劫持）',
    EPROTO: 'TLS 握手失败',
  };
  if (code && byCode[code]) return byCode[code] + '（' + code + '）';
  if (code) return code + (causeMsg ? '：' + causeMsg : '');
  if (causeMsg) return causeMsg;
  return '没有更细的底层信息';
}

function netError(e: unknown, timeoutMs: number, url: string): GenError {
  const err = e as Error;
  if (err?.name === 'TimeoutError') return new GenError('接口超时（' + Math.round(timeoutMs / 1000) + ' 秒没返回）。');
  if (err?.name === 'AbortError') return new GenError('生成被取消。');
  const raw = String(err?.message ?? err);
  if (/fetch failed/i.test(raw)) {
    return new GenError('连不上接口（' + url + '）：' + explainFetch(e) + '。');
  }
  return new GenError('连不上接口（' + url + '）：' + brief(raw, 180));
}

/** 429 / 5xx / 网络抖动重试；超时与取消不重试。 */
const RETRY_DELAYS = [800, 2000, 4000];

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new GenError('生成被取消。');
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(() => { cleanup(); done(); }, ms);
    const onAbort = (): void => { cleanup(); fail(new GenError('生成被取消。')); };
    const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    signal?.addEventListener('abort', onAbort);
  });
}

/** 参考图缓存：同一张图连续出图时不必重复读盘 + 转 base64。 */
interface CachedRef { key: string; ref: RefFile }
const REF_CACHE = new Map<string, CachedRef>();
const REF_CACHE_MAX = 24;

export function clearRefCache(): void {
  REF_CACHE.clear();
}

async function postJsonOnce(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: withTimeout(timeoutMs, signal),
    });
  } catch (e) {
    throw netError(e, timeoutMs, url);
  }
  const text = (await readLimited(res, MAX_JSON)).toString('utf8');
  return { ok: res.ok, status: res.status, text };
}

async function postFormOnce(url: string, headers: Record<string, string>, form: FormData, signal: AbortSignal | undefined, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: form,
      signal: withTimeout(timeoutMs, signal),
    });
  } catch (e) {
    throw netError(e, timeoutMs, url);
  }
  const text = (await readLimited(res, MAX_JSON)).toString('utf8');
  return { ok: res.ok, status: res.status, text };
}

/** 带重试的 POST(JSON)：4xx 直接返回给调用方处理，429/5xx 与网络错误重试。 */
async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string }> {
  let last: { ok: boolean; status: number; text: string } | null = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
    if (attempt) await sleep(RETRY_DELAYS[attempt - 1]!, signal);
    try {
      const res = await postJsonOnce(url, headers, body, signal, timeoutMs);
      if (!retryableStatus(res.status) || attempt === RETRY_DELAYS.length) return res;
      last = res;
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      const fatal = /超时|取消/.test(msg);
      if (fatal || attempt === RETRY_DELAYS.length) throw e;
      last = { ok: false, status: 0, text: msg };
    }
  }
  return last ?? { ok: false, status: 0, text: '请求没有成功（重试次数用尽）。' };
}

/** 带重试的 POST(multipart)。 */
async function postForm(url: string, headers: Record<string, string>, form: FormData, signal: AbortSignal | undefined, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string }> {
  let last: { ok: boolean; status: number; text: string } | null = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
    if (attempt) await sleep(RETRY_DELAYS[attempt - 1]!, signal);
    try {
      const res = await postFormOnce(url, headers, form, signal, timeoutMs);
      if (!retryableStatus(res.status) || attempt === RETRY_DELAYS.length) return res;
      last = res;
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      const fatal = /超时|取消/.test(msg);
      if (fatal || attempt === RETRY_DELAYS.length) throw e;
      last = { ok: false, status: 0, text: msg };
    }
  }
  return last ?? { ok: false, status: 0, text: '请求没有成功（重试次数用尽）。' };
}

async function fetchImage(url: string, cfg: ImggenConfig, signal?: AbortSignal): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(url, { signal: withTimeout(cfg.timeoutMs, signal), headers: { 'user-agent': 'Mozilla/5.0 Coopanion-imggen' } });
  } catch (e) {
    throw netError(e, cfg.timeoutMs, url);
  }
  if (!res.ok) throw new GenError('图片下载失败：HTTP ' + res.status + '（' + url.slice(0, 120) + '）');
  const buf = await readLimited(res, cfg.maxBytes);
  if (buf.length > cfg.maxBytes) throw new GenError('图片超过大小上限。');
  return buf;
}

interface RefFile {
  path: string;
  bytes: Buffer;
  mime: string;
  uri: string;
}

/** 读参考图，转成 data URI；太大的跳过并说明。 */
export function readRefs(paths: readonly string[], maxBytes: number): { refs: RefFile[]; skipped: string[] } {
  const refs: RefFile[] = [];
  const skipped: string[] = [];
  for (const p of paths) {
    try {
      if (!existsSync(p)) {
        skipped.push(p + '（文件不存在）');
        continue;
      }
      const st = statSync(p);
      if (!st.isFile()) continue;
      if (st.size > maxBytes) {
        skipped.push(p + '（' + kb(st.size) + '，超过上限）');
        continue;
      }
      const key = p + '|' + String(st.mtimeMs) + '|' + String(st.size);
      const cached = REF_CACHE.get(key);
      if (cached) {
        refs.push(cached.ref);
        continue;
      }
      const bytes = readFileSync(p);
      const ext = sniffImage(bytes);
      if (!ext) {
        skipped.push(p + '（不是图片）');
        continue;
      }
      const ref: RefFile = { path: p, bytes, mime: mimeOf(ext), uri: 'data:' + mimeOf(ext) + ';base64,' + bytes.toString('base64') };
      if (REF_CACHE.size >= REF_CACHE_MAX) {
        const oldest = REF_CACHE.keys().next().value;
        if (oldest) REF_CACHE.delete(oldest);
      }
      REF_CACHE.set(key, { key, ref });
      refs.push(ref);
    } catch (e) {
      skipped.push(p + '（' + String((e as Error)?.message ?? e) + '）');
    }
  }
  return { refs, skipped };
}

/** 云端接口对尺寸有下限（火山 Seedream 要求画面 ≥921600 像素）。不够就等比放大。 */
const CLOUD_MIN_AREA = 921600;
function ensureMinArea(size: string): string {
  const m = /^(\d+)x(\d+)$/i.exec(String(size ?? '').trim());
  if (!m) return size;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!w || !h || w * h >= CLOUD_MIN_AREA) return size;
  const k = Math.sqrt(CLOUD_MIN_AREA / (w * h));
  const q = (n: number): number => Math.max(256, Math.round((n * k) / 64) * 64);
  return q(w) + 'x' + q(h);
}

function buildBody(cfg: ImggenConfig, style: Exclude<RequestStyle, 'auto'>, prompt: string, size: string, count: number): Record<string, unknown> {
  const extra = cfg.extraBody.trim();
  if (style === 'template') {
    if (!extra) throw new GenError('请求体风格是 template，但「额外请求参数」是空的，没有可发的请求体。');
    const filled = extra
      .replace(/\{\{prompt\}\}/g, JSON.stringify(prompt).slice(1, -1))
      .replace(/\{\{size\}\}/g, size)
      .replace(/\{\{n\}\}/g, String(count))
      .replace(/\{\{model\}\}/g, cfg.model);
    const parsed = parseJson(filled);
    if (!parsed || typeof parsed !== 'object') throw new GenError('「额外请求参数」不是合法的 JSON（template 风格下它必须是整个请求体）。');
    return parsed as Record<string, unknown>;
  }
  let body: Record<string, unknown>;
  if (style === 'siliconflow') {
    body = { model: cfg.model, prompt, image_size: ensureMinArea(size), batch_size: count };
  } else {
    const caps = providerCaps(cfg.endpoint);
    body = {
      model: cfg.model.trim() || caps?.defaultModel || cfg.model,
      prompt,
      n: count,
      size: normalizeSize(ensureMinArea(size), caps),
      response_format: 'b64_json',
      // 火山 Seedream 默认会在右下角盖「AI生成」水印；显式关掉，用户仍可用 extraBody 覆盖。
      watermark: false,
    };
  }
  if (extra) {
    const parsed = parseJson(extra);
    if (!parsed || typeof parsed !== 'object') throw new GenError('「额外请求参数」不是合法的 JSON。');
    Object.assign(body, parsed as Record<string, unknown>);
  }
  return body;
}

/** 把一份返回里能用的图收进 out。 */
async function collectImages(text: string, cfg: ImggenConfig, count: number, signal?: AbortSignal): Promise<GenImage[]> {
  const json = parseJson(text);
  if (!json) throw new GenError('接口返回的不是 JSON：' + brief(text));
  const candidates = collectCandidates(json);
  if (!candidates.length) throw new GenError('接口没返回图片（可能被风控或提示词被拒）：' + brief(text));
  const out: GenImage[] = [];
  for (const c of candidates) {
    if (out.length >= count) break;
    try {
      const bytes = c.b64 ? Buffer.from(stripDataUri(c.b64), 'base64') : await fetchImage(c.url as string, cfg, signal);
      const ext = sniffImage(bytes);
      if (!ext) continue;
      if (bytes.length > cfg.maxBytes) continue;
      out.push({ bytes, ext });
    } catch (e) {
      if (e instanceof GenError && /取消|超时/.test(e.message)) throw e;
    }
  }
  if (!out.length) throw new GenError('拿到地址了，但没下载成图片（可能是不支持的格式、超过大小上限，或图片地址在国内访问不了）。');
  return out;
}

/** 65535 这类异步任务：提交 → 轮询 → 取图。 */
async function generateByTask(input: GenInput, base: string, refs: RefFile[]): Promise<GenImage[]> {
  const { cfg, key, prompt, size, count, signal } = input;
  // 地址给到 /v1 或者根都行；给到 .../v1/tasks 也认。
  let root = base.replace(/\/+$/, '').replace(/\/tasks$/i, '');
  if (!/\/v1$/i.test(root) && !/\/v1\//i.test(root)) root += '/v1';
  const createUrl = root + '/tasks';
  const job: Record<string, unknown> = {
    prompt,
    n: count,
    // 让图片数据随查询结果一起回来；默认的 result_urls 在海外节点，国内常连不上。
    response_format: 'b64_json',
    watermark: false,
  };
  if (size) job.size = size;
  if (refs.length) job.image_urls = refs.map((r) => r.uri);
  const body: Record<string, unknown> = { kind: 'image', model: cfg.model, input: job };
  const extra = cfg.extraBody.trim();
  if (extra) {
    const parsed = parseJson(extra);
    if (!parsed || typeof parsed !== 'object') throw new GenError('「额外请求参数」不是合法的 JSON。');
    Object.assign(body, parsed as Record<string, unknown>);
  }
  const headers: Record<string, string> = { authorization: 'Bearer ' + key, 'idempotency-key': 'imggen-' + randomUUID() };
  const created = await postJson(createUrl, headers, body, signal, cfg.timeoutMs);
  if (!created.ok) throw new GenError('提交任务失败（HTTP ' + created.status + '）：' + brief(created.text));
  const createdJson = parseJson(created.text) as Record<string, unknown> | null;
  const taskId = String(
    (createdJson?.id ?? (createdJson?.data as Record<string, unknown> | undefined)?.id ?? createdJson?.task_id ?? '') as string,
  ).trim();
  if (!taskId) {
    // 有些实现直接同步返回结果
    const direct = await collectImages(created.text, cfg, count, signal);
    if (direct.length) return direct;
    throw new GenError('任务接口没返回任务 id：' + brief(created.text));
  }

  const deadline = Date.now() + cfg.timeoutMs;
  const pollUrl = root + '/tasks/' + encodeURIComponent(taskId);
  let last = '';
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    if (signal?.aborted) throw new GenError('生成被取消。');
    let res: Response;
    try {
      res = await fetch(pollUrl, { headers: { authorization: 'Bearer ' + key }, signal: withTimeout(90_000, signal) });
    } catch (e) {
      const err = netError(e, 90_000, pollUrl);
      last = err.message;
      continue; // 网络抖一下不算失败，继续轮询到截止
    }
    const text = (await readLimited(res, MAX_JSON)).toString('utf8');
    last = text;
    const json = parseJson(text) as Record<string, unknown> | null;
    const status = String(json?.status ?? (json?.data as Record<string, unknown> | undefined)?.status ?? '').toLowerCase();
    if (['failed', 'error', 'canceled', 'cancelled', 'expired'].includes(status)) {
      const code = json?.error_code ? String(json.error_code) + '：' : '';
      const why = json?.error_message ?? (json?.error as Record<string, unknown> | undefined)?.message ?? json?.message ?? text;
      throw new GenError('任务失败（' + status + '，' + code + brief(String(why)) + '）');
    }
    if (['done', 'completed', 'succeeded', 'success', 'finished', 'ready'].includes(status) || collectCandidates(json).length) {
      const images = await collectImages(text, cfg, count, signal);
      if (images.length) return images;
    }
  }
  throw new GenError('任务 ' + taskId + ' 等太久还没好（超过 ' + Math.round(cfg.timeoutMs / 1000) + ' 秒），最后一次返回：' + brief(last));
}

export interface ResolvedUrls {
  /** 纯文字生图用这个。 */
  generate: string;
  /** 参考图 multipart 上传用这个；推不出来才为 null。 */
  edits: string | null;
}

const GEN_TAIL = /\/images\/generations$/i;
const EDIT_TAIL = /\/images\/edits$/i;

/**
 * 从填的地址推出两个端点。
 *
 * 面板里填完整地址、只填到 /v1、甚至只填域名都能用——以前是直接拿 endpoint 当生图
 * 地址发，填基地址就会 404；/images/edits 也只在三种结尾下能推出来，其它结尾直接
 * 罢工。这里把补全集中到一处，报错里也写清实际发的地址。
 */
export function resolveUrls(raw: string): ResolvedUrls {
  const input = expandEndpoint(raw);
  if (!input) return { generate: '', edits: null };
  const q = input.indexOf('?');
  const path = (q >= 0 ? input.slice(0, q) : input).replace(/\/+$/, '');
  const query = q >= 0 ? input.slice(q) : '';
  const withQ = (u: string): string => u + query;

  if (EDIT_TAIL.test(path)) {
    return { generate: withQ(path.replace(EDIT_TAIL, '/images/generations')), edits: withQ(path) };
  }
  if (GEN_TAIL.test(path)) {
    return { generate: withQ(path), edits: withQ(path.replace(GEN_TAIL, '/images/edits')) };
  }
  if (/\/images$/i.test(path)) {
    return { generate: withQ(path + '/generations'), edits: withQ(path + '/edits') };
  }
  // 阿里云百炼 / DashScope：OpenAI 兼容前缀是 /compatible-mode/v1，而且这家没有 /images/edits。
  if (/\/compatible-mode\/v\d+$/i.test(path)) {
    return { generate: withQ(path + '/images/generations'), edits: null };
  }
  const host = (path.match(/^https?:\/\/[^/]+/i) ?? [''])[0];
  if (/maas\.aliyuncs\.com$/i.test(host) || /dashscope\.aliyuncs\.com$/i.test(host)) {
    return { generate: withQ(host + '/compatible-mode/v1/images/generations'), edits: null };
  }
  // 版本根（/v1、/v1beta、/openai/v1）或接口根（/api）
  if (/\/(v\d+[a-z0-9]*|openai|api)$/i.test(path)) {
    return { generate: withQ(path + '/images/generations'), edits: withQ(path + '/images/edits') };
  }
  // 只有域名
  if (host && host === path) {
    return { generate: withQ(path + '/v1/images/generations'), edits: withQ(path + '/v1/images/edits') };
  }
  // 其它路径当成完整生图地址直接用；edits 猜不出来，交给开关决定。
  return { generate: withQ(path), edits: null };
}

/** 把 /images/xxx 这类尾巴削掉，给自己拼路径的接口（Gemini、65535）用。 */
function baseOf(endpoint: string): string {
  return resolveUrls(endpoint).generate.replace(/\/(images\/(generations|edits))$/i, '').replace(/\/+$/, '');
}

/** multipart 的 /images/edits：OpenAI 官方、多数中转站都认这一套。 */
async function generateByEdits(input: GenInput, refs: RefFile[]): Promise<GenImage[]> {
  const { cfg, key, prompt, size, count, signal } = input;
  const urls = resolveUrls(cfg.endpoint);
  const url = urls.edits;
  if (!url) {
    throw new GenError(
      '「接口地址」推不出参考图端点的位置（当前填的是 ' + cfg.endpoint + '，纯文字会用 ' + urls.generate + '）。'
      + '两种办法任选其一：把地址改成完整的 /images/generations 形式（例如 https://你的域名/v1/images/generations），'
      + '或把「参考图发送方式」改成 json / none。',
    );
  }
  const form = new FormData();
  form.append('model', cfg.model);
  form.append('prompt', prompt);
  if (size) form.append('size', size);
  if (count > 1) form.append('n', String(count));
  // 多张时用 image[]，单张用 image：两种写法各家实现不一，这是最常见的兼容做法。
  const field = refs.length > 1 ? 'image[]' : 'image';
  for (const r of refs) {
    form.append(field, new Blob([new Uint8Array(r.bytes)], { type: r.mime }), r.path.split(/[\\/]/).pop() ?? 'ref.png');
  }
  const extra = cfg.extraBody.trim();
  if (extra) {
    const parsed = parseJson(extra);
    if (!parsed || typeof parsed !== 'object') throw new GenError('「额外请求参数」不是合法的 JSON。');
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k === 'image' || k === 'image[]') continue;
      form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  const headers: Record<string, string> = {};
  if (key) headers.authorization = 'Bearer ' + key;
  const r = await postForm(url, headers, form, signal, cfg.timeoutMs);
  if (!r.ok) {
    throw new GenError('参考图上传失败（HTTP ' + r.status + '，' + url + '）：' + brief(r.text)
      + '。如果这家接口不支持 /images/edits，把「参考图发送方式」改成 json，或改成 none 只按文字画。');
  }
  return collectImages(r.text, cfg, count, signal);
}

/** JSON 里塞 image 数组：硅基流动、多数中转站、以及自己搭的服务常用这种。 */
async function generateByJsonRefs(input: GenInput, refs: RefFile[]): Promise<GenImage[]> {
  const { cfg, key, prompt, size, count, signal } = input;
  const style = resolveStyle(cfg);
  const body = buildBody(cfg, style === 'template' ? 'openai' : style, prompt, size, count);
  body.image = refs.length === 1 ? refs[0]!.uri : refs.map((r) => r.uri);
  const headers: Record<string, string> = {};
  if (key) headers.authorization = 'Bearer ' + key;
  const url = resolveUrls(cfg.endpoint).generate;
  const r = await postJson(url, headers, body, signal, cfg.timeoutMs);
  if (!r.ok) {
    throw new GenError('接口拒绝了带参考图的请求（HTTP ' + r.status + '，' + url + '）：' + brief(r.text)
      + '。可以试「参考图发送方式 = edits」，或改成 none 只按文字画。');
  }
  return collectImages(r.text, cfg, count, signal);
}

/**
 * 各家的「参考图怎么发」写死在这里，别再靠 URL 正则现场猜。
 * 未知服务商才回退到下面的通用判断。
 */
/** size 里宽高的分隔符：各家不一样，填错就是 400。 */
type SizeSep = 'x' | '*';

interface ProviderCap {
  ref: Exclude<RefMode, 'auto'>;
  /** size 期望的分隔符；null 表示原样传（参数名由请求风格决定）。 */
  size: SizeSep | null;
  note: string;
  defaultModel?: string;
}

const PROVIDER_CAPS: Array<{ match: RegExp; cap: ProviderCap }> = [
  {
    match: /volces\.com|ark\.cn-/i,
    cap: { ref: 'json', size: 'x', note: '火山方舟：参考图放 JSON 的 image 字段，size 用 1024x1024 写法', defaultModel: 'doubao-seedream-5-0-flash-260915' },
  },
  {
    match: /dashscope\.aliyuncs\.com|maas\.aliyuncs\.com|compatible-mode/i,
    cap: { ref: 'json', size: '*', note: '阿里百炼：参考图放 JSON 的 image 字段，size 用 1024*1024 写法' },
  },
  {
    match: /siliconflow/i,
    cap: { ref: 'json', size: null, note: '硅基流动：参考图放 JSON 的 image 字段，尺寸走 image_size' },
  },
];

/** 设置页「接口地址」可以直接填这些短名，省得记完整 URL。 */
const ENDPOINT_ALIASES: Record<string, string> = {
  ark: 'https://ark.cn-beijing.volces.com/api/v3',
  volces: 'https://ark.cn-beijing.volces.com/api/v3',
  火山: 'https://ark.cn-beijing.volces.com/api/v3',
  方舟: 'https://ark.cn-beijing.volces.com/api/v3',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  bailian: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  百炼: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  硅基流动: 'https://api.siliconflow.cn/v1',
  openai: 'https://api.openai.com/v1',
};

/** 把「ark」这类短名换成完整地址；不认识的按原样返回。 */
export function expandEndpoint(raw: string): string {
  const key = String(raw ?? '').trim().toLowerCase();
  return ENDPOINT_ALIASES[key] ?? String(raw ?? '').trim();
}

/** 命中已知服务商时返回它的能力说明。 */
export function providerCaps(endpoint: string): ProviderCap | null {
  const hit = PROVIDER_CAPS.find((p) => p.match.test(String(endpoint ?? '')));
  return hit ? hit.cap : null;
}

/** 按服务商把 size 的分隔符改成对方要的写法；认不出的原样返回。 */
export function normalizeSize(size: string, caps: ProviderCap | null): string {
  const raw = String(size ?? '').trim();
  if (!raw || !caps?.size) return raw;
  if (caps.size === '*') return raw.replace(/[x×*]/gi, '*');
  return raw.replace(/[*×]/g, 'x');
}

function decideRefMode(cfg: ImggenConfig, style: Exclude<RequestStyle, 'auto'>): Exclude<RefMode, 'auto'> {
  if (cfg.refMode !== 'auto') return cfg.refMode;
  if (style === 'task65535') return 'json';
  if (style === 'gemini') return 'json';
  // 这家根本没有 /images/edits 就别硬撞，退回 JSON（不行会由调用方提示改成 none）。
  const caps = providerCaps(cfg.endpoint);
  if (caps) return caps.ref;
  if (style === 'openai' || style === 'template') return resolveUrls(cfg.endpoint).edits ? 'edits' : 'json';
  return 'json';
}

/** 把地址和状态码一起摆出来：404 时最常见的病根就是地址拼错，别让人对着「HTTP 404」猜。 */
function plainError(url: string, status: number, text: string): string {
  const hint = status === 404
    ? '。404 一般是地址不对：这家可能不用 /images/generations 这个路径，或版本号不是 /v1。地址填到域名或 /v1 都行，我会自动补全'
    : '';
  return '接口返回 HTTP ' + status + '（POST ' + url + '）：' + brief(text) + hint + '。';
}

/* ── 本地 ComfyUI ── */

function comfyBase(url: string): string {
  const raw = String(url ?? '').trim() || 'http://127.0.0.1:8188';
  const withProto = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
  return withProto.replace(/\/+$/, '');
}

/** 把 1024x1024 / 1080*1920 这类的尺寸解析成宽高，并对齐到 8 的倍数。 */
/** 宽高按比例缩放，并对齐到 64 的倍数（ComfyUI 的 latent 步长）。 */
function scaleSize(size: string, factor: number): string {
  const { w, h } = parseWxH(size);
  const q = (n: number): number => Math.max(256, Math.round((n * factor) / 64) * 64);
  return q(w) + 'x' + q(h);
}

function parseWxH(size: string): { w: number; h: number } {
  const snap = (n: number): number => Math.max(256, Math.min(2048, Math.round(n / 8) * 8));
  const m = String(size ?? '').match(/(\d+)\s*[x×*]\s*(\d+)/i);
  if (!m) return { w: 1024, h: 1024 };
  return { w: snap(Number(m[1])), h: snap(Number(m[2])) };
}

/** 按主模型名猜文本编码器类型；认不出就退回 krea2（本机就这一个）。 */
function guessClipType(unet: string): string {
  const u = String(unet ?? '').toLowerCase();
  if (u.includes('krea')) return 'krea2';
  if (u.includes('qwen')) return 'qwen_image';
  return 'krea2';
}

/** 一次生成过程中的说明（比如「LoRA 架构不匹配已跳过」），回执里会带上。 */
let graphNotes: string[] = [];
function recordGraphNote(msg: string): void {
  if (msg && !graphNotes.includes(msg)) graphNotes.push(msg);
}
/** 外部（World 层）也能往本次出图的说明里塞一句。 */
export function pushGenNote(msg: string): void {
  recordGraphNote(msg);
}

function takeGraphNotes(): string[] {
  const out = graphNotes.slice(0, 3);
  graphNotes = [];
  return out;
}

/**
 * 读 LoRA 文件头里的底座架构（.info baseModel / safetensors __metadata__ / 子目录名）。
 * 读不出来返回空串——那就不拦，交给用户自己判断。
 */
const loraArchCache = new Map<string, string>();
export function loraArch(file: string, modelsDir: string): string {
  const name = String(file ?? '').trim();
  if (!name) return '';
  const dir = String(modelsDir ?? '').trim();
  const relLower = name.toLowerCase();
  if (!dir) {
    if (/^moss[\\/]/.test(relLower)) return 'moss';
    if (/^anima[\\/]/.test(relLower)) return 'anima';
    if (/^krea2?[\\/]/.test(relLower)) return 'krea2';
    return '';
  }
  const loraRoot = /loras$/i.test(dir) ? dir : join(dir, 'loras');
  const full = join(loraRoot, name);
  if (loraArchCache.has(full)) return loraArchCache.get(full) as string;
  let out = '';
  try {
    const infoPath = full.replace(/\.safetensors$/i, '.info');
    if (existsSync(infoPath)) {
      const info = JSON.parse(readFileSync(infoPath, 'utf8')) as { baseModel?: unknown };
      const bm = String(info.baseModel ?? '').toLowerCase();
      if (bm.includes('moss')) out = 'moss';
      else if (bm.includes('anima')) out = 'anima';
      else if (bm.includes('krea')) out = 'krea2';
    }
    if (!out && existsSync(full)) {
      const fd = openSync(full, 'r');
      try {
        const buf = Buffer.alloc(8);
        readSync(fd, buf, 0, 8, 0);
        const headLen = Number(buf.readBigUInt64LE(0));
        if (headLen > 0 && headLen < 4 * 1024 * 1024) {
          const head = Buffer.alloc(headLen);
          readSync(fd, head, 0, headLen, 8);
          const meta = JSON.parse(head.toString('utf8'))?.__metadata__ ?? {};
          const raw = `${meta['modelspec.architecture'] ?? ''} ${meta.ss_base_model_version ?? ''}`.toLowerCase();
          if (raw.includes('moss')) out = 'moss';
          else if (raw.includes('anima')) out = 'anima';
          else if (raw.includes('krea')) out = 'krea2';
        }
      } finally {
        closeSync(fd);
      }
    }
    if (!out) {
      if (/^moss[\\/]/.test(relLower)) out = 'moss';
      else if (/^anima[\\/]/.test(relLower)) out = 'anima';
      else if (/^krea2?[\\/]/.test(relLower)) out = 'krea2';
    }
  } catch {
    out = '';
  }
  loraArchCache.set(full, out);
  return out;
}

/** 让 ComfyUI 把模型卸掉，切换架构前调用（12GB 装不下多个大模型）。 */
export async function freeComfyMemory(cfg: ImggenConfig): Promise<boolean> {
  const base = String(cfg.comfyUrl ?? '').replace(/\/+$/, '');
  if (!base) return false;
  try {
    await comfyJson(base + '/free', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    }, 15_000);
    return true;
  } catch {
    return false;
  }
}

/** 解析当前本地架构（krea2 / anima / moss）。 */
export function resolveComfyArch(cfg: ImggenConfig): 'krea2' | 'anima' | 'moss' {
  const a = String(cfg.comfyArch ?? 'krea2').toLowerCase();
  if (a === 'anima') return 'anima';
  if (a === 'moss') return 'moss';
  return 'krea2';
}

function isAnima(cfg: ImggenConfig): boolean {
  return resolveComfyArch(cfg) === 'anima';
}

function resolveRequestedLoras(input: GenInput): Array<{ file: string; strength: number }> {
  const defStr = Number(input.cfg.comfyLoraStrength ?? 0.9);
  if (input.loras?.length) {
    return input.loras
      .map((l) => ({ file: String(l.file ?? '').trim(), strength: Number(l.strength ?? defStr) }))
      .filter((l) => !!l.file);
  }
  const single = String(input.cfg.comfyLora ?? '').trim();
  return single ? [{ file: single, strength: defStr }] : [];
}

/** 拼 ComfyUI 的 API 格式工作流：支持 Krea2 / Anima / MOSS-Image + 多 LoRA 串联。 */
export function comfyGraph(
  cfg: ImggenConfig,
  prompt: string,
  size: string,
  count: number,
  seed: number,
  lorasInput?: Array<{ file: string; strength?: number }>,
  notesOut?: string[],
  overrides?: { negative?: string; steps?: number; cfgScale?: number; sampler?: string; scheduler?: string },
): Record<string, unknown> {
  const { w, h } = parseWxH(size);
  const arch = resolveComfyArch(cfg);
  const negText = overrides?.negative ?? cfg.comfyNegative ?? '';
  const requested = (lorasInput?.length ? lorasInput : (cfg.comfyLora ? [{ file: cfg.comfyLora, strength: cfg.comfyLoraStrength }] : []))
    .map((l) => ({ file: String(l.file ?? '').trim(), strength: Number(l.strength ?? cfg.comfyLoraStrength ?? 0.9) }))
    .filter((l) => !!l.file);

  if (arch === 'moss') {
    const g: Record<string, unknown> = {
      1: { class_type: 'UNETLoader', inputs: { unet_name: cfg.comfyMossUnet || 'moss_image_sft_int8_convrot.safetensors', weight_dtype: 'default' } },
      2: { class_type: 'CLIPLoader', inputs: { clip_name: cfg.comfyMossClip || 'qwen3.5_9b_w4a8_gptq.safetensors', type: 'moss_image', device: 'default' } },
      3: { class_type: 'VAELoader', inputs: { vae_name: cfg.comfyMossVae || 'flux2-vae.safetensors' } },
      5: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
      6: { class_type: 'CLIPTextEncode', inputs: { text: negText, clip: ['2', 0] } },
      7: { class_type: 'EmptyFlux2LatentImage', inputs: { width: w, height: h, batch_size: Math.max(1, Math.min(4, count)) } },
      11: { class_type: 'Flux2Scheduler', inputs: { steps: Number(overrides?.steps ?? (cfg.comfySteps > 12 ? cfg.comfySteps : 28)), width: w, height: h } },
      12: { class_type: 'KSamplerSelect', inputs: { sampler_name: overrides?.sampler || 'euler' } },
      13: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
      15: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['13', 0], guider: ['14', 0], sampler: ['12', 0], sigmas: ['11', 0], latent_image: ['7', 0] } },
      9: { class_type: 'VAEDecode', inputs: { samples: ['15', 0], vae: ['3', 0] } },
      10: { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'imggen-moss' } },
    };
    let modelSource: [string, number] = ['1', 0];
    let idx = 0;
    for (const l of requested) {
      const gotArch = loraArch(l.file, String(cfg.comfyModelsDir ?? ''));
      if (gotArch && gotArch !== 'moss' && gotArch !== 'unknown') {
        notesOut?.push(`LoRA「${l.file}」是 ${gotArch} 的，当前是 moss，已跳过不挂`);
        continue;
      }
      const nid = String(40 + idx++);
      g[nid] = { class_type: 'LoraLoaderModelOnly', inputs: { model: modelSource, lora_name: l.file, strength_model: l.strength } };
      modelSource = [nid, 0];
    }
    g[14] = {
      class_type: 'CFGGuider',
      inputs: {
        cfg: Number(overrides?.cfgScale ?? (cfg.comfyCfg > 1 ? cfg.comfyCfg : 3.0)),
        model: modelSource,
        positive: ['5', 0],
        negative: ['6', 0],
      },
    };
    return g;
  }

  const anima = arch === 'anima';
  const unet = anima
    ? String(cfg.comfyAnimaUnet || 'anima-base-v1.0.safetensors')
    : (cfg.comfyUnet || 'krea2_turbo-Q4_K_M.gguf');
  const clipName = anima
    ? String(cfg.comfyAnimaClip || 'qwen_3_06b_base.safetensors')
    : (cfg.comfyClip || 'qwen3vl_4b_fp8_scaled.safetensors');
  const g: Record<string, unknown> = {
    1: !anima && unet.toLowerCase().endsWith('.gguf')
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unet } }
      : { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' } },
    2: (() => {
      const ggufClip = !anima ? String(cfg.comfyClipGguf ?? '').trim() : '';
      if (ggufClip) {
        return { class_type: 'CLIPLoaderGGUF', inputs: { clip_name: ggufClip, type: 'krea2' } };
      }
      return { class_type: 'CLIPLoader', inputs: { clip_name: clipName, type: anima ? 'cosmos' : guessClipType(unet), device: 'default' } };
    })(),
    3: { class_type: 'VAELoader', inputs: { vae_name: cfg.comfyVae || 'qwen_image_vae.safetensors' } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: negText, clip: ['2', 0] } },
    7: { class_type: 'EmptyLatentImage', inputs: { width: w, height: h, batch_size: Math.max(1, Math.min(4, count)) } },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    10: { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'imggen' } },
  };
  let modelSource: [string, number] = ['1', 0];
  let idx = 0;
  for (const l of requested) {
    const gotArch = loraArch(l.file, String(cfg.comfyModelsDir ?? ''));
    if (gotArch && gotArch !== arch && gotArch !== 'unknown') {
      notesOut?.push(`人物 LoRA「${l.file}」是 ${gotArch} 的，当前是 ${arch}，已跳过不挂`);
      continue;
    }
    const nid = String(40 + idx++);
    g[nid] = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { model: modelSource, lora_name: l.file, strength_model: l.strength },
    };
    modelSource = [nid, 0];
  }
  g[8] = {
    class_type: 'KSampler',
    inputs: {
      model: modelSource,
      seed,
      steps: Number(overrides?.steps ?? cfg.comfySteps ?? 8),
      cfg: Number(overrides?.cfgScale ?? cfg.comfyCfg ?? 1),
      sampler_name: overrides?.sampler || cfg.comfySampler || 'euler',
      scheduler: overrides?.scheduler || cfg.comfyScheduler || 'simple',
      denoise: 1,
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['7', 0],
    },
  };
  return g;
}

async function comfyJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  if (!r.ok) throw new GenError('ComfyUI 返回 HTTP ' + r.status + '：' + brief(text, 400));
  try {
    return parseJson(text);
  } catch {
    throw new GenError('ComfyUI 返回的不是 JSON：' + brief(text, 200));
  }
}

/**
 * 把底图上传到 ComfyUI 的 input 目录，返回 LoadImage 要用的文件名。
 * ComfyUI 的 /upload/image 是 multipart，字段名固定叫 image。
 */
async function comfyUploadImage(base: string, bytes: Buffer, filename: string): Promise<string> {
  const safe = String(filename ?? '').trim().replace(/[^\w.\-]+/g, '_') || 'init.png';
  const mime = mimeOf(safe.split('.').pop() ?? 'png');
  const form = new FormData();
  form.append('image', new Blob([bytes], { type: mime }), safe);
  form.append('overwrite', 'true');
  form.append('type', 'input');

  let r: Response;
  try {
    r = await fetch(base + '/upload/image', { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) });
  } catch (e) {
    throw new GenError('把底图传给 ComfyUI 失败：' + String((e as Error)?.message ?? e));
  }
  const text = await r.text();
  if (!r.ok) throw new GenError('把底图传给 ComfyUI 失败：HTTP ' + r.status + '：' + brief(text, 200));
  let name = '';
  let sub = '';
  try {
    const j = parseJson(text) as { name?: unknown; subfolder?: unknown };
    name = String(j.name ?? '').trim();
    sub = String(j.subfolder ?? '').trim();
  } catch {
    throw new GenError('ComfyUI 上传接口返回的不是 JSON：' + brief(text, 200));
  }
  if (!name) throw new GenError('ComfyUI 没返回上传后的文件名，没法当底图用。');
  return sub ? sub + '/' + name : name;
}

/**
 * 图生图的工作流：底图 → VAEEncode 当 latent → KSampler 按 denoise 重绘。
 * 其它（主模型 / 文本编码器 / VAE / 角色 LoRA）和文生图完全一致。
 */
function comfyRedrawGraph(
  cfg: ImggenConfig,
  prompt: string,
  seed: number,
  denoise: number,
  imageName: string,
): Record<string, unknown> {
  const anima = isAnima(cfg);
  const unet = anima
    ? String(cfg.comfyAnimaUnet || 'anima-turbo-v1.1.safetensors')
    : (cfg.comfyUnet || 'krea2_turbo-Q4_K_M.gguf');
  const clipName = anima
    ? String(cfg.comfyAnimaClip || 'qwen_3_06b_base.safetensors')
    : (cfg.comfyClip || 'qwen3vl_4b_fp8_scaled.safetensors');
  const g: Record<string, unknown> = {
    1: !anima && unet.toLowerCase().endsWith('.gguf')
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unet } }
      : { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' } },
    2: (() => {
      const ggufClip = !anima ? String(cfg.comfyClipGguf ?? '').trim() : '';
      if (ggufClip) {
        // 用 GGUF 量化编码器：4.88 GB → 2.5 GB，12GB 显卡才装得下 Krea2
        return { class_type: 'CLIPLoaderGGUF', inputs: { clip_name: ggufClip, type: 'krea2' } };
      }
      return { class_type: 'CLIPLoader', inputs: { clip_name: clipName, type: anima ? 'cosmos' : guessClipType(unet), device: 'default' } };
    })(),
    3: { class_type: 'VAELoader', inputs: { vae_name: cfg.comfyVae || 'qwen_image_vae.safetensors' } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: cfg.comfyNegative || '', clip: ['2', 0] } },
    20: { class_type: 'LoadImage', inputs: { image: imageName, upload: 'image' } },
    21: { class_type: 'VAEEncode', inputs: { pixels: ['20', 0], vae: ['3', 0] } },
    9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    10: { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'imggen-redraw' } },
  };
  let modelSource: [string, number] = ['1', 0];
  if (!anima && String(cfg.comfyLora ?? '').trim()) {
    g[4] = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { model: ['1', 0], lora_name: String(cfg.comfyLora).trim(), strength_model: Number(cfg.comfyLoraStrength ?? 0.9) },
    };
    modelSource = ['4', 0];
  }
  g[8] = {
    class_type: 'KSampler',
    inputs: {
      model: modelSource,
      seed,
      steps: Number(cfg.comfySteps ?? 8),
      cfg: Number(cfg.comfyCfg ?? 1),
      sampler_name: cfg.comfySampler || 'euler',
      scheduler: cfg.comfyScheduler || 'simple',
      denoise: Math.min(0.98, Math.max(0.05, Number(denoise) || REDRAW_DENOISE_DEFAULT)),
      positive: ['5', 0],
      negative: ['6', 0],
      latent_image: ['21', 0],
    },
  };
  return g;
}

/**
 * 往图里插一个角色 LoRA 节点。
 *
 * 模板里没有 {{lora}} 占位符时，就在这里把它挂上去：找到出 MODEL 的加载器，
 * 把它的下游接到新节点上，加载器 → LoRA → 原来那些下游。
 * 这样同一套工作流（画风/姿势）可以配任意角色 LoRA。
 */
/** 名字像「角色」的 LoRA（模板里写死的角色位就靠这个认）。 */
const CHAR_LORA_RE = /xiaolian|whalemaid|claude|kasuganosora|muelsyse|dusk|niandun|aigirls|zoda|hajimi|ushikani/i;
/** 明显是画风/画质/质感的名字，不当角色位。 */
const STYLE_LORA_RE = /style|stylepipe|zipzip|masterpiece|detail|light|skin|juice|aesthetic|hifres|hires|real|pixel|cel/i;

/**
 * 把角色 LoRA 放进模板：优先「替换」模板里已有的角色位，找不到才「追加」。
 * 返回 replaced / added / already / ''。
 */
/**
 * 模板里写死的 CLIPLoader 换成 GGUF 版（Krea2 的 fp8 编码器 4.88 GB，12GB 卡吃不下）。
 * 只换 CLIPLoader / CLIPLoaderGGUF 这两类节点，其它不动。
 */
function patchClipToGguf(graph: Record<string, unknown>, ggufName: string): number {
  const name = String(ggufName ?? '').trim();
  if (!name) return 0;
  let n = 0;
  for (const [, node] of Object.entries(graph) as Array<[string, { class_type?: string; inputs?: Record<string, unknown> }]>) {
    const cls = String(node?.class_type ?? '');
    if (cls !== 'CLIPLoader' && cls !== 'CLIPLoaderGGUF') continue;
    const type = String(node?.inputs?.type ?? 'krea2');
    node.class_type = 'CLIPLoaderGGUF';
    node.inputs = { clip_name: name, type };
    n++;
  }
  return n;
}

/** 去掉空 lora_name 的 LoraLoaderModelOnly 占位节点，直接把上游 MODEL 接给下游。 */
export function pruneEmptyLoraNodes(graph: Record<string, unknown>): void {
  for (;;) {
    const entries = Object.entries(graph) as Array<[string, { class_type?: string; inputs?: Record<string, unknown> }]>;
    const empty = entries.find(([, n]) => {
      if (n?.class_type !== 'LoraLoaderModelOnly') return false;
      const ln = String(n?.inputs?.lora_name ?? '').trim();
      return !ln || ln === '{{lora}}';
    });
    if (!empty) break;
    const [deadId, deadNode] = empty;
    const upstream = deadNode.inputs?.model;
    if (Array.isArray(upstream)) {
      for (const [, n] of entries) {
        const inputs = n?.inputs;
        if (!inputs) continue;
        for (const [k, v] of Object.entries(inputs)) {
          if (Array.isArray(v) && String(v[0]) === deadId && Number(v[1]) === 0) {
            inputs[k] = upstream;
          }
        }
      }
    }
    delete graph[deadId];
  }
}

function findTerminalModelSource(graph: Record<string, unknown>): string | null {
  const entries = Object.entries(graph) as Array<[string, { class_type?: string; inputs?: Record<string, unknown> }]>;
  // 优先找喂给 KSampler / CFGGuider / BasicGuider / SamplerCustom* 的 model 来源
  for (const [, n] of entries) {
    const cls = String(n?.class_type ?? '');
    if (/^(KSampler|CFGGuider|BasicGuider|SamplerCustom)/i.test(cls)) {
      const m = n?.inputs?.model;
      if (Array.isArray(m) && typeof m[0] === 'string') return m[0];
    }
  }
  const loaders = entries.filter(([, n]) => n?.class_type === 'UnetLoaderGGUF' || n?.class_type === 'UNETLoader' || n?.class_type === 'CheckpointLoaderSimple');
  return loaders[0]?.[0] ?? null;
}

function appendLoraAfterNode(
  graph: Record<string, unknown>,
  targetId: string,
  loraName: string,
  strength: number,
): string | null {
  const entries = Object.entries(graph) as Array<[string, { class_type?: string; inputs?: Record<string, unknown> }]>;
  const consumers: Array<{ node: { inputs?: Record<string, unknown> }; key: string }> = [];
  for (const [nid, n] of entries) {
    if (nid === targetId) continue;
    const inputs = n?.inputs;
    if (!inputs) continue;
    for (const [k, v] of Object.entries(inputs)) {
      if (Array.isArray(v) && String(v[0]) === targetId && Number(v[1]) === 0) {
        consumers.push({ node: n, key: k });
      }
    }
  }
  if (!consumers.length) return null;
  const maxId = Math.max(...entries.map(([k]) => Number(k)).filter((n) => Number.isFinite(n)), 0);
  const newId = String(maxId + 1);
  graph[newId] = {
    class_type: 'LoraLoaderModelOnly',
    inputs: { model: [targetId, 0], lora_name: loraName, strength_model: strength },
  };
  for (const c of consumers) {
    if (c.node.inputs) c.node.inputs[c.key] = [newId, 0];
  }
  return newId;
}

/**
 * 动态把 0..N 个角色 LoRA 串联放进模板图：
 * - 先清理未填的空 {{lora}} 节点，避免 ComfyUI 校验报错；
 * - 校验每个 LoRA 架构是否匹配 wantArch；
 * - 第 1 个优先替换模板预设的角色槽（如有），其余全部在采样前串联追加。
 */
export function applyCharacterLoras(
  graph: Record<string, unknown>,
  loras: Array<{ file: string; strength: number }>,
  wantArch: string,
  modelsDir: string,
  notesOut?: string[],
): number {
  pruneEmptyLoraNodes(graph);
  if (!loras.length) return 0;

  let applied = 0;
  let usedCharSlot = false;
  let tailModelId: string | null = null;

  for (const item of loras) {
    const name = String(item.file ?? '').trim();
    if (!name) continue;
    const gotArch = loraArch(name, modelsDir);
    if (gotArch && gotArch !== wantArch && gotArch !== 'unknown') {
      notesOut?.push(`人物 LoRA「${name}」是 ${gotArch} 的，当前是 ${wantArch}，已跳过不挂`);
      continue;
    }

    const entries = Object.entries(graph) as Array<
      [string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }]
    >;
    const existing = entries.find(([, n]) => n?.class_type === 'LoraLoaderModelOnly' && String(n?.inputs?.lora_name ?? '') === name);
    if (existing) {
      tailModelId = existing[0];
      applied++;
      continue;
    }

    if (!usedCharSlot) {
      const loraNodes = entries.filter(([, n]) => n?.class_type === 'LoraLoaderModelOnly');
      const titled = loraNodes.find(([, n]) => /角色|人物|character/i.test(String(n?._meta?.title ?? '')));
      const guess = titled ?? loraNodes.find(([, n]) => {
        const cur = String(n?.inputs?.lora_name ?? '');
        return CHAR_LORA_RE.test(cur) && !STYLE_LORA_RE.test(cur);
      });
      if (guess) {
        const [gid, gnode] = guess;
        gnode.inputs = gnode.inputs ?? {};
        const old = String(gnode.inputs.lora_name ?? '');
        gnode.inputs.lora_name = name;
        gnode.inputs.strength_model = item.strength;
        notesOut?.push(`模板里的角色位 ${old || '(空)'} 换成了 ${name}`);
        usedCharSlot = true;
        tailModelId = gid;
        applied++;
        continue;
      }
    }

    const anchor = tailModelId ?? findTerminalModelSource(graph);
    if (!anchor) continue;
    const addedId = appendLoraAfterNode(graph, anchor, name, item.strength);
    if (addedId) {
      tailModelId = addedId;
      applied++;
    }
  }
  return applied;
}

const NUMERIC_INPUT_KEYS = new Set(['width', 'height', 'seed', 'noise_seed', 'steps', 'cfg', 'strength_model', 'strength_clip', 'batch_size', 'denoise']);
function coerceNumbers(graph: Record<string, unknown>): void {
  for (const node of Object.values(graph) as Array<{ inputs?: Record<string, unknown> }>) {
    if (!node?.inputs) continue;
    for (const [k, v] of Object.entries(node.inputs)) {
      if (NUMERIC_INPUT_KEYS.has(k) && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) {
        node.inputs[k] = Number(v);
      }
    }
  }
}

export function renderWorkflowTemplate(raw: unknown, vars: Record<string, string | number>): Record<string, unknown> {
  const esc = (s: string): string => JSON.stringify(s).slice(1, -1);
  const text = JSON.stringify(raw).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => {
    if (!(key in vars)) return m;
    const v = vars[key];
    return typeof v === 'number' ? String(v) : esc(String(v));
  });
  const out = JSON.parse(text) as Record<string, unknown>;
  coerceNumbers(out);
  return out;
}

/** 读用户自己的 API 格式工作流；不存在或解析失败就返回 null（回落内置）。 */
function loadWorkflowTemplate(path: string): Record<string, unknown> | null {
  const p = String(path ?? '').trim();
  if (!p) return null;
  try {
    if (!existsSync(p)) throw new Error('文件不存在：' + p);
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
  } catch (e) {
    throw new GenError('读不到自定义工作流：' + String((e as Error)?.message ?? e));
  }
}

/** 走本机 ComfyUI 出图：提交 workflow，轮询 history，再把图取回来。 */
async function generateByComfy(input: GenInput): Promise<GenImage[]> {
  const { cfg, prompt, size, count, signal } = input;
  const base = comfyBase(cfg.comfyUrl);
  const timeout = Math.max(600_000, Number(cfg.timeoutMs ?? 180_000));
  const seed = input.seed ?? Math.floor(Math.random() * 1e15);
  const { w, h } = parseWxH(size);
  const notes: string[] = [];
  const arch = resolveComfyArch(cfg);
  const requestedLoras = resolveRequestedLoras(input);
  const ov = {
    negative: input.negative,
    steps: input.steps,
    cfgScale: input.cfgScale,
    sampler: input.sampler,
    scheduler: input.scheduler,
  };

  try {
    await comfyJson(base + '/system_stats', { method: 'GET' }, 8_000);
  } catch (e) {
    throw new GenError('连不上本地 ComfyUI（' + base + '）。先双击 ComfyUI 启动脚本把它启动起来。' + brief(String((e as Error)?.message ?? e), 120));
  }

  let graph: Record<string, unknown>;
  let usedTemplate = false;
  if (input.initImage) {
    const uploaded = await comfyUploadImage(base, input.initImage.bytes, input.initImage.filename);
    graph = comfyRedrawGraph(cfg, prompt, seed, Number(input.denoise ?? REDRAW_DENOISE_DEFAULT), uploaded);
  } else {
    let tpl = loadWorkflowTemplate(cfg.comfyWorkflow);
    usedTemplate = !!tpl;
    if (tpl) {
      const got = templateArch(basename(String(cfg.comfyWorkflow ?? '')), tpl);
      if (got !== 'unknown' && got !== arch) {
        throw new GenError('这个工作流是给 ' + archLabel(got) + ' 用的，当前本地模型是 '
          + archLabel(arch) + '。要么换工作流，要么把 model 切到 ' + got + '。');
      }
    }
    const firstLora = requestedLoras[0];
    graph = tpl
      ? renderWorkflowTemplate(tpl, {
          prompt,
          negative: ov.negative ?? cfg.comfyNegative ?? '',
          width: w,
          height: h,
          seed,
          count: Math.max(1, Math.min(4, count)),
          lora: firstLora?.file ?? '',
          lora_strength: firstLora?.strength ?? Number(cfg.comfyLoraStrength ?? 0.9),
          steps: Number(ov.steps ?? cfg.comfySteps ?? 8),
          cfg: Number(ov.cfgScale ?? cfg.comfyCfg ?? 1),
          sampler: ov.sampler || cfg.comfySampler || 'euler',
          scheduler: ov.scheduler || cfg.comfyScheduler || 'simple',
        })
      : comfyGraph(cfg, prompt, size, count, seed, requestedLoras, notes, ov);

    // 仅 Krea2 替换文本编码器为 GGUF（绝不破坏 MOSS / Anima 模板）
    if (tpl && arch === 'krea2') {
      const ggufClip = String(cfg.comfyClipGguf ?? '').trim();
      if (ggufClip) {
        const n = patchClipToGguf(graph, ggufClip);
        if (n) notes.push('文本编码器换成 ' + ggufClip + '（省显存）');
      }
    }

    if (tpl) {
      applyCharacterLoras(graph, requestedLoras, arch, String(cfg.comfyModelsDir ?? ''), notes);
    }
  }

  const maxRetry = Math.max(0, Math.min(3, Math.round(Number(cfg.comfyAutoRetry ?? 1))));
  const stallRaw = arch === 'anima' ? (cfg.comfyStallMs ?? 150_000) : (cfg.comfyStallMsKrea2 ?? 420_000);
  const stallMs = stallRaw <= 0 ? Number.MAX_SAFE_INTEGER : Math.max(60_000, Number(stallRaw));
  const canDownscale = cfg.comfyDownscaleOnStall !== false && !usedTemplate;
  let downscaleNote = '';

  const submitOnce = async (): Promise<string> => {
    const submitted = (await comfyJson(base + '/prompt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: graph }),
    }, 20_000)) as { prompt_id?: string; error?: unknown; node_errors?: unknown };
    const pid = submitted?.prompt_id;
    if (!pid) {
      const detail = submitted?.node_errors ? JSON.stringify(submitted.node_errors).slice(0, 400) : JSON.stringify(submitted?.error ?? {}).slice(0, 300);
      throw new GenError('ComfyUI 拒绝了这个工作流：' + detail + '。多半是模型文件名对不上，去设置里核对「主模型 / 文本编码器 / VAE」三个文件名');
    }
    return pid;
  };

  let pid = await submitOnce();
  const started = Date.now();
  let lastAttempt = Date.now();
  let retries = 0;
  let images: Array<{ filename: string; subfolder?: string; type?: string }> = [];

  for (;;) {
    if (signal?.aborted) throw new GenError('已取消。');
    if (Date.now() - started > timeout) {
      throw new GenError('等 ComfyUI 出图超时（' + Math.round(timeout / 1000) + ' 秒）。常见原因：分辨率太大、显存不够，或者同时跑着别的用显卡的程序（语音合成/游戏）。降尺寸或关掉别的程序再试');
    }
    await sleep(1200, signal);

    // 卡死检测：这一轮已经跑了很久还没出图，就当作「显存抖动卡住」处理。
    if (retries < maxRetry && Date.now() - lastAttempt > stallMs) {
      const firstRetry = retries === 0;
      retries++;
      try {
        await comfyJson(base + '/interrupt', { method: 'POST' }, 10_000);
      } catch {
        // 中断失败也没关系，下面直接重提
      }
      await sleep(2000, signal);
      // 第一次卡住：如果允许，把宽高缩到 0.75 再提，别拿同一张大图撞第二次
      if (firstRetry && canDownscale) {
        const scaled = scaleSize(size, 0.75);
        try {
          graph = comfyGraph(cfg, prompt, scaled, count, seed, requestedLoras, notes, ov);
          downscaleNote = '卡住后自动降到 ' + scaled + ' 重试';
        } catch {
          // 缩放失败就按原图重提
        }
      }
      pid = await submitOnce();
      lastAttempt = Date.now();
      continue;
    }

    const hist = (await comfyJson(base + '/history/' + encodeURIComponent(pid), { method: 'GET' }, 15_000)) as Record<string, unknown>;
    const entry = hist?.[pid] as { status?: { status_str?: string; messages?: unknown }; outputs?: Record<string, { images?: Array<{ filename: string; subfolder?: string; type?: string }> }> } | undefined;
    if (!entry) continue;
    if (entry.status?.status_str === 'error') {
      const msg = JSON.stringify(entry.status.messages ?? {}).match(/"exception_message":"([^"]{0,300})"/);
      throw new GenError('ComfyUI 执行失败：' + (msg ? msg[1] : '未知错误'));
    }
    if (entry.status?.status_str === 'success') {
      images = Object.values(entry.outputs ?? {}).flatMap((o) => o.images ?? []).filter((im) => (im.type ?? 'output') === 'output');
      break;
    }
  }

  if (!images.length) throw new GenError('ComfyUI 跑完了但没产出图片（工作流里可能缺 SaveImage）。');

  const out: GenImage[] = [];
  for (const im of images.slice(0, Math.max(1, count))) {
    const q = new URLSearchParams({ filename: im.filename, subfolder: im.subfolder ?? '', type: im.type ?? 'output' });
    const r = await fetch(base + '/view?' + q.toString(), { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new GenError('取图失败：HTTP ' + r.status + '（' + im.filename + '）');
    const bytes = Buffer.from(await r.arrayBuffer());
    if (bytes.length > cfg.maxBytes) throw new GenError('图太大（' + kb(bytes.length) + '），超过单图上限。');
    const noteLine = [downscaleNote, ...notes].filter(Boolean).join('；');
    out.push({ bytes, ext: sniffImage(bytes) ?? 'png', note: noteLine || undefined });
  }
  return out;
}

/** 测试云端生图接口连通性（发一张轻量文生图或探活请求）。 */
export async function testCloudConnection(cfg: ImggenConfig, key: string): Promise<{ ok: boolean; detail: string }> {
  const k = String(key ?? '').trim();
  if (!k) return { ok: false, detail: '未填写 API Key' };
  const t0 = Date.now();
  try {
    const imgs = await generateImages({
      cfg: { ...cfg, requestStyle: cfg.requestStyle === 'comfyui' ? 'auto' : cfg.requestStyle, timeoutMs: Math.min(cfg.timeoutMs || 60_000, 60_000) },
      key: k,
      prompt: 'a cute simple minimal flower icon on white background',
      size: cfg.size || '1024x1024',
      count: 1,
    });
    const ms = Date.now() - t0;
    return imgs.length
      ? { ok: true, detail: `连接成功（耗时 ${(ms / 1000).toFixed(1)} 秒，返回 ${imgs[0]!.bytes.length} bytes）` }
      : { ok: false, detail: '接口返回为空' };
  } catch (e) {
    return { ok: false, detail: String((e as Error)?.message ?? e) };
  }
}

/** 纯文字出图，也是 refMode=none 时走的路径。 */
async function generatePlain(input: GenInput): Promise<GenImage[]> {
  const { cfg, key, prompt, size, count, signal } = input;
  const style = resolveStyle(cfg);
  const url = resolveUrls(cfg.endpoint).generate;
  const body = buildBody(cfg, style, prompt, size, count);
  const headers: Record<string, string> = {};
  if (key) headers.authorization = 'Bearer ' + key;
  const r = await postJson(url, headers, body, signal, cfg.timeoutMs);
  if (!r.ok) throw new GenError(plainError(url, r.status, r.text));
  return collectImages(r.text, cfg, count, signal);
}

/** 生成图片，返回 1..count 张。失败抛 GenError（消息直接给模型看）。 */
export async function generateImages(input: GenInput): Promise<GenImage[]> {
  const { cfg, key, prompt, size, count, signal } = input;
  const style = resolveStyle(cfg);
  const refPaths = (input.refs ?? []).filter(Boolean);
  const { refs, skipped } = readRefs(refPaths, Math.min(cfg.maxBytes, 8_000_000));

  // 本地 ComfyUI：不走 HTTP 生图接口那一套，单独一条路。
  if (style === 'comfyui') return generateByComfy(input);

  if (refPaths.length && !refs.length) {
    throw new GenError('参考图都读不到，没法按参考图生成：' + skipped.join('；'));
  }

  if (style === 'gemini') {
    const base = baseOf(cfg.endpoint);
    const url = base.includes(':generateContent') || base.includes(':generatecontent')
      ? base + (base.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(key)
      : base + '/models/' + encodeURIComponent(cfg.model) + ':generateContent?key=' + encodeURIComponent(key);
    const parts: Array<Record<string, unknown>> = [{ text: prompt }];
    for (const r of refs) parts.push({ inline_data: { mime_type: r.mime, data: r.bytes.toString('base64') } });
    const body: Record<string, unknown> = { contents: [{ parts }] };
    if (cfg.extraBody.trim()) {
      const parsed = parseJson(cfg.extraBody.trim());
      if (parsed && typeof parsed === 'object') Object.assign(body, parsed as Record<string, unknown>);
    }
    if (!body.generationConfig) {
      const generationConfig: Record<string, unknown> = { responseModalities: ['IMAGE'] };
      // size 写成 1:1 / 16:9 这种比例时一并带上；写成 1024x1024 就交给模型自己定。
      if (/^\d+:\d+$/.test(size)) generationConfig.imageConfig = { aspectRatio: size };
      body.generationConfig = generationConfig;
    }
    const r = await postJson(url, {}, body, signal, cfg.timeoutMs);
    if (!r.ok) throw new GenError('接口返回 HTTP ' + r.status + '：' + brief(r.text));
    const gemini = collectGeminiParts(parseJson(r.text));
    if (!gemini.length) throw new GenError('接口没返回图片：' + brief(r.text));
    return gemini.slice(0, count).map((p) => {
      const bytes = Buffer.from(stripDataUri(p.b64), 'base64');
      return { bytes, ext: sniffImage(bytes) ?? (p.mime.includes('jpeg') ? 'jpg' : 'png') };
    });
  }

  if (style === 'task65535') {
    if (!key) throw new GenError('没配 API Key。');
    return generateByTask(input, baseOf(cfg.endpoint), refs);
  }

  if (refs.length) {
    const mode = decideRefMode(cfg, style);
    if (mode === 'none') {
      // 明确不用参考图：按纯文字画，回执里由调用方提示。
      return generatePlain(input);
    }
    if (mode === 'edits') return generateByEdits(input, refs);
    return generateByJsonRefs(input, refs);
  }

  return generatePlain(input);
}

export { mimeOf };
