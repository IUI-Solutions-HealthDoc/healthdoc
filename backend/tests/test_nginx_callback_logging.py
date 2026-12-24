"""Origin evidence must survive container replacement without logging secrets."""

import gzip
import os
import subprocess
import time
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]


def test_forwarded_claims_and_receipt_ids_are_recorded_without_bodies_or_queries():
    config = (ROOT / "infra/nginx/nginx.conf").read_text()
    log_format = config.split("log_format main", 1)[1].split(";", 1)[0]
    for field in ("$healthdoc_cf_ip_claim", "$healthdoc_xff_claim", "$sent_http_x_healthdoc_receipt_id"):
        assert field in log_format
    assert "map $http_cf_connecting_ip $healthdoc_cf_ip_claim" in config
    assert "map $http_x_forwarded_for $healthdoc_xff_claim" in config
    for forbidden in ("$request_body", "$http_authorization", "$args", "$http_referer", '"$request"'):
        assert forbidden not in log_format
    assert "access_log /var/log/healthdoc/access-$healthdoc_log_day.log main;" in config
    assert "access_log /var/log/nginx/access.log main;" in config
    assert "root /usr/share/nginx/html;" in config


def test_both_deployments_mount_a_named_log_volume_and_enable_callback_receipts():
    for filename in ("docker-compose.yml", "docker-compose.prod.yml"):
        compose = yaml.safe_load((ROOT / "infra" / filename).read_text())
        assert "nginx-logs" in compose["volumes"]
        mounts = compose["services"]["nginx"]["volumes"]
        assert "nginx-logs:/var/log/healthdoc" in mounts
        assert any("/docker-entrypoint.d/10-persistent-logs.sh:ro" in mount for mount in mounts)
        assert "ABDM_CALLBACK_EVIDENCE_ENABLED" in compose["services"]["backend"]["environment"]


def _run_upkeep(tmp_path: Path, days: str | None) -> tuple[Path, str]:
    """The real script against a throwaway folder, with nginx's user stubbed out."""
    logs, bin_dir = tmp_path / "logs", tmp_path / "bin"
    logs.mkdir()
    bin_dir.mkdir()
    for name, code in (("chown", 0), ("sleep", 1)):  # a failing sleep ends the hourly loop
        (bin_dir / name).write_text(f"#!/bin/sh\nexit {code}\n")
        (bin_dir / name).chmod(0o755)
    for name, age in FILES.items():
        (logs / name).write_text("line\n")
        when = time.time() - age * 86400 - 60
        os.utime(logs / name, (when, when))
    script = tmp_path / "upkeep.sh"
    script.write_text((ROOT / "infra/nginx/10-persistent-logs.sh").read_text()
                      .replace("/var/log/healthdoc", str(logs)))
    env = {"PATH": f"{bin_dir}:{os.environ['PATH']}"} | ({"WEB_LOG_RETENTION_DAYS": days} if days else {})
    done = subprocess.run(["sh", str(script)], env=env, capture_output=True, text=True, check=True, timeout=30)
    return logs, done.stderr


FILES = {
    "access-2026-12-24.log": 0, "access-2026-12-20.log": 4, "access-2026-06-01.log": 200,
    "access-2025-12-01.log": 400, "access-2025-11-01.log.gz": 420, "notes.log": 900,
}


@pytest.mark.parametrize("days", [None, "7", "one year"])
def test_web_logs_are_kept_for_a_year_and_a_wrong_setting_cannot_shorten_that(tmp_path, days):
    logs, errors = _run_upkeep(tmp_path, days)
    assert {f.name for f in logs.iterdir()} == {
        "access-2026-12-24.log", "access-2026-12-20.log.gz", "access-2026-06-01.log.gz", "notes.log",
    }
    packed = logs / "access-2026-06-01.log.gz"
    assert gzip.decompress(packed.read_bytes()) == b"line\n"
    # The date decides when it goes, so packing must not make the file look new.
    assert time.time() - packed.stat().st_mtime > 199 * 86400
    assert packed.stat().st_mode & 0o777 == 0o600
    assert ("WEB_LOG_RETENTION_DAYS" in errors) is (days is not None)


def test_a_longer_or_shorter_period_from_180_days_up_is_used(tmp_path):
    logs, errors = _run_upkeep(tmp_path, "180")
    assert {f.name for f in logs.iterdir()} == {"access-2026-12-24.log", "access-2026-12-20.log.gz", "notes.log"}
    assert errors == ""


def test_the_log_folder_is_private_and_the_script_can_run():
    hook = ROOT / "infra/nginx/10-persistent-logs.sh"
    assert hook.stat().st_mode & 0o111
    assert 'chmod 0700 "$dir"' in hook.read_text()


@pytest.mark.parametrize("filename", ["docker-compose.prod.yml", "docker-compose.control-room.yml"])
def test_no_service_can_fill_the_disk_with_its_own_output(filename):
    compose = yaml.safe_load((ROOT / "infra" / filename).read_text())
    running = {n: s for n, s in compose["services"].items() if s.get("restart") == "unless-stopped"}
    assert "nginx" in running and "nginx-logs" in compose["volumes"]
    assert {n for n, s in running.items() if not s.get("logging", {}).get("options", {}).get("max-size")} == set()
    assert "nginx-logs:/var/log/healthdoc" in running["nginx"]["volumes"]
