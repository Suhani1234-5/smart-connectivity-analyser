import asyncio
import socket
import subprocess
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import backend.main as main


def _ipv4(value):
    return SimpleNamespace(family=socket.AF_INET, address=value)


def _install_snapshot(monkeypatch, *, system="Linux", adapters=None):
    adapters = adapters or {
        "eth0": {
            "up": True,
            "addresses": [_ipv4("192.168.10.20")],
        },
    }

    class FakePsutil:
        @staticmethod
        def net_if_stats():
            return {
                name: SimpleNamespace(isup=details["up"])
                for name, details in adapters.items()
            }

        @staticmethod
        def net_if_addrs():
            return {
                name: details["addresses"]
                for name, details in adapters.items()
            }

    monkeypatch.setattr(main.platform, "system", lambda: system)
    monkeypatch.setattr(main, "psutil", FakePsutil)


def _fake_ping(monkeypatch, stdout):
    commands = []

    def fake_run(command, **kwargs):
        commands.append(command)
        return subprocess.CompletedProcess(command, 0, stdout, "")

    monkeypatch.setattr(main.subprocess, "run", fake_run)
    return commands


LINUX_OUTPUT = """
64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.4 ms
64 bytes from 1.1.1.1: icmp_seq=2 ttl=57 time=11.9 ms
4 packets transmitted, 2 received, 50% packet loss
"""


def test_discovery_returns_auto_and_only_minimal_interface_metadata(monkeypatch):
    _install_snapshot(
        monkeypatch,
        adapters={
            "lo": {"up": True, "addresses": [_ipv4("127.0.0.1")]},
            "eth0": {"up": True, "addresses": [_ipv4("192.168.10.20")]},
            "wlan0": {"up": False, "addresses": [_ipv4("192.168.20.30")]},
            "veth-no-ipv4": {"up": True, "addresses": []},
        },
    )

    result = main.discover_network_interfaces()

    assert result["supported"] is True
    assert result["selected"] == "auto"
    assert result["interfaces"][0]["id"] == "auto"
    assert [item["id"] for item in result["interfaces"]] == ["auto", "eth0", "wlan0"]
    assert result["interfaces"][1]["status"] == "connected"
    assert result["interfaces"][2]["status"] == "disconnected"
    assert all("address" not in item and "mac" not in item for item in result["interfaces"])


def test_windows_discovery_falls_back_to_automatic(monkeypatch):
    _install_snapshot(monkeypatch, system="Windows")

    result = main.discover_network_interfaces()

    assert result == {
        "supported": False,
        "interfaces": [{
            "id": "auto",
            "name": "Automatic (System default)",
            "status": "active",
            "is_default": True,
        }],
        "selected": "auto",
    }


def test_automatic_mode_does_not_require_discovery():
    assert main.validate_network_interface(None) == "auto"
    assert main.validate_network_interface("") == "auto"
    assert main.validate_network_interface("auto") == "auto"
    assert main.validate_network_interface("default") == "auto"


def test_invalid_interface_is_rejected(monkeypatch):
    _install_snapshot(monkeypatch)

    with pytest.raises(HTTPException) as error:
        main.validate_network_interface("missing0")

    assert error.value.status_code == 400
    assert "no longer available" in error.value.detail


def test_disconnected_interface_is_rejected(monkeypatch):
    _install_snapshot(
        monkeypatch,
        adapters={"wlan0": {"up": False, "addresses": [_ipv4("192.168.1.8")]}},
    )

    with pytest.raises(HTTPException) as error:
        main.validate_network_interface("wlan0")

    assert error.value.status_code == 400
    assert "disconnected" in error.value.detail


def test_selected_interface_is_bound_on_linux(monkeypatch, client):
    _install_snapshot(monkeypatch)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)

    response = client.get("/api/network-quality?interface=eth0")

    assert response.status_code == 200
    assert commands
    assert commands[0][commands[0].index("-I") + 1] == "eth0"


def test_selected_interface_is_bound_on_macos():
    command = main.build_ping_command("1.1.1.1", 4, 2, "Darwin", interface="en0")

    assert command == ["ping", "-c", "4", "-W", "2000", "-b", "en0", "1.1.1.1"]


