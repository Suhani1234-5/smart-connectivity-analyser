from fastapi import BackgroundTasks, FastAPI, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder

from fastapi.exceptions import RequestValidationError

from fastapi.middleware.cors import CORSMiddleware

from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)
from fastapi import Query
from backend.diagnostic_profiles import (
    DEFAULT_PACKET_COUNT,
    UnknownProfileError,
    build_profile_result,
    get_profile,
    list_profiles,
)
from backend.forecasting import (
    generate_connectivity_forecast,
    parse_horizons,
)
from backend.timestamps import (
    current_utc_timestamp,
    to_canonical_utc,
    utc_day_start,
)
from pathlib import Path
from backend.protocol_diagnostics import detect_network_protocols

import asyncio
import sqlite3
from contextlib import closing, contextmanager
import json
import hmac
import logging
import math
import ipaddress
import sys

import platform
import socket
import subprocess
import time

import re

import statistics
import os
from datetime import date, datetime, timedelta, timezone

from backend.dns_check import (
    DNS_COMPARISON_TIMEOUT_SECONDS,
    MAX_COMPARISON_TIMEOUT_SECONDS,
    MIN_COMPARISON_TIMEOUT_SECONDS,
    UnknownResolverError,
    check_dns,
    compare_dns_resolvers,
    get_configured_resolvers,
)

from backend.network_thresholds import (
    THRESHOLD_UNITS,
    InvalidNetworkThresholds,
    classify_network_quality,
    evaluate_network_alerts,
    get_default_thresholds,
    validate_network_thresholds,
)

try:
    import psutil
except ImportError:  # Automatic diagnostics must remain available without interface metadata.
    psutil = None

logger = logging.getLogger(__name__)

# ============================================================
# AI MODEL IMPORTS
# ============================================================

AI_BACKEND_DIR = Path(__file__).resolve().parent
if str(AI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(AI_BACKEND_DIR))

from anomaly_explanation import build_anomaly_explanation
from history_lock import history_write_lock

try:
    import torch
    from anomaly_calibration import load_calibration, resolve_artifact_set
    from ai_engine import (
        FEATURES,
        SEQUENCE_LENGTH,
        ConnectivityPredictor,
        TransformerAutoencoder,
        load_network_data,
        normalize_values,
        denormalize_value,
        calibrate_anomaly_model,
    )
    from anomaly_calibration import CalibrationConfig
    from final_predictor import (
        final_predictor,
        FINAL_PREDICTOR_READY,
    )
except Exception as error:
    torch = None
    AI_IMPORT_ERROR = str(error)
    FEATURES = ()
    SEQUENCE_LENGTH = 8
    ConnectivityPredictor = None
    TransformerAutoencoder = None
    load_network_data = lambda: []
    normalize_values = None
    denormalize_value = None
    calibrate_anomaly_model = None
    CalibrationConfig = None
    final_predictor = None
    FINAL_PREDICTOR_READY = False
else:
    AI_IMPORT_ERROR = None






# ============================================================

# APPLICATION

# ============================================================



app = FastAPI(

    title="Smart Internet Connectivity Analyser",

    version="1.0.0"

)





# Restrict browser access to the local frontend by default. Additional
# trusted origins can be supplied as a comma-separated environment variable.
DEFAULT_CORS_ORIGINS = (
    "http://127.0.0.1:8000",
    "http://localhost:8000",
)
CORS_ALLOWED_ORIGINS = tuple(
    dict.fromkeys(
        origin.strip()
        for origin in (
            *DEFAULT_CORS_ORIGINS,
            *os.getenv("CORS_ALLOWED_ORIGINS", "").split(","),
        )
        if origin.strip()
    )
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(CORS_ALLOWED_ORIGINS),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)



# ============================================================
# VALIDATION ERRORS
# ============================================================

def make_json_safe(value):
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)

    if isinstance(value, dict):
        return {key: make_json_safe(item) for key, item in value.items()}

    if isinstance(value, list):
        return [make_json_safe(item) for item in value]

    return value


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request, exc):
    # Same response as FastAPI's default handler. Rejected NaN or
    # Infinity inputs are echoed as strings, since they cannot be
    # encoded as JSON and would otherwise cause a 500 error.
    return JSONResponse(
        status_code=422,
        content={"detail": make_json_safe(jsonable_encoder(exc.errors()))},
    )





# ============================================================

# PATHS

# ============================================================



BASE_DIR = Path(__file__).resolve().parent.parent



DB_PATH = BASE_DIR / "network_history.db"



INDEX_FILE = BASE_DIR / "index.html"


# ============================================================
# STATIC FRONTEND FILES
# ============================================================

CSS_DIR = BASE_DIR / "css"
JS_DIR = BASE_DIR / "js"

app.mount(
    "/css",
    StaticFiles(directory=str(CSS_DIR)),
    name="css"
)

app.mount(
    "/js",
    StaticFiles(directory=str(JS_DIR)),
    name="js"
)



# ============================================================
# AI MODEL STATE
# ============================================================

AI_MODEL_DIR = BASE_DIR / "backend" / "models"
AI_PREDICTION_MODEL_PATH = AI_MODEL_DIR / "connectivity_predictor.pt"
AI_ANOMALY_MODEL_PATH = AI_MODEL_DIR / "anomaly_autoencoder.pt"
AI_SCALER_PATH = AI_MODEL_DIR / "scaler.json"
AI_CALIBRATION_PATH = AI_MODEL_DIR / "anomaly_calibration.json"
# Versioned, atomically published model + scaler + calibration sets
# (issue #40). Preferred over the flat legacy files above.
AI_ANOMALY_ARTIFACT_DIR = AI_MODEL_DIR / "anomaly"

LEGACY_THRESHOLD_METHOD = "mean_std(k=2) on training records"
# Used only when no threshold has been set at all.
DEFAULT_ANOMALY_THRESHOLD = 0.05

ai_prediction_model = None
ai_anomaly_model = None
ai_scaler = None
ai_anomaly_threshold = None
# How the served threshold was obtained (issue #40).
ai_anomaly_threshold_info = {
    "source": None,
    "method": None,
    "calibration": None,
    "calibration_message": None,
    "artifact_version": None,
    "artifact_message": None,
}

# Serialize recalibration requests so two dashboard clicks cannot publish
# competing artifact sets at the same time.
ANOMALY_CALIBRATION_LOCK = asyncio.Lock()

# Recalibration is an administrative operation: configure a strong secret in
# ANOMALY_CALIBRATION_TOKEN and keep it out of the public frontend bundle.
ANOMALY_CALIBRATION_WINDOW_SECONDS = 15 * 60
ANOMALY_CALIBRATION_MAX_REQUESTS = 1
_anomaly_calibration_requests = {}


def authorize_anomaly_calibration(request):
    expected_token = os.getenv("ANOMALY_CALIBRATION_TOKEN", "")
    supplied_token = request.headers.get("X-Anomaly-Calibration-Token", "")
    if not expected_token:
        raise HTTPException(
            status_code=503,
            detail="Anomaly recalibration is disabled until an administrator configures ANOMALY_CALIBRATION_TOKEN.",
        )
    if not supplied_token or not hmac.compare_digest(supplied_token, expected_token):
        raise HTTPException(status_code=401, detail="A valid recalibration token is required.")

    client_host = request.client.host if request.client else "unknown"
    now = time.monotonic()
    recent = [
        timestamp
        for timestamp in _anomaly_calibration_requests.get(client_host, [])
        if now - timestamp < ANOMALY_CALIBRATION_WINDOW_SECONDS
    ]
    if len(recent) >= ANOMALY_CALIBRATION_MAX_REQUESTS:
        retry_after = max(
            1,
            int(ANOMALY_CALIBRATION_WINDOW_SECONDS - (now - recent[0])),
        )
        raise HTTPException(
            status_code=429,
            detail="Recalibration is rate limited. Please try again later.",
            headers={"Retry-After": str(retry_after)},
        )
    recent.append(now)
    _anomaly_calibration_requests[client_host] = recent


def legacy_training_threshold(errors):
    """Pre-calibration threshold: mean + 2 std of in-sample errors."""

    if not errors:
        return DEFAULT_ANOMALY_THRESHOLD
    mean_error = sum(errors) / len(errors)
    variance = sum(
        (value - mean_error) ** 2
        for value in errors
    ) / len(errors)
    return mean_error + 2.0 * math.sqrt(variance)


