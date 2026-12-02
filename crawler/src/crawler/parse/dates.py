"""Chinese date expressions, preserving the precision in design.md §8.2."""

import re
from calendar import monthrange
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Literal

from crawler.crawl.contract import TimeToDay, TimeToMinute, TimeToMonth, TimeValue

_CLOCK = r"(?:[0-9]{1,2}[:\uff1a][0-9]{2}|[0-9]{1,2}[时点](?:[0-9]{1,2}分?)?)"
_WEEKDAY = r"[\uff08(]?(?:星期|周)[一二三四五六日天][\uff09)]?"
_PERIOD = r"(?:上午|中午|下午|晚上)"
_GAP = rf"(?:[ \t]*(?:{_WEEKDAY}|{_PERIOD}))*[ \t]*"
_HAN_DIGITS = "零\u3007\u25cb一二三四五六七八九"
_DIGITS = dict(zip(_HAN_DIGITS, "000123456789", strict=True))
_CHINESE_NUMBER = r"(?:[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])"
_NUMBER = rf"(?:[0-9]{{1,2}}|{_CHINESE_NUMBER})"
_YEAR = rf"(?:[0-9]{{4}}|[{_HAN_DIGITS}]{{4}})"
_MARK = r"(?:[ \t]*(?:前后|左右|之前|前))?"
_TIME = rf"(?:{_GAP}{_CLOCK}|[ \t]*止[ \t]*[\uff08(]{_CLOCK}[\uff09)])?"
# Spaces are allowed between components, but a line break ends an expression unless it only wraps
# a whole date (_WRAPPED).
_DAY = rf"{_NUMBER}[ \t]*[日号]{_TIME}{_MARK}"
_MONTH_START = rf"(?:{_YEAR}[ \t]*年[ \t]*)?{_NUMBER}[ \t]*月"
_MONTH = (
    rf"{_MONTH_START}"
    rf"(?:[ \t]*(?:{_DAY}|中下旬|中上旬|上中旬|上旬|中旬|下旬|初|底))?"
)
_NUMERIC_DATE = (
    r"(?<![A-Za-z0-9/])[0-9]{4}(?:-[0-9]{1,2}-|/[0-9]{1,2}/|\.[0-9]{1,2}\.)[0-9]{1,2}"
    r"(?![0-9年月]|[./][0-9])"
)
_NUMERIC = rf"{_NUMERIC_DATE}[日号]?{_TIME}{_MARK}"
_DATED = rf"(?:{_MONTH_START}[ \t]*{_NUMBER}[ \t]*[日号]|{_NUMERIC_DATE}[日号]?)"
_PAREN_DATE = (
    rf"(?:\([ \t]*{_DATED}[ \t]*\)|\uff08[ \t]*{_DATED}[ \t]*\uff09)"
    rf"{_GAP}{_CLOCK}{_MARK}"
)
# The day the notice came out.
_PUBLISHED = r"(?:即日起|(?:公布|发布)之日起)"
_ATOM = rf"(?:{_PUBLISHED}|{_PAREN_DATE}|{_NUMERIC}|{_MONTH})"
_SEPARATOR = r"(?:至|到|—+|\u2013|\uff0d|\uff5e|~|-)"
_HAN_BOUNDARY = (
    rf"(?:(?<![{_HAN_DIGITS}十])|(?=[^{_HAN_DIGITS}十])"
    r"|(?<=周[一二三四五六日天])|(?<=星期[一二三四五六日天]))"
)
_EXPRESSION = re.compile(
    # 「名单公布之日起」 counts from a list published later, not from the notice: read to be
    # passed over.
    r"(?P<list_day>名单[ \t]*(?:公布|发布)之日起)|"
    rf"(?<![0-9年月]){_HAN_BOUNDARY}"
    rf"(?P<first>(?P<bare>{_MONTH_START}[ \t]*{_NUMBER})"
    rf"(?=[ \t]*(?:{_SEPARATOR}|、)[ \t]*(?:{_ATOM}|{_DAY}))|{_ATOM})"
    # 「9月25、26日」 lists two days of a month, read as the days from the first to the last; a 、
    # after a whole date starts another one.
    rf"(?:[ \t]*(?:{_SEPARATOR}|(?(bare)、|(?!)))[ \t]*"
    rf"(?P<last>{_ATOM}|{_DAY}|{_GAP}{_CLOCK}(?:前后|左右|之前|前)?))?"
    r"(?!(?<=[0-9])[0-9])(?!(?<=月)[ \t]*[0-9一二三四五六七八九十])"
)
_POINT = re.compile(
    r"(?:(?P<year>[0-9]{4})年)?(?:(?P<month>[0-9]{1,2})月)?"
    r"(?:(?P<day>[0-9]{1,2})日)?"
    rf"(?P<period>{_PERIOD})?"
    r"(?:(?P<hour>[0-9]{1,2})[:\uff1a](?P<minute>[0-9]{2})|"
    r"(?P<clock_hour>[0-9]{1,2})[时点](?:(?P<clock_minute>[0-9]{1,2})分?)?)?"
    r"(?P<part>上旬|中旬|下旬|初|底)?(?P<mark>前后|左右|之前|前)?"
)
# PDFs wrap a line wherever the width runs out, inside a date too (2024 年 8 月 15⏎日): a line break
# between the parts of a whole date is read as a space. Anywhere else a line break still ends an
# expression, so that dates on two lines aren't taken for a range.
_NEWLINE = r"[ \t]*(?:\r?\n[ \t]*)?"
_WRAPPED = re.compile(
    rf"(?<![0-9])(?:[0-9]{{4}}{_NEWLINE}年{_NEWLINE})?"
    rf"[0-9]{{1,2}}{_NEWLINE}月{_NEWLINE}[0-9]{{1,2}}{_NEWLINE}[日号]"
)
_PARTS: dict[str, Literal["early", "mid", "late"]] = {
    "上旬": "early",
    "初": "early",
    "中旬": "mid",
    "下旬": "late",
    "底": "late",
}
_PART_STARTS = {None: 1, "early": 1, "mid": 11, "late": 21}
# Two parts of a month at once, read as from the first to the second.
_PART_SPANS = {"中下旬": ("中旬", "下旬"), "中上旬": ("上旬", "中旬"), "上中旬": ("上旬", "中旬")}


