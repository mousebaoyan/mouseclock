"""The words in the files notices attach (design §5.1): images, PDF (scanned pages too), Word and
Excel, including the old binary formats. Archives (rar and 7z known by their headers alone) and
.pptx slides have none to read; anything else isn't the file a notice links to. The LLM reads the
pictures; this leaves them in their place among the words."""

import io
import traceback
import unicodedata
import zipfile
from collections.abc import Iterable, Iterator
from pathlib import Path

import docx
import openpyxl
import xlrd
from docx.table import Table
from docx.text.paragraph import Paragraph
from legacy_doc import extract_text
from pypdf import PageObject, PdfReader

from crawler.parse import ParseError, without_nul
from crawler.parse.image import Picture, picture

_PDF = b"%PDF"
# An empty zip has only its end record.
_ZIP = (b"PK\x03\x04", b"PK\x05\x06")
_OLE = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
_ARCHIVES = (b"Rar!\x1a\x07", b"7z\xbc\xaf\x27\x1c")
_IMAGE_HEADERS = (
    b"\x89PNG\r\n\x1a\n",
    b"\xff\xd8\xff",
    b"GIF87a",
    b"GIF89a",
    b"BM",
    b"II*\x00",
    b"MM\x00*",
)
# Old Word files keep their text in a stream of this name; old Excel files have none.
_WORD = "WordDocument".encode("utf-16-le")
# Some PDFs map common characters to the Kangxi radicals that look like them, ⽣ for 生.
_RADICALS = {code: unicodedata.normalize("NFKC", chr(code)) for code in range(0x2F00, 0x2FD6)}
_OURS = Path(__file__).parent.parent


def file_parts(data: bytes) -> list[str | Picture]:
    """The file's text and pictures in reading order. Raises ParseError when the file is broken."""
    return [without_nul(part) if isinstance(part, str) else part for part in _parts(data)]


def _parts(data: bytes) -> list[str | Picture]:
    try:
        if data.startswith(_IMAGE_HEADERS) or (data.startswith(b"RIFF") and data[8:12] == b"WEBP"):
            return [picture(data)]
        if data.startswith(_PDF):
            return [part for page in PdfReader(io.BytesIO(data)).pages for part in _page(page)]
        if data.startswith(_ZIP):
            parts = set(zipfile.ZipFile(io.BytesIO(data)).namelist())
            if "word/document.xml" in parts:
                return [_docx(data)]
            if "xl/workbook.xml" in parts:
                return [_xlsx(data)]
            return []
        if data.startswith(_OLE):
            return [extract_text(data).text if _WORD in data else _xls(data)]
    # The files come from the colleges' sites, and the parsers fail on broken ones in all sorts of
    # ways, so an error is told by where it was raised: in our own code it is a bug; in a parser or
    # the standard library it counts as the file's, which a bad argument of ours would too, showing
    # as one error name across many files.
    except Exception as error:
        if Path(traceback.extract_tb(error.__traceback__)[-1].filename).is_relative_to(_OURS):
            raise
        raise ParseError(type(error).__name__) from error
    if data.startswith(_ARCHIVES):
        return []
    # Such as a page saying access is denied, sent as plain text in place of the file.
    raise ParseError("无法识别文件格式")


def _page(page: PageObject) -> list[str | Picture]:
    text = page.extract_text()
    if text.replace("\x00", "").strip():
        return [text.translate(_RADICALS)]
    # A scanned page is a picture with no text layer; scanners put one picture on each page.
    # One without any data can't be opened, which makes it a broken file like any other.
    return [picture(image.data or b"") for image in page.images]


def _lines(lines: Iterable[str]) -> str:
    # Blank lines, and the empty cells that end a row, carry nothing.
    return "\n".join(line.rstrip("\t") for line in lines if line.strip())


def _docx(data: bytes) -> str:
    return _lines(_blocks(docx.Document(io.BytesIO(data)).iter_inner_content()))


def _blocks(blocks: Iterator[Paragraph | Table]) -> Iterator[str]:
    for block in blocks:
        if not isinstance(block, Table):
            yield block.text
            continue
        for row in block.rows:
            cells = row.cells
            texts: list[str] = []
            index = 0
            # A merged cell repeats for each grid column it spans.
            while index < len(cells):
                # A cell's paragraphs, and any table inside it, stay on its row's line.
                lines = _blocks(cells[index].iter_inner_content())
                texts.append(" ".join(line for line in lines if line.strip()))
                index += cells[index].grid_span
            yield "\t".join(texts)


def _xlsx(data: bytes) -> str:
    book = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    lines: list[str] = []
    for sheet in book.worksheets:
        lines.append(sheet.title)
        lines += (
            "\t".join("" if value is None else str(value) for value in row)
            for row in sheet.iter_rows(values_only=True)
        )
    book.close()
    return _lines(lines)


def _xls(data: bytes) -> str:
    book = xlrd.open_workbook(file_contents=data)

    def value(cell: xlrd.sheet.Cell) -> str:
        if cell.ctype == xlrd.XL_CELL_DATE:
            return str(xlrd.xldate_as_datetime(float(cell.value), book.datemode))
        if cell.ctype == xlrd.XL_CELL_NUMBER and float(cell.value).is_integer():
            return str(int(cell.value))
        return str(cell.value)

    lines: list[str] = []
    for sheet in book.sheets():
        lines.append(sheet.name)
        lines += ("\t".join(value(cell) for cell in sheet.row(row)) for row in range(sheet.nrows))
    return _lines(lines)
