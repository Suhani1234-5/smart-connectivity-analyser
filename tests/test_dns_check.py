import socket
import struct
import threading
import time
import subprocess

import pytest
from fastapi.testclient import TestClient

import backend.main as main
from backend.dns_check import (
    DEFAULT_PUBLIC_RESOLVERS,
    PublicResolver,
    UnknownResolverError,
    _build_dns_a_query,
    check_dns,
    classify_dns_error,
    compare_dns_resolvers,
    get_configured_resolvers,
    parse_configured_resolvers,
    probe_resolver_udp,
)

client = TestClient(main.app)

NOT_FOUND = socket.EAI_NONAME if hasattr(socket, "EAI_NONAME") else 11001
TRY_AGAIN = socket.EAI_AGAIN if hasattr(socket, "EAI_AGAIN") else 11002


def ok_resolver(host, port):
    return [("addr",)]


def gaierror_resolver(code):
    def _resolver(host, port):
        raise socket.gaierror(code, "details that must never be exposed")
    return _resolver


def test_success_reports_duration():
    result = check_dns(resolver=ok_resolver)
    assert result["status"] == "ok"
    assert result["failure_category"] is None
    assert result["duration_ms"] >= 0


def test_resolution_failure_is_not_found():
    result = check_dns(resolver=gaierror_resolver(NOT_FOUND))
    assert result["status"] == "failed"
    assert result["failure_category"] == "not_found"
    assert result["duration_ms"] is not None


def test_unavailable_resolver_is_its_own_category():
    result = check_dns(resolver=gaierror_resolver(TRY_AGAIN))
    assert result["status"] == "failed"
    assert result["failure_category"] == "resolver_unavailable"


def test_timeout_is_bounded_and_has_no_duration():
    release = threading.Event()
    finished = threading.Event()

    def slow(host, port):
        release.wait(timeout=1)
        finished.set()

    started = time.perf_counter()
    result = check_dns(resolver=slow, timeout_seconds=0.05)
    elapsed = time.perf_counter() - started
    release.set()

    assert result["status"] == "failed"
    assert result["failure_category"] == "timeout"
    assert result["duration_ms"] is None
    assert elapsed < 0.4  # returned without waiting for the slow lookup
    assert finished.wait(timeout=1)


def test_repeated_timeouts_cannot_grow_resolver_workers():
    release = threading.Event()
    finished = threading.Event()
    lock = threading.Lock()
    started = 0
    completed = 0

    def blocked_resolver(host, port):
        nonlocal started, completed
        with lock:
            started += 1
        release.wait(timeout=1)
        with lock:
            completed += 1
            if completed == 2:
                finished.set()
        return []

    first = check_dns(resolver=blocked_resolver, timeout_seconds=0.01)
    second = check_dns(resolver=blocked_resolver, timeout_seconds=0.01)
    third = check_dns(resolver=blocked_resolver, timeout_seconds=0.01)

    assert first["failure_category"] == "timeout"
    assert second["failure_category"] == "timeout"
    assert third["failure_category"] == "capacity_exhausted"
    with lock:
        assert started <= 2

    release.set()
    assert finished.wait(timeout=1)


def test_unexpected_error_is_unknown_and_never_raises():
    def broken(host, port):
        raise RuntimeError("secret internal detail")

    result = check_dns(resolver=broken)
    assert result["status"] == "failed"
    assert result["failure_category"] == "unknown"
    assert "secret" not in str(result)


def test_result_never_exposes_resolver_details():
    result = check_dns(resolver=gaierror_resolver(NOT_FOUND))
    assert "details that must never be exposed" not in str(result)
    assert set(result) == {
        "check", "hostname", "status", "duration_ms",
        "failure_category", "measured_at",
    }


def test_classify_non_dns_errors_as_unknown():
    assert classify_dns_error(OSError("x")) == "unknown"


def test_endpoint_returns_200_even_when_dns_fails(monkeypatch):
    monkeypatch.setattr(
        main,
        "check_dns",
        lambda: {"check": "dns", "status": "failed", "failure_category": "timeout"},
    )
    response = client.get("/api/dns-check")
    assert response.status_code == 200
    assert response.json()["status"] == "failed"


def test_endpoint_reports_success(monkeypatch):
    monkeypatch.setattr(
        main,
        "check_dns",
        lambda: {"check": "dns", "status": "ok", "duration_ms": 12.3},
    )
    body = client.get("/api/dns-check").json()
    assert body["status"] == "ok"


