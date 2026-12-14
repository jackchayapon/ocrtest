"""The Thai tokenization cache returns exactly what newmm returns, and stays within its budget."""
from pythainlp.tokenize import word_tokenize

from app.services import metrics_service
from app.services.metrics_service import _WordCache, tokenize_words
from app.services.word_lexicon import thai_lexicon

TEXTS = ["ใบสำคัญจ่ายเงิน เลขที่ 123/2567", "นายสมชาย ใจดี", "กรุงเทพมหานคร 10200", "abc  def", "ก" * 50]


def direct(text):
    text = metrics_service.normalize_text(text)
    return [w for w in word_tokenize(text, engine="newmm", custom_dict=thai_lexicon()) if w.strip()]


def test_cached_tokenization_equals_tokenizing_again():
    for _ in range(3):  # misses, then hits
        for text in TEXTS:
            assert tokenize_words(text) == direct(text)


def test_callers_cannot_change_the_cached_tokens():
    first = tokenize_words(TEXTS[0])
    first.append("x")
    assert tokenize_words(TEXTS[0]) == direct(TEXTS[0])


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
