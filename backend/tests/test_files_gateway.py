"""The one public way to stored files passes signed downloads and nothing else."""
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
RAILWAY = ROOT / "deploy/railway"
TEMPLATE = (RAILWAY / "files/files.conf.template").read_text()
CONFIG = re.sub(r"(?m)^\s*#.*$", "", TEMPLATE)
STORAGE = re.search(r"location ~ (\S+) \{(.+?)\n    \}", CONFIG, re.S)


def test_only_one_location_reaches_the_storage_server():
    assert CONFIG.count("proxy_pass ") == 1
    assert "proxy_pass " in STORAGE[2]
    assert re.search(r"location / \{\s*return 404;\s*\}", CONFIG)


@pytest.mark.parametrize("path, passed", [
    ("/hd-files/a/b.pdf", True), ("/hd-reports/r.pdf", True),
    ("/hd-files", False), ("/hd-files/", False), ("/", False),
    ("/minio/admin/v3/info", False), ("/hd-files-old/a", False), ("/x/hd-files/a", False),
])
def test_only_a_file_inside_the_two_buckets_is_passed(path, passed):
    pattern = STORAGE[1].replace("${MINIO_BUCKET_FILES}", "hd-files").replace("${MINIO_BUCKET_REPORTS}", "hd-reports")
    assert bool(re.search(pattern, path)) is passed


def test_a_request_must_be_a_signed_get():
    rules = STORAGE[2].split("proxy_pass ", 1)[0]
    assert "if ($request_method != GET) { return 405; }" in rules
    assert "if ($healthdoc_signed = 0) { return 403; }" in rules
    [signed] = re.findall(r'"~(\S+)" 1;', CONFIG)
    assert re.search(signed, "X-Amz-Date=1&X-Amz-Signature=" + "a1" * 32)
    for unsigned in ("", "X-Amz-Signature=", "list-type=2", "note=X-Amz-Signature=ab"):
        assert not re.search(signed, unsigned)


def test_nothing_else_the_caller_sends_reaches_storage():
    assert "proxy_pass_request_headers off;" in STORAGE[2]
    assert "proxy_pass_request_body off;" in STORAGE[2]
    sent = dict(re.findall(r"proxy_set_header (\S+)\s+(\S+);", STORAGE[2]))
    assert sent == {"Host": "$http_host", "Content-Length": '""', "Connection": '""',
                    "Range": "$http_range", "If-Range": "$http_if_range"}


def test_a_signed_link_is_not_written_to_a_log():
    [log_format] = re.findall(r"log_format files (.+?);", CONFIG, re.S)
    assert not re.search(r"\$(request|request_uri|args|query_string|http_referer)\b", log_format)
    assert re.findall(r"access_log (.+?);", CONFIG) == ["/dev/stdout files", "off"]
    assert re.findall(r"error_log (.+?);", CONFIG) == ["/dev/stderr crit"]


def test_the_hosting_guide_gives_storage_no_public_address():
    rows = {row.split("|")[1].strip(" `"): row for row in (RAILWAY / "README.md").read_text().splitlines()
            if row.startswith("| `")}
    assert rows["minio"].rstrip(" |").endswith("**no**")
    variables = (RAILWAY / "variables.example.env").read_text()
    assert "MINIO_PUBLIC_ENDPOINT=${{files.RAILWAY_PUBLIC_DOMAIN}}" in variables
    assert "minio.RAILWAY_PUBLIC_DOMAIN" not in variables
