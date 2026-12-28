"""Answer a request the database refused with a 4xx, not a raw 500.

Schemas and services are the first line: they name the field and say what is
allowed. This is the last one. PostgreSQL still refuses a value nobody checked
(an unknown code, an id that does not exist, a duplicate), and that refusal is
about the request, not the server. Without a handler it left as a bare
"Internal Server Error" (WASA pre-check, 23 Dec 2026).

The response never carries the driver's message: it quotes the row, which can
hold patient data, and names tables and constraints. Those go to the log.
"""
from __future__ import annotations

import logging
import re

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy.exc import DBAPIError

log = logging.getLogger("healthdoc.db")

#: SQLSTATE -> (status, code, message). Class 22 is matched by prefix below.
#: 23502 (NOT NULL) is absent on purpose: schemas already require what a client
#: must send, so an empty column is our own bug and should stay a visible 500.
_REFUSALS: dict[str, tuple[int, str, str]] = {
    "23505": (409, "already_exists", "A record with these details already exists."),
    "23503": (422, "unknown_reference", "A linked record in this request does not exist."),
    "23514": (422, "value_not_allowed", "A value in this request is not allowed."),
    "23P01": (409, "conflicting_record", "This overlaps with an existing record."),
}
_BAD_VALUE = (422, "value_not_allowed", "A value in this request is not in the right format.")


def _sqlstate(exc: DBAPIError) -> str | None:
    return getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)


def _field(exc: DBAPIError) -> str | None:
    """The column a CHECK names. Older migrations repeat the `ck_<table>_` prefix."""
    cause = getattr(exc.orig, "__cause__", None)
    table, constraint = getattr(cause, "table_name", None), getattr(cause, "constraint_name", None)
    if not table or not constraint:
        return None
    match = re.fullmatch(rf"(?:ck_{re.escape(table)}_)+(\w+)", constraint)
    return match.group(1) if match else None


def refusal_response(request: Request, exc: DBAPIError) -> JSONResponse | None:
    """The 4xx for this refusal; None when it is our fault, not the request's."""
    state = _sqlstate(exc) or ""
    refusal = _REFUSALS.get(state) or (_BAD_VALUE if state.startswith("22") else None)
    if refusal is None:
        return None
    status, code, message = refusal
    cause = getattr(exc.orig, "__cause__", None)
    # A warning with the constraint: each of these is a check the schema or the
    # service should have made, and the log is how the next one is found.
    log.warning(
        "database refused %s %s: sqlstate=%s table=%s constraint=%s",
        request.method,
        getattr(request.scope.get("route"), "path", request.url.path),
        state,
        getattr(cause, "table_name", None),
        getattr(cause, "constraint_name", None),
    )
    detail = {"code": code, "message": message}
    if state == "23514" and (field := _field(exc)):
        detail["field"] = field
    return JSONResponse({"detail": detail}, status_code=status)


async def _refused_by_database(request: Request, exc: DBAPIError) -> JSONResponse:
    response = refusal_response(request, exc)
    if response is None:
        raise exc
    return response


def install(app: FastAPI) -> None:
    app.add_exception_handler(DBAPIError, _refused_by_database)
