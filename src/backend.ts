/**
 * 「用云端还是本地」+「本地用哪个 LoRA / 哪个工作流」的开关，外加「后端档案」。
 *
 * 存在 <数据目录>/imggen-backend.json，工作室页面点一下就能改，
 * 优先级高于设置页：local 强制走 ComfyUI、cloud 强制走接口；
 * comfyLora / comfyWorkflow 留空表示「跟随设置页」。
 * 桌宠也能通过 imggen_comfy 工具改这几个值。
 *
 * 档案（profiles）：把「后端 + 接口/模型/参数」存成一组，切换时整组生效，
 * 所以云端和本地各自的 endpoint / model / refMode 不会互相污染。
 * key 不放这里（会跟着配置文件被贴进群里），放 imggen-secret.json 的 profiles 里。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export type Backend = 'cloud' | 'local';

/** 一份档案能覆盖的字段（都是设置页里的同名项）。 */
export interface ProfileOverride {
  backend?: Backend;
  endpoint?: string;
  model?: string;
  refMode?: 'auto' | 'edits' | 'json' | 'none';
  requestStyle?: string;
  size?: string;
  comfyUrl?: string;
  comfyArch?: string;
  comfyWorkflow?: string;
  comfyLora?: string;
  comfyLoraStrength?: number;
  comfyLoras?: Array<{ file: string; strength?: number }>;
  comfyUnet?: string;
  comfyClip?: string;
  comfyVae?: string;
}

export interface BackendPref {
  backend?: Backend;
  /** 本地出图挂的 LoRA；空字符串 = 明确不挂；undefined = 跟随设置页。 */
  comfyLora?: string;
  /** 自定义工作流 JSON 路径；空字符串 = 用内置；undefined = 跟随设置页。 */
  comfyWorkflow?: string;
  /** 本地模型架构：krea2 / anima / moss；空字符串或 undefined = 跟随设置页。 */
  comfyArch?: string;
  /** 多角色/多 LoRA 叠加列表（优先级高于单槽 comfyLora）。 */
  comfyLoras?: Array<{ file: string; strength?: number }>;
  /** 当前生效的档案名。 */
  activeProfile?: string;
  /** 档案表。 */
  profiles?: Record<string, ProfileOverride>;
}

const OVERRIDE_KEYS: Array<keyof ProfileOverride> = [
  'endpoint', 'model', 'refMode', 'requestStyle', 'size',
  'comfyUrl', 'comfyArch', 'comfyWorkflow', 'comfyLora', 'comfyLoraStrength', 'comfyUnet', 'comfyClip', 'comfyVae',
];

function cleanProfile(raw: unknown): ProfileOverride | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const out: ProfileOverride = {};
  if (src.backend === 'local' || src.backend === 'cloud') out.backend = src.backend;
  for (const k of OVERRIDE_KEYS) {
    const v = src[k];
    if (typeof v === 'string') (out as Record<string, unknown>)[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) (out as Record<string, unknown>)[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

export function readPref(file: string): BackendPref | null {
  try {
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const out: BackendPref = {};
    if (raw.backend === 'local' || raw.backend === 'cloud') out.backend = raw.backend;
    if (typeof raw.comfyLora === 'string') out.comfyLora = raw.comfyLora;
    if (typeof raw.comfyWorkflow === 'string') out.comfyWorkflow = raw.comfyWorkflow;
    if (raw.comfyArch === 'krea2' || raw.comfyArch === 'anima' || raw.comfyArch === 'moss') out.comfyArch = raw.comfyArch;
    if (Array.isArray(raw.comfyLoras)) {
      const loras = raw.comfyLoras
        .map((x) => {
          if (typeof x === 'string') return x.trim() ? { file: x.trim() } : null;
          if (!x || typeof x !== 'object') return null;
          const o = x as { file?: unknown; strength?: unknown };
          const file = typeof o.file === 'string' ? o.file.trim() : '';
          if (!file) return null;
          const strength = typeof o.strength === 'number' && Number.isFinite(o.strength) ? o.strength : undefined;
          return strength !== undefined ? { file, strength } : { file };
        })
        .filter((x): x is { file: string; strength?: number } => !!x);
      if (loras.length) out.comfyLoras = loras;
    }
    if (typeof raw.activeProfile === 'string') out.activeProfile = raw.activeProfile;
    if (raw.profiles && typeof raw.profiles === 'object') {
      const profiles: Record<string, ProfileOverride> = {};
      for (const [name, p] of Object.entries(raw.profiles as Record<string, unknown>)) {
        const c = cleanProfile(p);
        if (c) profiles[name] = c;
      }
      if (Object.keys(profiles).length) out.profiles = profiles;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

export function writePref(file: string, patch: BackendPref): BackendPref {
  const cur = readPref(file) ?? {};
  const next: BackendPref = { ...cur, ...patch };
  // profiles 是整表替换，不做深合并（调用方传完整表）
  writeFileSync(file, JSON.stringify({ ...next, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  return next;
}

/** 兼容旧接口：只要 backend。 */
export function readBackend(file: string): Backend | null {
  return readPref(file)?.backend ?? null;
}

export function writeBackend(file: string, backend: Backend): void {
  writePref(file, { backend });
}

/** 当前档案的覆盖值（没有档案就是空对象）。 */
export function activeOverrides(pref: BackendPref | null): ProfileOverride {
  if (!pref?.activeProfile || !pref.profiles) return {};
  return pref.profiles[pref.activeProfile] ?? {};
}

export function listProfiles(pref: BackendPref | null): Array<{ name: string; profile: ProfileOverride; active: boolean }> {
  if (!pref?.profiles) return [];
  return Object.entries(pref.profiles)
    .map(([name, profile]) => ({ name, profile, active: name === pref.activeProfile }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 切档案：同时把 backend 字段对齐到档案里的 backend。 */
export function switchProfile(file: string, name: string): BackendPref {
  const cur = readPref(file) ?? {};
  const target = cur.profiles?.[name];
  if (!target) throw new Error('没有这个档案：' + name);
  return writePref(file, {
    activeProfile: name,
    backend: target.backend ?? cur.backend,
    comfyArch: target.comfyArch ?? cur.comfyArch,
    comfyLora: target.comfyLora ?? cur.comfyLora,
    comfyLoras: target.comfyLoras ?? cur.comfyLoras,
    comfyWorkflow: target.comfyWorkflow ?? cur.comfyWorkflow,
  });
}

/** 存/更新一份档案（默认把当前设置收进去）。 */
export function upsertProfile(file: string, name: string, profile: ProfileOverride): BackendPref {
  const cur = readPref(file) ?? {};
  const profiles = { ...(cur.profiles ?? {}), [name]: { ...(cur.profiles?.[name] ?? {}), ...profile } };
  // 只有第一次建的时候才自动设为当前，避免连续保存把当前档案顶掉
  const activeProfile = cur.activeProfile ?? name;
  return writePref(file, { profiles, activeProfile });
}

export function removeProfile(file: string, name: string): BackendPref {
  const cur = readPref(file) ?? {};
  const profiles = { ...(cur.profiles ?? {}) };
  delete profiles[name];
  return writePref(file, { profiles, activeProfile: cur.activeProfile === name ? undefined : cur.activeProfile });
}
