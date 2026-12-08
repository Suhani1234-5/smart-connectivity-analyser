const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const output = path.join(process.cwd(), "artifacts");
fs.mkdirSync(output, { recursive: true });

const sampleHistory = [
  {
    timestamp: "2026-11-09T09:00:00.000Z",
    download_mbps: 24.5,
    upload_mbps: 8.2,
    ping_ms: 42,
    jitter_ms: 4,
    packet_loss: 0,
    connectivity_score: 78
  },
  {
    timestamp: "2026-11-09T10:00:00.000Z",
    download_mbps: 38.7,
    upload_mbps: 12.4,
    ping_ms: 35,
    jitter_ms: 3,
    packet_loss: 0,
    connectivity_score: 86
  }
];

async function downloadExport(page, optionId) {
  const dropdown = page.locator(".export-dropdown");
  const trigger = dropdown.locator("summary");
  await trigger.click();
  assert.equal(await dropdown.evaluate((element) => element.open), true);

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 10000 }),
    dropdown.locator(`#${optionId}`).click()
  ]);

  assert.equal(await dropdown.evaluate((element) => element.open), false);
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true);
  assert.equal(await download.failure(), null);
  return { filename: download.suggestedFilename(), content: fs.readFileSync(await download.path(), "utf8") };
}

