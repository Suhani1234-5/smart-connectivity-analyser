"""DNS resolution diagnostic.

Checks whether this machine can resolve a public domain name, how long it
takes, and, if it fails, a safe category. It never returns resolver
addresses, resolved IPs or raw error text.

What it can and cannot prove is documented in README.md.
"""

import ipaddress
import json
import logging
import math
import os
import re
import secrets
import socket
import struct
import time
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from datetime import datetime, timezone
from threading import BoundedSemaphore

logger = logging.getLogger(__name__)

# Fixed on purpose: never take the hostname from a request.
DNS_TEST_HOSTNAME = "example.com"
DNS_TIMEOUT_SECONDS = 3.0
_MAX_IN_FLIGHT_RESOLUTIONS = 2
_DNS_EXECUTOR = ThreadPoolExecutor(
    max_workers=_MAX_IN_FLIGHT_RESOLUTIONS,
    thread_name_prefix="dns-check",
)
_DNS_SLOTS = BoundedSemaphore(_MAX_IN_FLIGHT_RESOLUTIONS)

DNS_COMPARISON_TIMEOUT_SECONDS = 1.5
MIN_COMPARISON_TIMEOUT_SECONDS = 0.05
MAX_COMPARISON_TIMEOUT_SECONDS = 5.0
MAX_COMPARISON_RESOLVERS = 5
_COMPARISON_MAX_WORKERS = 6
_COMPARISON_EXECUTOR = ThreadPoolExecutor(
    max_workers=_COMPARISON_MAX_WORKERS,
    thread_name_prefix="dns-compare",
)
_COMPARISON_SLOTS = BoundedSemaphore(_COMPARISON_MAX_WORKERS)
_RESOLVER_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")

DNS_COMPARISON_NOTE = (
    "Results reflect server-side lookups to public resolvers and depend on "
    "your location and current network conditions."
)


@dataclass(frozen=True)
class PublicResolver:
    id: str
    label: str
    address: str
    port: int = 53
    method: str = "udp"


DEFAULT_PUBLIC_RESOLVERS = (
    PublicResolver(
        id="cloudflare",
        label="Cloudflare (1.1.1.1)",
        address="1.1.1.1",
    ),
    PublicResolver(
        id="google",
        label="Google Public DNS (8.8.8.8)",
        address="8.8.8.8",
    ),
    PublicResolver(
        id="quad9",
        label="Quad9 (9.9.9.9)",
        address="9.9.9.9",
    ),
)


class UnknownResolverError(ValueError):
    pass


def _codes(*names, extra=()):
    found = {getattr(socket, name) for name in names if hasattr(socket, name)}
    return found | set(extra)


# gaierror codes differ per platform; the extras are Windows (WSA) codes.
NOT_FOUND_CODES = _codes("EAI_NONAME", "EAI_NODATA", extra=(11001, 11004))
RESOLVER_UNAVAILABLE_CODES = _codes("EAI_AGAIN", "EAI_FAIL", extra=(11002, 11003))


def classify_dns_error(error):
    """Map an exception to a safe, fixed failure category."""
    if isinstance(error, socket.gaierror):
        if error.errno in NOT_FOUND_CODES:
            return "not_found"
        if error.errno in RESOLVER_UNAVAILABLE_CODES:
            return "resolver_unavailable"
    return "unknown"


