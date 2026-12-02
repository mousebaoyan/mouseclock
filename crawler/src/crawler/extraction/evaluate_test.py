import asyncio
import json
from collections.abc import Callable
from datetime import UTC, datetime
from itertools import count
from pathlib import Path

import httpx
import pytest
from pydantic import JsonValue, TypeAdapter

from crawler.crawl.contract import Contacts, Evidence, ExtractedProgram, ExtractionContext
from crawler.crawl.fetch import Fetcher
from crawler.extraction.chat import MODEL, Chat, Completion
from crawler.extraction.chat_test import completion as answer
from crawler.extraction.evaluate import Answer, Calls, Options, Replay, cost_credits, evaluate
from crawler.extraction.extract import TRIES, RoundSelection
from crawler.extraction.metrics import Evaluation, pair_programs
from crawler.extraction.numbered import SelectedFields
from crawler.extraction.pages import Page, read_page, save_page
from crawler.extraction.schema import Extraction, LabelProgram, Notice
from crawler.parse.indexing import NoticeIndex


def sources(path: Path) -> Path:
    result = path / "sources.csv"
    result.write_text("school,college\nExample University,Computer Science\n", encoding="utf-8")
    return result


def completion(content: str) -> dict[str, JsonValue]:
    return answer(content, input_tokens=12, output_tokens=7, cached_tokens=0)


def notice() -> Notice:
    return Notice.model_validate(
        {
            "url": "https://example.edu.cn/notice/1",
            "title": "2026 summer camp",
            "school": "Example University",
            "published_on": "2026-05-01",
            "programs": [
                {
                    "college": "Computer Science",
                    "cohort": 2027,
                    "kind": "summer_camp",
                    "role": "call",
                    "fields": {
                        "apply": {"end": {"date": "2026-06-30", "time": "24:00"}},
                    },
                }
            ],
        }
    )


def extraction() -> Extraction:
    return Extraction.model_validate_json(
        json.dumps(
            {
                "programs": [
                    {
                        "college": "Computer Science",
                        "cohort": 2027,
                        "kind": "summer_camp",
                        "role": "call",
                        "name": "Summer camp",
                        "fields": {
                            "apply": {
                                "value": {"end": {"date": "2026-06-30", "time": "24:00"}},
                                "confidence": 0.9,
                                "evidence": [{"quote": "Deadline: June 30, 24:00."}],
                            },
                            "apply_url": None,
                            "event": None,
                            "degrees": None,
                        },
                    }
                ],
            }
        ),
        strict=True,
    )


def selected_extraction() -> RoundSelection:
    fields = dict.fromkeys(SelectedFields.model_fields)
    fields["apply"] = {
        "value": {"start": None, "end": {"date_id": "D1", "edge": "first"}, "rolling": None},
        "evidence": ["S1"],
        "confidence": 0.9,
    }
    return RoundSelection.model_validate(
        {
            "programs": [
                {
                    "college_id": 1,
                    "program_id": None,
                    "unresolved_dates": [],
                    "cohort": 2027,
                    "kind": "summer_camp",
                    "role": "call",
                    "name": "Summer camp",
                    "fields": fields,
                }
            ]
        }
    )


def test_missing_deadline_and_false_positive_are_not_rewarded_for_absence() -> None:
    metric = Evaluation()
    item = notice()
    metric.add(item, Extraction(programs=[]), "")
    negative = item.model_copy(update={"programs": []})
    metric.add(negative, extraction(), "Deadline: June 30, 24:00.")
    result = metric.metrics["apply.end"]
    assert (result.correct, result.expected, result.predicted, result.missing, result.extra) == (
        0,
        1,
        1,
        1,
        1,
    )
    assert metric.exact_notices == 0


def test_reordered_projects_are_matched_once_each() -> None:
    first = notice().programs[0]
    second = LabelProgram.model_validate(
        {
            **first.model_dump(mode="json"),
            "college": "Mathematics",
            "fields": {"apply": {"end": {"date": "2026-07-10"}}},
        }
    )
    pairs = pair_programs([first, second], [second, first])
    assert len(pairs) == 2
    assert all(expected == actual for expected, actual in pairs)
    pairs = pair_programs([first, second], [first])
    assert sum(actual is None for _, actual in pairs) == 1


def test_metadata_mismatch_does_not_turn_a_correct_deadline_into_missing_and_extra() -> None:
    prediction = extraction()
    prediction.programs[0].college = "Different college name"
    evaluation = Evaluation()
    evaluation.add(notice(), prediction, "Deadline: June 30, 24:00.")
    assert evaluation.metrics["college"].wrong == 1
    deadline = evaluation.metrics["apply.end"]
    assert (deadline.correct, deadline.missing, deadline.extra) == (1, 0, 0)


