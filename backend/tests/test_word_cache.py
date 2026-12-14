"""The Thai tokenization cache returns exactly what newmm returns, stays within its budget, and
lives only as long as one request."""
from pythainlp.tokenize import word_tokenize

from app.services import metrics_service
from app.services.metrics_service import _THAI_WORDS, _WordCache, request_word_cache, tokenize_words
from app.services.word_lexicon import thai_lexicon

TEXTS = ["ใบสำคัญจ่ายเงิน เลขที่ 123/2567", "นายสมชาย ใจดี", "กรุงเทพมหานคร 10200", "abc  def", "ก" * 50]


def direct(text):
    text = metrics_service.normalize_text(text)
    return [w for w in word_tokenize(text, engine="newmm", custom_dict=thai_lexicon()) if w.strip()]


def test_cached_tokenization_equals_tokenizing_again():
    for text in TEXTS:  # no request: no cache
        assert tokenize_words(text) == direct(text)
    with request_word_cache():
        for _ in range(3):  # misses, then hits
            for text in TEXTS:
                assert tokenize_words(text) == direct(text)
        assert _THAI_WORDS.get().items


def test_callers_cannot_change_the_cached_tokens():
    with request_word_cache():
        first = tokenize_words(TEXTS[0])
        first.append("x")
        assert tokenize_words(TEXTS[0]) == direct(TEXTS[0])


def test_each_request_has_its_own_cache_and_nothing_is_kept_after_it(client):
    def probe():
        tokenize_words(TEXTS[0])
        cache = _THAI_WORDS.get()
        return {"cache": id(cache), "held": list(cache.items) if cache else None}

    client.app.add_api_route("/api/_test/word-cache", probe)
    first, second = (client.get("/api/_test/word-cache").json() for _ in range(2))
    assert first["held"] == second["held"] == [metrics_service.normalize_text(TEXTS[0])]  # used inside a request
    assert first["cache"] != second["cache"]  # a fresh cache per request
    assert _THAI_WORDS.get() is None  # nothing outside a request


def test_cache_is_bounded_by_characters():
    cache = _WordCache(800)
    for i in range(200):
        text = f"ข้อความ {i} " * 3
        assert cache.words(text) == direct(text)
        assert cache.held <= cache.budget
    assert sum(map(len, cache.items)) == cache.held


def test_long_text_is_tokenized_but_not_held():
    cache = _WordCache(800)
    text = "ภาษาไทย " * 20  # longer than budget / 8
    assert cache.words(text) == direct(text)
    assert not cache.items
