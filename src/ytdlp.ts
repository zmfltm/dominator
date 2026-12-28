import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRedditUrl, isSoundCloudUrl, isYouTubeUrl } from './validate';

export type SoundCloudAuthConfig =
  | { kind: 'oauth'; token: string }
  | { kind: 'cookies_file'; path: string }
  | { kind: 'cookies_from_browser'; browser: string };

export type RedditAuthConfig = { kind: 'cookies_file'; path: string };

export interface PreparedYtDlpAuth {
  args: string[];
  cleanup: () => Promise<void>;
}

export class YtDlpAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YtDlpAuthError';
  }
}

const NOOP_AUTH: PreparedYtDlpAuth = {
  args: [],
  cleanup: async () => {},
};

const SOUNDCLOUD_COOKIE_FILENAME = '.dominator-soundcloud-cookies.txt';
const REDDIT_COOKIE_FILENAME = '.dominator-reddit-cookies.txt';
const REDDIT_COOKIE_DOMAINS = ['reddit.com', 'redd.it', 'redditmedia.com'];
const REDDIT_EXTRACTOR_PREFIX = /^\[Reddit\][^:]*:\s*/i;
const YT_DLP_COOKIE_HINT = /\.\s*Use --cookies-from-browser or --cookies\b[\s\S]*$/i;
const YOUTUBE_CHALLENGE_FAILURE = /\b(?:n|sig)\s+challenge solving failed\b/i;
const YOUTUBE_CHALLENGE_RESULT = /HTTP Error 403|Requested format is not available/i;

export function youtubeExtractorArgs(
  url: string,
  options: { fallback?: boolean } = {},
): string[] {
  if (!isYouTubeUrl(url)) return [];
  const base = ['--js-runtimes', `node:${process.execPath}`];
  if (options.fallback) return base;
  // Exclude visionos on the primary attempt because YouTube intermittently
  // rejects visionos stream downloads with HTTP 403 (yt-dlp#18323).
  return [...base, '--extractor-args', 'youtube:player_client=default,-visionos'];
}

export function parseSoundCloudAuth(
  env: NodeJS.ProcessEnv = process.env,
): SoundCloudAuthConfig | undefined {
  const token = env.DOMINATOR_SOUNDCLOUD_OAUTH_TOKEN?.trim();
  if (token && !/[\s\x00-\x1f\x7f]/.test(token)) {
    return { kind: 'oauth', token };
  }
  const cookiesFile = env.DOMINATOR_SOUNDCLOUD_COOKIES_FILE?.trim();
  if (cookiesFile && !/[\r\n\0]/.test(cookiesFile)) {
    return { kind: 'cookies_file', path: cookiesFile };
  }
  const browser = env.DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER?.trim();
  if (browser && !/[\r\n\0]/.test(browser)) {
    return { kind: 'cookies_from_browser', browser };
  }
  return undefined;
}

export function parseRedditAuth(
  env: NodeJS.ProcessEnv = process.env,
): RedditAuthConfig | undefined {
  const cookiesFile = env.DOMINATOR_REDDIT_COOKIES_FILE?.trim();
  if (cookiesFile && !/[\r\n\0]/.test(cookiesFile)) {
    return { kind: 'cookies_file', path: cookiesFile };
  }
  return undefined;
}

export function formatSoundCloudCookieFile(token: string): string {
  return `# Netscape HTTP Cookie File\n.soundcloud.com\tTRUE\t/\tTRUE\t0\toauth_token\t${token}\n`;
}

