"""REC line crops of one Field go to the Gateway 16 per request by default. Batching changes the
number of requests only: every line keeps its own result, in its own position, exactly as when it
is sent alone; a 17th line starts a second request; a short answer is an error, never a shift."""
import asyncio

import pytest

from app.core.config import Settings
from app.integrations.batch_gateway import BatchGateway
from app.integrations.model_gateway import GatewayError


class FakeGateway:
    def __init__(self, drop=False):
        self.calls, self.drop = [], drop

    async def send(self, request):
        images = [part[1] for _, part in request["files"]]
        self.calls.append(len(images))
        items = [{"rec_text": f"text-of-{name}", "rec_score": 0.5 + len(name) / 100} for name in images]
        if self.drop:
            items = items[:-1]
        return {"data": {"count": len(items), "results": items}, "meta": {"duration_ms": 10 * len(images)}}


def rec_request(lines):
    return {"url": "https://gateway.example/rec", "params": {"model": "m"}, "headers": {"X-Request-ID": "r"},
            "files": [("images", (f"line-{i}.png", f"line-{i}", "image/png")) for i in range(lines)]}


def run(batch, lines, gateway):
    return asyncio.run(BatchGateway(batch).send(gateway, rec_request(lines)))


def test_default_is_sixteen_and_old_environment_cannot_exceed_it(monkeypatch):
    assert Settings(_env_file=None).ocr_gateway_batch_size == 16
    monkeypatch.setenv("OCR_GATEWAY_BATCH_SIZE", "30")
    assert Settings(_env_file=None).ocr_gateway_batch_size == 16
    monkeypatch.setenv("OCR_GATEWAY_BATCH_SIZE", "1")
    assert Settings(_env_file=None).ocr_gateway_batch_size == 1  # the previous behaviour stays available


@pytest.mark.parametrize("lines, requests", [(1, [1]), (4, [4]), (16, [16]), (17, [16, 1]), (40, [16, 16, 8])])
def test_batched_results_equal_one_line_per_request(lines, requests):
    single, batched = FakeGateway(), FakeGateway()
    one = run(1, lines, single)
    many = run(16, lines, batched)
    assert single.calls == [1] * lines and batched.calls == requests
    assert many["data"]["results"] == one["data"]["results"]  # same values, same order
    assert [r["rec_text"] for r in many["data"]["results"]] == [f"text-of-line-{i}" for i in range(lines)]
    assert many["meta"]["duration_ms"] == one["meta"]["duration_ms"] == 10 * lines  # summed, never averaged


def test_a_short_batch_answer_fails_instead_of_shifting_lines():
    with pytest.raises(GatewayError) as error:
        run(16, 5, FakeGateway(drop=True))
    assert error.value.code == "INVALID_OCR_RESPONSE"
