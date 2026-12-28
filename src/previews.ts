import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { waitForStartupSweep } from './jobs';
import { fetchVideoMetadata } from './metadata';
import { DETACH_CHILD_PROCESS, signalProcessTree, stopChildren } from './process';
import type { Storyboard } from './storyboard';
import { isTwitterUrl, isYouTubeUrl } from './validate';
import { extractYtDlpError, formatYtDlpError, prepareRedditAuthArgs, youtubeExtractorArgs } from './ytdlp';

export const PREVIEW_TEMP_PREFIX = 'dominator-preview-';
export const PREVIEW_TTL_MS = 60 * 60 * 1000;
export const PREVIEW_TIMEOUT_MS = 2 * 60 * 1000;
export const MAX_RUNNING_PREVIEWS = 2;
export const PREVIEW_FRAME_COLUMNS = 10;
export const PREVIEW_FRAME_ROWS = 3;
export const PREVIEW_FRAME_COUNT = PREVIEW_FRAME_COLUMNS * PREVIEW_FRAME_ROWS;
export const PREVIEW_FRAME_WIDTH = 160;
export const PREVIEW_FRAME_HEIGHT = 90;
// Frame spacing when the duration is unknown; matches the fallback fps below.
const UNKNOWN_DURATION_INTERVAL = 10;

export class PreviewLimitError extends Error {
  constructor(limit = MAX_RUNNING_PREVIEWS) {
    super(`too many active previews; limit is ${limit}`);
    this.name = 'PreviewLimitError';
  }
}

export interface Preview {
  id: string;
  url: string;
  dir: string;
  status: 'running' | 'done' | 'error';
  spritePath?: string;
  sourcePath?: string;
  duration?: number;
  error?: string;
  completedAt?: number;
}

const previewChildren = new Set<ChildProcessByStdio<null, null, Readable>>();
const previews = new Map<string, Preview>();
const previewByUrl = new Map<string, string>();
const startingPreviewByUrl = new Map<string, Promise<Preview>>();
let startingPreviews = 0;

export function getPreview(id: string): Preview | undefined {
  return previews.get(id);
}

export function previewSpriteUrl(preview: Pick<Preview, 'id'>): string {
  return `/api/previews/${preview.id}/sprite`;
}

export function previewSourceUrl(preview: Pick<Preview, 'id'>): string {
  return `/api/previews/${preview.id}/source`;
}

export function previewStoryboard(preview: Pick<Preview, 'id' | 'duration'>): Storyboard {
  return {
    width: PREVIEW_FRAME_WIDTH,
    height: PREVIEW_FRAME_HEIGHT,
    columns: PREVIEW_FRAME_COLUMNS,
    rows: PREVIEW_FRAME_ROWS,
    interval: preview.duration
      ? Math.round(preview.duration / PREVIEW_FRAME_COUNT * 1000) / 1000
      : UNKNOWN_DURATION_INTERVAL,
    sheets: [previewSpriteUrl(preview)],
  };
}

export function previewStatusBody(preview: Preview): Record<string, unknown> {
  return {
    previewId: preview.id,
    status: preview.status,
    ...(preview.duration !== undefined ? { duration: preview.duration } : {}),
    ...(preview.status === 'done' ? {
      spriteUrl: previewSpriteUrl(preview),
      sourceUrl: previewSourceUrl(preview),
      storyboard: previewStoryboard(preview),
    } : {}),
    ...(preview.status === 'error' ? { error: preview.error ?? 'preview failed' } : {}),
  };
}

// Plain HTTPS formats download far faster than HLS fragments on most hosts,
// H.264 plays in every browser, and the sort keeps the original audio language.
const PREVIEW_FORMAT = [
  'bv*[height<=360][ext=mp4][protocol^=http][vcodec^=avc1]+ba[ext=m4a][protocol^=http]',
  'b[height<=360][ext=mp4][protocol^=http]',
  'bv*[height<=360][ext=mp4]+ba[ext=m4a]',
  'b[height<=360]',
  'bv*[height<=360]+ba',
  'w',
].join('/');

// Twitter/X throttles progressive http MP4s, so try its HLS renditions first.
const TWITTER_PREVIEW_FORMAT = `worstvideo*[height<=360][protocol^=m3u8]+worstaudio[protocol^=m3u8]/worst[height<=360][protocol^=m3u8]/${PREVIEW_FORMAT}`;

function previewFormat(url: string): string {
  return isTwitterUrl(url) ? TWITTER_PREVIEW_FORMAT : PREVIEW_FORMAT;
}

export function buildPreviewYtDlpArgs(
  url: string,
  dir: string,
  options: { fallback?: boolean; authArgs?: string[] } = {},
): string[] {
  return [
    '--ignore-config',
    ...(options.authArgs ?? []),
    ...youtubeExtractorArgs(url, { fallback: options.fallback }),
    '-f',
    previewFormat(url),
    '-S',
    'lang,res:240,+br',
    '--merge-output-format',
    'mp4',
    '--no-playlist',
    '--no-warnings',
    '--max-filesize',
    '80M',
    '-o',
    join(dir, 'source.%(ext)s'),
    '--',
    url,
  ];
}

