"""Validation-based anomaly threshold calibration (issue #40)."""

import json
import math
import sys
from pathlib import Path

import numpy as np
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import anomaly_calibration as cal  # noqa: E402

torch = pytest.importorskip("torch")

import ai_engine  # noqa: E402
import backend.main as main  # noqa: E402
import calibrate_anomaly  # noqa: E402


FAST = dict(epochs=3, seed=7)


def make_records(count=60, seed=0):
    rng = np.random.default_rng(seed)
    records = []
    for index in range(count):
        records.append(
            {
                "timestamp": (
                    f"2026-11-{1 + index // 24:02d}T{index % 24:02d}:00:00.000Z"
                ),
                "values": [
                    float(40 + rng.normal(0, 3)),
                    float(10 + rng.normal(0, 1)),
                    float(20 + abs(rng.normal(0, 2))),
                    float(2 + abs(rng.normal(0, 0.5))),
                    float(abs(rng.normal(0, 0.5))),
                    float(70 + rng.normal(0, 4)),
                ],
            }
        )
    return records


@pytest.fixture
def records():
    return make_records()


@pytest.fixture
def artifact_dir(tmp_path):
    return tmp_path / "anomaly"


def calibrate(records, artifact_dir=None, save=False, labels=None, **config):
    settings = {**FAST, **config}
    return ai_engine.calibrate_anomaly_model(
        cal.CalibrationConfig(**settings),
        data=records,
        labels=labels,
        save=save,
        artifact_dir=artifact_dir,
    )


def saved_paths(report):
    return {
        name: Path(report["artifacts"][name])
        for name in ("model", "scaler", "calibration", "manifest")
    }


