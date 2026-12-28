import type { ChildProcess } from 'node:child_process';

export const DETACH_CHILD_PROCESS = process.platform !== 'win32';

export function signalProcessTree(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
): boolean {
  if (DETACH_CHILD_PROCESS && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
      return child.kill(signal);
    }
  }
  return child.kill(signal);
}

export async function stopChildren(
  children: Iterable<ChildProcess>,
  timeoutMs: number,
  killDelayMs: number,
): Promise<void> {
  const exits = [...children].map((child) => new Promise<void>((resolve) => {
    let killTimer: NodeJS.Timeout | undefined;
    child.once('close', () => {
      if (killTimer) clearTimeout(killTimer);
      resolve();
    });
    if (!signalProcessTree(child, 'SIGTERM')) {
      resolve();
      return;
    }
    killTimer = setTimeout(() => signalProcessTree(child, 'SIGKILL'), killDelayMs);
    killTimer.unref();
  }));
  if (exits.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([Promise.all(exits), timeout]);
  clearTimeout(timer);
}
