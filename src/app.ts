import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { etag } from 'hono/etag';
import { streamSSE } from 'hono/streaming';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { Readable } from 'node:stream';
import { formats, MAX_DOCUMENT_BYTES, parseConversion } from './convert';
import { MAX_UPLOAD_BYTES, parseCompressOptions } from './compress';
import {
  cancelJob,
  deleteJob,
  getJob,
  JobLimitError,
  startCompressJob,
  startJob,
  UploadError,
  type Job,
  type UploadFailure,
} from './jobs';
import { fetchVideoMetadata, MetadataError } from './metadata';
import {
  getPreview,
  previewStatusBody,
  PreviewLimitError,
  startPreview,
} from './previews';
import type { ProgressEvent } from './progress';
import {
  parseSoundCloudLimit,
  resolveSoundCloudUrl,
  SoundCloudError,
  SoundCloudLimitError,
} from './soundcloud';
import { isSoundCloudUrl, parseJobRequest } from './validate';
import { YtDlpAuthError } from './ytdlp';

export const app = new Hono();

export const DELIVERED_JOB_GRACE_MS = 2 * 60 * 1000;
const MAX_API_BODY_BYTES = 16 * 1024;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function parseAllowedHosts(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

const allowedHosts = parseAllowedHosts(process.env.DOMINATOR_ALLOWED_HOSTS);

// Rejects DNS rebinding: a rebound page still sends its own hostname as Host,
// and an Origin == Host check cannot tell.
export function isAllowedHost(host: string | undefined, extra: Set<string>): boolean {
  const match = host && /^(\[[0-9a-f:.]+\]|[^:@/\s]+)(?::\d{1,5})?$/i.exec(host);
  if (!match) return false;
  const name = match[1].toLowerCase();
  // Tailscale controls ts.net DNS, so those names cannot be rebound by a
  // third party; this keeps `tailscale serve` working without extra config.
  return LOOPBACK_HOSTS.has(name) || name.endsWith('.ts.net') || extra.has(name);
}

app.use('*', async (c, next) => {
  if (!isAllowedHost(c.req.header('host'), allowedHosts)) {
    return c.json({ error: 'host not allowed' }, 403);
  }
  return next();
});

app.use('/api/*', async (c, next) => {
  if (c.req.method !== 'POST') return next();

  const origin = c.req.header('origin');
  const host = c.req.header('host');
  if (origin && (!host || !hasSameHost(origin, host))) {
    return c.json({ error: 'cross-origin requests are not allowed' }, 403);
  }
  if (c.req.header('sec-fetch-site') === 'cross-site') {
    return c.json({ error: 'cross-origin requests are not allowed' }, 403);
  }

  if (c.req.path === '/api/compress') return next();

  const contentType = requestContentType(c.req.header('content-type'));
  if (contentType !== 'application/json' && !contentType?.endsWith('+json')) {
    return c.json({ error: 'content-type must be application/json' }, 415);
  }

  return bodyLimit({
    maxSize: MAX_API_BODY_BYTES,
    onError: (context) => context.json({ error: 'request body is too large' }, 413),
  })(c, next);
});

function requestContentType(header: string | undefined): string | undefined {
  return header?.split(';', 1)[0].trim().toLowerCase();
}

function hasSameHost(origin: string, host: string): boolean {
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

async function readJsonObject(
  c: Context,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, response: c.json({ error: 'request body must be JSON' }, 400) };
  }
  if (typeof body !== 'object' || body === null) {
    return { ok: false, response: c.json({ error: 'request body must be a JSON object' }, 400) };
  }
  return { ok: true, value: body as Record<string, unknown> };
}

function createFileStream(
  filePath: string,
  label: string,
  options?: { start?: number; end?: number },
) {
  const fileStream = createReadStream(filePath, options);
  fileStream.once('error', (err) => {
    console.error(`${label} stream error:`, err);
    fileStream.destroy();
  });
  return fileStream;
}