def load_scaler(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


# ------------------------------------------------------------
# Threshold strategies
# ------------------------------------------------------------

ERRORS = [0.01, 0.02, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.10, 0.50]


def test_percentile_threshold_matches_linear_interpolation():
    assert cal.percentile_threshold(ERRORS, q=95) == pytest.approx(
        float(np.percentile(ERRORS, 95))
    )
    assert cal.percentile_threshold(ERRORS, q=50) == pytest.approx(0.045)


def test_mean_std_threshold():
    values = np.asarray(ERRORS)
    assert cal.mean_std_threshold(ERRORS, k=2) == pytest.approx(
        values.mean() + 2 * values.std()
    )


def test_mad_threshold_is_robust_to_one_outlier():
    median = float(np.median(ERRORS))
    mad = float(np.median(np.abs(np.asarray(ERRORS) - median)))
    assert cal.mad_threshold(ERRORS, k=3) == pytest.approx(
        median + 3 * 1.4826 * mad
    )
    # The single 0.50 outlier inflates mean/std far more than the MAD.
    assert cal.mad_threshold(ERRORS) < cal.mean_std_threshold(ERRORS, k=2)


def test_calculate_threshold_dispatch_and_errors():
    assert cal.calculate_threshold(ERRORS, "percentile", q=90) == pytest.approx(
        cal.percentile_threshold(ERRORS, 90)
    )
    with pytest.raises(ValueError, match="Unknown threshold strategy"):
        cal.calculate_threshold(ERRORS, "magic")
    with pytest.raises(ValueError, match="between 0 and 100"):
        cal.calculate_threshold(ERRORS, "percentile", q=100)


@pytest.mark.parametrize(
    "errors",
    [[], [0.1, math.nan], [0.1, math.inf], [0.1, -0.2]],
    ids=["empty", "nan", "inf", "negative"],
)
def test_invalid_errors_are_rejected(errors):
    with pytest.raises(ValueError):
        cal.percentile_threshold(errors)


@pytest.mark.parametrize("strategy", ["mean_std", "mad"])
@pytest.mark.parametrize(
    "k",
    [-1.0, -1e-9, math.nan, math.inf, -math.inf, "two", None, True],
    ids=["negative", "tiny-negative", "nan", "inf", "-inf", "text", "none", "bool"],
)
def test_multiplier_k_must_be_finite_and_non_negative(strategy, k):
    with pytest.raises(ValueError, match="k must be"):
        cal.calculate_threshold(ERRORS, strategy, k=k)
    with pytest.raises(ValueError, match="k must be"):
        cal.THRESHOLD_STRATEGIES[strategy](ERRORS, k=k)


@pytest.mark.parametrize("strategy", ["mean_std", "mad"])
def test_multiplier_zero_and_numeric_strings_are_valid(strategy):
    assert cal.calculate_threshold(ERRORS, strategy, k=0) >= 0
    assert cal.calculate_threshold(ERRORS, strategy, k="2") == pytest.approx(
        cal.calculate_threshold(ERRORS, strategy, k=2.0)
    )


@pytest.mark.parametrize("q", [math.nan, math.inf, 0, 100, -5, "x", True])
def test_percentile_q_must_be_a_finite_number_in_range(q):
    with pytest.raises(ValueError):
        cal.calculate_threshold(ERRORS, "percentile", q=q)


def test_non_finite_threshold_is_rejected():
    # mean + k * std overflows to infinity.
    with pytest.raises(ValueError, match="not finite"):
        cal.calculate_threshold([0.0, 10.0], "mean_std", k=1e308)


def test_negative_threshold_is_rejected(monkeypatch):
    monkeypatch.setitem(
        cal.THRESHOLD_STRATEGIES, "broken", lambda errors, **params: -0.1
    )
    with pytest.raises(ValueError, match="cannot be negative"):
        cal.calculate_threshold(ERRORS, "broken")


def test_wrong_parameter_name_is_a_value_error():
    with pytest.raises(ValueError, match="Invalid parameters"):
        cal.calculate_threshold(ERRORS, "mad", q=3)


def test_error_statistics_and_exceedance():
    stats = cal.error_statistics(ERRORS)
    assert stats["count"] == 10
    assert stats["max"] == 0.50
    assert stats["median"] == pytest.approx(0.045)
    above = cal.exceedance(ERRORS, 0.05)
    assert above == {
        "records_above_threshold": 4,
        "percent_above_threshold": 40.0,
    }


# ------------------------------------------------------------
# Chronological separation
# ------------------------------------------------------------

def test_split_is_chronological_and_disjoint(records):
    training, validation = cal.chronological_split(records, 0.2)

    assert len(training) == 48
    assert len(validation) == 12
    assert training + validation == records
    assert training[-1]["timestamp"] < validation[0]["timestamp"]
    assert not {r["timestamp"] for r in training} & {
        r["timestamp"] for r in validation
    }


def test_split_rejects_insufficient_data(records):
    with pytest.raises(cal.InsufficientDataError, match="at least 40"):
        cal.chronological_split(records[:45], 0.2)
    with pytest.raises(cal.InsufficientDataError):
        cal.chronological_split(records, 0.1, min_validation_records=10)


@pytest.mark.parametrize("ratio", [0, 1, -0.2, 1.5])
def test_split_rejects_invalid_ratio(records, ratio):
    with pytest.raises(ValueError):
        cal.chronological_split(records, ratio)


# ------------------------------------------------------------
# Labelled evaluation
# ------------------------------------------------------------

def test_no_labels_means_no_metrics():
    assert cal.labelled_metrics(ERRORS, None, 0.05) is None
    assert cal.labelled_metrics(ERRORS, [None] * 10, 0.05) is None


def test_labelled_metrics_counts():
    # Above 0.05: 0.06, 0.08, 0.10, 0.50.
    labels = [False] * 6 + [False, True, True, True]
    metrics = cal.labelled_metrics(ERRORS, labels, 0.05)

    assert metrics["true_positives"] == 3
    assert metrics["false_positives"] == 1
    assert metrics["false_negatives"] == 0
    assert metrics["true_negatives"] == 6
    assert metrics["precision"] == pytest.approx(0.75)
    assert metrics["recall"] == pytest.approx(1.0)
    assert metrics["f1"] == pytest.approx(2 * 0.75 / 1.75)


def test_labelled_metrics_skips_unlabelled_and_undefined_ratios():
    labels = [None] * 9 + [False]
    metrics = cal.labelled_metrics(ERRORS, labels, 1.0)

    assert metrics["labelled_records"] == 1
    assert metrics["precision"] is None  # nothing flagged
    assert metrics["recall"] is None  # no actual anomalies
    assert metrics["f1"] is None
    with pytest.raises(ValueError):
        cal.labelled_metrics(ERRORS, [True], 0.05)


def test_compare_strategies_is_reproducible():
    errors = list(np.random.default_rng(1).gamma(2.0, 0.01, size=30))
    first = cal.compare_strategies(errors)
    second = cal.compare_strategies(errors)

    assert first == second
    assert [row["label"] for row in first] == [
        "percentile(q=95)",
        "percentile(q=99)",
        "mean_std(k=2)",
        "mean_std(k=3)",
        "mad(k=3)",
    ]
    for row in first:
        assert row["labelled_metrics"] is None
        assert row["stability"]["folds"] == 3
        assert len(row["stability"]["thresholds"]) == 3


def test_stability_requires_enough_errors():
    assert cal.threshold_stability(ERRORS, "percentile", {"q": 95}) is None


# ------------------------------------------------------------
# Artifacts and consistency
# ------------------------------------------------------------

cal_features = list(ai_engine.FEATURES)

SCALER = {
    "features": cal_features,
    "mean": [1.0] * 6,
    "std": [2.0] * 6,
}


def write_calibration(tmp_path, overrides=None, threshold=0.04):
    model_path = tmp_path / "model.pt"
    model_path.write_bytes(b"model-bytes")
    calibration = cal.build_calibration(
        threshold=threshold,
        config=cal.CalibrationConfig(),
        model_path=model_path,
        scaler=SCALER,
        features=cal_features,
        training_records=48,
        validation_records=12,
        validation_statistics=cal.error_statistics(ERRORS),
        validation_exceedance=cal.exceedance(ERRORS, threshold),
    )
    calibration.update(overrides or {})
    path = tmp_path / "calibration.json"
    cal.write_json_atomic(path, calibration)
    return path, model_path


def test_valid_calibration_is_loaded(tmp_path):
    path, model_path = write_calibration(tmp_path)
    loaded, reason = cal.load_calibration(path, model_path, SCALER, cal_features)

    assert reason is None
    assert loaded["threshold"] == 0.04
    assert loaded["method"] == "percentile(q=95)"
    assert loaded["source"] == "validation"


def test_calibration_rejected_when_model_changes(tmp_path):
    path, model_path = write_calibration(tmp_path)
    model_path.write_bytes(b"retrained-model")

    loaded, reason = cal.load_calibration(path, model_path, SCALER, cal_features)
    assert loaded is None
    assert "different model file" in reason


def test_calibration_rejected_when_scaler_changes(tmp_path):
    path, model_path = write_calibration(tmp_path)
    other = {**SCALER, "mean": [1.5] * 6}

    loaded, reason = cal.load_calibration(path, model_path, other, cal_features)
    assert loaded is None
    assert "different scaler" in reason


@pytest.mark.parametrize(
    "overrides, message",
    [
        ({"features": ["ping_ms"]}, "features"),
        ({"schema_version": 99}, "schema"),
        ({"model": "Other"}, "different model"),
        ({"threshold": -1}, "non-negative"),
        ({"threshold": None}, "missing or invalid"),
    ],
)
def test_incompatible_calibration_is_rejected(tmp_path, overrides, message):
    path, model_path = write_calibration(tmp_path, overrides)
    loaded, reason = cal.load_calibration(path, model_path, SCALER, cal_features)
    assert loaded is None
    assert message in reason


def test_missing_or_corrupt_calibration(tmp_path):
    model_path = tmp_path / "model.pt"
    model_path.write_bytes(b"x")
    loaded, reason = cal.load_calibration(
        tmp_path / "none.json", model_path, SCALER, cal_features
    )
    assert loaded is None and "No calibration" in reason

    broken = tmp_path / "broken.json"
    broken.write_text("{not json", encoding="utf-8")
    loaded, reason = cal.load_calibration(broken, model_path, SCALER, cal_features)
    assert loaded is None and "could not be read" in reason


# ------------------------------------------------------------
# Calibration pipeline (trains a small model)
# ------------------------------------------------------------

def test_model_is_trained_on_training_records_only(records, monkeypatch):
    seen = {}
    original = ai_engine.train_autoencoder

    def spy(training, scaler, **kwargs):
        seen["timestamps"] = [item["timestamp"] for item in training]
        seen["scaler"] = scaler
        return original(training, scaler, **kwargs)

    monkeypatch.setattr(ai_engine, "train_autoencoder", spy)
    report = calibrate(records)
    training, validation = cal.chronological_split(records, 0.2)

    assert report["success"] is True
    assert seen["timestamps"] == [item["timestamp"] for item in training]
    assert not set(seen["timestamps"]) & {item["timestamp"] for item in validation}
    # The scaler is fitted on training records only.
    assert seen["scaler"] == ai_engine.calculate_scaler(training)
    assert report["training_records"] == 48
    assert report["validation_records"] == 12
    assert report["training_period"]["end"] < report["validation_period"]["start"]


def test_threshold_comes_from_validation_errors(records, artifact_dir):
    report = calibrate(records, artifact_dir, save=True)
    paths = saved_paths(report)
    _, validation = cal.chronological_split(records, 0.2)

    model = ai_engine.TransformerAutoencoder()
    model.load_state_dict(torch.load(paths["model"], weights_only=True))
    scaler = load_scaler(paths["scaler"])
    errors = ai_engine.anomaly_reconstruction_errors(model, scaler, validation)

    assert report["selected"]["threshold"] == pytest.approx(
        float(np.percentile(errors, 95)), rel=1e-6
    )
    assert report["validation_error_statistics"]["count"] == 12
    assert report["selected"]["validation"]["records_above_threshold"] == 1


def test_calibration_is_reproducible(records):
    first = calibrate(records)
    second = calibrate(records)

    assert first["selected"]["threshold"] == second["selected"]["threshold"]
    assert first["comparison"] == second["comparison"]
    assert first["config"]["seed"] == 7


def test_configurable_strategy(records):
    report = calibrate(records, strategy="mad", params={"k": 2.5})

    assert report["selected"]["method"] == "mad(k=2.5)"
    labels = [row["label"] for row in report["comparison"]]
    assert "percentile(q=95)" in labels and "mean_std(k=2)" in labels


@pytest.mark.parametrize(
    "strategy, params",
    [
        ("magic", {}),
        ("mean_std", {"k": -1.0}),
        ("mad", {"k": math.nan}),
        ("percentile", {"q": math.inf}),
    ],
)
def test_invalid_strategy_or_parameters_fail_before_training(
    records, artifact_dir, monkeypatch, strategy, params
):
    monkeypatch.setattr(
        ai_engine,
        "train_autoencoder",
        lambda *args, **kwargs: pytest.fail("must not train"),
    )
    with pytest.raises(ValueError):
        calibrate(records, artifact_dir, save=True, strategy=strategy, params=params)
    assert not artifact_dir.exists()


def test_insufficient_data_returns_clear_message(records, artifact_dir):
    report = calibrate(records[:30], artifact_dir, save=True)

    assert report["success"] is False
    assert "Insufficient data" in report["message"]
    assert not artifact_dir.exists()


def test_report_without_labels_has_no_metrics(records):
    report = calibrate(records)

    assert report["selected"]["labelled_metrics"] is None
    assert any("No labelled anomalies" in item for item in report["limitations"])
    assert report["saved"] is False


def test_report_with_labels_has_metrics(records):
    _, validation = cal.chronological_split(records, 0.2)
    labels = {item["timestamp"]: False for item in validation}
    labels[validation[-1]["timestamp"]] = True
    # A label on a training record must not be used.
    labels[records[0]["timestamp"]] = True

    metrics = calibrate(records, labels=labels)["selected"]["labelled_metrics"]

    assert metrics["labelled_records"] == 12
    assert metrics["true_positives"] + metrics["false_negatives"] == 1


def test_save_false_leaves_artifacts_untouched(records, artifact_dir):
    calibrate(records, artifact_dir)
    assert not artifact_dir.exists()


def test_saved_artifacts_are_consistent(records, artifact_dir):
    report = calibrate(records, artifact_dir, save=True)
    paths = saved_paths(report)

    loaded, reason = cal.load_calibration(
        paths["calibration"],
        paths["model"],
        load_scaler(paths["scaler"]),
        ai_engine.FEATURES,
    )
    assert reason is None
    assert loaded["threshold"] == pytest.approx(report["selected"]["threshold"])
    assert loaded["validation_records"] == 12
    assert report["saved"] is True


def test_train_anomaly_model_saves_calibrated_artifacts(
    records, artifact_dir, monkeypatch
):
    monkeypatch.setattr(ai_engine, "load_network_data", lambda **_kw: records)
    monkeypatch.setattr(ai_engine, "ANOMALY_ARTIFACT_DIR", artifact_dir)

    result = ai_engine.train_anomaly_model(epochs=2)

    assert result["success"] is True
    assert result["training_records"] == 48
    assert result["threshold_method"] == "percentile(q=95)"
    published, reason = cal.resolve_artifact_set(artifact_dir)
    assert reason is None
    assert published["version"] == result["artifact_version"]
    assert all(published[name].exists() for name in ("model", "scaler", "calibration"))


# ------------------------------------------------------------
# Serving
# ------------------------------------------------------------

@pytest.fixture
def legacy_paths(tmp_path):
    return {
        "model": tmp_path / "legacy" / "anomaly_autoencoder.pt",
        "scaler": tmp_path / "legacy" / "scaler.json",
        "calibration": tmp_path / "legacy" / "anomaly_calibration.json",
    }


@pytest.fixture
def isolated_main(monkeypatch, artifact_dir, legacy_paths, records):
    for name in (
        "ai_anomaly_model",
        "ai_scaler",
        "ai_anomaly_threshold",
        "ai_anomaly_threshold_info",
        "AI_MODELS_READY",
        "AI_MODELS_MESSAGE",
    ):
        monkeypatch.setattr(main, name, getattr(main, name))
    monkeypatch.setattr(main, "AI_ANOMALY_ARTIFACT_DIR", artifact_dir)
    monkeypatch.setattr(main, "AI_ANOMALY_MODEL_PATH", legacy_paths["model"])
    monkeypatch.setattr(main, "AI_SCALER_PATH", legacy_paths["scaler"])
    monkeypatch.setattr(main, "AI_CALIBRATION_PATH", legacy_paths["calibration"])
    monkeypatch.setattr(main, "load_network_data", lambda **_kw: records)
    return artifact_dir


def write_legacy_artifacts(legacy_paths, source_report):
    """Flat pre-#40 files: a consistent model and scaler, no calibration."""

    source = saved_paths(source_report)
    legacy_paths["model"].parent.mkdir(parents=True, exist_ok=True)
    legacy_paths["model"].write_bytes(source["model"].read_bytes())
    legacy_paths["scaler"].write_bytes(source["scaler"].read_bytes())


def test_server_uses_calibrated_threshold(records, isolated_main):
    report = calibrate(records, isolated_main, save=True)

    ready, _ = main.load_ai_models()

    assert ready is True
    assert main.ai_anomaly_threshold == pytest.approx(report["selected"]["threshold"])
    assert main.ai_anomaly_threshold_info["source"] == "validation_calibration"
    assert main.ai_anomaly_threshold_info["method"] == "percentile(q=95)"
    assert main.ai_anomaly_threshold_info["artifact_version"] == (
        report["artifacts"]["version"]
    )
    assert main.ai_scaler == load_scaler(saved_paths(report)["scaler"])


def test_server_ignores_mismatched_calibration(records, isolated_main):
    report = calibrate(records, isolated_main, save=True)
    calibration_path = saved_paths(report)["calibration"]
    calibration = json.loads(calibration_path.read_text(encoding="utf-8"))
    calibration["scaler_sha256"] = "0" * 64
    calibration_path.write_text(json.dumps(calibration), encoding="utf-8")

    ready, _ = main.load_ai_models()

    # The published model and scaler still match each other (manifest),
    # so they are served, with the legacy threshold.
    assert ready is True
    assert main.ai_anomaly_threshold_info["artifact_version"] == (
        report["artifacts"]["version"]
    )
    assert main.ai_anomaly_threshold_info["source"] == "legacy_training_errors"
    assert "different scaler" in main.ai_anomaly_threshold_info["calibration_message"]


def test_server_without_calibration_keeps_legacy_threshold(records, isolated_main):
    report = calibrate(records, isolated_main, save=True)
    saved_paths(report)["calibration"].unlink()

    ready, _ = main.load_ai_models()
    model = main.ai_anomaly_model
    scaler = main.ai_scaler
    errors = ai_engine.anomaly_reconstruction_errors(model, scaler, records)

    assert ready is True
    assert main.ai_anomaly_threshold == pytest.approx(
        main.legacy_training_threshold(errors), rel=1e-5
    )
    assert main.ai_anomaly_threshold_info["source"] == "legacy_training_errors"


def test_api_reports_threshold_source(client, records, isolated_main, monkeypatch):
    calibrate(records, isolated_main, save=True)
    ready, message = main.load_ai_models()
    monkeypatch.setattr(main, "AI_MODELS_READY", ready)
    monkeypatch.setattr(main, "AI_MODELS_MESSAGE", message)

    anomaly = client.get("/api/ai/anomaly").json()
    assert anomaly["threshold_source"] == "validation_calibration"
    assert anomaly["threshold_method"] == "percentile(q=95)"
    assert anomaly["threshold"] == round(main.ai_anomaly_threshold, 6)
    assert isinstance(anomaly["anomaly"], bool)

    status = client.get("/api/ai/status").json()["anomaly_model"]
    assert status["threshold_source"] == "validation_calibration"
    assert status["calibration"]["validation_records"] == 12


@pytest.fixture
def served_model(client, records, isolated_main, monkeypatch):
    calibrate(records, isolated_main, save=True)
    ready, message = main.load_ai_models()
    monkeypatch.setattr(main, "AI_MODELS_READY", ready)
    monkeypatch.setattr(main, "AI_MODELS_MESSAGE", message)
    return client


def test_zero_threshold_is_used_not_replaced_by_default(served_model, monkeypatch):
    monkeypatch.setattr(main, "ai_anomaly_threshold", 0.0)

    anomaly = served_model.get("/api/ai/anomaly").json()
    status = served_model.get("/api/ai/status").json()["anomaly_model"]

    assert anomaly["threshold"] == 0.0
    assert status["threshold"] == 0.0
    assert anomaly["threshold"] == status["threshold"]
    # Any non-zero reconstruction error exceeds a zero threshold, so the
    # decision must use 0.0 rather than the 0.05 default.
    assert anomaly["reconstruction_error"] > 0.0
    assert anomaly["anomaly"] is True


def test_default_threshold_applies_only_when_none_is_set(served_model, monkeypatch):
    monkeypatch.setattr(main, "ai_anomaly_threshold", None)

    anomaly = served_model.get("/api/ai/anomaly").json()

    assert anomaly["threshold"] == main.DEFAULT_ANOMALY_THRESHOLD == 0.05


def test_calibrated_zero_threshold_is_served_end_to_end(
    records, isolated_main, served_model, monkeypatch
):
    # Constant validation errors of zero give a zero percentile threshold,
    # which the calibration accepts and the server must keep.
    monkeypatch.setattr(cal, "percentile_threshold", lambda errors, q=95.0: 0.0)
    monkeypatch.setitem(cal.THRESHOLD_STRATEGIES, "percentile", cal.percentile_threshold)
    report = calibrate(records, isolated_main, save=True)
    assert report["selected"]["threshold"] == 0.0

    ready, _ = main.load_ai_models()
    assert ready is True
    assert main.ai_anomaly_threshold == 0.0
    assert main.ai_anomaly_threshold_info["source"] == "validation_calibration"

    anomaly = served_model.get("/api/ai/anomaly").json()
    status = served_model.get("/api/ai/status").json()["anomaly_model"]
    assert anomaly["threshold"] == status["threshold"] == 0.0


# ------------------------------------------------------------
# Atomic, versioned artifact sets
# ------------------------------------------------------------

def published_version(artifact_dir):
    published, reason = cal.resolve_artifact_set(artifact_dir)
    assert reason is None
    return published["version"]


def test_save_publishes_one_complete_verified_set(records, artifact_dir):
    report = calibrate(records, artifact_dir, save=True)
    paths = saved_paths(report)
    manifest = json.loads(paths["manifest"].read_text(encoding="utf-8"))

    assert manifest["version"] == report["artifacts"]["version"]
    assert paths["model"].parent == artifact_dir / manifest["version"]
    assert manifest["model_sha256"] == cal.file_sha256(paths["model"])
    assert manifest["scaler_file_sha256"] == cal.file_sha256(paths["scaler"])
    assert published_version(artifact_dir) == manifest["version"]
    # No temporary files are left behind.
    assert not list(artifact_dir.rglob("*.tmp"))


@pytest.mark.parametrize(
    "interrupted_at", ["model", "scaler", "calibration", "manifest"]
)
def test_interrupted_save_keeps_previous_set_in_service(
    records, isolated_main, monkeypatch, interrupted_at
):
    first = calibrate(records, isolated_main, save=True)
    first_version = first["artifacts"]["version"]
    first_paths = saved_paths(first)
    first_bytes = {
        name: first_paths[name].read_bytes()
        for name in ("model", "scaler", "calibration")
    }

    file_names = {
        "scaler": cal.SCALER_FILE_NAME,
        "calibration": cal.CALIBRATION_FILE_NAME,
        "manifest": cal.ARTIFACT_MANIFEST_NAME,
    }

    def crash(*args, **kwargs):
        raise OSError(f"simulated crash while writing the {interrupted_at}")

    if interrupted_at == "model":
        monkeypatch.setattr(ai_engine.torch, "save", crash)
    else:
        original_write = cal.write_json_atomic

        def write(path, payload):
            if Path(path).name == file_names[interrupted_at]:
                crash()
            return original_write(path, payload)

        monkeypatch.setattr(cal, "write_json_atomic", write)

    with pytest.raises(OSError, match="simulated crash"):
        # Different training data, so the new set would differ.
        calibrate(make_records(seed=99), isolated_main, save=True)

    # The previous set is still the published one, unchanged and complete.
    assert published_version(isolated_main) == first_version
    for name, content in first_bytes.items():
        assert first_paths[name].read_bytes() == content
    # The partial new set was removed.
    assert sorted(path.name for path in isolated_main.iterdir() if path.is_dir()) == [
        first_version
    ]

    ready, _ = main.load_ai_models()
    assert ready is True
    assert main.ai_anomaly_threshold_info["artifact_version"] == first_version
    assert main.ai_anomaly_threshold_info["source"] == "validation_calibration"
    assert main.ai_anomaly_threshold == pytest.approx(first["selected"]["threshold"])
    assert main.ai_scaler == load_scaler(first_paths["scaler"])


def test_new_save_replaces_the_published_set(records, isolated_main):
    first = calibrate(records, isolated_main, save=True)
    second = calibrate(make_records(seed=99), isolated_main, save=True)

    assert second["artifacts"]["version"] > first["artifacts"]["version"]
    assert published_version(isolated_main) == second["artifacts"]["version"]

    ready, _ = main.load_ai_models()
    assert ready is True
    assert main.ai_anomaly_threshold == pytest.approx(second["selected"]["threshold"])
    assert main.ai_scaler == load_scaler(saved_paths(second)["scaler"])


def test_old_sets_are_pruned_but_current_is_kept(records, artifact_dir):
    versions = [
        calibrate(records, artifact_dir, save=True, epochs=1)["artifacts"]["version"]
        for _ in range(4)
    ]

    assert versions == sorted(versions)
    remaining = sorted(path.name for path in artifact_dir.iterdir() if path.is_dir())
    assert remaining == versions[-cal.KEEP_ARTIFACT_SETS:]
    assert published_version(artifact_dir) == versions[-1]


@pytest.mark.parametrize("tampered", ["model", "scaler"])
def test_tampered_set_is_never_served(
    records, isolated_main, legacy_paths, tmp_path, tampered
):
    report = calibrate(records, isolated_main, save=True)
    paths = saved_paths(report)
    if tampered == "model":
        paths["model"].write_bytes(paths["model"].read_bytes() + b"\0")
    else:
        scaler = load_scaler(paths["scaler"])
        scaler["mean"][0] += 1.0
        paths["scaler"].write_text(json.dumps(scaler), encoding="utf-8")

    published, reason = cal.resolve_artifact_set(isolated_main)
    assert published is None
    assert f"{tampered} file does not match" in reason

    # Without legacy files nothing incompatible is served.
    ready, message = main.load_ai_models()
    assert ready is False
    assert "Missing AI files" in message

    # With consistent legacy files, those are served instead.
    legacy_source = calibrate(records, tmp_path / "other", save=True)
    write_legacy_artifacts(legacy_paths, legacy_source)
    ready, _ = main.load_ai_models()
    assert ready is True
    assert main.ai_anomaly_threshold_info["artifact_version"] is None
    assert f"{tampered} file does not match" in (
        main.ai_anomaly_threshold_info["artifact_message"]
    )
    assert main.ai_scaler == load_scaler(saved_paths(legacy_source)["scaler"])


@pytest.mark.parametrize(
    "manifest",
    [
        "{not json",
        json.dumps({"schema_version": 99}),
        json.dumps({"schema_version": 1, "model": cal.MODEL_NAME, "version": "../.."}),
        json.dumps({"schema_version": 1, "model": cal.MODEL_NAME,
                    "version": "000001-20260101T000000Z"}),
    ],
    ids=["corrupt", "schema", "path-traversal", "missing-set"],
)
def test_invalid_manifest_is_rejected(artifact_dir, manifest):
    artifact_dir.mkdir()
    (artifact_dir / cal.ARTIFACT_MANIFEST_NAME).write_text(manifest, encoding="utf-8")

    published, reason = cal.resolve_artifact_set(artifact_dir)
    assert published is None
    assert reason


def test_no_manifest_means_legacy_files(artifact_dir):
    assert cal.resolve_artifact_set(artifact_dir) == (None, None)


# ------------------------------------------------------------
# Offline evaluation (evaluate_ai.py)
# ------------------------------------------------------------

import evaluate_ai  # noqa: E402


def test_evaluate_on_test_calibrates_on_validation_only():
    validation = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.10]
    test = [0.5] * 10

    rows = cal.evaluate_on_test(validation, test)
    expected = cal.compare_strategies(validation)

    for row, reference in zip(rows, expected):
        # The threshold depends on validation errors only...
        assert row["threshold"] == reference["threshold"]
        assert row["calibrated_on"] == "validation"
        # ...and is then scored on the independent test errors.
        assert row["test"]["records_above_threshold"] == 10
        assert row["test_labelled_metrics"] is None

    # Changing the test errors never changes the thresholds.
    other = cal.evaluate_on_test(validation, [0.0] * 3)
    assert [r["threshold"] for r in other] == [r["threshold"] for r in rows]


