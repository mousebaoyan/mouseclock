"""One source's round, as docs/api.md §6 lays it out: list, screen the new notices, fetch the ones
that need it, extract, and report the round. The steps that read pages and ask models come in as
`Steps`, so each is written and tested on its own and the round stays the same."""

import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from crawler.crawl.browser import Browser, PageSession
from crawler.crawl.contract import (
    AttachmentFailure,
    AttachmentInfo,
    ExtractedProgram,
    Extraction,
    ExtractionContext,
    Failure,
    ListedItem,
    Listing,
    NoticeFailure,
    PendingNotice,
    Run,
    RunUsage,
    Screening,
    ScreeningResult,
    Snapshot,
    UnreadAttachment,
    Usage,
    WorkSource,
)
from crawler.crawl.fetch import FetchError
from crawler.crawl.website import RefusedError, Website
from crawler.log import crawl_round
from crawler.parse.indexing import Hyperlink

logger = logging.getLogger(__name__)
# A round can fail on thousands of attachments, mostly for one reason; the website keeps how many
# and the first ones (docs/api.md §6).
ATTACHMENT_FAILURES_LISTED = 100


class StepError(Exception):
    """A step that couldn't do its part, in the terms of the crawl records (docs/api.md §6)."""

    def __init__(self, failure: Failure, detail: str | None = None) -> None:
        super().__init__(failure if detail is None else f"{failure}: {detail}")
        self.failure: Failure = failure
        self.detail = detail


@dataclass(frozen=True)
class Attachment:
    info: AttachmentInfo
    # None when the file couldn't be downloaded; the snapshot lists it all the same.
    data: bytes | None


@dataclass(frozen=True)
class NoticePage:
    html: str
    # The words of the notice; extraction quotes them, so they are what the reader sees.
    text: str
    # Where `text` has links, their targets absolute against the page's final address.
    hyperlinks: tuple[Hyperlink, ...]
    # In the order they appear; evidence refers to them by position.
    attachments: list[Attachment]


# The steps that call models add each call's usage to the list they're given as it comes back, so
# what a call cost is counted even when the step fails after it (design §8.6).
@dataclass(frozen=True)
class Steps:
    # The items on the source's list page, paging back three years when it is new (design §7.1).
    list_items: Callable[[PageSession, WorkSource], Awaitable[list[ListedItem]]]
    # A score for each notice by its title alone (design §8.1).
    screen: Callable[
        [WorkSource, list[PendingNotice], list[Usage]], Awaitable[list[ScreeningResult]]
    ]
    # A notice's page with its attachments downloaded and read, the LLM reading the pictures in
    # them; None when the page answers 404 or 410 (design §7.4).
    read: Callable[
        [PageSession, WorkSource, PendingNotice, list[Usage]], Awaitable[NoticePage | None]
    ]
    # The programs a notice is about (design §8.2).
    extract: Callable[
        [str, NoticePage, ExtractionContext, list[Usage]], Awaitable[list[ExtractedProgram]]
    ]
    # The programs with what a second model bore out marked, or recognised (design §8.3).
    check: Callable[
        [str, NoticePage, ExtractionContext, list[ExtractedProgram], list[Usage]],
        Awaitable[list[ExtractedProgram]],
    ]


def _failure(error: FetchError | StepError | RefusedError) -> tuple[Failure, str | None]:
    if isinstance(error, StepError):
        return error.failure, error.detail
    if isinstance(error, RefusedError):
        return "error", f"网站拒收: {error}"
    return error.failure, error.url