def load_ai_models():
    global ai_prediction_model
    global ai_anomaly_model
    global ai_scaler
    global ai_anomaly_threshold
    global ai_anomaly_threshold_info

    if torch is None:
        return False, f"PyTorch/AI import failed: {AI_IMPORT_ERROR}"

    # Prefer the published artifact set: its model, scaler and calibration
    # were written together and verified against the manifest hashes.
    artifact_set, artifact_message = resolve_artifact_set(AI_ANOMALY_ARTIFACT_DIR)
    if artifact_set is not None:
        model_path = artifact_set["model"]
        scaler_path = artifact_set["scaler"]
        calibration_path = artifact_set["calibration"]
        artifact_version = artifact_set["version"]
    else:
        if artifact_message:
            logger.warning(
                "Ignoring published anomaly artifacts: %s", artifact_message
            )
        model_path = AI_ANOMALY_MODEL_PATH
        scaler_path = AI_SCALER_PATH
        calibration_path = AI_CALIBRATION_PATH
        artifact_version = None

    required = [
        model_path,
        scaler_path,
    ]

    missing = [str(path) for path in required if not path.exists()]
    if missing:
        return False, f"Missing AI files: {', '.join(missing)}"

    try:
        with open(scaler_path, "r", encoding="utf-8") as file:
            ai_scaler = json.load(file)

        ai_anomaly_model = TransformerAutoencoder()
        ai_anomaly_model.load_state_dict(
            torch.load(
                model_path,
                map_location="cpu",
                weights_only=True,
            )
        )
        ai_anomaly_model.eval()

        # Prefer the validation-calibrated threshold, but only when it
        # was computed for exactly this model file and scaler.
        calibration, reason = load_calibration(
            calibration_path,
            model_path,
            ai_scaler,
            FEATURES,
        )
        if calibration is not None:
            ai_anomaly_threshold = calibration["threshold"]
            ai_anomaly_threshold_info = {
                "source": "validation_calibration",
                "method": calibration.get("method"),
                "calibration": {
                    "validation_records": calibration.get("validation_records"),
                    "training_records": calibration.get("training_records"),
                    "validation_period": calibration.get("validation_period"),
                    "created_at": calibration.get("created_at"),
                },
                "calibration_message": None,
                "artifact_version": artifact_version,
                "artifact_message": artifact_message,
            }
            return True, "AI anomaly model and final prediction model loaded successfully."

        if calibration_path.exists():
            logger.warning("Ignoring anomaly calibration: %s", reason)

        # Legacy fallback: reconstruction errors on the stored records,
        # which may include the records the model was trained on.
        data = load_network_data()
        errors = []

        with torch.no_grad():
            for item in data:
                normalized = normalize_values(item["values"], ai_scaler)
                sample = torch.tensor(
                    normalized,
                    dtype=torch.float32,
                ).reshape(1, 1, len(FEATURES))

                reconstructed = ai_anomaly_model(sample)
                target = sample[:, -1, :]
                error_value = torch.mean(
                    (reconstructed - target) ** 2
                ).item()
                errors.append(error_value)

        ai_anomaly_threshold = legacy_training_threshold(errors)
        ai_anomaly_threshold_info = {
            "source": "legacy_training_errors" if errors else "default",
            "method": LEGACY_THRESHOLD_METHOD if errors else "fixed 0.05",
            "calibration": None,
            "calibration_message": reason,
            "artifact_version": artifact_version,
            "artifact_message": artifact_message,
        }

        return True, "AI anomaly model and final prediction model loaded successfully."

    except Exception as error:
        ai_prediction_model = None
        ai_anomaly_model = None
        ai_scaler = None
        ai_anomaly_threshold = None
        ai_anomaly_threshold_info = {
            "source": None,
            "method": None,
            "calibration": None,
            "calibration_message": None,
            "artifact_version": None,
            "artifact_message": None,
        }
        return False, f"AI model loading failed: {error}"



# ============================================================

# DATABASE

# ============================================================



def get_connection():

    connection = sqlite3.connect(DB_PATH)



    connection.row_factory = sqlite3.Row

    # canonical_utc(timestamp) lets queries filter and sort stored values,
    # including legacy formats, by their real UTC instant (issue #39).
    connection.create_function(
        "canonical_utc", 1, to_canonical_utc, deterministic=True
    )

    return connection


def get_retention_cutoff():
    """Return the configured UTC retention cutoff, or None when unconfigured.

    A missing settings row or NULL retention_days means retention is disabled.
    Database/settings read failures must propagate so callers never silently
    fall back to unfiltered history (issue #126).
    """
    with history_database(HISTORY_RETENTION_READ_ERROR) as connection:
        row = connection.execute(
            "SELECT retention_days FROM network_history_settings WHERE id = 1"
        ).fetchone()

    if row is None or row["retention_days"] is None:
        return None

    return to_canonical_utc(
        (datetime.now(timezone.utc) - timedelta(days=int(row["retention_days"]))).isoformat()
    )


logger = logging.getLogger(__name__)

HISTORY_READ_ERROR = "Could not load network history. Please try again later."
HISTORY_SAVE_ERROR = "Could not save the network test. Please try again later."
HISTORY_DELETE_ERROR = "Could not delete network history. Please try again later."
HISTORY_RETENTION_READ_ERROR = "Could not load history retention settings. Please try again later."
HISTORY_RETENTION_UPDATE_ERROR = "Could not update history retention settings. Please try again later."
HISTORY_RETENTION_CLEANUP_ERROR = "Could not clean up expired network history."
HISTORY_RETENTION_MAX_DAYS = 3650
HISTORY_RETENTION_BATCH_SIZE = 250
HISTORY_RETENTION_MAX_BATCHES = 4


@contextmanager
def history_database(error_message):
    """Open a history database connection and always close it.

    SQLite errors are logged with full details on the server and returned to
    the client as a 500 response with a fixed, user-friendly message, so
    internal error text and file paths are not exposed.
    """
    connection = None
    try:
        connection = get_connection()
        yield connection
    except sqlite3.Error:
        logger.exception("Network history database error: %s", error_message)
        raise HTTPException(status_code=500, detail=error_message)
    finally:
        if connection is not None:
            connection.close()





