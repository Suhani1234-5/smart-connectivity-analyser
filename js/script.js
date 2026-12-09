/* =========================================================
   SMART CONNECTIVITY ANALYSER
   COMPLETE CORRECTED SCRIPT
   ========================================================= */

const API_BASE =
    typeof window !== "undefined" && window.API_BASE
        ? window.API_BASE
        : "http://127.0.0.1:8000/api";

const $ = (id) => typeof document === "undefined" ? null : document.getElementById(id);

let applicationInitialized = false;
let testInProgress = false;
let speedTest = null;
let speedTestTimeout = null;
let activeSpeedTestFinish = null;
let activeDiagnosticEventSource = null;
let activeDiagnosticStreamAbort = null;
const activeDiagnosticAbortControllers = new Set();
let activeDiagnosticCancelled = false;
let activeDiagnosticCancellationPromise = null;
let activeDiagnosticCancelReject = null;
let diagnosticProgressState = { stages: {} };
let networkChart = null;
let forecastChart = null;
let latestForecastData = null;
let connectivityMap = null;
let connectivityTileLayer = null;
let mapTileLoadFailed = false;
let userMarker = null;
let locationAccuracyCircle = null;
let locationRequestId = 0;
let savedMarkers = [];
let sessionTimer = null;
let sessionStartTime = Date.now();
let lastTestTime = null;
let lastCompletedDiagnostic = null;
let downtimeSeconds = 0;
let currentLocation = null;
let sessionTests = [];
let selectedHistoryIds = new Set();
let selectedReportSessionId = null;
const sessionReportMetadataById = new Map();
let savedLocations = [];
let metricsRestoredFromHistory = false;
let offlineClearedMetrics = false;
let wasDeviceOffline = false;

let currentMetrics = {
    download: null,
    upload: null,
    ping: null,
    jitter: null,
    packetLoss: null,
    // How packetLoss was measured: "icmp", "tcp" or null (unknown).
    packetLossMethod: null,
    networkType: "Unknown",
    networkTypeDetail: "Connection type",
    score: 0
};

// ─── Metric Units (loaded from js/metrics.js) ──────────
const _metrics =
    typeof require === "function"
        ? require("./metrics.js")
        : {
            METRIC_UNITS: globalThis.METRIC_UNITS,
            isValidMetric: globalThis.isValidMetric,
            safeNumber: globalThis.safeNumber,
            firstValid: globalThis.firstValid,
            isValidMeasurement: globalThis.isValidMeasurement,
            firstValidMeasurement: globalThis.firstValidMeasurement,
            listUnavailableMetrics: globalThis.listUnavailableMetrics,
            isValidMetricNumber: globalThis.isValidMetricNumber,
            formatNumber: globalThis.formatNumber,
            formatMetric: globalThis.formatMetric,
            formatNetworkMetric: globalThis.formatNetworkMetric
        };

var {
    METRIC_UNITS,
    isValidMetric,
    safeNumber,
    firstValid,
    isValidMeasurement,
    firstValidMeasurement,
    listUnavailableMetrics,
    isValidMetricNumber,
    formatNumber,
    formatMetric,
    formatNetworkMetric
} = _metrics;

const _alertThresholds =
    typeof require === "function"
        ? require("./alert-thresholds.js")
        : {
            DEFAULT_ALERT_THRESHOLDS: globalThis.DEFAULT_ALERT_THRESHOLDS,
            validateAlertThresholds: globalThis.validateAlertThresholds,
            evaluateNetworkAlerts: globalThis.evaluateNetworkAlerts,
            classifyNetworkQuality: globalThis.classifyNetworkQuality
        };

const alertThresholdDefaults = _alertThresholds.DEFAULT_ALERT_THRESHOLDS;
const validateAlertThresholdConfig = _alertThresholds.validateAlertThresholds;
const evaluateNetworkAlertMetrics = _alertThresholds.evaluateNetworkAlerts;
const classifyNetworkQualityFromThresholds = _alertThresholds.classifyNetworkQuality;

let alertThresholds = { ...alertThresholdDefaults };

const ANOMALY_METRIC_LABELS = Object.freeze({
    download_mbps: "Download speed",
    upload_mbps: "Upload speed",
    ping_ms: "Ping",
    jitter_ms: "Jitter",
    packet_loss: "Packet loss"
});

// Snapshot of the last completed measurements, taken BEFORE any testing
// state is applied. While a test runs, the dashboard keeps showing these
// values; on failure they are restored (see restorePreviousMetrics).
// This must be captured before currentMetrics is reset — snapshotting
// after the reset would only preserve the null values (PR #66 review).
let previousMetrics = null;

// Latest intermediate (partial) Cloudflare bandwidth values, kept
// separate from currentMetrics (PR #108 review): onResultsChange fires
// repeatedly while the speed test runs, and those partial values must
// never block the final onFinish result or count as a completed
// measurement. They are only ever live values — the committed result
// comes from applyBandwidthMetrics() with the onFinish values.
let liveBandwidthMetrics = {
    download: null,
    upload: null
};

function setText(id, value) {
    const element = $(id);
    if (element) element.textContent = value;
}

function showToast(message) {
    const toast = $("toast");
    const toastMessage = $("toast-message");

    if (!toast) return;

    if (toastMessage) toastMessage.textContent = message;

    toast.classList.add("show");

    clearTimeout(showToast.timeout);

    showToast.timeout = setTimeout(() => {
        toast.classList.remove("show");
    }, 3000);
}

function setAlertThresholdInputs(values) {
    if ($("alertLatency")) $("alertLatency").value = values.latency_ms;
    if ($("alertJitter")) $("alertJitter").value = values.jitter_ms;
    if ($("alertPacketLoss")) $("alertPacketLoss").value = values.packet_loss_percent;
}

async function loadAlertThresholds() {
    try {
        const response = await fetch(`${API_BASE}/alert-thresholds`, { cache: "no-store" });
        if (!response.ok) throw new Error("Could not load saved alert thresholds.");
        const data = await response.json();
        alertThresholds = validateAlertThresholdConfig(data.thresholds);
        setAlertThresholdInputs(alertThresholds);
        setText("alertThresholdMessage", "Saved warning thresholds loaded.");
    } catch (error) {
        alertThresholds = { ...alertThresholdDefaults };
        setAlertThresholdInputs(alertThresholds);
        setText("alertThresholdMessage", error.message || "Using default warning thresholds.");
    }
}

async function saveAlertThresholds() {
    try {
        const raw = {
            latency_ms: $("alertLatency")?.value ?? "",
            jitter_ms: $("alertJitter")?.value ?? "",
            packet_loss_percent: $("alertPacketLoss")?.value ?? ""
        };
        const empty = Object.entries(raw).find(([, value]) => String(value).trim() === "");
        if (empty) {
            throw new Error(`${empty[0]} is required; enter a number before saving.`);
        }

        const candidate = Object.fromEntries(
            Object.entries(raw).map(([name, value]) => [name, Number(value)])
        );
        const normalized = validateAlertThresholdConfig(candidate);
        const response = await fetch(`${API_BASE}/alert-thresholds`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(normalized)
        });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(typeof data.detail === "string" ? data.detail : "Invalid alert thresholds.");
        }

        alertThresholds = validateAlertThresholdConfig(data.thresholds);
        setAlertThresholdInputs(alertThresholds);
        setText("alertThresholdMessage", "Alert thresholds saved.");
        applyConnectivityStatusIndicator();
        updateNetworkRecommendation();
        showToast("Network alert thresholds saved.");
    } catch (error) {
        setText("alertThresholdMessage", error.message || "Could not save alert thresholds.");
    }
}

async function resetAlertThresholds() {
    try {
        const response = await fetch(`${API_BASE}/alert-thresholds/reset`, { method: "POST" });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(typeof data.detail === "string" ? data.detail : "Could not reset alert thresholds.");
        }

        alertThresholds = validateAlertThresholdConfig(data.thresholds);
        setAlertThresholdInputs(alertThresholds);
        setText("alertThresholdMessage", "Default warning thresholds restored.");
        applyConnectivityStatusIndicator();
        updateNetworkRecommendation();
        showToast("Default alert thresholds restored.");
    } catch (error) {
        setText("alertThresholdMessage", error.message || "Could not reset alert thresholds.");
    }
}

// ─── Format Metric ─────────────────────────────────────

// ─── Shared Connectivity Score (loaded from js/connectivity-score.js) ──
const sharedCalculateConnectivityScore =
    typeof calculateConnectivityScore !== "undefined"
        ? calculateConnectivityScore
        : require("./connectivity-score.js").calculateConnectivityScore;
/**
 * Mark the Start Test button as busy without using the `disabled`
 * attribute. A disabled button loses keyboard focus, which drops a
 * keyboard user back to the top of the page. Repeat clicks are already
 * ignored by the `testInProgress` check in startNetworkTest().
 */
function setStartButtonBusy(button, busy) {
    if (!button) return;

    button.setAttribute?.("aria-disabled", String(busy));
    button.setAttribute?.("aria-busy", String(busy));

    const label = $("startTestLabel");

    if (label) {
        label.textContent = busy ? "Testing..." : "Start Test";
    }
}

function setProgress(id, value) {
    const element = $(id);

    if (!element || !element.style) return;

    element.style.width =
        `${Math.max(0, Math.min(100, Number(value) || 0))}%`;
}

/* =========================================================
   INITIALIZATION
   ========================================================= */

if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
        document.addEventListener(
            "DOMContentLoaded",
            initializeApplication,
            { once: true }
        );
    } else {
    initializeApplication();
}
}

async function initializeApplication() {
    if (applicationInitialized) return;

    applicationInitialized = true;
    wasDeviceOffline = isDeviceOffline();

    setupButtons();
    await loadAlertThresholds();
    await loadDiagnosticProfiles();
    await loadNetworkInterfaces();
    setupNetworkListeners();
    detectNetworkType();
    applyConnectivityStatusIndicator();

    initializeMap();
    initializeChart();
    checkBrowserCapabilities();
    loadSavedLocations();

    await loadNetworkHistory();
    await loadHistoryRetentionPolicy();

    updateDashboard();
    updateApplicationReadiness();
    updateAIAnalysis();
    void loadAIStatus();
    updateAISectionsFromBackend();
    loadConnectivityForecast();
    updateNetworkRecommendation();

    startSessionTimer();

    console.log("Smart Connectivity Analyser initialized.");
}

/* =========================================================
   BUTTONS + NETWORK EVENTS
   ========================================================= */

function closeExportDropdown(button) {
    const dropdown = button?.closest?.(".export-dropdown");
    if (!dropdown) return;

    dropdown.open = false;
    dropdown.querySelector("summary")?.focus();
}

function setupButtons() {
    $("startTest")?.addEventListener("click", startNetworkTest);
    $("recalibrateAnomalyThreshold")?.addEventListener("click", () => {
        void recalibrateAnomalyThreshold();
    });
    $("cancelNetworkTest")?.addEventListener("click", cancelNetworkTest);

    $("exportCSV")?.addEventListener("click", (event) => {
        closeExportDropdown(event.currentTarget);
        exportHistoryToCSV();
    });
    $("exportJSON")?.addEventListener("click", (event) => {
        closeExportDropdown(event.currentTarget);
        exportDiagnosticToJSON();
    });
    $("printReport")?.addEventListener("click", (event) => {
        closeExportDropdown(event.currentTarget);
        printDiagnosticReport();
    });

    if (
        typeof window !== "undefined" &&
        typeof window.addEventListener === "function"
    ) {
        if (typeof window.removeEventListener === "function") {
            window.removeEventListener("beforeprint", syncPrintableReportFromSelection);
        }
        window.addEventListener("beforeprint", syncPrintableReportFromSelection);
    }

    $("historyRetention")?.addEventListener("change", (event) => {
        void updateHistoryRetentionPolicy(event.target.value);
    });

    $("selectAllHistoryRecords")?.addEventListener("change", (event) => {
        selectedHistoryIds.clear();
        if (event.target.checked) {
            sessionTests.forEach((item) => {
                if (Number.isSafeInteger(item.id) && item.id > 0) {
                    selectedHistoryIds.add(item.id);
                }
            });
        }
        renderHistoryRecords(sessionTests);
        syncPrintableReportFromSelection();
    });

    $("historyRecordsList")?.addEventListener("change", (event) => {
        const checkbox = event.target.closest?.("input[data-history-id]");
        if (!checkbox) return;
        const id = Number(checkbox.dataset.historyId);
        if (!Number.isSafeInteger(id) || id <= 0) return;
        if (checkbox.checked) selectedHistoryIds.add(id);
        else selectedHistoryIds.delete(id);
        updateHistorySelectionControls();
        syncPrintableReportFromSelection();
    });

    $("historyRecordsList")?.addEventListener("click", (event) => {
        const printButton = event.target.closest?.("button[data-print-history-id]");
        if (!printButton) return;
        const id = Number(printButton.dataset.printHistoryId);
        if (!Number.isSafeInteger(id) || id <= 0) return;
        const record = sessionTests.find((item) => item.id === id);
        if (!record) return;
        selectedReportSessionId = id;
        printDiagnosticReport(record);
    });

    $("deleteSelectedHistory")?.addEventListener("click", () => {
        void deleteSelectedHistoryRecords();
    });

    $("deleteAllHistory")?.addEventListener("click", () => {
        void deleteAllNetworkHistory();
    });

    $("historyRange")?.addEventListener("change", (event) => {
        loadNetworkHistory(event.target.value);
    });

    $("historyMetric")?.addEventListener("change", (event) => {
        applyHistoryMetricFilter(event.target.value);
    });

    // Apply history filters.
    $("applyHistoryFilters")?.addEventListener(
        "click",
        () => loadNetworkHistory()
    );

    // Reset history filters.
    $("resetHistoryFilters")?.addEventListener(
        "click",
        resetNetworkHistoryFilters
    );

    // History empty/error state next actions (Issue #142).
    // Run a test reuses the dashboard's own Start Test control;
    // Clear filters reuses the existing reset, which reloads
    // history; Try again re-runs the failed history request.
    $("historyEmptyRunTest")?.addEventListener("click", () => {
        $("startTest")?.click();
    });

    $("historyEmptyClearFilters")?.addEventListener(
        "click",
        resetNetworkHistoryFilters
    );

    $("historyErrorRetry")?.addEventListener("click", () => {
        void loadNetworkHistory();
    });

    $("detectLocation")?.addEventListener(
        "click",
        detectLocation
    );

    $("retryMap")?.addEventListener("click", retryMapLoading);

    $("saveLocation")?.addEventListener(
        "click",
        saveLocation
    );

    $("findBetterArea")?.addEventListener(
        "click",
        findBetterArea
    );

    $("forecastMetric")?.addEventListener("change", (event) => {
        if (latestForecastData) {
            updateForecastChart(latestForecastData, event.target.value);
        }
    });

    $("saveAlertThresholds")?.addEventListener("click", () => {
        void saveAlertThresholds();
    });
    $("resetAlertThresholds")?.addEventListener("click", () => {
        void resetAlertThresholds();
    });
}

const STATUS_INDICATOR_CLASSES = Object.freeze([
    "connected",
    "online",
    "disconnected",
    "offline",
    "testing",
    "excellent",
    "good",
    "fair",
    "poor"
]);

// ─── Network Status & Type Detection (loaded from js/network-status.js) ──
const _networkStatus =
    typeof require === "function"
        ? require("./network-status.js")
        : {
            getBrowserConnection: globalThis.getBrowserConnection,
            resolveNetworkType: globalThis.resolveNetworkType,
            isDeviceOffline: globalThis.isDeviceOffline,
            resolveConnectivityIndicator: globalThis.resolveConnectivityIndicator,
            resolveDashboardDisplayState: globalThis.resolveDashboardDisplayState,
            normalizePacketLossMethod: globalThis.normalizePacketLossMethod,
            describePacketLossMethod: globalThis.describePacketLossMethod
        };

var {
    getBrowserConnection,
    resolveNetworkType,
    isDeviceOffline,
    resolveConnectivityIndicator,
    resolveDashboardDisplayState,
    normalizePacketLossMethod,
    describePacketLossMethod
} = _networkStatus;

function clearLiveMetrics() {
    currentMetrics.download = null;
    currentMetrics.upload = null;
    currentMetrics.ping = null;
    currentMetrics.jitter = null;
    currentMetrics.packetLoss = null;
    currentMetrics.packetLossMethod = null;
    currentMetrics.score = 0;
    metricsRestoredFromHistory = false;
    offlineClearedMetrics = true;
}

// ─── Previous-Metrics Snapshot (Issue #59) ─────────────

/**
 * Save the last completed measurements BEFORE any testing state is
 * applied. Must be called before currentMetrics is reset in
 * startNetworkTest(); snapshotting afterwards would only preserve the
 * null values (the ordering bug flagged in the PR #66 review).
 */
function snapshotPreviousMetrics() {
    previousMetrics = { ...currentMetrics };
}

/**
 * Put the snapshotted measurements back into currentMetrics (e.g. after
 * a failed test or an offline interruption) and clear the snapshot so a
 * later finally block does not restore them a second time.
 */
function restorePreviousMetrics() {
    if (!previousMetrics) return false;

    currentMetrics = { ...previousMetrics };
    previousMetrics = null;
    metricsRestoredFromHistory = false;

    return true;
}

/**
 * True when at least one new measurement was produced by the current run.
 * A run that measured nothing at all is a failed test, not a success.
 */
function hasNewMeasurements() {
    return (
        currentMetrics.download !== null ||
        currentMetrics.upload !== null ||
        currentMetrics.ping !== null ||
        currentMetrics.jitter !== null ||
        currentMetrics.packetLoss !== null
    );
}

function applyThresholdQualityStatus(indicator, thresholdStatus) {
    if (!thresholdStatus) return indicator;

    return {
        ...indicator,
        status: thresholdStatus.charAt(0).toUpperCase() + thresholdStatus.slice(1),
        dotClass: thresholdStatus
    };
}

function applyConnectivityStatusIndicator(score = currentMetrics.score) {
    let indicator = resolveConnectivityIndicator(score, {
        isOffline: isDeviceOffline(),
        isTesting: testInProgress
    });

    if (!isDeviceOffline() && !testInProgress) {
        const thresholdStatus = classifyNetworkQualityFromThresholds({
            latency_ms: currentMetrics.ping,
            jitter_ms: currentMetrics.jitter,
            packet_loss_percent: currentMetrics.packetLoss
        }, alertThresholds);
        // Configured thresholds are authoritative in both directions: a
        // relaxed threshold may improve the status, while a stricter one
        // may downgrade it. Do not retain a stale score-based severity.
        indicator = applyThresholdQualityStatus(indicator, thresholdStatus);
    }

    if (typeof document === "undefined") {
        return indicator;
    }

    setText("status", indicator.status);

    const dot = typeof $ === "function" ? $("networkStatusDot") : null;
    if (dot) {
        dot.classList?.remove(...STATUS_INDICATOR_CLASSES);
        dot.classList?.add(indicator.dotClass);
        if (dot.dataset) {
            dot.dataset.status = indicator.status.toLowerCase();
        }
        dot.setAttribute?.("aria-label", `Connectivity status: ${indicator.status}`);
        dot.setAttribute?.("title", `Connectivity status: ${indicator.status}`);
    }

    const statusEl = typeof $ === "function" ? $("status") : null;
    if (statusEl) {
        statusEl.classList?.remove(...STATUS_INDICATOR_CLASSES);
        statusEl.classList?.add(indicator.dotClass);
    }

    return indicator;
}

function handleConnectivityTransition({ showToastNotification = false } = {}) {
    const network = detectNetworkType();
    const offline = network.type === "Offline" || isDeviceOffline();

    if (offline) {
        clearLiveMetrics();
        updateDashboard();
        updateApplicationReadiness();
        updateNetworkRecommendation();

        if (!testInProgress) {
            setText(
                "testMessage",
                "Your device is offline. Connect to a network first."
            );
        }

        if (showToastNotification && !wasDeviceOffline) {
            showToast("Internet connection lost.");
        }
    } else {
        if (wasDeviceOffline && !testInProgress) {
            setText(
                "testMessage",
                "Run a connectivity test to analyse your network."
            );
        }

        updateDashboard();
        updateApplicationReadiness();
        updateNetworkRecommendation();

        if (showToastNotification && wasDeviceOffline) {
            showToast("Internet connection restored.");
        }
    }

    wasDeviceOffline = offline;
}

function setupNetworkListeners() {
    window.addEventListener("online", () => {
        handleConnectivityTransition({ showToastNotification: true });
    });

    window.addEventListener("offline", () => {
        handleConnectivityTransition({ showToastNotification: true });
    });

    const connection = getBrowserConnection();

    if (connection && typeof connection.addEventListener === "function") {
        connection.addEventListener("change", () => {
            handleConnectivityTransition({ showToastNotification: true });
        });
    } else if (connection && "onchange" in connection) {
        connection.onchange = () => {
            handleConnectivityTransition({ showToastNotification: true });
        };
    }

    window.addEventListener("resize", () => {
        connectivityMap?.invalidateSize();
        networkChart?.resize();
        forecastChart?.resize();
    });

    setInterval(() => {
        if (isDeviceOffline()) {
            downtimeSeconds++;
        }

        updateSessionStatistics();
    }, 1000);
}

function updateNetworkStatus() {
    return applyConnectivityStatusIndicator(currentMetrics.score);
}

