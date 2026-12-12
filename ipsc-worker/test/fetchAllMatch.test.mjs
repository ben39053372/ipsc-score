import assert from "node:assert/strict";
import test from "node:test";
import puppeteer from "@cloudflare/puppeteer";
import { fetchAllMatch, parseMatches } from "../src/fetchAllMatch.ts";

test("parses current portal match cards and ignores other links", () => {
    const html = `
        <a class="tv-link-card" href="/portal?match=4">
            <div class="tv-link-title">2026 HKASA CHALLENGE</div>
            <div class="tv-link-desc">HKASA · 12/12/2026 · Nível II</div>
        </a>
        <a class="tv-link-card" href="/other">Other</a>
    `;
    assert.deepEqual(parseMatches(html, "https://hkg08.as.ipscess.org/portal"), [{
        href: "https://hkg08.as.ipscess.org/portal?match=4",
        matchId: 4,
        name: "2026 HKASA CHALLENGE",
        date: "12/12/2026",
        club: "HKASA",
        level: "Nível II",
    }]);
});

test("rejects malformed current match cards", () => {
    const html = `<a class="tv-link-card" href="/portal?match=4">
        <div class="tv-link-title">Match</div>
        <div class="tv-link-desc">Club · 31/02/2026 · Level I</div>
    </a>`;
    assert.throws(() => parseMatches(html, "https://hkg.as.ipscess.org/portal"), /Invalid match card/);
});

test("continues parsing the legacy match list", () => {
    const html = `<body><div><main>
        <a class="list-group-item list-group-item-action" href="/portal?match=45">
            <h5 class="mb-1">Match</h5><div><small>31/10/2026</small></div>
            <p class="mb-1">Club</p><small>Level II</small>
        </a>
    </main></div></body>`;
    assert.deepEqual(parseMatches(html, "https://hkg.as.ipscess.org/portal"), [{
        href: "https://hkg.as.ipscess.org/portal?match=45",
        matchId: 45,
        name: "Match",
        date: "31/10/2026",
        club: "Club",
        level: "Level II",
    }]);
});

test("reports empty portals before accessing D1 and closes the browser", async (t) => {
    let closed = false;
    t.mock.method(puppeteer, "launch", async () => ({
        async newPage() {
            return { async goto() {}, async content() { return "<html></html>"; } };
        },
        async close() { closed = true; },
    }));
    t.mock.method(console, "warn", () => {});
    await assert.rejects(fetchAllMatch({}, {}), /No matches found on any match portal/);
    assert.equal(closed, true);
});

test("saves parsed matches when another portal is empty", async (t) => {
    const card = `<a class="tv-link-card" href="/portal?match=4">
        <div class="tv-link-title">Match</div>
        <div class="tv-link-desc">Club · 12/12/2026 · Level II</div>
    </a>`;
    const pages = [card, "<html></html>", card];
    t.mock.method(puppeteer, "launch", async () => ({
        async newPage() {
            return { async goto() {}, async content() { return pages.shift(); } };
        },
        async close() {},
    }));
    t.mock.method(console, "warn", () => {});
    t.mock.method(console, "log", () => {});
    t.mock.method(globalThis, "fetch", async () => Response.json({
        success: true, errors: [], messages: [], result: { schedules: [] },
    }));

    let rows;
    const db = {
        prepare() {
            return {
                async run() {},
                bind(...values) { return values; },
            };
        },
        async batch(statements) { rows = statements; },
    };
    const token = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = "test-token";
    try {
        assert.equal(await fetchAllMatch({}, db), true);
    } finally {
        if (token === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
        else process.env.CLOUDFLARE_API_TOKEN = token;
    }
    assert.deepEqual(rows.map((row) => [row[0], row[1], row[6]]), [
        [4, "https://hkg.as.ipscess.org/portal?match=4", "2026-12-12T00:00:00.000Z"],
        [4, "https://hkg08.as.ipscess.org/portal?match=4", "2026-12-12T00:00:00.000Z"],
    ]);
});
