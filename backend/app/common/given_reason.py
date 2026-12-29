"""A reason kept for audit has to say something.

"xyz", "aaaaaaaaaa" and "asdf" were accepted as the reason for skipping a safety
check, correcting a meal record and marking a pregnancy high risk (QA, 24-28 Dec
2026). A length check can't tell: this asks for words. It can't judge whether a
reason is true, only that somebody reading it later has something to read.

Only for reasons kept to explain a decision (skipped, corrected, overridden,
stopped, cancelled). What a patient is admitted for is a clinical note: "RTA" or
"?PE" there must never keep someone out of a bed.
"""

from __future__ import annotations

import re
from typing import Annotated

from pydantic import AfterValidator, BeforeValidator

MESSAGE = "Use real words, so that others can understand the reason."

_TOKEN = re.compile(r"[\u0900-\u097F]+|[^\W_]+(?:['\u2019][^\W\d_]+)?")
_CONSONANT_RUN = re.compile(r"[bcdfghjklmnpqrstvwxz]{5,}")
_REPEATED = re.compile(r"(.)\1\1")
_ROWS = ("qwertyuiop", "asdfghjkl", "zxcvbnm", "abcdefghijklmnopqrstuvwxyz")
#: Said on their own at the bedside or the desk, and understood by the next reader.
_SHORT_FORMS = frozenset(
    "abg aki bmw bp ccu ckd cssd ct cva dama dka dor dvt ecg ed er gi hb hdu hiv icu ipd iv lama lscs mi "
    "mrsa mri mtp nabh nbm nicu npo opd ot pcm picu pih ppe pph ppi prn pvt rta sob tb tia usg uti ward who".split()
)
#: Too short to count as words by themselves, but they make "No bed" and "Set up" clear.
_SMALL_WORDS = frozenset("as at by do go he in is it my no of off on or to too up us we".split())


def _readable(word: str) -> bool:
    lower = word.lower()
    if lower in _SHORT_FORMS:
        return True
    if not lower.isascii():
        return len(lower) >= 2 and len(set(lower)) >= 2
    if len(lower) < 3 or len(set(lower)) < 2 or not any(v in lower for v in "aeiouy"):
        return False
    if _REPEATED.search(lower) or _CONSONANT_RUN.search(lower):
        return False
    return not any(lower in row or lower in row[::-1] for row in _ROWS)


def given_reason(text: str) -> str:
    """The reason without surrounding spaces, or ValueError when it says nothing."""
    clean = text.strip()
    tokens = _TOKEN.findall(clean)
    words = [token for token in tokens if _readable(token)]
    if not (
        len(words) >= 2
        or any(len(word) >= 4 or word.lower() in _SHORT_FORMS or not word.isascii() for word in words)
        or (words and any(token.isdigit() or token.lower() in _SMALL_WORDS for token in tokens))
    ):
        raise ValueError(MESSAGE)
    return clean


def _blank_is_none(value: object) -> object:
    return None if isinstance(value, str) and not value.strip() else value


GivenReason = Annotated[str, AfterValidator(given_reason)]
OptionalReason = Annotated[
    str | None,
    BeforeValidator(_blank_is_none),
    AfterValidator(lambda value: None if value is None else given_reason(value)),
]
