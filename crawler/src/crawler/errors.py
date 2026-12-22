from crawler.crawl.contract import Failure


class StepError(Exception):
    """A step that couldn't do its part, in the terms of the crawl records (docs/api.md §6)."""

    def __init__(self, failure: Failure, detail: str | None = None) -> None:
        super().__init__(failure if detail is None else f"{failure}: {detail}")
        self.failure: Failure = failure
        self.detail = detail
