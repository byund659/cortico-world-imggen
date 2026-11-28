import { existsSync } from 'node:fs';

/**
 * 直接和协议端（SnowLuma / NapCat）的 OneBot v11 HTTP 接口说话。
 *
 * 为什么不走 qq_send：Cortico 禁止 World 之间互相调用，而 QQ World 的图片库索引在它自己的内存里，
 * 外部往里塞文件不会被认（`[图片:文件名]` 只认索引里的哈希名）。所以这里自己发一条图片消息。
 */

export interface SendTarget {
  kind: 'private' | 'group';
  id: string;
}

/** 接受 private:123、group:456、纯数字（按私聊）。 */
export function parseTarget(raw: string): SendTarget | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const m = /^(private|group)\s*[:：]\s*(\d{4,15})$/i.exec(s);
  if (m) return { kind: m[1]!.toLowerCase() as 'private' | 'group', id: m[2]! };
  if (/^\d{4,15}$/.test(s)) return { kind: 'private', id: s };
  return null;
}

export function describeTarget(t: SendTarget): string {
  return t.kind === 'private' ? '私聊 ' + t.id : '群 ' + t.id;
}

interface ApiReply {
  status?: string;
  retcode?: number;
  message?: string;
  wording?: string;
  data?: unknown;
}

async function call(cfg: { onebotHttpUrl: string }, token: string, action: string, body: unknown, timeoutMs = 20_000): Promise<{ ok: boolean; detail: string; data?: unknown }> {
  const url = cfg.onebotHttpUrl.replace(/\/+$/, '') + '/' + action;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const err = e as Error;
    const why = err?.name === 'TimeoutError' ? '协议端 ' + Math.round(timeoutMs / 1000) + ' 秒没响应' : String(err?.message ?? err);
    return { ok: false, detail: '连不上协议端（' + url + '）：' + why };
  }
  const text = await res.text();
  let json: ApiReply | null = null;
  try {
    json = JSON.parse(text) as ApiReply;
  } catch {
    /* 协议端偶尔回非 JSON */
  }
  if (!res.ok) return { ok: false, detail: '协议端返回 HTTP ' + res.status + '：' + text.slice(0, 200) };
  if (!json) return { ok: false, detail: '协议端返回的不是 JSON：' + text.slice(0, 200) };
  if (json.status === 'ok' || json.retcode === 0) return { ok: true, detail: 'ok', data: json.data };
  const why = json.wording || json.message || JSON.stringify(json).slice(0, 200);
  return { ok: false, detail: '协议端拒绝了（retcode ' + (json.retcode ?? '?') + '）：' + why };
}

/** 发一组图，可选在末尾带一句话，都在同一个消息气泡里。 */
export async function sendImages(
  cfg: { onebotHttpUrl: string },
  token: string,
  target: SendTarget,
  items: ReadonlyArray<{ bytes: Buffer }>,
  caption?: string,
  /** 可选：本地文件路径。给了就用 file:// 直传，比 base64 快两个数量级。 */
  filePaths?: ReadonlyArray<string>,
): Promise<{ ok: boolean; detail: string }> {
  if (!items.length) return { ok: false, detail: '没有要发的图。' };
  const segments: Array<Record<string, unknown>> = items.map((it, i) => {
    const p = String(filePaths?.[i] ?? '').trim();
    // 同机部署时 file:// 最快（1800 KB 图：0.7 秒 vs base64 的 79 秒）
    if (p && existsSync(p)) {
      return { type: 'image', data: { file: 'file:///' + p.replace(/\\/g, '/') } };
    }
    return { type: 'image', data: { file: 'base64://' + it.bytes.toString('base64') } };
  });
  const text = String(caption ?? '').trim();
  if (text) segments.push({ type: 'text', data: { text } });
  const action = target.kind === 'private' ? 'send_private_msg' : 'send_group_msg';
  const body = target.kind === 'private'
    ? { user_id: Number(target.id), message: segments }
    : { group_id: Number(target.id), message: segments };
  const r = await call(cfg, token, action, body, 180_000);
  return { ok: r.ok, detail: r.ok ? '已发到' + describeTarget(target) : r.detail };
}

/** 确认协议端在线，顺便拿登录号，给设置页的状态灯用。 */
export async function loginInfo(cfg: { onebotHttpUrl: string }, token: string): Promise<{ ok: boolean; detail: string }> {
  const r = await call(cfg, token, 'get_login_info', {}, 8_000);
  if (!r.ok) return r;
  const d = r.data as { user_id?: number; nickname?: string } | undefined;
  return { ok: true, detail: (d?.nickname ?? '') + (d?.user_id ? '（' + d.user_id + '）' : '') };
}
