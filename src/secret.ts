/**
 * 接口密钥的本地存放。
 *
 * 为什么不放在 config.json：那份配置会被导出、被贴进群里求助，明文 key 跟着一起走。
 * 所以单独存一份在数据目录，页面上只显示尾号，永远不回传明文。
 * Windows 没有 chmod 的意义，其它平台尽量设成仅本人可读。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SECRET_FILE = 'imggen-secret.json';

export function secretPath(dir: string): string {
  return join(dir, SECRET_FILE);
}

export function loadSecretKey(dir: string): string {
  try {
    const file = secretPath(dir);
    if (!existsSync(file)) return '';
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { apiKey?: unknown };
    return typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
  } catch {
    return '';
  }
}

/** 读某个后端档案的 key（没有就回落到全局 key）。 */
export function loadProfileKey(dir: string, profile: string): string {
  try {
    const file = secretPath(dir);
    if (!existsSync(file)) return '';
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { profiles?: Record<string, unknown> };
    const v = parsed.profiles?.[profile];
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

/** 存某个后端档案的 key，不动全局 key。 */
export function saveProfileKey(dir: string, profile: string, key: string): void {
  const file = secretPath(dir);
  let parsed: { apiKey?: string; profiles?: Record<string, string> } = {};
  try {
    if (existsSync(file)) parsed = JSON.parse(readFileSync(file, 'utf8')) as typeof parsed;
  } catch {
    parsed = {};
  }
  const profiles = { ...(parsed.profiles ?? {}), [profile]: String(key ?? '').trim() };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...parsed, profiles }, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows 上没意义 */ }
}

export function saveSecretKey(dir: string, key: string): void {
  const file = secretPath(dir);
  const value = String(key ?? '').trim();
  let parsed: { apiKey?: string; profiles?: Record<string, string> } = {};
  try {
    if (existsSync(file)) parsed = JSON.parse(readFileSync(file, 'utf8')) as typeof parsed;
  } catch {
    parsed = {};
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...parsed, apiKey: value }, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows 上没有意义，忽略 */
  }
}

/** 列出每个档案的脱敏 key（未设则不包含）。 */
export function listProfileKeyMasks(dir: string): Record<string, string> {
  try {
    const file = secretPath(dir);
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { profiles?: Record<string, unknown> };
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.profiles ?? {})) {
      if (typeof v === 'string' && v.trim()) out[k] = maskKey(v);
    }
    return out;
  } catch {
    return {};
  }
}

/** 只露头尾，中间打码：sk-abc…wxyz */
export function maskKey(key: string): string {
  const v = String(key ?? '').trim();
  if (!v) return '';
  if (v.length <= 8) return '****';
  return v.slice(0, 3) + '…' + v.slice(-4);
}