/**
 * Resolves reliable network type information from browser connection data.
 *
 * Distinguishes verified physical media (Wi-Fi, Cellular, Ethernet, Bluetooth, WiMAX)
 * from synthetic or unverified metrics. Avoids presenting an unverified cellular
 * generation (e.g. from effectiveType '3g'/'4g') as a confirmed hardware result.
 *
 * @param {Object|null|undefined} connection - navigator.connection object
 * @param {boolean} [isOnline=true] - Browser online status
 * @returns {{type: string, detail: string, isKnown: boolean, effectiveType: string|null}}
 */
// resolveNetworkType is loaded from js/network-status.js

function detectNetworkType() {
    const isOnline =
        typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
            ? navigator.onLine
            : true;

    const connection = getBrowserConnection();

    const result = resolveNetworkType(connection, isOnline);

    currentMetrics.networkType = result.type;
    currentMetrics.networkTypeDetail = result.detail;

    if (typeof document !== "undefined") {
        setText("networkType", result.type);
        setText("networkTypeDetail", result.detail);

        const networkTypeEl = typeof $ === "function" ? $("networkType") : null;
        if (networkTypeEl) {
            networkTypeEl.setAttribute("title", result.detail);
            networkTypeEl.dataset.known = String(result.isKnown);
        }
    }

    return result;
}

/* =========================================================
   MAP - OPENSTREETMAP
   ========================================================= */

function setMapStatus(message, canRetry = false) {
    setText("mapStatus", message);
    const retryButton = $("retryMap");
    if (retryButton) retryButton.hidden = !canRetry;
}

function clearCurrentLocation() {
    currentLocation = null;

    if (connectivityMap && userMarker) {
        try {
            connectivityMap.removeLayer(userMarker);
        } catch (error) {
            console.warn("Could not remove the previous location marker:", error);
        }
    }

    if (connectivityMap && locationAccuracyCircle) {
        try {
            connectivityMap.removeLayer(locationAccuracyCircle);
        } catch (error) {
            console.warn("Could not remove the previous location accuracy circle:", error);
        }
    }

    userMarker = null;
    locationAccuracyCircle = null;

    if (connectivityMap) {
        try {
            connectivityMap.setView([0, 0], 2);
        } catch (error) {
            console.warn("Could not reset the map after clearing the detected location:", error);
        }
    }
}

function resolveLocationZoom(accuracy) {
    if (accuracy === null || accuracy === undefined || accuracy === "") return 13;
    const value = Number(accuracy);
    if (!Number.isFinite(value) || value <= 0) return 13;
    if (value <= 50) return 18;
    if (value <= 100) return 17;
    if (value <= 250) return 16;
    if (value <= 500) return 15;
    if (value <= 1500) return 14;
    if (value <= 5000) return 12;
    return 10;
}

function formatLocationAccuracy(accuracy) {
    if (accuracy === null || accuracy === undefined || accuracy === "") return "unknown";
    const value = Number(accuracy);
    if (!Number.isFinite(value) || value < 0) return "unknown";
    if (value >= 1000) return `±${(value / 1000).toFixed(1)} km`;
    return `±${Math.round(value)} m`;
}

function applyCurrentLocationToMap() {
    if (!currentLocation || !connectivityMap || typeof L === "undefined") {
        return false;
    }

    const { latitude, longitude, accuracy } = currentLocation;
    const point = [latitude, longitude];
    const zoom = resolveLocationZoom(accuracy);
    const accuracyText = formatLocationAccuracy(accuracy);

    try {
        connectivityMap.setView(point, zoom);

        if (userMarker) {
            userMarker.setLatLng(point);
        } else {
            userMarker = L.marker(point).addTo(connectivityMap);
        }

        userMarker
            .bindPopup(
                `<b>Your detected location</b><br>${latitude.toFixed(6)}, ${longitude.toFixed(6)}<br>Accuracy: ${accuracyText}`
            )
            .openPopup();

        if (Number.isFinite(Number(accuracy)) && Number(accuracy) > 0) {
            if (locationAccuracyCircle) {
                locationAccuracyCircle.setLatLng(point).setRadius(Number(accuracy));
            } else {
                locationAccuracyCircle = L.circle(point, {
                    radius: Number(accuracy),
                    color: "#2563eb",
                    fillColor: "#3b82f6",
                    fillOpacity: 0.15,
                    weight: 1.5
                }).addTo(connectivityMap);
            }
        } else if (locationAccuracyCircle) {
            connectivityMap.removeLayer(locationAccuracyCircle);
            locationAccuracyCircle = null;
        }

        const lowAccuracy = Number.isFinite(Number(accuracy)) && Number(accuracy) > 2000;
        setText(
            "locationResult",
            lowAccuracy
                ? `Location detected: ${latitude.toFixed(6)}, ${longitude.toFixed(6)} (${accuracyText}). Accuracy is low; move outdoors or retry for a better GPS fix.`
                : `Location detected: ${latitude.toFixed(6)}, ${longitude.toFixed(6)} (${accuracyText}).`
        );
        return true;
    } catch (error) {
        console.warn("Could not apply the detected location to the map:", error);
        setText("locationResult", "Location detected, but the map could not be updated. Retry the map.");
        setMapStatus("The map could not display your detected location. Please retry.", true);
        return false;
    }
}

function initializeMap() {
    const mapElement = $("connectivityMap");

    if (!mapElement) {
        console.warn("Map container not found.");
        return false;
    }

    if (typeof L === "undefined") {
        console.error("Leaflet is not loaded.");
        setMapStatus("The connectivity map is unavailable because the map library did not load. Your other dashboard features are still available.", true);
        return false;
    }

    if (connectivityMap) {
        setTimeout(() => connectivityMap?.invalidateSize(true), 150);
        return applyCurrentLocationToMap();
    }

    try {
        connectivityMap = L.map(mapElement, {
            zoomControl: true,
            scrollWheelZoom: true
        }).setView([0, 0], 2);

        connectivityTileLayer = L.tileLayer(
            "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
            {
                minZoom: 1,
                maxZoom: 19,
                attribution:
                    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            }
        );

        connectivityTileLayer.on("tileerror", () => {
            mapTileLoadFailed = true;
            console.warn("OpenStreetMap tile failed to load.");
            setMapStatus("Some map tiles could not be loaded. Check your connection and retry.", true);
        });

        connectivityTileLayer.on("load", () => {
            if (!mapTileLoadFailed) {
                setMapStatus(currentLocation
                    ? "Map ready. Your detected coordinates and reported accuracy are shown."
                    : "Map ready. Detect your location to center the map.", false);
            }
        });

        connectivityTileLayer.addTo(connectivityMap);

        connectivityMap.whenReady(() => {
            setTimeout(() => connectivityMap?.invalidateSize(true), 250);
        });

        mapTileLoadFailed = false;
        const locationApplied = applyCurrentLocationToMap();
        if (!locationApplied) {
            setMapStatus("Map ready. Detect your location to center the map.", false);
        }
        console.log("OpenStreetMap initialized.");
        return true;
    } catch (error) {
        console.error("Map initialization failed:", error);
        try {
            connectivityMap?.remove();
        } catch (_) {
            // Cleanup is best-effort; map errors must not affect the dashboard.
        }
        connectivityMap = null;
        connectivityTileLayer = null;
        userMarker = null;
        setMapStatus("The connectivity map could not be started. You can retry without refreshing the dashboard.", true);
        return false;
    }
}

function retryMapLoading() {
    if (connectivityTileLayer && connectivityMap) {
        mapTileLoadFailed = false;
        setMapStatus("Retrying map tiles…", false);
        connectivityTileLayer.redraw();
        applyCurrentLocationToMap();
        return;
    }

    if (connectivityMap) {
        try {
            connectivityMap.remove();
        } catch (_) {
            // Reinitialization should still be attempted.
        }
        connectivityMap = null;
        connectivityTileLayer = null;
        userMarker = null;
    }

    initializeMap();
}

function ensureMapReady() {
    if (!connectivityMap) {
        initializeMap();
    }

    if (connectivityMap) {
        setTimeout(() => {
            connectivityMap.invalidateSize(true);
        }, 100);
    }
}

/* =========================================================
   LOCATION
   ========================================================= */

function checkStorageCapability(storage) {
    if (storage === undefined) {
        try {
            storage = typeof globalThis !== "undefined" ? globalThis.localStorage : null;
        } catch (_) {
            storage = null;
        }
    }
    if (
        !storage ||
        typeof storage.setItem !== "function" ||
        typeof storage.removeItem !== "function"
    ) {
        return {
            supported: false,
            message: "Saved locations are unavailable because browser storage is not supported."
        };
    }

    const probeKey = `__sca_storage_check_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    try {
        storage.setItem(probeKey, "1");
        storage.removeItem(probeKey);
        return { supported: true, message: "Saved-location storage is available in this browser." };
    } catch (error) {
        try {
            storage.removeItem(probeKey);
        } catch (_) {
            // Storage may be blocked entirely.
        }
        return {
            supported: false,
            message: "Saved locations are unavailable because browser storage is blocked or full."
        };
    }
}

function checkBrowserCapabilities() {
    const geolocation = typeof navigator !== "undefined" ? navigator.geolocation : null;
    const geolocationElement = $("geolocationCapability");
    const storageElement = $("storageCapability");

    if (geolocationElement) {
        geolocationElement.textContent = geolocation &&
            typeof geolocation.getCurrentPosition === "function"
            ? "Location detection is supported. Your browser will ask before sharing your location."
            : "Location detection is unavailable because this browser does not support geolocation.";
    }

    const storageResult = checkStorageCapability();
    if (storageElement) storageElement.textContent = storageResult.message;

    if (
        geolocation &&
        typeof navigator.permissions?.query === "function"
    ) {
        navigator.permissions.query({ name: "geolocation" }).then((permission) => {
            if (permission.state === "denied" && geolocationElement) {
                geolocationElement.textContent = "Location permission is blocked. Allow location access in browser site settings to use location detection.";
            }
        }).catch(() => {
            // Permission queries are optional; the location request reports the actual outcome.
        });
    }
}

function getLocationErrorMessage(error) {
    switch (Number(error?.code)) {
        case 1:
            return "Location permission was denied. Allow location access in your browser settings, then retry.";
        case 2:
            return "Your location is currently unavailable. Check your device location settings and try again.";
        case 3:
            return "The location request timed out. Check your signal and retry.";
        default:
            return "We couldn't determine your location. Please try again.";
    }
}

function detectLocation(geolocation = typeof navigator !== "undefined" ? navigator.geolocation : null) {
    const requestId = ++locationRequestId;
    const detectButton = $("detectLocation");
    const detectButtonText = $("detectLocationText");
    const setDetectButtonLabel = (label, disabled = false) => {
        if (detectButtonText) detectButtonText.textContent = label;
        if (detectButton && typeof detectButton.setAttribute === "function") {
            detectButton.setAttribute("aria-label", label);
            detectButton.setAttribute("title", label);
            detectButton.disabled = disabled;
        }
    };

    if (!geolocation || typeof geolocation.getCurrentPosition !== "function") {
        const message = "Location detection is not supported by this browser. The map and other dashboard features remain available.";
        clearCurrentLocation();
        setText("locationResult", message);
        setText("geolocationCapability", "Location detection is unavailable because this browser does not support geolocation.");
        setDetectButtonLabel("Retry Location Detection");
        showToast("Location detection is not supported.");
        return;
    }

    setText("locationResult", "Requesting a high-accuracy location fix…");
    setDetectButtonLabel("Detecting Location…", true);

    const handleSuccess = (position) => {
        if (requestId !== locationRequestId) return;
        const latitude = position?.coords?.latitude;
        const longitude = position?.coords?.longitude;
        const accuracy = position?.coords?.accuracy;

        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
            latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
            clearCurrentLocation();
            setText("locationResult", "Your device returned invalid location data. The previous location was cleared. Please retry.");
            setDetectButtonLabel("Retry Location Detection");
            showToast("Invalid location data. Please try again.");
            return;
        }

        currentLocation = {
            latitude,
            longitude,
            accuracy: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null,
            timestamp: Number.isFinite(Number(position.timestamp)) ? Number(position.timestamp) : Date.now()
        };

        ensureMapReady();
        const locationApplied = applyCurrentLocationToMap();

        if (!locationApplied) {
            setText("locationResult", "Location detected, but the map is unavailable. Retry the map to show your detected coordinates.");
            setMapStatus("Your location is saved for this session. Retry the map when the map service is available.", true);
        }

        setDetectButtonLabel("Refresh Location");
        showToast(locationApplied
            ? "Location detected successfully."
            : "Location detected. Map display is unavailable.");
    };

    const handleError = (error) => {
        if (requestId !== locationRequestId) return;
        const message = getLocationErrorMessage(error);
        clearCurrentLocation();
        setText("locationResult", message);
        setDetectButtonLabel("Retry Location Detection");

        if (Number(error?.code) === 1) {
            setText("geolocationCapability", "Location permission is blocked. Allow access in your browser site settings, then retry.");
        }

        showToast(message);
    };

    try {
        geolocation.getCurrentPosition(handleSuccess, handleError, {
            enableHighAccuracy: true,
            timeout: 20000,
            maximumAge: 0
        });
    } catch (error) {
        handleError(error);
    }
}

function saveLocation() {
    let latitude;
    let longitude;

    if (!currentLocation ||
        !Number.isFinite(currentLocation.latitude) ||
        !Number.isFinite(currentLocation.longitude)) {
        showToast("Detect your current location first before saving.");
        setText("locationResult", "No detected location is available to save. Click Detect Location first.");
        return;
    }

    latitude = currentLocation.latitude;
    longitude = currentLocation.longitude;

    const point = {
        latitude,
        longitude,
        score: currentMetrics.score,
        download: currentMetrics.download,
        upload: currentMetrics.upload,
        ping: currentMetrics.ping,
        timestamp: new Date().toISOString()
    };

    try {
        savedLocations.push(point);

        localStorage.setItem(
            "savedConnectivityLocations",
            JSON.stringify(savedLocations)
        );

        addSavedLocationToMap(point);

        setText("locationResult", "Network location saved.");

        showToast("Location saved successfully.");

    } catch (error) {
        console.error("Save location failed:", error);

        showToast("Unable to save location.");
    }
}

function loadSavedLocations() {
    try {
        const parsed = JSON.parse(
            localStorage.getItem("savedConnectivityLocations") || "[]"
        );

        savedLocations = Array.isArray(parsed) ? parsed : [];

        savedLocations.forEach(addSavedLocationToMap);

    } catch (error) {
        savedLocations = [];

        console.warn("Could not load saved locations:", error);
    }
}

function addSavedLocationToMap(point) {
    if (!connectivityMap || typeof L === "undefined") return;

    const lat = safeNumber(point.latitude);
    const lng = safeNumber(point.longitude);

    if (lat === null || lng === null) return;

    const marker = L.circleMarker([lat, lng], {
        radius: 7,
        weight: 2
    }).addTo(connectivityMap);

    marker.bindPopup(
        `Saved network point<br>Score: ${safeNumber(point.score, 0)}/100`
    );

    savedMarkers.push(marker);
}

function findBetterArea() {
    const result = $("navigationResult");

    if (!currentLocation) {
        if (result) {
            result.textContent = "Detect your current location first.";
        }

        showToast("Detect your current location first.");
        return;
    }

    const betterPoints = savedLocations
        .filter((point) =>
            safeNumber(point.score, -1) > currentMetrics.score &&
            isValidMetric(point.latitude) &&
            isValidMetric(point.longitude)
        )
        .sort((a, b) => Number(b.score) - Number(a.score));

    if (!betterPoints.length) {
        if (result) {
            result.textContent =
                "No saved location has a higher connectivity score yet.";
        }

        showToast("No better saved network point found.");
        return;
    }

    const target = betterPoints[0];

    const distance = calculateDistanceKm(
        currentLocation.latitude,
        currentLocation.longitude,
        Number(target.latitude),
        Number(target.longitude)
    );

    const direction = bearingToDirection(
        calculateBearing(
            currentLocation.latitude,
            currentLocation.longitude,
            Number(target.latitude),
            Number(target.longitude)
        )
    );

    if (result) {
        result.textContent =
            `Better saved area found. Score: ${target.score}/100. Distance: ${distance.toFixed(2)} km. Direction: ${direction}.`;
    }

    connectivityMap?.setView(
        [Number(target.latitude), Number(target.longitude)],
        15
    );
}

function calculateDistanceKm(lat1, lon1, lat2, lon2) {
    const toRad = (degrees) => degrees * Math.PI / 180;

    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);

    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) ** 2;

    return 6371 * 2 *
        Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function calculateBearing(lat1, lon1, lat2, lon2) {
    const toRad = (degrees) => degrees * Math.PI / 180;
    const toDeg = (radians) => radians * 180 / Math.PI;

    const phi1 = toRad(lat1);
    const phi2 = toRad(lat2);
    const lambda = toRad(lon2 - lon1);

    const y = Math.sin(lambda) * Math.cos(phi2);

    const x =
        Math.cos(phi1) * Math.sin(phi2) -
        Math.sin(phi1) * Math.cos(phi2) * Math.cos(lambda);

    return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function bearingToDirection(bearing) {
    const directions = [
        "North",
        "North-East",
        "East",
        "South-East",
        "South",
        "South-West",
        "West",
        "North-West"
    ];

    return directions[Math.round(bearing / 45) % 8];
}

/* =========================================================
   CHART.JS
   ========================================================= */

function initializeChart() {
    const canvas = $("networkChart");

    if (!canvas) {
        console.warn("Chart canvas #networkChart was not found.");
        return;
    }

    if (typeof Chart === "undefined") {
        console.error("Chart.js is not loaded.");

        setText(
            "testMessage",
            "The history chart could not load. Check your internet connection and refresh the page."
        );

        return;
    }

    if (networkChart) return;

    const context = canvas.getContext("2d");

    if (!context) return;

    networkChart = new Chart(context, {
        type: "line",

        data: {
            labels: [],

            datasets: [
                {
                    label: "Connectivity Score",
                    data: [],
                    borderColor: "#8b5cf6",
                    backgroundColor: "rgba(139, 92, 246, 0.15)",
                    borderWidth: 3,
                    fill: true,
                    tension: 0.35,
                    spanGaps: true,
                    yAxisID: "scoreAxis"
                },

                {
                    label: "Download Speed (Mbps)",
                    data: [],
                    borderColor: "#ec4899",
                    backgroundColor: "rgba(236, 72, 153, 0.10)",
                    borderWidth: 3,
                    fill: false,
                    tension: 0.35,
                    spanGaps: true,
                    yAxisID: "speedAxis"
                },

                {
                    label: "Upload Speed (Mbps)",
                    data: [],
                    borderColor: "#3b82f6",
                    backgroundColor: "rgba(59, 130, 246, 0.10)",
                    borderWidth: 3,
                    fill: false,
                    tension: 0.35,
                    spanGaps: true,
                    yAxisID: "speedAxis"
                },

                {
                    label: "Ping (ms)",
                    data: [],
                    borderColor: "#f59e0b",
                    backgroundColor: "rgba(245, 158, 11, 0.10)",
                    borderWidth: 3,
                    fill: false,
                    tension: 0.35,
                    spanGaps: true,
                    yAxisID: "latencyAxis"
                },

                {
                    label: "Jitter (ms)",
                    data: [],
                    borderColor: "#10b981",
                    backgroundColor: "rgba(16, 185, 129, 0.10)",
                    borderWidth: 3,
                    fill: false,
                    tension: 0.35,
                    spanGaps: true,
                    yAxisID: "latencyAxis"
                },

                {
                    label: "Packet Loss (%)",
                    data: [],
                    borderColor: "#ef4444",
                    backgroundColor: "rgba(239, 68, 68, 0.10)",
                    borderWidth: 3,
                    fill: false,
                    tension: 0.35,
                    spanGaps: true,
                    yAxisID: "scoreAxis"
                }
            ]
        },

        options: {
            responsive: true,
            maintainAspectRatio: false,

            interaction: {
                intersect: false,
                mode: "index"
            },

            plugins: {
                legend: {
                    display: true,
                    position: "bottom"
                },

                tooltip: {
                    enabled: true
                }
            },

            scales: {
                scoreAxis: {
                    type: "linear",
                    position: "left",
                    min: 0,
                    max: 100,

                    title: {
                        display: true,
                        text: "Score / Loss (%)"
                    }
                },

                speedAxis: {
                    type: "linear",
                    position: "right",
                    beginAtZero: true,

                    title: {
                        display: true,
                        text: "Speed (Mbps)"
                    },

                    grid: {
                        drawOnChartArea: false
                    }
                },

                latencyAxis: {
                    type: "linear",
                    position: "right",
                    beginAtZero: true,

                    title: {
                        display: false,
                        text: "Latency (ms)"
                    },

                    grid: {
                        drawOnChartArea: false
                    }
                }
            }
        }
    });

    console.log("Chart.js initialized.");
}

function applyHistoryMetricFilter(selectedMetric = "all") {
    if (!networkChart) return;

    const metricDatasetMap = {
        score: [0],
        download: [1],
        upload: [2],
        ping: [3],
        jitter: [4],
        packet_loss: [5]
    };

    const targetIndices = metricDatasetMap[selectedMetric];

    networkChart.data.datasets.forEach((dataset, idx) => {
        if (selectedMetric === "all") {
            dataset.hidden = false;
        } else {
            dataset.hidden = !targetIndices?.includes(idx);
        }
    });

    networkChart.update();
}

/* =========================================================
   HISTORY
   ========================================================= */

function normalizeHistoryItem(item = {}) {
    return {
        id:
            item.id !== undefined && item.id !== null && Number.isSafeInteger(Number(item.id))
                ? Number(item.id)
                : null,

        network_type: item.network_type || item.networkType || "Unknown",

        timestamp:
            item.timestamp ||
            item.created_at ||
            item.time ||
            new Date().toISOString(),

        // Unavailable measurements (null, blank, non-numeric, negative or
        // out of range) stay null. They are never turned into 0, so they
        // cannot distort averages or charts. A real 0 is kept.
        download_mbps: firstValidMeasurement([
            item.download_mbps,
            item.download,
            item.downloadSpeed
        ]),

        upload_mbps: firstValidMeasurement([
            item.upload_mbps,
            item.upload,
            item.uploadSpeed
        ]),

        ping: firstValidMeasurement([item.ping_ms, item.ping]),

        jitter: firstValidMeasurement([item.jitter_ms, item.jitter]),

        packet_loss: firstValidMeasurement(
            [
                item.packet_loss,
                item.packetLoss,
                item.packet_loss_percent
            ],
            100
        ),

        connectivity_score: firstValidMeasurement(
            [item.connectivity_score, item.score],
            100
        )
    };
}
/* =========================================================
   NETWORK HISTORY FILTER HELPERS
   ========================================================= */

function validateHistoryFilterValues({
    startDate = "",
    endDate = "",
    minScore = "",
    maxScore = ""
} = {}) {

    const normalize = value =>
        String(value ?? "").trim();

    startDate = normalize(startDate);
    endDate = normalize(endDate);
    minScore = normalize(minScore);
    maxScore = normalize(maxScore);

    function isValidDate(value) {
        if (!value) return true;

        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            return false;
        }

        const parsed = new Date(
            `${value}T00:00:00.000Z`
        );

        return (
            !Number.isNaN(parsed.getTime()) &&
            parsed.toISOString().slice(0, 10) === value
        );
    }

    if (!isValidDate(startDate) || !isValidDate(endDate)) {
        return {
            valid: false,
            error: "Please enter valid dates."
        };
    }

    if (startDate && endDate && startDate > endDate) {
        return {
            valid: false,
            error: "Start date cannot be after end date."
        };
    }

    function parseScore(value, label) {
        if (value === "") {
            return {
                valid: true,
                value: null
            };
        }

        const score = Number(value);

        if (
            !Number.isFinite(score) ||
            score < 0 ||
            score > 100
        ) {
            return {
                valid: false,
                error: `${label} must be between 0 and 100.`
            };
        }

        return {
            valid: true,
            value: score
        };
    }

    const minimum = parseScore(minScore, "Minimum score");

    if (!minimum.valid) {
        return {
            valid: false,
            error: minimum.error
        };
    }

    const maximum = parseScore(maxScore, "Maximum score");

    if (!maximum.valid) {
        return {
            valid: false,
            error: maximum.error
        };
    }

    if (
        minimum.value !== null &&
        maximum.value !== null &&
        minimum.value > maximum.value
    ) {
        return {
            valid: false,
            error: "Minimum score cannot exceed maximum score."
        };
    }

    return {
        valid: true,
        filters: {
            startDate,
            endDate,
            minScore: minimum.value,
            maxScore: maximum.value
        }
    };
}


/* =========================================================
   HISTORY EMPTY / LOADING / ERROR STATES (Issue #142)
   Empty, loading, and error states must be visually and
   semantically distinct, and an empty result must never be
   presented as if measurements existed. A "no records yet"
   result (default view, nothing saved) is a different
   situation from "no records match the filters", so each
   gets its own message and next action.
   ========================================================= */

function hasHistoryFilterValue(value) {
    return (
        value !== null &&
        value !== undefined &&
        String(value).trim() !== ""
    );
}

/**
 * True when the current history view is narrowed by the user:
 * a date or score filter, or a time window other than the
 * default "recent" view / "all". The metric selector is a
 * display choice, not a filter, so it does not count.
 */
function historyFiltersActive(filters = {}) {
    const {
        range = "recent",
        startDate = "",
        endDate = "",
        minScore = "",
        maxScore = ""
    } = filters || {};

    if (
        hasHistoryFilterValue(startDate) ||
        hasHistoryFilterValue(endDate) ||
        hasHistoryFilterValue(minScore) ||
        hasHistoryFilterValue(maxScore)
    ) {
        return true;
    }

    return ["1h", "24h", "7d"].includes(range);
}

const HISTORY_EMPTY_STATE_COPY = {
    "no-records": {
        message:
            "No recent network history yet. Run a network test and your results — and the chart — will appear here.",
        showRunTest: true,
        showClearFilters: false
    },
    filtered: {
        message:
            "No network history records match the selected filters.",
        showRunTest: false,
        showClearFilters: true
    }
};

/**
 * Resolve which empty state to show. Pure: no DOM access, so it
 * is unit-testable in Node.
 */
function resolveHistoryEmptyState(filters = {}) {
    const variant = historyFiltersActive(filters)
        ? "filtered"
        : "no-records";

    return {
        variant,
        ...HISTORY_EMPTY_STATE_COPY[variant]
    };
}

/**
 * Show the empty state for the current filters and reveal only
 * the next action that fits: run a test when nothing is saved
 * yet, clear the filters when the filters hid every record.
 */
function setHistoryEmptyState(filters = {}) {
    const resolved = resolveHistoryEmptyState(filters);
    const emptyState = $("historyEmptyState");
    const text = $("historyEmptyStateText");
    const runTestButton = $("historyEmptyRunTest");
    const clearFiltersButton = $("historyEmptyClearFilters");

    if (text) text.textContent = resolved.message;
    if (runTestButton) {
        runTestButton.hidden = !resolved.showRunTest;
    }
    if (clearFiltersButton) {
        clearFiltersButton.hidden = !resolved.showClearFilters;
    }
    if (emptyState) emptyState.hidden = false;

    return resolved;
}

/**
 * Show or hide the history loading state. While loading, the
 * empty and error states are hidden so a stale result is never
 * mistaken for the outcome of the request in flight, and the
 * history section is marked busy for assistive technology.
 */
function setHistoryLoadingState(loading) {
    const loadingState = $("historyLoadingState");
    const section = $("history");

    if (loadingState) loadingState.hidden = !loading;

    if (section) {
        if (loading) {
            section.setAttribute("aria-busy", "true");
        } else if (typeof section.removeAttribute === "function") {
            section.removeAttribute("aria-busy");
        }
    }

    if (loading) {
        const emptyState = $("historyEmptyState");
        const errorState = $("historyErrorState");
        if (emptyState) emptyState.hidden = true;
        if (errorState) errorState.hidden = true;
    }
}


function setHistoryFilterMessage(message, isError = false) {
    const element = $("historyFilterMessage");

    if (!element) return;

    element.textContent = message;

    element.classList.toggle(
        "is-error",
        isError
    );
}


function setHistoryRetentionMessage(message, isError = false) {
    const element = $("historyRetentionMessage");
    if (!element) return;
    element.textContent = message;
    element.classList.toggle("is-error", isError);
}

function updateHistorySelectionControls() {
    const selectableIds = sessionTests
        .map((item) => item.id)
        .filter((id) => Number.isSafeInteger(id) && id > 0);
    const selectedCount = selectableIds.filter((id) => selectedHistoryIds.has(id)).length;
    const count = $("selectedHistoryCount");
    const deleteButton = $("deleteSelectedHistory");
    const selectAll = $("selectAllHistoryRecords");

    if (count) count.textContent = `${selectedCount} selected`;
    if (deleteButton) deleteButton.disabled = selectedCount === 0;
    if (selectAll) {
        selectAll.checked = selectableIds.length > 0 && selectedCount === selectableIds.length;
        selectAll.indeterminate = selectedCount > 0 && selectedCount < selectableIds.length;
    }
}

function renderHistoryRecords(records = sessionTests) {
    const container = $("historyRecordsList");
    // Existing Node tests use deliberately small DOM stubs. The selectable
    // list is optional outside the real page, so skip rendering when the
    // host does not implement the DOM methods this widget needs.
    if (
        !container ||
        typeof container.replaceChildren !== "function" ||
        typeof document === "undefined" ||
        typeof document.createElement !== "function"
    ) {
        updateHistorySelectionControls();
        return;
    }
    container.replaceChildren();

    const visibleRecords = (records || []).filter(
        (item) => Number.isSafeInteger(item.id) && item.id > 0
    );

    if (!visibleRecords.length) {
        const empty = document.createElement("p");
        empty.className = "text-xs text-slate-500 py-2";
        empty.textContent = "No records in the current history view.";
        container.appendChild(empty);
        updateHistorySelectionControls();
        return;
    }

    visibleRecords.slice().reverse().forEach((item) => {
        const row = document.createElement("div");
        row.className = "flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white/55 px-3 py-2.5 text-xs hover:bg-white/80";

        const left = document.createElement("label");
        left.className = "flex items-start gap-2.5 min-w-0 flex-1 cursor-pointer";

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.dataset.historyId = String(item.id);
        checkbox.checked = selectedHistoryIds.has(item.id);
        checkbox.className = "mt-0.5 rounded border-slate-300";
        checkbox.setAttribute("aria-label", `Select history record ${item.id}`);

        const details = document.createElement("span");
        details.className = "min-w-0";
        const time = document.createElement("strong");
        time.className = "block text-slate-700";
        time.textContent = new Date(item.timestamp).toLocaleString();
        const network = document.createElement("span");
        network.className = "block text-slate-500";
        network.textContent = item.network_type || "Unknown network";
        details.append(time, network);
        left.append(checkbox, details);

        const right = document.createElement("span");
        right.className = "flex flex-wrap items-center gap-2 sm:justify-end";

        const metrics = document.createElement("span");
        metrics.className = "font-semibold text-slate-600 sm:text-right";
        const download = item.download_mbps == null ? "—" : `${Number(item.download_mbps).toFixed(1)} Mbps`;
        const ping = item.ping == null ? "—" : `${Number(item.ping).toFixed(0)} ms`;
        const score = item.connectivity_score == null ? "—" : `${Number(item.connectivity_score).toFixed(0)} score`;
        metrics.textContent = `Down ${download} · Ping ${ping} · ${score}`;

        const printButton = document.createElement("button");
        printButton.type = "button";
        printButton.className = "control-btn !min-h-0 !py-1 !px-2.5 text-[11px]";
        printButton.dataset.printHistoryId = String(item.id);
        printButton.setAttribute("aria-label", `Print report for session ${item.id}`);
        printButton.textContent = "Print report";

        right.append(metrics, printButton);
        row.append(left, right);
        container.appendChild(row);
    });

    updateHistorySelectionControls();
}

async function readHistoryApiError(response, fallback) {
    try {
        const body = await response.json();
        return body.detail || body.message || fallback;
    } catch {
        return fallback;
    }
}

async function loadHistoryRetentionPolicy() {
    const select = $("historyRetention");
    if (!select) return;

    try {
        const response = await fetch(`${API_BASE}/network-history/retention`, {
            method: "GET",
            cache: "no-store"
        });
        if (!response.ok) {
            throw new Error(await readHistoryApiError(response, `Retention API returned ${response.status}`));
        }
        const policy = await response.json();
        const selectedValue = policy.retention_days == null ? "" : String(policy.retention_days);
        if (
            selectedValue !== "" &&
            !Array.from(select.options).some((option) => option.value === selectedValue)
        ) {
            const customOption = document.createElement("option");
            customOption.value = selectedValue;
            customOption.textContent = `${selectedValue} days (custom)`;
            select.appendChild(customOption);
        }
        select.value = selectedValue;
        setHistoryRetentionMessage(
            policy.retention_days == null
                ? "History is kept until you delete it."
                : `Only the most recent ${policy.retention_days} days are retained in local SQLite.`
        );
    } catch (error) {
        setHistoryRetentionMessage(error.message || "Could not load retention settings.", true);
    }
}

async function updateHistoryRetentionPolicy(value) {
    const retentionDays = value === "" ? null : Number(value);
    if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
        setHistoryRetentionMessage("Choose a valid retention period.", true);
        await loadHistoryRetentionPolicy();
        return;
    }

    if (retentionDays !== null) {
        const confirmed = window.confirm(
            `Keep local network history for ${retentionDays} days? Older records may be permanently deleted from this device's SQLite database. Downloaded exports and external copies are not removed.`
        );
        if (!confirmed) {
            await loadHistoryRetentionPolicy();
            return;
        }
    }

    const select = $("historyRetention");
    if (select) select.disabled = true;
    try {
        const response = await fetch(`${API_BASE}/network-history/retention`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ retention_days: retentionDays })
        });
        if (!response.ok) {
            throw new Error(await readHistoryApiError(response, `Retention update failed (${response.status})`));
        }
        const result = await response.json();
        setHistoryRetentionMessage(
            result.cleanup_scheduled
                ? `Retention saved. Removed ${result.deleted_count} expired record(s); more cleanup is scheduled in bounded background batches.`
                : `Retention saved. Removed ${result.deleted_count} expired local record(s).`
        );
        await loadNetworkHistory();
    } catch (error) {
        setHistoryRetentionMessage(error.message || "Could not update retention settings.", true);
        await loadHistoryRetentionPolicy();
    } finally {
        if (select) select.disabled = false;
    }
}

