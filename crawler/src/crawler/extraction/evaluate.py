import argparse
import asyncio
import csv
import json
import os
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from statistics import mean
from time import perf_counter
from typing import Annotated

from pydantic import BaseModel, Field, JsonValue, TypeAdapter, ValidationError

from crawler.crawl.contract import ExtractionContext
from crawler.crawl.fetch import Fetcher, FetchError
from crawler.crawl.rounds import NoticePage, StepError
from crawler.extraction.chat import API_URL, MODEL, Chat, Completion
from crawler.extraction.diagnostics import date_coverage
from crawler.extraction.extract import Extract
from crawler.extraction.metrics import Evaluation
from crawler.extraction.pages import Page, PageError, read_page
from crawler.extraction.schema import Extraction, Notice, Program
from crawler.parse.indexing import Document

CONCURRENCY = 3


class Answer(BaseModel):
    notice: str
    url: str
    request: dict[str, JsonValue]
    response: Completion
    elapsed_seconds: float
    observed_at: datetime


def _identity(notice: str, url: str, request: dict[str, JsonValue]) -> str:
    return json.dumps([notice, url, request], ensure_ascii=False, sort_keys=True)


class Calls:
    """A run's calls to the model, the answers kept in a file by the notice and the request they
    answered: two notices can send the same request, a notice posted in two columns."""

    def __init__(self, llm: Chat, path: Path, *, reuse_only: bool) -> None:
        self.llm = llm
        self.path = path
        self.reuse_only = reuse_only
        self.kept: dict[str, list[Answer]] = {}
        if path.exists():
            for line in path.read_text(encoding="utf-8").splitlines():
                answer = Answer.model_validate_json(line)
                key = _identity(answer.notice, answer.url, answer.request)
                self.kept.setdefault(key, []).append(answer)
        self.answers: list[Answer] = []
        # Calls that got no answer may still have cost, and took their time all the same.
        self.unanswered_seconds: list[float] = []


class Replay:
    """One notice's calls: asked the same again, as extraction is after an unusable answer, it
    gives the next answer kept for the notice."""

    def __init__(self, calls: Calls, notice: str) -> None:
        self.calls = calls
        self.notice = notice
        self.asked = Counter[str]()

    async def generate(self, payload: dict[str, JsonValue]) -> Completion:
        calls = self.calls
        request = calls.llm.body(payload)
        key = _identity(self.notice, API_URL, request)
        n = self.asked[key]
        self.asked[key] += 1
        kept = calls.kept.get(key, [])
        if n < len(kept):
            answer = kept[n]
        elif calls.reuse_only:
            raise ValueError("response_cache_missing")
        else:
            observed_at = datetime.now(UTC)
            start = perf_counter()
            try:
                response = await calls.llm.generate(payload)
            except StepError:
                calls.unanswered_seconds.append(perf_counter() - start)
                raise
            answer = Answer(
                notice=self.notice,
                url=API_URL,
                request=request,
                response=response,
                elapsed_seconds=perf_counter() - start,
                observed_at=observed_at,
            )
            with calls.path.open("a", encoding="utf-8", newline="\n") as stream:
                stream.write(answer.model_dump_json() + "\n")
        calls.answers.append(answer)
        return answer.response


class Options(BaseModel):
    dataset: Path
    output: Path
    sources: Path = Path("../data/sources.csv")
    limit: Annotated[int | None, Field(gt=0)] = None
    reuse_only: bool = False
    prepare_only: bool = False
    off_peak: bool = False


def write_json(path: Path, value: JsonValue) -> None:
    path.write_text(
        json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n"
    )


