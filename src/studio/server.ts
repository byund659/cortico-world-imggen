/**
 * 生图工作室的本地网页服务（只监听 127.0.0.1）。
 *
 * 为什么要在扩展里起这个：参考库是文件夹 + entry.json，靠手改 JSON 加素材太难受，
 * 靠聊天让模型加又看不见图。所以开一个本机页面，能看图、能拖图、能改词表、能试生成。
 * 它不出网：绑 127.0.0.1，读写范围限定在参考库目录和产物目录内。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  CATEGORIES,
  addEntry,
  addImageToEntry,
  removeEntry,
  scanLibrary,
  updateEntry,
  parseOutfitByContext,
  type Category,
} from '../library.ts';
import { PRESET_GROUPS, defaultPresets, loadPresets, savePresets, type Presets } from '../presets.ts';
import { resolveUrls } from '../providers.ts';
import { loadSecretKey, maskKey, saveSecretKey } from '../secret.ts';
import { listComfyLoras, listComfyWorkflows, listComfyWorkflowsDetailed } from '../config.ts';
import type { ImggenConfig } from '../config.ts';

const PAGE_FILE = fileURLToPath(new URL('./studio.html', import.meta.url));
const MAX_BODY = 48 * 1024 * 1024;

export interface StudioGenerateRequest {
  /** 本次专用 LoRA（可选）。 */
  lora?: string;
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
  /** 生效配置（含档案覆盖、协议端自动跟随）；没有就退回 getConfig。 */
  getEffectiveConfig?(): ImggenConfig;
  /** 当前后端：cloud = 走接口，local = 走本机 ComfyUI。 */
  getBackend?(): 'cloud' | 'local';
  setBackend?(b: 'cloud' | 'local'): void;
  /** 读本地出图偏好（LoRA / 工作流）。 */
  getComfyPref?(): { comfyLora?: string; comfyWorkflow?: string; activeProfile?: string };
  getProfiles?(): Array<{ name: string; profile: Record<string, unknown>; active: boolean }>;
  useProfile?(name: string): unknown;
  saveProfile?(name: string): unknown;
  /** 改本地出图偏好（LoRA / 工作流 / 本地模型架构）。 */
  setComfyPref?(patch: { comfyLora?: string; comfyWorkflow?: string; comfyArch?: string }): unknown;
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