def test_selected_interface_is_rejected_when_platform_binding_is_unsupported(monkeypatch):
    _install_snapshot(monkeypatch, system="Windows")

    with pytest.raises(HTTPException) as error:
        main.validate_network_interface("Ethernet")

    assert error.value.status_code == 400
    assert "not supported" in error.value.detail
    with pytest.raises(ValueError):
        main.build_ping_command("1.1.1.1", 4, 2, "Windows", interface="Ethernet")


def test_removed_interface_is_rejected_before_ping_runs(monkeypatch, client):
    adapters = {"eth0": {"up": True, "addresses": [_ipv4("192.168.10.20")]}}

    class MutablePsutil:
        @staticmethod
        def net_if_stats():
            return {
                name: SimpleNamespace(isup=details["up"])
                for name, details in adapters.items()
            }

        @staticmethod
        def net_if_addrs():
            return {
                name: details["addresses"]
                for name, details in adapters.items()
            }

    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", MutablePsutil)

    listed = client.get("/api/network-interfaces")
    assert listed.status_code == 200
    assert any(item["id"] == "eth0" for item in listed.json()["interfaces"])

    # Simulate unplugging the adapter after the picker was populated.
    adapters.clear()
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)
    response = client.get("/api/network-quality?interface=eth0")

    assert response.status_code == 400
    assert "no longer available" in response.json()["detail"]
    assert commands == []


def test_interface_removed_while_ping_is_running_returns_clear_error(monkeypatch, client):
    state = {"discovery_count": 0}

    class MutablePsutil:
        @staticmethod
        def net_if_stats():
            state["discovery_count"] += 1
            if state["discovery_count"] == 1:
                return {"eth0": SimpleNamespace(isup=True)}
            return {}

        @staticmethod
        def net_if_addrs():
            if state["discovery_count"] == 1:
                return {"eth0": [_ipv4("192.168.10.20")]}
            return {}

    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", MutablePsutil)
    _fake_ping(monkeypatch, "10 packets transmitted, 0 received, 100% packet loss")

    response = client.get("/api/network-quality?interface=eth0")

    assert response.status_code == 400
    assert "no longer available" in response.json()["detail"]


def test_network_interfaces_endpoint_uses_safe_automatic_fallback(monkeypatch, client):
    _install_snapshot(monkeypatch, system="Windows")

    response = client.get("/api/network-interfaces")

    assert response.status_code == 200
    assert response.json()["supported"] is False
    assert response.json()["selected"] == "auto"
    assert len(response.json()["interfaces"]) == 1


def test_profiled_request_uses_the_selected_interface(monkeypatch, client):
    _install_snapshot(monkeypatch)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)

    response = client.get(
        "/api/network-quality",
        params={"profile": "quick", "interface": "eth0"},
    )

    assert response.status_code == 200
    assert response.json()["profile"] == "quick"
    assert commands
    assert commands[0][commands[0].index("-I") + 1] == "eth0"


def test_missing_psutil_disables_selection_but_keeps_automatic_diagnostics(monkeypatch, client):
    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", None)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)

    interfaces = client.get("/api/network-interfaces")
    assert interfaces.status_code == 200
    assert interfaces.json()["supported"] is False
    assert interfaces.json()["selected"] == "auto"
    assert [item["id"] for item in interfaces.json()["interfaces"]] == ["auto"]

    response = client.get("/api/network-quality")
    assert response.status_code == 200
    assert commands
    assert "-I" not in commands[0]

    selected = client.get("/api/network-quality", params={"interface": "eth0"})
    assert selected.status_code == 400
    assert "not supported" in selected.json()["detail"]


def _ipv6(value):
    return SimpleNamespace(family=socket.AF_INET6, address=value)


class _DiscoveryMustNotRun:
    """psutil stand-in that fails the test if discovery is attempted."""

    @staticmethod
    def net_if_stats():
        raise AssertionError("interface discovery should not run")

    @staticmethod
    def net_if_addrs():
        raise AssertionError("interface discovery should not run")