def test_evaluate_anomaly_uses_disjoint_train_validation_test(monkeypatch):
    data = make_records(80)
    development, test = data[:64], data[64:]
    seen = {}
    original_train = evaluate_ai.train_anomaly_model
    original_compare = cal.evaluate_on_test

    def spy_train(train_data, **kwargs):
        seen["train"] = [item["timestamp"] for item in train_data]
        return original_train(train_data, **kwargs)

    def spy_evaluate(validation_errors, test_errors, strategies):
        seen["validation_errors"] = list(validation_errors)
        seen["test_errors"] = list(test_errors)
        return original_compare(validation_errors, test_errors, strategies)

    monkeypatch.setattr(evaluate_ai, "train_anomaly_model", spy_train)
    monkeypatch.setattr(evaluate_ai, "evaluate_on_test", spy_evaluate)

    metrics = evaluate_ai.evaluate_anomaly(development, test, epochs=2)
    calibration_results = metrics["threshold_calibration"]

    assert calibration_results["available"] is True
    assert calibration_results["training_records"] == 48
    assert calibration_results["validation_records"] == 16
    assert calibration_results["test_records"] == 16
    train_times = set(seen["train"])
    validation_times = {item["timestamp"] for item in development[48:]}
    test_times = {item["timestamp"] for item in test}
    assert train_times == {item["timestamp"] for item in development[:48]}
    assert not train_times & validation_times
    assert not train_times & test_times
    assert not validation_times & test_times
    assert len(seen["validation_errors"]) == 16
    assert len(seen["test_errors"]) == 16
    for row in calibration_results["strategies"]:
        assert row["threshold"] == pytest.approx(
            cal.calculate_threshold(
                seen["validation_errors"], row["strategy"], **row["params"]
            )
        )
    # The leaky keys (thresholds computed on the test errors) are gone.
    assert "holdout_threshold_comparison" not in metrics


