"""Save before saying "saved".

FastAPI closes a `yield` dependency after the reply has gone out, and
`get_db()` commits when it is closed. So every write used to answer 201 first
and reach the database a moment later. A screen that re-read its list straight
after the reply sometimes got the old one: a bed "added" was missing until the
page was reloaded (QA, 26 Dec 2026). Worse, a commit that then failed had
already been reported as a success.

Tariffs worked round it with `Depends(get_db, scope="function")`. That is per
route, easy to forget, and gives the request a second session next to the one
the sign-in check already holds. This does it once for every route: when the
reply is about to start, the request's open sessions are committed, and if that
fails the caller gets an error in place of the success.

It has to be the innermost middleware: the ones outside it buffer the reply.
"""
from __future__ import annotations

import logging

from fastapi import Request
from sqlalchemy.exc import DBAPIError
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.common.db import request_sessions
from app.common.db_errors import refusal_response

log = logging.getLogger("healthdoc.db")


class CommitBeforeReplyMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        sessions: list = []
        token = request_sessions.set(sessions)
        refused = False

        async def send_after_commit(message: Message) -> None:
            nonlocal refused
            if refused:
                return  # the rest of a reply that is no longer true
            if message["type"] == "http.response.start" and sessions:
                try:
                    for session in sessions:
                        await session.commit()
                except Exception as exc:
                    refused = True
                    for session in sessions:
                        await session.rollback()
                    await _refuse(scope, receive, send, exc)
                    return
            await send(message)

        try:
            await self.app(scope, receive, send_after_commit)
        finally:
            request_sessions.reset(token)


async def _refuse(scope: Scope, receive: Receive, send: Send, exc: Exception) -> None:
    reply = refusal_response(Request(scope), exc) if isinstance(exc, DBAPIError) else None
    if reply is None:
        log.error("the change was not saved: %s %s", scope.get("method"), scope.get("path"), exc_info=exc)
        reply = JSONResponse(
            {"detail": {"code": "not_saved", "message": "The change was not saved. Please try again."}},
            status_code=500,
        )
    await reply(scope, receive, send)
