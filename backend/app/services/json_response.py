"""Encode complete large saved results without a second whole-body JSON copy."""
import json
import zlib

from fastapi.encoders import jsonable_encoder
from starlette.responses import StreamingResponse

from app.core.native_memory import release_native_memory

CHUNK = 16 * 1024  # characters per encoded text slice (at most 64 KiB of UTF-8)
SEND = 64 * 1024


class Deferred:
    """A JSON value that is built only while the response is encoded (V3.2).

    A response may hold several large values (the detailed view of each pipeline run). Built
    up front, all of them are alive at once. A Deferred value is built, encoded and dropped one
    at a time; its encoded bytes are kept zlib-compressed until they are sent. The bytes sent
    are exactly the bytes json.JSONEncoder writes for the built value in the same position.
    """
    __slots__ = ("build", "blob", "size")

    def __init__(self, build):
        self.build, self.blob, self.size = build, None, None


def response_encoder():
    """The one JSON encoding of every bounded response."""
    return json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"), default=jsonable_encoder)


class Rows:
    """A JSON array written item by item: each item of ``items`` is built, encoded and dropped
    before the next one. ``items`` is iterated once per encoding and has to be re-iterable unless
    it is part of a Deferred value, which is encoded once."""
    __slots__ = ("items",)

    def __init__(self, items):
        self.items = items


def _deferred_containers(value, found):
    """Add to ``found`` the id of every dict/list/tuple in ``value`` that holds a Deferred or Rows
    value at any depth, in one pass over ``value``; return whether ``value`` holds one. Rows are
    not iterated (their items are made while encoding)."""
    if isinstance(value, (Deferred, Rows)):
        return True
    if isinstance(value, dict):
        items = value.values()
    elif isinstance(value, (list, tuple)):
        items = value
    else:
        return False
    held = False
    for item in items:
        held = _deferred_containers(item, found) or held
    if held:
        found.add(id(value))
    return held


def _pieces(value, encoder, found=None):
    """Text chunks and Deferred values of ``value`` in encoding order. Containers that hold no
    Deferred value (and every leaf) are encoded by ``encoder`` itself; the containers walked here
    are written the way json.JSONEncoder writes them with separators (",", ":").

    ``found`` (see _deferred_containers) is computed once for the whole value, so a deep value is
    scanned once rather than once per level."""
    if found is None:
        found = set()
        _deferred_containers(value, found)
    if isinstance(value, Deferred):
        yield value
    elif isinstance(value, Rows):
        yield from _row_pieces(value, encoder)
    elif id(value) not in found:
        yield from encoder.iterencode(value)
    elif isinstance(value, dict):
        yield "{"
        for index, (key, item) in enumerate(value.items()):
            if not isinstance(key, str):
                raise TypeError("A response holding a Deferred value needs string keys on its path")
            yield ("," if index else "") + encoder.encode(key) + ":"
            yield from _pieces(item, encoder, found)
        yield "}"
    else:
        yield "["
        for index, item in enumerate(value):
            if index:
                yield ","
            yield from _pieces(item, encoder, found)
        yield "]"


def _row_pieces(rows, encoder):
    text, pending, separator = [], 0, "["
    for item in rows.items:
        found = set()
        if _deferred_containers(item, found):
            yield "".join(text) + separator
            text, pending = [], 0
            yield from _pieces(item, encoder, found)
        else:
            piece = separator + encoder.encode(item)
            text.append(piece)
            pending += len(piece)
            if pending >= CHUNK:
                yield "".join(text)
                text, pending = [], 0
        separator = ","
    yield "".join(text) + ("[]" if separator == "[" else "]")


def _encode_deferred(deferred, encoder):
    """Build, encode and compress one Deferred value; nothing of the built value is kept.
    A Deferred value inside it is built in turn, after the text before it is written."""
    compressor, parts, text, pending = zlib.compressobj(1), [], [], 0
    size = 0

    def flush():
        # The encoder yields one short string per token; compress ~64 KiB at a time, not per token.
        nonlocal pending, size
        data = "".join(text).encode("utf-8")
        text.clear()
        pending = 0
        size += len(data)
        out = compressor.compress(data)
        if out:
            parts.append(out)

    def write(value):
        nonlocal pending, size
        for piece in _pieces(value, encoder):
            if isinstance(piece, Deferred) and piece.blob is not None:  # encoded earlier
                flush()
                for data in _inflate(piece.blob):
                    size += len(data)
                    out = compressor.compress(data)
                    if out:
                        parts.append(out)
                continue
            if isinstance(piece, Deferred):
                built, piece.build = piece.build(), None
                write(built)
                del built
                continue
            text.append(piece)
            pending += len(piece)
            if pending >= CHUNK:
                flush()

    built, deferred.build = deferred.build(), None
    write(built)
    del built
    flush()
    parts.append(compressor.flush())
    deferred.blob, deferred.size = b"".join(parts), size


def _inflate(blob):
    stream = zlib.decompressobj()
    data = stream.decompress(blob, SEND)
    while data:
        yield data
        data = stream.decompress(stream.unconsumed_tail, SEND)
    if not stream.eof:
        raise ValueError("Incomplete compressed response part")


def bounded_json_response(value):
    encoder = response_encoder()

    def encoded():
        for piece in _pieces(value, encoder):
            if isinstance(piece, Deferred):
                yield from _inflate(piece.blob)
                continue
            for start in range(0, len(piece), CHUNK):
                yield piece[start:start + CHUNK].encode("utf-8")

    # Validate/count before sending HTTP200. A Deferred value is built here, one at a time, and
    # kept compressed; everything else is encoded twice (CPU) rather than kept as one body.
    size = 0
    for piece in _pieces(value, encoder):
        if isinstance(piece, Deferred):
            if piece.blob is None:
                _encode_deferred(piece, encoder)
            size += piece.size
        else:
            size += len(piece.encode("utf-8"))

    async def stream():
        if size >= 512 * 1024:
            release_native_memory()
        buffer = bytearray()
        for chunk in encoded():
            if len(buffer) + len(chunk) > SEND:
                yield bytes(buffer)
                buffer.clear()
            buffer.extend(chunk)
        if buffer:
            yield bytes(buffer)

    return OwnedJSONResponse(stream(), size)


class OwnedJSONResponse(StreamingResponse):
    def __init__(self, content, size):
        super().__init__(content, media_type="application/json", headers={"Content-Length": str(size)})

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.body_iterator.aclose()
