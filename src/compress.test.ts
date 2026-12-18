import { describe, expect, it } from 'vitest';
import {
  bitrateBudget,
  buildFfmpegCompressArgs,
  classifyProbe,
  compressedFileName,
  DEFAULT_COMPRESS_OPTIONS,
  parseCompressOptions,
  parseFfmpegProgressLine,
  UnsupportedMediaError,
  uploadFileName,
} from './compress';

describe('parseCompressOptions', () => {
  it('defaults to same quality, original resolution, and h264', () => {
    expect(parseCompressOptions({})).toEqual({
      ok: true,
      value: DEFAULT_COMPRESS_OPTIONS,
    });
  });

  it('accepts valid custom options and rejects unknown values', () => {
    expect(parseCompressOptions({ quality: 'balanced', resolution: '720p', codec: 'h265' })).toEqual({
      ok: true,
      value: { quality: 'balanced', resolution: '720p', codec: 'h265' },
    });
    expect(parseCompressOptions({ quality: 'lossless' }).ok).toBe(false);
    expect(parseCompressOptions({ resolution: '480p' }).ok).toBe(false);
    expect(parseCompressOptions({ codec: 'vp9' }).ok).toBe(false);
  });
});

describe('buildFfmpegCompressArgs', () => {
  it('defaults to keeping original resolution and visually transparent H.264 quality', () => {
    const args = buildFfmpegCompressArgs('/tmp/in.mov', '/tmp/out.mp4', 'video');
    expect(args[args.indexOf('-protocol_whitelist') + 1]).toBe('file');
    expect(args[args.indexOf('-format_whitelist') + 1]).not.toMatch(/concat|hls|dash/);
    expect(args[args.indexOf('-i') + 1]).toBe('/tmp/in.mov');
    expect(args[args.indexOf('-vf') + 1]).toBe("scale=w='trunc(iw/2)*2':h='trunc(ih/2)*2'");
    expect(args).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-crf', '20', '-preset', 'fast']));
    expect(args).toEqual(expect.arrayContaining(['-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k']));
    expect(args).toContain('0:a:0?');
    expect(args.at(-1)).toBe('/tmp/out.mp4');
  });

  it('supports HEVC and resolution caps when requested', () => {
    const args = buildFfmpegCompressArgs('/tmp/in.mov', '/tmp/out.mp4', 'video', {
      quality: 'small',
      resolution: '1080p',
      codec: 'h265',
    });
    expect(args[args.indexOf('-vf') + 1]).toContain('min(1080,iw)');
    expect(args).toEqual(
      expect.arrayContaining(['-c:v', 'libx265', '-crf', '30', '-x265-params', 'log-level=error', '-tag:v', 'hvc1']),
    );
    expect(args).toEqual(expect.arrayContaining(['-b:a', '128k']));
  });

  it('extracts the first audio stream to MP3 and drops video', () => {
    const args = buildFfmpegCompressArgs('/tmp/in.wav', '/tmp/out.mp3', 'audio');
    expect(args.slice(args.indexOf('-i'))).toEqual([
      '-i', '/tmp/in.wav', '-vn', '-map', '0:a:0',
      '-c:a', 'libmp3lame', '-q:a', '2', '/tmp/out.mp3',
    ]);
  });
});

describe('parseFfmpegProgressLine', () => {
  it('converts out_time_us into a percent of the duration', () => {
    expect(parseFfmpegProgressLine('out_time_us=2500000', 10)).toBe(25);
  });

  it('clamps to 0..100', () => {
    expect(parseFfmpegProgressLine('out_time_us=99000000', 10)).toBe(100);
    expect(parseFfmpegProgressLine('out_time_us=0', 10)).toBe(0);
  });

  it('ignores other lines, negative timestamps, and unknown durations', () => {
    expect(parseFfmpegProgressLine('frame=12', 10)).toBeNull();
    expect(parseFfmpegProgressLine('out_time_us=-9223372036854775807', 10)).toBeNull();
    expect(parseFfmpegProgressLine('out_time_us=N/A', 10)).toBeNull();
    expect(parseFfmpegProgressLine('out_time_us=1000000', null)).toBeNull();
  });
});