def select_notices(notices: list[Notice], limit: int | None) -> list[Notice]:
    if limit is None or limit >= len(notices):
        return notices
    # Evenly spaced, deterministic pilot; it is not a held-out test set.
    return [notices[i * len(notices) // limit] for i in range(limit)]


def colleges_by_school(path: Path) -> dict[str, list[dict[str, JsonValue]]]:
    with path.open(encoding="utf-8", newline="") as stream:
        names = sorted({(r["school"], r["college"]) for r in csv.DictReader(stream)})
    schools: dict[str, list[dict[str, JsonValue]]] = {}
    for college_id, (school, college) in enumerate(names, 1):
        schools.setdefault(school, []).append({"id": college_id, "name": college})
    return schools


def cost_credits(response: Completion, *, off_peak: bool = False) -> float | None:
    usage = response.usage
    hit = usage.prompt_tokens_details.cached_tokens if usage.prompt_tokens_details else None
    if hit is None:
        return None
    # The platform's credits per million tokens at peak; off-peak is half. The experiment
    # explicitly selects its billing period.
    return (
        ((usage.prompt_tokens - hit) * 600 + hit * 60 + usage.completion_tokens * 2400)
        / 1e6
        * (0.5 if off_peak else 1)
    )


def summarize(
    calls: Calls, failures: list[str], evaluation: Evaluation, off_peak: bool
) -> dict[str, JsonValue]:
    report = evaluation.report()
    usages = [a.response.usage for a in calls.answers]
    hits = [
        u.prompt_tokens_details.cached_tokens if u.prompt_tokens_details else None for u in usages
    ]
    inputs = sum(u.prompt_tokens for u in usages)
    known_hits = sum(n for n in hits if n is not None)
    costs = [cost_credits(a.response, off_peak=off_peak) for a in calls.answers]
    unknown_costs = sum(c is None for c in costs) + len(calls.unanswered_seconds)
    seconds = [a.elapsed_seconds for a in calls.answers] + calls.unanswered_seconds
    report.update(
        {
            "calls": len(seconds),
            "failures": len(failures),
            "failure_types": dict[str, JsonValue](Counter(failures)),
            "known_usage_calls": len(usages),
            "input_tokens": inputs,
            "output_tokens": sum(u.completion_tokens for u in usages),
            "cache_hit_tokens": known_hits,
            "cache_hit_rate": known_hits / inputs
            if inputs and not calls.unanswered_seconds and all(n is not None for n in hits)
            else None,
            "estimated_total_credits": sum(c for c in costs if c is not None)
            if unknown_costs == 0
            else None,
            "known_estimated_credits": sum(c for c in costs if c is not None),
            "unknown_cost_calls": unknown_costs,
            "mean_seconds": mean(seconds) if seconds else None,
        }
    )
    return report


def markdown(report: dict[str, JsonValue]) -> str:
    return (
        "# 编号抽取复验\n\n固定标注分母。失败保留分母。"
        "费用按用量估算。未核对账单。\n\n```json\n"
        + json.dumps(report["experiments"], ensure_ascii=False, indent=2)
        + "\n```\n"
    )


async def evaluate(options: Options) -> int:
    key = os.environ.get("LLM_API_KEY")
    if not options.reuse_only and not options.prepare_only and not key:
        raise ValueError("LLM_API_KEY_missing")
    notices = TypeAdapter(list[Notice]).validate_json(options.dataset.read_bytes())
    if not notices or len({n.url for n in notices}) != len(notices):
        raise ValueError("empty_or_duplicate_dataset")
    selected = select_notices(notices, options.limit)
    schools = colleges_by_school(options.sources)
    options.output.mkdir(parents=True, exist_ok=True)
    pages: dict[str, Page] = {}
    errors: list[JsonValue] = []
    async with Fetcher() as fetcher:
        for notice in selected:
            try:
                pages[notice.url] = await read_page(
                    notice.url,
                    options.output / "pages.json",
                    fetcher,
                    reuse_only=options.reuse_only,
                )
            except FetchError as error:
                errors.append({"url": notice.url, "error": error.failure})
            except (PageError, ValidationError, UnicodeError) as error:
                errors.append(
                    {
                        "url": notice.url,
                        "error": str(error)
                        if isinstance(error, PageError)
                        else type(error).__name__,
                    }
                )
    coverage = (
        date_coverage(
            selected, {u: Document(p.text, hyperlinks=p.hyperlinks) for u, p in pages.items()}
        )
        if not errors
        else None
    )
    write_json(
        options.output / "page-status.json",
        {
            "selected": len(selected),
            "ready": len(pages),
            "failures": errors,
            "date_coverage": coverage,
        },
    )
    print(f"pages_ready={len(pages)}/{len(selected)} failures={len(errors)}", flush=True)
    if options.prepare_only or errors:
        return int(bool(errors))
    evaluation = Evaluation()
    failures: list[str] = []
    done = 0
    # No more notices at a time than the client has calls in flight, so a call's time is its own.
    semaphore = asyncio.Semaphore(CONCURRENCY)
    async with Chat(key or "", concurrency=CONCURRENCY) as chat:
        calls = Calls(chat, options.output / "answers.jsonl", reuse_only=options.reuse_only)

        async def run(notice: Notice) -> None:
            nonlocal done
            context = ExtractionContext.model_validate(
                {
                    "published_on": notice.published_on,
                    "colleges": schools[notice.school],
                    "programs": [],
                }
            )
            page = pages[notice.url]
            prediction: Extraction | None = None
            error: str | None = None
            async with semaphore:
                try:
                    programs = await Extract(Replay(calls, notice.url))(
                        notice.title,
                        NoticePage("", page.text, hyperlinks=page.hyperlinks, attachments=[]),
                        context,
                        [],
                    )
                except StepError as failure:
                    error = failure.detail or failure.failure
                    failures.append(error)
                else:
                    names = {c.id: c.name for c in context.colleges}
                    prediction = Extraction(
                        programs=[
                            Program(
                                college=names[p.college_id],
                                cohort=p.cohort,
                                kind=p.kind,
                                role=p.role,
                                name=p.name,
                                fields=p.fields,
                            )
                            for p in programs
                        ]
                    )
            evaluation.add(notice, prediction, page.text)
            done += 1
            print(f"done={done}/{len(selected)} error={error or 'none'}", flush=True)

        await asyncio.gather(*(run(n) for n in selected))
    report: dict[str, JsonValue] = {
        "dataset": str(options.dataset),
        "urls": [n.url for n in selected],
        "date_coverage": coverage,
        "scope": "First ingestion; colleges from sources.csv; no existing projects or attachments",
        "billing_period": "off_peak" if options.off_peak else "peak",
        "experiments": {MODEL: summarize(calls, failures, evaluation, options.off_peak)},
    }
    write_json(options.output / "report.json", report)
    (options.output / "report.md").write_text(markdown(report), encoding="utf-8", newline="\n")
    return int(bool(failures))


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Evaluate the production numbered extraction scheme."
    )
    parser.add_argument("--dataset", type=Path, default=Path("../data/extraction.json"))
    parser.add_argument("--sources", type=Path, default=Path("../data/sources.csv"))
    parser.add_argument("--output", type=Path, default=Path("extraction-results"))
    parser.add_argument("--limit", type=int)
    parser.add_argument("--reuse-only", action="store_true")
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument(
        "--off-peak", action="store_true", help="Price this run at the platform's off-peak rates"
    )
    raise SystemExit(asyncio.run(evaluate(Options.model_validate(vars(parser.parse_args())))))


if __name__ == "__main__":
    main()