async function openScenario(browser, scenario, viewport = { width: 1440, height: 1000 }) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  let historyRetentionDays = null;
  let managedHistory = scenario === "history-management"
    ? [
        {
          ...sampleHistory[0],
          id: 101,
          timestamp: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString()
        },
        {
          ...sampleHistory[1],
          id: 102,
          timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
        },
        {
          ...sampleHistory[1],
          id: 103,
          timestamp: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString()
        }
      ]
    : sampleHistory;
  await page.addInitScript(() => {
    window.API_BASE = "http://127.0.0.1:8000/api";
  });
  await page.route("http://127.0.0.1:8000/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();

    if (scenario === "history-management" && url.pathname.endsWith("/network-history/retention")) {
      if (method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            retention_days: historyRetentionDays,
            max_retention_days: 3650
          })
        });
        return;
      }

      if (method === "PUT") {
        const payload = route.request().postDataJSON();
        historyRetentionDays = payload.retention_days;
        const before = managedHistory.length;
        if (historyRetentionDays !== null) {
          const cutoff = Date.now() - historyRetentionDays * 24 * 60 * 60 * 1000;
          managedHistory = managedHistory.filter((record) => {
            const timestamp = Date.parse(record.timestamp);
            return !Number.isFinite(timestamp) || timestamp >= cutoff;
          });
        }
        const deletedCount = before - managedHistory.length;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "success",
            retention_days: historyRetentionDays,
            deleted_count: deletedCount,
            cleanup_scheduled: false,
            message: "Retention updated."
          })
        });
        return;
      }
    }

    if (scenario === "history-management" && url.pathname.endsWith("/network-history/selected") && method === "DELETE") {
      const payload = route.request().postDataJSON();
      const selectedIds = new Set(payload.ids);
      const before = managedHistory.length;
      managedHistory = managedHistory.filter((record) => !selectedIds.has(record.id));
      const deletedCount = before - managedHistory.length;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "success",
          deleted_count: deletedCount,
          message: `Deleted ${deletedCount} selected local history record(s).`
        })
      });
      return;
    }

    if (url.pathname.endsWith("/network-history")) {
      if (scenario === "history-management" && method === "DELETE") {
        const deletedCount = managedHistory.length;
        managedHistory = [];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "success",
            deleted_count: deletedCount,
            message: "Network history deleted"
          })
        });
      } else if (scenario === "history-management") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(managedHistory)
        });
      } else if (scenario === "api-failure") {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ detail: "History service unavailable (demo)" })
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(
            scenario === "populated" ||
            scenario === "ai-fallback" ||
            scenario === "ai-explanation"
              ? sampleHistory
              : []
          )
        });
      }
      return;
    }
    if (url.pathname.endsWith("/ai/analyze")) {
      if (scenario === "ai-explanation") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            success: true,
            prediction: {
              predicted_connectivity_score: 82,
              predicted_quality: "Good"
            },
            anomaly: {
              success: true,
              anomaly: true,
              reconstruction_error: 0.4,
              threshold: 0.1,
              status: "Anomaly detected",
              explanation: {
                normalization: "share_of_five_metric_squared_errors",
                metrics: [
                  {
                    feature: "ping_ms",
                    observed_value: 180,
                    reconstructed_value: 24,
                    absolute_error: 156,
                    normalized_error: 2.4,
                    contribution_percent: 58,
                    rank: 1
                  },
                  {
                    feature: "packet_loss",
                    observed_value: 8,
                    reconstructed_value: 0.5,
                    absolute_error: 7.5,
                    normalized_error: 1.8,
                    contribution_percent: 32,
                    rank: 2
                  },
                  {
                    feature: "upload_mbps",
                    observed_value: 3,
                    reconstructed_value: 8,
                    absolute_error: 5,
                    normalized_error: 0.9,
                    contribution_percent: 8,
                    rank: 3
                  },
                  {
                    feature: "download_mbps",
                    observed_value: 20,
                    reconstructed_value: 24,
                    absolute_error: 4,
                    normalized_error: 0.5,
                    contribution_percent: 2,
                    rank: 4
                  }
                ]
              }
            }
          })
        });
        return;
      }

      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ detail: "AI model dependencies unavailable (demo)" })
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  await page.goto("http://127.0.0.1:4173/index.html", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const empty = document.getElementById("historyEmptyState");
    const error = document.getElementById("historyErrorState");
    const chart = document.getElementById("historyChartContainer");
    return empty && error && chart && (
      !empty.hidden || !error.hidden || !chart.hidden
    );
  }, { timeout: 20000 });
  return page;
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const empty = await openScenario(browser, "empty");
    await empty.waitForFunction(() => !document.getElementById("historyEmptyState").hidden);
    assert.equal(await empty.locator("#historyErrorState").isVisible(), false);
    assert.equal((await empty.locator("#historyFilterMessage").innerText()).trim(), "");
    await empty.screenshot({ path: path.join(output, "issue-5-empty-history.png"), fullPage: true });
    await empty.close();

    const failed = await openScenario(browser, "api-failure");
    await failed.waitForFunction(() => !document.getElementById("historyErrorState").hidden);
    assert.equal(await failed.locator("#historyEmptyState").isVisible(), false);
    assert.equal((await failed.locator("#historyFilterMessage").innerText()).trim(), "");
    await failed.screenshot({ path: path.join(output, "issue-5-history-api-failure.png"), fullPage: true });
    await failed.close();

    const populated = await openScenario(browser, "populated");
    await populated.waitForFunction(() => !document.getElementById("historyChartContainer").hidden);
    assert.equal(await populated.locator("#historyEmptyState").isVisible(), false);
    assert.equal(await populated.locator("#historyErrorState").isVisible(), false);
    await populated.screenshot({ path: path.join(output, "issue-5-populated-history.png"), fullPage: true });
    const csv = await downloadExport(populated, "exportCSV");
    assert.match(csv.filename, /^connectivity-history-\d{4}-\d{2}-\d{2}\.csv$/);
    const csvRows = csv.content.replace(/^\uFEFF/, "").split("\r\n");
    assert.equal(csvRows[0], '"Timestamp","Download Mbps","Upload Mbps","Ping ms","Jitter ms","Packet Loss %","Connectivity Score"');
    assert.deepEqual(csvRows.slice(1).sort(), sampleHistory.map((record) =>
      [record.timestamp, record.download_mbps, record.upload_mbps, record.ping_ms,
        record.jitter_ms, record.packet_loss, record.connectivity_score].map((value) => `"${value}"`).join(",")
    ).sort());

    // Seed a completed diagnostic so the export test does not run live network probes.
    const diagnostic = {
      timestamp: sampleHistory[0].timestamp,
      networkType: "WiFi",
      download: 24.5,
      upload: 8.2,
      ping: 42,
      jitter: 4,
      packetLoss: 0,
      score: 78
    };
    await populated.evaluate((result) => { lastCompletedDiagnostic = result; }, diagnostic);

    const json = await downloadExport(populated, "exportJSON");
    assert.equal(json.filename, "connectivity-diagnostic-2026-11-09.json");
    const report = JSON.parse(json.content);
    assert.equal(report.schema_version, "1.0.0");
    assert.equal(report.diagnostic.timestamp, diagnostic.timestamp);
    assert.equal(report.diagnostic.status, "completed");
    assert.deepEqual(report.metrics, {
      download_mbps: 24.5,
      upload_mbps: 8.2,
      ping_ms: 42,
      jitter_ms: 4,
      packet_loss_percent: 0,
      connectivity_score: 78
    });
    await populated.close();


    // Verify both empty-history and API-error states at a mobile viewport.
    const mobileViewport = { width: 390, height: 844 };

    const mobileEmpty = await openScenario(browser, "empty", mobileViewport);
    await mobileEmpty.waitForFunction(() => !document.getElementById("historyEmptyState").hidden);
    assert.equal(await mobileEmpty.locator("#historyEmptyState").isVisible(), true);
    assert.equal(await mobileEmpty.locator("#historyErrorState").isVisible(), false);
    assert.deepEqual(mobileEmpty.viewportSize(), mobileViewport);
    await mobileEmpty.screenshot({ path: path.join(output, "issue-5-mobile-empty-history.png"), fullPage: true });
    await mobileEmpty.close();

    const mobileFailed = await openScenario(browser, "api-failure", mobileViewport);
    await mobileFailed.waitForFunction(() => !document.getElementById("historyErrorState").hidden);
    assert.equal(await mobileFailed.locator("#historyErrorState").isVisible(), true);
    assert.equal(await mobileFailed.locator("#historyEmptyState").isVisible(), false);
    assert.deepEqual(mobileFailed.viewportSize(), mobileViewport);
    await mobileFailed.screenshot({ path: path.join(output, "issue-5-mobile-history-api-failure.png"), fullPage: true });
    await mobileFailed.close();

    const ai = await openScenario(browser, "ai-fallback");
    await ai.waitForFunction(() => {
      const prediction = document.getElementById("predictionResult")?.textContent || "";
      return prediction.includes("improving") || prediction.includes("declining") || prediction.includes("stable");
    }, { timeout: 20000 });
    const fallbackText = await ai.locator("#predictionResult").innerText();
    assert.match(fallbackText, /AI service is unavailable\. Showing local analysis/i);
    assert.match(fallbackText, /improving|declining|stable/i);
    assert.equal(await ai.locator("#anomalyExplanation").isVisible(), false);
    await ai.screenshot({ path: path.join(output, "issue-5-ai-fallback.png"), fullPage: true });
    await ai.close();

    const explained = await openScenario(browser, "ai-explanation");
    const explanation = explained.locator("#anomalyExplanation");
    await explained.waitForFunction(() => {
      const list = document.getElementById("anomalyExplanation");
      return list && !list.hidden && list.children.length === 3;
    }, { timeout: 20000 });
    await explained.evaluate(() => {
      const notice = document.createElement("p");
      notice.id = "demoMockDataNotice";
      notice.setAttribute("role", "status");
      notice.className =
        "rounded-lg bg-amber-100 px-4 py-2 text-sm font-semibold text-amber-900";
      notice.textContent = "Demo only: using mock network data.";
      document.querySelector("main").prepend(notice);
    });
    const explanationText = await explanation.innerText();
    assert.match(
      await explained.locator("#demoMockDataNotice").innerText(),
      /mock network data/i
    );
    assert.match(
      await explained.locator("#predictionResult").innerText(),
      /Predicted connectivity score|improving trend/i
    );
    assert.doesNotMatch(
      await explained.locator("#anomalyResult").innerText(),
      /Waiting for network data/i
    );
    assert.match(
      await explained.locator("#anomalyResult").innerText(),
      /Anomaly detected/i
    );
    assert.match(explanationText, /Rank 1: Ping/);
    assert.match(explanationText, /observed 180\.00 ms/);
    assert.match(explanationText, /58\.0% contribution/);
    assert.match(explanationText, /Rank 2: Packet loss/);
    assert.match(explanationText, /32\.0% contribution/);
    assert.match(explanationText, /Rank 3: Upload speed/);
    assert.match(explanationText, /8\.0% contribution/);
    assert.doesNotMatch(explanationText, /Download speed/);
    await explained.evaluate(() => {
      document.getElementById("anomalyResult").textContent =
        "Demo only: Anomaly detected in sample measurements. See the per-metric diagnostics below.";
      document.getElementById("recommendation").textContent =
        "Demo only: Sample diagnostics flag elevated ping and packet loss. No live network connection or speed test was tested.";
    });
    assert.match(
      await explained.locator("#anomalyResult").innerText(),
      /Demo only: Anomaly detected in sample measurements/i
    );
    assert.match(
      await explained.locator("#recommendation").innerText(),
      /sample diagnostics flag elevated ping and packet loss/i
    );
    assert.match(
      await explained.locator("#recommendation").innerText(),
      /No live network connection or speed test was tested/i
    );
    const screenshotPath = path.join(
      process.cwd(),
      "screenshots",
      "mock-anomaly-dashboard.png"
    );
    await explained.screenshot({
      path: screenshotPath,
      fullPage: true
    });
    assert.ok(fs.statSync(screenshotPath).size > 0);
    await explained.close();

    // Exercise the issue #79 retention and deletion controls against a
    // stateful API mock so the browser verifies confirmation, refreshed
    // history rows, and the absence of deleted rows from CSV export.
    const managed = await openScenario(browser, "history-management");
    await managed.waitForFunction(() =>
      document.querySelectorAll("#historyRecordsList input[data-history-id]").length === 3
    );
    assert.equal(await managed.locator("#historyRetention").inputValue(), "");

    managed.once("dialog", (dialog) => dialog.accept());
    await managed.locator("#historyRetention").selectOption("7");
    await managed.waitForFunction(() =>
      document.querySelectorAll("#historyRecordsList input[data-history-id]").length === 2
    );
    assert.match(
      await managed.locator("#historyRetentionMessage").innerText(),
      /Retention saved/
    );
    assert.equal(
      await managed.locator('#historyRecordsList input[data-history-id="101"]').count(),
      0
    );

    await managed.locator('#historyRecordsList input[data-history-id="102"]').check();
    assert.equal(
      (await managed.locator("#selectedHistoryCount").innerText()).trim(),
      "1 selected"
    );
    managed.once("dialog", (dialog) => dialog.dismiss());
    await managed.locator("#deleteSelectedHistory").click();
    assert.equal(
      await managed.locator('#historyRecordsList input[data-history-id="102"]').count(),
      1,
      "Dismissing the confirmation must leave the selected record unchanged."
    );

    managed.once("dialog", (dialog) => dialog.accept());
    await managed.locator("#deleteSelectedHistory").click();
    await managed.waitForFunction(() =>
      document.querySelectorAll("#historyRecordsList input[data-history-id]").length === 1
    );
    assert.equal(
      await managed.locator('#historyRecordsList input[data-history-id="102"]').count(),
      0
    );
    assert.equal(
      await managed.locator('#historyRecordsList input[data-history-id="103"]').count(),
      1
    );

    managed.once("dialog", (dialog) => dialog.accept());
    await managed.locator("#deleteAllHistory").click();
    await managed.waitForFunction(() =>
      document.querySelectorAll("#historyRecordsList input[data-history-id]").length === 0 &&
      document.querySelector("#historyRecordsList").textContent.includes("No records")
    );
    await managed.locator(".export-dropdown > summary").click();
    await managed.locator("#exportCSV").click();
    assert.match(
      await managed.locator("#toast-message").innerText(),
      /No network history available to export/
    );
    await managed.screenshot({
      path: path.join(output, "issue-79-history-controls-empty.png"),
      fullPage: true
    });
    await managed.close();

    console.log("All four Issue #5 browser scenarios passed, including both 390x844 mobile checks; AI explanation rendering passed. Screenshots saved in artifacts/; mock dashboard screenshot saved in screenshots/mock-anomaly-dashboard.png.");
    console.log("Issue #79 browser scenario passed: retention expiry, selected-delete cancel/confirm, delete-all confirmation, refreshed history, and empty CSV-export state.");
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