def initialize_database():
    """Create the local history table and always release the SQLite connection."""
    connection = None
    try:
        # DB_PATH is anchored to the project directory, not the process CWD.
        # Ensure a configured/nested local data directory exists before opening it.
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        connection = get_connection()
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS network_tests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                download_mbps REAL,
                upload_mbps REAL,
                ping_ms REAL,
                jitter_ms REAL,
                packet_loss REAL,
                network_type TEXT,
                connectivity_score REAL,
                latitude REAL,
                longitude REAL
            )
            """
        )
        # Keep this index independent of application-registered SQLite
        # functions: tools and legacy clients may open the database directly.
        connection.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_network_tests_timestamp_id
            ON network_tests(timestamp, id)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS network_history_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                retention_days INTEGER CHECK (
                    retention_days IS NULL OR retention_days BETWEEN 1 AND 3650
                )
            )
            """
        )

        connection.execute(
            """
            INSERT OR IGNORE INTO network_history_settings (id, retention_days)
            VALUES (1, NULL)
            """
        )

        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS network_alert_thresholds (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                latency_ms REAL NOT NULL CHECK (latency_ms BETWEEN 0 AND 5000),
                jitter_ms REAL NOT NULL CHECK (jitter_ms BETWEEN 0 AND 1000),
                packet_loss_percent REAL NOT NULL CHECK (packet_loss_percent BETWEEN 0 AND 100)
            )
            """
        )
        connection.execute(
            """
            INSERT OR IGNORE INTO network_alert_thresholds
                (id, latency_ms, jitter_ms, packet_loss_percent)
            VALUES (1, 100, 20, 2)
            """
        )

        connection.commit()

    except (OSError, sqlite3.Error):
        if connection is not None:
            try:
                connection.rollback()
            except sqlite3.Error:
                logger.exception(
                    "Could not roll back network history initialization"
                )

        logger.exception(
            "Could not initialize local network history database at %s",
            DB_PATH,
        )
        raise

    finally:
        if connection is not None:
            connection.close()





initialize_database()


def get_network_thresholds():
    """Read the single persisted alert-threshold configuration."""
    connection = get_connection()
    try:
        row = connection.execute(
            """
            SELECT latency_ms, jitter_ms, packet_loss_percent
            FROM network_alert_thresholds
            WHERE id = 1
            """
        ).fetchone()
        if row is None:
            return get_default_thresholds()
        return {
            "latency_ms": float(row["latency_ms"]),
            "jitter_ms": float(row["jitter_ms"]),
            "packet_loss_percent": float(row["packet_loss_percent"]),
        }
    finally:
        connection.close()


def save_network_thresholds(values):
    """Validate before writing so an invalid request never changes saved settings."""
    normalized = validate_network_thresholds(values)
    connection = get_connection()
    try:
        connection.execute(
            """
            INSERT INTO network_alert_thresholds
                (id, latency_ms, jitter_ms, packet_loss_percent)
            VALUES (1, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                latency_ms = excluded.latency_ms,
                jitter_ms = excluded.jitter_ms,
                packet_loss_percent = excluded.packet_loss_percent
            """,
            (
                normalized["latency_ms"],
                normalized["jitter_ms"],
                normalized["packet_loss_percent"],
            ),
        )
        connection.commit()
    finally:
        connection.close()
    return normalized


def reset_network_thresholds():
    return save_network_thresholds(get_default_thresholds())


AI_MODELS_READY, AI_MODELS_MESSAGE = load_ai_models()




# ============================================================

# DATA MODEL

# ============================================================



MEASUREMENT_FIELDS = (
    "download_mbps",
    "upload_mbps",
    "ping_ms",
    "jitter_ms",
    "packet_loss",
    "connectivity_score",
)


class NetworkTest(BaseModel):

    # Reject NaN and Infinity. They cannot be stored or returned
    # as valid JSON, and would break /api/network-history.
    model_config = ConfigDict(allow_inf_nan=False)



    timestamp: str | None = None



    download_mbps: float | None = Field(default=None, ge=0)



    upload_mbps: float | None = Field(default=None, ge=0)



    ping_ms: float | None = Field(default=None, ge=0)



    jitter_ms: float | None = Field(default=None, ge=0)



    packet_loss: float | None = Field(default=None, ge=0, le=100)



    network_type: str | None = Field(default="Unknown", max_length=50)



    connectivity_score: float | None = Field(default=None, ge=0, le=100)



    latitude: float | None = Field(default=None, ge=-90, le=90)



    longitude: float | None = Field(default=None, ge=-180, le=180)



    # Pydantic would otherwise store true/false as 1.0/0.0.
    @field_validator(
        *MEASUREMENT_FIELDS,
        "latitude",
        "longitude",
        mode="before",
    )
    @classmethod
    def reject_boolean_values(cls, value):
        if isinstance(value, bool):
            raise ValueError("Input should be a number, not a boolean")

        return value


    @field_validator("timestamp")
    @classmethod
    def validate_timestamp(cls, value):
        if value is None or not value.strip():
            return None

        # Store one canonical UTC form (issue #39). Offsets are converted
        # to the same instant in UTC; a timestamp without an offset is
        # read as server local time, matching older stored records.
        canonical = to_canonical_utc(value)
        if canonical is None:
            raise ValueError(
                "timestamp must be an ISO 8601 date-time string"
            )

        return canonical


    @model_validator(mode="after")
    def validate_record(self):
        if all(getattr(self, field) is None for field in MEASUREMENT_FIELDS):
            raise ValueError(
                "At least one network measurement is required: "
                + ", ".join(MEASUREMENT_FIELDS)
            )

        if (self.latitude is None) != (self.longitude is None):
            raise ValueError(
                "latitude and longitude must be provided together"
            )

        return self





class DeleteSelectedHistoryRequest(BaseModel):
    ids: list[int] = Field(min_length=1, max_length=5000)

    @field_validator("ids", mode="before")
    @classmethod
    def validate_ids(cls, value):
        if not isinstance(value, list) or not value:
            raise ValueError("ids must be a non-empty list of positive integers")
        if any(
            isinstance(record_id, bool)
            or not isinstance(record_id, int)
            or record_id <= 0
            for record_id in value
        ):
            raise ValueError("ids must contain only positive integers")
        return value


class HistoryRetentionRequest(BaseModel):
    retention_days: int | None = Field(
        default=None,
        ge=1,
        le=HISTORY_RETENTION_MAX_DAYS,
        description="Number of days to keep local history, or null to keep it indefinitely.",
    )


# ============================================================

# ROOT

# ============================================================



@app.get("/")

def root():



    if INDEX_FILE.exists():

        return FileResponse(INDEX_FILE)



    return {

        "message": "Smart Internet Connectivity Analyser API"

    }





# ============================================================

# HEALTH CHECK

# ============================================================



@app.get("/api/health")

def health():



    return {

        "status": "ok",

        "service": "Smart Internet Connectivity Analyser"

    }





# ============================================================
# LIVENESS AND READINESS
# ============================================================
# /api/health/live only reports that the API process is responding.
# /api/health/ready checks that the required SQLite history database is usable.
# Neither endpoint runs network diagnostics, trains models, or loads AI models.


def check_database_ready():
    """Return True when the history database exists and has its table.

    The file is opened read-only, so a probe can never create or change it,
    and every failure is reduced to False so no internal detail can leak.
    """
    try:
        # mode=ro prevents creating or changing the database; timeout=2
        # bounds a locked-database wait; closing() always frees the connection.
        with closing(
            sqlite3.connect(f"{DB_PATH.as_uri()}?mode=ro", uri=True, timeout=2)
        ) as connection:
            # sqlite_master avoids reading or changing any user data.
            row = connection.execute(
                "SELECT 1 FROM sqlite_master "
                "WHERE type = 'table' AND name = 'network_tests'"
            ).fetchone()
        return row is not None
    except Exception:
        # Every failure becomes False so no internal path or error text leaks.
        return False


@app.get("/api/health/live")
def health_live():
    return {"status": "alive"}


@app.get("/api/health/ready")
def health_ready():
    database_ready = check_database_ready()

    body = {
        "status": "ready" if database_ready else "not_ready",
        "checks": {
            "database": "ok" if database_ready else "unavailable",
        },
        "optional": {
            "ai_models": "available" if AI_MODELS_READY else "unavailable",
        },
    }

    # A failed required dependency returns 503 with the same response schema.
    return JSONResponse(status_code=200 if database_ready else 503, content=body)


# ============================================================

@app.get("/api/dns-check")
def dns_check():
    # DNS failure is a measurement result, not a failure of the API itself.
    return check_dns()


@app.get("/api/dns-check/compare")
def dns_check_compare(
    resolvers: str | None = Query(default=None, max_length=256),
    timeout_seconds: float = Query(
        default=DNS_COMPARISON_TIMEOUT_SECONDS,
        ge=MIN_COMPARISON_TIMEOUT_SECONDS,
        le=MAX_COMPARISON_TIMEOUT_SECONDS,
    ),
):
    """Compare response times across configured public DNS resolvers."""
    resolver_ids = None
    if resolvers is not None and resolvers.strip():
        resolver_ids = [item.strip() for item in resolvers.split(",") if item.strip()]
    try:
        return compare_dns_resolvers(
            resolver_ids=resolver_ids,
            timeout_seconds=timeout_seconds,
        )
    except UnknownResolverError as error:
        valid = [item.id for item in get_configured_resolvers()]
        raise HTTPException(
            status_code=400,
            detail={
                "error": f"Unknown DNS resolver '{error}'.",
                "valid_resolvers": valid,
            },
        ) from error
@app.get("/api/network-protocols")
def network_protocols():
    """Report independent IPv4/IPv6 connectivity without changing ping data."""
    return detect_network_protocols()


# SIMPLE PING

# ============================================================



@app.get("/api/ping")

def ping():



    return {

        "message": "Backend is running",

        "status": "ok"

    }




# ============================================================
# PING OUTPUT PARSING
# ============================================================

# Matches one reply's round-trip time on Windows ("time=12ms",
# "time<1ms") and Linux/macOS ("time=12.4 ms").
PING_TIME_PATTERN = re.compile(
    r"time[=<]\s*(\d+(?:\.\d+)?)\s*ms",
    re.IGNORECASE,
)

# Matches the packet-loss summary on Windows ("(0% loss)"),
# Linux ("25% packet loss") and macOS ("0.0% packet loss").
PACKET_LOSS_PATTERN = re.compile(
    r"(\d+(?:\.\d+)?)%\s*(?:packet\s+)?loss",
    re.IGNORECASE,
)

# The summary formats differ slightly across operating systems:
# Windows: "Packets: Sent = 2, Received = 2, Lost = 0"
# Linux:   "4 packets transmitted, 3 received, 25% packet loss"
# macOS:   "2 packets transmitted, 2 packets received, 0.0% packet loss"
WINDOWS_RECEIVED_PATTERN = re.compile(r"\bReceived\s*=\s*(\d+)\b", re.IGNORECASE)
UNIX_RECEIVED_PATTERN = re.compile(
    r"\b\d+\s+packets?\s+transmitted\s*,\s*(\d+)\s+(?:packets?\s+)?received\b",
    re.IGNORECASE,
)


def parse_received_packet_count(output):
    """Return the received-packet count from ping's summary, when present."""
    match = WINDOWS_RECEIVED_PATTERN.search(output) or UNIX_RECEIVED_PATTERN.search(output)
    return int(match.group(1)) if match else None



def parse_ping_output(output):
    """Return (ping_times_ms, packet_loss_percent) from ping output.

    packet_loss_percent is None when no loss summary is found.
    """
    ping_times = [
        float(value)
        for value in PING_TIME_PATTERN.findall(output)
    ]

    loss_match = PACKET_LOSS_PATTERN.search(output)
    packet_loss = float(loss_match.group(1)) if loss_match else None

    return ping_times, packet_loss



# ============================================================
# NETWORK INTERFACE DISCOVERY AND VALIDATION
# ============================================================

def _has_usable_ipv4(addresses):
    """The ping diagnostic targets IPv4, so only IPv4-capable adapters are selectable."""
    for address in addresses:
        if address.family != socket.AF_INET:
            continue
        try:
            parsed = ipaddress.ip_address(address.address)
        except (ValueError, TypeError):
            continue
        if not parsed.is_loopback and not parsed.is_unspecified and not parsed.is_link_local:
            return True
    return False


def discover_network_interfaces():
    """Return only interface names and link state on platforms that support binding."""
    automatic = {
        "id": "auto",
        "name": "Automatic (System default)",
        "status": "active",
        "is_default": True,
    }
    system = platform.system()
    if system not in {"Linux", "Darwin"} or psutil is None:
        return {"supported": False, "interfaces": [automatic], "selected": "auto"}

    try:
        stats = psutil.net_if_stats()
        addresses = psutil.net_if_addrs()
        interfaces = [automatic]

        for name, adapter_addresses in addresses.items():
            if not name or name.lower() in {"lo", "lo0", "loopback"}:
                continue
            if not _has_usable_ipv4(adapter_addresses):
                continue

            adapter_stats = stats.get(name)
            if adapter_stats is None:
                continue

            interfaces.append({
                "id": name,
                "name": name,
                "status": "connected" if adapter_stats.isup else "disconnected",
                "is_default": False,
            })

        return {"supported": True, "interfaces": interfaces, "selected": "auto"}
    except Exception:
        logger.exception("Network interface discovery failed")
        return {"supported": False, "interfaces": [automatic], "selected": "auto"}


def validate_network_interface(interface_name=None):
    """Return 'auto' or a currently-up, IPv4-capable interface identifier."""
    if interface_name is None or str(interface_name).strip().lower() in {"", "auto", "default"}:
        return "auto"

    requested = str(interface_name).strip()
    discovery = discover_network_interfaces()
    if not discovery.get("supported"):
        raise HTTPException(
            status_code=400,
            detail="Selecting a network interface is not supported on this platform. Omit the interface parameter to use automatic routing.",
        )

    match = next(
        (item for item in discovery.get("interfaces", []) if item.get("id") == requested),
        None,
    )
    if match is None:
        raise HTTPException(
            status_code=400,
            detail=f"Network interface '{requested}' is no longer available. Refresh the interface list or use Automatic (System default).",
        )
    if match.get("status") != "connected":
        raise HTTPException(
            status_code=400,
            detail=f"Network interface '{requested}' is disconnected. Reconnect it or use Automatic (System default).",
        )
    return match["id"]


@app.get("/api/network-interfaces")
def get_network_interfaces():
    """List selectable adapters without returning IP or hardware addresses."""
    return discover_network_interfaces()


def build_ping_command(target, packet_count, timeout_seconds, system, interface=None):
    """Build an IPv4 ping command, optionally bound to a supported interface."""
    selected = interface not in (None, "", "auto", "default")
    if selected and system not in {"Linux", "Darwin"}:
        raise ValueError(f"Interface binding is not supported by this platform's IPv4 ping command: {system}")

    if system == "Windows":
        return [
            "ping",
            "-n", str(packet_count),
            "-w", str(timeout_seconds * 1000),
            target,
        ]

    if system == "Darwin":
        command = [
            "ping",
            "-c", str(packet_count),
            "-W", str(timeout_seconds * 1000),
        ]
        if selected:
            command.extend(["-b", interface])
        command.append(target)
        return command

    command = [
        "ping",
        "-c", str(packet_count),
        "-W", str(timeout_seconds),
    ]
    if selected:
        command.extend(["-I", interface])
    command.append(target)
    return command


TCP_PROBE_PORT = 443


def measure_tcp_probes(target, packet_count, timeout_seconds, port=TCP_PROBE_PORT):
    """Time TCP connection attempts; return the successful times in ms.

    Used when the ping command cannot run (for example on hosted servers
    without a ping binary or ICMP permission). A TCP handshake needs no
    special privileges and takes about one network round trip. Each
    failed or timed-out attempt counts as a lost probe.
    """
    probe_times = []
    for _ in range(packet_count):
        start = time.perf_counter()
        try:
            with socket.create_connection((target, port), timeout=timeout_seconds):
                pass
        except OSError:
            continue
        probe_times.append(round((time.perf_counter() - start) * 1000, 2))
    return probe_times


def measure_with_tcp_fallback(target, packet_count, timeout_seconds, ping_error):
    """Measure with TCP probes after ping failed with ping_error."""
    probe_times = measure_tcp_probes(target, packet_count, timeout_seconds)

    # Every probe failing could be an outage or blocked outbound traffic,
    # so report that nothing could be measured instead of a 100% loss.
    if not probe_times:
        raise HTTPException(
            status_code=503,
            detail=(
                f"{ping_error} The TCP fallback probes to "
                f"{target}:{TCP_PROBE_PORT} also failed, so packet loss "
                "could not be measured."
            ),
        )

    packet_loss = ((packet_count - len(probe_times)) / packet_count) * 100
    return summarize_ping(target, packet_count, probe_times, packet_loss, "tcp")



def build_ping_result(target, packet_count, output, stderr=""):
    """Convert ping output into the legacy network-quality response shape."""
    ping_times, packet_loss = parse_ping_output(output)

    if not ping_times and packet_loss is None:
        reason = stderr.strip() or "ping produced no output"
        raise HTTPException(
            status_code=503, detail=f"Ping measurement failed: {reason}"
        )

    # The summary is authoritative for packet counts.
    reported_received = parse_received_packet_count(output)
    received_count = (
        reported_received if reported_received is not None else len(ping_times)
    )

    if packet_loss is None:
        packet_loss = ((packet_count - received_count) / packet_count) * 100

    result = summarize_ping(target, packet_count, ping_times, packet_loss, "icmp")
    result["packets_received"] = received_count
    return result


def measure_ping(packet_count=DEFAULT_PACKET_COUNT, interface=None):
    """Run ping, optionally bound to a validated adapter.

    TCP fallback is retained for automatic mode only.
    """
    target = "1.1.1.1"
    timeout_seconds = 2
    selected_interface = validate_network_interface(interface)

    command = build_ping_command(
        target,
        packet_count,
        timeout_seconds,
        platform.system(),
        interface=selected_interface,
    )

    subprocess_timeout = max(30, packet_count * 2 + 10)

    try:
        process = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=subprocess_timeout,
        )

        if selected_interface != "auto":
            validate_network_interface(selected_interface)

    except HTTPException:
        raise

    except FileNotFoundError:
        if selected_interface != "auto":
            raise HTTPException(
                status_code=503,
                detail=(
                    "The ping command is not available; selected-interface "
                    "diagnostics cannot run without it."
                ),
            )

        return measure_with_tcp_fallback(
            target,
            packet_count,
            timeout_seconds,
            "The ping command is not available on this server.",
        )

    except subprocess.TimeoutExpired:
        if selected_interface != "auto":
            validate_network_interface(selected_interface)

        raise HTTPException(
            status_code=504,
            detail="Ping measurement timed out.",
        )

    except Exception as error:
        if selected_interface != "auto":
            validate_network_interface(selected_interface)

        raise HTTPException(
            status_code=500,
            detail=f"Ping measurement failed: {error}",
        )

    try:
        return build_ping_result(
            target, packet_count, process.stdout, process.stderr
        )

    except HTTPException as error:
        if error.status_code != 503:
            raise

        if selected_interface != "auto":
            validate_network_interface(selected_interface)
            raise HTTPException(
                status_code=503,
                detail=(
                    f"Ping measurement failed on interface "
                    f"'{selected_interface}': {error.detail}. "
                    "TCP fallback is disabled because it cannot be bound "
                    "to the selected interface."
                ),
            )

        return measure_with_tcp_fallback(
            target, packet_count, timeout_seconds, error.detail
        )