async def crawl_source(
    source: WorkSource,
    browser: Browser,
    website: Website,
    steps: Steps,
    clock: Callable[[], float] = time.time,
) -> None:
    started_at = int(clock())
    crawl_round.set((source.id, started_at))
    async with browser.session(source) as pages:
        try:
            items = await steps.list_items(pages, source)
            if not items:
                raise StepError("no_items")
        except (FetchError, StepError) as error:
            logger.warning("Listing failed: %s", error)
            failure, detail = _failure(error)
            await website.run(
                Run(
                    source_id=source.id,
                    started_at=started_at,
                    finished_at=int(clock()),
                    failure=failure,
                    detail=detail,
                    listed=0,
                    new_count=0,
                    useful_count=0,
                    notice_failures=[],
                    usage=[],
                )
            )
            return

        listing = await website.listing(source.id, Listing(items=items))
        new = [notice for notice in listing.pending if notice.step == "screen"]
        screened_in: set[int] = set()
        failures: list[NoticeFailure] = []
        unread: list[AttachmentFailure] = []
        # What the calls that failed, or whose answers weren't needed, cost.
        unreported: list[RunUsage] = []
        if new:
            usage: list[Usage] = []
            try:
                results = await steps.screen(source, new, usage)
            except StepError as error:
                # They stay unscreened and come back next round; the open programs' notices
                # are still fetched.
                logger.warning("Screening failed: %s", error)
                failures += [
                    NoticeFailure(url=notice.url, failure=error.failure, detail=error.detail)
                    for notice in new
                ]
                unreported += [RunUsage(purpose="screening", **u.model_dump()) for u in usage]
            else:
                await website.screening(source.id, Screening(results=results, usage=usage))
                screened_in = {result.notice_id for result in results if result.screened_in}

        # In the website's order, the earliest published first: a program's notices are read in
        # the order they came out, and its later ones find it among the candidates.
        to_fetch = [n for n in listing.pending if n.step == "fetch" or n.id in screened_in]
        useful = 0
        for notice in to_fetch:
            # Reading pictures counts as extraction.
            usage = []
            try:
                programs = await _fetch_notice(
                    notice, source, pages, website, steps, clock, usage, unread
                )
            # What the website refuses for one notice fails only that notice, and says why.
            except (FetchError, StepError, RefusedError) as error:
                logger.warning("Fetching a notice failed: %s", error, extra={"url": notice.url})
                failure, detail = _failure(error)
                failures.append(NoticeFailure(url=notice.url, failure=failure, detail=detail))
                programs = None
            if programs is None:
                unreported += [RunUsage(purpose="extraction", **u.model_dump()) for u in usage]
            elif programs and notice.step == "screen":
                useful += 1

        await website.run(
            Run(
                source_id=source.id,
                started_at=started_at,
                finished_at=int(clock()),
                listed=len(items),
                new_count=listing.new_count,
                useful_count=useful,
                notice_failures=failures,
                attachment_failures=unread[:ATTACHMENT_FAILURES_LISTED],
                attachment_failure_count=len(unread),
                usage=unreported,
            )
        )


# Returns how many programs the notice turned out to be about, None when there was nothing to
# extract: it was gone, or unchanged since its extraction.
async def _fetch_notice(
    notice: PendingNotice,
    source: WorkSource,
    pages: PageSession,
    website: Website,
    steps: Steps,
    clock: Callable[[], float],
    usage: list[Usage],
    unread: list[AttachmentFailure],
) -> int | None:
    page = await steps.read(pages, source, notice, usage)
    if page is None:
        await website.removed(notice.id)
        return None
    unread += [
        AttachmentFailure(
            notice_url=notice.url, url=a.info.url, failure=a.info.failure, detail=a.info.detail
        )
        for a in page.attachments
        if isinstance(a.info, UnreadAttachment)
    ]
    result = await website.snapshot(
        notice.id,
        Snapshot(
            fetched_at=int(clock()),
            html=page.html,
            text=page.text,
            attachments=[attachment.info for attachment in page.attachments],
        ),
    )
    for position in result.missing_files:
        if (data := page.attachments[position].data) is not None:
            await website.attachment(result.snapshot_id, position, data)
    if result.extraction is None:
        return None
    programs = await steps.extract(notice.title, page, result.extraction, usage)
    programs = await steps.check(notice.title, page, result.extraction, programs, usage)
    await website.extraction(result.snapshot_id, Extraction(programs=programs, usage=usage))
    return len(programs)
