import assert from "node:assert/strict";
import test from "node:test";
import puppeteer from "@cloudflare/puppeteer";
import { fetchMatchResult, parseMatchVerification } from "../src/fetchLatestMatchResult.ts";

const currentPage = `
    <div class="tv-detail-name">#53 &middot; Leung, Ming Chun Jophy</div>
    <div class="tv-detail-meta">
        <span><b>Division:</b> Standard</span><span><b>Class:</b> G</span>
        <span><b>Factor:</b> Minor</span><span><b>Category:</b> Junior</span>
    </div>
    <table class="tv-table"><thead><tr><th>Stage</th><th>Time</th></tr></thead><tbody>
        <tr><td>STAGE 1</td><td>5.3367</td><td>42</td><td>7</td><td>2</td>
        <td>1</td><td>0</td><td>0</td><td>0</td><td>7.87</td></tr>
    </tbody></table>`;

test("parses the current verification page", () => {
    assert.deepEqual(parseMatchVerification(currentPage, 53), {
        name: "Leung, Ming Chun Jophy", div: "Standard", className: "G", cat: "Junior",
        rows: [{ stage: 1, factor: "5.3367", pts: "42", a: "7", c: "2", d: "1",
            mi: "0", ns: "0", pe: "0", time: "7.87" }],
    });
});

test("retains support for the legacy verification page", () => {
    const html = `<body><div><form><div class="row mt-6 p-2">
        <div class="col-4">53 Shooter</div>
        <div class="text-right">DIV: Standard CLASSE: G FATOR: Minor CAT: Junior</div>
        </div><table><tr><th>Stage</th></tr>
        <tr><td>Stage 2</td><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td>
        <td>6</td><td>7</td><td>8</td><td>ignored</td><td>9.5</td></tr></table></form></div></body>`;
    assert.deepEqual(parseMatchVerification(html, 53), {
        name: "Shooter", div: "Standard", className: "G", cat: "Junior",
        rows: [{ stage: 2, factor: "1", pts: "2", a: "3", c: "4", d: "5",
            mi: "6", ns: "7", pe: "8", time: "9.5" }],
    });
});

test("rejects mismatched and malformed current verification pages", () => {
    assert.throws(() => parseMatchVerification(currentPage, 54), /Invalid verification page/);
    assert.throws(() => parseMatchVerification(currentPage.replace("<th>Time</th>", "<th>Other</th>"), 53), /Invalid score table/);
    assert.throws(() => parseMatchVerification(currentPage.replace("<td>7.87</td>", ""), 53), /Invalid score row/);
    assert.throws(() => parseMatchVerification("<html></html>", 53), /Invalid verification page/);
});

test("stores the parsed current score when fetching a match", async (t) => {
    let url = "";
    let closed = false;
    t.mock.method(puppeteer, "launch", async () => ({
        async newPage() {
            return {
                async setRequestInterception() {}, on() {},
                async goto(value) { url = value; },
                async content() {
                    return new URL(url).searchParams.get("shooter") === "53" ? currentPage : "Shooter not found.";
                },
            };
        },
        async close() { closed = true; },
    }));
    t.mock.method(console, "log", () => {});
    const batches = [];
    const db = {
        prepare(query) {
            return {
                query,
                bind(...values) { return { query, values, async all() { return { results: [] }; } }; },
            };
        },
        async batch(statements) { batches.push(statements); },
    };
    // Skip IDs before the fixture so the scraper reaches it without encountering the stop condition.
    const originalPrepare = db.prepare;
    db.prepare = (query) => query.includes("SELECT DISTINCT shooter_id")
        ? { bind: () => ({ all: async () => ({ results: Array.from({ length: 52 }, (_, i) => ({ shooter_id: i + 1 })) }) }) }
        : originalPrepare(query);
    await fetchMatchResult(4, "https://hkg08.as.ipscess.org/portal?match=4", {}, db);
    assert.equal(closed, true);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1][0].values, ["Leung, Ming Chun Jophy", "Standard", "G", "Junior"]);
    assert.deepEqual(batches[1][2].values.slice(0, 12),
        ["Leung, Ming Chun Jophy", 53, 1, "5.3367", "42", "7", "2", "1", "0", "0", "0", "7.87"]);
});
