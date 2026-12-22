"""Ask the website for work every minute and run sources and probes concurrently, while extraction
works through the snapshots waiting for it; on SIGTERM, stop asking and exit once the tasks in
progress are done."""

import asyncio
import logging
import os
import signal
import sys
from collections.abc import Awaitable, Callable, Coroutine, Mapping
from contextlib import closing, suppress
from pathlib import Path
from typing import Annotated

import httpx
from pydantic import BaseModel, ConfigDict, Field, HttpUrl, StringConstraints, ValidationError

from crawler.crawl.browser import Browser
from crawler.crawl.contract import ExtractionTask, WorkProbe, WorkSource
from crawler.crawl.fetch import Fetcher
from crawler.crawl.listing import list_items
from crawler.crawl.notice import ReadNotice
from crawler.crawl.probe import GenerateConfig, probe_source
from crawler.crawl.readings import Readings
from crawler.crawl.rounds import Steps, crawl_source
from crawler.crawl.website import Website
from crawler.extraction.chat import CONCURRENCY, SECOND_MODEL, Chat
from crawler.extraction.check import Check
from crawler.extraction.extract import Extract
from crawler.extraction.pictures import ReadPicture
from crawler.extraction.probe import ProbeConfig
from crawler.extraction.queue import Checking, Extracting, extract_notice
from crawler.log import JsonFormatter
from crawler.screening.screen import Screen
from crawler.screening.system_one import SystemOne

# Design §16: once a minute; the dashboard flags the crawler after ten minutes without asking.
POLL = 60.0
# The container keeps this directory on a volume (Dockerfile); losing it only costs reading again.
READINGS = Path.home() / ".cache" / "mouseclock" / "readings.sqlite3"
logger = logging.getLogger(__name__)

type Secret = Annotated[str, StringConstraints(min_length=1)]


class Config(BaseModel):
    model_config = ConfigDict(alias_generator=str.upper)

    mouseclock_url: HttpUrl
    mouseclock_token: Secret
    system_one_api_key: Secret
    llm_api_key: Secret
    # Calls in flight per model: fewer when the keys are used elsewhere too.
    model_concurrency: Annotated[int, Field(ge=1)] = CONCURRENCY


def load_config(environ: Mapping[str, str]) -> Config:
    try:
        return Config.model_validate(environ)
    except ValidationError as error:
        # Names and reasons only: the values may be secrets.
        problems = {str(e["loc"][0]): e["msg"] for e in error.errors(include_input=False)}
        logger.error("Configuration invalid", extra={"variables": problems})
        raise SystemExit(1) from None


async def _ask[T](ask: Callable[[], Awaitable[T]]) -> T | None:
    """What the website hands out; None when asking failed, to be asked again next minute."""
    try:
        return await ask()
    except (httpx.HTTPError, ValidationError) as error:
        # By kind only: the text may carry the token (development §4). A website that no longer
        # matches this crawler is asked again next minute, like one that's down.
        status = error.response.status_code if isinstance(error, httpx.HTTPStatusError) else None
        logger.warning(
            "Asking for work failed", extra={"error": type(error).__name__, "status": status}
        )
        return None


async def _next_minute(stopping: asyncio.Event) -> None:
    with suppress(TimeoutError):
        await asyncio.wait_for(stopping.wait(), POLL)


async def serve(
    website: Website,
    browser: Browser,
    steps: Steps,
    stopping: asyncio.Event,
    generate: GenerateConfig,
) -> None:
    # A lease can run out while its work is still going on, when the model is slow; the website
    # then hands the same work out again (api.md §6), and it is left to the task already doing it.
    running: set[tuple[str, int]] = set()

    # Leaving the group waits for the rounds still running.
    async with asyncio.TaskGroup() as rounds:

        def start(key: tuple[str, int], job: Coroutine[None, None, None]) -> None:
            running.add(key)
            rounds.create_task(job).add_done_callback(lambda _: running.discard(key))

        while True:
            if (work := await _ask(website.work)) is not None:
                for source in work.sources:
                    if ("source", source.id) not in running:
                        start(("source", source.id), _crawl(source, browser, website, steps))
                for probe in work.probes:
                    if ("probe", probe.id) not in running:
                        start(("probe", probe.id), _probe(probe, browser, website, generate))
            await _next_minute(stopping)
            if stopping.is_set():
                break


async def extract_notices(
    website: Website, extract: Extracting, check: Checking, stopping: asyncio.Event
) -> None:
    """Takes the notices waiting for extraction one after another; several of these run at once."""
    while not stopping.is_set():
        if (task := await _ask(website.next_extraction)) is None:
            await _next_minute(stopping)
        else:
            # In a task of its own, so that only the extraction's own log lines carry its id.
            await asyncio.create_task(_extract(task, website, extract, check))


async def _extract(
    task: ExtractionTask, website: Website, extract: Extracting, check: Checking
) -> None:
    try:
        await extract_notice(task, website, extract, check)
    except Exception:
        # An outage of the website; it hands the notice out again once the lease runs out.
        logger.exception("Extraction not reported")


async def _crawl(source: WorkSource, browser: Browser, website: Website, steps: Steps) -> None:
    try:
        await crawl_source(source, browser, website, steps)
    except Exception:
        # A bug or an outage in this round; the others go on, and the lease hands it out again.
        logger.exception("Round failed")


async def _probe(
    probe: WorkProbe, browser: Browser, website: Website, generate: GenerateConfig
) -> None:
    try:
        await probe_source(probe, browser, website, generate)
    except Exception:
        logger.exception("Probe failed")


async def _run(config: Config) -> None:
    stopping = asyncio.Event()

    def stop() -> None:
        logger.info("Stopping once the rounds and extractions in progress are done")
        stopping.set()

    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop)
    system_one = SystemOne(config.system_one_api_key)
    try:
        async with (
            Fetcher() as fetcher,
            Browser(fetcher) as browser,
            Website(str(config.mouseclock_url), config.mouseclock_token) as website,
            Chat(config.llm_api_key, concurrency=config.model_concurrency) as llm,
            Chat(
                config.llm_api_key, concurrency=config.model_concurrency, model=SECOND_MODEL
            ) as second,
        ):
            with closing(Readings(READINGS)) as readings:
                steps = Steps(
                    list_items=list_items,
                    screen=Screen(system_one, config.model_concurrency),
                    read=ReadNotice(ReadPicture(llm), readings),
                )
                extract, check = Extract(llm), Check(llm, second)
                async with asyncio.TaskGroup() as tasks:
                    tasks.create_task(
                        serve(website, browser, steps, stopping, ProbeConfig(llm).generate)
                    )
                    for _ in range(config.model_concurrency):
                        tasks.create_task(extract_notices(website, extract, check, stopping))
    finally:
        await system_one.close()


def main() -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=logging.INFO, handlers=[handler])
    # Its line per request is noise next to the fetcher's own (development §4).
    logging.getLogger("httpx").setLevel(logging.WARNING)
    asyncio.run(_run(load_config(os.environ)))
