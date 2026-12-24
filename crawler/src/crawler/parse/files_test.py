import io
import zipfile

import docx
import openpyxl
import pytest
from PIL import Image
from pypdf import PdfReader, PdfWriter

from crawler.parse import ParseError, files
from crawler.parse.files import file_parts
from crawler.parse.image import Picture


# Pillow saves a picture as a PDF the way a scanner does: one picture a page, no text layer.
@pytest.mark.parametrize("image_format", ["PNG", "JPEG", "PDF"])
def test_images_and_scanned_pdf_pages_are_left_for_the_llm(image_format: str) -> None:
    buffer = io.BytesIO()
    Image.new("RGB", (600, 300), "white").save(buffer, format=image_format)

    [part] = file_parts(buffer.getvalue())

    assert isinstance(part, Picture)
    assert Image.open(io.BytesIO(part.strips[0])).size == (600, 300)


def test_word_keeps_paragraphs_and_tables_in_order_with_merged_cells_once() -> None:
    document = docx.Document()
    document.add_paragraph("报名截止6月30日。")
    table = document.add_table(rows=2, cols=3)
    table.cell(0, 0).merge(table.cell(0, 1)).text = "专业与方向"
    table.cell(0, 2).text = "名额"
    for column, value in enumerate(["计算机", "人工智能", "10"]):
        table.cell(1, column).text = value
    table.cell(1, 2).add_table(rows=1, cols=1).cell(0, 0).text = "截止9月20日"
    document.add_paragraph("")
    document.add_paragraph("以上名额为预计。")
    stream = io.BytesIO()
    document.save(stream)
    assert file_parts(stream.getvalue()) == [
        "报名截止6月30日。\n专业与方向\t名额\n计算机\t人工智能\t10 截止9月20日\n以上名额为预计。"
    ]


def test_excel_reads_each_sheet_by_rows() -> None:
    book = openpyxl.Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.title = "专业目录"
    for row in (["专业", "名额"], ["计算机", 10], [None, None], ["人工智能", 5]):
        sheet.append(row)
    book.create_sheet("联系方式").append(["电话", "010-00000000"])
    stream = io.BytesIO()
    book.save(stream)
    assert file_parts(stream.getvalue()) == [
        "专业目录\n专业\t名额\n计算机\t10\n人工智能\t5\n联系方式\n电话\t010-00000000"
    ]


def pdf_file(content: bytes, to_unicode: bytes) -> bytes:
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R"
        b" /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(to_unicode), to_unicode),
    ]
    data = b"%PDF-1.4\n"
    offsets: list[int] = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(data))
        data += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    xref = len(data)
    data += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    data += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    data += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n" % (len(objects) + 1, xref)
    return data + b"%%EOF\n"


def test_pdf_characters_mapped_to_look_alike_radicals_read_as_the_common_ones() -> None:
    # The font maps its glyph for 生 to the Kangxi radical ⽣ (U+2F63), as some PDFs do.
    to_unicode = (
        b"/CIDInit /ProcSet findresource begin 12 dict begin begincmap"
        b" /CMapName /Example def 1 begincodespacerange <00> <FF> endcodespacerange"
        b" 2 beginbfchar <41> <5B66> <42> <2F63> endbfchar"
        b" endcmap CMapName currentdict /CMap defineresource pop end end"
    )
    data = pdf_file(b"BT /F1 12 Tf 10 50 Td (AB) Tj ET", to_unicode)
    assert file_parts(data) == ["学生"]


# The font gives a glyph, such as a dash between two numbers or a minus in a formula, no character.
UNMAPPED_DASH = (
    b"/CIDInit /ProcSet findresource begin 12 dict begin begincmap"
    b" /CMapName /Example def 1 begincodespacerange <00> <FF> endcodespacerange"
    b" 3 beginbfchar <41> <0031> <42> <0000> <43> <0032> endbfchar"
    b" endcmap CMapName currentdict /CMap defineresource pop end end"
)


def test_a_pdf_glyph_mapped_to_nothing_keeps_the_words_on_either_side_apart() -> None:
    data = pdf_file(b"BT /F1 12 Tf 10 50 Td (ABC) Tj ET", UNMAPPED_DASH)
    assert file_parts(data) == ["1\ufffd2"]


def test_a_scanned_page_whose_only_text_is_glyphs_mapped_to_nothing_is_a_picture() -> None:
    scan = io.BytesIO()
    Image.new("RGB", (600, 300), "white").save(scan, format="PDF")
    writer = PdfWriter(clone_from=scan)
    text_layer = pdf_file(b"BT /F1 12 Tf 10 50 Td (B) Tj ET", UNMAPPED_DASH)
    writer.pages[0].merge_page(PdfReader(io.BytesIO(text_layer)).pages[0])
    stream = io.BytesIO()
    writer.write(stream)

    [part] = file_parts(stream.getvalue())

    assert isinstance(part, Picture)


def test_files_with_no_words_to_read_give_none() -> None:
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as files:
        files.writestr("说明.txt", "自编的说明")
    assert file_parts(archive.getvalue()) == []
    empty = io.BytesIO()
    with zipfile.ZipFile(empty, "w"):
        pass
    assert file_parts(empty.getvalue()) == []
    assert file_parts(b"Rar!\x1a\x07\x01\x00") == []
    assert file_parts(b"7z\xbc\xaf\x27\x1c\x00\x04") == []


def test_a_mistake_in_our_own_reading_is_not_taken_for_a_broken_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(files, "_RADICALS", None)
    with pytest.raises(TypeError):
        file_parts(pdf_file(b"BT /F1 12 Tf 10 50 Td (A) Tj ET", b""))


def test_a_broken_file_is_an_error() -> None:
    with pytest.raises(ParseError, match="BadZipFile"):
        file_parts(b"PK\x03\x04" + b"\x00" * 30)
    with pytest.raises(ParseError, match="UnidentifiedImageError"):
        file_parts(b"\x89PNG\r\n\x1a\n")
    # What a site sends in place of the file, or a file cut short of its header.
    for data in (b"Access denied", b"PK"):
        with pytest.raises(ParseError, match="无法识别文件格式"):
            file_parts(data)
