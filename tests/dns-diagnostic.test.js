const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
    formatDnsStatus,
    formatDnsComparison,
    renderDnsComparison,
    runDnsResolverComparison
} = require("../js/script.js");

test("shows a successful server DNS result and duration", () => {
    assert.equal(
        formatDnsStatus({ status: "ok", duration_ms: 12.3 }),
        "Server DNS: resolved in 12.3 ms."
    );
});

test("shows timeout without inventing a duration", () => {
    assert.equal(
        formatDnsStatus({
            status: "failed",
            failure_category: "timeout",
            duration_ms: null
        }),
        "Server DNS: lookup timed out."
    );
});

test("distinguishes DNS failure categories", () => {
    assert.equal(
        formatDnsStatus({
            status: "failed",
            failure_category: "not_found",
            duration_ms: 4
        }),
        "Server DNS: hostname not found in 4 ms."
    );
    assert.equal(
        formatDnsStatus({
            status: "failed",
            failure_category: "resolver_unavailable",
            duration_ms: 3
        }),
        "Server DNS: resolver unavailable in 3 ms."
    );
    assert.equal(
        formatDnsStatus({
            status: "failed",
            failure_category: "capacity_exhausted",
            duration_ms: null
        }),
        "Server DNS: diagnostic capacity reached."
    );
});

test("handles an unavailable API result", () => {
    assert.equal(
        formatDnsStatus(null),
        "Server DNS: status unavailable."
    );
});

test("formats DNS resolver comparison with explicit status, method, and unavailable failures", () => {
    const formatted = formatDnsComparison({
        note: "Results reflect server-side lookups to public resolvers and depend on your location and current network conditions.",
        resolvers: [
            {
                id: "cloudflare",
                resolver: "Cloudflare (1.1.1.1)",
                method: "udp",
                status: "ok",
                duration_ms: 0,
                failure_category: null
            },
            {
                id: "google",
                resolver: "Google Public DNS (8.8.8.8)",
                method: "udp",
                status: "failed",
                duration_ms: null,
                failure_category: "timeout"
            },
            {
                id: "quad9",
                resolver: "Quad9 (9.9.9.9)",
                method: "udp",
                status: "failed",
                duration_ms: 0, // must stay Unavailable because status is failed
                failure_category: "unreachable"
            }
        ]
    });

    assert.equal(formatted.ok, true);
    assert.match(formatted.summary, /Fastest: Cloudflare \(1\.1\.1\.1\) \(0\.0 ms\)/);
    assert.match(formatted.summary, /1\/3 succeeded/);
    assert.match(formatted.note, /location and current network conditions/);

    assert.equal(formatted.rows[0].method, "UDP");
    assert.equal(formatted.rows[0].statusText, "OK");
    assert.equal(formatted.rows[0].durationText, "0.0 ms");

    assert.equal(formatted.rows[1].statusText, "Failed (Timed out)");
    assert.equal(formatted.rows[1].durationText, "Unavailable");
    assert.equal(formatted.rows[1].durationMs, null);

    assert.equal(formatted.rows[2].statusText, "Failed (Unreachable)");
    assert.equal(formatted.rows[2].durationText, "Unavailable");
    assert.equal(formatted.rows[2].durationMs, null);
});

test("handles all-failed or unavailable DNS resolver comparison responses", () => {
    const allFailed = formatDnsComparison({
        resolvers: [
            { id: "cloudflare", resolver: "Cloudflare (1.1.1.1)", method: "udp", status: "failed", duration_ms: null, failure_category: "timeout" }
        ]
    });
    assert.match(allFailed.summary, /All 1 tested public resolvers failed or timed out/);

    const missing = formatDnsComparison(null);
    assert.equal(missing.ok, false);
    assert.match(missing.summary, /unavailable/i);
    assert.match(missing.note, /location and current network conditions/);
});

test("runDnsResolverComparison fetches /api/dns-check/compare and renders DOM rows", async () => {
    function stubElement() {
        const attributes = {};
        const children = [];
        return {
            textContent: "",
            hidden: false,
            dataset: {},
            className: "",
            children,
            setAttribute(name, val) { attributes[name] = String(val); },
            getAttribute(name) { return attributes[name] ?? null; },
            appendChild(node) { children.push(node); return node; },
            append(...nodes) { children.push(...nodes); },
            replaceChildren(...nodes) { children.length = 0; children.push(...nodes); }
        };
    }

    const elements = {
        compareDnsResolvers: stubElement(),
        dnsComparisonResult: stubElement(),
        dnsComparisonSummary: stubElement(),
        dnsComparisonList: stubElement(),
        dnsComparisonNote: stubElement()
    };
    elements.dnsComparisonResult.hidden = true;

    const originalDocument = global.document;
    global.document = {
        getElementById: (id) => elements[id] || null,
        createElement: () => stubElement()
    };

    let requestedUrl = null;
    try {
        await runDnsResolverComparison(async (url) => {
            requestedUrl = url;
            return {
                ok: true,
                json: async () => ({
                    note: "Results depend on location and network conditions.",
                    resolvers: [
                        {
                            id: "cloudflare",
                            resolver: "Cloudflare (1.1.1.1)",
                            method: "udp",
                            status: "ok",
                            duration_ms: 13.5,
                            failure_category: null
                        },
                        {
                            id: "google",
                            resolver: "Google Public DNS (8.8.8.8)",
                            method: "udp",
                            status: "failed",
                            duration_ms: null,
                            failure_category: "timeout"
                        }
                    ]
                })
            };
        });

        assert.match(requestedUrl, /\/api\/dns-check\/compare$/);
        assert.equal(elements.dnsComparisonResult.hidden, false);
        assert.equal(elements.compareDnsResolvers.getAttribute("aria-busy"), "false");
        assert.equal(elements.compareDnsResolvers.textContent, "Compare DNS resolvers");
        assert.match(elements.dnsComparisonSummary.textContent, /Cloudflare \(1\.1\.1\.1\) \(13\.5 ms\)/);
        assert.equal(elements.dnsComparisonList.children.length, 2);
        assert.match(elements.dnsComparisonNote.textContent, /location and network conditions/);

        const failedResult = await runDnsResolverComparison(async () => ({
            ok: false,
            status: 503
        }));
        assert.equal(failedResult, null);
        assert.match(elements.dnsComparisonSummary.textContent, /unavailable/i);
        assert.equal(elements.compareDnsResolvers.getAttribute("aria-busy"), "false");
    } finally {
        global.document = originalDocument;
    }
});

test("index.html exposes optional Compare DNS resolvers control without auto-running in standard profiles", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    assert.match(html, /id="compareDnsResolvers"/);
    assert.match(html, /id="dnsComparisonResult"/);
    assert.match(html, /Compare DNS resolvers/);
});