def check_dns(
    hostname=DNS_TEST_HOSTNAME,
    timeout_seconds=DNS_TIMEOUT_SECONDS,
    resolver=socket.getaddrinfo,
):
    """Resolve `hostname` and report the outcome. Never raises."""
    measured_at = datetime.now(timezone.utc).isoformat()
    result = {
        "check": "dns",
        "hostname": hostname,
        "status": "failed",
        "duration_ms": None,
        "failure_category": None,
        "measured_at": measured_at,
    }

    # getaddrinfo cannot be cancelled. A shared fixed-size pool and a
    # matching semaphore prevent timed-out workers accumulating per request.
    if not _DNS_SLOTS.acquire(blocking=False):
        result["failure_category"] = "capacity_exhausted"
        return result

    started = time.perf_counter()

    try:
        future = _DNS_EXECUTOR.submit(resolver, hostname, None)
    except Exception as error:
        _DNS_SLOTS.release()
        result["failure_category"] = classify_dns_error(error)
        result["duration_ms"] = round(
            (time.perf_counter() - started) * 1000, 2
        )
        return result

    future.add_done_callback(lambda _: _DNS_SLOTS.release())
    try:
        future.result(timeout=timeout_seconds)
    except FutureTimeout:
        result["failure_category"] = "timeout"
        return result
    except Exception as error:
        result["failure_category"] = classify_dns_error(error)
        result["duration_ms"] = round(
            (time.perf_counter() - started) * 1000, 2
        )
        return result

    result["status"] = "ok"
    result["duration_ms"] = round(
        (time.perf_counter() - started) * 1000, 2
    )
    return result


def _validate_resolver_entry(entry, *, allow_private=False):
    if isinstance(entry, PublicResolver):
        resolver_id = entry.id
        label = entry.label
        address = entry.address
        port = entry.port
        method = entry.method
    elif isinstance(entry, dict):
        resolver_id = str(entry.get("id", "")).strip().lower()
        address = str(entry.get("address", "")).strip()
        label = str(entry.get("label") or resolver_id).strip()
        port = entry.get("port", 53)
        method = str(entry.get("method", "udp")).strip().lower()
    else:
        raise ValueError("Resolver configuration entry must be an object.")

    if not _RESOLVER_ID_PATTERN.match(resolver_id):
        raise ValueError(f"Invalid resolver id: {resolver_id!r}")
    if not label or len(label) > 64:
        raise ValueError(f"Invalid resolver label for {resolver_id!r}")
    if method != "udp":
        raise ValueError(f"Unsupported resolver probe method: {method!r}")
    if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
        raise ValueError(f"Invalid resolver port for {resolver_id!r}")

    ip_obj = ipaddress.ip_address(address)
    if not allow_private and not ip_obj.is_global:
        raise ValueError(
            f"Resolver {resolver_id!r} must use a public IP address."
        )

    return PublicResolver(
        id=resolver_id,
        label=label,
        address=str(ip_obj),
        port=port,
        method=method,
    )


def parse_configured_resolvers(raw_config, *, allow_private=False):
    """Parse JSON or comma-separated public resolver config."""
    text = (raw_config or "").strip()
    if not text:
        return list(DEFAULT_PUBLIC_RESOLVERS)

    entries = []
    if text.startswith("["):
        parsed = json.loads(text)
        if not isinstance(parsed, list):
            raise ValueError("DNS_COMPARISON_RESOLVERS JSON must be a list.")
        entries = parsed
    else:
        for chunk in text.split(","):
            item = chunk.strip()
            if not item:
                continue
            if "=" in item:
                resolver_id, address = item.split("=", 1)
                entries.append(
                    {
                        "id": resolver_id.strip().lower(),
                        "label": resolver_id.strip(),
                        "address": address.strip(),
                    }
                )
            else:
                raise ValueError(
                    "Comma-separated DNS_COMPARISON_RESOLVERS items must use id=address."
                )

    if not entries:
        raise ValueError("DNS_COMPARISON_RESOLVERS must define at least one resolver.")
    if len(entries) > MAX_COMPARISON_RESOLVERS:
        raise ValueError(
            f"DNS_COMPARISON_RESOLVERS cannot exceed {MAX_COMPARISON_RESOLVERS} resolvers."
        )

    validated = [
        _validate_resolver_entry(entry, allow_private=allow_private)
        for entry in entries
    ]
    if len({item.id for item in validated}) != len(validated):
        raise ValueError("Duplicate resolver ids in DNS_COMPARISON_RESOLVERS.")
    return validated


