import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildFfmpegCopyClipArgs,
  buildFfmpegReencodeClipArgs,
  buildKeyframeProbeArgs,
  buildYtDlpArgs,
  clipOutputPath,
  DEFAULT_JOB_TIMEOUT_MS,
  findDownloadedFile,
  formatClipTimestamp,
  hasKeyframeNearStart,
  isAtJobLimit,
  isOwnedTempDirName,
  isStale,
  isUnsupportedThumbnailEmbedError,
  MAX_RUNNING_JOBS,
  parseJobTimeoutMs,
  parseJobTitleLine,
  PROGRESS_INTERVAL_MS,
  setStartupSweep,
  shouldEmitProgress,
  startCompressJob,
  waitForStartupSweep,
} from './jobs';

describe('parseJobTimeoutMs', () => {
  it('defaults when unset or invalid', () => {
    expect(parseJobTimeoutMs(undefined)).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(parseJobTimeoutMs('')).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(parseJobTimeoutMs('soon')).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(parseJobTimeoutMs('0')).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(parseJobTimeoutMs('-5')).toBe(DEFAULT_JOB_TIMEOUT_MS);
  });

  it('accepts a positive millisecond count', () => {
    expect(parseJobTimeoutMs('600000')).toBe(600_000);
  });
});

describe('shouldEmitProgress', () => {
  const downloading = (percent: number) => ({ stage: 'downloading' as const, percent });

  it('always emits the first update and stage changes', () => {
    expect(shouldEmitProgress(null, 0, downloading(1), 0)).toBe(true);
    expect(shouldEmitProgress(downloading(50), 100, { stage: 'processing' }, 101)).toBe(true);
  });

  it('coalesces updates inside the interval', () => {
    expect(shouldEmitProgress(downloading(10), 1000, downloading(11), 1000 + PROGRESS_INTERVAL_MS - 1)).toBe(false);
    expect(shouldEmitProgress(downloading(10), 1000, downloading(11), 1000 + PROGRESS_INTERVAL_MS)).toBe(true);
  });

  it('never drops a finished download', () => {
    expect(shouldEmitProgress(downloading(99), 1000, downloading(100), 1001)).toBe(true);
  });
});

describe('isStale', () => {
  const now = 1_000_000;
  const ttl = 1000;

  it('never reaps a running job, however old', () => {
    expect(isStale({ status: 'running', completedAt: undefined }, ttl, now)).toBe(false);
  });

  it('never reaps a terminal job that has no completion time', () => {
    expect(isStale({ status: 'done', completedAt: undefined }, ttl, now)).toBe(false);
  });

  it('keeps a freshly completed job within its ttl so the file stays downloadable', () => {
    expect(isStale({ status: 'done', completedAt: now - 500 }, ttl, now)).toBe(false);
  });

  it('reaps a completed-but-uncollected job once past its ttl', () => {
    expect(isStale({ status: 'done', completedAt: now - 1500 }, ttl, now)).toBe(true);
  });

  it('reaps an errored job past its ttl so its map entry is freed', () => {
    expect(isStale({ status: 'error', completedAt: now - 1500 }, ttl, now)).toBe(true);
  });

  it('reaps a canceled job past its ttl so its map entry is freed', () => {
    expect(isStale({ status: 'canceled', completedAt: now - 1500 }, ttl, now)).toBe(true);
  });
});

describe('isOwnedTempDirName', () => {
  it('only matches app-created download and preview directory names', () => {
    expect(isOwnedTempDirName('dominator-aB123z')).toBe(true);
    expect(isOwnedTempDirName('dominator-preview-aB123z')).toBe(true);
    expect(isOwnedTempDirName('dominator-notes')).toBe(false);
    expect(isOwnedTempDirName('dominator-aB123z-extra')).toBe(false);
  });
});

describe('isAtJobLimit', () => {
  it('allows work below the running job limit', () => {
    expect(isAtJobLimit(MAX_RUNNING_JOBS - 1)).toBe(false);
  });

  it('blocks work at the running job limit', () => {
    expect(isAtJobLimit(MAX_RUNNING_JOBS)).toBe(true);
  });
});

