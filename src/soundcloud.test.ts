import { describe, expect, it } from 'vitest';
import {
  buildSoundCloudYtDlpArgs,
  MAX_SOUNDCLOUD_FETCH_ENTRIES,
  MAX_SOUNDCLOUD_TRACKS,
  parseSoundCloudLimit,
  parseSoundCloudOutput,
} from './soundcloud';

describe('parseSoundCloudOutput', () => {
  it('preserves playlist order and public track URLs', () => {
    const output = JSON.stringify({
      title: 'Example set',
      entries: [
        { url: 'https://soundcloud.com/artist/first-track', title: 'First track' },
        { url: 'https://soundcloud.com/artist/second-track' },
      ],
    });

    expect(parseSoundCloudOutput(output, 'https://soundcloud.com/artist/sets/example')).toEqual({
      title: 'Example set',
      tracks: [
        { url: 'https://soundcloud.com/artist/first-track', title: 'First track' },
        { url: 'https://soundcloud.com/artist/second-track' },
      ],
    });
  });

  it('returns a single direct track', () => {
    const url = 'https://soundcloud.com/artist/one-track';
    const output = JSON.stringify({ title: 'One track', webpage_url: url });

    expect(parseSoundCloudOutput(output, url)).toEqual({
      title: 'One track',
      tracks: [{ url, title: 'One track' }],
    });
  });

  it('rejects non-object extractor output', () => {
    expect(() => parseSoundCloudOutput(
      'null',
      'https://soundcloud.com/artist/track',
    )).toThrow('yt-dlp returned invalid SoundCloud data');
  });

  it('rejects extractor output containing non-SoundCloud track URLs', () => {
    const output = JSON.stringify({
      entries: [{ url: 'https://attacker.example/track' }],
    });

    expect(() => parseSoundCloudOutput(output, 'https://soundcloud.com/artist/sets/example'))
      .toThrow('SoundCloud returned an invalid track URL');
  });

  it('rejects playlists over the track limit when no explicit limit is given', () => {
    const entries = Array.from({ length: MAX_SOUNDCLOUD_TRACKS + 1 }, (_, index) => ({
      url: `https://soundcloud.com/artist/track-${index}`,
    }));

    expect(() => parseSoundCloudOutput(
      JSON.stringify({ entries }),
      'https://soundcloud.com/artist/sets/large',
    )).toThrow(`SoundCloud playlists are limited to ${MAX_SOUNDCLOUD_TRACKS} tracks`);
  });

  it('rejects unbounded feeds that hit the fetch cap after skipping a nested playlist', () => {
    const entries = [
      { _type: 'playlist', url: 'https://soundcloud.com/artist/sets/mix', title: 'Mix' },
      ...Array.from({ length: MAX_SOUNDCLOUD_TRACKS }, (_, index) => ({
        url: `https://soundcloud.com/artist/track-${index}`,
      })),
    ];

    expect(() => parseSoundCloudOutput(
      JSON.stringify({ entries }),
      'https://soundcloud.com/user/likes',
    )).toThrow(`SoundCloud playlists are limited to ${MAX_SOUNDCLOUD_TRACKS} tracks`);
  });

  it('distinguishes hitting the fetch cap with only playlists from an empty feed', () => {
    const entries = Array.from({ length: MAX_SOUNDCLOUD_FETCH_ENTRIES }, (_, index) => ({
      _type: 'playlist',
      url: `https://soundcloud.com/artist/sets/set-${index}`,
    }));

    expect(() => parseSoundCloudOutput(
      JSON.stringify({ entries }),
      'https://soundcloud.com/user/likes',
      1,
    )).toThrow(`no individual tracks found in the first ${MAX_SOUNDCLOUD_FETCH_ENTRIES} SoundCloud items`);
  });

  it('skips many preceding playlists before applying an explicit limit', () => {
    const output = JSON.stringify({
      title: 'user (Likes)',
      entries: [
        null,
        { url: 'https://soundcloud.com/artist/sets/flat-liked-set', title: 'Flat Set' },
        ...Array.from({ length: 24 }, (_, index) => ({
          _type: 'playlist',
          url: `https://soundcloud.com/artist/sets/mix-${index}`,
          title: `Mix ${index}`,
        })),
        { url: 'https://soundcloud.com/artist/first', title: 'First' },
        { url: 'https://soundcloud.com/artist/second', title: 'Second' },
      ],
    });

    expect(parseSoundCloudOutput(output, 'https://soundcloud.com/user/likes', 1)).toEqual({
      title: 'user (Likes)',
      tracks: [
        { url: 'https://soundcloud.com/artist/first', title: 'First' },
      ],
    });
  });
});

describe('parseSoundCloudLimit', () => {
  it('accepts omitted or valid integer limits up to 500', () => {
    expect(parseSoundCloudLimit(undefined)).toEqual({ ok: true });
    expect(parseSoundCloudLimit(null)).toEqual({ ok: true });
    expect(parseSoundCloudLimit(25)).toEqual({ ok: true, value: 25 });
    expect(parseSoundCloudLimit(MAX_SOUNDCLOUD_TRACKS)).toEqual({ ok: true, value: MAX_SOUNDCLOUD_TRACKS });
  });

  it('rejects invalid limits', () => {
    expect(parseSoundCloudLimit(0).ok).toBe(false);
    expect(parseSoundCloudLimit(MAX_SOUNDCLOUD_TRACKS + 1).ok).toBe(false);
    expect(parseSoundCloudLimit(25.5).ok).toBe(false);
    expect(parseSoundCloudLimit('25').ok).toBe(false);
  });
});

describe('buildSoundCloudYtDlpArgs', () => {
  it('extracts a bounded flat playlist and keeps the URL behind --', () => {
    const url = 'https://soundcloud.com/artist/sets/example';
    const args = buildSoundCloudYtDlpArgs(url);

    expect(args).toContain('--ignore-config');
    expect(args).toContain('--flat-playlist');
    expect(args).toContain('--dump-single-json');
    expect(args).toContain(String(MAX_SOUNDCLOUD_FETCH_ENTRIES));
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe(url);
  });

  it('includes optional auth args before the URL separator', () => {
    const url = 'https://soundcloud.com/user/likes';
    const args = buildSoundCloudYtDlpArgs(url, {
      authArgs: ['--cookies-from-browser', 'chrome'],
    });

    expect(args[args.indexOf('--playlist-end') + 1]).toBe(String(MAX_SOUNDCLOUD_FETCH_ENTRIES));
    expect(args[args.indexOf('--cookies-from-browser') + 1]).toBe('chrome');
    expect(args.slice(-2)).toEqual(['--', url]);
  });
});