def get_configured_resolvers(resolver_ids=None, *, env_value=None):
    """Return the configured public resolvers, optionally filtered by id."""
    raw = os.environ.get("DNS_COMPARISON_RESOLVERS") if env_value is None else env_value
    if raw and str(raw).strip():
        try:
            configured = parse_configured_resolvers(raw)
        except Exception:
            logger.warning(
                "Invalid DNS_COMPARISON_RESOLVERS configuration; using default public resolvers."
            )
            configured = list(DEFAULT_PUBLIC_RESOLVERS)
    else:
        configured = list(DEFAULT_PUBLIC_RESOLVERS)

    if resolver_ids is None:
        return configured

    by_id = {resolver.id: resolver for resolver in configured}
    selected = []
    seen = set()
    for raw_id in resolver_ids:
        resolver_id = str(raw_id).strip().lower()
        if not resolver_id:
            continue
        if resolver_id not in by_id:
            raise UnknownResolverError(resolver_id)
        if resolver_id not in seen:
            selected.append(by_id[resolver_id])
            seen.add(resolver_id)

    return selected or configured


def _build_dns_a_query(hostname, txid):
    """Build a minimal RFC 1035 UDP DNS A-record query without caching payloads."""
    header = struct.pack("!HHHHHH", txid, 0x0100, 1, 0, 0, 0)
    labels = b"".join(
        bytes([len(part)]) + part.encode("ascii")
        for part in hostname.rstrip(".").split(".")
        if part
    )
    question = labels + b"\x00" + struct.pack("!HH", 1, 1)
    return header + question


def _parse_dns_response(payload, expected_txid):
    """Return RCODE for a matching DNS response packet, or None if invalid."""
    if not isinstance(payload, (bytes, bytearray)) or len(payload) < 12:
        return None
    txid, flags, _qd, _an, _ns, _ar = struct.unpack("!HHHHHH", payload[:12])
    if txid != expected_txid:
        return None
    is_response = bool(flags & 0x8000)
    if not is_response:
        return None
    return flags & 0x0F


def _classify_rcode(rcode):
    if rcode is None:
        return "invalid_response"
    if rcode == 3:
        return "not_found"
    if rcode in (2, 5):
        return "resolver_unavailable"
    return "unknown"


def probe_resolver_udp(
    resolver,
    hostname=DNS_TEST_HOSTNAME,
    timeout_seconds=DNS_COMPARISON_TIMEOUT_SECONDS,
    socket_factory=socket.socket,
):
    """Send a bounded-timeout UDP DNS query to `resolver` and classify the outcome."""
    txid = secrets.randbelow(65536)
    query = _build_dns_a_query(hostname, txid)
    ip_obj = ipaddress.ip_address(resolver.address)
    family = socket.AF_INET6 if ip_obj.version == 6 else socket.AF_INET
    deadline = time.perf_counter() + timeout_seconds

    sock = socket_factory(family, socket.SOCK_DGRAM)
    try:
        sock.settimeout(timeout_seconds)
        sock.sendto(query, (resolver.address, resolver.port))
        while True:
            remaining = deadline - time.perf_counter()
            if remaining <= 0:
                raise TimeoutError("DNS resolver probe timed out.")
            sock.settimeout(remaining)
            payload, _addr = sock.recvfrom(512)
            rcode = _parse_dns_response(payload, txid)
            if rcode is None:
                # Ignore unmatched or malformed packets until a valid reply or timeout.
                if isinstance(payload, (bytes, bytearray)) and len(payload) >= 12:
                    resp_txid = struct.unpack("!H", payload[:2])[0]
                    if resp_txid != txid:
                        continue
                return {"status": "failed", "failure_category": "invalid_response"}
            if rcode == 0:
                return {"status": "ok", "failure_category": None}
            return {"status": "failed", "failure_category": _classify_rcode(rcode)}
    finally:
        try:
            sock.close()
        except Exception:
            pass