describe('compressedFileName', () => {
  it('replaces the extension and names the output by kind', () => {
    expect(compressedFileName('holiday.mov', 'video')).toBe('holiday.compressed.mp4');
    expect(compressedFileName('song.flac', 'audio')).toBe('song.compressed.mp3');
  });

  it('keeps only the basename and strips separators and control characters', () => {
    expect(compressedFileName('../../etc/pass.mp4', 'video')).toBe('pass.compressed.mp4');
    expect(compressedFileName('C:\\Users\\me\\clip.mp4', 'video')).toBe('clip.compressed.mp4');
    expect(compressedFileName('a\u0000b\nc.mp4', 'video')).toBe('abc.compressed.mp4');
  });

  it('caps the length and falls back to file', () => {
    expect(compressedFileName(`${'x'.repeat(500)}.mp4`, 'video')).toBe(`${'x'.repeat(120)}.compressed.mp4`);
    const hangul = compressedFileName(`${'한'.repeat(81)}.mp4`, 'video');
    expect(Buffer.byteLength(hangul)).toBeLessThanOrEqual(255);
    expect(hangul.endsWith('.compressed.mp4')).toBe(true);
    expect(compressedFileName('', 'audio')).toBe('file.compressed.mp3');
    expect(compressedFileName('...', 'video')).toBe('file.compressed.mp4');
    expect(compressedFileName('/', 'video')).toBe('file.compressed.mp4');
  });
});

describe('uploadFileName', () => {
  it('keeps a safe extension so ffprobe can sniff by name', () => {
    expect(uploadFileName('clip.MOV')).toBe('input.mov');
    expect(uploadFileName('no-extension')).toBe('input');
    expect(uploadFileName('weird.ext/../x.$$$')).toBe('input');
  });
});

describe('classifyProbe', () => {
  const video = { codec_type: 'video', disposition: { attached_pic: 0 } };
  const audio = { codec_type: 'audio', disposition: { attached_pic: 0 } };
  const cover = { codec_type: 'video', disposition: { attached_pic: 1 } };

  it('treats any real video stream as video', () => {
    expect(classifyProbe({ streams: [video, audio], format: { duration: '12.5' } })).toMatchObject({
      kind: 'video',
      durationSeconds: 12.5,
      hasAudio: true,
    });
  });

  it('treats audio with cover art as audio', () => {
    expect(classifyProbe({ streams: [cover, audio], format: { duration: '3' } }).kind).toBe('audio');
  });

  it('reports an unknown duration as null', () => {
    expect(classifyProbe({ streams: [audio], format: {} }).durationSeconds).toBeNull();
    expect(classifyProbe({ streams: [audio], format: { duration: 'N/A' } }).durationSeconds).toBeNull();
  });

  it('rejects files without audio or video, cover art alone included', () => {
    expect(() => classifyProbe({ streams: [] })).toThrow(UnsupportedMediaError);
    expect(() => classifyProbe({ streams: [cover] })).toThrow(
      'unsupported file; choose a video or audio file',
    );
    expect(() => classifyProbe(null)).toThrow(UnsupportedMediaError);
  });
});

describe('target size compression', () => {
  const info = { kind: 'video', hasAudio: true, durationSeconds: 120 } as const;

  it('reserves audio and container overhead and treats MB as decimal', () => {
    const budget = bitrateBudget({ unit: 'mb', value: 10 }, 20_000_000, info);
    expect(budget).toEqual(bitrateBudget({ unit: 'percent', value: 50 }, 20_000_000, info));
    expect((budget.video + budget.audio) * 1000 * 120 / 8).toBeLessThan(10_000_000);
    const silent = bitrateBudget({ unit: 'mb', value: 10 }, 20_000_000, { ...info, hasAudio: false });
    expect(silent.audio).toBe(0);
    expect(silent.video).toBe(budget.video + budget.audio);
  });

  it('rejects impossible targets and missing durations', () => {
    for (const value of ['0', '-1', '100', 'NaN', 'Infinity']) {
      expect(parseCompressOptions({ unit: 'percent', value }).ok).toBe(false);
    }
    const target = { unit: 'mb', value: 1 } as const;
    expect(() => bitrateBudget(target, 1000, info)).toThrow(/smaller/);
    expect(() => bitrateBudget(target, 2e6, { ...info, durationSeconds: null })).toThrow(/duration/);
    expect(() => bitrateBudget(target, 2e6, { ...info, durationSeconds: 3600 })).toThrow(/too small/);
  });

  it('uses a supported fixed MP3 rate that fits the budget', () => {
    const budget = bitrateBudget({ unit: 'mb', value: 2 }, 4e6, { ...info, kind: 'audio' });
    const args = buildFfmpegCompressArgs('song.wav', 'song.mp3', 'audio', DEFAULT_COMPRESS_OPTIONS, budget);
    expect(args[args.indexOf('-b:a') + 1]).toBe('112k');
    expect(args).not.toContain('-pass');
  });
});