class _BrokenPsutil:
    """psutil stand-in whose discovery calls fail at runtime."""

    @staticmethod
    def net_if_stats():
        raise RuntimeError("netlink unavailable")

    @staticmethod
    def net_if_addrs():
        raise RuntimeError("netlink unavailable")


def _ping_that_changes_adapters(monkeypatch, adapters, change, *, stdout="", error=None):
    """Fake subprocess.run that applies `change` to the adapters while ping runs."""
    commands = []

    def fake_run(command, **kwargs):
        commands.append(command)
        change(adapters)
        if error is not None:
            raise error
        return subprocess.CompletedProcess(command, 0, stdout, "")

    monkeypatch.setattr(main.subprocess, "run", fake_run)
    return commands


def _record_tcp_probes(monkeypatch, probe_times=None):
    calls = []

    def fake_probes(target, packet_count, timeout_seconds, port=main.TCP_PROBE_PORT):
        calls.append((target, packet_count))
        return list(probe_times or [])

    monkeypatch.setattr(main, "measure_tcp_probes", fake_probes)
    return calls


class _FakeAsyncPingProcess:
    def __init__(self, stdout=b"", stderr=b"", on_communicate=None, error=None):
        self.returncode = None
        self.killed = False
        self._stdout = stdout
        self._stderr = stderr
        self._on_communicate = on_communicate
        self._error = error

    async def communicate(self):
        if self._on_communicate is not None:
            self._on_communicate()
        if self._error is not None:
            raise self._error
        self.returncode = 0
        return self._stdout, self._stderr

    def kill(self):
        self.killed = True

    async def wait(self):
        self.returncode = -9
        return self.returncode


def _fake_async_ping(monkeypatch, process=None, error=None):
    commands = []

    async def fake_exec(*command, **kwargs):
        commands.append(list(command))
        if error is not None:
            raise error
        return process

    monkeypatch.setattr(main.asyncio, "create_subprocess_exec", fake_exec)
    return commands


def _connected_eth0():
    return {"eth0": {"up": True, "addresses": [_ipv4("192.168.10.20")]}}


@pytest.mark.parametrize("value", ["AUTO", " Auto ", "  Default  ", "   ", "\tauto\n"])
def test_automatic_keywords_ignore_case_and_whitespace_without_discovery(monkeypatch, value):
    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", _DiscoveryMustNotRun)

    assert main.validate_network_interface(value) == "auto"


@pytest.mark.parametrize("system", ["Linux", "Darwin", "Windows"])
@pytest.mark.parametrize("interface", [None, "", "auto", "default"])
def test_automatic_mode_never_binds_ping_to_an_interface(system, interface):
    command = main.build_ping_command("1.1.1.1", 4, 2, system, interface=interface)

    assert "-I" not in command
    assert "-b" not in command
    assert command[-1] == "1.1.1.1"


def test_explicit_automatic_request_runs_unbound_ping_without_discovery(monkeypatch, client):
    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", _DiscoveryMustNotRun)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)

    response = client.get("/api/network-quality", params={"interface": "auto"})

    assert response.status_code == 200
    assert response.json()["method"] == "icmp"
    assert len(commands) == 1
    assert "-I" not in commands[0]


def test_selected_interface_identifier_is_trimmed(monkeypatch):
    _install_snapshot(monkeypatch)

    assert main.validate_network_interface("  eth0  ") == "eth0"


def test_interface_identifiers_are_case_sensitive(monkeypatch):
    _install_snapshot(monkeypatch)

    with pytest.raises(HTTPException) as error:
        main.validate_network_interface("ETH0")

    assert error.value.status_code == 400
    assert "no longer available" in error.value.detail


def test_macos_discovery_is_supported_and_skips_loopback(monkeypatch):
    _install_snapshot(
        monkeypatch,
        system="Darwin",
        adapters={
            "lo0": {"up": True, "addresses": [_ipv4("127.0.0.1")]},
            "en0": {"up": True, "addresses": [_ipv4("10.0.0.12")]},
        },
    )

    result = main.discover_network_interfaces()

    assert result["supported"] is True
    assert [item["id"] for item in result["interfaces"]] == ["auto", "en0"]
    assert main.validate_network_interface("en0") == "en0"


