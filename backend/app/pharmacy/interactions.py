
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.inventory.models import DrugInteraction

OVERRIDE_REASON_MIN_CHARS = 20


class DrugInteractionConflict(Exception):
    def __init__(self, interaction: DrugInteraction) -> None:
        self.interaction = interaction
        self.absolute = interaction.is_absolute
        super().__init__(
            f"{interaction.ingredient_code_a} + {interaction.ingredient_code_b} "
            f"({interaction.severity}): {interaction.description}"
        )


async def find_interaction(
    db: AsyncSession, code_a: str, code_b: str
) -> DrugInteraction | None:
    if code_a == code_b:
        return None
    lo, hi = sorted((code_a, code_b))
    row = await db.execute(
        select(DrugInteraction).where(
            DrugInteraction.ingredient_code_a == lo,
            DrugInteraction.ingredient_code_b == hi,
            DrugInteraction.is_active.is_(True),
        )
    )
    return row.scalars().first()


async def check_against_existing(
    db: AsyncSession,
    *,
    new_ingredient_code: str | None,
    existing_ingredient_codes: list[str],
    override_reason: str | None = None,
) -> DrugInteraction | None:
    """Evaluate all drug pairs before returning so an absolute (contraindicated)
    or un-overridden interaction later in the list is never masked by an
    earlier overridden moderate interaction."""
    if new_ingredient_code is None:
        return None

    overridden_match: DrugInteraction | None = None
    unoverridden_non_absolute: DrugInteraction | None = None
    has_valid_override = (
        override_reason is not None and len(override_reason.strip()) >= OVERRIDE_REASON_MIN_CHARS
    )

    for existing_code in existing_ingredient_codes:
        interaction = await find_interaction(db, new_ingredient_code, existing_code)
        if interaction is None:
            continue

        if interaction.is_absolute:
            raise DrugInteractionConflict(interaction)

        if not has_valid_override:
            if unoverridden_non_absolute is None:
                unoverridden_non_absolute = interaction
        elif overridden_match is None:
            overridden_match = interaction

    if unoverridden_non_absolute is not None:
        raise DrugInteractionConflict(unoverridden_non_absolute)

    return overridden_match