async def _stop_ping_process(process):
    """Terminate and reap a child ping process when a stream is cancelled."""
    if process is None or process.returncode is not None:
        return
    try:
        process.kill()
    except ProcessLookupError:
        pass
    await process.wait()


async def measure_tcp_probes_async(
    target, packet_count, timeout_seconds, port=TCP_PROBE_PORT
):
    """Measure TCP connection latency without blocking the SSE event loop."""
    probe_times = []

    for _ in range(packet_count):
        started = time.perf_counter()
        writer = None
        succeeded = False

        try:
            _, writer = await asyncio.wait_for(
                asyncio.open_connection(target, port),
                timeout=timeout_seconds,
            )
            succeeded = True
        except (OSError, asyncio.TimeoutError):
            pass
        finally:
            if writer is not None:
                writer.close()
                try:
                    await asyncio.wait_for(writer.wait_closed(), timeout=1)
                except (OSError, asyncio.TimeoutError):
                    pass

        if succeeded:
            probe_times.append(round((time.perf_counter() - started) * 1000, 2))

    return probe_times


async def measure_with_tcp_fallback_async(
    target, packet_count, timeout_seconds, ping_error
):
    """Provide the same TCP fallback as measure_ping without blocking the event loop."""
    probe_times = await measure_tcp_probes_async(
        target, packet_count, timeout_seconds
    )

    if not probe_times:
        raise HTTPException(
            status_code=503,
            detail=(
                f"{ping_error} The TCP fallback probes to "
                f"{target}:{TCP_PROBE_PORT} also failed, so packet loss "
                "could not be measured."
            ),
        )

    packet_loss = ((packet_count - len(probe_times)) / packet_count) * 100
    return summarize_ping(target, packet_count, probe_times, packet_loss, "tcp")