def test_dns_timeouts_do_not_affect_network_measurements(monkeypatch):
    monkeypatch.setattr(
        main,
        "check_dns",
        lambda: {
            "check": "dns",
            "status": "failed",
            "duration_ms": None,
            "failure_category": "timeout",
        },
    )
    ping_output = (
        "Reply from 1.1.1.1: bytes=32 time=12ms TTL=57\n"
        "10 packets: Sent = 10, Received = 10, Lost = 0 (0% loss)"
    )
    monkeypatch.setattr(
        main.subprocess,
        "run",
        lambda command, **kwargs: subprocess.CompletedProcess(
            command, 0, ping_output, ""
        ),
    )

    dns_response = client.get("/api/dns-check")
    quality_response = client.get("/api/network-quality")

    assert dns_response.status_code == 200
    assert dns_response.json()["failure_category"] == "timeout"
    assert quality_response.status_code == 200
    assert quality_response.json()["ping_ms"] == 12.0
    assert quality_response.json()["packet_loss"] == 0.0


def test_dns_failures_do_not_affect_network_measurements(monkeypatch):
    monkeypatch.setattr(
        main,
        "check_dns",
        lambda: {
            "check": "dns",
            "status": "failed",
            "duration_ms": 2.1,
            "failure_category": "resolver_unavailable",
        },
    )
    ping_output = (
        "Reply from 1.1.1.1: bytes=32 time=16ms TTL=57\n"
        "10 packets: Sent = 10, Received = 10, Lost = 0 (0% loss)"
    )
    monkeypatch.setattr(
        main.subprocess,
        "run",
        lambda command, **kwargs: subprocess.CompletedProcess(
            command, 0, ping_output, ""
        ),
    )

    dns_response = client.get("/api/dns-check")
    quality_response = client.get("/api/network-quality")

    assert dns_response.status_code == 200
    assert dns_response.json()["failure_category"] == "resolver_unavailable"
    assert quality_response.status_code == 200
    assert quality_response.json()["ping_ms"] == 16.0
    assert quality_response.json()["packet_loss"] == 0.0


# ------------------------------------------------------------
# Optional DNS resolver comparison tests (all mocked)
# ------------------------------------------------------------


def test_configured_resolvers_defaults_and_env_override():
    defaults = get_configured_resolvers(env_value="")
    assert [r.id for r in defaults] == ["cloudflare", "google", "quad9"]

    parsed = parse_configured_resolvers("cf=1.1.1.1,gg=8.8.8.8")
    assert [r.id for r in parsed] == ["cf", "gg"]
    assert parsed[0].address == "1.1.1.1"
    assert parsed[0].method == "udp"

    json_parsed = parse_configured_resolvers(
        '[{"id": "custom1", "label": "Custom Public", "address": "9.9.9.9"}]'
    )
    assert json_parsed[0].label == "Custom Public"

    with pytest.raises(ValueError):
        parse_configured_resolvers("local=127.0.0.1")

    # Invalid env falls back safely to defaults rather than crashing.
    fallback = get_configured_resolvers(env_value="not-valid-config")
    assert fallback == list(DEFAULT_PUBLIC_RESOLVERS)


def test_configured_resolver_filter_rejects_unknown_id():
    with pytest.raises(UnknownResolverError):
        get_configured_resolvers(resolver_ids=["cloudflare", "missing"], env_value="")


def test_compare_resolvers_reports_method_status_duration_and_note():
    def mocked_probe(resolver, hostname, timeout_seconds):
        timings = {"cloudflare": 11.25, "google": 24.5, "quad9": 18.0}
        return {"status": "ok", "duration_ms": timings[resolver.id]}

    report = compare_dns_resolvers(probe=mocked_probe)

    assert report["check"] == "dns_comparison"
    assert "location" in report["note"].lower()
    assert "network conditions" in report["note"].lower()
    assert len(report["resolvers"]) == 3
    assert report["summary"] == {
        "total": 3,
        "succeeded": 3,
        "failed": 0,
        "fastest_resolver": "Cloudflare (1.1.1.1)",
        "fastest_duration_ms": 11.25,
    }
    for entry in report["resolvers"]:
        assert entry["method"] == "udp"
        assert entry["status"] == "ok"
        assert entry["failure_category"] is None
        assert entry["duration_ms"] > 0


