import { describe, expect, it } from 'vitest';
import { classifyProbe } from './compress';
import { conversionArgs, convertedFileName, parseConversion } from './convert';

describe('local conversions', () => {
  it('limits outputs to formats suitable for the input', () => {
    expect(parseConversion('voice.mp3', 'mp4')).toBeNull();
    expect(parseConversion('movie.mov', 'pdf')).toBeNull();
    expect(parseConversion('book.epub', '../output')).toBeNull();
    expect(parseConversion('movie.mp4', 'mp4')).toBeNull();
    expect(parseConversion('picture.HEIC', 'pdf')?.engine).toBe('image');
    expect(parseConversion('paper.pdf', 'docx')?.engine).toBe('document');
    expect(convertedFileName('../folder/movie.MOV', 'mp4')).toBe('movie.mp4');
  });

  it('keeps compatible video intact, but converts incompatible sound', () => {
    const info = classifyProbe({ streams: [
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
      { codec_type: 'audio', codec_name: 'pcm_s16le' },
    ] });
    const args = conversionArgs('mp4', info);
    expect(args[args.indexOf('-c:v') + 1]).toBe('copy');
    expect(args[args.indexOf('-c:a') + 1]).toBe('aac');
    expect(args).not.toContain('-vf');
    expect(conversionArgs('webm', info)).not.toContain('copy');
  });

  it('extracts audio without video and reports silent files', () => {
    const audio = classifyProbe({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] });
    expect(conversionArgs('mp3', audio)).toEqual(expect.arrayContaining(['-vn', 'libmp3lame']));
    expect(conversionArgs('m4a', audio)).toContain('copy');
    const silent = classifyProbe({ streams: [{ codec_type: 'video' }] });
    expect(() => conversionArgs('mp3', silent)).toThrow(/no audio/);
  });
});