describe('clip args', () => {
  it('formats timestamps for ffmpeg clip arguments', () => {
    expect(formatClipTimestamp(80)).toBe('00:01:20');
    expect(formatClipTimestamp(3661.25)).toBe('01:01:01.25');
  });

  it('downloads only the clip section when ffmpeg can read URLs', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ';
    const args = buildYtDlpArgs(
      { url, format: 'mp4', clip: { start: 80, end: 105.5 } },
      '/tmp/dominator-test',
      { sections: true },
    );

    expect(args[args.indexOf('--download-sections') + 1]).toBe('*80-105.5');
    expect(args.slice(-2)).toEqual(['--', url]);
  });

  it('ignores section downloads for requests without a clip', () => {
    const args = buildYtDlpArgs(
      { url: 'https://youtu.be/dQw4w9WgXcQ', format: 'mp4' },
      '/tmp/dominator-test',
      { sections: true },
    );
    expect(args).not.toContain('--download-sections');
  });

  it('downloads the full file before local clipping by default', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ';
    const args = buildYtDlpArgs(
      { url, format: 'mp4', clip: { start: 80, end: 105 } },
      '/tmp/dominator-test',
    );

    expect(args).toContain('--ignore-config');
    expect(args).toContain('--js-runtimes');
    expect(args).toContain(`node:${process.execPath}`);
    expect(args[args.indexOf('--extractor-args') + 1]).toBe('youtube:player_client=default,-visionos');
    expect(args).not.toContain('--download-sections');
    expect(args).not.toContain('--concurrent-fragments');
    expect(args).toContain('/tmp/dominator-test/%(title)s.%(ext)s');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe(url);

    const fallback = buildYtDlpArgs(
      { url, format: 'mp4' },
      '/tmp/dominator-test',
      { fallback: true },
    );
    expect(fallback).toContain('--js-runtimes');
    expect(fallback).not.toContain('--extractor-args');
  });

  it('prefers HLS for Twitter/X MP4 downloads and fetches fragments in parallel', () => {
    const url = 'https://x.com/user/status/1349794411333394432';
    const args = buildYtDlpArgs({ url, format: 'mp4' }, '/tmp/dominator-test');
    const format = args[args.indexOf('-f') + 1];

    expect(format.startsWith('bv*[ext=mp4][protocol^=m3u8]+ba[protocol^=m3u8]/')).toBe(true);
    expect(args[args.indexOf('--concurrent-fragments') + 1]).toBe('4');
    expect(args.slice(-2)).toEqual(['--', url]);
  });

  it('keeps the default MP4 format for non-Twitter hosts', () => {
    const args = buildYtDlpArgs({ url: 'https://youtu.be/dQw4w9WgXcQ', format: 'mp4' }, '/tmp/dominator-test');
    expect(args[args.indexOf('-f') + 1]).toBe('bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b');
    expect(args).not.toContain('--concurrent-fragments');
  });

  it('re-extracts throttled YouTube downloads and chunks HTTP requests', () => {
    const youtube = buildYtDlpArgs({ url: 'https://youtu.be/dQw4w9WgXcQ', format: 'mp4' }, '/tmp/dominator-test');
    expect(youtube[youtube.indexOf('--throttled-rate') + 1]).toBe('100K');
    expect(youtube[youtube.indexOf('--http-chunk-size') + 1]).toBe('10M');
    expect(youtube).toContain('--no-simulate');
    expect(youtube).toContain('--no-quiet');
    expect(youtube[youtube.indexOf('--print') + 1]).toBe('before_dl:DOMINATOR_TITLE:%(title)j');
    const twitter = buildYtDlpArgs(
      { url: 'https://x.com/user/status/1349794411333394432', format: 'mp4' },
      '/tmp/dominator-test',
    );
    expect(twitter).not.toContain('--throttled-rate');
    expect(twitter).not.toContain('--http-chunk-size');
  });

  it('parses JSON-encoded title lines and ignores NA or malformed output', () => {
    expect(parseJobTitleLine('DOMINATOR_TITLE:"Sweet Home Alabama"')).toBe('Sweet Home Alabama');
    expect(parseJobTitleLine('DOMINATOR_TITLE:"Line 1\\nLine 2"')).toBe('Line 1\nLine 2');
    expect(parseJobTitleLine('DOMINATOR_TITLE:"NA"')).toBeUndefined();
    expect(parseJobTitleLine('DOMINATOR_TITLE:null')).toBeUndefined();
    expect(parseJobTitleLine('[download] 10%')).toBeUndefined();
  });

  it('prefers H.264 and AAC for MP4 so files upload to Twitter/X', () => {
    for (const url of ['https://youtu.be/dQw4w9WgXcQ', 'https://x.com/user/status/1349794411333394432']) {
      const args = buildYtDlpArgs({ url, format: 'mp4' }, '/tmp/dominator-test');
      expect(args[args.indexOf('-S') + 1]).toBe('vcodec:h264,res,acodec:aac');
    }
    const audio = buildYtDlpArgs({ url: 'https://soundcloud.com/artist/track', format: 'audio' }, '/tmp/dominator-test');
    expect(audio).not.toContain('-S');
  });

  it('converts signed Discord attachments to MP3 and preserves the signature', () => {
    const url = 'https://cdn.discordapp.com/attachments/123/456/voice-message.ogg?ex=abc&is=def&hm=signature';
    const args = buildYtDlpArgs({ url, format: 'mp3' }, '/tmp/dominator-test');
    expect(args).toContain('-x');
    expect(args[args.indexOf('--audio-format') + 1]).toBe('mp3');
    expect(args[args.indexOf('--audio-quality') + 1]).toBe('0');
    expect(args.slice(-2)).toEqual(['--', url]);
  });

  it('extracts MP3 from the best available audio and keeps the SoundCloud track number', () => {
    const args = buildYtDlpArgs({
      url: 'https://soundcloud.com/artist/track',
      format: 'mp3',
      playlist: { index: 5, count: 120 },
    }, '/tmp/dominator-test');

    expect(args[args.indexOf('-f') + 1]).toBe('bestaudio/best');
    expect(args).toContain('-x');
    expect(args[args.indexOf('--audio-format') + 1]).toBe('mp3');
    expect(args[args.indexOf('-o') + 1]).toBe('/tmp/dominator-test/005 - %(title)s.%(ext)s');
  });

  it('keeps SoundCloud audio in the best source format and prefixes playlist order', () => {
    const url = 'https://soundcloud.com/artist/track';
    const args = buildYtDlpArgs(
      { url, format: 'audio', playlist: { index: 3, count: 12 } },
      '/tmp/dominator-test',
    );

    expect(args).toContain('bestaudio/best');
    expect(args).not.toContain('--extract-audio');
    expect(args).toContain('--embed-thumbnail');
    expect(args).toContain('/tmp/dominator-test/03 - %(title)s.%(ext)s');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe(url);
  });

  it('includes optional auth args before the URL separator', () => {
    const url = 'https://soundcloud.com/artist/track';
    const args = buildYtDlpArgs(
      { url, format: 'audio' },
      '/tmp/dominator-test',
      { authArgs: ['--cookies', '/tmp/dominator-test/.dominator-soundcloud-cookies.txt'] },
    );

    expect(args[args.indexOf('--cookies') + 1]).toBe(
      '/tmp/dominator-test/.dominator-soundcloud-cookies.txt',
    );
    expect(args[args.indexOf('--playlist-end') + 1]).toBe('1');
    expect(args.slice(-2)).toEqual(['--', url]);
  });

  it('detects yt-dlp unsupported thumbnail embedding errors on WAV/AIFF files', () => {
    expect(
      isUnsupportedThumbnailEmbedError(
        'ERROR: Supported filetypes for thumbnail embedding are: mp3, mkv/mka, ogg/opus/flac, m4a/mp4/m4v/mov',
      ),
    ).toBe(true);
    expect(isUnsupportedThumbnailEmbedError('ERROR: HTTP Error 404: Not Found')).toBe(false);
  });

  it('prefers the downloaded audio file over leftover thumbnails or hidden cookie files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dominator-find-'));
    try {
      await writeFile(join(dir, '.dominator-soundcloud-cookies.txt'), 'secret');
      await writeFile(join(dir, '.dominator-reddit-cookies.txt'), 'secret');
      await writeFile(join(dir, 'track.jpg'), 'thumb');
      await writeFile(join(dir, 'track.wav'), 'audio');
      expect(await findDownloadedFile(dir)).toBe(join(dir, 'track.wav'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not embed thumbnails for non-SoundCloud downloads', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ';
    const args = buildYtDlpArgs({ url, format: 'mp4' }, '/tmp/dominator-test');

    expect(args).not.toContain('--embed-thumbnail');
  });

  it('builds stream-copy ffmpeg args for clipped MP4 output', () => {
    expect(
      buildFfmpegCopyClipArgs(
        '/tmp/dominator-test/source.mp4',
        '/tmp/dominator-test/source.clip.mp4',
        { start: 80, end: 105.5 },
        'mp4',
      ),
    ).toEqual([
      '-hide_banner',
      '-loglevel',
      'warning',
      '-y',
      '-ss',
      '00:01:20',
      '-i',
      '/tmp/dominator-test/source.mp4',
      '-t',
      '00:00:25.5',
      '-map',
      '0:v:0?',
      '-map',
      '0:a?',
      '-sn',
      '-dn',
      '-c',
      'copy',
      '-avoid_negative_ts',
      'make_zero',
      '-movflags',
      '+faststart',
      '/tmp/dominator-test/source.clip.mp4',
    ]);
  });

  it('builds re-encode ffmpeg args as a clipping fallback', () => {
    const args = buildFfmpegReencodeClipArgs(
      '/tmp/dominator-test/source.webm',
      '/tmp/dominator-test/source.clip.mp4',
      { start: 1, end: 3 },
      'mp4',
    );

    expect(args).toContain('libx264');
    expect(args).toContain('aac');
    expect(args.at(-1)).toBe('/tmp/dominator-test/source.clip.mp4');
  });

  it('uses the requested final extension for local clips', () => {
    expect(clipOutputPath('/tmp/dominator-test/source.webm', 'mp4')).toBe(
      '/tmp/dominator-test/source.clip.mp4',
    );
    expect(clipOutputPath('/tmp/dominator-test/source.webm', 'mp3')).toBe(
      '/tmp/dominator-test/source.clip.mp3',
    );
  });

  it('keeps the source container for original-quality clips', () => {
    expect(clipOutputPath('/tmp/dominator-test/source.webm', 'original')).toBe(
      '/tmp/dominator-test/source.clip.webm',
    );
    expect(clipOutputPath('/tmp/dominator-test/source.webm', 'original', { reencode: true })).toBe(
      '/tmp/dominator-test/source.clip.mp4',
    );
  });

  it('selects the best streams in any codec for original quality', () => {
    const args = buildYtDlpArgs(
      { url: 'https://youtu.be/dQw4w9WgXcQ', format: 'original' },
      '/tmp/dominator-test',
    );

    expect(args[args.indexOf('-f') + 1]).toBe('bv*+ba/b');
    expect(args).not.toContain('-S');
    expect(args).not.toContain('--merge-output-format');
  });

  it('ranks resolution ahead of the HLS preference for original-quality Twitter/X', () => {
    const args = buildYtDlpArgs(
      { url: 'https://x.com/user/status/1349794411333394432', format: 'original' },
      '/tmp/dominator-test',
    );

    expect(args[args.indexOf('-f') + 1]).toBe('bv*+ba/b');
    expect(args[args.indexOf('-S') + 1]).toBe('res,fps,proto:m3u8_native');
  });
});

