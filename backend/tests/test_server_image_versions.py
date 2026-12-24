"""The web server and the sign-in server run one pinned version everywhere."""
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
FILES = [*(ROOT / "infra").glob("docker-compose*.yml"), *(ROOT / "deploy/railway").glob("*/Dockerfile")]
THEME = ROOT / "infra/keycloak/themes/healthdoc/login"


@pytest.mark.parametrize("image, used_at_least", [("nginx", 4), ("quay.io/keycloak/keycloak", 3)])
def test_one_exact_version_is_used_everywhere(image, used_at_least):
    found = [
        tag for file in FILES
        for tag in re.findall(rf"(?m)^(?:\s*image:|FROM) {re.escape(image)}:(\S+)", file.read_text())
    ]
    versions = {re.sub(r"^\$\{\w+:-(.+)\}$", r"\1", tag) for tag in found}
    assert len(found) >= used_at_least
    assert len(versions) == 1, versions
    assert re.match(r"\d+\.\d+\.\d+", versions.pop()), "a loose tag changes without a review"


def test_changing_a_password_signs_out_other_devices_unless_unticked():
    macro = (THEME / "password-commons.ftl").read_text()
    assert re.search(r'name="logout-sessions"[^>]*\bvalue=true\b', macro)
