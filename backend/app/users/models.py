"""facilities + users models — migration 0002. See docs/database-schema.md §3."""
import re
import uuid

from sqlalchemy import (
    Boolean, CheckConstraint, ForeignKey, String, Text, UniqueConstraint, event, text,
)
from datetime import datetime
import zoneinfo
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.common.db import Base
from app.common.models import Timestamps, UUIDPk

#: Same charset as app/patients/service.py and app/emergency/service.py.
#: Three copies of one rule is two too many, but a shared constant would
#: put a models module on the import path of two service modules; the
#: duplication is deliberate and cross-referenced in each comment.
_FACILITY_CODE_RE = re.compile(r"^[A-Za-z0-9_]{1,20}$")


class Facility(Base, UUIDPk, Timestamps):
    __tablename__ = "facilities"

    code: Mapped[str] = mapped_column(String(20), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    name_hi: Mapped[str | None] = mapped_column(Text, nullable=True)
    state_code: Mapped[str] = mapped_column(String(5), nullable=False)
    timezone: Mapped[str] = mapped_column(String(50), nullable=False, server_default="Asia/Kolkata")
    district: Mapped[str | None] = mapped_column(Text)
    #: 0121: block (tehsil) within the district; the control room filters on it.
    block: Mapped[str | None] = mapped_column(Text)
    facility_type: Mapped[str | None] = mapped_column(String(50))
    hfr_facility_id: Mapped[str | None] = mapped_column(String(50))
    #: government | private (0090). Selects ABDM's ABHA consent wording: NHA
    #: tells private entities to remove "government". NULL is not a default;
    #: ABHA creation refuses until it is recorded.
    ownership: Mapped[str | None] = mapped_column(String(20))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    #: 0101: list this facility's free beds and blood stock on the public
    #: /availability page. Off unless the owner turns it on.
    publish_availability: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    #: 0105: list this facility's pharmacy stock on the public
    #: /pharmacy-stock/<facility id> page the counter's QR code opens.
    publish_pharmacy_stock: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    #: 0131: names of the reception counters, in the order shown. Empty, the
    #: default, means that this hospital does not use counters.
    reception_counters: Mapped[list[str]] = mapped_column(
        JSONB, nullable=False, default=list, server_default=text("'[]'")
    )

    __table_args__ = (
        CheckConstraint(
            "ownership IS NULL OR ownership IN ('government', 'private')",
            name="ck_facilities_ownership",
        ),
    )


class User(Base, UUIDPk, Timestamps):
    __tablename__ = "users"

    #: Staff administration is audited. See app/audit/listeners.py for the
    #: mechanism; these two attributes are the whole opt-in.
    #:
    #: Reported as BUG-005: after creating, editing and deactivating staff,
    #: GET /audit/logs?resource_type=users returned zero items. Nothing was
    #: broken — this model had simply never opted in, and audit is opt-out by
    #: default, so the absence was silent.
    #:
    #: Who created an account, who deactivated one, and when, is exactly what
    #: DPDP and NABH ask for, and the first thing an assessor checks after
    #: being told the system has an audit trail. A trail that covers invoices
    #: and encounters but not the accounts that touched them answers the
    #: easier half of the question.
    #:
    #: NB: `Facility` in this same module deliberately does NOT opt in — it has
    #: no facility_id of its own to record, which is why the rollout in
    #: issue #290 is per-model rather than per-module.
    __audit_resource_type__ = "users"
    __audit_facility_id_field__ = "facility_id"

    __table_args__ = (
        UniqueConstraint("facility_id", "employee_id", name="uq_users_facility_id_employee_id"),
    )

    keycloak_sub: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    username: Mapped[str] = mapped_column(String(100), unique=True, nullable=False)
    full_name: Mapped[str] = mapped_column(Text, nullable=False)
    email: Mapped[str | None] = mapped_column(String(255))
    mobile: Mapped[str | None] = mapped_column(String(20))
    designation: Mapped[str | None] = mapped_column(String(100))
    employee_id: Mapped[str | None] = mapped_column(String(30))
    registration_number: Mapped[str | None] = mapped_column(String(50))
    registration_identifier_type: Mapped[str | None] = mapped_column(String(50))
    registration_identifier_system: Mapped[str | None] = mapped_column(String(255))
    qualification: Mapped[str | None] = mapped_column(String(100))
    facility_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("facilities.id", ondelete="RESTRICT"), nullable=False
    )

    department_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("departments.id"), nullable=True
    )
    
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    # department_id is added by migration 0005 (departments module) — B4 adds the
    # mapped column here in the same PR.




@event.listens_for(Facility, "after_insert")
def _create_uhid_sequence_for_facility(mapper, connection, target: Facility) -> None:
    """Create the UHID sequence for this facility+year at insert time so the
    registration endpoint never needs to run DDL inside a request path.

    Postgres only. SEQUENCE is not SQL that SQLite understands, and this hook
    fires on EVERY Facility insert — including the one in tests/conftest.py's
    `seed` fixture, which runs against in-memory SQLite. Without this guard the
    whole queue suite errors at setup with 'near "SEQUENCE": syntax error', in
    tests that have nothing to do with patients or UHIDs. Skipping is correct
    rather than merely convenient: those tests never call generate_uhid(), and
    _next_sequence() creates the sequence on demand if one is ever missing.
    """
    if connection.dialect.name != "postgresql":
        return
    try:
        tz = zoneinfo.ZoneInfo(target.timezone or "Asia/Kolkata")
    except Exception:
        tz = zoneinfo.ZoneInfo("Asia/Kolkata")
    year = datetime.now(tz).year
    raw_code = (target.code or "").lower().replace("-", "_")
    if not raw_code:
        return
    # CREATE SEQUENCE cannot take its name as a bind parameter, so this
    # allowlist is the only thing between facilities.code and SQL injection
    # into a DDL string. `.replace("-", "_")` is a normalisation, NOT a
    # sanitiser: it says nothing about a quote, a semicolon or a newline.
    #
    # app/patients/service.py and app/emergency/service.py both validate the
    # same value against the same charset before interpolating it. This site
    # did not, and it is the one that runs automatically on every facility
    # INSERT — so any future facility-creation endpoint would have inherited
    # the gap without anyone writing a new line of SQL.
    #
    # Raising aborts the insert on purpose: a facility whose code cannot form
    # a safe identifier should not exist, and failing at creation is far
    # cheaper than discovering it when UHID allocation breaks.
    if not _FACILITY_CODE_RE.match(raw_code):
        raise ValueError(f"facilities.code contains invalid characters: {target.code!r}")
    seq_name = f"seq_uhid_{raw_code}_{year}"
    connection.execute(text(f'CREATE SEQUENCE IF NOT EXISTS "{seq_name}"'))