async function deleteSelectedHistoryRecords() {
    const ids = Array.from(selectedHistoryIds).filter(
        (id) => Number.isSafeInteger(id) && id > 0
    );
    if (!ids.length) return;

    const confirmed = window.confirm(
        `Permanently delete ${ids.length} selected record(s) from this device's local SQLite database? This does not delete downloaded CSV exports, backups, or copies sent elsewhere.`
    );
    if (!confirmed) return;

    const button = $("deleteSelectedHistory");
    if (button) button.disabled = true;
    try {
        const response = await fetch(`${API_BASE}/network-history/selected`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids })
        });
        if (!response.ok) {
            throw new Error(await readHistoryApiError(response, `Selected deletion failed (${response.status})`));
        }
        const result = await response.json();
        selectedHistoryIds.clear();
        ids.forEach((id) => {
            sessionReportMetadataById.delete(id);
            if (selectedReportSessionId === id) {
                selectedReportSessionId = null;
            }
        });
        await loadNetworkHistory();
        setHistoryFilterMessage(
            `Deleted ${result.deleted_count} record(s) from local SQLite. Existing exports and external copies are unchanged.`
        );
    } catch (error) {
        setHistoryFilterMessage(error.message || "Could not delete selected history.", true);
        updateHistorySelectionControls();
    }
}

async function deleteAllNetworkHistory() {
    const confirmed = window.confirm(
        "Permanently delete all saved network history from this device's local SQLite database? Downloaded CSV exports, backups, and copies sent elsewhere are not deleted."
    );
    if (!confirmed) return;

    const button = $("deleteAllHistory");
    if (button) button.disabled = true;
    try {
        const response = await fetch(`${API_BASE}/network-history`, {
            method: "DELETE"
        });
        if (!response.ok) {
            throw new Error(await readHistoryApiError(response, `History deletion failed (${response.status})`));
        }
        const result = await response.json();
        selectedHistoryIds.clear();
        selectedReportSessionId = null;
        sessionReportMetadataById.clear();
        await loadNetworkHistory();
        setHistoryFilterMessage(
            `Deleted ${result.deleted_count} record(s) from local SQLite. Existing exports and external copies are unchanged.`
        );
    } catch (error) {
        setHistoryFilterMessage(error.message || "Could not delete local history.", true);
    } finally {
        if (button) button.disabled = false;
    }
}


function resetNetworkHistoryFilters() {
    const filterIds = [
        "historyStartDate",
        "historyEndDate",
        "historyMinScore",
        "historyMaxScore"
    ];

    filterIds.forEach(id => {
        const element = $(id);

        if (element) {
            element.value = "";
        }
    });

    const rangeElement = $("historyRange");

    if (rangeElement) {
        rangeElement.value = "all";
    }

    setHistoryFilterMessage("");

    loadNetworkHistory("all");
}

async function loadNetworkHistory(range = null) {
    const selectedRange =
        range || $("historyRange")?.value || "recent";

    const validation = validateHistoryFilterValues({
        startDate: $("historyStartDate")?.value || "",
        endDate: $("historyEndDate")?.value || "",
        minScore: $("historyMinScore")?.value || "",
        maxScore: $("historyMaxScore")?.value || ""
    });

    if (!validation.valid) {
        setHistoryFilterMessage(validation.error, true);
        return;
    }

    // A new request is in flight: hide any stale empty/error
    // result and show the distinct loading state instead.
    setHistoryLoadingState(true);

    const filters = validation.filters;
    const params = new URLSearchParams();

    params.set("range", selectedRange);

    if (filters.startDate) {
        params.set("start_date", filters.startDate);
    }

    if (filters.endDate) {
        params.set("end_date", filters.endDate);
    }

    if (filters.minScore !== null) {
        params.set("min_score", filters.minScore);
    }

    if (filters.maxScore !== null) {
        params.set("max_score", filters.maxScore);
    }

    const canvasContainer = $("historyChartContainer");
    const emptyState = $("historyEmptyState");
    const errorState = $("historyErrorState");

    try {
        setHistoryFilterMessage("Loading network history...");

        const response = await fetch(
            `${API_BASE}/network-history?${params.toString()}`,
            {
                method: "GET",
                cache: "no-store"
            }
        );

        if (!response.ok) {
            throw new Error(
                `History API returned ${response.status}`
            );
        }

        const result = await response.json();

        const data = Array.isArray(result)
            ? result
            : (
                result.history ||
                result.data ||
                result.results ||
                []
            );

        if (!Array.isArray(data)) {
            throw new Error("Unexpected network history format.");
        }

        if (errorState) errorState.hidden = true;

        sessionTests = data
            .map(normalizeHistoryItem)
            .filter((item) =>
                Number.isFinite(Date.parse(item.timestamp))
            );
        selectedHistoryIds.clear();
        if (
            selectedReportSessionId !== null &&
            !sessionTests.some((item) => item.id === selectedReportSessionId)
        ) {
            selectedReportSessionId = null;
        }
        renderHistoryRecords(sessionTests);
        syncPrintableReportFromSelection();

        if (sessionTests.length === 0) {
            updateHistoryChart([], "all");

            if (canvasContainer) {
                canvasContainer.hidden = true;
            }

            setHistoryLoadingState(false);

            // No records at all is a different situation from
            // records hidden by the active filters: each gets
            // its own message and next action.
            setHistoryEmptyState({
                range: selectedRange,
                startDate: filters.startDate,
                endDate: filters.endDate,
                minScore: filters.minScore,
                maxScore: filters.maxScore
            });

            updateSessionStatistics();

            setHistoryFilterMessage("");

            return;
        }

        if (canvasContainer) {
            canvasContainer.hidden = false;
        }

        setHistoryLoadingState(false);

        if (emptyState) {
            emptyState.hidden = true;
        }

        // The backend has already applied all selected filters.
        updateHistoryChart(sessionTests, "all");

        updateSessionStatistics();

        setHistoryFilterMessage(
            `Showing ${sessionTests.length} matching network record(s).`
        );

        // Preserve latest-measurement restoration only when online and not cleared by offline transition.
        const latest = sessionTests[sessionTests.length - 1];

        if (!isDeviceOffline() && !offlineClearedMetrics && latest) {
            let restored = false;

            if (
                currentMetrics.download === null &&
                latest.download_mbps !== null
            ) {
                currentMetrics.download = Number(
                    latest.download_mbps
                );
                restored = true;
            }

            if (
                currentMetrics.upload === null &&
                latest.upload_mbps !== null
            ) {
                currentMetrics.upload = Number(
                    latest.upload_mbps
                );
                restored = true;
            }

            if (restored) {
                metricsRestoredFromHistory = true;
            }
        }

    } catch (error) {
        console.warn(
            "Network history could not be loaded:",
            error.message
        );

        sessionTests = [];
        selectedHistoryIds.clear();
        selectedReportSessionId = null;
        renderHistoryRecords([]);
        syncPrintableReportFromSelection();

        updateHistoryChart([], "all");

        setHistoryLoadingState(false);

        if (canvasContainer) {
            canvasContainer.hidden = true;
        }

        if (emptyState) {
            emptyState.hidden = true;
        }

        if (errorState) {
            errorState.hidden = false;
        }

        updateSessionStatistics();

        setHistoryFilterMessage("");
    }
}

function updateHistoryChart(history = sessionTests, range = null) {
    if (!networkChart) initializeChart();

    if (!networkChart) return;

    const selectedRange =
        range || $("historyRange")?.value || "recent";

    const now = Date.now();

    const durations = {
        "1h": 60 * 60 * 1000,
        "24h": 24 * 60 * 60 * 1000,
        "7d": 7 * 24 * 60 * 60 * 1000
    };

    const filtered = history
        .map(normalizeHistoryItem)
        .filter((item) => {
            const time = Date.parse(item.timestamp);

            if (!Number.isFinite(time)) return false;

            if (selectedRange === "recent") return true;

            const duration = durations[selectedRange];

            return duration
                ? now - time <= duration && now - time >= 0
                : true;
        })
        .sort((a, b) =>
            Date.parse(a.timestamp) - Date.parse(b.timestamp)
        );

    networkChart.data.labels = filtered.map((item) =>
        new Date(item.timestamp).toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit"
        })
    );

    networkChart.data.datasets[0].data =
        filtered.map((item) => item.connectivity_score);

    networkChart.data.datasets[1].data =
        filtered.map((item) => item.download_mbps);

    networkChart.data.datasets[2].data =
        filtered.map((item) => item.upload_mbps);

    networkChart.data.datasets[3].data =
        filtered.map((item) => item.ping ?? item.ping_ms);

    networkChart.data.datasets[4].data =
        filtered.map((item) => item.jitter ?? item.jitter_ms);

    networkChart.data.datasets[5].data =
        filtered.map((item) => item.packet_loss);

    const activeMetric = $("historyMetric")?.value || "all";
    if (activeMetric !== "all") {
        applyHistoryMetricFilter(activeMetric);
    } else {
        networkChart.update();
    }

    updateChartDescription(filtered);
}