app.post('/api/metadata', async (c) => {
  const body = await readJsonObject(c);
  if (!body.ok) return body.response;
  const parsed = parseJobRequest({ url: body.value.url, format: 'mp4' });
  if (!parsed.ok) {
    return c.json({ error: parsed.error }, 400);
  }
  try {
    const metadata = await fetchVideoMetadata(parsed.value.url);
    return c.json(metadata);
  } catch (err) {
    if (err instanceof MetadataError) {
      return c.json({ error: err.message }, 502);
    }
    if (err instanceof YtDlpAuthError) {
      return c.json({ error: err.message }, 500);
    }
    throw err;
  }
});

app.post('/api/soundcloud', async (c) => {
  const body = await readJsonObject(c);
  if (!body.ok) return body.response;
  const { url, limit } = body.value;
  const parsed = parseJobRequest({ url, format: 'mp4' });
  if (!parsed.ok) {
    return c.json({ error: parsed.error }, 400);
  }
  if (!isSoundCloudUrl(parsed.value.url)) {
    return c.json({ error: 'only SoundCloud URLs can be expanded here' }, 400);
  }
  const parsedLimit = parseSoundCloudLimit(limit);
  if (!parsedLimit.ok) {
    return c.json({ error: parsedLimit.error }, 400);
  }
  try {
    const result = await resolveSoundCloudUrl(parsed.value.url, { limit: parsedLimit.value });
    return c.json(result);
  } catch (err) {
    if (err instanceof SoundCloudLimitError) {
      return c.json({ error: err.message }, 429);
    }
    if (err instanceof SoundCloudError) {
      return c.json({ error: err.message }, 502);
    }
    throw err;
  }
});

app.post('/api/previews', async (c) => {
  const body = await readJsonObject(c);
  if (!body.ok) return body.response;
  const parsed = parseJobRequest({ url: body.value.url, format: 'mp4' });
  if (!parsed.ok) {
    return c.json({ error: parsed.error }, 400);
  }
  try {
    const preview = await startPreview(parsed.value.url);
    return c.json(previewStatusBody(preview), preview.status === 'done' ? 200 : 202);
  } catch (err) {
    if (err instanceof PreviewLimitError) {
      return c.json({ error: err.message }, 429);
    }
    throw err;
  }
});

app.get('/api/previews/:id', (c) => {
  const preview = getPreview(c.req.param('id'));
  if (!preview) {
    return c.json({ error: 'no such preview' }, 404);
  }
  return c.json(previewStatusBody(preview));
});

