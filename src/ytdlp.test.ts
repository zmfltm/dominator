import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  filterRedditCookies,
  formatSoundCloudCookieFile,
  formatYtDlpError,
  parseRedditAuth,
  parseSoundCloudAuth,
  prepareRedditAuthArgs,
  prepareSoundCloudAuthArgs,
  prepareYtDlpAuthArgs,
  youtubeExtractorArgs,
  YtDlpAuthError,
} from './ytdlp';

describe('youtubeExtractorArgs', () => {
  // Guards: YouTube intermittent 403 Forbidden on visionos client formats (yt-dlp#18323)
  it('enables the current Node runtime and excludes visionos on primary YouTube extraction', () => {
    expect(youtubeExtractorArgs('https://youtu.be/dQw4w9WgXcQ')).toEqual([
      '--js-runtimes',
      `node:${process.execPath}`,
      '--extractor-args',
      'youtube:player_client=default,-visionos',
    ]);
  });

  it('supports falling back to upstream YouTube player clients', () => {
    expect(youtubeExtractorArgs('https://youtu.be/dQw4w9WgXcQ', { fallback: true })).toEqual([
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
  it('parses DOMINATOR_REDDIT_COOKIES_FILE and ignores control characters', () => {
    expect(parseRedditAuth({
      DOMINATOR_REDDIT_COOKIES_FILE: ' /tmp/reddit-cookies.txt ',
    })).toEqual({ kind: 'cookies_file', path: '/tmp/reddit-cookies.txt' });

    expect(parseRedditAuth({
      DOMINATOR_REDDIT_COOKIES_FILE: '/tmp/bad\npath',
    })).toBeUndefined();

    expect(parseRedditAuth({})).toBeUndefined();
  });

  it('filters Netscape cookies to Reddit domains including HttpOnly entries', () => {
    const raw = [
      '# Netscape HTTP Cookie File',
      '.reddit.com\tTRUE\t/\tTRUE\t0\treddit_session\ts1',
      '#HttpOnly_.reddit.com\tTRUE\t/\tTRUE\t0\ttoken_v2\ts2',
      'www.reddit.com\tFALSE\t/\tTRUE\t0\tloid\ts3',
      'redd.it\tFALSE\t/\tTRUE\t0\tr\ts4',
      '.redditmedia.com\tTRUE\t/\tTRUE\t0\tm\ts5',
      '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tyt-secret',
      '.reddit.com.evil.example\tTRUE\t/\tTRUE\t0\tevil\tno',
      'notreddit.com\tTRUE\t/\tTRUE\t0\tother\tno',
    ].join('\n');

    const filtered = filterRedditCookies(raw);
    expect(filtered).toContain('\treddit_session\ts1\n');
    expect(filtered).toContain('#HttpOnly_.reddit.com\tTRUE\t/\tTRUE\t0\ttoken_v2\ts2\n');
    expect(filtered).toContain('www.reddit.com\tFALSE\t/\tTRUE\t0\tloid\ts3\n');
    expect(filtered).toContain('redd.it\tFALSE\t/\tTRUE\t0\tr\ts4\n');
    expect(filtered).toContain('.redditmedia.com\tTRUE\t/\tTRUE\t0\tm\ts5\n');
    expect(filtered).not.toContain('youtube.com');
    expect(filtered).not.toContain('evil.example');
    expect(filtered).not.toContain('notreddit.com');
  });

  it('copies a Reddit-filtered cookies file with 0600 permissions only for Reddit URLs and cleans it up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dominator-reddit-cookies-'));
    try {
      const sourcePath = join(dir, 'source.txt');
      await writeFile(sourcePath, [
        '# Netscape HTTP Cookie File',
        '.reddit.com\tTRUE\t/\tTRUE\t0\treddit_session\tsecret',
        '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tyt-secret',
      ].join('\n'));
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
      const copied = await readFile(cookiePath, 'utf8');
      expect(copied).toContain('\treddit_session\tsecret\n');
      expect(copied).not.toContain('youtube.com');

      await reddit.cleanup();
      await expect(access(cookiePath)).rejects.toThrow();
      await expect(access(sourcePath)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws YtDlpAuthError without leaking the path when DOMINATOR_REDDIT_COOKIES_FILE is unreadable', async () => {
    const missingPath = '/tmp/definitely-missing-reddit-cookies-file.txt';
    await expect(
      prepareRedditAuthArgs('https://www.reddit.com/r/videos/comments/abc123/example/', {
        env: { DOMINATOR_REDDIT_COOKIES_FILE: missingPath },
      }),
    ).rejects.toThrow(YtDlpAuthError);
    await expect(
      prepareRedditAuthArgs('https://www.reddit.com/r/videos/comments/abc123/example/', {
        env: { DOMINATOR_REDDIT_COOKIES_FILE: missingPath },
      }),
    ).rejects.toThrow('could not read DOMINATOR_REDDIT_COOKIES_FILE; check the file path and permissions');
  });

  it('routes SoundCloud and Reddit auth strictly to their own hosts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dominator-route-auth-'));
    try {
      const redditCookies = join(dir, 'reddit.txt');
      await writeFile(redditCookies, '# Netscape HTTP Cookie File\n.reddit.com\tTRUE\t/\tTRUE\t0\treddit_session\ts1\n');
      const env = {
        DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER: 'chrome',
        DOMINATOR_REDDIT_COOKIES_FILE: redditCookies,
      };

      expect((await prepareYtDlpAuthArgs('https://soundcloud.com/artist/track', { dir, env })).args).toEqual([
        '--cookies-from-browser',
        'chrome',
      ]);
      const redditAuth = await prepareYtDlpAuthArgs('https://www.reddit.com/r/videos/comments/abc123/example/', { dir, env });
      expect(redditAuth.args[0]).toBe('--cookies');
      await redditAuth.cleanup();
      expect((await prepareYtDlpAuthArgs('https://youtu.be/dQw4w9WgXcQ', { dir, env })).args).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('formatYtDlpError', () => {
  const redditUrl = 'https://www.reddit.com/r/shitposting/comments/k7xqcu/ben_shapiro_reads_some_numbers/';
  const rawRedditAuthError =
    '[Reddit] k7xqcu: Account authentication is required. Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp  for how to manually pass cookies';

  it('explains how to configure Reddit cookies when unauthenticated', () => {
    expect(formatYtDlpError(redditUrl, rawRedditAuthError)).toBe(
      'Reddit requires authentication. Set DOMINATOR_REDDIT_COOKIES_FILE and restart dominator.',
    );
  });

  it('tells the user to check their configured Reddit session when auth was sent', () => {
    expect(formatYtDlpError(redditUrl, rawRedditAuthError, { hasAuth: true })).toBe(
      'Reddit authentication failed. Make sure DOMINATOR_REDDIT_COOKIES_FILE has a logged-in Reddit session.',
    );
  });

  it('keeps specific Reddit access reasons while replacing yt-dlp CLI cookie hints', () => {
    const quarantined =
      '[Reddit] abc123: Quarantined subreddit; an account that has opted in is required. Use --cookies-from-browser or --cookies for the authentication. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ';
    expect(formatYtDlpError(redditUrl, quarantined)).toBe(
      'Quarantined subreddit; an account that has opted in is required. Set DOMINATOR_REDDIT_COOKIES_FILE and restart dominator.',
    );
    expect(formatYtDlpError(redditUrl, quarantined, { hasAuth: true })).toBe(
      'Quarantined subreddit; an account that has opted in is required. Check DOMINATOR_REDDIT_COOKIES_FILE and make sure your Reddit account has access.',
    );
  });

  it('leaves downstream extractor errors, non-auth Reddit errors, and non-Reddit errors unchanged', () => {
    const ytDownstream =
      "[youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ";
    expect(formatYtDlpError(redditUrl, ytDownstream)).toBe(ytDownstream);
    expect(formatYtDlpError(redditUrl, '[Reddit] k7xqcu: HTTP Error 404: Not Found')).toBe(
      '[Reddit] k7xqcu: HTTP Error 404: Not Found',
    );
    expect(formatYtDlpError('https://youtu.be/dQw4w9WgXcQ', rawRedditAuthError)).toBe(
      rawRedditAuthError,
    );
  });

  // Guards: stale yt-dlp EJS challenge solver crash surfacing only as HTTP 403 or missing format
  it('tells the user to update yt-dlp when YouTube JS challenge solving failed', () => {
    const ytUrl = 'https://www.youtube.com/watch?v=5gSGKrFcj0I';
    const stderr = [
      'WARNING: [youtube] 5gSGKrFcj0I: n challenge solving failed: Some formats may be missing.',
      'ERROR: unable to download video data: HTTP Error 403: Forbidden',
    ].join('\n');

    expect(
      formatYtDlpError(ytUrl, 'unable to download video data: HTTP Error 403: Forbidden', { stderr }),
    ).toBe('YouTube challenge solving failed. Update yt-dlp and try again.');

    expect(
      formatYtDlpError(ytUrl, '[youtube] 5gSGKrFcj0I: Requested format is not available.', { stderr }),
    ).toBe('YouTube challenge solving failed. Update yt-dlp and try again.');

    // Without a challenge-solver warning, keep the original YouTube error unchanged.
    expect(
      formatYtDlpError(ytUrl, 'unable to download video data: HTTP Error 403: Forbidden'),
    ).toBe('unable to download video data: HTTP Error 403: Forbidden');

    // Unrelated errors (such as unavailable videos) stay unchanged even if stderr has warnings.
    expect(
      formatYtDlpError(ytUrl, '[youtube] 5gSGKrFcj0I: Private video', { stderr }),
    ).toBe('[youtube] 5gSGKrFcj0I: Private video');
  });
});