async def measure_ping_async(packet_count=DEFAULT_PACKET_COUNT, interface=None):
    """Run ping asynchronously so an SSE disconnect can cancel its child."""
    target = "1.1.1.1"
    timeout_seconds = 2
    selected_interface = validate_network_interface(interface)
    command = (
        build_ping_command(target, packet_count, timeout_seconds, platform.system())
        if selected_interface == "auto"
        else build_ping_command(
            target,
            packet_count,
            timeout_seconds,
            platform.system(),
            interface=selected_interface,
        )
    )
    subprocess_timeout = max(30, packet_count * 2 + 10)
    process = None

    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(
            process.communicate(),
            timeout=subprocess_timeout,
        )
        if selected_interface != "auto":
            validate_network_interface(selected_interface)
    except HTTPException:
        raise
    except FileNotFoundError:
        if selected_interface != "auto":
            raise HTTPException(
                status_code=503,
                detail=(
                    "The ping command is not available; selected-interface "
                    "diagnostics cannot run without it."
                ),
            )
        return await measure_with_tcp_fallback_async(
            target, packet_count, timeout_seconds,
            "The ping command is not available on this server.",
        )
    except asyncio.TimeoutError:
        await _stop_ping_process(process)
        if selected_interface != "auto":
            validate_network_interface(selected_interface)
        raise HTTPException(status_code=504, detail="Ping measurement timed out.")
    except asyncio.CancelledError:
        await _stop_ping_process(process)
        raise
    except Exception as error:
        await _stop_ping_process(process)
        if selected_interface != "auto":
            validate_network_interface(selected_interface)
        raise HTTPException(
            status_code=500, detail="Ping measurement failed."
        ) from error

    try:
        return build_ping_result(
            target,
            packet_count,
            stdout.decode("utf-8", errors="replace"),
            stderr.decode("utf-8", errors="replace"),
        )
    except HTTPException as error:
        if error.status_code != 503:
            raise
        if selected_interface != "auto":
            validate_network_interface(selected_interface)
            raise HTTPException(
                status_code=503,
                detail=(
                    f"Ping measurement failed on interface "
                    f"'{selected_interface}': {error.detail}. "
                    "TCP fallback is disabled because it cannot be bound "
                    "to the selected interface."
                ),
            )
        return await measure_with_tcp_fallback_async(
            target, packet_count, timeout_seconds, error.detail
        )


def encode_sse_event(event, payload):
    """Encode one named server-sent event using the browser EventSource format."""
    return (
        f"event: {event}\n"
        f"data: {json.dumps(payload, separators=(',', ':'), ensure_ascii=False)}\n\n"
    )


async def diagnostic_progress_events(request, profile_id=None, interface=None):
    """Yield truthful progress for the backend ping and cancel it on disconnect."""
    yield "retry: 0\n\n"
    profile = get_profile(profile_id) if profile_id else None
    packet_count = profile.packet_count if profile else DEFAULT_PACKET_COUNT

    yield encode_sse_event("progress", {
        "stage": "ping",
        "status": "started",
        "completed": [],
    })

    # Preserve the single-argument call signature when no interface was supplied.
    measure_coro = (
        measure_ping_async(packet_count)
        if interface is None
        else measure_ping_async(packet_count, interface=interface)
    )
    task = asyncio.create_task(measure_coro)
    last_heartbeat = asyncio.get_running_loop().time()
    try:
        while not task.done():
            await asyncio.wait({task}, timeout=0.25)
            if await request.is_disconnected():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                return

            now = asyncio.get_running_loop().time()
            if now - last_heartbeat >= 5:
                yield ": keep-alive\n\n"
                last_heartbeat = now

        ping_result = task.result()
        result = build_profile_result(profile, ping_result) if profile else ping_result
        yield encode_sse_event("progress", {
            "stage": "ping",
            "status": "completed",
            "completed": ["ping"],
        })
        yield encode_sse_event("result", result)
        yield encode_sse_event("done", {"status": "completed"})
    except HTTPException as error:
        yield encode_sse_event("progress", {
            "stage": "ping",
            "status": "failed",
            "completed": [],
        })
        yield encode_sse_event("failure", {
            "status_code": error.status_code,
            "detail": error.detail,
        })
        yield encode_sse_event("done", {"status": "failed"})
    except asyncio.CancelledError:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        raise
    except Exception:
        logger.exception("Streaming network diagnostic failed")
        yield encode_sse_event("progress", {
            "stage": "ping",
            "status": "failed",
            "completed": [],
        })
        yield encode_sse_event("failure", {
            "status_code": 500,
            "detail": "Network diagnostic failed.",
        })
        yield encode_sse_event("done", {"status": "failed"})


def summarize_ping(target, packet_count, ping_times, packet_loss, method):
    """Build network-quality measurements and apply persisted warning thresholds."""
    thresholds = get_network_thresholds()
    if len(ping_times) == 0:
        return {
            "target": target,
            "packets_sent": packet_count,
            "packets_received": 0,
            "packet_loss": 100.0,
            "ping_ms": None,
            "min_ping_ms": None,
            "max_ping_ms": None,
            "jitter_ms": None,
            "status": "unreachable",
            "method": method,
            "thresholds": thresholds,
            "alerts": [],
        }

    average_ping = statistics.mean(ping_times)

    # Jitter: mean absolute difference between consecutive replies.
    if len(ping_times) >= 2:
        jitter = statistics.mean(
            abs(ping_times[i] - ping_times[i - 1])
            for i in range(1, len(ping_times))
        )
    else:
        jitter = 0.0

    metrics = {
        "latency_ms": round(average_ping, 2),
        "jitter_ms": round(jitter, 2),
        "packet_loss_percent": round(packet_loss, 2),
    }
    alerts = evaluate_network_alerts(metrics, thresholds)
    # Default settings retain the established latency-only quality bands.
    status = classify_network_quality(metrics, thresholds)

    return {
        "target": target,
        "packets_sent": packet_count,
        "packets_received": len(ping_times),
        "packet_loss": round(packet_loss, 2),
        "ping_ms": round(average_ping, 2),
        "min_ping_ms": round(min(ping_times), 2),
        "max_ping_ms": round(max(ping_times), 2),
        "jitter_ms": round(jitter, 2),
        "samples": ping_times,
        "status": status,
        "method": method,
        "thresholds": thresholds,
        "alerts": alerts,
    }


@app.get("/api/diagnostic-profiles")
def get_diagnostic_profiles():
    return {"default": None, "profiles": list_profiles()}


