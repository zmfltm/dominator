"""Single-job worker. All file paths come from the server, never document links."""
import html
from datetime import datetime, timezone
import io
import posixpath
import sys
from pathlib import Path
from urllib.parse import unquote
from uuid import uuid4
from zipfile import ZipFile, ZIP_DEFLATED


def fail(message):
    sys.exit('ERROR: ' + message)


def image(source, output):
    from PIL import Image, ImageOps
    Image.MAX_IMAGE_PIXELS = 32_000_000
    if source.suffix == '.svg':
        import resvg_py
        from defusedxml.ElementTree import fromstring
        markup = source.read_text(encoding='utf-8-sig')
        for node in fromstring(markup).iter():
            for key, value in node.attrib.items():
                if key.split('}')[-1] == 'href' and not value.startswith('#'):
                    fail('use a self-contained SVG without external images')
        source = io.BytesIO(resvg_py.svg_to_bytes(svg_string=markup))
    elif source.suffix in ('.heic', '.heif'):
        from pillow_heif import register_heif_opener
        register_heif_opener()
    with Image.open(source, formats=['PNG', 'JPEG', 'WEBP', 'BMP', 'TIFF', 'HEIF']) as img:
        if img.width * img.height > Image.MAX_IMAGE_PIXELS:
            fail('choose an image under 32 megapixels')
        pixels = ImageOps.exif_transpose(img).convert('RGBA')
    if output.suffix == '.svg':
        import vtracer
        pixels.thumbnail((2048, 2048))
        output.write_text(vtracer.convert_pixels(pixels.tobytes(), *pixels.size), encoding='utf-8')
    elif output.suffix in ('.jpg', '.pdf'):
        page = Image.new('RGB', pixels.size, 'white')
        page.paste(pixels, mask=pixels.getchannel('A'))
        page.save(output, quality=94, resolution=150)
    else:
        pixels.save(output, quality=94)


def epub_text(node):
    tag = node.tag.split('}')[-1]
    if tag in ('script', 'style'):
        return
    block = tag in ('div', 'p', 'br', 'li', 'pre', 'td', 'th', 'blockquote', 'section',
                    'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6')
    if block:
        yield '\n'
    yield node.text or ''
    for child in node:
        yield from epub_text(child)
        yield child.tail or ''
    if block:
        yield '\n'


def read_book(source):
    from defusedxml.ElementTree import fromstring
    with ZipFile(source) as book:
        if len(book.filelist) > 5000 or sum(f.file_size for f in book.filelist) > 256 * 1024**2:
            fail('document is too large when unpacked')

        def xml(name):
            return fromstring(book.read(name))

        if source.suffix == '.docx':
            separators = {'p': '\n', 'br': '\n', 'cr': '\n', 'tab': '\t'}
            for node in xml('word/document.xml').iter():
                tag = node.tag.split('}')[-1]
                if tag == 't':
                    yield node.text or ''
                elif tag in separators:
                    yield separators[tag]
            return
        package = xml('META-INF/container.xml').find('.//{*}rootfile').get('full-path')
        manifest = xml(package)
        paths = {item.get('id'): item.get('href') for item in manifest.iterfind('.//{*}item')}
        for ref in manifest.iterfind('.//{*}itemref'):
            path = unquote(paths[ref.get('idref')])
            chapter = xml(posixpath.normpath(posixpath.join(posixpath.dirname(package), path)))
            yield from epub_text(chapter.find('.//{*}body'))
            yield '\n'


