import { describe, expect, it } from 'vitest';
import {
  buildFilmstripFfmpegArgs,
  buildPreviewYtDlpArgs,
  isPreviewStale,
  PREVIEW_FRAME_COLUMNS,
  PREVIEW_FRAME_COUNT,
  PREVIEW_FRAME_HEIGHT,
  PREVIEW_FRAME_ROWS,
  PREVIEW_FRAME_WIDTH,
  previewStoryboard,
  usablePreviewDuration,
} from './previews';

describe('preview args', () => {
  it('keeps preview URLs behind -- for yt-dlp downloads', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ';
    const args = buildPreviewYtDlpArgs(url, '/tmp/dominator-preview-test');

    expect(args).toContain('--ignore-config');
    expect(args).toContain('--js-runtimes');
    expect(args).toContain(`node:${process.execPath}`);
    expect(args[args.indexOf('--extractor-args') + 1]).toBe('youtube:player_client=default,-visionos');
    expect(args).toContain('--max-filesize');
    expect(args).toContain('/tmp/dominator-preview-test/source.%(ext)s');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe(url);

    const fallback = buildPreviewYtDlpArgs(url, '/tmp/dominator-preview-test', { fallback: true });
    expect(fallback).toContain('--js-runtimes');
    expect(fallback).not.toContain('--extractor-args');
  });

  it('tries HLS first for Twitter/X previews', () => {
    const args = buildPreviewYtDlpArgs('https://twitter.com/user/status/1', '/tmp/dominator-preview-test');
    const format = args[args.indexOf('-f') + 1];

    expect(format.startsWith('worstvideo*[height<=360][protocol^=m3u8]+worstaudio[protocol^=m3u8]/')).toBe(true);
  });

  it('keeps the default preview format for non-Twitter hosts', () => {
    const args = buildPreviewYtDlpArgs('https://youtu.be/dQw4w9WgXcQ', '/tmp/dominator-preview-test');
    expect(args[args.indexOf('-f') + 1].startsWith('bv*[height<=360][ext=mp4][protocol^=http][vcodec^=avc1]+')).toBe(true);
  });

  it('includes optional auth args before the URL separator', () => {
    const url = 'https://www.reddit.com/r/videos/comments/abc123/example/';
    const args = buildPreviewYtDlpArgs(url, '/tmp/dominator-preview-test', {
      authArgs: ['--cookies', '/tmp/dominator-preview-test/.dominator-reddit-cookies.txt'],
    });

    expect(args[args.indexOf('--cookies') + 1]).toBe(
      '/tmp/dominator-preview-test/.dominator-reddit-cookies.txt',
    );
    expect(args.slice(-2)).toEqual(['--', url]);
  });

  // Guards: decoding audio and non-keyframe P/B frames during long-video filmstrip generation
  it('builds a one-row ffmpeg filmstrip filter and skips non-keyframes on long videos', () => {
    const args = buildFilmstripFfmpegArgs('/tmp/source.mp4', '/tmp/sprite.jpg', 120);
    const filter = args[args.indexOf('-vf') + 1];

    expect(args.slice(args.indexOf('-discard'), args.indexOf('-discard') + 2)).toEqual(['-discard', 'nokey']);
    expect(args.indexOf('-discard')).toBeLessThan(args.indexOf('-i'));
    expect(args).toContain('-an');
    expect(args).toContain('-sn');
    expect(args).toContain('-dn');
    expect(filter).toContain(`scale=${PREVIEW_FRAME_WIDTH}:${PREVIEW_FRAME_HEIGHT}`);
    expect(filter).toContain(`tile=${PREVIEW_FRAME_COLUMNS}x${PREVIEW_FRAME_ROWS}`);
    expect(args.at(-1)).toBe('/tmp/sprite.jpg');

    const shortArgs = buildFilmstripFfmpegArgs('/tmp/source.mp4', '/tmp/sprite.jpg', 20);
    expect(shortArgs).not.toContain('-discard');
    expect(shortArgs).toContain('-an');
  });

  it('samples long videos across their full duration', () => {
    const args = buildFilmstripFfmpegArgs('/tmp/source.mp4', '/tmp/sprite.jpg', 3600);
    const filter = args[args.indexOf('-vf') + 1];

    expect(filter).toContain(`fps=${(PREVIEW_FRAME_COUNT / 3600).toFixed(6)}`);
  });
});

describe('previewStoryboard', () => {
  it('describes the sprite grid with evenly spaced frames', () => {
    expect(previewStoryboard({ id: 'abc', duration: 300 })).toEqual({
      width: PREVIEW_FRAME_WIDTH,
      height: PREVIEW_FRAME_HEIGHT,
      columns: PREVIEW_FRAME_COLUMNS,
      rows: PREVIEW_FRAME_ROWS,
      interval: 300 / PREVIEW_FRAME_COUNT,
      sheets: ['/api/previews/abc/sprite'],
    });
  });
});

describe('usablePreviewDuration', () => {
  it('keeps positive durations up to a day', () => {
    expect(usablePreviewDuration(180.25)).toBe(180.25);
  });

  it('ignores missing or out-of-range durations', () => {
    expect(usablePreviewDuration(undefined)).toBeUndefined();
    expect(usablePreviewDuration(0)).toBeUndefined();
    expect(usablePreviewDuration(999999)).toBeUndefined();
  });
});

describe('isPreviewStale', () => {
  const now = 1_000_000;
  const ttl = 1000;

  it('keeps running previews', () => {
    expect(isPreviewStale({ status: 'running', completedAt: now - 2000 }, ttl, now)).toBe(false);
  });

  it('reaps old completed previews', () => {
    expect(isPreviewStale({ status: 'done', completedAt: now - 2000 }, ttl, now)).toBe(true);
  });
});
