import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyProbe } from './compress';
import { conversionArgs, convertedFileName, parseConversion, python, worker } from './convert';

describe('local conversions', () => {
  it('limits outputs to formats suitable for the input', () => {
    expect(parseConversion('voice.mp3', 'mp4')).toBeNull();
    expect(parseConversion('movie.mov', 'pdf')).toBeNull();
    expect(parseConversion('book.epub', '../output')).toBeNull();
    expect(parseConversion('movie.mp4', 'mp4')).toBeNull();
    expect(parseConversion('picture.HEIC', 'pdf')?.engine).toBe('image');
    expect(parseConversion('paper.pdf', 'docx')?.engine).toBe('document');
    expect(convertedFileName('../folder/movie.MOV', 'mp4')).toBe('movie.mp4');
  });

  it('keeps compatible video intact, but converts incompatible sound', () => {
    const info = classifyProbe({ streams: [
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
      { codec_type: 'audio', codec_name: 'pcm_s16le' },
    ] });
    const args = conversionArgs('mp4', info);
    expect(args[args.indexOf('-c:v') + 1]).toBe('copy');
    expect(args[args.indexOf('-c:a') + 1]).toBe('aac');
    expect(args).not.toContain('-vf');
    expect(conversionArgs('webm', info)).not.toContain('copy');
  });

  it('extracts audio without video and reports silent files', () => {
    const audio = classifyProbe({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] });
    expect(conversionArgs('mp3', audio)).toEqual(expect.arrayContaining(['-vn', 'libmp3lame']));
    expect(conversionArgs('m4a', audio)).toContain('copy');
    const silent = classifyProbe({ streams: [{ codec_type: 'video' }] });
    expect(() => conversionArgs('mp3', silent)).toThrow(/no audio/);
  });
});

// The downloader can also be installed without the optional document packages.
const hasDocuments = spawnSync(python, ['-I', '-c', 'import defusedxml, fpdf']).status === 0;
describe.skipIf(!hasDocuments)('document worker', () => {
  function extract(type: string, entries: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'book-test-'));
    try {
      const source = join(dir, 'book.' + type);
      const output = join(dir, 'text.txt');
      execFileSync(python, ['-I', '-c', `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as book:
    for path, xml in json.load(sys.stdin).items():
        book.writestr(path, xml)
`, source], { input: JSON.stringify(entries) });
      execFileSync(python, ['-I', worker, source, output]);
      return readFileSync(output, 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('reads EPUB text in order, including cells and nested list paragraphs, exactly once', () => {
    const text = extract('epub', {
      'META-INF/container.xml': '<container><rootfile full-path="book.opf"/></container>',
      'book.opf': '<package><item id="c" href="c.xhtml"/><spine><itemref idref="c"/></spine></package>',
      'c.xhtml': '<html><body><div>A <b>bold</b> start</div><ul><li><p>One</p></li></ul>' +
        '<table><tr><td>Two</td><td>Three</td></tr></table><script>ignore</script></body></html>',
    });
    expect(text).toBe('A bold start\nOne\nTwo\nThree');
  });

  it('keeps DOCX line breaks and tabs between words', () => {
    const text = extract('docx', {
      'word/document.xml': '<w:document xmlns:w="urn:word"><w:p><w:r><w:t>One</w:t><w:br/>' +
        '<w:t>Two</w:t><w:tab/><w:t>Three</w:t><w:cr/><w:t>Four</w:t></w:r></w:p></w:document>',
    });
    expect(text).toBe('One\nTwo\tThree\nFour');
  });

  function makePdf(text: string) {
    const dir = mkdtempSync(join(tmpdir(), 'pdf-test-'));
    try {
      writeFileSync(join(dir, 'text.txt'), text);
      return spawnSync(python, ['-I', worker, 'text.txt', 'out.pdf'], { cwd: dir, encoding: 'utf8' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('accepts tab-separated text in PDF output', () => {
    expect(makePdf('One\tTwo').status).toBe(0);
  });

  it('reports missing PDF glyphs instead of returning an empty page', () => {
    const result = makePdf('नमस्ते');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('PDF fonts');
  });
});