def write_epub(text, output):
    # A single reflowable EPUB 3 chapter. Only escaped text enters the XHTML.
    with ZipFile(output, 'w') as book:
        book.writestr('mimetype', 'application/epub+zip')
        book.writestr('META-INF/container.xml', """<container version="1.0"
          xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles>
          </container>""")
        title = html.escape(output.stem)
        book.writestr('book.opf', f"""<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:identifier id="uid">urn:uuid:{uuid4()}</dc:identifier><dc:title>{title}</dc:title>
          <dc:language>und</dc:language><meta property="dcterms:modified">{datetime.now(timezone.utc):%Y-%m-%dT%H:%M:%SZ}</meta>
          </metadata><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="text" href="text.xhtml" media-type="application/xhtml+xml"/>
          </manifest><spine><itemref idref="text"/></spine></package>""")
        start = f'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>{title}</title></head><body>'
        book.writestr('nav.xhtml', start + f"""<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc">
          <ol><li><a href="text.xhtml">{title}</a></li></ol></nav></body></html>""")
        paragraphs = ''.join(f'<p>{html.escape(line)}</p>' for line in text.splitlines())
        book.writestr('text.xhtml', start + paragraphs + '</body></html>', ZIP_DEFLATED)


def pdf_pages(source, output):
    import pypdfium2 as pdfium
    with pdfium.PdfDocument(source) as pdf:
        if len(pdf) > 500:
            fail('choose a PDF with up to 500 pages')
        if output.suffix != '.jpg':
            return '\n'.join(page.get_textpage().get_text_bounded() for page in pdf)

        def render(page, destination):
            if page.get_width() * page.get_height() > 8_000_000:
                fail('PDF page too large to render')
            page.render(scale=2).to_pil().save(destination, 'JPEG', quality=92)

        if len(pdf) == 1:
            render(pdf[0], output)
        else:
            with ZipFile(output.with_suffix('.zip'), 'w') as archive:
                for number, page in enumerate(pdf, 1):
                    with archive.open(f'page-{number:03d}.jpg', 'w') as file:
                        render(page, file)


def document(source, output):
    if source.suffix == '.pdf':
        text = pdf_pages(source, output)
        if output.suffix == '.jpg':
            return
    elif source.suffix == '.txt':
        text = source.read_text(encoding='utf-8-sig')
    else:
        text = ''.join(read_book(source))
    text = '\n'.join(line.strip() for line in text.splitlines() if line.strip())
    if not text:
        fail('no readable text found; scanned documents need OCR')
    if len(text) > 2_000_000:
        fail('document exceeds two million characters')
    if output.suffix == '.docx':
        from docx import Document
        doc = Document()
        for line in text.splitlines():
            doc.add_paragraph(line)
        doc.save(output)
    elif output.suffix == '.epub':
        write_epub(text, output)
    elif output.suffix == '.pdf':
        from fpdf import FPDF
        from fpdf.errors import FPDFUnicodeEncodingException
        pdf = FPDF()
        pdf.add_page()
        fonts = Path('/usr/share/fonts/truetype')
        primary = fonts / 'dejavu/DejaVuSans.ttf'
        if primary.exists():
            pdf.add_font('body', fname=primary)
            pdf.set_font('body', size=11)
            fallback = fonts / 'wqy/wqy-zenhei.ttc'
            if fallback.exists() and any(ord(c) >= 0x3000 for c in text):
                pdf.add_font('cjk', fname=fallback)
                pdf.set_fallback_fonts(['cjk'])
        else:
            pdf.set_font('Helvetica', size=11)
        missing = 'PDF fonts cannot display some characters; choose DOCX or TXT instead'
        try:
            pdf.multi_cell(0, 6, text.expandtabs(), align='L')
        except FPDFUnicodeEncodingException:
            fail(missing)
        if any(getattr(font, 'missing_glyphs', None) for font in pdf.fonts.values()):
            fail(missing)
        pdf.output(output)
    else:
        output.write_text(text, encoding='utf-8')


if __name__ == '__main__':
    if sys.platform == 'linux':
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (2 * 1024**3,) * 2)
        resource.setrlimit(resource.RLIMIT_FSIZE, (512 * 1024**2,) * 2)
        resource.setrlimit(resource.RLIMIT_CPU, (180, 180))
    source, output = map(Path, sys.argv[1:])
    try:
        if source.suffix in ('.pdf', '.txt', '.docx', '.epub'):
            document(source, output)
        else:
            image(source, output)
    except ImportError:
        fail('install the image and document tools from requirements.txt')
    except Exception:
        fail('could not convert this file; check its format and password protection')