def test_evaluate_anomaly_with_too_little_data_skips_calibration():
    data = make_records(20)
    metrics = evaluate_ai.evaluate_anomaly(data[:16], data[16:], epochs=1)

    assert metrics["threshold_calibration"]["available"] is False
    assert "Insufficient data" in metrics["threshold_calibration"]["reason"]
    assert "test_anomaly_rate_percent" in metrics


def test_evaluation_loader_orders_by_real_utc_instant(tmp_path, monkeypatch):
    import sqlite3

    path = tmp_path / "history.db"
    connection = sqlite3.connect(path)
    connection.execute(
        """
        CREATE TABLE network_tests (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            download_mbps REAL, upload_mbps REAL, ping_ms REAL,
            jitter_ms REAL, packet_loss REAL, connectivity_score REAL
        )
        """
    )
    # Text order differs from real order: 10:30+05:30 is 05:00Z, earliest.
    rows = [
        ("2026-11-01T06:00:00Z", 3.0),
        ("2026-11-01T10:30:00+05:30", 1.0),
        ("2026-11-01T05:30:00.000Z", 2.0),
    ]
    for timestamp, score in rows:
        connection.execute(
            "INSERT INTO network_tests (timestamp, download_mbps, upload_mbps, "
            "ping_ms, jitter_ms, packet_loss, connectivity_score) "
            "VALUES (?, 40, 10, 20, 2, 0, ?)",
            (timestamp, score),
        )
    connection.commit()
    connection.close()
    monkeypatch.setattr(ai_engine, "DB_PATH", path)

    data = evaluate_ai.load_complete_data()

    assert [item["values"][-1] for item in data] == [1.0, 2.0, 3.0]
    assert [item["timestamp"] for item in data] == [
        "2026-11-01T05:00:00.000Z",
        "2026-11-01T05:30:00.000Z",
        "2026-11-01T06:00:00.000Z",
    ]


