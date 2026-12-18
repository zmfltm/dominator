import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { parse } from 'node:path';
import type { Readable } from 'node:stream';
import { fitFileName } from './filename';
import { DETACH_CHILD_PROCESS } from './process';

export type MediaKind = 'video' | 'audio';
export type CompressQuality = 'same' | 'balanced' | 'small';
export type CompressResolution = 'original' | '1080p' | '720p';
export type CompressCodec = 'h264' | 'h265';

export interface CompressOptions {
  quality: CompressQuality;
  resolution: CompressResolution;
  codec: CompressCodec;
  target?: { unit: 'mb' | 'percent'; value: number };
}

export const DEFAULT_COMPRESS_OPTIONS: CompressOptions = {
  quality: 'same',
  resolution: 'original',
  codec: 'h264',
};

export interface MediaInfo {
  kind: MediaKind;
  hasAudio: boolean;
  videoCopy?: boolean;
  audioCopy?: boolean;
  durationSeconds: number | null;
}

export type CompressChild = ChildProcessByStdio<null, Readable, Readable>;

export const MAX_UPLOAD_BYTES = 4 * 1024 ** 3;

const MAX_NAME_LENGTH = 120;

export class UnsupportedMediaError extends Error {
  constructor() {
    super('unsupported file; choose a video or audio file');
    this.name = 'UnsupportedMediaError';
  }
}

export type ParseCompressOptionsResult =
  | { ok: true; value: CompressOptions }
  | { ok: false; error: string };

let hevcSupported = true;

export function setHevcSupported(supported: boolean): void {
  hevcSupported = supported;
}

export function parseCompressOptions(
  params: Partial<Record<'quality' | 'resolution' | 'codec' | 'unit' | 'value', string>>,
): ParseCompressOptionsResult {
  const quality = params.quality?.trim() || DEFAULT_COMPRESS_OPTIONS.quality;
  const resolution = params.resolution?.trim() || DEFAULT_COMPRESS_OPTIONS.resolution;
  const codec = params.codec?.trim() || DEFAULT_COMPRESS_OPTIONS.codec;
  if (quality !== 'same' && quality !== 'balanced' && quality !== 'small') {
    return { ok: false, error: 'invalid quality' };
  }
  if (resolution !== 'original' && resolution !== '1080p' && resolution !== '720p') {
    return { ok: false, error: 'invalid resolution' };
  }
  if (codec !== 'h264' && codec !== 'h265') return { ok: false, error: 'invalid codec' };
  if (codec === 'h265' && !hevcSupported) {
    return { ok: false, error: 'h.265 compression is not supported by this ffmpeg build' };
  }
  let target: CompressOptions['target'];
  if (params.unit !== undefined || params.value !== undefined) {
    const { unit } = params;
    const value = Number(params.value);
    if (unit !== 'mb' && unit !== 'percent') return { ok: false, error: 'invalid size unit' };
    const max = unit === 'mb' ? 4096 : 99;
    if (!Number.isFinite(value) || value <= 0 || value > max) {
      return { ok: false, error: 'invalid target size' };
    }
    target = { unit, value };
  }
  return { ok: true, value: { quality, resolution, codec, ...(target && { target }) } };
}

function videoScaleFilter(resolution: CompressResolution): string {
  if (resolution === 'original') {
    // Keep original resolution while ensuring even dimensions for yuv420p.
    return "scale=w='trunc(iw/2)*2':h='trunc(ih/2)*2'";
  }
  const cap = resolution === '720p' ? 720 : 1080;
  // Shorter side capped, never upscaled, both dimensions kept even for yuv420p.
  return `scale=w='if(gt(iw,ih),-2,trunc(min(${cap},iw)/2)*2)':h='if(gt(iw,ih),trunc(min(${cap},ih)/2)*2,-2)'`;
}

const VIDEO_CRF: Record<CompressCodec, Record<CompressQuality, string>> = {
  h264: { same: '20', balanced: '24', small: '28' },
  h265: { same: '23', balanced: '26', small: '30' },
};

const VIDEO_AUDIO_BITRATE: Record<CompressQuality, string> = {
  same: '192k',
  balanced: '160k',
  small: '128k',
};

const AUDIO_MP3_QUALITY: Record<CompressQuality, string> = {
  same: '2',
  balanced: '4',
  small: '5',
};

const EXTENSION_BY_KIND: Record<MediaKind, string> = {
  video: 'mp4',
  audio: 'mp3',
};

export interface BitrateBudget {
  bytes: number;
  audio: number;
  video: number;
}

export function bitrateBudget(
  target: NonNullable<CompressOptions['target']>,
  inputBytes: number,
  info: MediaInfo,
): BitrateBudget {
  const bytes = Math.floor(target.unit === 'mb' ? target.value * 1_000_000 : inputBytes * target.value / 100);
  if (bytes >= inputBytes) throw new Error('choose a target smaller than the original file');
  if (!info.durationSeconds) throw new Error('unknown duration; use quality compression instead');
  // Reserve space for headers, packet tables and encoder variance.
  const kbps = Math.floor((bytes * 0.95 - 4096) * 8 / info.durationSeconds / 1000);
  if (info.kind === 'audio') {
    const audio = [320, 256, 224, 192, 160, 128, 112, 96, 80, 64, 56, 48, 40, 32].find(rate => rate <= kbps);
    if (!audio) throw new Error('target too small for MP3; increase the size');
    return { bytes, audio, video: 0 };
  }
  const audio = info.hasAudio ? Math.min(160, Math.max(32, Math.floor(kbps / 5))) : 0;
  if (kbps - audio < 48) throw new Error('target too small for video; increase the size');
  return { bytes, audio, video: Math.min(kbps - audio, 200_000) };
}

