const test = require("node:test");
const assert = require("node:assert/strict");

const {
  renderAIAnomalyStatus,
  recalibrateAnomalyThreshold
} = require("../js/script.js");

function makeElement() {
  return {
    textContent: "",
    disabled: false,
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; }
  };
}

function withDocument(elements, run) {
  const previous = global.document;
  global.document = {
    getElementById: (id) => elements[id] || null
  };
  return Promise.resolve()
    .then(run)
    .finally(() => { global.document = previous; });
}

test("renderAIAnomalyStatus displays threshold, method, artifact and validation details", async () => {
  const status = makeElement();
  await withDocument({ anomalyCalibrationStatus: status }, () => {
    renderAIAnomalyStatus({
      anomaly_model: {
        loaded: true,
        threshold: 0.031,
        threshold_source: "validation_calibration",
        threshold_method: "percentile(q=95)",
        artifact_version: "000123-20261205T100000Z",
        calibration: {
          training_records: 48,
          validation_records: 12,
          validation_error_statistics: { mean: 0.02, std: 0.003 }
        }
      }
    });
    assert.match(status.textContent, /0\.031000/);
    assert.match(status.textContent, /percentile\(q=95\)/);
    assert.match(status.textContent, /000123-20261205T100000Z/);
    assert.match(status.textContent, /48 training \/ 12 validation/);
    assert.match(status.textContent, /Validation error mean: 0\.020000/);
  });
});

test("recalibrateAnomalyThreshold posts to the API and refreshes published status", async () => {
  const button = makeElement();
  button.textContent = "Recalibrate anomaly threshold";
  const status = makeElement();
  const token = makeElement();
  token.value = "test-admin-token";
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, options = {}) => {
    calls.push({ url, options, disabledDuringRequest: button.disabled });
    if (url.endsWith("/ai/anomaly/calibrate")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          anomaly_model: { threshold: 0.031, artifact_version: "v-test" },
          report: { artifacts: { version: "v-test" } }
        })
      };
    }
    return {
      ok: true,
      json: async () => ({
        success: true,
        anomaly_model: {
          loaded: true,
          threshold: 0.031,
          threshold_source: "validation_calibration",
          threshold_method: "percentile(q=95)",
          artifact_version: "v-test",
          calibration: { training_records: 48, validation_records: 12 }
        }
      })
    };
  };

  try {
    await withDocument({
      recalibrateAnomalyThreshold: button,
      anomalyCalibrationStatus: status,
      anomalyCalibrationToken: token
    }, async () => {
      const result = await recalibrateAnomalyThreshold();
      assert.equal(result.success, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].options.method, "POST");
      assert.equal(calls[0].options.headers["X-Anomaly-Calibration-Token"], "test-admin-token");
      assert.match(calls[0].url, /\/ai\/anomaly\/calibrate$/);
      assert.equal(calls[0].disabledDuringRequest, true);
      assert.match(calls[1].url, /\/ai\/status$/);
      assert.equal(button.disabled, false);
      assert.equal(button.textContent, "Recalibrate anomaly threshold");
      assert.match(status.textContent, /v-test/);
      assert.match(status.textContent, /Recalibration completed/);
    });
  } finally {
    global.fetch = previousFetch;
  }
});

test("recalibrateAnomalyThreshold restores the control after an API error", async () => {
  const button = makeElement();
  button.textContent = "Recalibrate anomaly threshold";
  const status = makeElement();
  const token = makeElement();
  token.value = "test-admin-token";
  const previousFetch = global.fetch;
  global.fetch = async () => ({
    ok: false,
    json: async () => ({ detail: "Insufficient calibration data." })
  });

  try {
    await withDocument({
      recalibrateAnomalyThreshold: button,
      anomalyCalibrationStatus: status,
      anomalyCalibrationToken: token
    }, async () => {
      const result = await recalibrateAnomalyThreshold();
      assert.equal(result, null);
      assert.match(status.textContent, /Insufficient calibration data/);
      assert.equal(button.disabled, false);
      assert.equal(button.textContent, "Recalibrate anomaly threshold");
    });
  } finally {
    global.fetch = previousFetch;
  }
});
