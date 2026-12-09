"""The LLM, through Chat Completions on the ECNU platform (design §5.2). Its Responses endpoint
takes a JSON schema without holding the answer to it; Chat Completions holds it."""

import asyncio
import json
import logging
import time
from types import TracebackType
from typing import Annotated, Self

import httpx
from pydantic import BaseModel, Field, JsonValue, ValidationError

from crawler.crawl.contract import Usage
from crawler.crawl.rounds import StepError

API_URL = "https://chat.ecnu.edu.cn/open/api/v1/chat/completions"
# DeepSeek V4.1 Flash on the platform; it thinks only when asked to.
MODEL = "ecnu-max"
# Qwen3.8 Flash on the platform, the second model that checks what the first wasn't sure of
# (design §8.3): another family errs elsewhere, it reads pictures too, at a third of the price.
SECOND_MODEL = "ecnu-plus"
TEMPERATURE = 0
MAX_OUTPUT_TOKENS = 8192
TIMEOUT = 180
# The platform lets one key have 3 calls to ecnu-max in flight and 5 to ecnu-plus;
# MODEL_CONCURRENCY lowers it when the key is used elsewhere too.
CONCURRENCY = 2
# The platform's 429s and 5xx come in bursts that pass in seconds to minutes (design §7.3).
RETRY_DELAYS = (10, 30)
logger = logging.getLogger(__name__)
type TokenCount = Annotated[int, Field(strict=True, ge=0)]


class PromptDetails(BaseModel):
    cached_tokens: TokenCount | None = None


class CompletionUsage(BaseModel):
    prompt_tokens: TokenCount
    completion_tokens: TokenCount
    prompt_tokens_details: PromptDetails | None = None


class Message(BaseModel):
    content: str | None = None


class Choice(BaseModel):
    message: Message
    finish_reason: str | None = None


class Completion(BaseModel):
    model: str
    choices: list[Choice]
    # Every answer costs: one without its usage isn't taken as free.
    usage: CompletionUsage

    def spent(self) -> Usage:
        return Usage(
            model=self.model,
            input_tokens=self.usage.prompt_tokens,
            output_tokens=self.usage.completion_tokens,
        )

    @property
    def finished(self) -> bool:
        """One answer the model ended itself, not cut off at the token limit or filtered."""
        return [choice.finish_reason for choice in self.choices] == ["stop"]

    def answer(self) -> str:
        """What the model said, which can be nothing: a photo without words reads as nothing."""
        if not self.finished:
            reasons = ",".join(str(choice.finish_reason) for choice in self.choices)
            raise StepError("error", f"模型调用失败: {reasons or 'no_choice'}")
        return self.choices[0].message.content or ""

    def output_text(self) -> str:
        """An answer that has to say something, such as the JSON an extraction asks for."""
        if not (text := self.answer()):
            raise StepError("error", "模型调用失败: empty_output")
        return text


def make_request(
    instructions: str,
    school: dict[str, JsonValue],
    notice: dict[str, JsonValue],
    schema: dict[str, JsonValue],
    *,
    name: str = "notice_extraction",
) -> dict[str, JsonValue]:
    # Keep shared context ahead of notice data and independent of mapping insertion order.
    return {
        "messages": [
            {"role": "system", "content": instructions},
            {"role": "user", "content": json.dumps(school, ensure_ascii=False, sort_keys=True)},
            {"role": "user", "content": json.dumps(notice, ensure_ascii=False, sort_keys=True)},
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": name, "schema": schema, "strict": True},
        },
        "temperature": TEMPERATURE,
        "max_tokens": MAX_OUTPUT_TOKENS,
    }


class Chat:
    def __init__(
        self,
        key: str,
        transport: httpx.AsyncBaseTransport | None = None,
        concurrency: int = CONCURRENCY,
        model: str = MODEL,
    ) -> None:
        self.client = httpx.AsyncClient(
            headers={"Authorization": f"Bearer {key}"}, timeout=TIMEOUT, transport=transport
        )
        # The platform counts the calls in flight for each model on its own.
        self.slots = asyncio.Semaphore(concurrency)
        self.model = model

    async def __aenter__(self) -> Self:
        await self.client.__aenter__()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        await self.client.__aexit__(exc_type, exc, tb)

    async def generate(self, payload: dict[str, JsonValue]) -> Completion:
        # The slot is kept while waiting to try again, so the key has fewer calls in flight.
        async with self.slots:
            for delay in RETRY_DELAYS:
                response, elapsed = await self._post(payload)
                if response.status_code != 429 and response.status_code < 500:
                    break
                logger.warning(
                    "Model call failed, trying again",
                    extra={"status": response.status_code, "delay": delay},
                )
                await asyncio.sleep(delay)
            else:
                response, elapsed = await self._post(payload)
        if response.status_code != 200:
            raise StepError("error", f"模型调用失败: http_{response.status_code}")
        try:
            result = Completion.model_validate_json(response.content)
        except ValidationError as error:
            raise StepError("error", "模型调用失败: invalid_response") from error
        usage = result.usage
        details = usage.prompt_tokens_details
        logger.info(
            "Model answered",
            extra={
                "model": result.model,
                "finish_reasons": [choice.finish_reason for choice in result.choices],
                "input_tokens": usage.prompt_tokens,
                "output_tokens": usage.completion_tokens,
                "cached_tokens": details.cached_tokens if details else None,
                "elapsed": elapsed,
            },
        )
        return result

    def body(self, payload: dict[str, JsonValue]) -> dict[str, JsonValue]:
        return {**payload, "model": self.model}

    async def _post(self, payload: dict[str, JsonValue]) -> tuple[httpx.Response, float]:
        started = time.monotonic()
        try:
            response = await self.client.post(API_URL, json=self.body(payload))
        except httpx.HTTPError as error:
            raise StepError("error", f"模型调用失败: {type(error).__name__}") from error
        return response, time.monotonic() - started