def test_partial_match_does_not_take_another_projects_exact_match() -> None:
    first = notice().programs[0]
    second = first.model_copy(update={"college": "Mathematics"})
    changed = first.model_copy(update={"cohort": 2028})
    assert pair_programs([first, second], [second, changed]) == [(first, changed), (second, second)]


def test_evidence_only_ignores_whitespace() -> None:
    metric = Evaluation()
    metric.add(notice(), extraction(), "Deadline:\n June 30,  24:00.")
    assert (metric.quotes, metric.missing_quotes) == (1, 0)
    metric.add(notice(), extraction(), "Deadline: June 30; 24:00.")
    assert (metric.quotes, metric.missing_quotes) == (2, 1)
    prediction = extraction()
    prediction.programs[0].fields.contacts = Contacts(
        value=["apply@example.edu.cn"],
        confidence=0.9,
        evidence=[Evidence(quote="Invented contact sentence")],
    )
    metric.add(notice(), prediction, "Deadline: June 30, 24:00.")
    assert (metric.quotes, metric.missing_quotes) == (4, 2)


def labelled(tmp_path: Path) -> Options:
    item = notice()
    dataset = tmp_path / "labels.json"
    dataset.write_bytes(TypeAdapter(list[Notice]).dump_json([item]))
    save_page(
        Page(
            url=item.url,
            final_url=item.url,
            text="报名截止6月30日24时。",
            fetched_at=datetime(2026, 5, 1, tzinfo=UTC),
        ),
        tmp_path / "pages.json",
    )
    return Options(
        dataset=dataset,
        output=tmp_path,
        sources=sources(tmp_path),
        reuse_only=False,
        prepare_only=False,
    )


def answering(
    monkeypatch: pytest.MonkeyPatch, respond: Callable[[httpx.Request], httpx.Response]
) -> None:
    def local_llm(key: str, concurrency: int) -> Chat:
        return Chat(key, httpx.MockTransport(respond), concurrency)

    monkeypatch.setenv("LLM_API_KEY", "local-test-credential")
    monkeypatch.setattr("crawler.extraction.evaluate.Chat", local_llm)


def offline(_: httpx.Request) -> httpx.Response:
    pytest.fail("the network was asked")


def summary(tmp_path: Path) -> dict[str, JsonValue]:
    return json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))["experiments"][MODEL]


def test_an_unusable_answer_is_asked_again_and_replayed_in_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    answers = [completion("{}"), completion(selected_extraction().model_dump_json())]
    requests: list[JsonValue] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        return httpx.Response(200, json=answers[len(requests) - 1])

    answering(monkeypatch, respond)
    options = labelled(tmp_path)
    assert asyncio.run(evaluate(options)) == 0
    assert len(requests) == 2
    assert requests[0] == requests[1]
    online = summary(tmp_path)
    assert (online["calls"], online["input_tokens"], online["exact_notices"]) == (2, 24, 1)

    answering(monkeypatch, offline)
    replay = options.model_copy(update={"reuse_only": True})
    assert asyncio.run(evaluate(replay)) == 0
    assert summary(tmp_path) == online


