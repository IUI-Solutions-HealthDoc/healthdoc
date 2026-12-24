"""A single server on the internet: settings, certificate, downloads, control room."""
import importlib.util
import io
import re
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
EXAMPLE = (ROOT / ".env.production.example").read_text()


def _load(path: str):
    spec = importlib.util.spec_from_file_location(Path(path).stem, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


make_env = _load("deploy/aws/make_env.py")
keep = _load("infra/certificates/keep_certificate.py")
copy_files = _load("deploy/aws/copy_files.py")


class Compose(yaml.SafeLoader):
    """Reads past the tags of Compose (!override) and CloudFormation (!Ref)."""


def _untagged(loader, _tag, node):
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_mapping(node, deep=True) if isinstance(node, yaml.MappingNode) else node.value


Compose.add_multi_constructor("!", _untagged)
FILES = {name: yaml.load((ROOT / f"infra/docker-compose.{name}.yml").read_text(), Compose)  # noqa: S506
         for name in ("prod", "cloud", "control-link")}


def _build(**changes):
    return make_env.build(EXAMPLE, **{"purpose": "audit", "public_host": "audit.example.org",
                                      "files_host": "files-audit.example.org", **changes})


# ---- settings

def test_an_audit_site_has_new_secrets_codes_on_and_no_nha_identity():
    first, second = _build(), _build()
    secrets = [name for name in first if re.search(r"PASSWORD|SECRET$|_KEY$|MINIO_ROOT_USER", name)]
    assert len(secrets) >= 11
    for name in secrets:
        blank = name == "ABDM_CLIENT_SECRET"
        assert blank or (len(first[name]) >= 20 and first[name] != second[name]), name
    assert first["MFA_REQUIRED"] == "true" and first["KEYCLOAK_MFA"] == "on"
    assert {first[name] for name in ("ABDM_CLIENT_ID", "ABDM_CLIENT_SECRET", "ABDM_HFR_FACILITY_ID")} == {""}
    assert first["ABDM_GATEWAY_BASE_URL"] == "https://dev.abdm.gov.in"


def test_no_setting_that_compose_requires_is_missing():
    values = _build()
    for name in ("prod", "cloud"):
        text = (ROOT / f"infra/docker-compose.{name}.yml").read_text()
        for required in set(re.findall(r"\$\{(\w+):\?", text)):
            assert values.get(required), f"docker-compose.{name}.yml needs {required}"


def test_a_generated_password_is_safe_in_a_url_and_on_a_command_line():
    values = _build()
    for name in ("POSTGRES_PASSWORD", "MONGO_ROOT_PASSWORD", "REDIS_PASSWORD", "MINIO_ROOT_USER"):
        assert re.fullmatch(r"[a-z0-9]+", values[name]), name


OLD = {"PII_ENCRYPTION_KEY": "old+pii=", "AADHAAR_HMAC_KEY": "old/hmac=", "AUDIT_SIGNING_KEY": "old-audit=",
       "KEYCLOAK_ADMIN_PASSWORD": "old$admin#1", "ABDM_CLIENT_ID": "SBX_1", "POSTGRES_PASSWORD": "old-db",
       "PUBLIC_HOST": "old.example.org", "ABDM_PUBLIC_KEY_PEM": "-----BEGIN-----\nAA\n-----END-----"}


def test_a_live_site_keeps_the_keys_that_open_its_data_and_nothing_about_the_old_host():
    values = _build(purpose="live", public_host="app.example.org", copied=OLD)
    kept = {name for name in OLD if values[name] == OLD[name]}
    assert kept == set(OLD) - {"POSTGRES_PASSWORD", "PUBLIC_HOST"}
    # Codes at sign-in were off there, and moving must not change that.
    assert values["MFA_REQUIRED"] == "false" and values["KEYCLOAK_MFA"] == "off"
    values = _build(purpose="live", copied=OLD | {"MFA_REQUIRED": "true"})
    assert values["KEYCLOAK_MFA"] == "on"


@pytest.mark.parametrize("lost", make_env.MUST_COPY)
def test_a_live_site_is_refused_without_one_of_those_keys(lost):
    with pytest.raises(ValueError, match=lost):
        _build(purpose="live", copied=OLD | {lost: ""})


def test_an_audit_site_cannot_be_given_another_sites_secrets():
    with pytest.raises(ValueError, match="shares no secret"):
        _build(copied=OLD)


@pytest.mark.parametrize("host", ["https://a.example.org", "Audit.example.org", "audit", "a.example.org/x", "a b.org"])
def test_an_address_that_is_not_a_host_name_is_refused(host):
    with pytest.raises(ValueError, match="host name"):
        _build(public_host=host)


def test_a_new_placeholder_in_the_example_is_not_passed_on_as_a_value():
    with pytest.raises(ValueError, match="NEW_ONE"):
        make_env.build(EXAMPLE + "\nNEW_ONE=replace-with-something\n", purpose="audit",
                       public_host="a.example.org", files_host="b.example.org")


def test_values_that_compose_would_change_are_quoted():
    assert make_env.as_line("A", "x+/=") == "A=x+/="
    assert make_env.as_line("A", "a$b #c") == "A='a$b #c'"
    assert make_env.as_line("A", "one\ntwo words") == "A='one\\ntwo words'"
    with pytest.raises(ValueError):
        make_env.as_line("A", "it's $5")


def test_the_script_runs_by_itself_and_reports_a_mistake_in_one_line():
    command = [sys.executable, "-I", str(ROOT / "deploy/aws/make_env.py"), "--purpose", "live",
               "--public-host", "a.example.org", "--files-host", "b.example.org"]
    done = subprocess.run(command, capture_output=True, text=True, check=False)
    assert done.returncode == 1 and done.stdout == ""
    assert done.stderr.startswith("error: --copy-from lacks") and done.stderr.count("\n") == 1


def test_the_server_script_defines_every_command_it_offers():
    script = (ROOT / "deploy/aws/healthdoc.sh").read_text()
    offered = re.findall(r"(?m)^    [a-z-]+\) (?:shift; )?(\w+)", script)
    assert len(offered) >= 9
    for name in offered:
        assert re.search(rf"(?m)^{name}\(\) [({{]", script), name


# ---- moving the stored files

class Storage:
    """As much of a storage server as the copy uses."""

    def __init__(self, damage=False, **buckets):
        self.buckets, self.damage = buckets, damage

    def list_buckets(self):
        return [SimpleNamespace(name=name) for name in self.buckets]

    def bucket_exists(self, bucket):
        return bucket in self.buckets

    def make_bucket(self, bucket):
        self.buckets[bucket] = {}

    def list_objects(self, bucket, recursive):
        assert recursive, "files sit in folders"
        return [SimpleNamespace(object_name=name) for name in self.buckets[bucket]]

    def stat_object(self, bucket, name):
        content, kind, own = self.buckets[bucket][name]
        return SimpleNamespace(size=len(content), content_type=kind, metadata={"ETag": "x", **own})

    def get_object(self, bucket, name):
        content = self.buckets[bucket][name][0]
        return SimpleNamespace(stream=lambda _size: iter([content]), close=lambda: None, release_conn=lambda: None)

    def put_object(self, bucket, name, file: io.IOBase, length, content_type, metadata):
        content = file.read(length)
        self.buckets[bucket][name] = (content[:-1] if self.damage else content, content_type, metadata)


def test_every_bucket_is_copied_with_type_and_details():
    files = {"files": {"a/b.png": (b"123", "image/png", {"x-amz-meta-note": "n"})}, "radiology": {"c": (b"4", "x/y", {})}}
    target = Storage(files={})
    assert copy_files.copy(Storage(**files), target) == (2, 4)
    assert target.buckets == files


def test_a_file_that_arrives_damaged_stops_the_move():
    with pytest.raises(SystemExit, match="damaged"):
        copy_files.copy(Storage(files={"a": (b"123", "image/png", {})}), Storage(damage=True))


# ---- certificate

def test_one_certificate_covers_every_name_once():
    env = {"PUBLIC_HOST": "app.example.org", "FILES_HOST": "files.example.org",
           "CERTIFICATE_EXTRA_HOSTS": " control.example.org, app.example.org ,"}
    names = keep.server_names(env)
    assert names == ["app.example.org", "files.example.org", "control.example.org"]
    command = keep.certbot_command(names, env)
    assert [command[i + 1] for i, part in enumerate(command) if part == "--domain"] == names
    assert "--register-unsafely-without-email" in command and "--server" not in command


def test_a_new_certificate_is_written_into_the_mounted_files(tmp_path, monkeypatch):
    lineage, tls = tmp_path / "live", tmp_path / "tls"
    lineage.mkdir()
    tls.mkdir()
    installed = {"fullchain.pem": tls / "tls.crt", "privkey.pem": tls / "tls.key"}
    for source, target in installed.items():
        (lineage / source).write_text(f"new {source}")
        target.write_text("old")
    before = [target.stat().st_ino for target in installed.values()]
    monkeypatch.setattr(keep, "LINEAGE", lineage)
    monkeypatch.setattr(keep, "INSTALLED", installed)
    keep.install()
    assert [target.read_text() for target in installed.values()] == ["new fullchain.pem", "new privkey.pem"]
    # A replaced file would leave nginx with the old one for ever.
    assert [target.stat().st_ino for target in installed.values()] == before


def test_the_certificate_authority_is_not_called_before_the_names_point_here(monkeypatch):
    class Stop(Exception):
        pass

    def stop(_seconds):
        raise Stop

    monkeypatch.setenv("PUBLIC_HOST", "app.example.org")
    monkeypatch.setenv("FILES_HOST", "files.example.org")
    monkeypatch.setattr(keep, "certificate_names", set)
    monkeypatch.setattr(keep, "answers", lambda name: name == "app.example.org")
    monkeypatch.setattr(keep.time, "sleep", stop)
    monkeypatch.setattr(keep.subprocess, "run", lambda *_a, **_k: pytest.fail("asked too early"))
    with pytest.raises(Stop):
        keep.main()


# ---- what the internet can reach

def test_the_audit_trail_gets_the_callers_address_from_nginx_and_nobody_else():
    assert FILES["prod"]["services"]["backend"]["environment"]["FORWARDED_ALLOW_IPS"] == "*"
    for name in ("prod", "cloud"):
        assert "ports" not in FILES[name]["services"]["backend"], "only nginx may reach it"
    config = (ROOT / "infra/nginx/prod-conf.d/healthdoc.conf").read_text()
    assert "X-Forwarded-For $remote_addr;" in config
    assert "$proxy_add_x_forwarded_for" not in config


def test_pages_work_at_every_address_of_the_site():
    arguments = FILES["cloud"]["services"]["frontend"]["build"]["args"]
    assert arguments == {"NEXT_PUBLIC_API_BASE_URL": "/api/v1", "NEXT_PUBLIC_KEYCLOAK_URL": "/auth"}


def test_only_nginx_listens_to_the_internet():
    published = {
        (service, port)
        for name in ("prod", "cloud")
        for service, settings in FILES[name]["services"].items()
        for port in settings.get("ports", [])
        if not str(port).startswith("127.0.0.1:")
    }
    assert published == {("nginx", "80:80"), ("nginx", "443:443")}
    template = yaml.load((ROOT / "deploy/aws/server.yaml").read_text(), Compose)  # noqa: S506
    group = template["Resources"]["WebOnly"]["Properties"]
    assert {(rule["FromPort"], rule["ToPort"]) for rule in group["SecurityGroupIngress"]} == {(80, 80), (443, 443)}


def test_downloads_go_through_the_gateway_and_leave_no_link_in_a_log():
    cloud = FILES["cloud"]["services"]
    assert cloud["files"]["build"]["dockerfile"] == "deploy/railway/files/Dockerfile"
    assert cloud["backend"]["environment"]["MINIO_PUBLIC_ENDPOINT"].startswith("${FILES_HOST")
    config = re.sub(r"(?m)^\s*#.*$", "", (ROOT / "infra/nginx/cloud/downloads.conf.template").read_text())
    assert re.findall(r"proxy_pass (\S+);", config) == ["http://files"]
    assert "proxy_set_header Host $http_host;" in config, "the signature covers it"
    assert "error_log /dev/stderr crit;" in config
    assert "access_log" not in config, "nginx.conf's format leaves the query out"


@pytest.mark.parametrize("name, served", [("elsewhere", False), ("here", True)])
def test_the_control_room_is_served_here_only_when_the_api_serves_it_too(name, served):
    snippet = (ROOT / f"infra/nginx/control-room-{name}.conf").read_text()
    assert ("location /monitor { return 404; }" not in snippet) is served
    assert "location /auth/realms/healthdoc-control/ { return 404; }" in snippet
    compose = FILES["cloud" if served else "prod"]["services"]
    assert compose["backend"]["environment"]["API_MODE"] == ("all" if served else "hospital")
    assert f"./nginx/control-room-{name}.conf:/etc/nginx/server.d/control-room.conf:ro" in compose["nginx"]["volumes"]


def test_a_hospital_without_a_control_room_needs_none_of_its_settings():
    prod = (ROOT / "infra/docker-compose.prod.yml").read_text()
    link = (ROOT / "infra/docker-compose.control-link.yml").read_text()
    for name in ("CONTROL_ROOM_HOST", "PRIVATE_TLS_CERT_PATH", "PRIVATE_TLS_KEY_PATH"):
        assert name not in prod
        assert f"${{{name}:?" in link


def test_memory_hungry_servers_have_a_limit_where_they_share_the_machine():
    for service in ("keycloak", "mongo"):
        assert FILES["cloud"]["services"][service]["mem_limit"]