/** 把页面上传的 data URL 落到临时文件，交给 library 去复制。文件名保持原样（放到按请求分开的子目录里避重名）。 */
function materialize(name: string, dataUrl: string, outDir: string): string | null {
  const decoded = decodeDataUrl(dataUrl);
  if (!decoded) return null;
  const safe = String(name || 'upload').replace(/[\\/:*?"<>|]/g, '_');
  const base = safe.replace(/\.[^.]*$/, '') || 'upload';
  const dir = join(outDir, Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, base + '.' + decoded.ext);
  writeFileSync(file, decoded.bytes);
  return file;
}

function outputsOf(dir: string, limit = 60): Array<{ name: string; path: string; mtime: number }> {
  const out: Array<{ name: string; path: string; mtime: number }> = [];
  const walk = (d: string, depth: number): void => {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const full = join(d, n);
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
      if (!MIME[extname(n).toLowerCase()]) continue;
      out.push({ name: n, path: full, mtime: st.mtimeMs });
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

export class StudioServer {
  /** 优先用「生效配置」：协议端地址自动跟随、档案覆盖都在里面。 */
  private effectiveConfig(): ImggenConfig {
    return this.deps.getEffectiveConfig ? this.deps.getEffectiveConfig() : this.deps.getConfig();
  }

  private server: Server | null = null;
  private port = 0;

  constructor(private readonly deps: StudioDeps) {}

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

    // 先试配置端口后面的 12 个，全被占用再用系统分配的空闲端口（port 0）。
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
        // port 为 0 时由系统挑，真实端口要从 server.address() 里读。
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
      json(res, 200, {
        backend: this.deps.getBackend?.() ?? 'cloud',
        requestStyle: cfg.requestStyle,
        endpoint: cfg.endpoint,
        comfyUrl: cfg.comfyUrl,
        comfyArch: cfg.comfyArch ?? 'krea2',
        comfyUnet: cfg.comfyUnet,
        comfyLora: this.comfyValue(cfg, "comfyLora"),
        comfyWorkflow: this.comfyValue(cfg, "comfyWorkflow"),
        comfyLoraStrength: cfg.comfyLoraStrength,
        comfyLoras: listComfyLoras(cfg.comfyModelsDir),
          comfyWorkflows: listComfyWorkflows(cfg.comfyWorkflowDir),
          comfyWorkflowArchs: Object.fromEntries(listComfyWorkflowsDetailed(cfg.comfyWorkflowDir).map((w) => [w.name, w.arch])),
          profiles: this.deps.getProfiles?.() ?? [],
          activeProfile: this.comfyPrefValue("activeProfile"),
      });
      return;
    }

    if (req.method === 'POST' && path === '/api/backend') {
      const body = await readJson<{ backend?: string; comfyLora?: string; comfyWorkflow?: string; comfyArch?: string; profile?: string; saveProfile?: string }>(req);
      const patch: { comfyLora?: string; comfyWorkflow?: string; comfyArch?: string } = {};
      if (typeof body.comfyLora === 'string') patch.comfyLora = body.comfyLora;
      if (typeof body.comfyWorkflow === 'string') patch.comfyWorkflow = body.comfyWorkflow;
      if (typeof body.comfyArch === 'string') {
        const a = body.comfyArch.trim().toLowerCase();
        if (a !== 'krea2' && a !== 'anima') {
          json(res, 400, { ok: false, error: 'comfyArch 只能是 krea2 或 anima' });
          return;
        }
        patch.comfyArch = a;
      }

    // 档案：整组切换 / 把当前设置存成档案
    if (typeof body.profile === 'string' && body.profile.trim()) {
      this.deps.useProfile?.(body.profile.trim());
    }
    if (typeof body.saveProfile === 'string' && body.saveProfile.trim()) {
      this.deps.saveProfile?.(body.saveProfile.trim());
    }

      if (body.backend !== undefined) {
        const b = body.backend;
        if (b !== 'cloud' && b !== 'local') {
          json(res, 400, { ok: false, error: 'backend 只能是 cloud 或 local' });
          return;
        }
        this.deps.setBackend?.(b);
      }
      if (Object.keys(patch).length) {
        if (!this.deps.setComfyPref) {
          json(res, 500, { ok: false, error: '这个版本不支持改 LoRA / 工作流' });
          return;
        }
        this.deps.setComfyPref(patch);
      }
      if (body.backend === undefined && !Object.keys(patch).length) {
        json(res, 400, { ok: false, error: '没给要改的东西（backend / comfyLora / comfyWorkflow）' });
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
      const saved = loadSecretKey(this.deps.saveDir());
      json(res, 200, { set: !!saved, masked: maskKey(saved), fromEnv: !saved && !!process.env[this.deps.getConfig().apiKeySecret ?? ''] });
      return;
    }

    if (req.method === 'POST' && path === '/api/secret') {
      const body = await readJson<{ key?: string }>(req);
      const key = String(body.key ?? '').trim();
      saveSecretKey(this.deps.saveDir(), key);
      json(res, 200, { ok: true, set: !!key, masked: maskKey(key) });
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
      const id = addEntry(this.deps.libraryRoot(), {
        category: body.category,
        name,
        desc: body.desc ?? '',
        persona: body.persona ?? '',
        expressions: body.expressions ?? '',
        defaultOutfit: body.defaultOutfit ?? '',
        outfitByContext: parseOutfitByContext(body.outfitByContext),
        aliases: String(body.aliases ?? '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
        tags: String(body.tags ?? '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
        images: files,
      }, problems);
      json(res, 200, { ok: true, id, problems });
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
      const added: string[] = [];
      for (const f of body.files ?? []) {
        const file = materialize(f.name, f.dataUrl, tmp);
        if (!file) continue;
        const saved = addImageToEntry(this.deps.libraryRoot(), body.category, body.id, file);
        if (saved) added.push(saved);
      }
      json(res, 200, { ok: true, added });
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

    json(res, 404, { ok: false, error: '没有这个接口：' + path });
  }

  /** 偏好优先，其次设置页。 */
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
        loose: e.loose,
        images: e.images.map((n) => '/api/image?path=' + encodeURIComponent(join(e.dir, n))),
      }));
    }
    return {
      config: {
        model: cfg.model,
        endpoint: cfg.endpoint,
        backend,
        comfyUrl: cfg.comfyUrl,
        comfyUnet: cfg.comfyUnet,
        comfyLora: this.comfyValue(cfg, "comfyLora"),
        comfyWorkflow: this.comfyValue(cfg, "comfyWorkflow"),
        comfyLoraStrength: cfg.comfyLoraStrength,
        comfyLoras: listComfyLoras(cfg.comfyModelsDir),
          comfyWorkflows: listComfyWorkflows(cfg.comfyWorkflowDir),
          profiles: this.deps.getProfiles?.() ?? [],
          activeProfile: this.comfyPrefValue("activeProfile"),
        // 面板里只填了域名也能用，但得让人看见实际会打到哪个地址，不然 404 没法查。
        generateUrl: resolveUrls(cfg.endpoint).generate,
        editsUrl: resolveUrls(cfg.endpoint).edits,
        refMode: cfg.refMode,
        hasKey: !!cfg.apiKey || !!loadSecretKey(this.deps.saveDir()) || !!process.env[cfg.apiKeySecret ?? ''],
        size: cfg.size,
        maxRefs: cfg.maxRefs,
        saveDir: this.deps.saveDir(),
        libraryRoot: this.deps.libraryRoot(),
      },
      library: byCategory,
      presets,
      outputs: outputsOf(this.deps.saveDir()).map((o) => ({
        name: o.name,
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
