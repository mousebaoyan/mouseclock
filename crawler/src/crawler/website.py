"""The website's side of the crawl (docs/api.md §6). What to crawl comes from it and everything
found goes back to it; the crawler keeps nothing of its own between rounds."""

import asyncio
from collections.abc import Awaitable, Callable
from typing import Self

import httpx
from pydantic import BaseModel

from crawler.contract import (
    Error,
    Extraction,
    ExtractionTask,
    FailedExtraction,
    Listing,
    ListingResult,
    ProbeReport,
    Run,
    Screening,
    Snapshot,
    SnapshotResult,
    Work,
)

TIMEOUT = httpx.Timeout(60.0, connect=10.0)
# Seconds before asking again when the website isn't reached or breaks off, or its proxy answers for
# it while it restarts. At times its line drops some connections whole, for hours; every step may be
# done again (docs/api.md §6).
RETRY_WAITS = (1, 3, 10, 30)


class RefusedError(httpx.HTTPStatusError):
    """The website turned down what was sent, saying why (docs/api.md §1). Where one notice's
    data is turned down, only that notice fails; elsewhere it is an HTTP error like any other."""


class Website:
    def __init__(
        self,
        url: str,
        token: str,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._client = httpx.AsyncClient(
            base_url=f"{url.rstrip('/')}/api/v1/crawler",
            headers={"Authorization": f"Bearer {token}"},
            timeout=TIMEOUT,
            transport=transport,
        )
        self._sleep = sleep

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self._client.aclose()

    async def work(self) -> Work:
        return Work.model_validate_json(await self._call("GET", "/work"))

    async def listing(self, source_id: int, listing: Listing) -> ListingResult:
        body = await self._call("POST", f"/sources/{source_id}/listing", listing)
        return ListingResult.model_validate_json(body)

    async def screening(self, source_id: int, screening: Screening) -> None:
        await self._call("POST", f"/sources/{source_id}/screening", screening)

    async def snapshot(self, notice_id: int, snapshot: Snapshot) -> SnapshotResult:
        body = await self._call("POST", f"/notices/{notice_id}/snapshot", snapshot)
        return SnapshotResult.model_validate_json(body)

    async def attachment(self, snapshot_id: int, position: int, data: bytes) -> None:
        request = self._client.build_request(
            "PUT",
            f"/snapshots/{snapshot_id}/attachments/{position}",
            content=data,
            headers={"Content-Type": "application/octet-stream"},
        )
        (await self._send(request)).raise_for_status()

    async def file(self, snapshot_id: int, position: int) -> bytes | None:
        """An attachment's file; None when the website has none."""
        response = await self._send(
            self._client.build_request("GET", f"/snapshots/{snapshot_id}/attachments/{position}")
        )
        if response.status_code == 404:
            return None
        response.raise_for_status()
        return response.content

    async def next_extraction(self) -> ExtractionTask | None:
        body = await self._call("POST", "/extractions")
        return ExtractionTask.model_validate_json(body) if body else None

    async def extraction(self, task_id: int, outcome: Extraction | FailedExtraction) -> None:
        await self._call("PUT", f"/extractions/{task_id}", outcome)

    async def removed(self, notice_id: int) -> None:
        await self._call("POST", f"/notices/{notice_id}/removed")

    async def run(self, run: Run) -> None:
        await self._call("POST", "/runs", run)

    async def probe(self, probe_id: int, report: ProbeReport) -> None:
        await self._call("POST", f"/probes/{probe_id}", report)

    async def _call(self, method: str, path: str, body: BaseModel | None = None) -> bytes:
        # Values the crawler doesn't have are left out rather than sent as null (development §1).
        json = None if body is None else body.model_dump(mode="json", exclude_none=True)
        response = await self._send(self._client.build_request(method, path, json=json))
        # It checks more than the contract's types say, as that an application window has a time.
        if response.status_code == 400:
            message = Error.model_validate_json(response.content).error.message
            raise RefusedError(message, request=response.request, response=response)
        response.raise_for_status()
        return response.content

    async def _send(self, request: httpx.Request) -> httpx.Response:
        for wait in RETRY_WAITS:
            try:
                response = await self._client.send(request)
            except httpx.NetworkError, httpx.TimeoutException, httpx.RemoteProtocolError:
                pass
            else:
                if response.status_code not in (502, 503):
                    return response
            await self._sleep(wait)
        return await self._client.send(request)