/**
 * Keep the canvas aria-label in step with the plotted data, because
 * screen readers cannot read the pixels Chart.js draws.
 */
function updateChartDescription(items) {
    const canvas = $("networkChart");

    if (!canvas?.setAttribute) return;

    if (!items.length) {
        canvas.setAttribute(
            "aria-label",
            "Network history chart. No network history is available for the selected range."
        );
        return;
    }

    const latest = items[items.length - 1];
    const parts = [
        `Network history chart showing ${items.length} test${items.length === 1 ? "" : "s"}.`
    ];

    if (isValidMetric(latest.connectivity_score)) {
        parts.push(
            `Latest connectivity score: ${Math.round(Number(latest.connectivity_score))} out of 100.`
        );
    }

    if (isValidMetric(latest.download_mbps)) {
        parts.push(
            `Latest download speed: ${Number(latest.download_mbps).toFixed(1)} Mbps.`
        );
    }

    if (isValidMetric(latest.upload_mbps)) {
        parts.push(
            `Latest upload speed: ${Number(latest.upload_mbps).toFixed(1)} Mbps.`
        );
    }

    if (isValidMetric(latest.ping ?? latest.ping_ms)) {
        parts.push(
            `Latest ping: ${Math.round(Number(latest.ping ?? latest.ping_ms))} ms.`
        );
    }

    if (isValidMetric(latest.jitter ?? latest.jitter_ms)) {
        parts.push(
            `Latest jitter: ${Math.round(Number(latest.jitter ?? latest.jitter_ms))} ms.`
        );
    }

    if (isValidMetric(latest.packet_loss)) {
        parts.push(
            `Latest packet loss: ${Number(latest.packet_loss).toFixed(1)}%.`
        );
    }

    canvas.setAttribute("aria-label", parts.join(" "));
}

/* =========================================================
   NETWORK TEST
   ========================================================= */

const DIAGNOSTIC_STAGE_ORDER = [
    "DNS",
    "Ping",
    "Download + upload",
    "IPv4/IPv6"
];

function createDiagnosticProgressState() {
    return { stages: {} };
}

function reduceDiagnosticProgress(state = createDiagnosticProgressState(), event = {}) {
    if (!event || typeof event.stage !== "string" || !event.stage.trim()) return state;
    const validStatuses = new Set(["started", "completed", "failed", "partial", "cancelled"]);
    if (!validStatuses.has(event.status)) return state;

    const stages = { ...state.stages };
    stages[event.stage] = event.status;
    return { stages };
}

function formatDiagnosticProgress(state = createDiagnosticProgressState()) {
    const names = [
        ...DIAGNOSTIC_STAGE_ORDER.filter((name) => Object.hasOwn(state.stages, name)),
        ...Object.keys(state.stages).filter((name) => !DIAGNOSTIC_STAGE_ORDER.includes(name))
    ];
    const entries = names.map((name) => [name, state.stages[name]]);
    if (!entries.length) return "Preparing diagnostics…";

    const running = entries.filter(([, status]) => status === "started").map(([name]) => name);
    const completed = entries.filter(([, status]) => status === "completed").map(([name]) => name);
    const partial = entries.filter(([, status]) => status === "partial").map(([name]) => name);
    const failed = entries.filter(([, status]) => status === "failed").map(([name]) => name);
    const cancelled = entries.filter(([, status]) => status === "cancelled").map(([name]) => name);

    const parts = [];
    if (running.length) parts.push(`Running: ${running.join(", ")}.`);
    if (completed.length) parts.push(`Completed: ${completed.join(", ")}.`);
    if (partial.length) parts.push(`Partial: ${partial.join(", ")}.`);
    if (failed.length) parts.push(`Failed: ${failed.join(", ")}.`);
    if (cancelled.length) parts.push(`Cancelled: ${cancelled.join(", ")}.`);
    return parts.join(" ");
}

function renderDiagnosticProgress() {
    const summary = $("diagnosticProgressSummary");
    const list = $("diagnosticProgressStages");
    if (summary) summary.textContent = formatDiagnosticProgress(diagnosticProgressState);
    if (!list || typeof document === "undefined") return;

    list.replaceChildren();
    const stages = diagnosticProgressState.stages;
    const names = [
        ...DIAGNOSTIC_STAGE_ORDER.filter((name) => Object.hasOwn(stages, name)),
        ...Object.keys(stages).filter((name) => !DIAGNOSTIC_STAGE_ORDER.includes(name))
    ];
    const statusLabels = {
        started: "Running",
        completed: "Complete",
        partial: "Partially complete",
        failed: "Failed",
        cancelled: "Cancelled"
    };

    names.forEach((name) => {
        const item = document.createElement("li");
        const label = document.createElement("span");
        const status = document.createElement("span");
        label.textContent = name;
        status.textContent = statusLabels[stages[name]] || "Pending";
        item.className = "flex items-center justify-between gap-3 text-xs";
        status.className = "font-medium text-slate-600";
        item.append(label, status);
        list.append(item);
    });
}

function updateDiagnosticProgress(stage, status) {
    diagnosticProgressState = reduceDiagnosticProgress(diagnosticProgressState, { stage, status });
    renderDiagnosticProgress();
}

function beginDiagnosticProgress() {
    diagnosticProgressState = createDiagnosticProgressState();
    const panel = $("diagnosticProgress");
    const cancel = $("cancelNetworkTest");
    if (panel) panel.hidden = false;
    if (cancel) cancel.hidden = false;
    renderDiagnosticProgress();
}

function cancelRunningProgressStages() {
    for (const [stage, status] of Object.entries(diagnosticProgressState.stages)) {
        if (status === "started") {
            diagnosticProgressState = reduceDiagnosticProgress(diagnosticProgressState, {
                stage,
                status: "cancelled"
            });
        }
    }
    renderDiagnosticProgress();
}

/* =========================================================
   BOUNDED PROBE RETRIES (issue #78)
   ========================================================= */

// One probe call = one initial attempt + up to two retries. The
// wall-clock budget covers every attempt of a single probe so a slow
// backend cannot stretch a diagnostic run without bound. The
// per-attempt timeouts (DNS 10s, protocols 5s) stay as they are, so a
// probe that keeps timing out still ends after at most three attempts.
const PROBE_RETRY_CONFIG = Object.freeze({
    maxAttempts: 3,
    baseDelayMs: 250,
    maxDelayMs: 2000,
    maxTotalMs: 20000
});

// Only explicitly retryable failures are retried:
//  - AbortError: a per-attempt timeout fired (the probe never answered).
//  - TypeError: fetch itself failed (DNS/connection reset, offline blip).
//  - HTTP 429 / 5xx: the backend is temporarily overloaded or down.
// Permanent failures (other 4xx, bad payloads, cancelled tests) are
// never retried.
function isRetryableProbeError(error) {
    if (!error || typeof error !== "object") return false;
    if (error.name === "AbortError") return true;
    if (error.name === "TypeError") return true;
    const status = Number(error.status ?? error.statusCode);
    if (Number.isFinite(status)) return status === 429 || status >= 500;
    return false;
}

function probeRetryDelayMs(attempt, config = PROBE_RETRY_CONFIG) {
    return Math.min(
        config.baseDelayMs * 2 ** (attempt - 1),
        config.maxDelayMs
    );
}

// Wait `ms` unless the diagnostic is cancelled first, in which case
// reject immediately instead of sleeping out the backoff.
function cancellableProbeDelay(ms, cancellationPromise) {
    if (!cancellationPromise || typeof cancellationPromise.then !== "function") {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
    return Promise.race([
        new Promise((resolve) => setTimeout(resolve, ms)),
        cancellationPromise.then(() => {
            throw new Error("Diagnostic cancelled.");
        })
    ]);
}

// Run one probe operation with bounded retries. `operation` receives
// the 1-based attempt number and a deadline signal, and must throw on
// failure. The deadline signal aborts when the overall time budget
// (config.maxTotalMs) expires, so an attempt that starts just before
// the deadline cannot run past it. The returned value is the single
// result of the one successful attempt, so retries can never duplicate
// a persisted test record — persistence happens once per run in
// startNetworkTest, after all probes have finished.
// A stage stays "started" in the UI while its probe retries, so a
// retry is never shown as a successful measurement.
async function runProbeWithRetries(operation, options = {}) {
    const config = { ...PROBE_RETRY_CONFIG, ...(options.config || {}) };
    const isCancelled =
        options.isCancelled || (() => activeDiagnosticCancelled);
    const cancellationPromise =
        options.cancellationPromise === undefined
            ? activeDiagnosticCancellationPromise
            : options.cancellationPromise;
    const startedAt = Date.now();
    // Hard deadline for the whole probe: no attempt may run past it,
    // even one that started just before it. Each attempt gets a
    // deadline signal that fires when the budget expires, so the cap
    // is enforced on the attempt itself — not only between retries.
    const deadlineAt = startedAt + config.maxTotalMs;
    let lastError = null;

    for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
        if (isCancelled()) {
            throw new Error("Diagnostic cancelled.");
        }
        // Never start an attempt with no time left in the budget.
        if (Date.now() >= deadlineAt) {
            throw lastError || new Error("Probe timed out: total time budget exceeded.");
        }
        const attemptController = new AbortController();
        const deadlineTimer = setTimeout(
            () => attemptController.abort(),
            deadlineAt - Date.now()
        );
        try {
            return await Promise.race([
                operation(attempt, attemptController.signal),
                new Promise((_, reject) => {
                    attemptController.signal.addEventListener("abort", () => {
                        reject(new Error("Probe timed out: total time budget exceeded."));
                    }, { once: true });
                })
            ]);
        } catch (error) {
            lastError = error;
            // Cancellation and permanent errors stop the retry loop at
            // once — only transient failures earn another attempt.
            if (isCancelled()) throw error;
            if (!isRetryableProbeError(error)) throw error;
            if (attempt >= config.maxAttempts) throw error;
            const delay = probeRetryDelayMs(attempt, config);
            if (Date.now() - startedAt + delay > config.maxTotalMs) {
                throw error;
            }
            await cancellableProbeDelay(delay, cancellationPromise);
        } finally {
            clearTimeout(deadlineTimer);
        }
    }
    throw lastError;
}

async function runTrackedDiagnosticStage(stage, run, evaluateStatus) {
    updateDiagnosticProgress(stage, "started");
    try {
        const result = await Promise.race([
            Promise.resolve().then(run),
            activeDiagnosticCancellationPromise
        ]);
        if (activeDiagnosticCancelled) {
            updateDiagnosticProgress(stage, "cancelled");
            return result;
        }
        const status = evaluateStatus
            ? evaluateStatus(result)
            : result === null || result === undefined ? "failed" : "completed";
        updateDiagnosticProgress(stage, status);
        return result;
    } catch (error) {
        updateDiagnosticProgress(stage, activeDiagnosticCancelled ? "cancelled" : "failed");
        if (!activeDiagnosticCancelled) {
            console.warn(`${stage} diagnostic failed:`, error.message);
        }
        return null;
    }
}

function cancelNetworkTest() {
    if (!testInProgress) return;
    activeDiagnosticCancelled = true;
    activeDiagnosticCancelReject?.(new Error("Diagnostic cancelled."));

    if (activeDiagnosticStreamAbort) activeDiagnosticStreamAbort();
    if (activeDiagnosticEventSource) {
        activeDiagnosticEventSource.close();
        activeDiagnosticEventSource = null;
    }
    activeDiagnosticAbortControllers.forEach((controller) => controller.abort());
    activeDiagnosticAbortControllers.clear();

    try {
        speedTest?.pause?.();
    } catch (_) {
        // The speed-test library may already have stopped.
    }
    activeSpeedTestFinish?.({ download: null, upload: null });
    cancelRunningProgressStages();
    setText("testMessage", "Diagnostic cancelled. Completed checks are kept above; unfinished checks were stopped.");
    showToast("Diagnostic cancelled.");
}

function abortTestIfOffline() {
    if (!isDeviceOffline()) return false;

    // An offline interruption mid-test restores the previous results
    // instead of wiping them. While offline the dashboard still shows
    // the Offline state; the previous results reappear when the device
    // is back online.
    if (testInProgress && previousMetrics) {
        restorePreviousMetrics();
    } else {
        clearLiveMetrics();
    }

    detectNetworkType();
    updateDashboard();
    updateApplicationReadiness();
    updateNetworkRecommendation();
    showToast("Internet connection lost during test.");
    return true;
}

async function startNetworkTest() {
    if (testInProgress) return;

    if (isDeviceOffline()) {
        clearLiveMetrics();
        detectNetworkType();
        updateDashboard();
        updateApplicationReadiness();
        updateNetworkRecommendation();

        setText(
            "testMessage",
            "Your device is offline. Connect to a network first."
        );

        showToast("Your device is offline.");
        return;
    }

    // Snapshot the previous results FIRST, before any testing state is
    // applied. (PR #66 review: snapshotting after the reset below would
    // only preserve the null values.)
    snapshotPreviousMetrics();

    testInProgress = true;
    activeDiagnosticCancelled = false;
    activeDiagnosticCancellationPromise = new Promise((_, reject) => {
        activeDiagnosticCancelReject = reject;
    });
    beginDiagnosticProgress();
    metricsRestoredFromHistory = false;
    offlineClearedMetrics = false;
    const button = $("startTest");

    // NEW: profile selection (null = original standard test)
    const profile = getSelectedProfile();
    const requestedInterface = $("networkInterfaceSelect")?.value || "auto";
    const interfaceSelection = resolveNetworkInterfaceSelection(
        requestedInterface,
        availableNetworkInterfaces
    );
    if (!interfaceSelection.ok) {
        testInProgress = false;
        setText("testMessage", interfaceSelection.message);
        showToast(interfaceSelection.message);
        return;
    }
    const selectedInterface = interfaceSelection.value;
    const runsBandwidth =
        !profile ||
        profile.checks.includes("download") ||
        profile.checks.includes("upload");
    let outcome = null;

    setStartButtonBusy(button, true);
    setProfileSelectorDisabled(true);
    setNetworkInterfaceSelectorDisabled(true);
    renderProfileResultLoading(profile);

    setText(
        "testMessage",
        profile
            ? `Running ${profile.label} (about ${profile.estimated_seconds}s)...`
            : "Testing network..."
    );
    setText("dnsStatus", "Checking DNS on the server...");

    currentMetrics = {
        download: null,
        upload: null,
        ping: null,
        jitter: null,
        packetLoss: null,
        packetLossMethod: null,
        networkType: currentMetrics.networkType,
        networkTypeDetail: currentMetrics.networkTypeDetail,
        score: 0
    };

    // A new run starts with no intermediate bandwidth values either.
    liveBandwidthMetrics = {
        download: null,
        upload: null
    };

    updateDashboard();

    try {
        const dnsPromise = runTrackedDiagnosticStage(
            "DNS",
            runBackendDnsCheck
        ).then((dnsResult) => {
            setText("dnsStatus", formatDnsStatus(dnsResult));
            return dnsResult;
        });

        const bandwidthPromise = runsBandwidth
            ? runTrackedDiagnosticStage(
                "Download + upload",
                runCloudflareBandwidthTest,
                (result) => {
                    const hasDownload = isValidMetric(result?.download);
                    const hasUpload = isValidMetric(result?.upload);
                    return hasDownload && hasUpload
                        ? "completed"
                        : hasDownload || hasUpload
                            ? "partial"
                            : "failed";
                }
            )
            : Promise.resolve(null);

        const protocolPromise = runTrackedDiagnosticStage(
            "IPv4/IPv6",
            runNetworkProtocolTest
        );

        const [dnsResult, backendResult, bandwidthResult, protocolResult] =
            await Promise.all([
    dnsPromise,
    runBackendNetworkQualityTest(
        profile?.id ?? null,
        selectedInterface
    ),
    bandwidthPromise,
    protocolPromise
]);

        if (activeDiagnosticCancelled) return;



        if (abortTestIfOffline()) return;

        setText("protocolStatus", formatProtocolSummary(protocolResult));
        applyBackendMetrics(backendResult);
        applyBandwidthMetrics(bandwidthResult);

        // Browser-latency fallback only for the standard test.
        // Profiles must not silently swap in a different measurement.
        if (
            !profile &&
            (currentMetrics.ping === null ||
                currentMetrics.jitter === null)
        ) {
            const latency = await measureBrowserLatency();

            if (abortTestIfOffline()) return;

            if (currentMetrics.ping === null) {
                currentMetrics.ping = latency.ping;
            }

            if (currentMetrics.jitter === null) {
                currentMetrics.jitter = latency.jitter;
            }
        }

        if (abortTestIfOffline()) return;

        outcome = renderProfileResult(
            profile,
            backendResult,
            bandwidthResult
        );

        detectNetworkType();

        // No new measurement at all (backend, bandwidth and latency all
        // unavailable) is a failed test, not a successful one. Throw so
        // the failure path restores the previous results and reports the
        // failure instead of showing "Unavailable" everywhere.
        if (!hasNewMeasurements()) {
            throw new Error("No network measurements could be completed.");
        }

        currentMetrics.score =
            sharedCalculateConnectivityScore(currentMetrics);

        // Commit: the new results replace the previous ones.
        previousMetrics = null;

        lastTestTime = new Date().toISOString();

        updateDashboard();
        updateApplicationReadiness();
        updateAIAnalysis();
        updateNetworkRecommendation();

        await updateAISectionsFromBackend();

        const entry = {
            timestamp: lastTestTime,

            download_mbps: currentMetrics.download,
            upload_mbps: currentMetrics.upload,

            ping_ms: currentMetrics.ping,
            jitter_ms: currentMetrics.jitter,

            packet_loss: currentMetrics.packetLoss,

            connectivity_score: currentMetrics.score,

            network_type: currentMetrics.networkType,

            latitude: currentLocation?.latitude ?? null,
            longitude: currentLocation?.longitude ?? null
        };

        // Do not add a measurement to visible history until SQLite confirms
        // that the backend committed it.
        const sessionProfile = profile
            ? { id: profile.id, label: profile.label }
            : { id: "standard", label: "Standard Test" };
        let historySaved = outcome?.state === "error";

        if (outcome?.state !== "error") {
            const savedId = await saveNetworkTest(entry);

            if (savedId !== null) {
                historySaved = true;
                sessionReportMetadataById.set(savedId, {
                    profile: sessionProfile,
                    packetLossMethod: currentMetrics.packetLossMethod ?? null
                });

                const localHistoryItem = normalizeHistoryItem({
                    ...entry,
                    id: savedId
                });

                sessionTests.push(localHistoryItem);

                updateHistoryChart(sessionTests);
                updateSessionStatistics();

                // Reload from the API so expired or deleted records cannot
                // linger in the history UI or appear in CSV exports.
                await loadNetworkHistory();
                await loadConnectivityForecast();
            }
        }

        preserveLastCompletedDiagnostic(
            outcome,
            currentMetrics,
            lastTestTime,
            { profile: sessionProfile }
        );

        const outcomeMessage = describeOutcome(profile, outcome);
        setText(
            "testMessage",
            outcome?.state !== "error" && !historySaved
                ? `${outcomeMessage} The diagnostic completed, but it could not be saved to local history. Check that the backend is running and try again.`
                : outcomeMessage
        );

        showToast(
            outcome?.state === "partial"
                ? historySaved
                    ? "Test finished with some failed checks and was saved."
                    : "Test finished, but its history could not be saved."
                : outcome?.state === "error"
                    ? "Diagnostic failed."
                    : historySaved
                        ? "Network test completed and saved to history."
                        : "Network test completed, but history could not be saved."
        );
        

        } catch (error) {
        if (!activeDiagnosticCancelled) {
            console.error("Network test failed:", error);

            const detail =
                error instanceof Error ? error.message : String(error);

            const message = selectedInterface !== "auto"
                ? `Network interface diagnostic failed: ${detail}`
                : "Network test failed. Check that the backend server is running and you are connected to the internet, then try again.";

            setText("testMessage", message);

            showToast(
                selectedInterface !== "auto"
                    ? detail
                    : "Network test failed."
            );
        }
    } finally {
        if (activeDiagnosticCancelled) cancelRunningProgressStages();
        const cancelButton = $("cancelNetworkTest");
        if (cancelButton) cancelButton.hidden = true;
        if (activeDiagnosticEventSource) {
            activeDiagnosticEventSource.close();
            activeDiagnosticEventSource = null;
        }
        activeDiagnosticStreamAbort = null;
        activeDiagnosticCancellationPromise = null;
        activeDiagnosticCancelReject = null;
        testInProgress = false;

        setStartButtonBusy(button, false);
        setProfileSelectorDisabled(false);
        setNetworkInterfaceSelectorDisabled(false);

        if (profile && outcome === null) {
            renderProfileResultStopped();
        }

        // A run that did not complete successfully still holds its
        // snapshot: restore the previous results so the dashboard never
        // shows "Unavailable" for a failed test. On success the snapshot
        // was already cleared when the new results were committed.
        if (previousMetrics) {
            restorePreviousMetrics();
        }

        if (isDeviceOffline()) {
            updateDashboard();
            updateApplicationReadiness();
            updateNetworkRecommendation();
        } else {
            updateDashboard();
            updateNetworkStatus();
        }
    }
}
function preserveLastCompletedDiagnostic(outcome, metrics, timestamp, options = {}) {
    if (outcome?.state === "error") return;
    const profileOption = options.profile ?? metrics?.profile ?? null;
    lastCompletedDiagnostic = {
        ...metrics,
        timestamp,
        ...(profileOption ? { profile: profileOption } : {})
    };
    syncPrintableReportFromSelection();
}
/* =========================================================
   DIAGNOSTIC PROFILES
   ========================================================= */