// Uploaded playlists must never open other files or network URLs.
const LOCAL_INPUT = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpeg,mpegts,flv,ogg,mp3,aac,wav,flac,aiff,ac3,amr,opus,wv,ape',
];

export function uploadArgs(inputPath: string): string[] {
  return ['-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1', '-y', ...LOCAL_INPUT, '-i', inputPath];
}

export function buildFfmpegCompressArgs(
  inputPath: string,
  outputPath: string,
  kind: MediaKind,
  options: CompressOptions = DEFAULT_COMPRESS_OPTIONS,
  budget?: BitrateBudget,
  pass = 2,
): string[] {
  const args = uploadArgs(inputPath);
  if (kind === 'audio') {
    const rate = budget ? ['-b:a', budget.audio + 'k'] : ['-q:a', AUDIO_MP3_QUALITY[options.quality]];
    return [...args, '-vn', '-map', '0:a:0', '-c:a', 'libmp3lame', ...rate, outputPath];
  }
  const hevc = options.codec === 'h265';
  args.push('-map', '0:V:0', '-sn', '-dn', '-vf', videoScaleFilter(options.resolution),
    '-c:v', hevc ? 'libx265' : 'libx264', '-preset', hevc || options.quality === 'same' ? 'fast' : 'medium',
    '-pix_fmt', 'yuv420p');
  if (hevc) {
    args.push('-x265-params', 'log-level=error' + (budget ? ':pass=' + pass : ''), '-tag:v', 'hvc1');
  }
  if (budget) {
    args.push('-b:v', budget.video + 'k');
    if (!hevc) args.push('-pass', String(pass));
    if (pass === 1) return [...args, '-an', '-f', 'null', '-'];
  } else {
    args.push('-crf', VIDEO_CRF[options.codec][options.quality]);
  }
  const audioRate = budget ? budget.audio + 'k' : VIDEO_AUDIO_BITRATE[options.quality];
  return [...args, '-map', '0:a:0?', '-c:a', 'aac', '-b:a', audioRate, '-movflags', '+faststart', outputPath];
}

export function parseFfmpegProgressLine(
  line: string,
  durationSeconds: number | null,
): number | null {
  const match = /^out_time_us=(\d+)$/.exec(line.trim());
  if (!match || !durationSeconds || durationSeconds <= 0) return null;
  const percent = (Number(match[1]) / 1e6 / durationSeconds) * 100;
  return Math.min(100, Math.max(0, percent));
}

export function baseName(originalName: string): string {
  const leaf = originalName.split(/[\\/]/).pop() ?? '';
  const cleaned = leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return parse(cleaned).name.replace(/^\.+/, '').slice(0, MAX_NAME_LENGTH).trim() || 'file';
}

export function compressedFileName(originalName: string, kind: MediaKind): string {
  const stem = baseName(originalName);
  return fitFileName(stem, `.compressed.${EXTENSION_BY_KIND[kind]}`);
}

export function uploadFileName(originalName: string): string {
  const extension = parse(originalName.split(/[\\/]/).pop() ?? '').ext.toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(extension) ? `input${extension}` : 'input';
}

interface ProbeOutput {
  streams?: { codec_type?: unknown; codec_name?: string; pix_fmt?: string; disposition?: { attached_pic?: unknown } }[];
  format?: { duration?: unknown };
}

export function classifyProbe(output: unknown): MediaInfo {
  const { streams = [], format } = (output ?? {}) as ProbeOutput;
  const video = streams.find(
    (stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1,
  );
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  if (!video && !audio) throw new UnsupportedMediaError();

  const duration = Number(format?.duration);
  return {
    kind: video ? 'video' : 'audio',
    hasAudio: Boolean(audio),
    videoCopy: video?.codec_name === 'h264' && video.pix_fmt === 'yuv420p',
    audioCopy: audio?.codec_name === 'aac',
    durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
  };
}

export function probeMedia(
  path: string,
  onSpawn?: (child: CompressChild) => void,
): Promise<MediaInfo> {
  return new Promise((resolve, reject) => {
    const child: CompressChild = spawn(
      'ffprobe',
      [
        '-v', 'error',
        ...LOCAL_INPUT,
        '-show_entries',
        'stream=codec_type,codec_name,pix_fmt:stream_disposition=attached_pic:format=duration',
        '-of', 'json',
        path,
      ],
      { detached: DETACH_CHILD_PROCESS, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    onSpawn?.(child);

    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.resume();
    child.on('error', (err) => reject(new Error(`failed to start ffprobe: ${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new UnsupportedMediaError());
        return;
      }
      try {
        resolve(classifyProbe(JSON.parse(stdout)));
      } catch (err) {
        reject(err instanceof UnsupportedMediaError ? err : new UnsupportedMediaError());
      }
    });
  });
}