describe('startCompressJob upload limits', () => {
  const stream = (bytes: number) => new Response(new Uint8Array(bytes)).body!;

  it('rejects uploads over the byte cap', async () => {
    await expect(startCompressJob(stream(100), 'a.mp4', 50)).rejects.toMatchObject({
      reason: 'too_large',
    });
  });

  it('rejects empty uploads', async () => {
    await expect(startCompressJob(stream(0), 'a.mp4')).rejects.toMatchObject({
      reason: 'empty',
    });
  });
});

describe('accurate clips', () => {
  it('copies only when a keyframe sits at or just before the start', () => {
    expect(hasKeyframeNearStart('6.000000,K_\n7.040000,__\n', 7)).toBe(false);
    expect(hasKeyframeNearStart('6.000000,K_\n7.030000,K_\n7.120000,__\n', 7)).toBe(false);
    expect(hasKeyframeNearStart('7.000000,K_\n', 7)).toBe(true);
    expect(hasKeyframeNearStart('6.96,K_\n', 7)).toBe(true);
    expect(hasKeyframeNearStart('', 7)).toBe(false);
    expect(hasKeyframeNearStart('7.000000,__\n', 7)).toBe(false);
  });

  it('probes video packets near the start with -- before the path', () => {
    const args = buildKeyframeProbeArgs('/tmp/a.mp4', 7.5);
    expect(args).toContain('7.5%+0.5');
    expect(args.slice(-2)).toEqual(['--', '/tmp/a.mp4']);
  });

  it('forces keyframes at cuts with fast encoder args for video section downloads', () => {
    const mp4 = buildYtDlpArgs(
      { url: 'https://youtu.be/x', format: 'mp4', clip: { start: 7, end: 9 } },
      '/tmp/d',
      { sections: true },
    );
    expect(mp4).toContain('--force-keyframes-at-cuts');
    expect(mp4[mp4.indexOf('--downloader-args') + 1]).toContain('libx264');
    expect(mp4[mp4.indexOf('--downloader-args') + 1]).toContain('-crf 23');

    const original = buildYtDlpArgs(
      { url: 'https://youtu.be/x', format: 'original', clip: { start: 7, end: 9 } },
      '/tmp/d',
      { sections: true },
    );
    expect(original).toContain('--force-keyframes-at-cuts');
    expect(original[original.indexOf('--merge-output-format') + 1]).toBe('mkv');
    expect(original[original.indexOf('--downloader-args') + 1]).toContain('libx264');
    expect(original[original.indexOf('--downloader-args') + 1]).toContain('-crf 18');

    const mp3 = buildYtDlpArgs(
      { url: 'https://cdn.discordapp.com/attachments/1/2/a.ogg', format: 'mp3', clip: { start: 7, end: 9 } },
      '/tmp/d',
      { sections: true },
    );
    expect(mp3).toContain('--force-keyframes-at-cuts');
    expect(mp3).not.toContain('--downloader-args');

    const full = buildYtDlpArgs(
      { url: 'https://youtu.be/x', format: 'mp4', clip: { start: 7, end: 9 } },
      '/tmp/d',
    );
    expect(full).not.toContain('--force-keyframes-at-cuts');
    expect(full).not.toContain('--downloader-args');
  });

  it('waits for the startup sweep gate before resolving', async () => {
    let release!: () => void;
    let released = false;
    setStartupSweep(new Promise<void>((resolve) => {
      release = () => {
        released = true;
        resolve();
      };
    }));
    const waiting = waitForStartupSweep().then(() => released);
    await Promise.resolve();
    expect(released).toBe(false);
    release();
    await expect(waiting).resolves.toBe(true);
    setStartupSweep(Promise.resolve());
  });

  it('keeps long clip output names within 255 bytes', () => {
    const input = `/tmp/d/${'한'.repeat(83)}.webm`;
    const out = clipOutputPath(input, 'original', { reencode: true });
    expect(Buffer.byteLength(out.split('/').pop() ?? '')).toBeLessThanOrEqual(255);
    expect(out.endsWith('.clip.mp4')).toBe(true);
  });
});