let diagnosticProfiles = [];
let selectedProfileId = null; // null = standard test (original behaviour)
let lastBackendError = null;

const CHECK_LABELS = {
    ping: "Latency (ping)",
    jitter: "Jitter",
    packet_loss: "Packet loss",
    download: "Download speed",
    upload: "Upload speed"
};

const CHECK_VALUES = {
    ping: ["ping_ms", "ms"],
    jitter: ["jitter_ms", "ms"],
    packet_loss: ["packet_loss", "%"]
};

async function readApiError(response) {
    try {
        const body = await response.json();
        const detail = body?.detail;
        if (typeof detail === "string") return detail;
        if (detail?.error) return detail.error;
    } catch (_) { /* fall through */ }
    return `Request failed (${response.status}).`;
}

async function loadDiagnosticProfiles(fetchProfiles = fetch) {
    try {
        const response = await fetchProfiles(`${API_BASE}/diagnostic-profiles`, { cache: "no-store" });
        if (!response.ok) throw new Error(`status ${response.status}`);
        const data = await response.json();
        diagnosticProfiles = Array.isArray(data.profiles) ? data.profiles : [];
    } catch (error) {
        console.warn("Diagnostic profiles unavailable:", error.message);
        diagnosticProfiles = [];
    }

    if (!diagnosticProfiles.some((p) => p.id === selectedProfileId)) {
        selectedProfileId = null;
    }
    renderProfileSelector();
    return diagnosticProfiles;
}

function getSelectedProfile() {
    return diagnosticProfiles.find((p) => p.id === selectedProfileId) ?? null;
}

function selectDiagnosticProfile(profileId) {
    selectedProfileId = diagnosticProfiles.some((profile) => profile.id === profileId)
        ? profileId
        : null;
    renderProfileSelector();
    return getSelectedProfile();
}

function renderProfileSelector() {
    const container = $("profileSelector");
    const note = $("profileNote");
    if (!container || typeof document === "undefined") return;

    container.replaceChildren();
    const choices = [
        { id: "", label: "Standard Test", description: "The original full network test." },
        ...diagnosticProfiles
    ];

    choices.forEach((profile) => {
        const label = document.createElement("label");
        label.className = "profile-card";
        const input = document.createElement("input");
        input.type = "radio";
        input.name = "diagnosticProfile";
        input.value = profile.id;
        input.checked = (profile.id || null) === selectedProfileId;
        input.addEventListener("change", () => {
            selectedProfileId = input.value || null;
        });
        const title = document.createElement("span");
        title.className = "profile-title";
        title.textContent = profile.label;
        const description = document.createElement("small");
        description.className = "profile-desc";
        description.textContent = profile.description || "";
        label.append(input, title, description);
        container.append(label);
    });
    if (note) note.hidden = diagnosticProfiles.length > 0;
}

/* Pure logic: no DOM. Builds per-check rows from THIS run only. */
function evaluateProfileResult(
    profile,
    backendResult,
    bandwidthResult,
    backendError = null
) {
    const backendChecks = backendResult?.checks ?? {};

    const rows = profile.checks.map((check) => {
        if (check === "download" || check === "upload") {
            const value = bandwidthResult?.[check];
            return isValidMetric(value)
                ? { check, status: "ok", detail: `${Number(value).toFixed(2)} Mbps` }
                : { check, status: "failed", detail: "Speed test unavailable or timed out." };
        }

        const info = backendChecks[check];

        if (!backendResult || !info) {
            return {
                check,
                status: "failed",
                detail: backendError || "The backend did not return this check."
            };
        }

        if (info.status === "ok") {
            const [key, unit] = CHECK_VALUES[check];
            const value = backendResult[key];
            if (!isValidMetric(value)) {
                return {
                    check,
                    status: "failed",
                    detail: "The backend marked this check successful without a valid measurement."
                };
            }
            return {
                check,
                status: "ok",
                detail: `${Number(value).toFixed(2)} ${unit}`
            };
        }

        return { check, status: "failed", detail: info.reason || "Check failed." };
    });

    const failed = rows.filter((row) => row.status === "failed");

    const state =
        failed.length === 0 ? "success"
        : failed.length === rows.length ? "error"
        : "partial";

    return {
        state,
        rows,
        failed: failed.map((row) => CHECK_LABELS[row.check] ?? row.check),
        measuredAt: backendResult?.measured_at ?? null
    };
}

function setProfileSelectorDisabled(disabled) {
    const container = $("profileSelector");
    if (container) container.disabled = disabled;
}

function showProfilePanel(state, build) {
    const panel = $("profileResult");
    if (!panel) return;
    panel.hidden = false;
    panel.dataset.state = state;
    panel.setAttribute("aria-busy", state === "loading" ? "true" : "false");
    panel.replaceChildren();
    build(panel);
}

function renderProfileResultLoading(profile) {
    const panel = $("profileResult");
    if (!profile) {
        if (panel) panel.hidden = true;
        return;
    }
    showProfilePanel("loading", (p) => {
        p.textContent = `Running ${profile.label}... please keep this tab open.`;
    });
}

function renderProfileResultStopped() {
    showProfilePanel("error", (p) => {
        p.textContent = "The test stopped before it finished. No fresh results to show.";
    });
}

function renderProfileResult(profile, backendResult, bandwidthResult) {
    if (!profile) return null;
    const evaluation = evaluateProfileResult(profile, backendResult, bandwidthResult, lastBackendError);

    showProfilePanel(evaluation.state, (panel) => {
        const heading = document.createElement("strong");
        heading.textContent = profile.label;

        const when = evaluation.measuredAt
            ? document.createElement("span")
            : null;
        if (when) {
            when.className = "profile-time";
            when.textContent = ` Measured at ${new Date(evaluation.measuredAt).toLocaleTimeString()}`;
        }

        const list = document.createElement("ul");
        evaluation.rows.forEach((row) => {
            const item = document.createElement("li");

            const badge = document.createElement("span");
            badge.className = "check-badge";
            badge.dataset.status = row.status;
            badge.textContent = row.status === "ok" ? "OK" : "Failed";

            const name = document.createElement("span");
            name.textContent = CHECK_LABELS[row.check] ?? row.check;

            const detail = document.createElement("span");
            detail.className = "profile-desc";
            detail.textContent = row.detail;

            item.append(badge, name, detail);
            list.append(item);
        });

        panel.append(heading, ...(when ? [when] : []), list);
    });

    return { state: evaluation.state, failed: evaluation.failed };
}

function describeOutcome(profile, outcome) {
    if (!profile || !outcome) return "Network test completed successfully.";
    if (outcome.state === "success") {
        return `${profile.label} completed. All checks succeeded.`;
    }
    if (outcome.state === "partial") {
        return `${profile.label} finished, but ${outcome.failed.length} check(s) failed: ${outcome.failed.join(", ")}.`;
    }
    return `${profile.label} failed. No check produced a result.`;
}
/* =========================================================
   BACKEND NETWORK QUALITY
   ========================================================= */

function buildNetworkQualityStreamUrl(
    apiBase,
    profileId = null,
    interfaceId = "auto"
) {
    const base = apiBase.endsWith("/")
        ? apiBase.slice(0, -1)
        : apiBase;

    const params = new URLSearchParams();

    if (profileId) params.set("profile", profileId);
    if (interfaceId && interfaceId !== "auto") {
        params.set("interface", interfaceId);
    }

    const query = params.toString();
    return `${base}/network-quality/stream${query ? `?${query}` : ""}`;
}

function buildNetworkQualityJsonUrl(
    apiBase,
    profileId = null,
    interfaceId = "auto"
) {
    const base = apiBase.endsWith("/")
        ? apiBase.slice(0, -1)
        : apiBase;

    const params = new URLSearchParams();

    if (profileId) params.set("profile", profileId);
    if (interfaceId && interfaceId !== "auto") {
        params.set("interface", interfaceId);
    }

    // Match encodeURIComponent-style URL encoding used by the legacy JSON
    // endpoint: spaces must be %20 rather than URLSearchParams' "+".
    const query = params.toString().replace(/\+/g, "%20");
    return `${base}/network-quality${query ? `?${query}` : ""}`;
}

async function fetchNetworkQualityJson(profileId = null, fetchImpl = fetch, interfaceId = "auto") {
    // Transient backend failures (timeouts, resets, 5xx) are retried
    // with bounded backoff (issue #78). Each attempt gets its own
    // AbortController so a timeout on one attempt cannot abort a
    // later retry. The HTTP status is attached to the error so the
    // retry helper can tell a retryable 5xx from a permanent 4xx.
    return runProbeWithRetries(async (attempt, deadlineSignal) => {
        const controller = new AbortController();
        activeDiagnosticAbortControllers.add(controller);
        try {
            const response = await fetchImpl(buildNetworkQualityJsonUrl(API_BASE, profileId, interfaceId), {
                method: "GET",
                cache: "no-store",
                // The overall 20s budget aborts the in-flight request
                // too — a slow attempt cannot run past the deadline.
                signal: deadlineSignal
                    ? AbortSignal.any([controller.signal, deadlineSignal])
                    : controller.signal
            });
            if (!response.ok) {
                const detail = await readApiError(response);
              lastBackendError = detail;
                const error = new Error(detail || `Network quality API returned ${response.status}`);
                error.status = response.status;
                throw error;
            }
            const data = await response.json();
            return data.metrics || data.data || data;
        } finally {
            activeDiagnosticAbortControllers.delete(controller);
        }
    });
}

function requestNetworkQualityWithProgress(
    profileId = null,
    {
        EventSourceImpl = globalThis.EventSource,
        fetchImpl = fetch,
        onProgress = () => {},
        interfaceId = "auto"
    } = {}
) {
    if (typeof EventSourceImpl !== "function") {
        return fetchNetworkQualityJson(profileId, fetchImpl, interfaceId);
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        let fallbackStarted = false;
        let streamResult;
        let hasStreamResult = false;
        let source;
        const clearActive = () => {
            if (activeDiagnosticEventSource === source) activeDiagnosticEventSource = null;
            if (activeDiagnosticStreamAbort === abort) activeDiagnosticStreamAbort = null;
        };
        const close = () => {
            try { source?.close(); } catch (_) {}
            clearActive();
        };
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            close();
            if (error) reject(error);
            else resolve(result);
        };
        const abort = () => finish(new Error("Diagnostic cancelled."));
        const fallback = async () => {
            if (settled || fallbackStarted) return;
            fallbackStarted = true;
            close();
            try {
                const result = await fetchNetworkQualityJson(profileId, fetchImpl, interfaceId);
                if (!settled) {
                    settled = true;
                    resolve(result);
                }
            } catch (error) {
                if (!settled) {
                    settled = true;
                    reject(error);
                }
            }
        };

        try {
            source = new EventSourceImpl(
                buildNetworkQualityStreamUrl(API_BASE, profileId, interfaceId)
            );
            activeDiagnosticEventSource = source;
            activeDiagnosticStreamAbort = abort;

            source.addEventListener("progress", (event) => {
                try {
                    const progress = JSON.parse(event.data);
                    onProgress(progress.stage, progress.status, progress);
                } catch (_) {
                    // Ignore malformed progress records; the result event remains authoritative.
                }
            });
            source.addEventListener("result", (event) => {
                try {
                    const result = JSON.parse(event.data);
                    streamResult = result.metrics || result.data || result;
                    hasStreamResult = true;
                } catch (_) {
                    finish(new Error("The diagnostic stream returned an invalid result."));
                }
            });
            source.addEventListener("done", (event) => {
                try {
                    const done = JSON.parse(event.data);
                    if (done.status === "completed" && hasStreamResult) {
                        finish(null, streamResult);
                    } else {
                        finish(new Error("The diagnostic stream ended without a result."));
                    }
                } catch (_) {
                    finish(new Error("The diagnostic stream returned an invalid completion event."));
                }
            });
            source.addEventListener("failure", (event) => {
                if (typeof event.data !== "string") return; // Native EventSource transport error.
                try {
                    const payload = JSON.parse(event.data);
                    const detail = typeof payload.detail === "string"
                        ? payload.detail
                        : payload.detail?.error || "Network diagnostic failed.";
                    finish(new Error(detail));
                } catch (_) {
                    finish(new Error("Network diagnostic failed."));
                }
            });
            source.onerror = () => {
                // If the result arrived but the closing event was interrupted, keep that result.
                if (hasStreamResult) {
                    finish(null, streamResult);
                    return;
                }
                // A stream that cannot connect or drops mid-run falls back to the legacy JSON endpoint.
                void fallback();
            };
        } catch (_) {
            void fallback();
        }
    });
}


let availableNetworkInterfaces = [
    {
        id: "auto",
        name: "Automatic (System default)",
        status: "active",
        is_default: true
    }
];

function normalizeNetworkInterfaces(data) {
    if (!data || data.supported !== true || !Array.isArray(data.interfaces)) {
        return [];
    }

    const choices = data.interfaces.filter((item) =>
        item &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        (
            item.id === "auto" ||
            ["connected", "disconnected"].includes(item.status)
        )
    );

    const automatic = choices.find((item) => item.id === "auto") || {
        id: "auto",
        name: "Automatic (System default)",
        status: "active",
        is_default: true
    };

    return [
        automatic,
        ...choices.filter((item) => item.id !== "auto")
    ];
}

function resolveNetworkInterfaceSelection(
    selectedId,
    interfaces = availableNetworkInterfaces
) {
    if (!selectedId || selectedId === "auto") {
        return { ok: true, value: "auto" };
    }

    const selected = interfaces.find((item) => item.id === selectedId);

    if (!selected) {
        return {
            ok: false,
            value: "auto",
            message: "That network interface is no longer available. Refresh the page or choose Automatic (System default)."
        };
    }

    if (selected.status !== "connected") {
        return {
            ok: false,
            value: "auto",
            message: `Network interface "${selected.name}" is disconnected. Reconnect it or choose Automatic (System default).`
        };
    }

    return { ok: true, value: selected.id };
}

async function loadNetworkInterfaces(fetchInterfaces = fetch) {
    const section = $("network-interface-section");
    const select = $("networkInterfaceSelect");

    if (!section || !select) return [];

    section.hidden = true;

    availableNetworkInterfaces = [{
        id: "auto",
        name: "Automatic (System default)",
        status: "active",
        is_default: true
    }];

    try {
        const response = await fetchInterfaces(
            `${API_BASE}/network-interfaces`,
            {
                method: "GET",
                cache: "no-store"
            }
        );

        if (!response.ok) return [];

        const data = await response.json();

        availableNetworkInterfaces = normalizeNetworkInterfaces(data);

        if (availableNetworkInterfaces.length <= 1) return [];

        select.replaceChildren();

        availableNetworkInterfaces.forEach((item) => {
            const option = document.createElement("option");

            option.value = item.id;
            option.textContent = item.status === "disconnected"
                ? `${item.name} (Disconnected)`
                : item.name;

            option.disabled =
                item.id !== "auto" && item.status !== "connected";

            select.append(option);
        });

        select.value = "auto";
        section.hidden = false;

        return availableNetworkInterfaces;
    } catch (error) {
        console.warn(
            "Network interface discovery unavailable:",
            error.message
        );

        availableNetworkInterfaces = [{
            id: "auto",
            name: "Automatic (System default)",
            status: "active",
            is_default: true
        }];

        return [];
    }
}

function setNetworkInterfaceSelectorDisabled(disabled) {
    const select = $("networkInterfaceSelect");

    if (select) {
        select.disabled = disabled;
    }
}

function buildNetworkQualityUrl(
    apiBase,
    profileId = null,
    interfaceId = "auto"
) {
    const params = new URLSearchParams();

    if (profileId) {
        params.set("profile", profileId);
    }

    if (interfaceId && interfaceId !== "auto") {
        params.set("interface", interfaceId);
    }

    const query = params.toString();
    const base = apiBase.replace(/\/$/, "");

    return `${base}/network-quality${query ? `?${query}` : ""}`;
}

async function runBackendNetworkQualityTest(
    profileId = null,
    interfaceId = "auto"
) {
    lastBackendError = null;
    updateDiagnosticProgress("Ping", "started");

    try {
        const data = await requestNetworkQualityWithProgress(
            profileId,
            {
                onProgress: (stage, status) => {
                    if (stage === "ping") {
                        updateDiagnosticProgress("Ping", status);
                    }
                },
                interfaceId
            }
        );

        if (activeDiagnosticCancelled) {
            updateDiagnosticProgress("Ping", "cancelled");
            return null;
        }

        updateDiagnosticProgress("Ping", "completed");
        console.log("Backend network quality:", data);

        return data;
    } catch (error) {
        if (!activeDiagnosticCancelled) {
            lastBackendError =
                lastBackendError ||
                error.message ||
                "Network quality diagnostic failed.";

            updateDiagnosticProgress("Ping", "failed");

            console.warn(
                "Backend network-quality endpoint unavailable:",
                lastBackendError
            );

            if (interfaceId && interfaceId !== "auto") {
                throw new Error(lastBackendError);
            }
        } else {
            updateDiagnosticProgress("Ping", "cancelled");
        }

        return null;
    }
}


async function runBackendDnsCheck() {
    // A transient DNS-check failure (timeout, reset, 5xx) is retried
    // with bounded backoff (issue #78); the 10s per-attempt timeout is
    // unchanged. A permanent failure still ends as null, exactly as
    // before — only the transient cases get another attempt.
    try {
        return await runProbeWithRetries(async (attempt, deadlineSignal) => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 10000);
            activeDiagnosticAbortControllers.add(controller);
            try {
                const response = await fetch(
                    `${API_BASE}/dns-check`,
                    {
                        method: "GET",
                        cache: "no-store",
                        signal: deadlineSignal
                            ? AbortSignal.any([controller.signal, deadlineSignal])
                            : controller.signal
                    }
                );
                if (!response.ok) {
                    const error = new Error(`DNS check API returned ${response.status}`);
                    error.status = response.status;
                    throw error;
                }
                return await response.json();
            } finally {
                clearTimeout(timeout);
                activeDiagnosticAbortControllers.delete(controller);
            }
        });
    } catch (error) {
        if (!activeDiagnosticCancelled) {
            console.warn("Backend DNS check unavailable:", error.message);
        }
        return null;
    }
}

function formatDnsStatus(result) {
    if (!result || typeof result !== "object") {
        return "Server DNS: status unavailable.";
    }

    const duration = Number.isFinite(result.duration_ms)
        ? ` in ${result.duration_ms} ms`
        : "";

    if (result.status === "ok") {
        return `Server DNS: resolved${duration}.`;
    }

    const category = {
        not_found: "hostname not found",
        resolver_unavailable: "resolver unavailable",
        capacity_exhausted: "diagnostic capacity reached",
        timeout: "lookup timed out",
        unknown: "lookup failed"
    }[result.failure_category] || "lookup failed";

    return `Server DNS: ${category}${duration}.`;
} async function runNetworkProtocolTest() {
    // A transient protocol-check failure (timeout, reset, 5xx) is
    // retried with bounded backoff (issue #78); the 5s per-attempt
    // timeout is unchanged. A permanent failure still ends as null,
    // exactly as before.
    try {
        return await runProbeWithRetries(async (attempt, deadlineSignal) => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000);
            activeDiagnosticAbortControllers.add(controller);
            try {
                const response = await fetch(
                    `${API_BASE}/network-protocols`,
                    {
                        method: "GET",
                        cache: "no-store",
                        signal: deadlineSignal
                            ? AbortSignal.any([controller.signal, deadlineSignal])
                            : controller.signal
                    }
                );

                if (!response.ok) {
                    const error = new Error(`Network protocol API returned ${response.status}`);
                    error.status = response.status;
                    throw error;
                }

                return await response.json();
            } finally {
                clearTimeout(timeout);
                activeDiagnosticAbortControllers.delete(controller);
            }
        });
    } catch (error) {
        if (!activeDiagnosticCancelled) {
            console.warn("Network protocol endpoint unavailable:", error.message);
        }
        return null;
    }
}

function formatProtocolSummary(result) {
    if (!result || typeof result !== "object") {
        return "Server IPv4/IPv6 status is unavailable.";
    }

    const describe = (protocol, check) => {
        const label = protocol;
        if (!check || typeof check !== "object") {
            return `${label} status unknown`;
        }
        if (check.status === "available") {
            return `${label} connected`;
        }
        if (check.status === "unsupported") {
            return `${label} unsupported`;
        }
        const reason = {
            dns_failure: "DNS lookup failed",
            timeout: "connection timed out",
            connection_failure: "connection failed"
        }[check.reason] || "unavailable";
        return `${label} ${reason}`;
    };

    return `Server: ${describe("IPv4", result.ipv4)} · ${describe("IPv6", result.ipv6)}`;
}