export function usablePreviewDuration(duration: number | undefined): number | undefined {
  if (duration === undefined || !Number.isFinite(duration)) return undefined;
  if (duration <= 0 || duration > 24 * 60 * 60) return undefined;
  return duration;
}

export function buildFilmstripFfmpegArgs(
  inputPath: string,
  outputPath: string,
  duration?: number,
): string[] {
  const fps = duration ? clamp(PREVIEW_FRAME_COUNT / duration, 0.000001, 30) : 0.1;
  const filter = [
    `fps=${fps.toFixed(6)}`,
    `scale=${PREVIEW_FRAME_WIDTH}:${PREVIEW_FRAME_HEIGHT}:force_original_aspect_ratio=decrease`,
    `pad=${PREVIEW_FRAME_WIDTH}:${PREVIEW_FRAME_HEIGHT}:(ow-iw)/2:(oh-ih)/2`,
    `tile=${PREVIEW_FRAME_COLUMNS}x${PREVIEW_FRAME_ROWS}`,
  ].join(',');

  // For videos >= 60s, tile spacing is >= 2s (roughly keyframe spacing), so
  // discarding non-keyframes at the demuxer avoids decoding thousands of P/B frames.
  const inputSkip = duration !== undefined && duration >= 60 ? ['-discard', 'nokey'] : [];

  return [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-y',
    ...inputSkip,
    '-i',
    inputPath,
    '-an',
    '-sn',
    '-dn',
    '-vf',
    filter,
    '-frames:v',
    '1',
    '-update',
    '1',
    '-q:v',
    '5',
    outputPath,
  ];
}

export function isPreviewStale(
  preview: Pick<Preview, 'status' | 'completedAt'>,
  ttlMs: number,
  now: number,
): boolean {
  if (preview.status === 'running' || preview.completedAt === undefined) return false;
  return now - preview.completedAt > ttlMs;
}

export function startPreview(url: string): Promise<Preview> {
  const cached = getCachedPreview(url);
  if (cached) return Promise.resolve(cached);

  const existing = startingPreviewByUrl.get(url);
  if (existing) return existing;

  const preview = createPreview(url);
  startingPreviewByUrl.set(url, preview);
  void preview.finally(() => {
    if (startingPreviewByUrl.get(url) === preview) startingPreviewByUrl.delete(url);
  }).catch(() => {});
  return preview;
}

async function createPreview(url: string): Promise<Preview> {
  if (runningPreviewCount() >= MAX_RUNNING_PREVIEWS) {
    throw new PreviewLimitError();
  }

  startingPreviews += 1;
  let dir: string;
  try {
    await waitForStartupSweep();
    dir = await mkdtemp(join(tmpdir(), PREVIEW_TEMP_PREFIX));
  } catch (err) {
    startingPreviews -= 1;
    throw err;
  }

  const preview: Preview = {
    id: randomUUID(),
    url,
    dir,
    status: 'running',
  };
  previews.set(preview.id, preview);
  previewByUrl.set(url, preview.id);
  startingPreviews -= 1;

  void generatePreview(preview).catch((err) => {
    console.error(`preview generation cleanup failed for ${preview.id}:`, err);
  });
  return preview;
}

