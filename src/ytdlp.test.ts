import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatSoundCloudCookieFile,
  parseSoundCloudAuth,
  prepareSoundCloudAuthArgs,
  youtubeExtractorArgs,
} from './ytdlp';

describe('youtubeExtractorArgs', () => {
  it('enables the current Node runtime and fast player clients for YouTube extraction', () => {
    expect(youtubeExtractorArgs('https://youtu.be/dQw4w9WgXcQ')).toEqual([
      '--js-runtimes',
      `node:${process.execPath}`,
      '--extractor-args',
      'youtube:player_client=visionos,web',
    ]);
  });

  it('supports falling back to upstream YouTube player clients', () => {
    expect(youtubeExtractorArgs('https://youtu.be/dQw4w9WgXcQ', { fast: false })).toEqual([
      '--js-runtimes',
      `node:${process.execPath}`,
    ]);
  });

  it('does not add YouTube options to other sites', () => {
    expect(youtubeExtractorArgs('https://soundcloud.com/artist/track')).toEqual([]);
  });
});

describe('SoundCloud auth', () => {
  it('prefers oauth token over cookies file and browser cookies', () => {
    expect(parseSoundCloudAuth({
      DOMINATOR_SOUNDCLOUD_OAUTH_TOKEN: '2-12345-67890',
      DOMINATOR_SOUNDCLOUD_COOKIES_FILE: '/tmp/cookies.txt',
      DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER: 'chrome',
    })).toEqual({ kind: 'oauth', token: '2-12345-67890' });

    expect(parseSoundCloudAuth({
      DOMINATOR_SOUNDCLOUD_COOKIES_FILE: '/tmp/cookies.txt',
      DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER: 'chrome',
    })).toEqual({ kind: 'cookies_file', path: '/tmp/cookies.txt' });

    expect(parseSoundCloudAuth({
      DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER: 'firefox',
    })).toEqual({ kind: 'cookies_from_browser', browser: 'firefox' });
  });

  it('ignores tokens containing whitespace or control characters', () => {
    expect(parseSoundCloudAuth({
      DOMINATOR_SOUNDCLOUD_OAUTH_TOKEN: 'bad\ntoken',
    })).toBeUndefined();
  });

  it('formats a Netscape cookie file for soundcloud oauth_token', () => {
    expect(formatSoundCloudCookieFile('abc123')).toBe(
      '# Netscape HTTP Cookie File\n.soundcloud.com\tTRUE\t/\tTRUE\t0\toauth_token\tabc123\n',
    );
  });

  it('writes a 0600 cookie file only for SoundCloud URLs and removes it on cleanup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dominator-test-'));
    try {
      const env = { DOMINATOR_SOUNDCLOUD_OAUTH_TOKEN: '2-test-token' };
      const nonSc = await prepareSoundCloudAuthArgs('https://youtu.be/dQw4w9WgXcQ', { dir, env });
      expect(nonSc.args).toEqual([]);

      const sc = await prepareSoundCloudAuthArgs('https://soundcloud.com/artist/track', { dir, env });
      expect(sc.args[0]).toBe('--cookies');
      const cookiePath = sc.args[1];
      const info = await stat(cookiePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await readFile(cookiePath, 'utf8')).toContain('\toauth_token\t2-test-token\n');

      await sc.cleanup();
      await expect(access(cookiePath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes cookies file or browser option directly for SoundCloud URLs', async () => {
    const fileAuth = await prepareSoundCloudAuthArgs('https://soundcloud.com/artist/track', {
      env: { DOMINATOR_SOUNDCLOUD_COOKIES_FILE: '/tmp/sc.txt' },
    });
    expect(fileAuth.args).toEqual(['--cookies', '/tmp/sc.txt']);

    const browserAuth = await prepareSoundCloudAuthArgs('https://soundcloud.com/artist/track', {
      env: { DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER: 'chrome' },
    });
    expect(browserAuth.args).toEqual(['--cookies-from-browser', 'chrome']);
  });
});
