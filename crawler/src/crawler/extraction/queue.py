"""One notice's extraction, as docs/api.md §6 lays it out: the website hands out a snapshot waiting
for it, and gets back the programs the notice is about, or why there are none."""

import logging
from collections.abc import Awaitable, Callable

from crawler.crawl.contract import (
    ExtractedProgram,
    Extraction,
    ExtractionContext,
    ExtractionTask,
    FailedExtraction,
    Usage,
)
from crawler.crawl.website import RefusedError, Website
from crawler.errors import StepError
from crawler.extraction.extract import NoticeText
from crawler.log import current_extraction
from crawler.parse.notice import read_body

# The steps add each call's usage to the list they're given as it comes back, so what a call cost
# is counted even when the step fails after it (design §8.6).
# The programs a notice is about, by its title and words (design §8.2).
type Extracting = Callable[
    [str, NoticeText, ExtractionContext, list[Usage]], Awaitable[list[ExtractedProgram]]
]
# The programs with what a second model bore out marked, or recognised (design §8.3); it is given
# the attachments' files by position.
type Checking = Callable[
    [
        str,
        NoticeText,
        ExtractionContext,
        list[ExtractedProgram],
        Callable[[int], Awaitable[bytes | None]],
        list[Usage],
    ],
    Awaitable[list[ExtractedProgram]],
]
logger = logging.getLogger(__name__)


async def extract_notice(
    task: ExtractionTask, website: Website, extract: Extracting, check: Checking
) -> None:
    current_extraction.set(task.id)
    text, hyperlinks = read_body(task.html)
    notice = NoticeText(text, hyperlinks, task.attachments)

    async def file(position: int) -> bytes | None:
        return await website.file(task.snapshot_id, position)

    usage: list[Usage] = []
    try:
        programs = await extract(task.title, notice, task.context, usage)
        programs = await check(task.title, notice, task.context, programs, file, usage)
        await website.extraction(task.id, Extraction(programs=programs, usage=usage))
    except StepError as error:
        logger.warning("Extracting failed: %s", error)
        reason = error.detail or error.failure
    except RefusedError as error:
        logger.warning("The website refused an extraction: %s", error)
        reason = f"网站拒收: {error}"
    except Exception as error:
        # A bug is reported too: unreported, the notice would come back each time its lease ran out.
        logger.exception("Extracting failed")
        reason = f"程序出错: {type(error).__name__}"
    else:
        return
    await website.extraction(task.id, FailedExtraction(error=reason, usage=usage))
