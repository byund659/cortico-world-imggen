/**
 * ComfyUI 进程管理：切换本地模型架构时重启 ComfyUI。
 *
 * 为什么需要：12 GB 卡上 Krea2（6.97 GB）+ 文本编码器（4.88 GB）已经贴着上限，
 * 在 Anima 之后切回 Krea2 时分配器是脏的，ComfyUI 会掉进 lowvram 补丁模式（每步 50 秒）。
 * 重启一次（~25 秒）比忍着 300 秒划算得多。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export type Arch = 'krea2' | 'anima';

interface RestartResult {
  ok: boolean;
  /** 杀掉的是哪个 PID（0 = 本来就没在跑）。 */
  killedPid: number;
  /** 从杀掉到重新就绪用了多久（毫秒）。 */
  ms: number;
  detail: string;
}

function base(url: string): string {
  return String(url ?? '').replace(/\/+$/, '');
}

/** 把一行命令拆成 argv（支持双引号包住的路径）。 */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = false;
  for (const ch of String(cmd ?? '')) {
    if (ch === '"') { quote = !quote; continue; }
    if (!quote && /\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** 从 unet 文件名认架构。 */
export function archOfUnet(name: string): Arch | '' {
  const n = String(name ?? '').toLowerCase();
  if (!n) return '';
  if (n.includes('anima')) return 'anima';
  if (n.includes('krea')) return 'krea2';
  return '';
}

/**
 * 问 ComfyUI：现在内存里驻留的是哪个架构？
 * 读 /history 最近几条成功任务，从图里的 unet_name 判断。读不到返回空串。
 */
export async function detectResidentArch(comfyUrl: string, timeoutMs = 8000): Promise<Arch | ''> {
  const b = base(comfyUrl);
  if (!b) return '';
  try {
    const r = await fetch(b + '/history?max_items=12', { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return '';
    const h = (await r.json()) as Record<string, { status?: { status_str?: string }; prompt?: unknown[] }>;
    const entries = Object.values(h).sort((a, b2) => 0); // 顺序不重要，倒着扫
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.status?.status_str !== 'success') continue;
      const graph = (e.prompt?.[2] ?? {}) as Record<string, { inputs?: Record<string, unknown> }>;
      for (const node of Object.values(graph)) {
        const unet = node?.inputs?.unet_name;
        if (typeof unet === 'string') {
          const a = archOfUnet(unet);
          if (a) return a;
        }
      }
    }
  } catch {
    // 读不到就当作不确定
  }
  return '';
}

/** 找监听这个端口的 PID，并确认它确实是 ComfyUI（命令行含 main.py）。 */
export function findComfyPid(port: number): number {
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true }).stdout ?? '';
    const pids = new Set<number>();
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      if (!line.includes(':' + port)) continue;
      const cols = line.trim().split(/\s+/);
      const pid = Number(cols[cols.length - 1]);
      if (Number.isFinite(pid) && pid > 0) pids.add(pid);
    }
    for (const pid of pids) {
      const ps = spawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ], { encoding: 'utf8', windowsHide: true });
      const cmdline = String(ps.stdout ?? '');
      if (/main\.py/i.test(cmdline)) return pid;
    }
  } catch {
    // 查不到就当没在跑
  }
  return 0;
}

/** 队列里还有没有在跑的任务。 */
async function queueBusy(comfyUrl: string): Promise<boolean> {
  try {
    const r = await fetch(base(comfyUrl) + '/queue', { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return false;
    const j = (await r.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
    return (j.queue_running?.length ?? 0) > 0 || (j.queue_pending?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

async function waitReady(comfyUrl: string, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(base(comfyUrl) + '/system_stats', { signal: AbortSignal.timeout(4000) });
      if (r.ok) return true;
    } catch {
      // 还没起来
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

/**
 * 重启 ComfyUI。launchCommand 形如：
 *   "H:\AI\ComfyUI\venv\Scripts\python.exe" "H:\AI\ComfyUI\ComfyUI\main.py" --listen 127.0.0.1 --port 8188
 */
export async function restartComfy(opts: {
  comfyUrl: string;
  launchCommand: string;
  logFile?: string;
  timeoutMs?: number;
}): Promise<RestartResult> {
  const t0 = Date.now();
  const url = base(opts.comfyUrl);
  const port = Number(url.match(/:(\d+)/)?.[1] ?? 8188);
  const timeout = Math.max(20_000, Number(opts.timeoutMs ?? 90_000));

  const argv = splitCommand(opts.launchCommand);
  if (!argv.length || !existsSync(argv[0])) {
    return { ok: false, killedPid: 0, ms: 0, detail: '启动命令不可用：' + (argv[0] ?? '(空)') };
  }

  // 队列还在跑就别杀
  if (await queueBusy(url)) {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (!(await queueBusy(url))) break;
    }
    if (await queueBusy(url)) {
      return { ok: false, killedPid: 0, ms: Date.now() - t0, detail: 'ComfyUI 队列还有任务在跑，没敢重启' };
    }
  }

  const pid = findComfyPid(port);
  if (pid) {
    spawnSync('taskkill', ['/PID', String(pid), '/F', '/T'], { windowsHide: true });
  }
  // 等端口真的释放
  for (let i = 0; i < 20; i++) {
    if (!findComfyPid(port)) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  // 拉起新的（detached：Coo 重启也不影响它）
  const [cmd, ...args] = argv;
  let logFd: number | 'ignore' = 'ignore';
  try {
    if (opts.logFile) {
      const dir = dirname(opts.logFile);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      logFd = openSync(opts.logFile, 'a');
    }
  } catch {
    logFd = 'ignore';
  }
  try {
    const child = spawn(cmd, args, {
      cwd: dirname(argv[1] ?? cmd),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', GIT_PYTHON_REFRESH: 'quiet' },
    });
    child.unref();
  } catch (e) {
    return { ok: false, killedPid: pid, ms: Date.now() - t0, detail: '拉不起来：' + String((e as Error)?.message ?? e) };
  }

  const ready = await waitReady(url, timeout);
  return {
    ok: ready,
    killedPid: pid,
    ms: Date.now() - t0,
    detail: ready ? '已重启（' + Math.round((Date.now() - t0) / 1000) + ' 秒）' : '重启后 ' + Math.round(timeout / 1000) + ' 秒还没就绪',
  };
}