async function prepareTempCookieFile(
  cookieContents: string | Buffer,
  filename: string,
  dir?: string,
): Promise<PreparedYtDlpAuth> {
  // yt-dlp rewrites its --cookies file on exit, so give each invocation its own
  // writable copy instead of mutating a shared or read-only cookies file.
  let ownDir: string | undefined;
  const targetDir = dir ?? (ownDir = await mkdtemp(join(tmpdir(), 'dominator-')));
  const cookiePath = join(targetDir, filename);
  try {
    await writeFile(cookiePath, cookieContents, { mode: 0o600 });
  } catch (err) {
    if (ownDir) await rm(ownDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  let cleaned = false;
  return {
    args: ['--cookies', cookiePath],
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      if (ownDir) {
        await rm(ownDir, { recursive: true, force: true });
      } else {
        await rm(cookiePath, { force: true });
      }
    },
  };
}

export async function prepareSoundCloudAuthArgs(
  url: string,
  options: { dir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<PreparedYtDlpAuth> {
  if (!isSoundCloudUrl(url)) return NOOP_AUTH;
  const config = parseSoundCloudAuth(options.env);
  if (!config) return NOOP_AUTH;

  if (config.kind === 'cookies_from_browser') {
    return { args: ['--cookies-from-browser', config.browser], cleanup: NOOP_AUTH.cleanup };
  }

  const cookieContents = config.kind === 'oauth'
    ? formatSoundCloudCookieFile(config.token)
    : await readFile(config.path);
  return prepareTempCookieFile(cookieContents, SOUNDCLOUD_COOKIE_FILENAME, options.dir);
}

function isRedditCookieDomain(domainField: string): boolean {
  const host = domainField
    .replace(/^#HttpOnly_/i, '')
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '');
  return REDDIT_COOKIE_DOMAINS.some((base) => host === base || host.endsWith(`.${base}`));
}

export function filterRedditCookies(raw: string): string {
  const kept = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (trimmed.startsWith('#') && !/^#HttpOnly_/i.test(trimmed)) return false;
      const fields = line.split('\t');
      return fields.length >= 7 && isRedditCookieDomain(fields[0]);
    });
  return ['# Netscape HTTP Cookie File', ...kept, ''].join('\n');
}

export async function prepareRedditAuthArgs(
  url: string,
  options: { dir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<PreparedYtDlpAuth> {
  if (!isRedditUrl(url)) return NOOP_AUTH;
  const config = parseRedditAuth(options.env);
  if (!config) return NOOP_AUTH;

  let rawCookies: string;
  try {
    rawCookies = await readFile(config.path, 'utf8');
  } catch {
    throw new YtDlpAuthError(
      'could not read DOMINATOR_REDDIT_COOKIES_FILE; check the file path and permissions',
    );
  }
  return prepareTempCookieFile(filterRedditCookies(rawCookies), REDDIT_COOKIE_FILENAME, options.dir);
}

export async function prepareYtDlpAuthArgs(
  url: string,
  options: { dir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<PreparedYtDlpAuth> {
  if (isSoundCloudUrl(url)) return prepareSoundCloudAuthArgs(url, options);
  if (isRedditUrl(url)) return prepareRedditAuthArgs(url, options);
  return NOOP_AUTH;
}

export function extractYtDlpError(stderr: string): string | undefined {
  const errorLines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('ERROR:'));
  return errorLines.at(-1)?.replace(/^ERROR:\s*/, '');
}

export function formatYtDlpError(
  url: string,
  message: string,
  options: { hasAuth?: boolean; stderr?: string } = {},
): string {
  if (
    isYouTubeUrl(url) &&
    options.stderr &&
    YOUTUBE_CHALLENGE_FAILURE.test(options.stderr) &&
    YOUTUBE_CHALLENGE_RESULT.test(message)
  ) {
    return 'YouTube challenge solving failed. Update yt-dlp and try again.';
  }
  if (!isRedditUrl(url) || !REDDIT_EXTRACTOR_PREFIX.test(message)) return message;
  if (/\baccount authentication is required\b/i.test(message)) {
    return options.hasAuth
      ? 'Reddit authentication failed. Make sure DOMINATOR_REDDIT_COOKIES_FILE has a logged-in Reddit session.'
      : 'Reddit requires authentication. Set DOMINATOR_REDDIT_COOKIES_FILE and restart dominator.';
  }
  if (YT_DLP_COOKIE_HINT.test(message)) {
    const reason = message
      .replace(YT_DLP_COOKIE_HINT, '')
      .replace(REDDIT_EXTRACTOR_PREFIX, '')
      .trim()
      .replace(/\.$/, '');
    const guidance = options.hasAuth
      ? 'Check DOMINATOR_REDDIT_COOKIES_FILE and make sure your Reddit account has access.'
      : 'Set DOMINATOR_REDDIT_COOKIES_FILE and restart dominator.';
    return reason ? `${reason}. ${guidance}` : guidance;
  }
  return message;
}
