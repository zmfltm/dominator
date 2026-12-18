import { existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fitFileName } from './filename';
import { baseName, type MediaInfo } from './compress';

const audio = ['mp3', 'm4a', 'ogg', 'wav', 'flac'];
const video = ['mp4', 'mov', 'webm', 'mkv'];
const images = ['png', 'jpg', 'webp', 'svg', 'pdf'];
const documents = ['docx', 'epub', 'txt', 'pdf'];
export const python = existsSync('.venv/bin/python') ? resolve('.venv/bin/python') : 'python3';
export const worker = resolve('src/convert.py');
export const MAX_DOCUMENT_BYTES = 128 * 1024 ** 2;

export const formats = [
  { inputs: [...video, 'avi', 'm4v', 'mpeg', 'mpg', 'wmv', 'flv', 'ts', '3gp'], outputs: [...video, ...audio], engine: 'ffmpeg' },
  { inputs: [...audio, 'aac', 'opus', 'aiff', 'wma'], outputs: audio, engine: 'ffmpeg' },
  { inputs: ['png', 'jpg', 'jpeg', 'jfif', 'webp', 'heic', 'heif', 'svg', 'bmp', 'tiff'], outputs: images, engine: 'image' },
  { inputs: ['pdf'], outputs: [...documents, 'jpg'], engine: 'document' },
  { inputs: ['docx', 'txt', 'epub'], outputs: documents, engine: 'document' },
];

export interface Conversion {
  engine: string;
  target: string;
  source: string;
}

export function parseConversion(name: string, target: string): Conversion | null {
  const source = extname(name).slice(1).toLowerCase();
  const rule = formats.find((entry) => entry.inputs.includes(source));
  if (!rule || !rule.outputs.includes(target) || source === target) return null;
  return { engine: rule.engine, target, source };
}

export function convertedFileName(name: string, extension: string): string {
  return fitFileName(baseName(name), '.' + extension);
}

const audioArgs: Record<string, string[]> = {
  mp3: ['-c:a', 'libmp3lame', '-q:a', '2'],
  m4a: ['-c:a', 'aac', '-b:a', '192k'],
  ogg: ['-c:a', 'libvorbis', '-q:a', '5'],
  wav: ['-c:a', 'pcm_s16le'],
  flac: ['-c:a', 'flac'],
};

export function conversionArgs(target: string, info: MediaInfo): string[] {
  if (audio.includes(target)) {
    if (!info.hasAudio) throw new Error('this file has no audio track');
    const codec = target === 'm4a' && info.audioCopy ? ['-c:a', 'copy'] : audioArgs[target];
    return ['-vn', '-map', '0:a:0', ...codec];
  }
  if (info.kind !== 'video') throw new Error('this file has no video track');
  const streams = ['-map', '0:V:0', '-map', '0:a:0?'];
  const pixels = ['-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p'];
  if (target === 'webm') {
    return [...streams, ...pixels, '-c:v', 'libvpx-vp9', '-crf', '31', '-b:v', '0', '-c:a', 'libopus'];
  }
  // MOV, MP4 and MKV can share compatible tracks without a lossy re-encode.
  const codec = info.videoCopy
    ? ['-c:v', 'copy']
    : [...pixels, '-c:v', 'libx264', '-preset', 'fast', '-crf', '20'];
  return [...streams, ...codec, '-c:a', info.audioCopy ? 'copy' : 'aac'];
}
