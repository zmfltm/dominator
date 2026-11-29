import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSoundCloudUrl, isYouTubeUrl } from './validate';

export type SoundCloudAuthConfig =
  | { kind: 'oauth'; token: string }
  | { kind: 'cookies_file'; path: string }
  | { kind: 'cookies_from_browser'; browser: string };

export interface PreparedYtDlpAuth {
  args: string[];
  cleanup: () => Promise<void>;
}

const NOOP_AUTH: PreparedYtDlpAuth = {
  args: [],
  cleanup: async () => {},
};

const SOUNDCLOUD_COOKIE_FILENAME = '.dominator-soundcloud-cookies.txt';

export function youtubeExtractorArgs(
  url: string,
  options: { fast?: boolean } = {},
): string[] {
  if (!isYouTubeUrl(url)) return [];
  const base = ['--js-runtimes', `node:${process.execPath}`];
  if (options.fast === false) return base;
  // Prefer visionos then web so yt-dlp avoids tv_samsung pre-roll ad sleeps
  // while still serving 1080p H.264+AAC streams.
  return [...base, '--extractor-args', 'youtube:player_client=visionos,web'];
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

export function formatSoundCloudCookieFile(token: string): string {
  return `# Netscape HTTP Cookie File\n.soundcloud.com\tTRUE\t/\tTRUE\t0\toauth_token\t${token}\n`;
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

  // yt-dlp rewrites its --cookies file on exit, so give each invocation its own
  // writable copy instead of mutating a shared or read-only cookies file.
  const cookieContents = config.kind === 'oauth'
    ? formatSoundCloudCookieFile(config.token)
    : await readFile(config.path);

  let ownDir: string | undefined;
  const targetDir = options.dir ?? (ownDir = await mkdtemp(join(tmpdir(), 'dominator-')));
  const cookiePath = join(targetDir, SOUNDCLOUD_COOKIE_FILENAME);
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
