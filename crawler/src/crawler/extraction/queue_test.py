import asyncio
import json
from typing import Any

import httpx

from crawler.crawl.contract import (
    ExtractedProgram,
    ExtractionContext,
    ExtractionTask,
    ReadAttachment,
    Usage,
)
from crawler.crawl.website import Website
from crawler.extraction.chat import Chat
from crawler.extraction.chat_test import completion
from crawler.extraction.extract import Extract, NoticeText
from crawler.extraction.numbered import SelectedFields
from crawler.extraction.queue import Checking, extract_notice
from crawler.parse.indexing import Hyperlink

TASK = ExtractionTask(
    id=3,
    snapshot_id=5,
    title="夏令营通知",
    html='<div><p>报名截止6月30日24点。</p><p><a href="http://a/apply">报名系统</a></p></div>',
    attachments=[
        ReadAttachment(
            name="日程.png",
            url="http://a/日程.png",
            content_type="image/png",
            text="日程",
            read_from_pictures=True,
        )
    ],
    context=ExtractionContext.model_validate(
        {
            "published_on": "2026-06-01",
            "colleges": [{"id": 12, "name": "计算机学院"}],
            "programs": [],
        }
    ),
)


def answer() -> str:
    fields = dict.fromkeys(SelectedFields.model_fields)
    fields["apply"] = {
        "value": {"start": None, "end": {"date_id": "D1", "edge": "first"}, "rolling": None},
        "evidence": ["S1"],
        "confidence": 0.95,
    }
    program: dict[str, object] = {
        "college_id": 12,
        "program_id": None,
        "cohort": 2027,
        "kind": "summer_camp",
        "role": "call",
        "name": "夏令营",
        "fields": fields,
        "unresolved_dates": [],
    }
    return json.dumps({"programs": [program]})


async def check(
    _title: str,
    notice: NoticeText,
    _context: ExtractionContext,
    programs: list[ExtractedProgram],
    file: Any,
    usage: list[Usage],
) -> list[ExtractedProgram]:
    assert notice.text == "报名截止6月30日24点。\n报名系统"
    assert notice.hyperlinks == (Hyperlink(14, 18, "http://a/apply"),)
    assert await file(0) == b"png"
    assert await file(1) is None
    usage.append(Usage(model="second", input_tokens=20, output_tokens=2))
    return [program.model_copy(update={"checked": ["new"]}) for program in programs]


def run(check: Checking, refused: bool = False) -> list[dict[str, Any]]:
    """What the website gets of the task, which it refuses at first when `refused`."""
    outcomes: list[dict[str, Any]] = []

    def website(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/api/v1/crawler")
        if path == "/snapshots/5/attachments/0":
            return httpx.Response(200, content=b"png")
        if path.startswith("/snapshots/"):
            error = {"code": "not_found", "message": "附件不存在"}
            return httpx.Response(404, json={"error": error})
        assert (request.method, path) == ("PUT", "/extractions/3")
        outcomes.append(json.loads(request.content))
        if refused and len(outcomes) == 1:
            error = {"code": "invalid_request", "message": "招收类型有重复"}
            return httpx.Response(400, json={"error": error})
        return httpx.Response(204)

    async def main() -> None:
        model = httpx.MockTransport(
            lambda _: httpx.Response(200, json=completion(answer(), input_tokens=200))
        )
        async with (
            Chat("local-test", model) as llm,
            Website("http://site", "token", httpx.MockTransport(website)) as client,
        ):
            await extract_notice(TASK, client, Extract(llm), check)

    asyncio.run(main())
    return outcomes


def test_a_snapshot_is_read_extracted_checked_and_its_programs_sent() -> None:
    [outcome] = run(check)
    [program] = outcome["programs"]
    assert program["fields"]["apply"]["value"] == {"end": {"date": "2026-06-30", "time": "24:00"}}
    assert program["checked"] == ["new"]
    assert [(u["model"], u["input_tokens"]) for u in outcome["usage"]] == [
        ("deepseek-flash", 200),
        ("second", 20),
    ]


def test_what_fails_or_is_refused_is_reported_with_its_cost() -> None:
    async def buggy(*_: object) -> list[ExtractedProgram]:
        raise KeyError("bug")

    [outcome] = run(buggy)
    assert outcome["error"] == "程序出错: KeyError"
    assert len(outcome["usage"]) == 1

    [_, outcome] = run(check, refused=True)
    assert outcome["error"] == "网站拒收: 招收类型有重复"
    assert len(outcome["usage"]) == 2
