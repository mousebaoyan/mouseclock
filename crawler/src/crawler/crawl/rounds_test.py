import asyncio
import json
import re
from typing import Any

import httpx

from crawler.crawl.browser import Browser, PageSession
from crawler.crawl.contract import (
    ListedItem,
    PendingNotice,
    ReadAttachment,
    ScreeningResult,
    UnreadAttachment,
    Usage,
    WorkSource,
)
from crawler.crawl.fetch import Fetcher, FetchError
from crawler.crawl.notice import Attachment, NoticePage
from crawler.crawl.rounds import ATTACHMENT_FAILURES_LISTED, Steps, crawl_source
from crawler.crawl.website import Website
from crawler.errors import StepError

SOURCE = WorkSource(
    id=7, url="http://a/list.htm", browser=False, keep_all=False, config=None, backfill=False
)
ITEMS = [ListedItem(url=f"http://a/{n}.htm", title=f"通知 {n}") for n in range(1, 5)]
USAGE = [Usage(model="m", input_tokens=10, output_tokens=1)]


def pending(notice_id: int, step: str) -> dict[str, Any]:
    url = f"http://a/{notice_id}.htm"
    return {"id": notice_id, "url": url, "title": "t", "published_on": None, "step": step}


class FakeWebsite:
    """The website's crawler API: answers `pending` to the listing, refuses the snapshots of the
    notices in `refused`, and records each call."""

    def __init__(
        self, pending: list[dict[str, Any]], refused: frozenset[int] = frozenset()
    ) -> None:
        self.pending = pending
        self.refused = refused
        self.calls: list[tuple[str, Any]] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/api/v1/crawler")
        sent_json = request.headers.get("content-type") == "application/json"
        body: Any = json.loads(request.content) if sent_json else request.content
        self.calls.append((f"{request.method} {path}", body))
        if path.endswith("/listing"):
            return httpx.Response(200, json={"pending": self.pending})
        if match := re.fullmatch(r"/notices/(\d+)/snapshot", path):
            notice = int(match[1])
            if notice in self.refused:
                error = {"code": "invalid_request", "message": "附件太多"}
                return httpx.Response(400, json={"error": error})
            missing = list(range(len(body["attachments"])))
            return httpx.Response(200, json={"snapshot_id": notice * 10, "missing_files": missing})
        return httpx.Response(204)

    def run(self, steps: Steps) -> None:
        async def main() -> None:
            nowhere = httpx.MockTransport(lambda _: httpx.Response(500))
            async with (
                Fetcher(nowhere) as fetcher,
                Website("http://site", "token", httpx.MockTransport(self.handle)) as website,
            ):
                await crawl_source(
                    SOURCE, Browser(fetcher), website, steps, clock=lambda: 1_800_000_000
                )

        asyncio.run(main())

    def called(self, prefix: str) -> list[Any]:
        return [body for call, body in self.calls if call.startswith(prefix)]


async def list_items(_pages: PageSession, _source: WorkSource) -> list[ListedItem]:
    return ITEMS


async def screen(
    _source: WorkSource, notices: list[PendingNotice], usage: list[Usage]
) -> list[ScreeningResult]:
    usage += USAGE
    return [
        ScreeningResult(notice_id=n.id, score=0.9 if n.id == 1 else 0.1, screened_in=n.id == 1)
        for n in notices
    ]


def page(text: str, files: int = 0) -> NoticePage:
    attachments = [
        Attachment(
            ReadAttachment(
                name=f"{n}.pdf",
                url=f"http://a/{n}.pdf",
                content_type="pdf",
                text="表",
                read_from_pictures=False,
            ),
            b"%PDF",
        )
        for n in range(files)
    ]
    return NoticePage(html=f"<p>{text}</p>", text=text, attachments=attachments)


def test_a_round_screens_the_new_fetches_what_needs_it_and_reports() -> None:
    # 1 and 2 are new; 3 is a program still open; 4 has gone.
    site = FakeWebsite(
        [pending(1, "screen"), pending(2, "screen"), pending(3, "fetch"), pending(4, "fetch")]
    )

    behind_captcha = Attachment(
        UnreadAttachment(
            name="表.doc",
            url="http://a/表.doc",
            content_type="doc",
            failure="download_failed",
            detail="返回的是网页",
        ),
        None,
    )
    with_files = page("冬令营", files=1)
    with_files.attachments.append(behind_captcha)

    async def read(
        _pages: PageSession, _source: WorkSource, notice: PendingNotice, usage: list[Usage]
    ) -> NoticePage | None:
        url = notice.url
        if url == "http://a/3.htm":
            # Pictures were read in it.
            usage.append(Usage(model="deepseek-flash", input_tokens=6000, output_tokens=1000))
        return {"http://a/1.htm": with_files, "http://a/3.htm": page("夏令营")}.get(url)

    site.run(Steps(list_items, screen, read))

    assert [call for call, _ in site.calls] == [
        "POST /sources/7/listing",
        "POST /sources/7/screening",
        # In the website's order: what was screened in goes among the rest, not after them.
        "POST /notices/1/snapshot",
        "PUT /snapshots/10/attachments/0",
        "POST /notices/3/snapshot",
        "POST /notices/4/removed",
        "POST /runs",
    ]
    [screening] = site.called("POST /sources/7/screening")
    assert [r["screened_in"] for r in screening["results"]] == [True, False]
    [snapshot] = site.called("POST /notices/1/snapshot")
    assert snapshot["fetched_at"] == 1_800_000_000
    assert snapshot["attachments"][0] == {
        "name": "0.pdf",
        "url": "http://a/0.pdf",
        "content_type": "pdf",
        "text": "表",
        "read_from_pictures": False,
    }
    # The one behind a captcha is listed with why, and there is no file to send.
    assert snapshot["attachments"][1] == {
        "name": "表.doc",
        "url": "http://a/表.doc",
        "content_type": "doc",
        "failure": "download_failed",
        "detail": "返回的是网页",
    }
    assert site.called("PUT /snapshots/10/attachments/0") == [b"%PDF"]
    [snapshot] = site.called("POST /notices/3/snapshot")
    assert snapshot["usage"] == [
        {"model": "deepseek-flash", "input_tokens": 6000, "output_tokens": 1000}
    ]
    [run] = site.called("POST /runs")
    assert run == {
        "source_id": 7,
        "started_at": 1_800_000_000,
        "finished_at": 1_800_000_000,
        "listed": 4,
        "notice_failures": [],
        "attachment_failures": [
            {
                "notice_url": "http://a/1.htm",
                "url": "http://a/表.doc",
                "failure": "download_failed",
                "detail": "返回的是网页",
            }
        ],
        "attachment_failure_count": 1,
        "usage": [],
    }