@pytest.mark.parametrize(
    ("name", "addresses"),
    [
        ("lo0", [_ipv4("192.168.50.2")]),
        ("Loopback", [_ipv4("192.168.50.3")]),
        ("ipv6only0", [_ipv6("2001:db8::10")]),
        ("linklocal0", [_ipv4("169.254.10.20")]),
        ("unspecified0", [_ipv4("0.0.0.0")]),
        ("dummy0", [_ipv4("127.0.0.2")]),
        ("garbled0", [_ipv4("not-an-ip-address")]),
    ],
)
def test_non_selectable_adapters_are_hidden_and_rejected(monkeypatch, name, addresses):
    _install_snapshot(monkeypatch, adapters={name: {"up": True, "addresses": addresses}})

    result = main.discover_network_interfaces()

    assert result["supported"] is True
    assert [item["id"] for item in result["interfaces"]] == ["auto"]
    with pytest.raises(HTTPException) as error:
        main.validate_network_interface(name)
    assert error.value.status_code == 400
    assert "no longer available" in error.value.detail


def test_adapter_with_ipv6_and_usable_ipv4_is_selectable(monkeypatch):
    _install_snapshot(
        monkeypatch,
        adapters={
            "eth1": {
                "up": True,
                "addresses": [_ipv6("fe80::1"), _ipv4("172.16.4.9")],
            },
        },
    )

    assert main.validate_network_interface("eth1") == "eth1"


def test_adapter_without_link_stats_is_not_listed(monkeypatch):
    class PartialPsutil:
        @staticmethod
        def net_if_stats():
            return {"eth0": SimpleNamespace(isup=True)}

        @staticmethod
        def net_if_addrs():
            return {
                "eth0": [_ipv4("192.168.10.20")],
                "tun0": [_ipv4("10.8.0.2")],
            }

    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", PartialPsutil)

    result = main.discover_network_interfaces()

    assert [item["id"] for item in result["interfaces"]] == ["auto", "eth0"]
    with pytest.raises(HTTPException):
        main.validate_network_interface("tun0")


@pytest.mark.parametrize(
    "path", ["/api/network-quality", "/api/network-quality/stream"]
)
def test_overlong_interface_identifier_is_rejected_before_ping(monkeypatch, client, path):
    _install_snapshot(monkeypatch)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)
    async_commands = _fake_async_ping(monkeypatch, error=AssertionError("ping should not run"))

    response = client.get(path, params={"interface": "e" * 129})

    assert response.status_code == 422
    assert commands == []
    assert async_commands == []


def test_interface_removed_during_ping_timeout_reports_unavailable(monkeypatch, client):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    _ping_that_changes_adapters(
        monkeypatch,
        adapters,
        lambda current: current.clear(),
        error=subprocess.TimeoutExpired(cmd="ping", timeout=30),
    )

    response = client.get("/api/network-quality", params={"interface": "eth0"})

    assert response.status_code == 400
    assert "no longer available" in response.json()["detail"]


def test_ping_timeout_on_present_interface_is_reported_as_timeout(monkeypatch, client):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    _ping_that_changes_adapters(
        monkeypatch,
        adapters,
        lambda current: None,
        error=subprocess.TimeoutExpired(cmd="ping", timeout=30),
    )

    response = client.get("/api/network-quality", params={"interface": "eth0"})

    assert response.status_code == 504
    assert "timed out" in response.json()["detail"]


def test_interface_removed_during_unexpected_ping_error_reports_unavailable(monkeypatch, client):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    _ping_that_changes_adapters(
        monkeypatch,
        adapters,
        lambda current: current.clear(),
        error=OSError("socket bind failed"),
    )

    response = client.get("/api/network-quality", params={"interface": "eth0"})

    assert response.status_code == 400
    assert "no longer available" in response.json()["detail"]