def test_compare_resolvers_timeout_and_unreachable_are_unavailable_not_zero():
    release = threading.Event()

    def mixed_probe(resolver, hostname, timeout_seconds):
        if resolver.id == "cloudflare":
            return {"status": "ok", "duration_ms": 9.4}
        if resolver.id == "google":
            release.wait(timeout=1.0)
            return {"status": "ok"}
        raise OSError("network unreachable (internal detail)")

    started = time.perf_counter()
    report = compare_dns_resolvers(timeout_seconds=0.06, probe=mixed_probe)
    elapsed = time.perf_counter() - started
    release.set()

    assert elapsed < 0.5
    by_id = {item["id"]: item for item in report["resolvers"]}

    assert by_id["cloudflare"]["status"] == "ok"
    assert by_id["cloudflare"]["duration_ms"] == 9.4

    assert by_id["google"]["status"] == "failed"
    assert by_id["google"]["failure_category"] == "timeout"
    assert by_id["google"]["duration_ms"] is None

    assert by_id["quad9"]["status"] == "failed"
    assert by_id["quad9"]["failure_category"] == "unreachable"
    assert by_id["quad9"]["duration_ms"] is None
    assert "internal detail" not in str(report)

    assert report["summary"]["succeeded"] == 1
    assert report["summary"]["failed"] == 2
    assert report["summary"]["fastest_resolver"] == "Cloudflare (1.1.1.1)"


def test_compare_resolvers_does_not_expose_query_contents_or_resolved_ips():
    def mocked_probe(resolver, hostname, timeout_seconds):
        return {"status": "ok", "duration_ms": 12.0}

    report = compare_dns_resolvers(probe=mocked_probe)
    serialized = str(report)
    assert "example.com" not in serialized
    assert "93.184.216.34" not in serialized
    for entry in report["resolvers"]:
        assert set(entry) == {
            "id",
            "resolver",
            "method",
            "status",
            "duration_ms",
            "failure_category",
        }


def test_probe_resolver_udp_mocks_socket_response_and_timeout():
    resolver = PublicResolver(id="cf", label="Cloudflare (1.1.1.1)", address="1.1.1.1")

    class FakeUdpSocket:
        def __init__(self, mode="ok"):
            self.mode = mode
            self.last_txid = None
            self.closed = False

        def settimeout(self, value):
            self.timeout = value

        def sendto(self, packet, addr):
            self.last_txid = struct.unpack("!H", packet[:2])[0]
            assert addr == ("1.1.1.1", 53)
            assert packet == _build_dns_a_query("example.com", self.last_txid)

        def recvfrom(self, bufsize):
            if self.mode == "timeout":
                raise TimeoutError("timed out")
            if self.mode == "servfail":
                return struct.pack("!HHHHHH", self.last_txid, 0x8182, 1, 0, 0, 0), ("1.1.1.1", 53)
            return struct.pack("!HHHHHH", self.last_txid, 0x8180, 1, 1, 0, 0), ("1.1.1.1", 53)

        def close(self):
            self.closed = True

    ok_sock = FakeUdpSocket("ok")
    assert probe_resolver_udp(resolver, socket_factory=lambda *_: ok_sock) == {
        "status": "ok",
        "failure_category": None,
    }
    assert ok_sock.closed is True

    servfail_sock = FakeUdpSocket("servfail")
    assert probe_resolver_udp(resolver, socket_factory=lambda *_: servfail_sock) == {
        "status": "failed",
        "failure_category": "resolver_unavailable",
    }

    timeout_sock = FakeUdpSocket("timeout")
    with pytest.raises(TimeoutError):
        probe_resolver_udp(resolver, socket_factory=lambda *_: timeout_sock)
    assert timeout_sock.closed is True


def test_compare_endpoint_returns_comparison_and_rejects_unknown_resolver(monkeypatch):
    monkeypatch.setattr(
        main,
        "compare_dns_resolvers",
        lambda resolver_ids=None, timeout_seconds=1.5: {
            "check": "dns_comparison",
            "measured_at": "2026-12-09T06:00:00+00:00",
            "timeout_seconds": timeout_seconds,
            "note": "Results depend on location and network conditions.",
            "resolvers": [
                {
                    "id": "cloudflare",
                    "resolver": "Cloudflare (1.1.1.1)",
                    "method": "udp",
                    "status": "ok",
                    "duration_ms": 14.0,
                    "failure_category": None,
                }
            ],
            "summary": {
                "total": 1,
                "succeeded": 1,
                "failed": 0,
                "fastest_resolver": "Cloudflare (1.1.1.1)",
                "fastest_duration_ms": 14.0,
            },
        },
    )
    response = client.get("/api/dns-check/compare?resolvers=cloudflare")
    assert response.status_code == 200
    body = response.json()
    assert body["check"] == "dns_comparison"
    assert body["resolvers"][0]["duration_ms"] == 14.0

    def raise_unknown(resolver_ids=None, timeout_seconds=1.5):
        raise UnknownResolverError("invalid_id")

    monkeypatch.setattr(main, "compare_dns_resolvers", raise_unknown)
    bad = client.get("/api/dns-check/compare?resolvers=invalid_id")
    assert bad.status_code == 400
    assert "valid_resolvers" in bad.json()["detail"]