def test_answers_unusable_every_time_replay_into_a_result_after_a_resolver_fix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    def respond(_: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        content = selected_extraction().model_dump_json().replace("D1", "D999")
        return httpx.Response(200, json=completion(content))

    answering(monkeypatch, respond)
    options = labelled(tmp_path)
    assert asyncio.run(evaluate(options)) == 1
    assert calls == TRIES
    assert asyncio.run(evaluate(options)) == 1
    assert calls == TRIES
    from crawler.extraction.extract import resolve_programs as original_resolve

    def fixed_resolve(
        selection: RoundSelection, index: NoticeIndex, context: ExtractionContext
    ) -> list[ExtractedProgram]:
        return original_resolve(
            RoundSelection.model_validate_json(selection.model_dump_json().replace("D999", "D1")),
            index,
            context,
        )

    monkeypatch.setattr("crawler.extraction.extract.resolve_programs", fixed_resolve)
    assert asyncio.run(evaluate(options)) == 0
    assert calls == TRIES
    assert summary(tmp_path)["exact_notices"] == 1


@pytest.mark.parametrize("asked", ["url", "model"])
def test_an_answer_is_replayed_only_to_the_endpoint_and_model_it_came_from(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, asked: str
) -> None:
    answering(
        monkeypatch,
        lambda _: httpx.Response(200, json=completion(selected_extraction().model_dump_json())),
    )
    options = labelled(tmp_path)
    assert asyncio.run(evaluate(options)) == 0
    path = tmp_path / "answers.jsonl"
    answer = Answer.model_validate_json(path.read_text(encoding="utf-8"))
    if asked == "url":
        answer.url = "https://elsewhere.example/v1/chat/completions"
    else:
        answer.request["model"] = "another-model"
    path.write_text(answer.model_dump_json() + "\n", encoding="utf-8")
    answering(monkeypatch, offline)
    replay = options.model_copy(update={"reuse_only": True})
    with pytest.raises(ValueError, match="response_cache_missing"):
        asyncio.run(evaluate(replay))


def test_notices_sending_the_same_request_each_replay_their_own_answers(tmp_path: Path) -> None:
    path = tmp_path / "answers.jsonl"
    request: dict[str, JsonValue] = {"messages": []}

    async def ask(calls: Calls, order: str) -> list[str]:
        notices = {name: Replay(calls, name) for name in "ab"}
        return [(await notices[name].generate(request)).output_text() for name in order]

    async def run() -> None:
        texts = iter(["a1", "b1", "a2"])
        online = httpx.MockTransport(lambda _: httpx.Response(200, json=completion(next(texts))))
        async with Chat("local-test", online) as chat:
            assert await ask(Calls(chat, path, reuse_only=False), "aba") == ["a1", "b1", "a2"]
        async with Chat("local-test", httpx.MockTransport(offline)) as chat:
            assert await ask(Calls(chat, path, reuse_only=True), "baa") == ["b1", "a1", "a2"]

    asyncio.run(run())


def test_a_call_without_an_answer_is_not_kept_and_not_taken_as_free(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    def respond(_: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return (
            httpx.Response(400)
            if calls == 1
            else httpx.Response(200, json=completion(selected_extraction().model_dump_json()))
        )

    answering(monkeypatch, respond)
    # Each call takes 30 seconds.
    monkeypatch.setattr("crawler.extraction.evaluate.perf_counter", count(0.0, 30.0).__next__)
    options = labelled(tmp_path)
    assert asyncio.run(evaluate(options)) == 1
    assert not (tmp_path / "answers.jsonl").exists()
    failed = summary(tmp_path)
    assert (failed["calls"], failed["unknown_cost_calls"], failed["mean_seconds"]) == (1, 1, 30)
    assert failed["estimated_total_credits"] is None
    assert asyncio.run(evaluate(options)) == 0
    assert calls == 2


def test_cache_cannot_be_used_for_another_url(tmp_path: Path) -> None:
    path = tmp_path / "page.json"
    save_page(
        Page(
            url="https://example.edu.cn/1",
            final_url="https://example.edu.cn/1",
            text="text",
            fetched_at=datetime(2026, 5, 1, tzinfo=UTC),
        ),
        path,
    )

    async def run() -> None:
        async with Fetcher(httpx.MockTransport(lambda _: httpx.Response(500))) as fetcher:
            with pytest.raises(ValueError, match="page_cache_missing"):
                await read_page("https://example.edu.cn/2", path, fetcher, reuse_only=True)

    asyncio.run(run())


def test_fixed_denominator_separates_wrong_missing_and_extra() -> None:
    from crawler.extraction.metrics import Metric

    metric = Metric()
    metric.add("a", "a")
    metric.add("b", "wrong")
    metric.add("c", None)
    metric.add(None, "extra")
    report = metric.report()
    assert report["expected"] == 3
    assert report["accuracy"] == 1 / 3
    assert (report["correct"], report["wrong"], report["missing"], report["extra"]) == (1, 1, 1, 1)


def test_page_reader_honors_declared_gbk_encoding(tmp_path: Path) -> None:
    async def run() -> Page:
        body = '<meta charset="gbk"><div class="v_news_content">自编通知正文。</div>'.encode("gbk")
        async with Fetcher(
            httpx.MockTransport(lambda _: httpx.Response(200, content=body))
        ) as fetcher:
            return await read_page(
                "https://example.edu.cn/gbk", tmp_path / "pages.json", fetcher, reuse_only=False
            )

    assert asyncio.run(run()).text.strip() == "自编通知正文。"


def test_unknown_usage_is_not_free_and_cached_input_uses_the_platform_rate() -> None:
    response = Completion.model_validate(completion("{}"))
    assert cost_credits(response) == (12 * 600 + 7 * 2400) / 1e6
    assert cost_credits(response, off_peak=True) == (12 * 600 + 7 * 2400) / 2e6
    response.usage.prompt_tokens_details = None
    assert cost_credits(response) is None