// Kills every running preview child, waits for exits (or timeoutMs), and
// removes preview temp directories so shutdown leaves nothing behind.
export async function stopAllPreviews(timeoutMs = 6000): Promise<void> {
  const dirs = [...previews.values()].map((preview) => preview.dir);
  await stopChildren(previewChildren, timeoutMs, 3000);
  await Promise.allSettled(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
}

export async function deletePreview(id: string): Promise<void> {
  const preview = previews.get(id);
  if (!preview) return;
  await rm(preview.dir, { recursive: true, force: true });
  if (previews.get(id) === preview) previews.delete(id);
  if (previewByUrl.get(preview.url) === id) previewByUrl.delete(preview.url);
}

export async function reapStalePreviews(ttlMs = PREVIEW_TTL_MS, now = Date.now()): Promise<void> {
  const stale = [...previews.values()].filter((preview) => isPreviewStale(preview, ttlMs, now));
  await Promise.all(stale.map((preview) => deletePreview(preview.id)));
}

async function generatePreview(preview: Preview): Promise<void> {
  try {
    // The duration usually comes from the metadata cache the client already
    // warmed, so it runs alongside the download instead of before it.
    const [duration, inputPath] = await Promise.all([
      fetchPreviewDuration(preview.url),
      downloadPreviewVideo(preview),
    ]);
    preview.duration = duration;
    preview.sourcePath = inputPath;
    const spritePath = join(preview.dir, 'sprite.jpg');
    await createFilmstrip(preview, inputPath, spritePath, duration);
    const { size } = await stat(spritePath);
    if (size === 0) throw new Error('ffmpeg produced an empty preview');
    preview.spritePath = spritePath;
    preview.status = 'done';
    preview.completedAt = Date.now();
  } catch (err) {
    if (preview.status !== 'running') return;
    preview.status = 'error';
    preview.error = (err as Error).message;
    preview.completedAt = Date.now();
    await rm(preview.dir, { recursive: true, force: true }).catch((cleanupError) => {
      console.error(`failed to clean preview ${preview.id}:`, cleanupError);
    });
  }
}

function getCachedPreview(url: string): Preview | undefined {
  const id = previewByUrl.get(url);
  if (!id) return undefined;
  const preview = previews.get(id);
  if (!preview || preview.status === 'error') {
    previewByUrl.delete(url);
    return undefined;
  }
  return preview;
}

function runningPreviewCount(): number {
  return startingPreviews + [...previews.values()].filter((preview) => preview.status === 'running').length;
}

async function fetchPreviewDuration(url: string): Promise<number | undefined> {
  try {
    return usablePreviewDuration((await fetchVideoMetadata(url)).duration);
  } catch {
    return undefined;
  }
}

async function downloadPreviewVideo(preview: Preview): Promise<string> {
  const auth = await prepareRedditAuthArgs(preview.url, { dir: preview.dir });
  try {
    try {
      await runProcess(
        'yt-dlp',
        buildPreviewYtDlpArgs(preview.url, preview.dir, { authArgs: auth.args }),
        PREVIEW_TIMEOUT_MS,
      );
    } catch (err) {
      if (isYouTubeUrl(preview.url) && !(err as Error).message.includes('timed out')) {
        await clearPreviewSources(preview.dir).catch(() => {});
        try {
          await runProcess(
            'yt-dlp',
            buildPreviewYtDlpArgs(preview.url, preview.dir, { fallback: true, authArgs: auth.args }),
            PREVIEW_TIMEOUT_MS,
          );
        } catch (fallbackErr) {
          throw new Error(formatYtDlpError(preview.url, (fallbackErr as Error).message, {
            hasAuth: auth.args.length > 0,
          }));
        }
      } else {
        throw new Error(formatYtDlpError(preview.url, (err as Error).message, {
          hasAuth: auth.args.length > 0,
        }));
      }
    }
  } finally {
    await auth.cleanup().catch(() => {});
  }
  const filePath = await findPreviewInput(preview.dir);
  if (!filePath) throw new Error('yt-dlp produced no preview video');
  return filePath;
}

async function clearPreviewSources(dir: string): Promise<void> {
  const entries = await readdir(dir);
  await Promise.all(
    entries
      .filter((name) => name.startsWith('source.'))
      .map((name) => rm(join(dir, name), { recursive: true, force: true })),
  );
}

async function createFilmstrip(
  _preview: Preview,
  inputPath: string,
  outputPath: string,
  duration?: number,
): Promise<void> {
  await runProcess('ffmpeg', buildFilmstripFfmpegArgs(inputPath, outputPath, duration), 60_000);
}

async function findPreviewInput(dir: string): Promise<string | undefined> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => (
      name.startsWith('source.') &&
      !name.endsWith('.part') &&
      !name.endsWith('.ytdl') &&
      !name.endsWith('.temp')
    ))
    .sort();
  return files[0] ? join(dir, files[0]) : undefined;
}

function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessByStdio<null, null, Readable>;
    try {
      child = spawn(command, args, {
        detached: DETACH_CHILD_PROCESS,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      reject(new Error(`failed to start ${command}: ${(err as Error).message}`));
      return;
    }

    previewChildren.add(child);
    child.once('close', () => previewChildren.delete(child));
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fn();
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      if (signalProcessTree(child, 'SIGTERM')) {
        forceKill = setTimeout(() => signalProcessTree(child, 'SIGKILL'), 3000);
        forceKill.unref();
      }
    }, timeoutMs);
    timeout.unref();

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });

    child.on('error', (err) => {
      const message = timedOut
        ? `${command} timed out while building preview`
        : `failed to start ${command}: ${err.message}`;
      settle(() => reject(new Error(message)));
    });

    child.on('close', (code, signal) => {
      if (forceKill) clearTimeout(forceKill);
      if (timedOut) {
        settle(() => reject(new Error(`${command} timed out while building preview`)));
        return;
      }
      if (code === 0) {
        settle(() => resolve());
        return;
      }
      const message = extractProcessError(stderr) ?? exitMessage(command, code, signal);
      settle(() => reject(new Error(message)));
    });
  });
}

function extractProcessError(stderr: string): string | undefined {
  return extractYtDlpError(stderr) ?? stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .findLast((line) => /\b(error|failed|invalid)\b/i.test(line));
}

function exitMessage(command: string, code: number | null, signal: NodeJS.Signals | null): string {
  if (typeof code === 'number' && code < 0) {
    return `${command} crashed while building preview (signal ${Math.abs(code)})`;
  }
  if (signal) return `${command} stopped while building preview (${signal})`;
  return `${command} exited with code ${code}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