app.get('/api/previews/:id/source', async (c) => {
  const preview = getPreview(c.req.param('id'));
  if (!preview) {
    return c.json({ error: 'no such preview' }, 404);
  }
  if (preview.status !== 'done' || !preview.sourcePath) {
    return c.json({ error: 'preview is not ready' }, 409);
  }
  let size: number;
  try {
    ({ size } = await stat(preview.sourcePath));
  } catch {
    return c.json({ error: 'preview no longer available' }, 410);
  }
  const range = parseRange(c.req.header('range'), size);
  if (range === 'invalid') {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${size}` },
    });
  }
  const headers: Record<string, string> = {
    'Content-Type': videoContentType(preview.sourcePath),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  };
  const streamOptions: { start?: number; end?: number } = {};
  let status = 200;
  if (range) {
    status = 206;
    streamOptions.start = range.start;
    streamOptions.end = range.end;
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    headers['Content-Length'] = String(range.end - range.start + 1);
  } else {
    headers['Content-Length'] = String(size);
  }
  const fileStream = createFileStream(preview.sourcePath, `preview source ${preview.id}`, streamOptions);
  return new Response(Readable.toWeb(fileStream) as ReadableStream, { status, headers });
});

app.get('/api/previews/:id/sprite', async (c) => {
  const preview = getPreview(c.req.param('id'));
  if (!preview) {
    return c.json({ error: 'no such preview' }, 404);
  }
  if (preview.status !== 'done' || !preview.spritePath) {
    return c.json({ error: 'preview is not ready' }, 409);
  }
  let size: number;
  try {
    ({ size } = await stat(preview.spritePath));
  } catch {
    return c.json({ error: 'preview no longer available' }, 410);
  }
  const fileStream = createFileStream(preview.spritePath, `preview sprite ${preview.id}`);
  return new Response(Readable.toWeb(fileStream) as ReadableStream, {
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(size),
      'Cache-Control': 'private, max-age=3600',
    },
  });
});

type ByteRange = { start: number; end: number };

function parseRange(header: string | undefined, size: number): ByteRange | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const [, startText, endText] = match;
  if (!startText && !endText) return 'invalid';

  let start: number;
  let end: number;
  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid';
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'invalid';
  }

  if (start < 0 || end < start || start >= size) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

function videoContentType(filePath: string): string {
  const extension = extname(filePath).toLowerCase();
  if (extension === '.mp4' || extension === '.m4v') return 'video/mp4';
  if (extension === '.webm') return 'video/webm';
  if (extension === '.mov') return 'video/quicktime';
  if (extension === '.mkv') return 'video/x-matroska';
  return 'application/octet-stream';
}

app.post('/api/jobs', async (c) => {
  const body = await readJsonObject(c);
  if (!body.ok) return body.response;
  const parsed = parseJobRequest(body.value);
  if (!parsed.ok) {
    return c.json({ error: parsed.error }, 400);
  }
  try {
    const job = await startJob(parsed.value);
    return c.json({ jobId: job.id, ...(job.clipMode ? { clipMode: job.clipMode } : {}) }, 201);
  } catch (err) {
    if (err instanceof JobLimitError) {
      return c.json({ error: err.message }, 429);
    }
    if (err instanceof YtDlpAuthError) {
      return c.json({ error: err.message }, 500);
    }
    throw err;
  }
});

const UPLOAD_STATUS: Record<UploadFailure, 400 | 413> = {
  too_large: 413,
  empty: 400,
  aborted: 400,
};

app.get('/api/formats', (c) => c.json(formats));

app.post('/api/compress', async (c) => {
  if (requestContentType(c.req.header('content-type')) !== 'application/octet-stream') {
    return c.json({ error: 'content-type must be application/octet-stream' }, 415);
  }
  const name = c.req.query('name')?.trim();
  if (!name) {
    return c.json({ error: 'file name is required' }, 400);
  }
  const target = c.req.query('format');
  const options = parseCompressOptions(c.req.query());
  if (!options.ok) return c.json({ error: options.error }, 400);
  const conversion = target === undefined ? null : parseConversion(name, target);
  if (target !== undefined && !conversion) {
    return c.json({ error: 'unsupported conversion' }, 400);
  }
  const max = conversion && conversion.engine !== 'ffmpeg' ? MAX_DOCUMENT_BYTES : MAX_UPLOAD_BYTES;
  if (Number(c.req.header('content-length')) > max) {
    return c.json({ error: new UploadError('too_large').message }, 413);
  }
  const body = c.req.raw.body;
  if (!body) {
    return c.json({ error: new UploadError('empty').message }, 400);
  }
  try {
    const job = await startCompressJob(body, name, max, conversion ?? options.value);
    const { signal } = c.req.raw;
    if (signal.aborted) {
      cancelJob(job.id);
      return c.json({ error: new UploadError('aborted').message }, 400);
    }
    // The client cannot cancel a job whose id it never received.
    signal.addEventListener('abort', () => cancelJob(job.id), { once: true });
    return c.json({ jobId: job.id }, 201);
  } catch (err) {
    if (err instanceof JobLimitError) {
      return c.json({ error: err.message }, 429);
    }
    if (err instanceof UploadError) {
      return c.json({ error: err.message }, UPLOAD_STATUS[err.reason]);
    }
    throw err;
  }
});

app.get('/api/jobs/:id/events', (c) => {
  const job = getJob(c.req.param('id'));
  if (!job) {
    return c.json({ error: 'no such job' }, 404);
  }
  return streamSSE(c, async (stream) => {
    let aborted = stream.aborted;
    stream.onAbort(() => {
      aborted = true;
    });
    if (job.title && !aborted) {
      await stream.writeSSE({ event: 'meta', data: JSON.stringify({ title: job.title }) });
    }
    if (job.lastProgress && !aborted) {
      await stream.writeSSE({ event: 'progress', data: JSON.stringify(job.lastProgress) });
    }
    if (aborted || stream.aborted) return;
    if (job.status === 'done') {
      await stream.writeSSE({ event: 'done', data: job.output ? JSON.stringify(job.output) : 'done' });
      return;
    }
    if (job.status === 'error') {
      await stream.writeSSE({ event: 'failed', data: job.error ?? 'unknown error' });
      return;
    }
    if (job.status === 'canceled') {
      await stream.writeSSE({ event: 'canceled', data: 'job canceled' });
      return;
    }
    await followJob(job, stream);
  });
});

interface SSEStream {
  aborted?: boolean;
  writeSSE(message: { event: string; data: string }): Promise<void>;
  onAbort(cb: () => void): void;
}

function followJob(job: Job, stream: SSEStream): Promise<void> {
  if (stream.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onMeta = (meta: { title: string }) => {
      void stream
        .writeSSE({ event: 'meta', data: JSON.stringify(meta) })
        .catch(finish);
    };
    const onProgress = (progress: ProgressEvent) => {
      void stream
        .writeSSE({ event: 'progress', data: JSON.stringify(progress) })
        .catch(finish);
    };
    const onDone = () => {
      void stream.writeSSE({ event: 'done', data: job.output ? JSON.stringify(job.output) : 'done' }).then(finish, finish);
    };
    const onFailed = (message: string) => {
      void stream.writeSSE({ event: 'failed', data: message }).then(finish, finish);
    };
    const onCanceled = () => {
      void stream.writeSSE({ event: 'canceled', data: 'job canceled' }).then(finish, finish);
    };
    function finish() {
      job.events.off('meta', onMeta);
      job.events.off('progress', onProgress);
      job.events.off('done', onDone);
      job.events.off('failed', onFailed);
      job.events.off('canceled', onCanceled);
      resolve();
    }
    job.events.on('meta', onMeta);
    job.events.on('progress', onProgress);
    job.events.once('done', onDone);
    job.events.once('failed', onFailed);
    job.events.once('canceled', onCanceled);
    stream.onAbort(finish);
  });
}

app.delete('/api/jobs/:id', (c) => {
  const result = cancelJob(c.req.param('id'));
  if (result === 'not_found') {
    return c.json({ error: 'no such job' }, 404);
  }
  if (result === 'not_running') {
    return c.json({ error: 'job is not running' }, 409);
  }
  return c.json({ status: 'canceled' });
});

app.get('/api/jobs/:id/file', async (c) => {
  const job = getJob(c.req.param('id'));
  if (!job) {
    return c.json({ error: 'no such job' }, 404);
  }
  if (job.status !== 'done' || !job.filePath) {
    return c.json({ error: 'job is not finished' }, 409);
  }
  let size: number;
  try {
    ({ size } = await stat(job.filePath));
  } catch {
    return c.json({ error: 'file no longer available' }, 410);
  }
  const filename = basename(job.filePath);
  const asciiName = filename
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/[";]/g, "'");
  const fileStream = createFileStream(job.filePath, `file ${job.id}`);
  let fullyRead = false;
  fileStream.once('end', () => {
    fullyRead = true;
  });
  fileStream.once('close', () => {
    if (fullyRead) {
      // 'end' fires when the bytes are handed to the socket, not when the
      // client has them, so keep the file for a retry. The stale reaper is
      // the backstop if this timer never runs.
      setTimeout(() => {
        void deleteJob(job.id).catch((err) => {
          console.error(`failed to clean delivered job ${job.id}:`, err);
        });
      }, DELIVERED_JOB_GRACE_MS).unref();
    }
  });
  return new Response(Readable.toWeb(fileStream) as ReadableStream, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size),
      'Content-Disposition':
        `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    },
  });
});

const staticCompress = compress();
const staticEtag = etag();

app.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/')) return next();
  return staticCompress(c, next);
});

app.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/')) return next();
  return staticEtag(c, next);
});

app.use('/*', async (c, next) => {
  await next();
  if ((c.req.method !== 'GET' && c.req.method !== 'HEAD') || !c.res.ok) return;
  const path = c.req.path;
  if (path.startsWith('/fonts/')) {
    c.header('Cache-Control', 'public, max-age=604800');
  } else if (path === '/logo.png' || path === '/logo-hd.png') {
    c.header('Cache-Control', 'public, max-age=86400');
  } else if (path === '/' || path === '/index.html') {
    c.header('Cache-Control', 'no-cache');
  }
});

app.use('/*', serveStatic({ root: './public' }));