def test_interface_disconnected_during_ping_is_reported(monkeypatch, client):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)

    def unplug_cable(current):
        current["eth0"]["up"] = False

    _ping_that_changes_adapters(monkeypatch, adapters, unplug_cable, stdout=LINUX_OUTPUT)

    response = client.get("/api/network-quality", params={"interface": "eth0"})

    assert response.status_code == 400
    assert "disconnected" in response.json()["detail"]


def test_failed_ping_on_selected_interface_does_not_fall_back_to_tcp(monkeypatch, client):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    _ping_that_changes_adapters(monkeypatch, adapters, lambda current: None, stdout="")
    tcp_calls = _record_tcp_probes(monkeypatch, [10.0, 11.0])

    response = client.get("/api/network-quality", params={"interface": "eth0"})

    assert response.status_code == 503
    assert "TCP fallback is disabled" in response.json()["detail"]
    assert tcp_calls == []


def test_missing_ping_binary_with_selected_interface_does_not_fall_back_to_tcp(monkeypatch, client):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    _ping_that_changes_adapters(
        monkeypatch, adapters, lambda current: None, error=FileNotFoundError("ping")
    )
    tcp_calls = _record_tcp_probes(monkeypatch, [10.0, 11.0])

    response = client.get("/api/network-quality", params={"interface": "eth0"})

    assert response.status_code == 503
    assert "ping command is not available" in response.json()["detail"]
    assert tcp_calls == []


def test_async_ping_binds_the_selected_interface(monkeypatch, client):
    _install_snapshot(monkeypatch)
    commands = _fake_async_ping(
        monkeypatch, _FakeAsyncPingProcess(stdout=LINUX_OUTPUT.encode())
    )

    result = asyncio.run(main.measure_ping_async(4, interface="eth0"))

    assert commands[0][commands[0].index("-I") + 1] == "eth0"
    assert result["method"] == "icmp"
    assert result["packets_received"] == 2


def test_async_ping_reports_interface_removed_mid_measurement(monkeypatch):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    _fake_async_ping(
        monkeypatch,
        _FakeAsyncPingProcess(
            stdout=LINUX_OUTPUT.encode(), on_communicate=adapters.clear
        ),
    )

    with pytest.raises(HTTPException) as error:
        asyncio.run(main.measure_ping_async(4, interface="eth0"))

    assert error.value.status_code == 400
    assert "no longer available" in error.value.detail


def test_async_ping_timeout_on_removed_interface_stops_ping_and_reports_unavailable(monkeypatch):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    process = _FakeAsyncPingProcess(
        on_communicate=adapters.clear, error=asyncio.TimeoutError()
    )
    _fake_async_ping(monkeypatch, process)

    with pytest.raises(HTTPException) as error:
        asyncio.run(main.measure_ping_async(4, interface="eth0"))

    assert error.value.status_code == 400
    assert "no longer available" in error.value.detail
    assert process.killed is True


def test_async_failed_ping_on_selected_interface_does_not_fall_back_to_tcp(monkeypatch):
    _install_snapshot(monkeypatch)
    _fake_async_ping(monkeypatch, _FakeAsyncPingProcess(stdout=b""))
    tcp_calls = []

    async def fake_async_probes(*args, **kwargs):
        tcp_calls.append(args)
        return [10.0]

    monkeypatch.setattr(main, "measure_tcp_probes_async", fake_async_probes)

    with pytest.raises(HTTPException) as error:
        asyncio.run(main.measure_ping_async(4, interface="eth0"))

    assert error.value.status_code == 503
    assert "TCP fallback is disabled" in error.value.detail
    assert tcp_calls == []


def test_async_missing_ping_binary_with_selected_interface_is_reported(monkeypatch):
    _install_snapshot(monkeypatch)
    _fake_async_ping(monkeypatch, error=FileNotFoundError("ping"))

    with pytest.raises(HTTPException) as error:
        asyncio.run(main.measure_ping_async(4, interface="eth0"))

    assert error.value.status_code == 503
    assert "ping command is not available" in error.value.detail


