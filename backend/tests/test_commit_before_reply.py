"""A reply that says "saved" goes out after the save (QA, 26 Dec 2026).

Bed TEST-01 was added, the screen said so, and the list it read straight
afterwards did not have it: FastAPI closes get_db(), which commits, once the
reply is sent. These drive the real middleware and get_db() and record the
order of the commit and the first byte of the reply.
"""
import asyncio

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy.exc import IntegrityError

from app.common import db as db_module
from app.common.commit_first import CommitBeforeReplyMiddleware
from app.common.db import get_db
from app.common.envelope import EnvelopeMiddleware

pytestmark = pytest.mark.asyncio


class _Session:
    def __init__(self, log, fail=None):
        self.log, self.fail = log, fail

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        self.log.append("closed")

    async def commit(self):
        if self.fail is not None:
            fail, self.fail = self.fail, None
            raise fail
        self.log.append("commit")

    async def rollback(self):
        self.log.append("rollback")


async def _call(monkeypatch, path, *, fail=None):
    log: list = []
    monkeypatch.setattr(db_module, "SessionLocal", lambda: _Session(log, fail))
    app = FastAPI()
    app.add_middleware(CommitBeforeReplyMiddleware)
    app.add_middleware(EnvelopeMiddleware)

    @app.post("/ok", status_code=201)
    async def ok(db=Depends(get_db)):
        log.append("handler")
        return {"ok": True}

    @app.post("/refused")
    async def refused(db=Depends(get_db)):
        raise HTTPException(409, {"code": "taken", "message": "Taken"})

    @app.post("/stream")
    async def stream(db=Depends(get_db)):
        async def rows():
            log.append("row")
            yield b"a"

        return StreamingResponse(rows(), media_type="text/csv")

    body = b""

    async def send(message):
        nonlocal body
        if message["type"] == "http.response.start":
            log.append(message["status"])
        else:
            body += message.get("body", b"")

    requests = iter([{"type": "http.request", "body": b"", "more_body": False}])

    async def receive():
        if (message := next(requests, None)) is not None:
            return message
        await asyncio.Event().wait()  # the client stays connected

    await app(
        {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "path": path,
         "raw_path": path.encode(), "query_string": b"", "headers": [], "scheme": "http",
         "server": ("test", 80), "client": ("test", 1), "root_path": ""},
        receive, send,
    )
    return log, body


async def test_the_change_is_committed_before_the_reply_starts(monkeypatch):
    log, _ = await _call(monkeypatch, "/ok")
    assert log[:3] == ["handler", "commit", 201]


async def test_a_refused_request_commits_nothing(monkeypatch):
    log, body = await _call(monkeypatch, "/refused")
    assert log == ["rollback", "closed", 409]
    assert b"taken" in body


async def test_a_change_that_cannot_be_saved_is_not_reported_as_saved(monkeypatch):
    log, body = await _call(monkeypatch, "/ok", fail=RuntimeError("connection lost"))
    assert 201 not in log and 500 in log
    assert "commit" not in log[: log.index(500)]
    assert b"not_saved" in body and b"connection lost" not in body


async def test_a_refusal_by_the_database_at_commit_is_a_4xx(monkeypatch):
    class _Driver(Exception):
        sqlstate = "23505"

    log, body = await _call(monkeypatch, "/ok", fail=IntegrityError("INSERT", {}, _Driver("duplicate row of Asha")))
    assert 409 in log and 201 not in log
    assert b"already_exists" in body and b"Asha" not in body


async def test_a_streamed_reply_still_streams(monkeypatch):
    log, body = await _call(monkeypatch, "/stream")
    assert log[:3] == ["commit", 200, "row"]
    assert body == b"a"


async def test_the_real_app_has_it_innermost():
    from app.main import app

    assert app.user_middleware[-1].cls is CommitBeforeReplyMiddleware