def test_a_round_lists_the_first_attachments_not_read_and_counts_them_all() -> None:
    notices = [3, 5, 6]
    site = FakeWebsite([pending(n, "fetch") for n in notices])
    unread = [
        Attachment(
            UnreadAttachment(
                name=f"{n}.pdf", url=f"http://a/{n}.pdf", content_type="pdf", failure="too_large"
            ),
            None,
        )
        for n in range(34)
    ]

    async def read(
        _pages: PageSession, _source: WorkSource, _notice: PendingNotice, _usage: list[Usage]
    ) -> NoticePage | None:
        return NoticePage(html="", text="通知", attachments=unread)

    site.run(Steps(list_items, screen, read))

    [run] = site.called("POST /runs")
    assert len(run["attachment_failures"]) == ATTACHMENT_FAILURES_LISTED
    assert run["attachment_failures"][0] == {
        "notice_url": "http://a/3.htm",
        "url": "http://a/0.pdf",
        "failure": "too_large",
    }
    assert run["attachment_failure_count"] == 3 * 34


def test_notices_that_fail_are_reported_and_the_round_goes_on() -> None:
    site = FakeWebsite([pending(n, "fetch") for n in range(1, 6)], refused=frozenset({4}))

    async def read(
        _pages: PageSession, _source: WorkSource, notice: PendingNotice, usage: list[Usage]
    ) -> NoticePage | None:
        url = notice.url
        if url == "http://a/1.htm":
            raise FetchError("timeout", url)
        if url == "http://a/2.htm":
            # One picture read, the next not.
            usage += USAGE
            raise StepError("error", "模型调用失败: http_503")
        if url == "http://a/3.htm":
            raise FetchError("unreachable", "http://a/files/application.pdf")
        return page("冬令营")

    site.run(Steps(list_items, screen, read))

    assert len(site.called("POST /notices/5/snapshot")) == 1
    [run] = site.called("POST /runs")
    assert run["notice_failures"] == [
        {"url": "http://a/1.htm", "failure": "timeout", "detail": "http://a/1.htm"},
        {"url": "http://a/2.htm", "failure": "error", "detail": "模型调用失败: http_503"},
        {
            "url": "http://a/3.htm",
            "failure": "unreachable",
            "detail": "http://a/files/application.pdf",
        },
        # What the website refuses fails only its notice.
        {"url": "http://a/4.htm", "failure": "error", "detail": "网站拒收: 附件太多"},
    ]
    assert run["usage"] == [
        {"purpose": "extraction", "model": "m", "input_tokens": 10, "output_tokens": 1}
    ]


def test_notices_screening_failed_for_are_reported_and_the_round_goes_on() -> None:
    site = FakeWebsite([pending(1, "screen"), pending(2, "fetch")])

    async def failing(
        _source: WorkSource, _notices: list[PendingNotice], usage: list[Usage]
    ) -> list[ScreeningResult]:
        # The first call went through, the second not.
        usage += USAGE
        raise StepError("error", "http_429")

    async def read(
        _pages: PageSession, _source: WorkSource, _notice: PendingNotice, _usage: list[Usage]
    ) -> NoticePage | None:
        return page("冬令营")

    site.run(Steps(list_items, failing, read))

    assert [call for call, _ in site.calls] == [
        "POST /sources/7/listing",
        "POST /notices/2/snapshot",
        "POST /runs",
    ]
    [run] = site.called("POST /runs")
    assert "failure" not in run
    assert run["notice_failures"] == [
        {"url": "http://a/1.htm", "failure": "error", "detail": "http_429"}
    ]
    assert run["usage"] == [
        {"purpose": "screening", "model": "m", "input_tokens": 10, "output_tokens": 1}
    ]


def test_a_list_that_cant_be_read_ends_the_round_with_the_reason() -> None:
    async def unreachable(_pages: PageSession, source: WorkSource) -> list[ListedItem]:
        raise FetchError("unreachable", source.url)

    async def empty(_pages: PageSession, _source: WorkSource) -> list[ListedItem]:
        return []

    async def unused(*_: object) -> Any:
        raise AssertionError

    for list_step, failure in [(unreachable, "unreachable"), (empty, "no_items")]:
        site = FakeWebsite([])
        site.run(Steps(list_step, unused, unused))

        assert [call for call, _ in site.calls] == ["POST /runs"]
        [run] = site.called("POST /runs")
        assert run["failure"] == failure
        assert run["listed"] == 0