function applyBackendMetrics(data) {
    if (!data || typeof data !== "object") return;

    // Only valid measurements are applied; an unavailable value never
    // overwrites a measurement with 0.
    currentMetrics.ping = firstValidMeasurement([
        data.ping_ms,
        data.ping,
        currentMetrics.ping
    ]);

    currentMetrics.jitter = firstValidMeasurement([
        data.jitter_ms,
        data.jitter,
        currentMetrics.jitter
    ]);

    currentMetrics.packetLoss = firstValidMeasurement(
        [
            data.packet_loss,
            data.packet_loss_percent,
            data.packetLoss,
            currentMetrics.packetLoss
        ],
        100
    );

    // Remember how packet loss was measured so the dashboard can tell
    // ICMP packet loss from a TCP connection failure rate.
    currentMetrics.packetLossMethod = normalizePacketLossMethod(
        data.method
    );

    currentMetrics.download = firstValidMeasurement([
        data.download_mbps,
        data.download,
        data.downloadSpeed,
        currentMetrics.download
    ]);

    currentMetrics.upload = firstValidMeasurement([
        data.upload_mbps,
        data.upload,
        data.uploadSpeed,
        currentMetrics.upload
    ]);

    currentMetrics.networkType =
        data.network_type ||
        data.networkType ||
        currentMetrics.networkType;
}

/* =========================================================
   CLOUDFLARE SPEED TEST
   ========================================================= */

async function runCloudflareBandwidthTest() {
    try {
        // Do not change the test message here: the single
        // "Testing network..." state set by startNetworkTest covers the
        // whole run.
        const module = await import(
            "https://cdn.skypack.dev/@cloudflare/speedtest"
        );
        if (activeDiagnosticCancelled) {
            return { download: null, upload: null };
        }

        const SpeedTest = module.default;

        if (typeof SpeedTest !== "function") {
            throw new Error(
                "Cloudflare Speedtest module unavailable."
            );
        }

        const test = new SpeedTest({
            autoStart: false,

            measureDownloadLoadedLatency: false,
            measureUploadLoadedLatency: false,

            bandwidthFinishRequestDuration: 500,

            measurements: [
                {
                    type: "download",
                    bytes: 100000,
                    count: 2,
                    bypassMinDuration: true
                },
                {
                    type: "download",
                    bytes: 1000000,
                    count: 2,
                    bypassMinDuration: true
                },
                {
                    type: "upload",
                    bytes: 100000,
                    count: 2,
                    bypassMinDuration: true
                },
                {
                    type: "upload",
                    bytes: 1000000,
                    count: 2,
                    bypassMinDuration: true
                }
            ]
        });

        speedTest = test;

        return await new Promise((resolve) => {
            let completed = false;

            const finish = (result) => {
                if (completed) return;

                completed = true;
                activeSpeedTestFinish = null;
                clearTimeout(speedTestTimeout);

                resolve(result);
            };
            activeSpeedTestFinish = finish;

            test.onResultsChange = ({ type } = {}) => {
                try {
                    if (isDeviceOffline()) return;

                    // Intermediate values are kept in
                    // liveBandwidthMetrics, NOT in currentMetrics
                    // (PR #108 review): writing them into
                    // currentMetrics let a partial measurement block
                    // the final onFinish result in
                    // applyBandwidthMetrics() and made
                    // hasNewMeasurements() treat an incomplete run as
                    // a success. The dashboard keeps showing the
                    // previous results meanwhile.
                    if (type === "download") {
                        recordLiveBandwidthResult(
                            "download",
                            test.results?.getDownloadBandwidth?.()
                        );
                    }

                    if (type === "upload") {
                        recordLiveBandwidthResult(
                            "upload",
                            test.results?.getUploadBandwidth?.()
                        );
                    }

                } catch (error) {
                    console.debug(
                        "Live bandwidth result not ready:",
                        error
                    );
                }
            };

            test.onFinish = (results) => {
                let download = null;
                let upload = null;

                try {
                    download = safeNumber(
                        results?.getDownloadBandwidth?.()
                    );

                    upload = safeNumber(
                        results?.getUploadBandwidth?.()
                    );

                } catch (error) {
                    console.warn(
                        "Could not read final speed results:",
                        error
                    );
                }

                finish({
                    download:
                        download === null ? null : download / 1000000,

                    upload:
                        upload === null ? null : upload / 1000000
                });
            };

            test.onError = (error) => {
                console.warn("Cloudflare speed test error:", error);

                finish({
                    download: null,
                    upload: null
                });
            };

            speedTestTimeout = setTimeout(() => {
                try {
                    test.pause?.();
                } catch (_) {}

                finish({
                    download: null,
                    upload: null
                });

            }, 90000);

            try {
                test.play();

            } catch (error) {
                console.error(
                    "Could not start Cloudflare test:",
                    error
                );

                finish({
                    download: null,
                    upload: null
                });
            }
        });

    } catch (error) {
        console.warn(
            "Cloudflare Speedtest unavailable:",
            error.message
        );

        return {
            download: null,
            upload: null
        };
    }
}

/**
 * Record an intermediate (partial) Cloudflare bandwidth value, in bits
 * per second. It is stored in liveBandwidthMetrics only — never in
 * currentMetrics — so a partial measurement can neither block the final
 * result nor count as a completed measurement (PR #108 review).
 */
function recordLiveBandwidthResult(type, value) {
    if (!isValidMetric(value)) return;

    const mbps = Number(value) / 1000000;

    if (type === "download") {
        liveBandwidthMetrics.download = mbps;
    } else if (type === "upload") {
        liveBandwidthMetrics.upload = mbps;
    }
}

function getLiveBandwidthMetrics() {
    return { ...liveBandwidthMetrics };
}

/**
 * Apply the FINAL Cloudflare bandwidth result. This is called only with
 * the values from the onFinish callback (see
 * runCloudflareBandwidthTest): intermediate onResultsChange values never
 * reach this function — they are kept in liveBandwidthMetrics. A final
 * value fills a slot only when it is still null, so a backend
 * measurement (applied first by applyBackendMetrics) is never
 * overwritten by the bandwidth test.
 */
function applyBandwidthMetrics(result) {
    if (!result) return;

    if (
        currentMetrics.download === null &&
        isValidMeasurement(result.download)
    ) {
        currentMetrics.download = Number(result.download);
    }

    if (
        currentMetrics.upload === null &&
        isValidMeasurement(result.upload)
    ) {
        currentMetrics.upload = Number(result.upload);
    }
}

/* =========================================================
   BROWSER LATENCY
   ========================================================= */

async function measureBrowserLatency() {
    const samples = [];

    for (let i = 0; i < 4; i++) {
        const start = performance.now();

        try {
            await fetch(
                `https://www.cloudflare.com/cdn-cgi/trace?nocache=${Date.now()}-${i}`,
                {
                    cache: "no-store",
                    mode: "no-cors"
                }
            );

            samples.push(performance.now() - start);

        } catch (error) {
            console.debug("Latency sample failed:", error);
        }
    }

    if (!samples.length) {
        return {
            ping: null,
            jitter: null
        };
    }

    const average =
        samples.reduce((sum, value) => sum + value, 0) /
        samples.length;

    const deviations = samples.map(
        (value) => Math.abs(value - average)
    );

    const jitter =
        deviations.reduce((sum, value) => sum + value, 0) /
        deviations.length;

    return {
        ping: Number(average.toFixed(2)),
        jitter: Number(jitter.toFixed(2))
    };
}

/* =========================================================
   CONNECTIVITY SCORE
   ========================================================= */

function getConnectivityStatus(score) {
    return resolveConnectivityIndicator(score, {
        isOffline: isDeviceOffline()
    }).status;
}

/* =========================================================
   DASHBOARD
   ========================================================= */

function updateDashboard() {
    const offline = isDeviceOffline();

    if (offline) {
        currentMetrics.score = 0;
    } else {
        currentMetrics.score =
            sharedCalculateConnectivityScore(currentMetrics);
    }

    // While a test is running, keep showing the previous results instead
    // of the in-progress (empty) metrics, so the dashboard never flashes
    // "Unavailable" for an ongoing test. New values are only displayed
    // once the test completes (testInProgress becomes false).
    const displayMetrics =
        testInProgress && previousMetrics ? previousMetrics : currentMetrics;

    const display = resolveDashboardDisplayState(displayMetrics, {
        isOffline: offline,
        isTesting: testInProgress,
        isHistoryRestored: metricsRestoredFromHistory
    });

    setText("download", display.download);
    setText("upload", display.upload);
    setText("ping", display.ping);
    setText("jitter", display.jitter);
    setText("packetLoss", display.packetLoss);
    setText("packetLossMethod", display.packetLossMethod.label);
    const packetLossMethodElement = $("packetLossMethod");
    if (packetLossMethodElement) {
        packetLossMethodElement.title = display.packetLossMethod.detail;
        packetLossMethodElement.dataset.method =
            display.packetLossMethod.method || "";
    }
    setText("metricsSubtitle", display.metricsSubtitle);
    setText("metricsUnavailableNote", display.unavailableNote);
    const unavailableNoteElement = $("metricsUnavailableNote");
    if (unavailableNoteElement) {
        unavailableNoteElement.hidden = !display.unavailableNote;
    }

    const networkLabel = offline
        ? "Offline"
        : (currentMetrics.networkType || "Unknown");
    const networkDetail = offline
        ? (
            currentMetrics.networkType === "Offline" &&
            currentMetrics.networkTypeDetail
                ? currentMetrics.networkTypeDetail
                : "No internet connection"
          )
        : currentMetrics.networkTypeDetail;

    setText("networkType", networkLabel);

    if (networkDetail) {
        setText("networkTypeDetail", networkDetail);
    }

    setText("score", String(display.score));
    setProgress("scoreProgress", display.score);

    const scoreMeter = typeof $ === "function" ? $("scoreMeter") : null;
    scoreMeter?.setAttribute?.("aria-valuenow", String(display.score));

    applyConnectivityStatusIndicator(display.score);

    if (offline && !testInProgress) {
        setText(
            "testMessage",
            "Your device is offline. Connect to a network first."
        );
    }
    updateSessionStatistics();
}
/* =========================================================
   APPLICATION READINESS
   ========================================================= */

function updateApplicationReadiness() {
    const offline = isDeviceOffline();
    const download = offline ? null : safeNumber(currentMetrics.download);
    const upload = offline ? null : safeNumber(currentMetrics.upload);
    const ping = offline ? null : safeNumber(currentMetrics.ping);
    const jitter = offline ? null : safeNumber(currentMetrics.jitter);
    const loss = offline ? null : safeNumber(currentMetrics.packetLoss);

    const gaming = readinessScore(
        [
            download === null ? null : Math.min(25, download * 2.5),
            upload === null ? null : Math.min(15, upload * 3),
            ping === null ? null : Math.max(0, 35 - ping * 0.35),
            jitter === null ? null : Math.max(0, 15 - jitter * 0.75),
            loss === null ? null : Math.max(0, 10 - loss * 5)
        ],
        [25, 15, 35, 15, 10]
    );

    const video = readinessScore(
        [
            download === null ? null : Math.min(25, download * 5),
            upload === null ? null : Math.min(30, upload * 6),
            ping === null ? null : Math.max(0, 20 - ping * 0.08),
            jitter === null ? null : Math.max(0, 15 - jitter * 0.3),
            loss === null ? null : Math.max(0, 10 - loss * 3)
        ],
        [25, 30, 20, 15, 10]
    );

    const streaming = download === null
        ? null
        : download >= 25 ? 100
        : download >= 10 ? 85
        : download >= 5 ? 70
        : download >= 3 ? 55
        : download >= 1 ? 30
        : 10;

    const browsing = readinessScore(
        [
            download === null ? null : Math.min(55, download * 5.5),
            ping === null ? null : Math.max(0, 35 - ping * 0.12),
            loss === null ? null : Math.max(0, 10 - loss * 2)
        ],
        [55, 35, 10]
    );

    updateReadinessDisplay("gamingScore", "gamingProgress", gaming);

    updateReadinessDisplay(
        "videoCallScore",
        "videoCallProgress",
        video
    );

    updateReadinessDisplay(
        "streamingScore",
        "streamingProgress",
        streaming
    );

    updateReadinessDisplay(
        "browsingScore",
        "browsingProgress",
        browsing
    );
}

function readinessScore(parts, maxima) {
    let earned = 0;
    let available = 0;

    parts.forEach((value, index) => {
        if (value !== null && Number.isFinite(value)) {
            earned += value;
            available += maxima[index];
        }
    });

    if (!available) return null;

    return Math.round(
        Math.max(0, Math.min(100, earned / available * 100))
    );
}

function updateReadinessDisplay(textId, barId, value) {
    setText(
        textId,
        value === null ? "—" : `${value}%`
    );

    setProgress(barId, value === null ? 0 : value);

    // The bar's parent track carries role="progressbar".
    const track = $(barId)?.parentElement;

    if (track?.setAttribute) {
        track.setAttribute(
            "aria-valuenow",
            String(value === null ? 0 : value)
        );
        track.setAttribute(
            "aria-valuetext",
            value === null ? "Not available" : `${value}%`
        );
    }
}

/* =========================================================
   AI ANALYSIS
   ========================================================= */

function updateAIAnalysis() {
    const prediction = $("predictionResult");
    const anomaly = $("anomalyResult");

    if (sessionTests.length < 2) {
        if (prediction) {
            prediction.textContent =
                "Collect more network measurements to identify connectivity trends.";
        }

        if (anomaly) {
            anomaly.textContent =
                "Insufficient measurements for reliable anomaly analysis.";
        }

        return;
    }

    const recent = sessionTests.slice(-5);

    const speeds = recent
        .map((item) => safeNumber(item.download_mbps))
        .filter((value) => value !== null);

    const pings = recent
        .map((item) => safeNumber(item.ping))
        .filter((value) => value !== null);

    if (prediction) {
        if (speeds.length >= 2) {
            const first = speeds[0];
            const last = speeds[speeds.length - 1];

            prediction.textContent =
                last > first
                    ? "Recent download measurements show an improving trend."
                    : last < first
                    ? "Recent download measurements show a declining trend."
                    : "Download performance appears relatively stable.";
        } else {
            prediction.textContent =
                "More download measurements are required.";
        }
    }

    if (anomaly) {
        if (pings.length >= 2) {
            const average =
                pings.reduce((sum, value) => sum + value, 0) /
                pings.length;

            const latest = pings[pings.length - 1];

            anomaly.textContent =
                latest > average * 1.5
                    ? "Possible latency anomaly detected."
                    : "No significant latency anomaly detected.";
        } else {
            anomaly.textContent =
                "More latency measurements are required.";
        }
    }
}

function formatAnomalyMetric(metric) {
    if (!metric || !ANOMALY_METRIC_LABELS[metric.feature]) {
        return null;
    }

    const observed = safeNumber(metric.observed_value);
    const reconstructed = safeNumber(metric.reconstructed_value);
    const absoluteError = safeNumber(metric.absolute_error);
    const normalizedError = safeNumber(metric.normalized_error);
    const contribution = safeNumber(metric.contribution_percent);
    const rank = safeNumber(metric.rank);

    if (
        observed === null ||
        reconstructed === null ||
        absoluteError === null ||
        normalizedError === null ||
        contribution === null ||
        rank === null ||
        rank < 1 ||
        !Number.isInteger(rank) ||
        contribution < 0
    ) {
        return null;
    }

    const unit = METRIC_UNITS[metric.feature];
    return `Rank ${rank}: ${ANOMALY_METRIC_LABELS[metric.feature]} — observed ${formatMetric(observed, unit, 2)}, reconstructed ${formatMetric(reconstructed, unit, 2)} (error ${formatMetric(absoluteError, unit, 2)}; standardized error ${normalizedError.toFixed(2)}); ${contribution.toFixed(1)}% contribution.`;
}

function renderAnomalyExplanation(explanation) {
    const list = $("anomalyExplanation");
    if (!list) return;

    while (list.firstChild) {
        list.removeChild(list.firstChild);
    }

    const metrics = Array.isArray(explanation?.metrics)
        ? explanation.metrics
        : [];
    const lines = metrics
        .map(formatAnomalyMetric)
        .filter((line) => line !== null)
        .slice(0, 3);

    if (!lines.length) {
        list.hidden = true;
        return;
    }

    lines.forEach((line) => {
        const item = document.createElement("li");
        item.textContent = line;
        list.appendChild(item);
    });

    list.hidden = false;
}

function renderAIAnomalyStatus(status) {
    const model = status?.anomaly_model || status || {};
    const parts = [];
    const threshold = safeNumber(model.threshold);
    if (model.loaded === false) {
        parts.push("Anomaly model is currently unavailable.");
    } else if (threshold !== null) {
        parts.push(`Threshold: ${threshold.toFixed(6)}`);
    }
    if (model.threshold_source) parts.push(`Source: ${model.threshold_source}`);
    if (model.threshold_method) parts.push(`Method: ${model.threshold_method}`);
    if (model.artifact_version) parts.push(`Artifact: ${model.artifact_version}`);

    const calibration = model.calibration || {};
    if (Number.isFinite(Number(calibration.training_records)) &&
        Number.isFinite(Number(calibration.validation_records))) {
        parts.push(`Records: ${calibration.training_records} training / ${calibration.validation_records} validation`);
    }
    const stats = calibration.validation_error_statistics;
    if (stats && safeNumber(stats.mean) !== null) {
        const mean = Number(stats.mean).toFixed(6);
        const std = safeNumber(stats.std);
        parts.push(`Validation error mean: ${mean}${std === null ? "" : ` (SD ${std.toFixed(6)})`}`);
    }
    setText("anomalyCalibrationStatus", parts.length
        ? parts.join(" · ")
        : "Calibration details are not available yet.");
}

async function loadAIStatus() {
    try {
        const response = await fetch(`${API_BASE}/ai/status`, { cache: "no-store" });
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload) {
            throw new Error(payload?.detail || "Could not load AI model status.");
        }
        renderAIAnomalyStatus(payload);
        return payload;
    } catch (error) {
        setText("anomalyCalibrationStatus", error.message || "AI status is unavailable.");
        return null;
    }
}

async function recalibrateAnomalyThreshold() {
    const button = $("recalibrateAnomalyThreshold");
    const originalLabel = button?.textContent || "Recalibrate anomaly threshold";
    if (button?.disabled) return;

    if (button) {
        button.disabled = true;
        button.textContent = "Recalibrating…";
        button.setAttribute?.("aria-busy", "true");
    }
    setText("anomalyCalibrationStatus", "Recalibration is running. Training and publishing the new artifact set may take a few minutes.");

    try {
        const token = $("anomalyCalibrationToken")?.value?.trim();
        if (!token) {
            throw new Error("Enter the administrator recalibration token first.");
        }
        const response = await fetch(`${API_BASE}/ai/anomaly/calibrate`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Anomaly-Calibration-Token": token
            },
            cache: "no-store"
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload?.success) {
            throw new Error(payload?.detail || payload?.message || "Anomaly threshold recalibration failed.");
        }

        if (payload.anomaly_model) renderAIAnomalyStatus(payload.anomaly_model);
        await loadAIStatus();
        const version = payload.anomaly_model?.artifact_version ||
            payload.report?.artifacts?.version;
        setText("anomalyCalibrationStatus",
            version
                ? `Recalibration completed. Published artifact version: ${version}.`
                : "Recalibration completed and the new artifact set was published.");
        return payload;
    } catch (error) {
        setText("anomalyCalibrationStatus", error.message || "Anomaly threshold recalibration failed.");
        return null;
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalLabel;
            button.removeAttribute?.("aria-busy");
        }
    }
}

async function updateAISectionsFromBackend() {
    try {
        const response = await fetch(
            `${API_BASE}/ai/analyze`,
            { cache: "no-store" }
        );

        if (!response.ok) {
            renderAnomalyExplanation(null);
            const prediction = $("predictionResult");
            if (prediction) {
                prediction.textContent =
                    "AI service is unavailable. Showing local analysis: " +
                    prediction.textContent;
            }
            return;
        }

        const result = await response.json();

        if (!result?.success) {
            renderAnomalyExplanation(null);
            const prediction = $("predictionResult");
            if (prediction) {
                prediction.textContent =
                    "AI analysis is unavailable. Showing local analysis: " +
                    prediction.textContent;
            }
            return;
        }

        const predictionData = result.prediction || {};
        const anomalyData = result.anomaly || {};
        renderAnomalyExplanation(anomalyData.explanation);

        if (
            predictionData.predicted_connectivity_score !== undefined
        ) {
            setText(
                "predictionResult",
                `Predicted connectivity score: ${Number(
                    predictionData.predicted_connectivity_score
                ).toFixed(2)}/100 (${predictionData.predicted_quality || "Unknown"}).`
            );
        }

        if (typeof anomalyData.anomaly === "boolean") {
            const error = safeNumber(
                anomalyData.reconstruction_error
            );

            const threshold = safeNumber(
                anomalyData.threshold
            );

            setText(
                "anomalyResult",
                anomalyData.anomaly
                    ? `Anomaly detected. Reconstruction error: ${error === null ? "Unavailable" : error.toFixed(6)}.`
                    : `No anomaly detected. Reconstruction error: ${error === null ? "Unavailable" : error.toFixed(6)}.`
            );
        }

    } catch (error) {
        renderAnomalyExplanation(null);
        const prediction = $("predictionResult");
        if (prediction) {
            prediction.textContent =
                "AI service is unavailable. Showing local analysis: " +
                prediction.textContent;
        }
        console.info(
            "Backend AI analysis unavailable:",
            error.message
        );
    }
}

/* =========================================================
   CONNECTIVITY FORECAST
   ========================================================= */

const FORECAST_METRIC_META = Object.freeze({
    connectivity_score: { label: "Connectivity Score", unit: "/100", decimals: 1 },
    download_mbps: { label: "Download Speed", unit: "Mbps", decimals: 1 },
    upload_mbps: { label: "Upload Speed", unit: "Mbps", decimals: 1 },
    ping_ms: { label: "Ping", unit: "ms", decimals: 1 },
    jitter_ms: { label: "Jitter", unit: "ms", decimals: 1 },
    packet_loss: { label: "Packet Loss", unit: "%", decimals: 2 }
});