def test_discovery_error_falls_back_to_automatic_only(monkeypatch):
    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", _BrokenPsutil)

    result = main.discover_network_interfaces()

    assert result["supported"] is False
    assert result["selected"] == "auto"
    assert [item["id"] for item in result["interfaces"]] == ["auto"]


def test_selecting_interface_when_discovery_errors_is_rejected_before_ping(monkeypatch, client):
    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", _BrokenPsutil)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)

    listed = client.get("/api/network-interfaces")
    response = client.get("/api/network-quality", params={"interface": "eth0"})

    assert listed.status_code == 200
    assert listed.json()["supported"] is False
    assert response.status_code == 400
    assert "not supported" in response.json()["detail"]
    assert commands == []


def test_unsupported_platform_keeps_tcp_fallback_for_automatic_diagnostics(monkeypatch, client):
    monkeypatch.setattr(main.platform, "system", lambda: "Windows")
    monkeypatch.setattr(main, "psutil", _DiscoveryMustNotRun)
    commands = []

    def missing_ping(command, **kwargs):
        commands.append(command)
        raise FileNotFoundError("ping")

    monkeypatch.setattr(main.subprocess, "run", missing_ping)
    tcp_calls = _record_tcp_probes(monkeypatch, [10.0, 12.0, 11.0, 13.0])

    response = client.get("/api/network-quality")

    assert response.status_code == 200
    assert response.json()["method"] == "tcp"
    assert commands[0][:2] == ["ping", "-n"]
    assert len(tcp_calls) == 1


def test_stream_on_unsupported_platform_rejects_selection_but_allows_automatic(monkeypatch, client):
    monkeypatch.setattr(main.platform, "system", lambda: "Windows")
    monkeypatch.setattr(main, "psutil", None)
    calls = []

    async def fake_measure(packet_count, interface=None):
        calls.append(interface)
        return {
            "target": "1.1.1.1",
            "packets_sent": packet_count,
            "packets_received": packet_count,
            "packet_loss": 0.0,
            "ping_ms": 12.0,
            "jitter_ms": 1.0,
            "status": "excellent",
        }

    monkeypatch.setattr(main, "measure_ping_async", fake_measure)

    rejected = client.get("/api/network-quality/stream", params={"interface": "Ethernet"})

    assert rejected.status_code == 400
    assert "not supported" in rejected.json()["detail"]
    assert calls == []

    automatic = client.get("/api/network-quality/stream")

    assert automatic.status_code == 200
    assert "event: result" in automatic.text
    assert calls == [None]


def test_automatic_retry_works_after_selected_interface_disappears(monkeypatch, client):
    adapters = _connected_eth0()
    _install_snapshot(monkeypatch, adapters=adapters)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)

    # The adapter disappears after it was previously discovered.
    adapters.clear()

    selected = client.get(
        "/api/network-quality", params={"interface": "eth0"}
    )

    assert selected.status_code == 400
    assert "no longer available" in selected.json()["detail"]
    assert commands == []

    # A retry without an explicit interface safely uses the system default.
    automatic = client.get("/api/network-quality")

    assert automatic.status_code == 200
    assert automatic.json()["method"] == "icmp"
    assert len(commands) == 1
    assert "-I" not in commands[0]


def test_discovery_runtime_failure_does_not_break_automatic_diagnostics(
    monkeypatch, client
):
    monkeypatch.setattr(main.platform, "system", lambda: "Linux")
    monkeypatch.setattr(main, "psutil", _BrokenPsutil)
    commands = _fake_ping(monkeypatch, LINUX_OUTPUT)

    # Interface discovery degrades to the automatic-only option.
    interfaces = client.get("/api/network-interfaces")

    assert interfaces.status_code == 200
    assert interfaces.json()["supported"] is False
    assert [item["id"] for item in interfaces.json()["interfaces"]] == ["auto"]

    # Diagnostics remain available and do not attempt to bind an adapter.
    response = client.get("/api/network-quality")

    assert response.status_code == 200
    assert response.json()["method"] == "icmp"
    assert len(commands) == 1
    assert "-I" not in commands[0]