@app.get("/api/network-quality/stream")
def network_quality_stream(
    request: Request,
    profile: str | None = Query(default=None),
    interface: str | None = Query(default=None, max_length=128),
):
    if profile is not None:
        try:
            get_profile(profile)
        except UnknownProfileError:
            valid = [item["id"] for item in list_profiles()]
            raise HTTPException(
                status_code=400,
                detail={
                    "error": f"Unknown diagnostic profile '{profile}'.",
                    "valid_profiles": valid,
                },
            )

    if interface is not None:
        validate_network_interface(interface)

    return StreamingResponse(
        diagnostic_progress_events(request, profile, interface=interface),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/alert-thresholds")
def read_alert_thresholds():
    return {
        "thresholds": get_network_thresholds(),
        "defaults": get_default_thresholds(),
        "units": THRESHOLD_UNITS,
    }


@app.put("/api/alert-thresholds")
def update_alert_thresholds(values: dict[str, object]):
    try:
        updated = save_network_thresholds(values)
    except InvalidNetworkThresholds as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    return {
        "thresholds": updated,
        "defaults": get_default_thresholds(),
        "units": THRESHOLD_UNITS,
    }


@app.post("/api/alert-thresholds/reset")
def restore_default_alert_thresholds():
    return {
        "thresholds": reset_network_thresholds(),
        "defaults": get_default_thresholds(),
        "units": THRESHOLD_UNITS,
    }


@app.get("/api/network-quality")
def network_quality(
    profile: str | None = Query(default=None),
    interface: str | None = Query(default=None, max_length=128),
):
    # Preserve the original call signature when no interface was supplied.
    if profile is None:
        if interface is None:
            return measure_ping(DEFAULT_PACKET_COUNT)
        return measure_ping(DEFAULT_PACKET_COUNT, interface=interface)

    try:
        selected = get_profile(profile)
    except UnknownProfileError:
        valid = [p["id"] for p in list_profiles()]
        raise HTTPException(
            status_code=400,
            detail={
                "error": f"Unknown diagnostic profile '{profile}'.",
                "valid_profiles": valid,
            },
        )

    ping_result = (
        measure_ping(selected.packet_count)
        if interface is None
        else measure_ping(selected.packet_count, interface=interface)
    )
    return build_profile_result(selected, ping_result)


# ============================================================

# SAVE NETWORK TEST

# ============================================================



def delete_expired_history_batch(connection, retention_days):
    """Delete at most one bounded batch of records outside the configured retention window."""
    if retention_days is None:
        return 0

    cutoff = to_canonical_utc(
        (datetime.now(timezone.utc) - timedelta(days=retention_days)).isoformat()
    )
    cursor = connection.execute(
        """
        DELETE FROM network_tests
        WHERE id IN (
            SELECT id
            FROM network_tests
            WHERE canonical_utc(timestamp) IS NOT NULL
              AND canonical_utc(timestamp) < ?
            ORDER BY canonical_utc(timestamp) ASC, id ASC
            LIMIT ?
        )
        """,
        (cutoff, HISTORY_RETENTION_BATCH_SIZE),
    )
    return max(cursor.rowcount, 0)


def cleanup_expired_history(background_tasks=None):
    """Run bounded cleanup passes and queue another pass when expired rows remain."""
    try:
        with history_database(HISTORY_RETENTION_CLEANUP_ERROR) as connection:
            row = connection.execute(
                "SELECT retention_days FROM network_history_settings WHERE id = 1"
            ).fetchone()
            if row is None or row["retention_days"] is None:
                return 0

            retention_days = int(row["retention_days"])
            total_deleted = 0
            for _ in range(HISTORY_RETENTION_MAX_BATCHES):
                deleted = delete_expired_history_batch(
                    connection, retention_days
                )
                connection.commit()
                total_deleted += deleted
                if deleted < HISTORY_RETENTION_BATCH_SIZE:
                    break

            # If the final batch was full, check whether more expired rows
            # remain before queueing another independently bounded pass.
            if (
                background_tasks is not None
                and total_deleted == (
                    HISTORY_RETENTION_MAX_BATCHES * HISTORY_RETENTION_BATCH_SIZE
                )
            ):
                cutoff = to_canonical_utc(
                    (
                        datetime.now(timezone.utc)
                        - timedelta(days=retention_days)
                    ).isoformat()
                )
                remaining = connection.execute(
                    """
                    SELECT 1
                    FROM network_tests
                    WHERE canonical_utc(timestamp) IS NOT NULL
                      AND canonical_utc(timestamp) < ?
                    LIMIT 1
                    """,
                    (cutoff,),
                ).fetchone()
                if remaining is not None:
                    background_tasks.add_task(
                        cleanup_expired_history, background_tasks
                    )

            return total_deleted
    except HTTPException:
        # The request has already completed. The database context logged the
        # underlying SQLite exception; do not turn background cleanup into a
        # false success response or crash the ASGI worker.
        logger.error("Scheduled network history retention cleanup failed.")
        return 0

@app.post("/api/network-test")

def save_network_test(data: NetworkTest, background_tasks: BackgroundTasks):



    timestamp = (

        data.timestamp

        or current_utc_timestamp()

    )





    # Held around the write and commit so the prediction model is never
    # published between a record's commit and its own data check (#37).
    with history_write_lock, history_database(
        HISTORY_SAVE_ERROR
    ) as connection:
        cursor = connection.cursor()
        cursor.execute(
            """
            INSERT INTO network_tests (
                timestamp,
                download_mbps,
                upload_mbps,
                ping_ms,
                jitter_ms,
                packet_loss,
                network_type,
                connectivity_score,
                latitude,
                longitude
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                timestamp,
                data.download_mbps,
                data.upload_mbps,
                data.ping_ms,
                data.jitter_ms,
                data.packet_loss,
                data.network_type,
                data.connectivity_score,
                data.latitude,
                data.longitude
            )
        )
        connection.commit()
        test_id = cursor.lastrowid

    background_tasks.add_task(cleanup_expired_history, background_tasks)





    return {



        "status": "success",



        "message": "Network test saved",



        "id": test_id

    }





# ============================================================

# NETWORK HISTORY

# ============================================================


HISTORY_RANGE_WINDOWS = {
    "1h": timedelta(hours=1),
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "recent": timedelta(days=1),
    # Preserve existing API range values for compatibility.
    "hourly": timedelta(hours=24),
    "daily": timedelta(days=7),
    "weekly": timedelta(days=30),
    "monthly": timedelta(days=365),
}

# Chronological order by UTC instant; id breaks ties between identical
# instants. Records whose timestamp cannot be parsed come last.
HISTORY_ORDER_BY = (
    " ORDER BY canonical_utc(timestamp) IS NULL ASC,"
    " canonical_utc(timestamp) ASC, id ASC"
)


def history_record(row):
    """Return a history row with its timestamp in canonical UTC form.

    The stored value is never changed. A legacy value that cannot be
    parsed is returned as stored, so the record stays accessible.
    """
    record = dict(row)
    record["timestamp"] = to_canonical_utc(record["timestamp"]) or record["timestamp"]
    return record

DEFAULT_NETWORK_HISTORY_PAGE_SIZE = 100
MAX_NETWORK_HISTORY_PAGE_SIZE = 500


@app.get("/api/network-history")
def get_network_history(
    range: str = "recent",
    start_date: date | None = None,
    end_date: date | None = None,
    min_score: float | None = Query(default=None, ge=0, le=100),
    max_score: float | None = Query(default=None, ge=0, le=100),
    limit: int | None = Query(
        default=None,
        ge=1,
        le=MAX_NETWORK_HISTORY_PAGE_SIZE,
        description="Maximum number of records to return (1-500).",
    ),
    offset: int | None = Query(
        default=None,
        ge=0,
        description="Number of matching records to skip.",
    ),
):
    if range != "all" and range not in HISTORY_RANGE_WINDOWS:
        supported = ", ".join(["all", *HISTORY_RANGE_WINDOWS])
        raise HTTPException(
            status_code=422,
            detail=f"Unsupported range '{range}'. Supported values: {supported}",
        )

    # Validate date range.
    if (
        start_date is not None
        and end_date is not None
        and start_date > end_date
    ):
        raise HTTPException(
            status_code=422,
            detail="start_date must be on or before end_date",
        )

    # Validate connectivity score range.
    if (
        min_score is not None
        and max_score is not None
        and min_score > max_score
    ):
        raise HTTPException(
            status_code=422,
            detail="min_score must be less than or equal to max_score",
        )

    with history_database(HISTORY_READ_ERROR) as connection:
        cursor = connection.cursor()

        conditions = []
        parameters = []

        # Retention applies to reads as well as physical cleanup. Background
        # cleanup is deliberately bounded, so expired rows may remain in
        # SQLite temporarily; never expose those rows in history or exports.
        retention_row = connection.execute(
            "SELECT retention_days FROM network_history_settings WHERE id = 1"
        ).fetchone()
        retention_days = (
            retention_row["retention_days"] if retention_row is not None else None
        )
        if retention_days is not None:
            retention_cutoff = to_canonical_utc(
                (datetime.now(timezone.utc) - timedelta(days=int(retention_days))).isoformat()
            )
            conditions.append(
                "(canonical_utc(timestamp) IS NULL OR canonical_utc(timestamp) >= ?)"
            )
            parameters.append(retention_cutoff)

        # Stored timestamps are compared by their UTC instant, so records
        # in different formats and offsets filter correctly (issue #39).
        # Canonical UTC strings have a fixed width, so text comparison of
        # canonical values is chronological. Values that cannot be parsed
        # become NULL and are left out of time filters.

        # Preserve the existing time-range behaviour
        # whenever a custom date range is not supplied.
        if start_date is None and end_date is None:
            if range != "all":
                duration = HISTORY_RANGE_WINDOWS[range]
                since = datetime.now(timezone.utc) - duration
                conditions.append("canonical_utc(timestamp) >= ?")
                parameters.append(to_canonical_utc(since.isoformat()))

        else:
            # Calendar dates are UTC days.
            if start_date is not None:
                conditions.append("canonical_utc(timestamp) >= ?")
                parameters.append(utc_day_start(start_date))

            if end_date is not None:
                # Exclusive upper boundary includes the entire end date.
                end_exclusive = end_date + timedelta(days=1)

                conditions.append("canonical_utc(timestamp) < ?")
                parameters.append(utc_day_start(end_exclusive))

        if min_score is not None:
            conditions.append("connectivity_score >= ?")
            parameters.append(min_score)

        if max_score is not None:
            conditions.append("connectivity_score <= ?")
            parameters.append(max_score)

        query = """
             SELECT
                id,
                timestamp,
                download_mbps,
                upload_mbps,
                ping_ms,
                jitter_ms,
                packet_loss,
                network_type,
                connectivity_score,
                latitude,
                longitude
            FROM network_tests
        """

        where_clause = (
            " WHERE " + " AND ".join(conditions)
            if conditions
            else ""
        )
        query += where_clause

        if limit is not None or offset is not None:
            page_limit = (
                limit if limit is not None else DEFAULT_NETWORK_HISTORY_PAGE_SIZE
            )
            page_offset = offset if offset is not None else 0

            # Count the filtered records before applying page bounds.
            cursor.execute(
                "SELECT COUNT(*) FROM network_tests" + where_clause,
                parameters,
            )
            total = cursor.fetchone()[0]

            cursor.execute(
                query + HISTORY_ORDER_BY + " LIMIT ? OFFSET ?",
                parameters + [page_limit, page_offset],
            )
            records = [history_record(row) for row in cursor.fetchall()]
            next_offset = page_offset + len(records)
            has_more = next_offset < total

            return {
                "data": records,
                "pagination": {
                    "limit": page_limit,
                    "offset": page_offset,
                    "total": total,
                    "has_more": has_more,
                    "next_offset": next_offset if has_more else None,
                },
            }

        # Keep the original list response for existing callers.
        cursor.execute(query + HISTORY_ORDER_BY, parameters)
        return [history_record(row) for row in cursor.fetchall()]



@app.get("/api/network-history/retention")
def get_network_history_retention():
    with history_database(HISTORY_RETENTION_READ_ERROR) as connection:
        row = connection.execute(
            "SELECT retention_days FROM network_history_settings WHERE id = 1"
        ).fetchone()
        return {
            "retention_days": row["retention_days"] if row is not None else None,
            "max_retention_days": HISTORY_RETENTION_MAX_DAYS,
        }


@app.put("/api/network-history/retention")
def update_network_history_retention(
    payload: HistoryRetentionRequest,
    background_tasks: BackgroundTasks,
):
    with history_database(HISTORY_RETENTION_UPDATE_ERROR) as connection:
        connection.execute(
            """
            UPDATE network_history_settings
            SET retention_days = ?
            WHERE id = 1
            """,
            (payload.retention_days,),
        )
        deleted_count = delete_expired_history_batch(
            connection, payload.retention_days
        )
        connection.commit()

    cleanup_scheduled = deleted_count >= HISTORY_RETENTION_BATCH_SIZE
    if cleanup_scheduled:
        background_tasks.add_task(cleanup_expired_history, background_tasks)

    return {
        "status": "success",
        "retention_days": payload.retention_days,
        "deleted_count": deleted_count,
        "cleanup_scheduled": cleanup_scheduled,
        "message": (
            "Retention disabled. Existing local history will be kept until it is deleted manually."
            if payload.retention_days is None
            else (
                "Retention updated. Remaining expired records will be cleaned up in the background."
                if cleanup_scheduled
                else "Retention updated. Expired local history has been cleaned up."
            )
        ),
    }


@app.delete("/api/network-history/selected")
def delete_selected_network_history(payload: DeleteSelectedHistoryRequest):
    record_ids = sorted(set(payload.ids))
    deleted_count = 0
    with history_database(HISTORY_DELETE_ERROR) as connection:
        # Keep each statement below SQLite's common host-parameter limit while
        # using one transaction for the complete selected-record operation.
        for start in range(0, len(record_ids), 500):
            batch = record_ids[start : start + 500]
            placeholders = ",".join("?" for _ in batch)
            cursor = connection.execute(
                f"DELETE FROM network_tests WHERE id IN ({placeholders})",
                batch,
            )
            deleted_count += max(cursor.rowcount, 0)
        connection.commit()

    return {
        "status": "success",
        "deleted_count": deleted_count,
        "message": f"Deleted {deleted_count} selected local history record(s).",
    }


# ============================================================
# AI STATUS
# ============================================================

@app.get("/api/ai/status")
def ai_status():
    cutoff = get_retention_cutoff()
    data = load_network_data(retention_cutoff=cutoff) if AI_IMPORT_ERROR is None else []

    return {
        "success": AI_MODELS_READY,
        "message": AI_MODELS_MESSAGE,
        "prediction_model": {
            "name": "HistGradientBoosting",
            **prediction_model_status(),
        },
        "anomaly_model": {
            "name": "Transformer Autoencoder",
            "loaded": ai_anomaly_model is not None,
            "threshold": (
                None
                if ai_anomaly_threshold is None
                else round(float(ai_anomaly_threshold), 6)
            ),
            "threshold_source": ai_anomaly_threshold_info.get("source"),
            "threshold_method": ai_anomaly_threshold_info.get("method"),
            "calibration": ai_anomaly_threshold_info.get("calibration"),
            "calibration_message": ai_anomaly_threshold_info.get(
                "calibration_message"
            ),
            "artifact_version": ai_anomaly_threshold_info.get(
                "artifact_version"
            ),
            "artifact_message": ai_anomaly_threshold_info.get(
                "artifact_message"
            ),
        },
        "records_available": len(data),
        "sequence_length": SEQUENCE_LENGTH,
    }


@app.post("/api/ai/anomaly/calibrate")
async def recalibrate_anomaly_threshold(request: Request):
    """Train and publish a fresh, versioned anomaly model/calibration set."""
    global AI_MODELS_READY
    global AI_MODELS_MESSAGE
    global ai_anomaly_threshold_info

    authorize_anomaly_calibration(request)

    if torch is None or calibrate_anomaly_model is None or CalibrationConfig is None:
        raise HTTPException(
            status_code=503,
            detail="AI calibration is unavailable because the AI dependencies did not load.",
        )

    if not AI_MODELS_READY or ai_anomaly_model is None or ai_scaler is None:
        raise HTTPException(
            status_code=503,
            detail=AI_MODELS_MESSAGE or "The anomaly model is not ready.",
        )

    async with ANOMALY_CALIBRATION_LOCK:
        try:
            cutoff = get_retention_cutoff()
            records = await asyncio.to_thread(
                load_network_data,
                retention_cutoff=cutoff,
            )
            report = await asyncio.to_thread(
                calibrate_anomaly_model,
                CalibrationConfig(),
                data=records,
                save=True,
                artifact_dir=AI_ANOMALY_ARTIFACT_DIR,
            )

            if not report.get("success"):
                raise HTTPException(
                    status_code=422,
                    detail=report.get("message", "Insufficient data for calibration."),
                )

            # Reload only after the complete artifact manifest has been
            # published. This keeps the served model, scaler and threshold
            # on the same verified version.
            ready, message = await asyncio.to_thread(load_ai_models)
            AI_MODELS_READY = ready
            AI_MODELS_MESSAGE = message
            if not ready:
                logger.error("Published anomaly calibration but model reload failed: %s", message)
                raise HTTPException(
                    status_code=500,
                    detail="Calibration artifacts were published, but the model could not be reloaded.",
                )

            calibration_details = ai_anomaly_threshold_info.get("calibration") or {}
            calibration_details.update({
                "validation_error_statistics": report.get("validation_error_statistics"),
                "validation": report.get("selected", {}).get("validation"),
                "training_records": report.get("training_records"),
                "validation_records": report.get("validation_records"),
                "training_period": report.get("training_period"),
                "validation_period": report.get("validation_period"),
                "final_training_loss": report.get("final_training_loss"),
            })
            ai_anomaly_threshold_info["calibration"] = calibration_details

            return {
                "success": True,
                "message": "Anomaly threshold recalibrated and artifacts published.",
                "report": report,
                "anomaly_model": {
                    "threshold": ai_anomaly_threshold,
                    "threshold_source": ai_anomaly_threshold_info.get("source"),
                    "threshold_method": ai_anomaly_threshold_info.get("method"),
                    "artifact_version": ai_anomaly_threshold_info.get("artifact_version"),
                    "calibration": ai_anomaly_threshold_info.get("calibration"),
                },
            }
        except HTTPException:
            raise
        except Exception:
            logger.exception("Anomaly threshold recalibration failed")
            raise HTTPException(
                status_code=500,
                detail="Anomaly threshold recalibration failed. Check the server logs for details.",
            )


# ============================================================
# AI PREDICTION - HISTGRADIENTBOOSTING
# ============================================================

def final_predictor_ready():
    """Current readiness of the prediction model (it can change at runtime)."""

    if final_predictor is None:
        return False
    return bool(getattr(final_predictor, "ready", FINAL_PREDICTOR_READY))


def prediction_model_status(check_data=True):
    """Readiness and training-data version details for the API."""

    status = {"loaded": final_predictor_ready()}
    if final_predictor is None or not hasattr(final_predictor, "status"):
        return status

    if check_data:
        try:
            final_predictor.check_staleness()
        except sqlite3.Error:
            logger.exception("Could not check prediction training data")

    details = final_predictor.status()
    status.update(
        {
            "stale": details["stale"],
            "training_data_version": details["training_data_version"],
            "training_records": details["training_records"],
            "last_refresh_error": details["last_refresh_error"],
        }
    )
    return status


@app.get("/api/ai/prediction")
def ai_prediction():
    model_refreshed = False
    refresh = getattr(final_predictor, "refresh_if_stale", None)

    if callable(refresh):
        # Retrains only when eligible training data changed (issue #37).
        try:
            model_refreshed = refresh()
        except sqlite3.Error:
            logger.exception("Prediction model refresh failed")
            raise HTTPException(
                status_code=500,
                detail="Could not refresh the prediction model.",
            )

    if not final_predictor_ready():
        raise HTTPException(
            status_code=503,
            detail=getattr(final_predictor, "message", AI_MODELS_MESSAGE),
        )

    try:
        predicted_score = final_predictor.predict()

        if predicted_score >= 80:
            quality = "Excellent"
        elif predicted_score >= 60:
            quality = "Good"
        elif predicted_score >= 40:
            quality = "Fair"
        else:
            quality = "Poor"

        return {
            "success": True,
            "model": "HistGradientBoosting",
            "input_records": SEQUENCE_LENGTH,
            "training_records": final_predictor.record_count,
            "training_samples": final_predictor.training_samples,
            "predicted_connectivity_score": round(
                predicted_score,
                2,
            ),
            "predicted_quality": quality,
            "model_refreshed": model_refreshed,
            "model_status": prediction_model_status(check_data=False),
        }

    except Exception as error:
        raise HTTPException(
            status_code=500,
            detail=f"Prediction failed: {error}",
        )

# ============================================================
# AI ANOMALY
# ============================================================

@app.get("/api/ai/anomaly")
def ai_anomaly():
    if (
        not AI_MODELS_READY
        or ai_anomaly_model is None
        or ai_scaler is None
    ):
        raise HTTPException(
            status_code=503,
            detail=AI_MODELS_MESSAGE,
        )

    data = load_network_data(retention_cutoff=get_retention_cutoff())

    if not data:
        raise HTTPException(
            status_code=400,
            detail="No complete network record is available.",
        )

    latest = data[-1]

    try:
        normalized = normalize_values(
            latest["values"],
            ai_scaler,
        )

        sample = torch.tensor(
            normalized,
            dtype=torch.float32,
        ).reshape(1, 1, len(FEATURES))

        with torch.no_grad():
            reconstructed = ai_anomaly_model(sample)
            target = sample[:, -1, :]
            reconstruction_error = torch.mean(
                (reconstructed - target) ** 2
            ).item()

        if not math.isfinite(reconstruction_error):
            raise ValueError(
                "The model returned a non-finite reconstruction error."
            )

        explanation = build_anomaly_explanation(
            FEATURES,
            latest["values"],
            target.reshape(-1).tolist(),
            reconstructed.reshape(-1).tolist(),
            ai_scaler,
        )

        # A calibrated threshold of exactly 0.0 is valid, so only a
        # missing threshold falls back to the default (not a falsy one).
        threshold = float(
            DEFAULT_ANOMALY_THRESHOLD
            if ai_anomaly_threshold is None
            else ai_anomaly_threshold
        )
        if not math.isfinite(threshold):
            raise ValueError("The anomaly threshold is not finite.")
        is_anomaly = reconstruction_error > threshold

        return {
            "success": True,
            "model": "Transformer Autoencoder",
            "timestamp": latest["timestamp"],
            "anomaly": bool(is_anomaly),
            "reconstruction_error": round(
                float(reconstruction_error),
                6,
            ),
            "threshold": round(threshold, 6),
            "threshold_source": ai_anomaly_threshold_info.get("source"),
            "threshold_method": ai_anomaly_threshold_info.get("method"),
            "status": (
                "Anomaly detected"
                if is_anomaly
                else "No anomaly detected"
            ),
            "explanation": explanation,
        }

    except Exception as error:
        raise HTTPException(
            status_code=500,
            detail=f"Anomaly detection failed: {error}",
        )


# ============================================================
# COMBINED AI ANALYSIS
# ============================================================

@app.get("/api/ai/analyze")
def ai_analyze():
    results = {}
    errors = {}

    for name, analysis in (
        ("prediction", ai_prediction),
        ("anomaly", ai_anomaly),
    ):
        try:
            results[name] = analysis()
        except HTTPException as error:
            # Keep the component failure useful to API clients without
            # returning exception details that may expose implementation data.
            errors[name] = {
                "status_code": error.status_code,
                "message": (
                    "AI component is unavailable."
                    if error.status_code == 503
                    else "Analysis failed."
                ),
            }
        except Exception:
            errors[name] = {
                "status_code": 500,
                "message": "Analysis failed.",
            }

    succeeded = len(results)
    failed = len(errors)
    status = "success" if not failed else "error" if not succeeded else "partial"

    return {
        "success": succeeded == 2,
        "available": succeeded > 0,
        "status": status,
        "prediction": results.get("prediction"),
        "anomaly": results.get("anomaly"),
        "errors": errors,
    }


# ============================================================
# MULTI-HORIZON CONNECTIVITY FORECAST
# ============================================================


@app.get("/api/predict/forecast")
def predict_forecast(
    horizons: str | None = Query(
        default=None,
        description="Comma-separated forecast horizons (e.g. 1h,6h,24h)",
    ),
):
    try:
        parsed_horizons = parse_horizons(horizons)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))

    cutoff = get_retention_cutoff()

    try:
        with history_database(HISTORY_READ_ERROR) as connection:
            if cutoff is not None:
                cursor = connection.execute(
                    """
                    SELECT
                        timestamp,
                        download_mbps,
                        upload_mbps,
                        ping_ms,
                        jitter_ms,
                        packet_loss,
                        connectivity_score
                    FROM network_tests
                    WHERE (canonical_utc(timestamp) IS NULL OR canonical_utc(timestamp) >= ?)
                    """
                    + HISTORY_ORDER_BY,
                    (cutoff,),
                )
            else:
                cursor = connection.execute(
                    """
                    SELECT
                        timestamp,
                        download_mbps,
                        upload_mbps,
                        ping_ms,
                        jitter_ms,
                        packet_loss,
                        connectivity_score
                    FROM network_tests
                    """
                    + HISTORY_ORDER_BY
                )
            records = [dict(row) for row in cursor.fetchall()]
    except HTTPException:
        raise
    except sqlite3.Error as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Database query error: {exc}",
        )

    return generate_connectivity_forecast(records, horizons=parsed_horizons)


# ============================================================

# DELETE NETWORK HISTORY

# ============================================================



@app.delete("/api/network-history")

def delete_network_history():



    with history_write_lock, history_database(
        HISTORY_DELETE_ERROR
    ) as connection:
        cursor = connection.execute("DELETE FROM network_tests")
        deleted_count = max(cursor.rowcount, 0)
        connection.commit()





    return {

        "status": "success",

        "message": "Network history deleted",
        "deleted_count": deleted_count

    }





# ============================================================

# RUN SERVER

# ============================================================



if __name__ == "__main__":



    import uvicorn



    uvicorn.run(

        "backend.main:app",

        host="127.0.0.1",

        port=8000,

        reload=True

    )
