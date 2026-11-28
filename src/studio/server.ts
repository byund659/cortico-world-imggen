/**
 * 生图工作室的本地网页服务（只监听 127.0.0.1）。
 *
 * v0.5.0 双轨分流：
 * - 云端模式：极简 API 设置（含测试连接与多档案）+ 上传人设卡 + 试画与画廊
 * - 本地 ComfyUI 模式：三架构（Anima / Krea2 / MOSS）+ 多 LoRA 叠加 + 显存/队列控制 + UI 工作流导入转换 + 图生图重绘
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  CATEGORIES,
  addEntry,
  addImageToEntry,
  removeEntry,
  removeImageFromEntry,
  scanLibrary,
  updateEntry,
  parseOutfitByContext,
  type Category,
} from '../library.ts';
import { PRESET_GROUPS, defaultPresets, loadPresets, savePresets, type Presets } from '../presets.ts';
import { resolveUrls } from '../providers.ts';
import { listProfileKeyMasks, loadProfileKey, loadSecretKey, maskKey, saveSecretKey } from '../secret.ts';
import { listComfyLoras, listComfyWorkflows, listComfyWorkflowsDetailed } from '../config.ts';
import type { ImggenConfig } from '../config.ts';
import type { LoraInfo } from '../lora-catalog.ts';

const PAGE_FILE = fileURLToPath(new URL('./studio.html', import.meta.url));
const MAX_BODY = 48 * 1024 * 1024;

export interface StudioGenerateRequest {
  lora?: string;
  loras?: Array<{ file: string; strength?: number }>;
  workflow?: string;
  arch?: 'krea2' | 'anima' | 'moss';
  negative?: string;
  steps?: number;
  cfgScale?: number;
  sampler?: string;
  scheduler?: string;
  seed?: number;
  prompt: string;
  situation?: string;
  expression?: string;
  pose?: string;
  shot?: string;
  light?: string;
  characters?: string[];
  outfits?: string[];
  scene?: string;
  props?: string[];
  size?: string;
  count?: number;
}

export interface StudioGenerateResult {
  ok: boolean;
  message: string;
  prompt?: string;
  keywords?: Array<{ group: string; value: string }>;
  refs?: string[];
  images?: Array<{ name: string; dataUrl: string }>;
}

export interface StudioDeps {
  getConfig(): ImggenConfig;
  getEffectiveConfig?(): ImggenConfig;
  getBackend?(): 'cloud' | 'local';
  setBackend?(b: 'cloud' | 'local'): void;
  getComfyPref?(): {
    comfyLora?: string;
    comfyLoras?: Array<{ file: string; strength?: number }>;
    comfyWorkflow?: string;
    comfyArch?: string;
    activeProfile?: string;
  };
  getProfiles?(): Array<{ name: string; profile: Record<string, unknown>; active: boolean }>;
  useProfile?(name: string): unknown;
  saveProfile?(name: string, patch: Record<string, unknown>, key?: string): unknown;
  removeProfile?(name: string): unknown;
  setComfyPref?(patch: { comfyLora?: string; comfyLoras?: Array<{ file: string; strength?: number }>; comfyWorkflow?: string; comfyArch?: string }): unknown;
  loraCatalog?(): LoraInfo[];
  workflowDetail?(name: string): string;
  importWorkflow?(filename: string, jsonText: string): { savedName: string; arch: string; convertedFromUi: boolean; summary: unknown };
  comfyLive?(): Promise<{ online: boolean; comfyVersion?: string; gpuName?: string; vramTotal?: number; vramFree?: number; running: number; pending: number; residentArch: string }>;
  comfyFree?(): Promise<boolean>;
  comfyInterrupt?(): Promise<boolean>;
  comfyRestart?(): Promise<{ ok: boolean; detail: string }>;
  testCloud?(patch: Partial<ImggenConfig>, key?: string): Promise<{ ok: boolean; detail: string }>;
  redraw?(req: { file: string; prompt: string; denoise?: number; lora?: string; loras?: Array<{ file: string; strength?: number }> }): Promise<StudioGenerateResult>;
  libraryRoot(): string;
  saveDir(): string;
  presetsFile(): string;
  generate(req: StudioGenerateRequest): Promise<StudioGenerateResult>;
  log?(msg: string, extra?: unknown): void;
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

function json(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > MAX_BODY) {
        reject(new Error('请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const text = await readBody(req);
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error('请求不是合法 JSON');
  }
}

function isInside(root: string, file: string): boolean {
  const r = resolve(root);
  const f = resolve(file);
  return f === r || f.startsWith(r.endsWith(sep) ? r : r + sep);
}

function decodeDataUrl(dataUrl: string): { bytes: Buffer; ext: string } | null {
  const m = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(String(dataUrl ?? '').trim());
  if (!m) return null;
  const mime = m[1]!.toLowerCase();
  const ext = mime.includes('jpeg') ? 'jpg' : mime.split('/')[1]!.replace('svg+xml', 'svg');
  try {
    return { bytes: Buffer.from(m[2]!, 'base64'), ext };
  } catch {
    return null;
  }
}

function materialize(name: string, dataUrl: string, tempDir: string): string | null {
  const decoded = decodeDataUrl(dataUrl);
  if (!decoded) return null;
  const clean = (name || 'upload.' + decoded.ext).replace(/[\\/:*?"<>|]/g, '_');
  const sub = join(tempDir, Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6));
  mkdirSync(sub, { recursive: true });
  const file = join(sub, clean);
  writeFileSync(file, decoded.bytes);
  return file;
}

function cleanupTempFiles(files: string[]): void {
  for (const f of files) {
    try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ }
  }
}

function outputsOf(root: string, limit = 60): Array<{ name: string; path: string; mtime: number }> {
  const out: Array<{ name: string; path: string; mtime: number }> = [];
  const walk = (dir: string, depth: number): void => {
    let list: string[];
    try { list = readdirSync(dir); } catch { return; }
    for (const entry of list) {
      const full = join(dir, entry);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (depth < 2) walk(full, depth + 1);
        continue;
      }
      if (!/\.(png|jpe?g|webp|gif)$/i.test(entry)) continue;
      out.push({ name: entry, path: full, mtime: st.mtimeMs });
    }
  };
  walk(root, 0);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

export class StudioServer {
  private readonly deps: StudioDeps;
  private server: Server | null = null;
  private port = 0;

  constructor(deps: StudioDeps) {
    this.deps = deps;
  }

  private effectiveConfig(): ImggenConfig {
    return this.deps.getEffectiveConfig ? this.deps.getEffectiveConfig() : this.deps.getConfig();
  }

  get url(): string | null {
    return this.server && this.port ? 'http://127.0.0.1:' + this.port : null;
  }

  async start(preferredPort: number): Promise<string | null> {
    if (this.server) return this.url;
    const page = existsSync(PAGE_FILE) ? readFileSync(PAGE_FILE, 'utf8') : '<h1>studio.html 缺失</h1>';
    const server = createServer((req, res) => {
      void this.handle(req, res, page).catch((e) => {
        json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) });
      });
    });
    this.server = server;

    const candidates = [...Array.from({ length: 12 }, (_, i) => preferredPort + i), 0];
    for (const port of candidates) {
      const ok = await new Promise<boolean>((resolveTry) => {
        const onError = (e: NodeJS.ErrnoException): void => {
          server.removeListener('listening', onListening);
          if (e.code === 'EADDRINUSE') resolveTry(false);
          else {
            this.deps.log?.('工作室端口监听失败', { port, error: e.message });
            resolveTry(false);
          }
        };
        const onListening = (): void => {
          server.removeListener('error', onError);
          resolveTry(true);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });
      if (ok) {
        const addr = server.address();
        this.port = typeof addr === 'object' && addr ? addr.port : port;
        server.on('error', (e) => this.deps.log?.('工作室服务出错', { error: String(e) }));
        this.deps.log?.('生图工作室页面已启动', { url: this.url });
        return this.url;
      }
    }
    this.server = null;
    return null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    if (server) await new Promise<void>((r) => server.close(() => r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse, page: string): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/icon.png') {
      try {
        const iconPath = new URL('../../icon.png', import.meta.url);
        const buf = readFileSync(iconPath);
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
        res.end(buf);
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('no icon');
      }
      return;
    }

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page);
      return;
    }

    if (req.method === 'GET' && path === '/api/backend') {
      const cfg = this.effectiveConfig();
      const wfs = listComfyWorkflowsDetailed(cfg.comfyWorkflowDir);
      json(res, 200, {
        backend: this.deps.getBackend?.() ?? 'cloud',
        requestStyle: cfg.requestStyle,
        endpoint: cfg.endpoint,
        comfyUrl: cfg.comfyUrl,
        comfyArch: cfg.comfyArch ?? 'krea2',
        comfyUnet: cfg.comfyUnet,
        comfyLora: this.comfyValue(cfg, 'comfyLora'),
        comfyLoras: this.deps.getComfyPref?.()?.comfyLoras ?? [],
        comfyWorkflow: this.comfyValue(cfg, 'comfyWorkflow'),
        comfyWorkflowDir: cfg.comfyWorkflowDir,
        comfyLoraStrength: cfg.comfyLoraStrength,
        comfyLorasList: listComfyLoras(cfg.comfyModelsDir),
        comfyWorkflows: wfs.map((w) => w.name),
        comfyWorkflowArchs: Object.fromEntries(wfs.map((w) => [w.name, w.arch])),
        profiles: this.deps.getProfiles?.() ?? [],
        activeProfile: this.comfyPrefValue('activeProfile'),
      });
      return;
    }

    if (req.method === 'POST' && path === '/api/backend') {
      const body = await readJson<{
        backend?: string;
        comfyLora?: string;
        comfyLoras?: Array<{ file: string; strength?: number }>;
        comfyWorkflow?: string;
        comfyArch?: string;
        profile?: string;
        saveProfile?: string;
        removeProfile?: string;
        profilePatch?: Record<string, unknown>;
        apiKey?: string;
      }>(req);
      const patch: {
        comfyLora?: string;
        comfyLoras?: Array<{ file: string; strength?: number }>;
        comfyWorkflow?: string;
        comfyArch?: string;
      } = {};
      if (typeof body.comfyLora === 'string') patch.comfyLora = body.comfyLora;
      if (Array.isArray(body.comfyLoras)) patch.comfyLoras = body.comfyLoras;
      if (typeof body.comfyWorkflow === 'string') patch.comfyWorkflow = body.comfyWorkflow;
      if (typeof body.comfyArch === 'string') {
        const a = body.comfyArch.trim().toLowerCase();
        if (a !== 'krea2' && a !== 'anima' && a !== 'moss') {
          json(res, 400, { ok: false, error: 'comfyArch 只能是 krea2、anima 或 moss' });
          return;
        }
        patch.comfyArch = a;
      }

      let didSomething = false;
      if (typeof body.profile === 'string' && body.profile.trim()) {
        this.deps.useProfile?.(body.profile.trim());
        didSomething = true;
      }
      if (typeof body.saveProfile === 'string' && body.saveProfile.trim()) {
        const ef = this.effectiveConfig();
        const mergedPatch: Record<string, unknown> = {
          backend: body.backend ?? this.deps.getBackend?.() ?? 'cloud',
          endpoint: ef.endpoint,
          model: ef.model,
          refMode: ef.refMode,
          size: ef.size,
          comfyUrl: ef.comfyUrl,
          comfyArch: ef.comfyArch,
          comfyWorkflow: ef.comfyWorkflow,
          comfyLora: ef.comfyLora,
          comfyLoraStrength: ef.comfyLoraStrength,
          ...(body.profilePatch ?? {}),
        };
        this.deps.saveProfile?.(body.saveProfile.trim(), mergedPatch, typeof body.apiKey === 'string' ? body.apiKey : undefined);
        didSomething = true;
      }
      if (typeof body.removeProfile === 'string' && body.removeProfile.trim()) {
        this.deps.removeProfile?.(body.removeProfile.trim());
        didSomething = true;
      }

      if (body.backend !== undefined) {
        const b = body.backend;
        if (b !== 'cloud' && b !== 'local') {
          json(res, 400, { ok: false, error: 'backend 只能是 cloud 或 local' });
          return;
        }
        this.deps.setBackend?.(b);
        didSomething = true;
      }
      if (Object.keys(patch).length) {
        if (!this.deps.setComfyPref) {
          json(res, 500, { ok: false, error: '这个版本不支持改 LoRA / 工作流' });
          return;
        }
        this.deps.setComfyPref(patch);
        didSomething = true;
      }
      if (!didSomething) {
        json(res, 400, { ok: false, error: '没给要改的东西' });
        return;
      }
      json(res, 200, { ok: true, backend: this.deps.getBackend?.() ?? 'cloud', ...patch });
      return;
    }

    if (req.method === 'GET' && path === '/api/state') {
      json(res, 200, this.state());
      return;
    }

    if (req.method === 'GET' && path === '/api/secret') {
      const cfg = this.effectiveConfig();
      const active = this.comfyPrefValue('activeProfile');
      const profileKey = active ? loadProfileKey(this.deps.saveDir(), active) : '';
      const globalKey = loadSecretKey(this.deps.saveDir());
      const envKey = process.env[cfg.apiKeySecret ?? ''] ?? '';
      const effectiveKey = profileKey || cfg.apiKey || globalKey || envKey;
      json(res, 200, {
        set: !!effectiveKey,
        masked: maskKey(effectiveKey),
        fromEnv: !profileKey && !cfg.apiKey && !globalKey && !!envKey,
        profileKeys: listProfileKeyMasks(this.deps.saveDir()),
      });
      return;
    }

    if (req.method === 'POST' && path === '/api/secret') {
      const body = await readJson<{ key?: string }>(req);
      const key = String(body.key ?? '').trim();
      saveSecretKey(this.deps.saveDir(), key);
      json(res, 200, { ok: true, set: !!key, masked: maskKey(key) });
      return;
    }

    if (req.method === 'POST' && path === '/api/cloud/test') {
      if (!this.deps.testCloud) {
        json(res, 501, { ok: false, detail: '不支持测试连接' });
        return;
      }
      const body = await readJson<{ endpoint?: string; model?: string; refMode?: ImggenConfig['refMode']; requestStyle?: ImggenConfig['requestStyle']; size?: string; key?: string }>(req);
      const resTest = await this.deps.testCloud(
        {
          ...(body.endpoint ? { endpoint: body.endpoint } : {}),
          ...(body.model ? { model: body.model } : {}),
          ...(body.refMode ? { refMode: body.refMode } : {}),
          ...(body.requestStyle ? { requestStyle: body.requestStyle } : {}),
          ...(body.size ? { size: body.size } : {}),
        },
        body.key,
      );
      json(res, 200, resTest);
      return;
    }

    if (req.method === 'GET' && path === '/api/comfy/live') {
      if (!this.deps.comfyLive) {
        json(res, 200, { online: false, running: 0, pending: 0, residentArch: '' });
        return;
      }
      const live = await this.deps.comfyLive();
      json(res, 200, live);
      return;
    }

    if (req.method === 'POST' && path === '/api/comfy/free') {
      const ok = await (this.deps.comfyFree?.() ?? Promise.resolve(false));
      json(res, 200, { ok });
      return;
    }

    if (req.method === 'POST' && path === '/api/comfy/interrupt') {
      const ok = await (this.deps.comfyInterrupt?.() ?? Promise.resolve(false));
      json(res, 200, { ok });
      return;
    }

    if (req.method === 'POST' && path === '/api/comfy/restart') {
      const r = await (this.deps.comfyRestart?.() ?? Promise.resolve({ ok: false, detail: '不支持重启' }));
      json(res, 200, r);
      return;
    }

    if (req.method === 'GET' && path === '/api/lora-preview') {
      const name = url.searchParams.get('name') ?? '';
      const catalog = this.deps.loraCatalog?.() ?? [];
      const hit = catalog.find((x) => x.name === name || x.name.replace(/\\/g, '/') === name.replace(/\\/g, '/'));
      if (!hit?.preview || !existsSync(hit.preview)) {
        json(res, 404, { ok: false, error: '无预览图' });
        return;
      }
      const modelsDir = this.effectiveConfig().comfyModelsDir;
      if (modelsDir && !isInside(modelsDir, hit.preview)) {
        json(res, 403, { ok: false, error: '禁止越权读取' });
        return;
      }
      const mime = MIME[extname(hit.preview).toLowerCase()] ?? 'image/png';
      const bytes = readFileSync(hit.preview);
      res.writeHead(200, { 'content-type': mime, 'cache-control': 'max-age=300', 'content-length': bytes.length });
      res.end(bytes);
      return;
    }

    if (req.method === 'GET' && path === '/api/workflows/detail') {
      const name = url.searchParams.get('name') ?? '';
      const detail = this.deps.workflowDetail ? this.deps.workflowDetail(name) : '';
      json(res, 200, { ok: true, detail });
      return;
    }

    if (req.method === 'POST' && path === '/api/workflows/import') {
      if (!this.deps.importWorkflow) {
        json(res, 501, { ok: false, error: '当前版本不支持导入工作流' });
        return;
      }
      const body = await readJson<{ filename: string; content: string }>(req);
      if (!body.filename || !body.content) {
        json(res, 400, { ok: false, error: '缺文件名或工作流 JSON 内容' });
        return;
      }
      const r = this.deps.importWorkflow(body.filename, body.content);
      json(res, 200, { ok: true, ...r });
      return;
    }

    if (req.method === 'GET' && path === '/api/image') {
      this.serveImage(res, url.searchParams.get('path') ?? '');
      return;
    }

    if (req.method === 'POST' && path === '/api/library/add') {
      const body = await readJson<{
        category: Category;
        name: string;
        desc?: string;
        persona?: string;
        expressions?: string;
        defaultOutfit?: string;
        outfitByContext?: unknown;
        loras?: Record<string, { file: string; strength?: number; trigger?: string }>;
        aliases?: string;
        tags?: string;
        files?: Array<{ name: string; dataUrl: string }>;
      }>(req);
      if (!CATEGORIES.includes(body.category)) throw new Error('分类不对：' + String(body.category));
      const name = String(body.name ?? '').trim();
      if (!name) throw new Error('名字是空的');
      const tmp = join(tmpdir(), 'imggen-studio');
      const files = (body.files ?? [])
        .map((f) => materialize(f.name, f.dataUrl, tmp))
        .filter((f): f is string => !!f);
      const problems: string[] = [];
      try {
        const id = addEntry(this.deps.libraryRoot(), {
          category: body.category,
          name,
          desc: body.desc ?? '',
          persona: body.persona ?? '',
          expressions: body.expressions ?? '',
          defaultOutfit: body.defaultOutfit ?? '',
          outfitByContext: parseOutfitByContext(body.outfitByContext),
          loras: body.loras,
          aliases: String(body.aliases ?? '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
          tags: String(body.tags ?? '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
          images: files,
        }, problems);
        json(res, 200, { ok: true, id, problems });
      } finally {
        cleanupTempFiles(files);
      }
      return;
    }

    if (req.method === 'POST' && path === '/api/library/update') {
      const body = await readJson<{ category: Category; id: string; patch: Record<string, unknown> }>(req);
      if (!CATEGORIES.includes(body.category)) throw new Error('分类不对');
      const patch = { ...(body.patch ?? {}) };
      if (Array.isArray(patch.aliases)) patch.aliases = (patch.aliases as string[]).map(String).filter(Boolean);
      else if (typeof patch.aliases === 'string') patch.aliases = patch.aliases.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
      if (typeof patch.tags === 'string') patch.tags = patch.tags.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
      const entry = updateEntry(this.deps.libraryRoot(), body.id, body.category, patch);
      json(res, 200, { ok: !!entry, entry });
      return;
    }

    if (req.method === 'POST' && path === '/api/library/upload') {
      const body = await readJson<{ category: Category; id: string; files: Array<{ name: string; dataUrl: string }> }>(req);
      if (!CATEGORIES.includes(body.category)) throw new Error('分类不对');
      const tmp = join(tmpdir(), 'imggen-studio');
      const created: string[] = [];
      const added: string[] = [];
      try {
        for (const f of body.files ?? []) {
          const file = materialize(f.name, f.dataUrl, tmp);
          if (!file) continue;
          created.push(file);
          const saved = addImageToEntry(this.deps.libraryRoot(), body.category, body.id, file);
          if (saved) added.push(saved);
        }
        json(res, 200, { ok: true, added });
      } finally {
        cleanupTempFiles(created);
      }
      return;
    }

    if (req.method === 'POST' && path === '/api/library/image/remove') {
      const body = await readJson<{ category: Category; id: string; file: string }>(req);
      if (!CATEGORIES.includes(body.category)) throw new Error('分类不对');
      const ok = removeImageFromEntry(this.deps.libraryRoot(), body.category, body.id, body.file);
      json(res, 200, { ok });
      return;
    }

    if (req.method === 'POST' && path === '/api/library/remove') {
      const body = await readJson<{ category: Category; id: string }>(req);
      if (!CATEGORIES.includes(body.category)) throw new Error('分类不对');
      const where = removeEntry(this.deps.libraryRoot(), body.id, body.category);
      json(res, 200, { ok: !!where, trash: where });
      return;
    }

    if (req.method === 'POST' && path === '/api/presets/save') {
      const body = await readJson<{ presets: Presets }>(req);
      const merged = defaultPresets();
      for (const g of PRESET_GROUPS) {
        const list = (body.presets as Record<string, unknown> | undefined)?.[g];
        if (Array.isArray(list)) {
          merged[g] = list
            .map((p) => p as Record<string, unknown>)
            .filter((p) => String(p.name ?? '').trim())
            .map((p) => ({
              id: String(p.id ?? p.name ?? '').trim() || String(p.name),
              name: String(p.name).trim(),
              text: String(p.text ?? ''),
              scene: String(p.scene ?? ''),
              outfit: String(p.outfit ?? ''),
              light: String(p.light ?? ''),
              desc: String(p.desc ?? ''),
              aliases: Array.isArray(p.aliases) ? (p.aliases as string[]).map(String) : String(p.aliases ?? '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
            }));
        }
      }
      savePresets(this.deps.presetsFile(), merged);
      json(res, 200, { ok: true, presets: merged });
      return;
    }

    if (req.method === 'POST' && path === '/api/generate') {
      const body = await readJson<StudioGenerateRequest>(req);
      const result = await this.deps.generate(body);
      json(res, 200, result);
      return;
    }

    if (req.method === 'POST' && path === '/api/redraw') {
      if (!this.deps.redraw) {
        json(res, 501, { ok: false, message: '不支持图生图重绘' });
        return;
      }
      const body = await readJson<{ file: string; prompt: string; denoise?: number; lora?: string; loras?: Array<{ file: string; strength?: number }> }>(req);
      const result = await this.deps.redraw(body);
      json(res, 200, result);
      return;
    }

    if (req.method === 'POST' && path === '/api/outputs/delete') {
      const body = await readJson<{ path: string }>(req);
      const target = String(body.path ?? '').trim();
      if (!target || !isInside(this.deps.saveDir(), target) || !existsSync(target)) {
        json(res, 404, { ok: false, error: '文件不存在或无权删除' });
        return;
      }
      unlinkSync(target);
      json(res, 200, { ok: true });
      return;
    }

    json(res, 404, { ok: false, error: '没有这个接口：' + path });
  }

  private comfyPrefValue(key: 'activeProfile'): string {
    const pref = this.deps.getComfyPref?.();
    return String((pref as Record<string, unknown> | undefined)?.[key] ?? '');
  }

  private comfyValue(cfg: ImggenConfig, key: 'comfyLora' | 'comfyWorkflow'): string {
    const pref = this.deps.getComfyPref?.() ?? {};
    const v = pref[key];
    return v !== undefined ? v : String(cfg[key] ?? '');
  }

  private state(): unknown {
    const cfg = this.effectiveConfig();
    const backend = this.deps.getBackend?.() ?? 'cloud';
    const lib = scanLibrary(this.deps.libraryRoot());
    const { presets, problems } = loadPresets(this.deps.presetsFile());
    const byCategory: Record<string, unknown[]> = {};
    for (const c of CATEGORIES) {
      byCategory[c] = lib.byCategory[c].map((e) => ({
        id: e.id,
        name: e.name,
        aliases: e.aliases,
        tags: e.tags,
        desc: e.desc,
        persona: e.persona,
        expressions: e.expressions,
        defaultOutfit: e.defaultOutfit,
        outfitByContext: e.outfitByContext,
        loras: e.loras ?? {},
        cover: e.cover,
        loose: e.loose,
        images: e.images.map((n) => '/api/image?path=' + encodeURIComponent(join(e.dir, n))),
        imageNames: e.images,
      }));
    }
    const wfs = listComfyWorkflowsDetailed(cfg.comfyWorkflowDir);
    const catalog = (this.deps.loraCatalog?.() ?? []).map((x) => ({
      name: x.name,
      arch: x.arch,
      trigger: x.trigger,
      mainTrigger: x.mainTrigger,
      dim: x.dim,
      size: x.size,
      hasPreview: !!x.preview,
      previewUrl: x.preview ? '/api/lora-preview?name=' + encodeURIComponent(x.name) : '',
    }));
    const active = this.comfyPrefValue('activeProfile');
    const profileKey = active ? loadProfileKey(this.deps.saveDir(), active) : '';
    const globalKey = loadSecretKey(this.deps.saveDir());
    const envKey = process.env[cfg.apiKeySecret ?? ''] ?? '';
    const effectiveKey = profileKey || cfg.apiKey || globalKey || envKey;

    return {
      config: {
        model: cfg.model,
        endpoint: cfg.endpoint,
        requestStyle: cfg.requestStyle,
        backend,
        comfyUrl: cfg.comfyUrl,
        comfyArch: cfg.comfyArch ?? 'krea2',
        comfyUnet: cfg.comfyUnet,
        comfyLora: this.comfyValue(cfg, 'comfyLora'),
        comfyLoras: this.deps.getComfyPref?.()?.comfyLoras ?? [],
        comfyWorkflow: this.comfyValue(cfg, 'comfyWorkflow'),
        comfyWorkflowDir: cfg.comfyWorkflowDir,
        comfyLoraStrength: cfg.comfyLoraStrength,
        comfySteps: cfg.comfySteps,
        comfyCfg: cfg.comfyCfg,
        comfyNegative: cfg.comfyNegative,
        comfyLorasList: listComfyLoras(cfg.comfyModelsDir),
        comfyWorkflows: wfs.map((w) => w.name),
        comfyWorkflowArchs: Object.fromEntries(wfs.map((w) => [w.name, w.arch])),
        loraCatalog: catalog,
        profiles: this.deps.getProfiles?.() ?? [],
        activeProfile: active,
        profileKeys: listProfileKeyMasks(this.deps.saveDir()),
        generateUrl: resolveUrls(cfg.endpoint).generate,
        editsUrl: resolveUrls(cfg.endpoint).edits,
        refMode: cfg.refMode,
        hasKey: !!effectiveKey,
        cloudKeyMasked: maskKey(effectiveKey),
        size: cfg.size,
        maxRefs: cfg.maxRefs,
        saveDir: this.deps.saveDir(),
        libraryRoot: this.deps.libraryRoot(),
      },
      library: byCategory,
      presets,
      outputs: outputsOf(this.deps.saveDir()).map((o) => ({
        name: o.name,
        path: o.path,
        url: '/api/image?path=' + encodeURIComponent(o.path),
        mtime: o.mtime,
      })),
      problems: [...lib.problems, ...problems],
    };
  }

  private serveImage(res: ServerResponse, raw: string): void {
    if (!raw) {
      json(res, 400, { ok: false, error: '缺 path' });
      return;
    }
    const roots = [this.deps.libraryRoot(), this.deps.saveDir()];
    if (!roots.some((r) => isInside(r, raw))) {
      json(res, 403, { ok: false, error: '只能读参考库和产物目录里的图' });
      return;
    }
    if (!existsSync(raw)) {
      json(res, 404, { ok: false, error: '文件不存在' });
      return;
    }
    const mime = MIME[extname(raw).toLowerCase()] ?? 'application/octet-stream';
    try {
      const bytes = readFileSync(raw);
      res.writeHead(200, { 'content-type': mime, 'cache-control': 'max-age=60', 'content-length': bytes.length });
      res.end(bytes);
    } catch (e) {
      json(res, 500, { ok: false, error: String((e as Error)?.message ?? e) });
    }
  }
}
