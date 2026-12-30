import re
from dataclasses import dataclass
from datetime import date
from urllib.parse import urlsplit

from lxml import etree
from lxml.html import HtmlElement
from lxml.html.defs import block_tags, list_tags
from pydantic import BaseModel, ConfigDict, field_validator

from crawler.contract import ListedItem
from crawler.parse import ParseError
from crawler.parse.webpage import absolute_url, page_without_scripts


class Selectors(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    items: str
    title: str
    link: str
    date: str | None = None
    next: str | None = None

    @field_validator("items", "title", "link", "date", "next")
    @classmethod
    def valid_xpath(cls, value: str | None) -> str | None:
        if value is not None:
            if not value.strip():
                raise ValueError("XPath cannot be empty")
            try:
                etree.XPath(value, regexp=False)
            except etree.XPathError as error:
                raise ValueError("invalid XPath") from error
        return value


class ListConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    selectors: Selectors | None = None
    force_http: bool = False


_DATE = re.compile(r"(?<!\d)(\d{4})\s*[-./年]\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})(?!\d)日?")
_YEAR_LAST_DATE = re.compile(r"(?<!\d)(\d{1,2})[-./](\d{1,2})\s+(\d{4})(?!\d)")
_YEAR_FIRST_DATE = re.compile(r"(?<!\d)(\d{4})\s+(\d{1,2})[-./](\d{1,2})(?!\d)")
_SPLIT_DATE = re.compile(r"(?<!\d)(\d{1,2})\s+(\d{4})[-./](\d{1,2})(?!\d)")
# The year and month above a big day: 2026-11 18. Only as a configured date field: elsewhere such
# numbers are as likely an issue number or a count.
_DAY_BELOW = re.compile(r"(?<!\d)(\d{4})\s*[-./]\s*(\d{1,2})\s+(\d{1,2})(?!\d)")
# A date field that is just the month and day: 09-10, 9/10, 9月10日, 九月 10, 10 九月.
_MONTH_NAME = "十[一二]?|[一二三四五六七八九]"
_MONTH_DAY = re.compile(rf"(\d{{1,2}}|{_MONTH_NAME})\s*[-/月]\s*(\d{{1,2}})日?")
_DAY_MONTH = re.compile(rf"(\d{{1,2}})\s*({_MONTH_NAME})月")
_MONTHS = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"]
# A group title that is just the year, maybe with the month: 2026, 2026年, 2026年7月, 2026-07,
# "七月, 2026".
_GROUP_TITLE = re.compile(
    rf"(?:(?:\d{{1,2}}|{_MONTH_NAME})月[,\uff0c]?)?((?:19|20)\d\d)年?(?:[-./]?\d{{1,2}}月?)?"
)
# A configured link that opens its notice by script, onclick="window.location.href='/a.htm'" or
# "javascript:window.open('/a.htm')": the address is the quoted one if written out whole, read and
# never run. Only where a configuration points: beside a plain link such script is a print button.
_SCRIPTED = re.compile(
    r"""(?:location(?:\.href)?\s*=|location\.(?:assign|replace)\(|window\.open\()"""
    r"""\s*(['"])([^'"]+)\1\s*(?:[;),]|$)"""
)
# Quotes and angle brackets left in a link are code or markup, not an address.
_NOT_ADDRESS = re.compile(r"""['"<>]""")


@dataclass(frozen=True)
class ListPage:
    items: list[ListedItem]
    next_url: str | None


def _elements(node: HtmlElement, expression: str) -> list[HtmlElement]:
    result: list[object] | str | float | bool = node.xpath(expression, smart_strings=False)
    if not isinstance(result, list):
        raise ParseError("items 必须选中条目元素")
    values: list[object] = result
    elements: list[HtmlElement] = []
    for value in values:
        if not isinstance(value, HtmlElement):
            raise ParseError("items 必须选中条目元素")
        elements.append(value)
    return elements


def _value(node: HtmlElement, expression: str | None, *, href: bool = False) -> str:
    if expression is None:
        return ""
    result: list[object] | str | float | bool = node.xpath(expression, smart_strings=False)
    if isinstance(result, list):
        values: list[object] = result
        if not all(isinstance(v, (HtmlElement, str)) for v in values):
            raise ParseError("字段 XPath 必须返回文字或元素")
        value = values[0] if values else ""
    else:
        value = result
    if isinstance(value, HtmlElement):
        text = value.get("href", "") if href else " ".join(value.itertext())
    elif isinstance(value, str):
        text = value
    else:
        raise ParseError("字段 XPath 必须返回文字或元素")
    return " ".join(text.split())


def _date(text: str) -> date | None:
    match = _SPLIT_DATE.search(text)
    if match:
        day, year, month = map(int, match.groups())
    elif match := _YEAR_LAST_DATE.search(text):
        month, day, year = map(int, match.groups())
    elif (
        (match := _YEAR_FIRST_DATE.search(text))
        or (match := _DATE.search(text))
        or (match := _DAY_BELOW.fullmatch(text.strip()))
    ):
        year, month, day = map(int, match.groups())
    else:
        return None
    try:
        return date(year, month, day)
    except ValueError:
        return None


def _grouped_date(text: str, row: HtmlElement) -> date | None:
    """A row that gives only the month and day, under a group titled with its year."""
    if match := _MONTH_DAY.fullmatch(text):
        month, day = match.groups()
    elif match := _DAY_MONTH.fullmatch(text):
        day, month = match.groups()
    else:
        return None
    year = _group_year(row)
    if year is None:
        return None
    try:
        return date(year, int(month) if month.isdigit() else _MONTHS.index(month) + 1, int(day))
    except ValueError:
        return None


def _group_year(row: HtmlElement) -> int | None:
    # The title is the nearest thing before the row, or before a list it's in, that has words and
    # no link (the rows before it have their links).
    for node in (row, *row.iterancestors()):
        if node.tag == "body":
            return None
        for sibling in node.itersiblings(preceding=True):
            text = "".join("".join(sibling.itertext()).split())
            if text and next(sibling.iter("a"), None) is None:
                if match := _GROUP_TITLE.fullmatch(text):
                    return int(match[1])
                break
    return None


def _configured_url(base: str, value: str) -> str | None:
    scripted = _SCRIPTED.search(value)
    return _url(base, scripted.group(2) if scripted else value)


def _url(base: str, href: str) -> str | None:
    if not href or href.startswith("#") or _NOT_ADDRESS.search(href):
        return None
    absolute = absolute_url(base, href)
    if absolute is None:
        return None
    parts = urlsplit(absolute)
    return absolute if parts.scheme in {"http", "https"} and parts.netloc else None


def _next(root: HtmlElement, url: str) -> str | None:
    for anchor in root.iter("a"):
        if anchor.get("aria-disabled") == "true" or "disabled" in anchor.get("class", ""):
            continue
        label = "".join("".join(anchor.itertext()).split())
        title = "".join(anchor.get("title", "").split())
        is_next = "next" in anchor.get("rel", "").split() or any(
            re.fullmatch(r"(?:下一?页|Next)[>\u00bb\u203a]*", value, re.IGNORECASE)
            for value in (label, title)
        )
        if is_next and (target := _url(url, anchor.get("href", ""))):
            return target
    # Some Drupal pagers show only numbered pages, with no separate Next link.
    for anchor in root.iter("a"):
        if anchor.get("aria-current") != "page":
            continue
        row = anchor.getparent()
        current = re.search(r"(\d+)\s*$", "".join(anchor.itertext()))
        if row is None or "pager" not in row.get("class", "") or current is None:
            continue
        following = row.getnext()
        if following is None:
            continue
        link = next(following.iter("a"), None)
        if link is None:
            continue
        number = re.search(r"(\d+)\s*$", "".join(link.itertext()))
        if number is not None and int(number[1]) == int(current[1]) + 1:
            return _url(url, link.get("href", ""))
    return None


def parse_listing(
    body: bytes,
    url: str,
    selectors: Selectors | None = None,
    content_type: str | None = None,
) -> ListPage:
    if not body.strip():
        return ListPage([], None)
    root = page_without_scripts(body, content_type)
    try:
        if selectors is not None:
            items: dict[str, ListedItem] = {}
            for row in _elements(root, selectors.items):
                title = _value(row, selectors.title)
                target = _configured_url(url, _value(row, selectors.link, href=True))
                if title and target:
                    shown = _value(row, selectors.date)
                    items.setdefault(
                        target,
                        ListedItem(
                            url=target,
                            title=title,
                            published_on=_date(shown) or _grouped_date(shown, row),
                        ),
                    )
            return ListPage(
                list(items.values()), _configured_url(url, _value(root, selectors.next, href=True))
            )
    except etree.XPathError as error:
        raise ParseError("XPath 无法计算") from error
    return ListPage(_generic_items(root, url), _next(root, url))


@dataclass(frozen=True)
class Publication:
    value: date | None
    start: int
    end: int
    node: HtmlElement | None = None


def _row_text(row: HtmlElement) -> tuple[str, dict[HtmlElement, tuple[int, int]]]:
    parts: list[str] = []
    ranges: dict[HtmlElement, tuple[int, int]] = {}
    length = 0

    def append(value: str | None) -> None:
        nonlocal length
        if value is not None:
            parts.append(value + " ")
            length += len(value) + 1

    def visit(node: HtmlElement) -> None:
        start = length
        append(node.text)
        for child in node:
            visit(child)
            append(child.tail)
        ranges[node] = (start, length)

    visit(row)
    return "".join(parts), ranges


def _row_date(
    row: HtmlElement, text: str, ranges: dict[HtmlElement, tuple[int, int]]
) -> Publication | None:
    patterns = (_SPLIT_DATE, _YEAR_LAST_DATE, _YEAR_FIRST_DATE, _DATE)
    nodes = sorted(
        row.iter(),
        key=lambda node: node.tag == "a" or next(node.iterancestors("a"), None) is not None,
    )
    for node in nodes:
        start, end = ranges[node]
        value = text[start:end]
        for pattern in patterns:
            if pattern.fullmatch(value.strip()) and (match := pattern.search(value)):
                return Publication(
                    _date(match[0]), start + match.start(), start + match.end(), node
                )
    for pattern in patterns:
        if match := pattern.search(text):
            return Publication(_date(match[0]), match.start(), match.end())
    for node in row.iter():
        value = node.get("datetime", "")
        if _DATE.search(value):
            return Publication(_date(value), 0, 0, node)
    return None


# Elements that start a block of their own; ins and del mark words inside a line.
_BLOCKS = (block_tags | list_tags) - {"ins", "del"}
_BRACKETS = {"[": "]", "【": "】", "(": ")", "\uff08": "\uff09"}
# What a date or a row number shows, never what a notice is called.
_NUMBERS = re.compile(r"[\d\s./:\-年月日]*")
_ROW_NUMBER = re.compile(r"\d{1,3}")
_MARKED_TITLES = (
    ".//h1 | .//h2 | .//h3 | .//h4 | .//h5 | .//h6 | "
    ".//*[contains(concat(' ',normalize-space(@class),' '),' title ')]",
    ".//*[contains(concat(' ',normalize-space(@class),' '),' text ')]",
)


def _title(
    anchor: HtmlElement,
    row_text: str,
    ranges: dict[HtmlElement, tuple[int, int]],
    published: Publication | None,
    use_attribute: bool,
) -> str:
    if use_attribute and (text := " ".join(anchor.get("title", "").split())):
        return text
    start, end = ranges[anchor]
    cuts: list[tuple[int, int]] = []
    if published and start <= published.start < published.end <= end:
        first, last = published.start, published.end
        left, right = row_text[start:first].rstrip(), row_text[last:end].lstrip()
        if left and right and _BRACKETS.get(left[-1]) == right[0]:
            first, last = start + len(left) - 1, end - len(right) + 1
        cuts.append((first, last))
    cuts += [
        ranges[block]
        for block in anchor.iterdescendants()
        if block.tag in _BLOCKS and _NUMBERS.fullmatch(_without(row_text, *ranges[block], cuts))
    ]
    # A paragraph after other words may be the summary under them rather than the title.
    paragraphs = [
        paragraph
        for paragraph in _elements(anchor, ".//p")
        if _NUMBERS.fullmatch(_without(row_text, start, ranges[paragraph][0], cuts))
    ]
    marked = [node for expression in _MARKED_TITLES for node in _elements(anchor, expression)]
    for node in [*marked, *paragraphs]:
        node_start, node_end = ranges[node]
        node_cuts = cuts + _row_number(node, row_text, ranges)
        opening = next(
            (
                i
                for i in range(node_start, node_end)
                if not row_text[i].isspace() and not any(a <= i < b for a, b in node_cuts)
            ),
            node_end,
        )
        # Blocks nested in a title after its first words are another part of the row, a summary.
        after = [
            ranges[block]
            for block in node.iterdescendants()
            if block.tag in _BLOCKS and ranges[block][0] > opening
        ]
        if not _NUMBERS.fullmatch(text := _without(row_text, *ranges[node], node_cuts + after)):
            return text
    text = _without(row_text, start, end, cuts + _row_number(anchor, row_text, ranges))
    return "" if _NUMBERS.fullmatch(text) else text


def _row_number(
    node: HtmlElement, row_text: str, ranges: dict[HtmlElement, tuple[int, int]]
) -> list[tuple[int, int]]:
    # A number alone in the first element, before any words, numbers the rows of the list.
    lead = next(node.iterchildren(), None)
    if (
        lead is not None
        and not (node.text or "").strip()
        and _ROW_NUMBER.fullmatch(row_text[slice(*ranges[lead])].strip())
    ):
        return [ranges[lead]]
    return []


def _without(text: str, start: int, end: int, cuts: list[tuple[int, int]]) -> str:
    kept: list[str] = []
    for first, last in sorted(cuts):
        kept.append(text[start : max(start, min(first, end))])
        start = max(start, last)
    kept.append(text[start:end])
    return " ".join("".join(kept).split())


def _generic_items(root: HtmlElement, url: str) -> list[ListedItem]:
    best: list[ListedItem] = []
    best_group = root
    best_score = (0, 0)
    for group in root.iter():
        items, score = _group_items(group, url, use_attribute=True)
        if score[0] and score >= best_score:
            best_score, best_group, best = score, group, items
    # Some sites give every link the site's own name as its title.
    if len({item.title for item in best}) == 1:
        shown, _ = _group_items(best_group, url, use_attribute=False)
        if len({item.title for item in shown}) > 1:
            return shown
    return best


def _group_items(
    group: HtmlElement, url: str, use_attribute: bool
) -> tuple[list[ListedItem], tuple[int, int]]:
    items: dict[str, ListedItem] = {}
    dated = 0
    separate_dates = 0
    for row in group:
        text, ranges = _row_text(row)
        published = _row_date(row, text, ranges)
        links: dict[str, str] = {}
        for anchor in row.iter("a"):
            target = _url(url, anchor.get("href", ""))
            title = _title(anchor, text, ranges, published, use_attribute)
            if target and title:
                links.setdefault(target, title)
        if len(links) != 1:
            continue
        target, title = next(iter(links.items()))
        dated += published is not None
        separate_dates += (
            published is not None
            and published.node is not None
            and published.node.tag != "a"
            and next(published.node.iterancestors("a"), None) is None
        )
        items.setdefault(
            target,
            ListedItem(
                url=target, title=title, published_on=published.value if published else None
            ),
        )
    # A date outside the link identifies publication better than a date inside a title.
    return list(items.values()), (dated, separate_dates)
