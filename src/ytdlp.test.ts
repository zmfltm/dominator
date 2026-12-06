import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatSoundCloudCookieFile,
  formatYtDlpError,
  parseRedditAuth,
  parseSoundCloudAuth,
  prepareRedditAuthArgs,
  prepareSoundCloudAuthArgs,
  prepareYtDlpAuthArgs,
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

  it('copies a cookies file into a private temp copy and passes browser option directly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dominator-cookies-'));
    try {
      const sourcePath = join(dir, 'source.txt');
      await writeFile(sourcePath, '# Netscape HTTP Cookie File\n.soundcloud.com\tTRUE\t/\tTRUE\t0\toauth_token\tcopied\n');

      const fileAuth = await prepareSoundCloudAuthArgs('https://soundcloud.com/artist/track', {
        dir,
        env: { DOMINATOR_SOUNDCLOUD_COOKIES_FILE: sourcePath },
      });
      expect(fileAuth.args[0]).toBe('--cookies');
      expect(fileAuth.args[1]).not.toBe(sourcePath);
      expect(await readFile(fileAuth.args[1], 'utf8')).toContain('\toauth_token\tcopied\n');
      await fileAuth.cleanup();
      await expect(access(fileAuth.args[1])).rejects.toThrow();
      await expect(access(sourcePath)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const browserAuth = await prepareSoundCloudAuthArgs('https://soundcloud.com/artist/track', {
      env: { DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER: 'chrome' },
    });
    expect(browserAuth.args).toEqual(['--cookies-from-browser', 'chrome']);
  });
});

describe('Reddit auth', () => {
  it('prefers cookies file over browser cookies and ignores control characters', () => {
    expect(parseRedditAuth({
      DOMINATOR_REDDIT_COOKIES_FILE: '/tmp/reddit-cookies.txt',
      DOMINATOR_REDDIT_COOKIES_FROM_BROWSER: 'firefox',
    })).toEqual({ kind: 'cookies_file', path: '/tmp/reddit-cookies.txt' });

    expect(parseRedditAuth({
      DOMINATOR_REDDIT_COOKIES_FROM_BROWSER: 'firefox',
    })).toEqual({ kind: 'cookies_from_browser', browser: 'firefox' });

    expect(parseRedditAuth({
      DOMINATOR_REDDIT_COOKIES_FILE: '/tmp/bad\npath',
      DOMINATOR_REDDIT_COOKIES_FROM_BROWSER: 'bad\0browser',
    })).toBeUndefined();
  });

  it('copies a cookies file with 0600 permissions only for Reddit URLs and cleans it up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dominator-reddit-cookies-'));
    try {
      const sourcePath = join(dir, 'source.txt');
      await writeFile(sourcePath, '# Netscape HTTP Cookie File\n.reddit.com\tTRUE\t/\tTRUE\t0\treddit_session\tsecret\n');
      const env = { DOMINATOR_REDDIT_COOKIES_FILE: sourcePath };

      const nonReddit = await prepareRedditAuthArgs('https://youtu.be/dQw4w9WgXcQ', { dir, env });
      expect(nonReddit.args).toEqual([]);

      const reddit = await prepareRedditAuthArgs(
        'https://www.reddit.com/r/videos/comments/abc123/example/',
        { dir, env },
      );
      expect(reddit.args[0]).toBe('--cookies');
      const cookiePath = reddit.args[1];
      expect(cookiePath).not.toBe(sourcePath);
      const info = await stat(cookiePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await readFile(cookiePath, 'utf8')).toContain('\treddit_session\tsecret\n');

      await reddit.cleanup();
      await expect(access(cookiePath)).rejects.toThrow();
      await expect(access(sourcePath)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const browserAuth = await prepareRedditAuthArgs('https://redd.it/abc123', {
      env: { DOMINATOR_REDDIT_COOKIES_FROM_BROWSER: 'chrome' },
    });
    expect(browserAuth.args).toEqual(['--cookies-from-browser', 'chrome']);
  });

  it('routes SoundCloud and Reddit auth strictly to their own hosts', async () => {
    const env = {
      DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER: 'chrome',
      DOMINATOR_REDDIT_COOKIES_FROM_BROWSER: 'firefox',
    };

    expect((await prepareYtDlpAuthArgs('https://soundcloud.com/artist/track', { env })).args).toEqual([
      '--cookies-from-browser',
      'chrome',
    ]);
    expect((await prepareYtDlpAuthArgs('https://www.reddit.com/r/videos/comments/abc123/example/', { env })).args).toEqual([
      '--cookies-from-browser',
      'firefox',
    ]);
    expect((await prepareYtDlpAuthArgs('https://youtu.be/dQw4w9WgXcQ', { env })).args).toEqual([]);
  });
});

describe('formatYtDlpError', () => {
  const redditUrl = 'https://www.reddit.com/r/shitposting/comments/k7xqcu/ben_shapiro_reads_some_numbers/';
  const rawRedditAuthError =
    '[Reddit] k7xqcu: Account authentication is required. Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp  for how to manually pass cookies';

  it('explains how to configure Reddit cookies when unauthenticated', () => {
    expect(formatYtDlpError(redditUrl, rawRedditAuthError)).toBe(
      'Reddit requires authentication. Set DOMINATOR_REDDIT_COOKIES_FILE or DOMINATOR_REDDIT_COOKIES_FROM_BROWSER and restart dominator.',
    );
  });

  it('tells the user to check their configured Reddit session when auth was sent', () => {
    expect(formatYtDlpError(redditUrl, rawRedditAuthError, { hasAuth: true })).toBe(
      'Reddit authentication failed. Make sure DOMINATOR_REDDIT_COOKIES_FILE or DOMINATOR_REDDIT_COOKIES_FROM_BROWSER has a logged-in Reddit session.',
    );
  });

  it('keeps specific Reddit access reasons while replacing yt-dlp CLI cookie hints', () => {
    const quarantined =
      '[Reddit] abc123: Quarantined subreddit; an account that has opted in is required. Use --cookies-from-browser or --cookies for the authentication. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ';
    expect(formatYtDlpError(redditUrl, quarantined)).toBe(
      'Quarantined subreddit; an account that has opted in is required. Set DOMINATOR_REDDIT_COOKIES_FILE or DOMINATOR_REDDIT_COOKIES_FROM_BROWSER and restart dominator.',
    );
    expect(formatYtDlpError(redditUrl, quarantined, { hasAuth: true })).toBe(
      'Quarantined subreddit; an account that has opted in is required. Check DOMINATOR_REDDIT_COOKIES_FILE or DOMINATOR_REDDIT_COOKIES_FROM_BROWSER and make sure your Reddit account has access.',
    );
  });

  it('leaves non-auth Reddit errors and non-Reddit errors unchanged', () => {
    expect(formatYtDlpError(redditUrl, '[Reddit] k7xqcu: HTTP Error 404: Not Found')).toBe(
      '[Reddit] k7xqcu: HTTP Error 404: Not Found',
    );
    expect(formatYtDlpError('https://youtu.be/dQw4w9WgXcQ', rawRedditAuthError)).toBe(
      rawRedditAuthError,
    );
  });
});
