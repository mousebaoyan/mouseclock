import asyncio

import httpx
import pytest

from crawler.website import RETRY_WAITS, Website


def send(*answers: httpx.Response | httpx.TransportError) -> tuple[int, list[float]]:
    """Uploads an attachment, the website answering so; how often it was asked, and the waits."""
    asked = 0
    waits: list[float] = []

    def handle(request: httpx.Request) -> httpx.Response:
        nonlocal asked
        assert request.content == b"file"
        asked += 1
        answer = answers[min(asked, len(answers)) - 1]
        if isinstance(answer, httpx.TransportError):
            raise answer
        return answer

    async def wait(seconds: float) -> None:
        waits.append(seconds)

    async def main() -> None:
        async with Website("http://site", "token", httpx.MockTransport(handle), wait) as website:
            await website.attachment(5, 0, b"file")

    asyncio.run(main())
    return asked, waits


def test_what_the_line_drops_is_sent_again() -> None:
    dropped = [
        httpx.ConnectTimeout(""),
        httpx.RemoteProtocolError("Server disconnected without sending a response."),
        httpx.Response(502),
    ]
    assert send(*dropped, httpx.Response(204)) == (4, [1, 3, 10])


def test_a_website_that_stays_away_is_given_up_on_and_a_refusal_is_not_asked_again() -> None:
    with pytest.raises(httpx.ConnectTimeout):
        send(httpx.ConnectTimeout(""))
    with pytest.raises(httpx.HTTPStatusError):
        send(httpx.Response(502))
    with pytest.raises(httpx.HTTPStatusError):
        send(httpx.Response(409), *[httpx.Response(204)] * len(RETRY_WAITS))