# ------------------------------------------------------------
# Command line
# ------------------------------------------------------------

def test_cli_writes_report_without_touching_models(
    records, tmp_path, monkeypatch, capsys
):
    monkeypatch.setattr(ai_engine, "load_network_data", lambda **_kw: records)
    report_path = tmp_path / "report.json"

    code = calibrate_anomaly.main(
        ["--epochs", "2", "--strategy", "mean_std", "--report", str(report_path)]
    )

    assert code == 0
    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["selected"]["method"] == "mean_std(k=2)"
    assert report["saved"] is False
    assert "Artifacts not changed" in capsys.readouterr().out


def test_cli_reports_insufficient_data(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(ai_engine, "load_network_data", lambda **_kw: make_records(20))

    assert calibrate_anomaly.main(["--report", str(tmp_path / "r.json")]) == 1
    assert "Insufficient data" in capsys.readouterr().out


def test_cli_label_formats(tmp_path):
    as_object = tmp_path / "object.json"
    as_object.write_text(json.dumps({"2026-11-01T00:00:00Z": True}), encoding="utf-8")
    as_list = tmp_path / "list.json"
    as_list.write_text(
        json.dumps([{"timestamp": "2026-11-01T05:30:00+05:30", "anomaly": False}]),
        encoding="utf-8",
    )

    assert calibrate_anomaly.load_labels(as_object) == {
        "2026-11-01T00:00:00.000Z": True
    }
    assert calibrate_anomaly.load_labels(as_list) == {
        "2026-11-01T00:00:00.000Z": False
    }

    invalid = tmp_path / "invalid.json"
    invalid.write_text(json.dumps({"bad": "yes"}), encoding="utf-8")
    with pytest.raises(ValueError):
        calibrate_anomaly.load_labels(invalid)



# ------------------------------------------------------------
# Dashboard-triggered recalibration API (issue #152)
# ------------------------------------------------------------

def test_recalibration_api_publishes_and_returns_calibration_report(
    client, records, monkeypatch, isolated_main
):
    report = {
        "success": True,
        "saved": True,
        "training_records": 48,
        "validation_records": 12,
        "training_period": {"start": records[0]["timestamp"], "end": records[47]["timestamp"]},
        "validation_period": {"start": records[48]["timestamp"], "end": records[-1]["timestamp"]},
        "final_training_loss": 0.012,
        "validation_error_statistics": {"mean": 0.02, "std": 0.003},
        "selected": {
            "method": "percentile(q=95)",
            "threshold": 0.031,
            "validation": {"records_above_threshold": 1, "percent_above_threshold": 8.3},
        },
        "artifacts": {"version": "000123-20261205T100000Z"},
    }
    calls = {}

    def fake_calibrate(config, **kwargs):
        calls["config"] = config
        calls.update(kwargs)
        return report

    def fake_reload():
        main.ai_anomaly_threshold = 0.031
        main.ai_anomaly_threshold_info = {
            "source": "validation_calibration",
            "method": "percentile(q=95)",
            "calibration": {
                "training_records": 48,
                "validation_records": 12,
            },
            "artifact_version": "000123-20261205T100000Z",
            "artifact_message": None,
        }
        return True, "reloaded"

    monkeypatch.setenv("ANOMALY_CALIBRATION_TOKEN", "test-calibration-token")
    monkeypatch.setattr(main, "_anomaly_calibration_requests", {})
    monkeypatch.setattr(main, "AI_MODELS_READY", True)
    monkeypatch.setattr(main, "ai_anomaly_model", object())
    monkeypatch.setattr(main, "ai_scaler", {"mean": [], "scale": []})
    monkeypatch.setattr(main, "load_network_data", lambda **_kwargs: records)
    monkeypatch.setattr(main, "calibrate_anomaly_model", fake_calibrate)
    monkeypatch.setattr(main, "load_ai_models", fake_reload)

    response = client.post(
        "/api/ai/anomaly/calibrate",
        headers={"X-Anomaly-Calibration-Token": "test-calibration-token"},
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is True
    assert payload["report"]["selected"]["threshold"] == 0.031
    assert payload["anomaly_model"]["threshold"] == 0.031
    assert payload["anomaly_model"]["artifact_version"] == "000123-20261205T100000Z"
    assert payload["anomaly_model"]["calibration"]["validation_error_statistics"]["mean"] == 0.02
    assert calls["save"] is True
    assert calls["data"] == records
    assert calls["artifact_dir"] == isolated_main


def test_recalibration_api_returns_422_when_history_is_insufficient(
    client, records, monkeypatch
):
    monkeypatch.setenv("ANOMALY_CALIBRATION_TOKEN", "test-calibration-token")
    monkeypatch.setattr(main, "_anomaly_calibration_requests", {})
    monkeypatch.setattr(main, "AI_MODELS_READY", True)
    monkeypatch.setattr(main, "ai_anomaly_model", object())
    monkeypatch.setattr(main, "ai_scaler", {"mean": [], "scale": []})
    monkeypatch.setattr(main, "load_network_data", lambda **_kwargs: records)
    monkeypatch.setattr(
        main,
        "calibrate_anomaly_model",
        lambda *_args, **_kwargs: {
            "success": False,
            "message": "Insufficient data: need more complete records.",
        },
    )

    response = client.post(
        "/api/ai/anomaly/calibrate",
        headers={"X-Anomaly-Calibration-Token": "test-calibration-token"},
    )

    assert response.status_code == 422
    assert "Insufficient data" in response.json()["detail"]


def test_recalibration_api_rejects_unavailable_model(client, monkeypatch):
    monkeypatch.setenv("ANOMALY_CALIBRATION_TOKEN", "test-calibration-token")
    monkeypatch.setattr(main, "_anomaly_calibration_requests", {})
    monkeypatch.setattr(main, "AI_MODELS_READY", False)
    monkeypatch.setattr(main, "ai_anomaly_model", None)
    monkeypatch.setattr(main, "ai_scaler", None)

    response = client.post(
        "/api/ai/anomaly/calibrate",
        headers={"X-Anomaly-Calibration-Token": "test-calibration-token"},
    )

    assert response.status_code == 503



def test_recalibration_api_requires_admin_token(client, monkeypatch):
    monkeypatch.setenv("ANOMALY_CALIBRATION_TOKEN", "expected-secret")
    monkeypatch.setattr(main, "_anomaly_calibration_requests", {})

    response = client.post("/api/ai/anomaly/calibrate")

    assert response.status_code == 401


def test_recalibration_api_is_rate_limited_per_client(client, monkeypatch):
    monkeypatch.setenv("ANOMALY_CALIBRATION_TOKEN", "expected-secret")
    monkeypatch.setattr(main, "_anomaly_calibration_requests", {})
    monkeypatch.setattr(main, "AI_MODELS_READY", False)
    headers = {"X-Anomaly-Calibration-Token": "expected-secret"}

    first = client.post("/api/ai/anomaly/calibrate", headers=headers)
    second = client.post("/api/ai/anomaly/calibrate", headers=headers)

    assert first.status_code == 503
    assert second.status_code == 429
    assert int(second.headers["Retry-After"]) > 0