@dataclass(frozen=True)
class DateMatch:
    start: int
    end: int
    text: str
    value: TimeValue | None
    end_value: TimeValue | None = None
    issue: Literal["missing_publication", "invalid_date"] | None = None


def _chinese_number(match: re.Match[str]) -> str:
    number = match[0]
    if "十" not in number:
        return "".join(_DIGITS[character] for character in number)
    tens, _, units = number.partition("十")
    return str(int(_DIGITS[tens] if tens else "1") * 10 + int(_DIGITS[units] if units else "0"))


def _calendar(value: TimeValue) -> date:
    if isinstance(value, TimeToMonth):
        year, month = map(int, value.month.split("-"))
        return date(year, month, 1)
    return value.date


def _earliest(value: TimeValue) -> datetime:
    day = _calendar(value)
    if isinstance(value, TimeToMonth):
        day = day.replace(day=_PART_STARTS[value.part])
    if isinstance(value, TimeToMinute):
        hour, minute = map(int, value.time.split(":"))
        return datetime.combine(day, datetime.min.time()) + timedelta(hours=hour, minutes=minute)
    return datetime.combine(day, datetime.min.time())


def _point(
    text: str,
    published_on: date | None,
    previous: TimeValue | None = None,
    inherited_period: str | None = None,
) -> TimeValue | None:
    # Add calendar units before removing delimiters so a clock digit cannot become part of the day.
    numeric = re.match(
        r"(?P<opening>[\uff08(][ \t]*)?"
        r"(?P<year>[0-9]{4})[-/.]"
        r"(?P<month>[0-9]{1,2})[-/.]"
        r"(?P<day>[0-9]{1,2})[日号]?",
        text,
    )
    if numeric is not None:
        text = (
            f"{numeric['opening'] or ''}{numeric['year']}年{numeric['month']}月{numeric['day']}日"
            f"{text[numeric.end() :]}"
        )
    compact = re.sub(r"[ \t]", "", text)
    compact = re.sub(_WEEKDAY, "", compact)
    compact = re.sub(rf"止[\uff08(]({_CLOCK})[\uff09)]$", r"\1", compact)
    if re.fullmatch(rf"{_MONTH_START}{_NUMBER}", compact):
        compact += "日"
    compact = re.sub(rf"[{_HAN_DIGITS}十]+(?=[年月日号])", _chinese_number, compact)
    compact = re.sub(rf"^[\uff08(]([^\uff09)]+)[\uff09)](?={_PERIOD}|[0-9])", r"\1", compact)
    compact = compact.replace("号", "日")
    if re.fullmatch(_PUBLISHED, compact):
        return TimeToDay(date=published_on) if published_on is not None else None
    match = _POINT.fullmatch(compact)
    if match is None:
        raise ValueError("Unsupported date expression")
    year_text, month_text = match["year"], match["month"]
    context = _calendar(previous) if previous is not None else published_on
    if year_text is not None:
        year = int(year_text)
    elif context is not None:
        year = context.year
    else:
        return None
    if month_text is not None:
        month = int(month_text)
    elif previous is not None:
        month = _calendar(previous).month
    else:
        raise ValueError("Missing month outside a range")
    day_text = match["day"]
    if day_text is None and previous is not None and (match["hour"] or match["clock_hour"]):
        day_text = str(_calendar(previous).day)
    part = _PARTS.get(match["part"])
    if year_text is None and context is not None and month_text is not None:
        cutoff_year = context.year - (context.month <= 6)
        cutoff_month = (context.month - 7) % 12 + 1
        cutoff_day = min(context.day, monthrange(cutoff_year, cutoff_month)[1])
        comparison_day = int(day_text) if day_text else _PART_STARTS[part]
        # Compare before validation: the inferred next year may make February 29 valid.
        year += (year, month, comparison_day) < (cutoff_year, cutoff_month, cutoff_day)
    calendar_day = date(year, month, int(day_text) if day_text else 1)
    hour_text = match["hour"] or match["clock_hour"]
    if hour_text is not None:
        if day_text is None or match["mark"] in {"前后", "左右"}:
            raise ValueError("Unsupported time precision")
        hour = int(hour_text)
        period = match["period"]
        if period is None and month_text is None and match["day"] is None:
            period = inherited_period
        if period in {"下午", "晚上"} and 1 <= hour <= 11:
            hour += 12
        minute = int(match["minute"] or match["clock_minute"] or 0)
        return TimeToMinute(date=calendar_day, time=f"{hour:02}:{minute:02}")
    if day_text is not None:
        mark = match["mark"]
        return TimeToDay(
            date=calendar_day,
            mark="before" if mark in {"前", "之前"} else "about" if mark is not None else None,
        )
    return TimeToMonth(month=f"{year:04}-{month:02}", part=part)


