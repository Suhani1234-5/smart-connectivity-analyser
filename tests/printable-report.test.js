const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const css = fs.readFileSync(path.join(root, "css", "style.css"), "utf8");

const {
    buildDiagnosticReportData
} = require("../js/script.js");

function createStubElement(tagName = "div") {
    const classes = new Set();
    const attributes = {};
    const listeners = {};
    const children = [];

    const element = {
        tagName: String(tagName).toUpperCase(),
        textContent: "",
        value: "",
        hidden: false,
        checked: false,
        disabled: false,
        indeterminate: false,
        open: false,
        type: "",
        className: "",
        dateTime: "",
        scope: "",
        dataset: {},
        style: {},
        children,
        classList: {
            add: (...names) => names.forEach((n) => classes.add(n)),
            remove: (...names) => names.forEach((n) => classes.delete(n)),
            toggle: (name, force) => {
                if (force === undefined) {
                    if (classes.has(name)) classes.delete(name);
                    else classes.add(name);
                } else if (force) {
                    classes.add(name);
                } else {
                    classes.delete(name);
                }
            },
            contains: (name) => classes.has(name)
        },
        setAttribute(name, value) {
            attributes[name] = String(value);
        },
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(attributes, name)
                ? attributes[name]
                : null;
        },
        removeAttribute(name) {
            delete attributes[name];
        },
        addEventListener(type, handler) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(handler);
        },
        dispatchEvent(event = {}) {
            const payload = { target: element, currentTarget: element, ...event };
            (listeners[payload.type] || []).forEach((handler) => handler(payload));
        },
        appendChild(child) {
            children.push(child);
            return child;
        },
        append(...nodes) {
            nodes.forEach((node) => children.push(node));
        },
        replaceChildren(...nodes) {
            children.length = 0;
            nodes.forEach((node) => children.push(node));
        },
        closest() {
            return null;
        },
        querySelector() {
            return null;
        },
        focus() {}
    };

    return element;
}

function collectText(node) {
    if (!node) return "";
    const own = node.textContent || "";
    const childText = (node.children || []).map(collectText).join(" ");
    return `${own} ${childText}`.replace(/\s+/g, " ").trim();
}

function findElements(node, predicate, results = []) {
    if (!node) return results;
    if (predicate(node)) results.push(node);
    (node.children || []).forEach((child) => findElements(child, predicate, results));
    return results;
}

function createReportTestContext() {
    const printCalls = [];
    const windowListeners = {};

    const exportSummary = createStubElement("summary");
    const exportDropdown = createStubElement("details");
    exportDropdown.className = "export-dropdown";
    exportDropdown.open = true;
    exportDropdown.querySelector = (selector) =>
        selector === "summary" ? exportSummary : null;

    const printReportButton = createStubElement("button");
    printReportButton.closest = (selector) =>
        selector === ".export-dropdown" ? exportDropdown : null;

    const elements = {
        printableReport: createStubElement("section"),
        printReport: printReportButton,
        historyRecordsList: createStubElement("div"),
        selectAllHistoryRecords: createStubElement("input"),
        selectedHistoryCount: createStubElement("span"),
        deleteSelectedHistory: createStubElement("button"),
        toast: createStubElement("div"),
        "toast-message": createStubElement("span")
    };

    const document = {
        readyState: "loading",
        addEventListener() {},
        getElementById(id) {
            return elements[id] || null;
        },
        createElement(tag) {
            return createStubElement(tag);
        }
    };

    const windowObj = {
        print() {
            printCalls.push({
                reportText: collectText(elements.printableReport)
            });
        },
        addEventListener(type, handler) {
            if (!windowListeners[type]) windowListeners[type] = [];
            windowListeners[type].push(handler);
        },
        removeEventListener(type, handler) {
            if (!windowListeners[type]) return;
            windowListeners[type] = windowListeners[type].filter((h) => h !== handler);
        },
        dispatchEvent(type) {
            (windowListeners[type] || []).forEach((handler) => handler({ type }));
        }
    };

    const sandbox = {
        console,
        document,
        window: windowObj,
        setTimeout,
        clearTimeout,
        Math,
        Date,
        Set,
        Map
    };
    sandbox.globalThis = sandbox;

    const context = vm.createContext(sandbox);
    const scripts = [
        "../js/connectivity-score.js",
        "../js/metrics.js",
        "../js/network-status.js",
        "../js/alert-thresholds.js",
        "../js/script.js"
    ];

    for (const script of scripts) {
        const source = fs.readFileSync(path.join(__dirname, script), "utf8");
        vm.runInContext(source, context, { filename: script });
    }

    return {
        context,
        elements,
        printCalls,
        exportDropdown,
        windowObj
    };
}