function resolveForecastRiskMeta(level) {
    const normalized = typeof level === "string" ? level.trim().toLowerCase() : "";
    if (normalized === "high") {
        return {
            key: "high",
            label: "High Risk",
            iconClass: "fa-solid fa-triangle-exclamation"
        };
    }
    if (normalized === "moderate") {
        return {
            key: "moderate",
            label: "Moderate Risk",
            iconClass: "fa-solid fa-circle-exclamation"
        };
    }
    if (normalized === "low") {
        return {
            key: "low",
            label: "Low Risk",
            iconClass: "fa-solid fa-circle-check"
        };
    }
    if (
        normalized === "insufficient data" ||
        normalized === "insufficient_data" ||
        normalized === "insufficient"
    ) {
        return {
            key: "insufficient",
            label: "Insufficient Data",
            iconClass: "fa-solid fa-circle-info"
        };
    }
    return {
        key: "unavailable",
        label: "Pending Forecast",
        iconClass: "fa-solid fa-circle-info"
    };
}

function formatForecastRange(metricEntry, decimals = 1) {
    if (!metricEntry || typeof metricEntry !== "object") return "Unavailable";
    const predicted = safeNumber(metricEntry.predicted);
    const lower = safeNumber(metricEntry.lower);
    const upper = safeNumber(metricEntry.upper);
    const unit = metricEntry.unit || "";

    if (predicted === null) return "Unavailable";
    const mainText = formatMetric(predicted, unit, decimals);
    if (lower === null || upper === null) return mainText;
    return `${mainText} (${lower.toFixed(decimals)} – ${upper.toFixed(decimals)})`;
}

function normalizeForecastResponse(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.horizons)) {
        return null;
    }

    const horizons = payload.horizons.filter(
        (item) =>
            item &&
            typeof item.horizon === "string" &&
            item.metrics &&
            typeof item.metrics === "object"
    );

    if (horizons.length === 0) {
        return null;
    }

    return {
        success: Boolean(payload.success),
        generated_at: payload.generated_at || null,
        history_summary: payload.history_summary || {},
        degradation_risk: payload.degradation_risk || {
            level: "Insufficient Data",
            score: null,
            reasons: []
        },
        horizons
    };
}

function updateForecastRiskBadge(risk) {
    const badge = $("forecastRiskBadge");
    const icon = $("forecastRiskIcon");
    const text = $("forecastRiskText");
    if (!badge || !text) return;

    const meta = resolveForecastRiskMeta(risk?.level);
    badge.dataset.risk = meta.key;

    const score = safeNumber(risk?.score);
    text.textContent =
        score !== null &&
        meta.key !== "unavailable" &&
        meta.key !== "insufficient"
            ? `${meta.label} (${Math.round(score)}/100)`
            : meta.label;

    if (icon) {
        icon.className = meta.iconClass;
    }
}

