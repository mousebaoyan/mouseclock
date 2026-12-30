import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Self

import httpx
import pytest
from playwright.async_api import TimeoutError as PlaywrightTimeoutError

from crawler.contract import WorkSource
from crawler.crawl.browser import Browser, PageSession
from crawler.crawl.fetch import INTERVAL, Fetcher, FetchError

SOURCE = WorkSource(
    id=7, url="https://a/list", browser=True, keep_all=False, config=None, backfill=False
)


def run(main: Callable[[], Awaitable[None]]) -> None:
    async def bounded() -> None:
        async with asyncio.timeout(5):
            await main()

    asyncio.run(bounded())


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def clock(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.now += seconds
        await asyncio.sleep(0)


@dataclass
class FakeRequest:
    frame: object
    navigation: bool

    def is_navigation_request(self) -> bool:
        return self.navigation


@dataclass
class FakeResponse:
    status: int
    request: FakeRequest


class FakePage:
    def __init__(self, context: FakeContext) -> None:
        self.context = context
        self.main_frame = object()
        self.url = "about:blank"
        self.closed = False
        self.ready = asyncio.Event()
        self.handlers: dict[str, Callable[[object], None]] = {}

    def on(self, event: str, callback: Callable[[object], None]) -> None:
        self.handlers[event] = callback

    async def goto(self, url: str, *, wait_until: str, **_options: object) -> None:
        assert wait_until == "networkidle"
        driver = self.context.driver
        self.url = driver.destination or url
        driver.started.put_nowait(self)
        if driver.block_pages:
            await self.ready.wait()
        self.load(driver.responses)

    def load(self, responses: list[tuple[int, bool, bool]]) -> None:
        for status, navigation, main_frame in responses:
            frame = self.main_frame if main_frame else object()
            self.handlers["response"](FakeResponse(status, FakeRequest(frame, navigation)))
        self.handlers["framenavigated"](self.main_frame)

    async def wait_for_event(
        self, event: str, predicate: Callable[[object], bool], **_options: object
    ) -> None:
        assert event == "framenavigated"
        assert predicate(self.main_frame)
        if not self.context.driver.reloaded:
            raise PlaywrightTimeoutError("no navigation")
        self.load(self.context.driver.reloaded)

    async def wait_for_load_state(self, state: str, **_options: object) -> None:
        assert state == "networkidle"

    async def content(self) -> str:
        return "<html>保研通知</html>"

    async def evaluate(self, _expression: str) -> str:
        return "HeadlessChrome/1.0"

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        self.closed = True


class FakeDownload:
    def __init__(self, url: str, body: bytes) -> None:
        self.url = url
        self.status = 200
        self.headers = {"content-type": "application/pdf"}
        self.data = body
        self.disposed = False

    async def body(self) -> bytes:
        return self.data

    async def dispose(self) -> None:
        self.disposed = True


class FakeDownloads:
    def __init__(self, context: FakeContext) -> None:
        self.context = context
        self.responses: list[FakeDownload] = []

    async def get(self, url: str, *, headers: dict[str, str], **_options: object) -> FakeDownload:
        response = FakeDownload(
            url, f"%PDF context {self.context.number}: {headers['Referer']}".encode()
        )
        self.responses.append(response)
        return response


class FakeContext:
    def __init__(self, driver: FakeBrowser, number: int) -> None:
        self.driver = driver
        self.number = number
        self.request = FakeDownloads(self)
        self.pages: list[FakePage] = []
        self.closed = False

    async def route(self, _pattern: str, _handler: object) -> None:
        pass

    def on(self, _event: str, _handler: object) -> None:
        pass

    async def new_page(self) -> FakePage:
        page = FakePage(self)
        self.pages.append(page)
        return page

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        self.closed = True


class FakeBrowser:
    def __init__(self) -> None:
        self.running = False
        self.contexts: list[FakeContext] = []
        self.started: asyncio.Queue[FakePage] = asyncio.Queue()
        self.block_pages = False
        self.destination: str | None = None
        self.responses = [(200, True, True)]
        self.reloaded: list[tuple[int, bool, bool]] = []

    async def launch(self, **_options: object) -> Self:
        self.running = True
        return self

    async def new_page(self) -> FakePage:
        return FakePage(FakeContext(self, 0))

    async def new_context(self, **_options: object) -> FakeContext:
        context = FakeContext(self, len(self.contexts) + 1)
        self.contexts.append(context)
        return context

    async def close(self) -> None:
        self.running = False


class FakePlaywright:
    def __init__(self, browser: FakeBrowser) -> None:
        self.chromium = browser

    async def start(self) -> Self:
        return self

    async def stop(self) -> None:
        pass


@pytest.fixture
def driver(monkeypatch: pytest.MonkeyPatch) -> FakeBrowser:
    browser = FakeBrowser()
    monkeypatch.setattr("crawler.crawl.browser.async_playwright", lambda: FakePlaywright(browser))
    return browser


def test_page_visits_and_http_requests_wait_for_each_other(driver: FakeBrowser) -> None:
    driver.block_pages = True
    clock = FakeClock()
    http_started = asyncio.Event()
    finish_http = asyncio.Event()
    request_times: list[float] = []

    async def handle(_request: httpx.Request) -> httpx.Response:
        request_times.append(clock.now)
        http_started.set()
        await finish_http.wait()
        return httpx.Response(200)

    async def main() -> None:
        async with (
            Fetcher(httpx.MockTransport(handle), clock.clock, clock.sleep) as fetcher,
            Browser(fetcher) as browser,
            browser.session(SOURCE) as session,
        ):
            first_http = asyncio.create_task(fetcher.get("https://a/first"))
            await http_started.wait()
            visit = asyncio.create_task(session.get("https://a/list"))
            await asyncio.sleep(0)
            assert driver.started.empty()
            clock.now = 2
            finish_http.set()
            await first_http
            page = await driver.started.get()
            assert clock.now == 2 + INTERVAL
            second_http = asyncio.create_task(fetcher.get("https://a/second"))
            await asyncio.sleep(0)
            assert request_times == [0]
            clock.now = 10
            page.ready.set()
            await visit
            await second_http
            assert page.closed
            assert request_times == [0, 10 + INTERVAL]

    run(main)


def test_page_limit_is_shared_by_rounds(driver: FakeBrowser) -> None:
    driver.block_pages = True

    async def main() -> None:
        async with (
            Fetcher() as fetcher,
            Browser(fetcher) as browser,
            browser.session(SOURCE) as first,
            browser.session(SOURCE.model_copy(update={"id": 8, "url": "https://b/list"})) as second,
        ):
            tasks = [
                asyncio.create_task(first.get("https://a/list")),
                asyncio.create_task(second.get("https://b/list")),
                asyncio.create_task(first.get("https://c/list")),
            ]
            first_page = await driver.started.get()
            second_page = await driver.started.get()
            await asyncio.sleep(0)
            assert sum(len(context.pages) for context in driver.contexts) == 2
            first_page.ready.set()
            third_page = await driver.started.get()
            assert first_page.closed
            second_page.ready.set()
            third_page.ready.set()
            await asyncio.gather(*tasks)
            assert all(page.closed for context in driver.contexts for page in context.pages)

    run(main)


def test_each_round_opens_reuses_and_closes_its_context(driver: FakeBrowser) -> None:
    clock = FakeClock()

    async def main() -> None:
        async with (
            Fetcher(clock=clock.clock, sleep=clock.sleep) as fetcher,
            Browser(fetcher) as browser,
        ):
            assert driver.running
            async with browser.session(SOURCE.model_copy(update={"browser": False})):
                assert driver.contexts == []
            async with browser.session(SOURCE) as session:
                assert len(driver.contexts) == 1
                await session.get("https://a/list")
                await session.get("https://a/notice")
                assert len(driver.contexts[0].pages) == 2
                assert not driver.contexts[0].closed
            assert driver.contexts[0].closed
            async with browser.session(SOURCE):
                assert len(driver.contexts) == 2
            assert driver.contexts[1].closed
        assert not driver.running

    run(main)


def test_downloads_use_the_rounds_context_request_client(driver: FakeBrowser) -> None:
    clock = FakeClock()

    async def main() -> None:
        async with (
            Fetcher(clock=clock.clock, sleep=clock.sleep) as fetcher,
            Browser(fetcher) as browser,
        ):
            for number in (1, 2):
                async with browser.session(SOURCE) as session:
                    await session.get("https://a/notice")
                    attachment = await session.download(
                        "https://a/file.pdf", page_url="https://a/notice", max_size=1000
                    )
                    assert attachment.body == f"%PDF context {number}: https://a/notice".encode()
                    assert attachment.content_type == "application/pdf"
                    assert driver.contexts[number - 1].request.responses[0].disposed

    run(main)


def test_last_main_navigation_response_is_used_without_a_cross_site_permit(
    driver: FakeBrowser,
) -> None:
    driver.destination = "https://b/notice"
    driver.responses = [
        (202, True, True),
        (200, True, True),
        (404, False, True),
        (500, True, False),
    ]

    async def main() -> None:
        async with (
            Fetcher() as fetcher,
            Browser(fetcher) as browser,
            fetcher.permit("https://b/busy"),
            browser.session(SOURCE) as session,
        ):
            response = await session.get("https://a/notice")
            assert response.status == 200
            assert response.url == "https://b/notice"
            assert response.body.decode() == "<html>保研通知</html>"

    run(main)


def test_a_challenge_still_working_when_the_network_goes_idle_is_waited_for(
    driver: FakeBrowser,
) -> None:
    driver.responses = [(412, True, True)]
    driver.reloaded = [(200, True, True)]

    async def main() -> None:
        async with (
            Fetcher() as fetcher,
            Browser(fetcher) as browser,
            browser.session(SOURCE) as session,
        ):
            assert (await session.get("https://a/list")).status == 200

    run(main)


@pytest.mark.parametrize(
    ("status", "reloads", "failure"),
    [(202, True, "unreachable"), (412, True, "unreachable"), (412, False, "timeout")],
)
def test_unresolved_challenges_fail(
    driver: FakeBrowser, status: int, reloads: bool, failure: str
) -> None:
    driver.responses = [(status, True, True)]
    driver.reloaded = driver.responses if reloads else []

    async def main() -> None:
        async with (
            Fetcher() as fetcher,
            Browser(fetcher) as browser,
            browser.session(SOURCE) as session,
        ):
            with pytest.raises(FetchError) as caught:
                await session.get("https://a/list")
            assert caught.value.failure == failure
            assert driver.contexts[0].pages[0].closed

    run(main)


def test_a_browser_round_opens_wechat_articles_by_plain_requests(driver: FakeBrowser) -> None:
    clock = FakeClock()

    async def handle(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="plain")

    async def main() -> None:
        async with (
            Fetcher(httpx.MockTransport(handle), clock.clock, clock.sleep) as fetcher,
            Browser(fetcher) as browser,
            browser.session(SOURCE) as session,
        ):
            article = await session.get("https://mp.weixin.qq.com/s/example")
            notice = await session.get("https://a/notice")
            assert article.body == b"plain"
            assert notice.body == "<html>保研通知</html>".encode()
            assert [page.url for page in driver.contexts[0].pages] == ["https://a/notice"]

    run(main)


def test_plain_downloads_name_the_page_the_attachment_is_linked_from() -> None:
    clock = FakeClock()

    def serve(request: httpx.Request) -> httpx.Response:
        if request.headers.get("referer") == "http://a/notice.htm":
            return httpx.Response(200, content=b"%PDF-1.7")
        return httpx.Response(200, content="<html>请输入验证码下载附件</html>".encode())

    async def main() -> None:
        async with Fetcher(httpx.MockTransport(serve), clock.clock, clock.sleep) as fetcher:
            attachment = await PageSession(fetcher, None).download(
                "http://a/file.pdf", page_url="http://a/notice.htm", max_size=1000
            )
            assert attachment.body == b"%PDF-1.7"

    run(main)