describe("Printable Diagnostic Session Report", () => {
    describe("Report content and unavailable metric handling", () => {
        it("includes timestamp, metrics, diagnostic profile, score, and measurement method", () => {
            const report = buildDiagnosticReportData(
                {
                    download: 120.5,
                    upload: 42.3,
                    ping: 18,
                    jitter: 2.5,
                    packetLoss: 0,
                    packetLossMethod: "icmp",
                    score: 96,
                    networkType: "Wi-Fi",
                    profile: { id: "detailed", label: "Detailed Diagnosis" },
                    timestamp: "2026-12-09T05:00:00.000Z"
                },
                { generatedAt: "2026-12-09T05:10:00.000Z" }
            );

            assert.equal(report.timestamp, "2026-12-09T05:00:00.000Z");
            assert.match(report.timestampDisplay, /2026-12-09T05:00:00\.000Z/);
            assert.equal(report.diagnosticProfile, "Detailed Diagnosis");
            assert.equal(report.score, 96);
            assert.equal(report.scoreDisplay, "96 / 100");
            assert.equal(report.qualityStatus, "Excellent");
            assert.equal(report.networkType, "Wi-Fi");
            assert.equal(report.measurementMethod.method, "icmp");
            assert.match(report.measurementMethod.label, /ICMP ping/);
            assert.equal(report.resultStatus, "Complete");
            assert.equal(report.unavailableNote, "");

            const byKey = Object.fromEntries(report.metrics.map((m) => [m.key, m]));
            assert.equal(byKey.download.display, "120.5 Mbps");
            assert.equal(byKey.upload.display, "42.3 Mbps");
            assert.equal(byKey.ping.display, "18.0 ms");
            assert.equal(byKey.jitter.display, "2.5 ms");
            assert.equal(byKey.packetLoss.display, "0.0 %");
        });

        it("preserves null and invalid metrics as Unavailable without representing them as zero", () => {
            const report = buildDiagnosticReportData({
                download: 55.4,
                upload: null,
                ping: undefined,
                jitter: -3,
                packetLoss: null,
                packetLossMethod: "tcp",
                score: null,
                networkType: "",
                profile: null,
                timestamp: "2026-12-09T05:00:00.000Z"
            });

            assert.equal(report.score, null);
            assert.equal(report.scoreDisplay, "Unavailable");
            assert.equal(report.qualityStatus, "Unavailable");
            assert.equal(report.diagnosticProfile, "Unavailable");
            assert.equal(report.networkType, "Unavailable");
            assert.equal(report.measurementMethod.label, "Unavailable");
            assert.equal(report.resultStatus, "Partial");
            assert.match(report.unavailableNote, /not represented as 0/);

            const byKey = Object.fromEntries(report.metrics.map((m) => [m.key, m]));
            assert.equal(byKey.download.display, "55.4 Mbps");
            assert.equal(byKey.upload.available, false);
            assert.equal(byKey.upload.display, "Unavailable");
            assert.equal(byKey.ping.display, "Unavailable");
            assert.equal(byKey.jitter.display, "Unavailable");
            assert.equal(byKey.packetLoss.display, "Unavailable");
        });

        it("preserves measured zero values instead of marking them Unavailable", () => {
            const report = buildDiagnosticReportData({
                download: 0,
                upload: 0,
                ping: 0,
                jitter: 0,
                packetLoss: 0,
                packetLossMethod: "tcp",
                score: 0,
                networkType: "Ethernet",
                profile: "Standard Test",
                timestamp: "2026-12-09T05:00:00.000Z"
            });

            assert.equal(report.score, 0);
            assert.equal(report.scoreDisplay, "0 / 100");
            assert.equal(report.qualityStatus, "Poor");
            assert.equal(report.resultStatus, "Complete");
            assert.match(report.measurementMethod.label, /TCP connection failures/);

            const byKey = Object.fromEntries(report.metrics.map((m) => [m.key, m]));
            assert.equal(byKey.download.display, "0.0 Mbps");
            assert.equal(byKey.upload.display, "0.0 Mbps");
            assert.equal(byKey.ping.display, "0.0 ms");
            assert.equal(byKey.jitter.display, "0.0 ms");
            assert.equal(byKey.packetLoss.display, "0.0 %");
        });

        it("omits sensitive geolocation coordinates from rendered report text", () => {
            const { context, elements } = createReportTestContext();
            const report = context.buildDiagnosticReportData({
                download: 30,
                upload: 10,
                ping: 25,
                jitter: 3,
                packetLoss: 0,
                score: 82,
                networkType: "Wi-Fi",
                timestamp: "2026-12-09T05:00:00.000Z",
                latitude: 28.6139,
                longitude: 77.209
            });

            context.renderPrintableReport(report);
            const text = collectText(elements.printableReport);

            assert.equal(text.includes("28.6139"), false);
            assert.equal(text.includes("77.209"), false);
        });
    });

    describe("Session selection and print flow", () => {
        it("prints the latest completed diagnostic when no history item is selected", () => {
            const { context, elements, printCalls, exportDropdown } = createReportTestContext();
            context.setupButtons();

            vm.runInContext(`
                lastCompletedDiagnostic = {
                    download: 92.4,
                    upload: 31.2,
                    ping: 15,
                    jitter: 1.8,
                    packetLoss: 0,
                    packetLossMethod: "icmp",
                    score: 94,
                    networkType: "Wi-Fi",
                    profile: { id: "quick", label: "Quick Check" },
                    timestamp: "2026-12-09T06:00:00.000Z"
                };
            `, context);

            elements.printReport.dispatchEvent({ type: "click" });

            assert.equal(exportDropdown.open, false);
            assert.equal(printCalls.length, 1);

            const renderedText = printCalls[0].reportText;
            assert.match(renderedText, /Latest Diagnostic Session/);
            assert.match(renderedText, /2026-12-09T06:00:00\.000Z/);
            assert.match(renderedText, /Quick Check/);
            assert.match(renderedText, /94 \/ 100/);
            assert.match(renderedText, /92\.4 Mbps/);
            assert.match(renderedText, /Measured with ICMP ping/);
        });

        it("includes only the selected history session when one session is selected", () => {
            const { context, elements, printCalls } = createReportTestContext();
            context.setupButtons();

            vm.runInContext(`
                lastCompletedDiagnostic = {
                    download: 111.1,
                    upload: 44.4,
                    ping: 11,
                    jitter: 1.1,
                    packetLoss: 0,
                    score: 99,
                    networkType: "Ethernet",
                    timestamp: "2026-12-09T09:00:00.000Z"
                };
                sessionTests = [
                    {
                        id: 101,
                        timestamp: "2026-12-08T10:00:00.000Z",
                        download_mbps: 24.5,
                        upload_mbps: null,
                        ping: 42,
                        jitter: 4,
                        packet_loss: null,
                        connectivity_score: 68,
                        network_type: "Wi-Fi"
                    },
                    {
                        id: 102,
                        timestamp: "2026-12-08T12:00:00.000Z",
                        download_mbps: 77.7,
                        upload_mbps: 22.2,
                        ping: 19,
                        jitter: 2,
                        packet_loss: 0,
                        connectivity_score: 88,
                        network_type: "Ethernet"
                    }
                ];
                selectedHistoryIds.add(101);
            `, context);

            const printed = context.printDiagnosticReport();
            assert.equal(printed, true);
            assert.equal(printCalls.length, 1);

            const renderedText = collectText(elements.printableReport);
            assert.match(renderedText, /Selected Diagnostic Session \(#101\)/);
            assert.match(renderedText, /2026-12-08T10:00:00\.000Z/);
            assert.match(renderedText, /24\.5 Mbps/);
            assert.match(renderedText, /68 \/ 100/);
            assert.match(renderedText, /Unavailable/);

            // Neither the other history session nor the latest diagnostic is included.
            assert.equal(renderedText.includes("77.7 Mbps"), false);
            assert.equal(renderedText.includes("2026-12-08T12:00:00.000Z"), false);
            assert.equal(renderedText.includes("111.1 Mbps"), false);
            assert.equal(renderedText.includes("2026-12-09T09:00:00.000Z"), false);
        });

        it("renders a per-row Print report button and prints only that clicked session", () => {
            const { context, elements, printCalls } = createReportTestContext();
            context.setupButtons();

            vm.runInContext(`
                sessionTests = [
                    {
                        id: 201,
                        timestamp: "2026-12-07T08:00:00.000Z",
                        download_mbps: 15.0,
                        upload_mbps: 5.0,
                        ping: 55,
                        jitter: 8,
                        packet_loss: 1.5,
                        connectivity_score: 62,
                        network_type: "Mobile"
                    },
                    {
                        id: 202,
                        timestamp: "2026-12-07T09:00:00.000Z",
                        download_mbps: 85.0,
                        upload_mbps: 30.0,
                        ping: 14,
                        jitter: 2,
                        packet_loss: 0,
                        connectivity_score: 92,
                        network_type: "Wi-Fi"
                    }
                ];
            `, context);

            context.renderHistoryRecords();

            const rowButtons = findElements(
                elements.historyRecordsList,
                (el) => el.tagName === "BUTTON" && el.dataset.printHistoryId
            );
            assert.equal(rowButtons.length, 2);

            const targetButton = rowButtons.find(
                (btn) => btn.dataset.printHistoryId === "201"
            );
            assert.ok(targetButton);

            elements.historyRecordsList.dispatchEvent({
                type: "click",
                target: {
                    closest: (selector) =>
                        selector === "button[data-print-history-id]" ? targetButton : null
                }
            });

            assert.equal(printCalls.length, 1);
            const renderedText = printCalls[0].reportText;
            assert.match(renderedText, /Selected Diagnostic Session \(#201\)/);
            assert.match(renderedText, /15\.0 Mbps/);
            assert.equal(renderedText.includes("85.0 Mbps"), false);
        });

        it("blocks multi-session printing when multiple history checkboxes are checked", () => {
            const { context, elements, printCalls } = createReportTestContext();
            context.setupButtons();

            vm.runInContext(`
                sessionTests = [
                    { id: 1, timestamp: "2026-12-01T00:00:00.000Z", download_mbps: 10 },
                    { id: 2, timestamp: "2026-12-02T00:00:00.000Z", download_mbps: 20 }
                ];
                selectedHistoryIds.add(1);
                selectedHistoryIds.add(2);
            `, context);

            const printed = context.printDiagnosticReport();

            assert.equal(printed, false);
            assert.equal(printCalls.length, 0);
            assert.equal(
                elements["toast-message"].textContent,
                "Select only one diagnostic session to print."
            );
        });

        it("handles printing when no diagnostic session exists", () => {
            const { context, elements, printCalls } = createReportTestContext();

            const printed = context.printDiagnosticReport();

            assert.equal(printed, false);
            assert.equal(printCalls.length, 0);
            assert.equal(
                elements["toast-message"].textContent,
                "No diagnostic session available to print."
            );
        });

        it("syncs printable report on beforeprint and selection changes", () => {
            const { context, elements, windowObj } = createReportTestContext();
            context.setupButtons();

            vm.runInContext(`
                lastCompletedDiagnostic = {
                    download: 64.0,
                    upload: 16.0,
                    ping: 22,
                    jitter: 3,
                    packetLoss: 0,
                    score: 86,
                    networkType: "Wi-Fi",
                    timestamp: "2026-12-09T11:00:00.000Z"
                };
                sessionTests = [
                    {
                        id: 301,
                        timestamp: "2026-12-09T04:00:00.000Z",
                        download_mbps: 12.5,
                        upload_mbps: 4.5,
                        ping: 60,
                        jitter: 9,
                        packet_loss: 2.0,
                        connectivity_score: 54,
                        network_type: "Mobile"
                    }
                ];
            `, context);

            windowObj.dispatchEvent("beforeprint");
            assert.match(collectText(elements.printableReport), /64\.0 Mbps/);
            assert.equal(collectText(elements.printableReport).includes("12.5 Mbps"), false);

            context.selectHistoryRecordForReport(301);
            windowObj.dispatchEvent("beforeprint");
            assert.match(collectText(elements.printableReport), /Selected Diagnostic Session \(#301\)/);
            assert.match(collectText(elements.printableReport), /12\.5 Mbps/);
            assert.equal(collectText(elements.printableReport).includes("64.0 Mbps"), false);

            context.selectHistoryRecordForReport(null);
            windowObj.dispatchEvent("beforeprint");
            assert.match(collectText(elements.printableReport), /64\.0 Mbps/);
        });
    });

    describe("HTML controls and print CSS visibility", () => {
        it("includes a Print report action and dedicated printable report container in index.html", () => {
            assert.match(
                html,
                /<details class="export-dropdown">[\s\S]*?id="printReport"[^>]*>[\s\S]*?Print report[\s\S]*?<\/button>[\s\S]*?<\/details>/
            );
            assert.match(
                html,
                /<section id="printableReport" class="printable-report" aria-label="Printable diagnostic session report">/
            );
        });

        it("hides printable report outside print mode and hides controls/navigation with page-break rules in @media print", () => {
            // Outside @media print, .printable-report is hidden so normal dashboard appearance is unchanged.
            assert.match(css, /\.printable-report\s*\{\s*display:\s*none;\s*\}/);

            const printBlockMatch = css.match(/@media print\s*\{([\s\S]*)\}\s*$/);
            assert.ok(printBlockMatch, "Expected an @media print block in css/style.css");
            const printCss = printBlockMatch[1];

            // Controls, navigation, and dashboard cards are hidden in print mode.
            for (const selector of [
                ".skip-link",
                ".dashboard-header",
                "nav",
                "button",
                "select",
                "input",
                ".control-btn",
                ".export-dropdown",
                "#toast",
                ".dashboard-container"
            ]) {
                assert.ok(
                    printCss.includes(selector),
                    `Expected ${selector} to be hidden inside @media print`
                );
            }
            assert.match(printCss, /display:\s*none\s*!important;/);

            // Printable report is explicitly revealed in print mode.
            assert.match(
                printCss,
                /\.printable-report\s*\{[^}]*display:\s*block\s*!important;/s
            );

            // Page margin and page-break formatting rules exist.
            assert.match(printCss, /@page\s*\{[^}]*margin:/s);
            assert.match(printCss, /break-inside:\s*avoid;/);
            assert.match(printCss, /page-break-inside:\s*avoid;/);
            assert.match(printCss, /break-after:\s*avoid;/);
            assert.match(printCss, /page-break-after:\s*avoid;/);
        });
    });
});