function updateForecastChart(forecastData, metricKey = "connectivity_score") {
    const container = $("forecastChartContainer");
    const canvas = $("forecastChart");
    if (!container || !canvas) return;

    const normalized = normalizeForecastResponse(forecastData);
    if (!normalized) {
        container.hidden = true;
        return;
    }

    const meta = FORECAST_METRIC_META[metricKey] || FORECAST_METRIC_META.connectivity_score;
    const points = normalized.horizons.map((item) => item.metrics?.[metricKey] || {});
    const hasValues = points.some((m) => safeNumber(m.predicted) !== null);

    if (!hasValues) {
        container.hidden = true;
        return;
    }

    container.hidden = false;
    const baseline = safeNumber(points[0]?.baseline);
    const labels = baseline !== null
        ? ["Now", ...normalized.horizons.map((h) => `+${h.horizon}`)]
        : normalized.horizons.map((h) => `+${h.horizon}`);

    const predictedSeries = baseline !== null
        ? [baseline, ...points.map((m) => safeNumber(m.predicted))]
        : points.map((m) => safeNumber(m.predicted));

    const upperSeries = baseline !== null
        ? [baseline, ...points.map((m) => safeNumber(m.upper))]
        : points.map((m) => safeNumber(m.upper));

    const lowerSeries = baseline !== null
        ? [baseline, ...points.map((m) => safeNumber(m.lower))]
        : points.map((m) => safeNumber(m.lower));

    canvas.setAttribute(
        "aria-label",
        `${meta.label} forecast chart across ${normalized.horizons.map((h) => h.horizon).join(", ")} horizons.`
    );

    if (typeof Chart === "undefined") {
        return;
    }

    const context = canvas.getContext("2d");
    if (!context) return;

    if (forecastChart) {
        forecastChart.data.labels = labels;
        forecastChart.data.datasets[0].data = upperSeries;
        forecastChart.data.datasets[1].data = lowerSeries;
        forecastChart.data.datasets[2].label = `Predicted ${meta.label} (${meta.unit})`;
        forecastChart.data.datasets[2].data = predictedSeries;
        forecastChart.update();
        return;
    }

    forecastChart = new Chart(context, {
        type: "line",
        data: {
            labels,
            datasets: [
                {
                    label: "Upper Confidence Bound",
                    data: upperSeries,
                    borderColor: "rgba(139, 92, 246, 0.35)",
                    borderDash: [4, 4],
                    borderWidth: 1.5,
                    pointRadius: 0,
                    fill: false,
                    tension: 0.3
                },
                {
                    label: "Lower Confidence Bound",
                    data: lowerSeries,
                    borderColor: "rgba(139, 92, 246, 0.35)",
                    backgroundColor: "rgba(139, 92, 246, 0.14)",
                    borderDash: [4, 4],
                    borderWidth: 1.5,
                    pointRadius: 0,
                    fill: "-1",
                    tension: 0.3
                },
                {
                    label: `Predicted ${meta.label} (${meta.unit})`,
                    data: predictedSeries,
                    borderColor: "#7c3aed",
                    backgroundColor: "rgba(124, 58, 237, 0.15)",
                    borderWidth: 2.5,
                    pointRadius: 4,
                    pointHoverRadius: 6,
                    fill: false,
                    tension: 0.3
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            plugins: {
                legend: { display: true }
            },
            scales: {
                y: {
                    beginAtZero: true
                }
            }
        }
    });
}

function renderForecastSection(payload, unavailableMessage = null) {
    const statusEl = $("forecastStatus");
    const horizonsEl = $("forecastHorizons");
    const reasonsEl = $("forecastRiskReasons");
    const chartContainer = $("forecastChartContainer");
    const normalized = normalizeForecastResponse(payload);

    if (!normalized) {
        latestForecastData = null;
        updateForecastRiskBadge(null);
        if (horizonsEl) {
            while (horizonsEl.firstChild) horizonsEl.removeChild(horizonsEl.firstChild);
        }
        if (reasonsEl) {
            while (reasonsEl.firstChild) reasonsEl.removeChild(reasonsEl.firstChild);
            reasonsEl.hidden = true;
        }
        if (chartContainer) chartContainer.hidden = true;
        if (statusEl) {
            statusEl.textContent =
                unavailableMessage ||
                "Connectivity forecast is currently unavailable.";
        }
        return;
    }

    const summary = normalized.history_summary || {};
    const totalRecords = safeNumber(summary.total_records, 0);
    const hasHistory = totalRecords > 0;
    const isFallback = !hasHistory || Boolean(summary.fallback_used) || summary.sufficient_history === false;

    latestForecastData = normalized;
    updateForecastRiskBadge(
        isFallback
            ? { level: "Insufficient Data", score: null }
            : normalized.degradation_risk
    );

    if (statusEl) {
        if (!hasHistory) {
            statusEl.textContent =
                "Not enough historical measurements yet. Run a connectivity test to start forecasting.";
        } else if (isFallback) {
            statusEl.textContent =
                `Sparse-history fallback active (${totalRecords} saved measurement${totalRecords === 1 ? "" : "s"}). Confidence ranges narrow as more tests accumulate.`;
        } else {
            statusEl.textContent =
                `Forecast computed from ${totalRecords} measurements across ${summary.window_count || 0} rolling time windows.`;
        }
    }

    if (horizonsEl) {
        while (horizonsEl.firstChild) horizonsEl.removeChild(horizonsEl.firstChild);

        if (hasHistory) {
            normalized.horizons.forEach((entry) => {
            const card = document.createElement("article");
            card.className = "forecast-horizon-card";

            const header = document.createElement("div");
            header.className = "forecast-horizon-header";

            const title = document.createElement("h3");
            title.className = "forecast-horizon-title";
            title.textContent = `+${entry.horizon} Horizon`;

            const riskLevel = isFallback
                ? "Insufficient Data"
                : (entry.degradation_risk?.level || "Insufficient Data");
            const riskMeta = resolveForecastRiskMeta(riskLevel);
            const miniBadge = document.createElement("span");
            miniBadge.className = "forecast-risk-badge";
            miniBadge.dataset.risk = riskMeta.key;
            const miniIcon = document.createElement("i");
            miniIcon.className = riskMeta.iconClass;
            miniIcon.setAttribute("aria-hidden", "true");
            const miniLabel = document.createElement("span");
            miniLabel.textContent = riskMeta.label;
            miniBadge.append(miniIcon, miniLabel);

            header.append(title, miniBadge);

            const scoreMetric = entry.metrics?.connectivity_score;
            const scoreEl = document.createElement("div");
            scoreEl.className = "forecast-horizon-score";
            const predScore = safeNumber(scoreMetric?.predicted);
            scoreEl.textContent =
                predScore !== null ? `${predScore.toFixed(1)} / 100` : "Unavailable";

            const rangeEl = document.createElement("p");
            rangeEl.className = "forecast-horizon-range";
            rangeEl.textContent =
                predScore !== null
                    ? `Range: ${formatForecastRange(scoreMetric, 1)}`
                    : "Collect more measurements to project score range";

            const list = document.createElement("dl");
            list.className = "forecast-horizon-metrics";

            const rows = [
                ["Download", entry.metrics?.download_mbps, 1],
                ["Upload", entry.metrics?.upload_mbps, 1],
                ["Ping", entry.metrics?.ping_ms, 1],
                ["Packet Loss", entry.metrics?.packet_loss, 2]
            ];

            rows.forEach(([label, metricVal, dec]) => {
                const dt = document.createElement("dt");
                dt.textContent = label;
                const dd = document.createElement("dd");
                const num = safeNumber(metricVal?.predicted);
                dd.textContent =
                    num !== null ? formatMetric(num, metricVal?.unit || "", dec) : "—";
                list.append(dt, dd);
            });

                card.append(header, scoreEl, rangeEl, list);
                horizonsEl.appendChild(card);
            });
        }
    }

    if (reasonsEl) {
        while (reasonsEl.firstChild) reasonsEl.removeChild(reasonsEl.firstChild);
        const reasons = Array.isArray(normalized.degradation_risk?.reasons)
            ? normalized.degradation_risk.reasons
            : [];
        if (reasons.length > 0) {
            reasons.forEach((reason) => {
                const li = document.createElement("li");
                li.textContent = `• ${reason}`;
                reasonsEl.appendChild(li);
            });
            reasonsEl.hidden = false;
        } else {
            reasonsEl.hidden = true;
        }
    }

    const selectedMetric = $("forecastMetric")?.value || "connectivity_score";
    updateForecastChart(normalized, selectedMetric);
}

async function loadConnectivityForecast(horizons = "1h,6h,24h") {
    try {
        const params = new URLSearchParams({ horizons });
        const response = await fetch(
            `${API_BASE}/predict/forecast?${params.toString()}`,
            { cache: "no-store" }
        );
        if (!response.ok) {
            renderForecastSection(
                null,
                "Forecast service is currently unavailable."
            );
            return null;
        }
        const payload = await response.json();
        renderForecastSection(payload);
        return payload;
    } catch (error) {
        console.info("Backend connectivity forecast unavailable:", error.message);
        renderForecastSection(
            null,
            "Forecast service is unavailable. Check backend connection."
        );
        return null;
    }
}

function updateNetworkRecommendation() {
    let recommendation = "Continue monitoring your connection.";

    if (isDeviceOffline()) {
        recommendation =
            "No active internet connection detected. Check Wi-Fi, mobile data, or airplane mode settings.";
    } else {
        const alerts = evaluateNetworkAlertMetrics({
            latency_ms: currentMetrics.ping,
            jitter_ms: currentMetrics.jitter,
            packet_loss_percent: currentMetrics.packetLoss
        }, alertThresholds);

        if (alerts.length > 0) {
            recommendation = alerts.map((alert) => alert.message).join(" ");
        } else if (
            currentMetrics.download !== null &&
            currentMetrics.download < 10
        ) {
            recommendation =
                "Download speed is low. Check background downloads and router placement.";
        } else if (currentMetrics.score >= 80) {
            recommendation = "Your measured network performance looks good.";
        }
    }

    setText("recommendation", recommendation);
}

/* =========================================================
   SAVE NETWORK TEST
   ========================================================= */

async function saveNetworkTest(testData) {
    try {
        const response = await fetch(
            `${API_BASE}/network-test`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(testData)
            }
        );

        const result = await response.json().catch(() => null);

        if (!response.ok) {
            throw new Error(
                result?.detail ||
                result?.message ||
                `Network history API returned ${response.status}`
            );
        }

        if (
            !result ||
            result.status !== "success" ||
            !Number.isSafeInteger(result.id) ||
            result.id <= 0
        ) {
            throw new Error(
                "The backend did not confirm that the history record was saved."
            );
        }

        console.log("Network test saved:", result.id);
        return result.id;
    } catch (error) {
        console.warn("Could not save network test:", error.message);
        return null;
    }
}
function exportDiagnosticToJSON() {
    if (!lastCompletedDiagnostic) {
        showToast("No completed diagnostic available to export.");
        return;
    }

    try {
        const report = buildDiagnosticJSON(
            lastCompletedDiagnostic
        );

        const json = JSON.stringify(report, null, 2);

        const blob = new Blob(
            [json],
            { type: "application/json;charset=utf-8" }
        );

        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");

        link.href = url;
        const timestamp = report.diagnostic.timestamp;

const datePart =
    typeof timestamp === "string" && timestamp.length >= 10
        ? timestamp.slice(0, 10)
        : new Date().toISOString().slice(0, 10);

link.download = `connectivity-diagnostic-${datePart}.json`;

        document.body.appendChild(link);
        link.click();
        link.remove();

        URL.revokeObjectURL(url);

        showToast("Diagnostic JSON exported successfully.");
    } catch (error) {
        console.error("JSON export failed:", error);
        showToast("Could not export diagnostic JSON.");
    }
}
function buildDiagnosticJSON(diagnostic, exportedAt = new Date().toISOString()) {
    const toMetric = (value, max = Infinity) =>
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= max
        ? value
        : null;

const metrics = {
    download_mbps: toMetric(diagnostic.download),
    upload_mbps: toMetric(diagnostic.upload),
    ping_ms: toMetric(diagnostic.ping),
    jitter_ms: toMetric(diagnostic.jitter),
    packet_loss_percent: toMetric(diagnostic.packetLoss, 100),
    connectivity_score: toMetric(diagnostic.score, 100)
};


    const availableMetrics = Object.values(metrics)
        .filter(value =>
            typeof value === "number" &&
            Number.isFinite(value)
        ).length;

    return {
        schema_version: "1.0.0",
        exported_at: exportedAt,
        diagnostic: {
            status: "completed",
            result_status: availableMetrics === Object.keys(metrics).length
                ? "complete"
                : "partial",
            timestamp: diagnostic.timestamp,
            network_type: diagnostic.networkType ?? "Unknown"
        },
        measurement_metadata: {
            source: "Smart Connectivity Analyser",
            units: {
                download_mbps: "Mbps",
                upload_mbps: "Mbps",
                ping_ms: "ms",
                jitter_ms: "ms",
                packet_loss_percent: "%",
                connectivity_score: "score"
            }
        },
        metrics
    };
}

/* =========================================================
   PRINTABLE DIAGNOSTIC SESSION REPORT
   ========================================================= */

function mergeSessionReportMetadata(session) {
    if (!session || typeof session !== "object") return null;

    const rawId = session.id;
    const id =
        rawId !== undefined &&
        rawId !== null &&
        Number.isSafeInteger(Number(rawId)) &&
        Number(rawId) > 0
            ? Number(rawId)
            : null;

    const stored = id !== null ? sessionReportMetadataById.get(id) : null;
    if (!stored) return { ...session };

    return {
        ...session,
        profile: session.profile ?? stored.profile ?? null,
        packetLossMethod:
            session.packetLossMethod ??
            session.packet_loss_method ??
            session.method ??
            stored.packetLossMethod ??
            null
    };
}

function resolveDiagnosticProfileLabel(session) {
    if (!session || typeof session !== "object") return "Unavailable";

    const rawProfile =
        session.profile ??
        session.diagnostic_profile ??
        session.profile_label ??
        session.profileName ??
        null;

    if (rawProfile && typeof rawProfile === "object") {
        if (typeof rawProfile.label === "string" && rawProfile.label.trim() !== "") {
            return rawProfile.label.trim();
        }
        if (typeof rawProfile.id === "string" && rawProfile.id.trim() !== "") {
            const id = rawProfile.id.trim();
            if (id === "standard") return "Standard Test";
            const matched = diagnosticProfiles.find((p) => p.id === id);
            return matched?.label || id;
        }
        return "Unavailable";
    }

    if (typeof rawProfile === "string" && rawProfile.trim() !== "") {
        const value = rawProfile.trim();
        if (value === "standard") return "Standard Test";
        const matched = diagnosticProfiles.find((p) => p.id === value);
        return matched?.label || value;
    }

    return "Unavailable";
}

function resolveReportScoreStatus(score) {
    if (score === null || typeof score !== "number" || !Number.isFinite(score)) {
        return "Unavailable";
    }
    if (score >= 80) return "Excellent";
    if (score >= 60) return "Good";
    if (score >= 40) return "Fair";
    return "Poor";
}

function resolveReportMeasurementMethod(session, packetLoss) {
    if (packetLoss === null) {
        return {
            method: null,
            label: "Unavailable",
            detail: ""
        };
    }

    const rawMethod =
        session?.packetLossMethod ??
        session?.packet_loss_method ??
        session?.method ??
        session?.measurementMethod ??
        session?.measurement_method ??
        null;

    const normalized = normalizePacketLossMethod(rawMethod);
    if (normalized) {
        return describePacketLossMethod(normalized);
    }

    if (typeof rawMethod === "string" && rawMethod.trim() !== "") {
        return {
            method: rawMethod.trim(),
            label: rawMethod.trim(),
            detail: ""
        };
    }

    return {
        method: null,
        label: "Unavailable",
        detail: ""
    };
}

function formatReportTimestamp(rawTimestamp) {
    if (typeof rawTimestamp !== "string" || rawTimestamp.trim() === "") {
        return { iso: null, display: "Unavailable" };
    }
    const parsed = Date.parse(rawTimestamp);
    if (!Number.isFinite(parsed)) {
        return { iso: null, display: "Unavailable" };
    }
    const date = new Date(parsed);
    const iso = date.toISOString();
    return {
        iso,
        display: `${date.toLocaleString()} (${iso})`
    };
}

function buildDiagnosticReportData(session, options = {}) {
    const sourceSession = session && typeof session === "object" ? session : {};

    const download = firstValidMeasurement([
        sourceSession.download,
        sourceSession.download_mbps,
        sourceSession.downloadSpeed
    ]);
    const upload = firstValidMeasurement([
        sourceSession.upload,
        sourceSession.upload_mbps,
        sourceSession.uploadSpeed
    ]);
    const ping = firstValidMeasurement([
        sourceSession.ping,
        sourceSession.ping_ms
    ]);
    const jitter = firstValidMeasurement([
        sourceSession.jitter,
        sourceSession.jitter_ms
    ]);
    const packetLoss = firstValidMeasurement(
        [
            sourceSession.packetLoss,
            sourceSession.packet_loss,
            sourceSession.packet_loss_percent
        ],
        100
    );
    const score = firstValidMeasurement(
        [sourceSession.score, sourceSession.connectivity_score],
        100
    );

    const rawId = sourceSession.id;
    const sessionId =
        rawId !== undefined &&
        rawId !== null &&
        Number.isSafeInteger(Number(rawId)) &&
        Number(rawId) > 0
            ? Number(rawId)
            : null;

    const rawNetworkType =
        sourceSession.networkType ?? sourceSession.network_type ?? null;
    const networkType =
        typeof rawNetworkType === "string" && rawNetworkType.trim() !== ""
            ? rawNetworkType.trim()
            : "Unavailable";

    const timestampInfo = formatReportTimestamp(
        sourceSession.timestamp ??
            sourceSession.created_at ??
            sourceSession.time ??
            null
    );
    const generatedInfo = formatReportTimestamp(
        options.generatedAt || new Date().toISOString()
    );

    const metrics = [
        {
            key: "download",
            label: "Download Speed",
            unit: "Mbps",
            value: download,
            available: download !== null,
            display: download === null ? "Unavailable" : formatNetworkMetric("download", download)
        },
        {
            key: "upload",
            label: "Upload Speed",
            unit: "Mbps",
            value: upload,
            available: upload !== null,
            display: upload === null ? "Unavailable" : formatNetworkMetric("upload", upload)
        },
        {
            key: "ping",
            label: "Ping (Latency)",
            unit: "ms",
            value: ping,
            available: ping !== null,
            display: ping === null ? "Unavailable" : formatNetworkMetric("ping", ping)
        },
        {
            key: "jitter",
            label: "Jitter",
            unit: "ms",
            value: jitter,
            available: jitter !== null,
            display: jitter === null ? "Unavailable" : formatNetworkMetric("jitter", jitter)
        },
        {
            key: "packetLoss",
            label: "Packet Loss",
            unit: "%",
            value: packetLoss,
            available: packetLoss !== null,
            display: packetLoss === null ? "Unavailable" : formatNetworkMetric("packetLoss", packetLoss)
        }
    ];

    const availableCount = metrics.filter((metric) => metric.available).length;
    const unavailableMetrics = metrics
        .filter((metric) => !metric.available)
        .map((metric) => metric.label);

    const resultStatus =
        availableCount === metrics.length
            ? "Complete"
            : availableCount > 0
                ? "Partial"
                : "Unavailable";

    const scoreDisplay =
        score === null
            ? "Unavailable"
            : `${Number.isInteger(score) ? score : Number(score.toFixed(1))} / 100`;

    const isSelectedHistory =
        options.source === "selected-history" || sessionId !== null;
    const sessionLabel = isSelectedHistory
        ? sessionId !== null
            ? `Selected Diagnostic Session (#${sessionId})`
            : "Selected Diagnostic Session"
        : "Latest Diagnostic Session";

    const hasAnyUnavailable = unavailableMetrics.length > 0 || score === null;

    return {
        title: "Smart Connectivity Analyser",
        subtitle: "Diagnostic Session Report",
        sessionLabel,
        sessionId,
        timestamp: timestampInfo.iso,
        timestampDisplay: timestampInfo.display,
        generatedAt: generatedInfo.iso,
        generatedAtDisplay: generatedInfo.display,
        diagnosticProfile: resolveDiagnosticProfileLabel(sourceSession),
        networkType,
        score,
        scoreDisplay,
        qualityStatus: resolveReportScoreStatus(score),
        measurementMethod: resolveReportMeasurementMethod(sourceSession, packetLoss),
        resultStatus,
        unavailableMetrics,
        unavailableNote: hasAnyUnavailable
            ? "Items marked Unavailable were not measured or recorded for this session and are not represented as 0."
            : "",
        metrics
    };
}

function getLatestHistorySession(records = sessionTests) {
    if (!Array.isArray(records) || records.length === 0) return null;

    let latest = null;
    let latestTime = -Infinity;

    records.forEach((item) => {
        if (!item || typeof item !== "object") return;
        const parsed = Date.parse(item.timestamp);
        const scoreTime = Number.isFinite(parsed) ? parsed : -Infinity;
        if (latest === null || scoreTime >= latestTime) {
            latest = item;
            latestTime = scoreTime;
        }
    });

    return latest;
}

function resolveReportSession({ sessionOverride = null } = {}) {
    if (sessionOverride && typeof sessionOverride === "object") {
        const merged = mergeSessionReportMetadata(sessionOverride);
        const hasId =
            merged?.id !== undefined &&
            merged?.id !== null &&
            Number.isSafeInteger(Number(merged.id)) &&
            Number(merged.id) > 0;
        return {
            ok: true,
            session: merged,
            source: hasId ? "selected-history" : "latest-diagnostic"
        };
    }

    if (selectedHistoryIds.size > 1) {
        return {
            ok: false,
            reason: "multiple-selected",
            message: "Select only one diagnostic session to print."
        };
    }

    if (selectedHistoryIds.size === 1) {
        const selectedId = Array.from(selectedHistoryIds)[0];
        const selected = sessionTests.find((item) => item.id === selectedId);
        if (selected) {
            return {
                ok: true,
                session: mergeSessionReportMetadata(selected),
                source: "selected-history"
            };
        }
    }

    if (selectedReportSessionId !== null) {
        const selected = sessionTests.find((item) => item.id === selectedReportSessionId);
        if (selected) {
            return {
                ok: true,
                session: mergeSessionReportMetadata(selected),
                source: "selected-history"
            };
        }
    }

    if (lastCompletedDiagnostic) {
        return {
            ok: true,
            session: mergeSessionReportMetadata(lastCompletedDiagnostic),
            source: "latest-diagnostic"
        };
    }

    const latestHistory = getLatestHistorySession(sessionTests);
    if (latestHistory) {
        return {
            ok: true,
            session: mergeSessionReportMetadata(latestHistory),
            source: "latest-history"
        };
    }

    return {
        ok: false,
        reason: "empty",
        message: "No diagnostic session available to print."
    };
}

function createReportMetaRow(labelText, timestampIso, displayText) {
    const span = document.createElement("span");
    const strong = document.createElement("strong");
    strong.textContent = `${labelText}: `;
    span.appendChild(strong);

    if (timestampIso) {
        const time = document.createElement("time");
        time.dateTime = timestampIso;
        time.textContent = displayText;
        span.appendChild(time);
    } else {
        const text = document.createElement("span");
        text.className = "printable-report-value-unavailable";
        text.textContent = displayText;
        span.appendChild(text);
    }

    return span;
}

function createReportSummaryItem(label, value, isUnavailable = false, detail = "") {
    const wrapper = document.createElement("div");
    wrapper.className = "printable-report-summary-item";

    const dt = document.createElement("dt");
    dt.textContent = label;

    const dd = document.createElement("dd");
    if (isUnavailable) {
        dd.className = "printable-report-value-unavailable";
    }
    dd.textContent = detail ? `${value} (${detail})` : value;

    wrapper.append(dt, dd);
    return wrapper;
}

function renderPrintableReport(reportData, emptyMessage = null) {
    const container = $("printableReport");
    if (
        !container ||
        typeof container.replaceChildren !== "function" ||
        typeof document === "undefined" ||
        typeof document.createElement !== "function"
    ) {
        return null;
    }

    container.replaceChildren();

    if (!reportData) {
        const empty = document.createElement("div");
        empty.className = "printable-report-empty";

        const heading = document.createElement("h1");
        heading.className = "printable-report-title";
        heading.textContent = "Smart Connectivity Analyser — Diagnostic Session Report";

        const message = document.createElement("p");
        message.className = "printable-report-subtitle";
        message.textContent =
            emptyMessage ||
            "No diagnostic session selected or completed yet. Run a connectivity test or select a session from Network History before printing.";

        empty.append(heading, message);
        container.appendChild(empty);
        return container;
    }

    const header = document.createElement("header");
    header.className = "printable-report-header";

    const kicker = document.createElement("p");
    kicker.className = "printable-report-kicker";
    kicker.textContent = reportData.title;

    const title = document.createElement("h1");
    title.className = "printable-report-title";
    title.textContent = reportData.subtitle;

    const subtitle = document.createElement("p");
    subtitle.className = "printable-report-subtitle";
    subtitle.textContent = reportData.sessionLabel;

    const meta = document.createElement("div");
    meta.className = "printable-report-meta";
    meta.append(
        createReportMetaRow("Session timestamp", reportData.timestamp, reportData.timestampDisplay),
        createReportMetaRow("Report generated", reportData.generatedAt, reportData.generatedAtDisplay)
    );

    header.append(kicker, title, subtitle, meta);

    const summarySection = document.createElement("section");
    summarySection.className = "printable-report-section";
    summarySection.setAttribute("aria-label", "Session summary");

    const summaryHeading = document.createElement("h2");
    summaryHeading.className = "printable-report-section-title";
    summaryHeading.textContent = "Session Summary";

    const summaryGrid = document.createElement("dl");
    summaryGrid.className = "printable-report-summary-grid";
    summaryGrid.append(
        createReportSummaryItem(
            "Connectivity Score",
            reportData.scoreDisplay,
            reportData.score === null
        ),
        createReportSummaryItem(
            "Quality Status",
            reportData.qualityStatus,
            reportData.qualityStatus === "Unavailable"
        ),
        createReportSummaryItem(
            "Diagnostic Profile",
            reportData.diagnosticProfile,
            reportData.diagnosticProfile === "Unavailable"
        ),
        createReportSummaryItem(
            "Network Type",
            reportData.networkType,
            reportData.networkType === "Unavailable"
        ),
        createReportSummaryItem(
            "Measurement Method",
            reportData.measurementMethod.label,
            reportData.measurementMethod.label === "Unavailable",
            reportData.measurementMethod.detail
        ),
        createReportSummaryItem(
            "Result Completeness",
            reportData.resultStatus,
            reportData.resultStatus === "Unavailable"
        )
    );

    summarySection.append(summaryHeading, summaryGrid);

    const metricsSection = document.createElement("section");
    metricsSection.className = "printable-report-section";
    metricsSection.setAttribute("aria-label", "Measured metrics");

    const metricsHeading = document.createElement("h2");
    metricsHeading.className = "printable-report-section-title";
    metricsHeading.textContent = "Measured Metrics";

    const table = document.createElement("table");
    table.className = "printable-report-table";

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    ["Metric", "Value", "Status"].forEach((col) => {
        const th = document.createElement("th");
        th.scope = "col";
        th.textContent = col;
        headRow.appendChild(th);
    });
    thead.appendChild(headRow);

    const tbody = document.createElement("tbody");
    reportData.metrics.forEach((metric) => {
        const tr = document.createElement("tr");

        const nameCell = document.createElement("td");
        nameCell.textContent = metric.label;

        const valueCell = document.createElement("td");
        valueCell.textContent = metric.display;
        if (!metric.available) {
            valueCell.className = "printable-report-value-unavailable";
        }

        const statusCell = document.createElement("td");
        statusCell.textContent = metric.available ? "Available" : "Unavailable";
        if (!metric.available) {
            statusCell.className = "printable-report-value-unavailable";
        }

        tr.append(nameCell, valueCell, statusCell);
        tbody.appendChild(tr);
    });

    table.append(thead, tbody);
    metricsSection.append(metricsHeading, table);

    if (reportData.unavailableNote) {
        const note = document.createElement("p");
        note.className = "printable-report-note";
        note.textContent = reportData.unavailableNote;
        metricsSection.appendChild(note);
    }

    const footer = document.createElement("footer");
    footer.className = "printable-report-footer";
    footer.textContent =
        "Single-session diagnostic report · Smart Connectivity Analyser";

    container.append(header, summarySection, metricsSection, footer);
    return container;
}

function syncPrintableReportFromSelection() {
    const resolved = resolveReportSession();
    if (!resolved.ok) {
        renderPrintableReport(
            null,
            resolved.reason === "multiple-selected" ? resolved.message : null
        );
        return null;
    }

    const reportData = buildDiagnosticReportData(resolved.session, {
        source: resolved.source
    });
    renderPrintableReport(reportData);
    return reportData;
}

function selectHistoryRecordForReport(historyId) {
    if (historyId === null || historyId === undefined) {
        selectedReportSessionId = null;
        syncPrintableReportFromSelection();
        return null;
    }

    const id = Number(historyId);
    if (!Number.isSafeInteger(id) || id <= 0) {
        return null;
    }

    const record = sessionTests.find((item) => item.id === id) || null;
    selectedReportSessionId = record ? id : null;
    syncPrintableReportFromSelection();
    return record ? mergeSessionReportMetadata(record) : null;
}

function printDiagnosticReport(sessionOverride = null) {
    const resolved = resolveReportSession({ sessionOverride });
    if (!resolved.ok) {
        showToast(resolved.message);
        return false;
    }

    const reportData = buildDiagnosticReportData(resolved.session, {
        source: resolved.source
    });
    renderPrintableReport(reportData);

    const printFn =
        typeof window !== "undefined" && typeof window.print === "function"
            ? window.print.bind(window)
            : typeof globalThis !== "undefined" &&
                typeof globalThis.print === "function"
                ? globalThis.print.bind(globalThis)
                : null;

    if (!printFn) {
        showToast("Print is not supported in this browser.");
        return false;
    }

    try {
        printFn();
        return true;
    } catch (error) {
        console.error("Print report failed:", error);
        showToast("Could not open print dialog.");
        return false;
    }
}
/* =========================================================
   CSV EXPORT
   ========================================================= */

function exportHistoryToCSV() {
    if (!sessionTests.length) {
        showToast("No network history available to export.");
        return;
    }

    const headers = [
        "Timestamp",
        "Download Mbps",
        "Upload Mbps",
        "Ping ms",
        "Jitter ms",
        "Packet Loss %",
        "Connectivity Score"
    ];

    const rows = sessionTests.map((raw) => {
        const item = normalizeHistoryItem(raw);

        return [
            item.timestamp,
            item.download_mbps ?? "",
            item.upload_mbps ?? "",
            item.ping ?? "",
            item.jitter ?? "",
            item.packet_loss ?? "",
            item.connectivity_score ?? ""
        ];
    });

    const csv = [headers, ...rows]
        .map((row) =>
            row.map((value) =>
                `"${String(value).replace(/"/g, '""')}"`
            ).join(",")
        )
        .join("\r\n");

    const blob = new Blob(
        ["\uFEFF" + csv],
        { type: "text/csv;charset=utf-8;" }
    );

    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");

    link.href = url;

    link.download =
        `connectivity-history-${new Date().toISOString().slice(0, 10)}.csv`;

    document.body.appendChild(link);

    link.click();

    link.remove();

    URL.revokeObjectURL(url);

    showToast("CSV exported successfully.");
}

/* =========================================================
   SESSION TIMER
   ========================================================= */

function startSessionTimer() {
    if (sessionTimer) {
        clearInterval(sessionTimer);
    }

    const update = () => {
        const elapsed = Math.floor(
            (Date.now() - sessionStartTime) / 1000
        );

        const hours = Math.floor(elapsed / 3600);

        const minutes = Math.floor(
            (elapsed % 3600) / 60
        );

        const seconds = elapsed % 60;

        setText(
            "sessionTime",
            [hours, minutes, seconds]
                .map((value) =>
                    String(value).padStart(2, "0")
                )
                .join(":")
        );

        updateSessionStatistics();
    };

    update();

    sessionTimer = setInterval(update, 1000);
}

/* =========================================================
   SESSION STATISTICS
   ========================================================= */

function updateSessionStatistics() {
    const speeds = sessionTests
        .map((raw) =>
            safeNumber(
                normalizeHistoryItem(raw).download_mbps
            )
        )
        .filter((value) => value !== null);

    const pings = sessionTests
        .map((raw) =>
            safeNumber(
                normalizeHistoryItem(raw).ping
            )
        )
        .filter((value) => value !== null);

    const averageSpeed = speeds.length
        ? speeds.reduce((a, b) => a + b, 0) / speeds.length
        : null;

    const averagePing = pings.length
        ? pings.reduce((a, b) => a + b, 0) / pings.length
        : null;

    const peakSpeed = speeds.length
        ? Math.max(...speeds)
        : null;

    setText(
        "averageSpeed",
        averageSpeed === null
            ? "—"
            : `${averageSpeed.toFixed(2)} Mbps`
    );

    setText(
        "averagePing",
        averagePing === null
            ? "—"
            : `${averagePing.toFixed(2)} ms`
    );

    setText(
        "peakSpeed",
        peakSpeed === null
            ? "—"
            : `${peakSpeed.toFixed(2)} Mbps`
    );

    setText(
        "downtime",
        `${Math.floor(downtimeSeconds / 60)} min`
    );
}

/* =========================================================
   BACKEND HEALTH
   ========================================================= */

async function checkBackendHealth() {
    try {
        const response = await fetch(
            `${API_BASE}/health`,
            { cache: "no-store" }
        );

        if (!response.ok) return false;

        return true;

    } catch (error) {
        console.warn(
            "Backend health check failed:",
            error.message
        );

        return false;
    }
}

/* =========================================================
   PUBLIC API
   ========================================================= */

const smartConnectivity = {
    getCurrentNetworkData() {
        return {
            ...currentMetrics,
            location: currentLocation ? { ...currentLocation } : null,
            history: sessionTests
        };
    },

    checkBackendHealth,
    loadNetworkHistory,
    detectLocation,
    getLocationErrorMessage,
    initializeMap,
    retryMapLoading,
    applyCurrentLocationToMap,
    clearCurrentLocation,
    resolveLocationZoom,
    formatLocationAccuracy,
    checkBrowserCapabilities,
    checkStorageCapability,
    saveLocation,
    findBetterArea,
    startNetworkTest,
    exportHistoryToCSV,
    buildDiagnosticReportData,
    resolveReportSession,
    renderPrintableReport,
    syncPrintableReportFromSelection,
    selectHistoryRecordForReport,
    printDiagnosticReport,
    validateHistoryFilterValues,
    calculateConnectivityScore: sharedCalculateConnectivityScore,
    getConnectivityStatus,
    resolveConnectivityIndicator,
    resolveDashboardDisplayState,
    isDeviceOffline,
    clearLiveMetrics,
    updateDashboard,
    updateNetworkStatus,
    resolveNetworkType,
    detectNetworkType,
    normalizeForecastResponse,
    resolveForecastRiskMeta,
    formatForecastRange,
    loadConnectivityForecast,
    renderForecastSection
};

/* ─── Browser Exports ───────────────────────────────── */

if (typeof window !== "undefined") {
    window.smartConnectivity = smartConnectivity;

    window.calculateConnectivityScore =
        sharedCalculateConnectivityScore;

    window.buildDiagnosticJSON = buildDiagnosticJSON;
    window.exportDiagnosticToJSON = exportDiagnosticToJSON;
    window.buildDiagnosticReportData = buildDiagnosticReportData;
    window.resolveReportSession = resolveReportSession;
    window.renderPrintableReport = renderPrintableReport;
    window.syncPrintableReportFromSelection = syncPrintableReportFromSelection;
    window.selectHistoryRecordForReport = selectHistoryRecordForReport;
    window.printDiagnosticReport = printDiagnosticReport;
    window.getConnectivityStatus =
        getConnectivityStatus;

    window.resolveConnectivityIndicator =
        resolveConnectivityIndicator;

    window.resolveDashboardDisplayState =
        resolveDashboardDisplayState;

    window.isDeviceOffline =
        isDeviceOffline;

    window.updateDashboard =
        updateDashboard;

    window.exportHistoryToCSV =
        exportHistoryToCSV;

    window.loadNetworkHistory =
        loadNetworkHistory;

    window.applyHistoryMetricFilter =
        applyHistoryMetricFilter;

    window.normalizeHistoryItem =
        normalizeHistoryItem;

    window.renderHistoryRecords =
        renderHistoryRecords;

    window.METRIC_UNITS = METRIC_UNITS;

    window.resolveNetworkType =
        resolveNetworkType;

    window.detectNetworkType =
        detectNetworkType;

    window.loadConnectivityForecast =
        loadConnectivityForecast;
}

/* ─── Node.js Exports for Tests ─────────────────────── */

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        METRIC_UNITS,
        isValidMetricNumber,
        formatNumber,
        formatMetric,
        formatNetworkMetric,
        validateHistoryFilterValues,
        createDiagnosticProgressState,
        reduceDiagnosticProgress,
        formatDiagnosticProgress,
        buildNetworkQualityStreamUrl,
        buildNetworkQualityJsonUrl,
        fetchNetworkQualityJson,
        saveNetworkTest,
        requestNetworkQualityWithProgress,
        PROBE_RETRY_CONFIG,
        isRetryableProbeError,
        probeRetryDelayMs,
        runProbeWithRetries,
        runBackendDnsCheck,
        evaluateProfileResult,
        loadDiagnosticProfiles,
        selectDiagnosticProfile,
        getSelectedProfile,
        describeOutcome,
        calculateConnectivityScore: sharedCalculateConnectivityScore,
        getConnectivityStatus,
        resolveConnectivityIndicator,
        ..._metrics,
        ..._networkStatus,
        resolveDashboardDisplayState,
        isDeviceOffline,
        clearLiveMetrics,
        applyConnectivityStatusIndicator,
        applyThresholdQualityStatus,
        updateDashboard,
        updateNetworkStatus,
        handleConnectivityTransition,
        formatAnomalyMetric,
        renderAIAnomalyStatus,
        loadAIStatus,
        recalibrateAnomalyThreshold,
        loadNetworkHistory,
        historyFiltersActive,
        resolveHistoryEmptyState,
        setHistoryEmptyState,
        setHistoryLoadingState,
        setupButtons,
        normalizeHistoryItem,
        renderHistoryRecords,
        updateHistorySelectionControls,
        buildDiagnosticJSON,
        exportDiagnosticToJSON,
        buildDiagnosticReportData,
        resolveReportSession,
        renderPrintableReport,
        syncPrintableReportFromSelection,
        selectHistoryRecordForReport,
        printDiagnosticReport,
        applyHistoryMetricFilter,
        smartConnectivity,
        detectLocation,
        getLocationErrorMessage,
        resolveLocationZoom,
        formatLocationAccuracy,
        initializeMap,
        retryMapLoading,
        checkBrowserCapabilities,
        checkStorageCapability,
        resolveNetworkType,
        detectNetworkType,
        formatDnsStatus,
        normalizeForecastResponse,
        resolveForecastRiskMeta,
        formatForecastRange,
        loadConnectivityForecast,
        renderForecastSection,
        formatProtocolSummary,
        runNetworkProtocolTest,
        recordLiveBandwidthResult,
        getLiveBandwidthMetrics,
        applyBandwidthMetrics,
        hasNewMeasurements,
        runBackendNetworkQualityTest,
        normalizeNetworkInterfaces,
        resolveNetworkInterfaceSelection,
        loadNetworkInterfaces,
        buildNetworkQualityUrl,
        applyBackendMetrics,
        getCurrentMetrics: () => currentMetrics,
        getCurrentLocation: () => currentLocation
    };
}
/* =========================================================
   END OF SCRIPT
   ========================================================= */