def unwrap(text: str) -> str:
    """The text with the line breaks inside dates made spaces, every character where it was."""
    return _WRAPPED.sub(lambda match: re.sub(r"[\r\n]", " ", match[0]), text)


def find_dates(text: str, published_on: date | None) -> list[DateMatch]:
    """The dates in the text, each with the words it was read from as they are in the text."""
    unwrapped = unwrap(text)
    matches: list[DateMatch] = []
    for match in _EXPRESSION.finditer(unwrapped):
        if match["list_day"]:
            continue
        value: TimeValue | None = None
        end_value: TimeValue | None = None
        issue: Literal["missing_publication", "invalid_date"] | None = None
        try:
            first = match["first"]
            last = match["last"]
            for both, (early, late) in _PART_SPANS.items():
                if last is not None and last.endswith(both):
                    last = last.removesuffix(both) + late
                if first.endswith(both):
                    if last is None:
                        last = first.removesuffix(both) + late
                    first = first.removesuffix(both) + early
            value = _point(first, published_on)
            if value is None:
                issue = "missing_publication"
            if last is not None:
                period = re.search(_PERIOD, first)
                end_value = _point(last, published_on, value, period[0] if period else None)
                if end_value is None:
                    issue = "missing_publication"
                elif value is not None and _earliest(end_value) < _earliest(value):
                    raise ValueError("Reversed date range")
            if re.match(
                rf"[ \t]*{_SEPARATOR}[ \t]*(?:[0-9]|[{_HAN_DIGITS}十百千万]+[ \t]*[年月日号])",
                unwrapped[match.end() :],
            ):
                issue = "invalid_date"
            if re.match(r"[ \t]*[0-9]{1,2}[:\uff1a][0-9]", unwrapped[match.end() :]):
                issue = "invalid_date"
        except ValueError:
            issue = "invalid_date"
        # An unresolved expression must never present a partially usable range.
        if issue is not None:
            value, end_value = None, None
        start, end = match.span()
        while end > start and unwrapped[end - 1] in " \t":
            end -= 1
        matches.append(DateMatch(start, end, text[start:end], value, end_value, issue))
    return matches
