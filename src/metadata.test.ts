import { describe, expect, it } from 'vitest';
import {
  buildMetadataYtDlpArgs,
  extractYtDlpError,
  parseVideoMetadataOutput,
} from './metadata';

describe('parseVideoMetadataOutput', () => {
  it('parses title, duration, clip section times, and thumbnail', () => {
    const output = JSON.stringify({
      title: 'Example Video',
      duration: 180.25,
      section_start: 30,
      section_end: 45.5,
      thumbnail: 'https://i.example/thumb.jpg',
    });
    expect(parseVideoMetadataOutput(output)).toEqual({
      title: 'Example Video',
      duration: 180.25,
      thumbnail: 'https://i.example/thumb.jpg',
      clip: { start: 30, end: 45.5 },
    });
  });

  it('keeps multiline titles framed inside JSON', () => {
    const output = JSON.stringify({
      title: 'First line\nSecond line',
      duration: null,
      section_start: 30,
      section_end: 45,
      thumbnail: null,
    });
    expect(parseVideoMetadataOutput(output)).toEqual({
      title: 'First line\nSecond line',
      clip: { start: 30, end: 45 },
    });
  });

  it('ignores missing optional duration, section, and thumbnail fields', () => {
    expect(parseVideoMetadataOutput('{"title":"Example Video"}')).toEqual({
      title: 'Example Video',
    });
  });

  it('reads YouTube storyboards from the second output line', () => {
    const formats = [{
      format_id: 'sb1', width: 160, height: 90, columns: 5, rows: 5, fps: 0.1,
      fragments: [{ url: 'https://i.ytimg.com/sb/abc/M0.jpg' }],
    }];
    const output = `${JSON.stringify({ title: 'Example Video' })}\n${JSON.stringify(formats)}\n`;
    expect(parseVideoMetadataOutput(output)?.storyboards).toEqual([
      { width: 160, height: 90, columns: 5, rows: 5, interval: 10, sheets: ['https://i.ytimg.com/sb/abc/M0.jpg'] },
    ]);
  });

  it('ignores non-http thumbnail URLs', () => {
    const output = JSON.stringify({ title: 'Example Video', thumbnail: 'file:///tmp/thumb.jpg' });
    expect(parseVideoMetadataOutput(output)).toEqual({
      title: 'Example Video',
    });
  });

  it.each(['null', '[]', '42', 'true'])('rejects non-object metadata %s', (output) => {
    expect(parseVideoMetadataOutput(output)).toBeUndefined();
  });

  it('rejects malformed output instead of shifting optional fields', () => {
    expect(parseVideoMetadataOutput('Example Video\n\n30\n45')).toBeUndefined();
  });
});

describe('buildMetadataYtDlpArgs', () => {
  it('ignores user config, skips JS runtime for fast YouTube metadata, and keeps the URL behind --', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ';
    const args = buildMetadataYtDlpArgs(url);

    expect(args).toContain('--ignore-config');
    expect(args).toContain('--no-js-runtimes');
    expect(args).not.toContain('--js-runtimes');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe(url);
  });

  it('supports falling back to the Node JS runtime for YouTube metadata', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ';
    const args = buildMetadataYtDlpArgs(url, { fast: false });

    expect(args).toContain('--js-runtimes');
    expect(args).toContain(`node:${process.execPath}`);
    expect(args).not.toContain('--no-js-runtimes');
  });

  it('includes optional auth args before the URL separator', () => {
    const url = 'https://www.reddit.com/r/videos/comments/abc123/example/';
    const args = buildMetadataYtDlpArgs(url, {
      authArgs: ['--cookies', '/tmp/dominator-test/.dominator-reddit-cookies.txt'],
    });

    expect(args[args.indexOf('--cookies') + 1]).toBe(
      '/tmp/dominator-test/.dominator-reddit-cookies.txt',
    );
    expect(args.slice(-2)).toEqual(['--', url]);
  });
});

describe('extractYtDlpError', () => {
  it('returns the last yt-dlp error without the prefix', () => {
    const stderr = 'WARNING: retrying\nERROR: first\nERROR: final message';
    expect(extractYtDlpError(stderr)).toBe('final message');
  });
});
