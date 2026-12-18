# dominator

A local media downloader, compressor and file converter. Paste a link or drop a file.

Supports YouTube, Twitter/X, Instagram, TikTok, Reddit, SoundCloud, and Discord audio attachments. Public links only, no login required.

## Run

Install Node.js 22+, pnpm, yt-dlp, and ffmpeg (with ffprobe), then:

```sh
pnpm install
pnpm start
```

Open http://127.0.0.1:3000. On Windows with WSL, use `pnpm start:wsl` instead.

For images and documents, install Python 3.11+ and run these commands in the project before starting the app. Audio and video only need the tools above.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Docker includes these packages and the DejaVu and WenQuanYi fonts used for Unicode text in PDFs. For the same coverage on Debian or Ubuntu, install `fonts-dejavu-core` and `fonts-wqy-zenhei`.

Or, with Docker:

```sh
docker compose up -d --build
```

## Use

- Paste links and press Enter to start downloading, or click + to queue them first.
- After pasting a link, choose **Audio only (MP3)** in the format menu to save just the sound. Format changes apply to pending downloads and retries, including queued tracks.
- To trim a video or MP3, click the scissors, drag the handles or enter times, then choose **Preview** or **Download clip**. Pressing Enter in a time field downloads the selected clip.
- A popup confirms when a file is ready or shows how many files in a batch are ready. Check your browser's downloads for the saved files.
- **Video (MP4)** saves H.264 by default (up to 1080p on YouTube). **Original (4K+)** requests the highest resolution and frame rate available in the site's own codec, without re-encoding full downloads. The app remembers your video preference. MP3 mode lasts until you switch formats or reload the page.
- SoundCloud playlists and user likes (e.g. `https://soundcloud.com/<username>/likes`) save as numbered tracks in their source format unless you select MP3. Enter a number in the `max` field next to a SoundCloud link to cap how many latest tracks are queued (1-500).
- For original SoundCloud uploads (such as artist-enabled WAV/FLAC downloads), set one of `DOMINATOR_SOUNDCLOUD_OAUTH_TOKEN`, `DOMINATOR_SOUNDCLOUD_COOKIES_FILE`, or `DOMINATOR_SOUNDCLOUD_COOKIES_FROM_BROWSER` before starting the server. Auth is sent only for SoundCloud URLs.
- For Reddit links that require authentication, set `DOMINATOR_REDDIT_COOKIES_FILE` to an exported Netscape cookies file before starting the server. Only Reddit-domain cookies are copied and sent for Reddit URLs.
- For Discord, paste the attachment link, not the message link. Audio saves as MP3. Copy a fresh link if it expires.

## Local files

Click the upload arrow or drop files on the page. Choose an output and confirm. Files go to your Dominator server for processing. Batches show only outputs shared by all selected files.

- **Compress** video to MP4 or audio to MP3 by quality, size in MB, or percentage of the original per file. Targeted video uses two passes. If the result exceeds the limit, the queue reports an error instead of downloading it.
- **Convert** to MP4, MOV, MKV, WebM, MP3, M4A, OGG, FLAC or WAV. Choosing an audio output for a video extracts the sound. Compatible H.264 and AAC tracks are copied where possible.
- **Images** include HEIC, WebP, JFIF and SVG. Save as PNG, JPG, WebP or PDF, or trace a bitmap into SVG. Tracing works best with simple shapes. SVG inputs must be self-contained.
- **PDF, DOCX, EPUB and UTF-8 text** conversions reflow readable text without images, page layout or OCR. PDF to JPG renders the original pages, with multiple pages returned in a ZIP.

Limits per file: 4 GiB for media, 128 MiB for images and documents, 32 megapixels for images and 500 pages for PDFs.

Keep yt-dlp updated if downloads fail. Run locally; do not expose port 3000 publicly.

Clips download only the selected section when ffmpeg can open network URLs. Fully static ffmpeg builds (such as the johnvansickle.com ones) crash on that, so the app falls back to downloading the whole video and trimming it, and logs a warning at startup. Your distro's ffmpeg package avoids this.

A single download is stopped after 2 hours. Set `DOMINATOR_JOB_TIMEOUT_MS` to change that limit.

Requests are only accepted when the `Host` header is `localhost`, `127.0.0.1`, `[::1]`, or a Tailscale `*.ts.net` name (any port); anything else gets a 403, which blocks DNS rebinding. To serve the app under another hostname, such as a Cloudflare Tunnel, set `DOMINATOR_ALLOWED_HOSTS` to a comma-separated list of hostnames, for example `DOMINATOR_ALLOWED_HOSTS=dl.example.com`.

## Tailscale

With the app running and Tailscale connected:

```sh
tailscale serve --https=3000 --bg http://127.0.0.1:3000
```

Open the HTTPS address it prints from a device on your tailnet.

## Develop

```sh
pnpm dev
pnpm test
pnpm typecheck
```