def _probe_single_resolver(resolver, hostname, timeout_seconds, probe):
    entry = {
        "id": resolver.id,
        "resolver": resolver.label,
        "method": resolver.method,
        "status": "failed",
        "duration_ms": None,
        "failure_category": None,
    }

    if not _COMPARISON_SLOTS.acquire(blocking=False):
        entry["failure_category"] = "capacity_exhausted"
        return entry

    started = time.perf_counter()
    try:
        future = _COMPARISON_EXECUTOR.submit(probe, resolver, hostname, timeout_seconds)
    except Exception:
        _COMPARISON_SLOTS.release()
        entry["failure_category"] = "unknown"
        return entry

    future.add_done_callback(lambda _: _COMPARISON_SLOTS.release())

    try:
        outcome = future.result(timeout=timeout_seconds)
    except FutureTimeout:
        entry["failure_category"] = "timeout"
        return entry
    except (TimeoutError, socket.timeout):
        entry["failure_category"] = "timeout"
        return entry
    except OSError:
        entry["failure_category"] = "unreachable"
        return entry
    except Exception:
        entry["failure_category"] = "unknown"
        return entry

    elapsed_ms = round((time.perf_counter() - started) * 1000, 2)
    if isinstance(outcome, dict):
        status = outcome.get("status")
        if status == "ok":
            raw_duration = outcome.get("duration_ms", elapsed_ms)
            entry["status"] = "ok"
            entry["duration_ms"] = (
                round(float(raw_duration), 2)
                if isinstance(raw_duration, (int, float))
                and not isinstance(raw_duration, bool)
                and math.isfinite(float(raw_duration))
                and raw_duration >= 0
                else elapsed_ms
            )
            entry["failure_category"] = None
            return entry

        entry["status"] = "failed"
        entry["duration_ms"] = None
        entry["failure_category"] = outcome.get("failure_category") or "unknown"
        return entry

    entry["status"] = "ok"
    entry["duration_ms"] = elapsed_ms
    entry["failure_category"] = None
    return entry


def compare_dns_resolvers(
    resolvers=None,
    resolver_ids=None,
    timeout_seconds=DNS_COMPARISON_TIMEOUT_SECONDS,
    hostname=DNS_TEST_HOSTNAME,
    probe=None,
):
    """Compare response times across public resolvers with bounded timeouts.

    Never stores query contents, never exposes private DNS data, and keeps
    timeout/unreachable durations as None (unavailable) rather than 0 ms.
    """
    bounded_timeout = max(
        MIN_COMPARISON_TIMEOUT_SECONDS,
        min(MAX_COMPARISON_TIMEOUT_SECONDS, float(timeout_seconds)),
    )

    if resolvers is not None:
        target_resolvers = [
            _validate_resolver_entry(r, allow_private=True) for r in resolvers
        ]
    else:
        target_resolvers = get_configured_resolvers(resolver_ids=resolver_ids)

    probe_fn = probe or probe_resolver_udp
    measured_at = datetime.now(timezone.utc).isoformat()

    if len(target_resolvers) <= 1:
        results = [
            _probe_single_resolver(r, hostname, bounded_timeout, probe_fn)
            for r in target_resolvers
        ]
    else:
        # Probe the small configured set concurrently so total latency is bounded
        # by one timeout interval rather than summing across all resolvers.
        with ThreadPoolExecutor(
            max_workers=len(target_resolvers),
            thread_name_prefix="dns-compare-fanout",
        ) as fanout:
            futures = [
                fanout.submit(
                    _probe_single_resolver, r, hostname, bounded_timeout, probe_fn
                )
                for r in target_resolvers
            ]
            results = [future.result() for future in futures]

    succeeded = [
        item for item in results
        if item["status"] == "ok" and item["duration_ms"] is not None
    ]
    fastest = min(succeeded, key=lambda item: item["duration_ms"]) if succeeded else None

    return {
        "check": "dns_comparison",
        "measured_at": measured_at,
        "timeout_seconds": bounded_timeout,
        "note": DNS_COMPARISON_NOTE,
        "resolvers": results,
        "summary": {
            "total": len(results),
            "succeeded": len(succeeded),
            "failed": len(results) - len(succeeded),
            "fastest_resolver": fastest["resolver"] if fastest else None,
            "fastest_duration_ms": fastest["duration_ms"] if fastest else None,
        },
    }
