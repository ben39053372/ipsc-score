import puppeteer from '@cloudflare/puppeteer';
import * as cheerio from 'cheerio';

export const parseMatchVerification = (html: string, shooterId: number) => {
    const $ = cheerio.load(html);
    const currentName = $('.tv-detail-name').first().text().trim();
    const current = $('.tv-detail-name').length > 0;
    const legacyName = $('body > div > form > div.row.mt-6.p-2 > div.col-4').first().text().trim();
    const name = current
        ? currentName.replace(/^#\d+\s*[·-]\s*/, '').trim()
        : legacyName.replace(/^\d+\s+/, '').trim();
    if (!name || (current && Number(/^#(\d+)/.exec(currentName)?.[1]) !== shooterId)) {
        throw new Error(`Invalid verification page for shooter ${shooterId}`);
    }
    if (current && ($('.tv-table').length !== 1 || $('.tv-table thead th').last().text().trim() !== 'Time')) {
        throw new Error(`Invalid score table for shooter ${shooterId}`);
    }

    const info = $('body > div > form > div.row.mt-6.p-2 > .text-right').first().text();
    const metadata = new Map<string, string>();
    $('.tv-detail-meta span').each((_, element) => {
        const label = $(element).find('b').first().text().trim();
        metadata.set(label, $(element).text().slice(label.length).trim());
    });
    const rows = (current ? $('.tv-table tbody tr') : $('body > div > form > table tr').slice(1))
        .toArray().map((row) => {
            const cells = $(row).find('td');
            if (current && (cells.length !== 10 || !/\d+/.test($(cells[0]).text()))) {
                throw new Error(`Invalid score row for shooter ${shooterId}`);
            }
            return {
                stage: Number(/\d+/.exec($(cells[0]).text())?.[0]),
                factor: $(cells[1]).text().trim(),
                pts: $(cells[2]).text().trim(),
                a: $(cells[3]).text().trim(),
                c: $(cells[4]).text().trim(),
                d: $(cells[5]).text().trim(),
                mi: $(cells[6]).text().trim(),
                ns: $(cells[7]).text().trim(),
                pe: $(cells[8]).text().trim(),
                time: $(cells[current ? 9 : 10]).text().trim(),
            };
        }).filter((row): row is ResultRow => Number.isInteger(row.stage));

    return {
        name,
        div: current ? metadata.get('Division:') || null : /DIV:\s+(.*)CLASSE/.exec(info)?.[1].trim() || null,
        className: current ? metadata.get('Class:') || null : /CLASSE:\s+(.*)FATOR/.exec(info)?.[1].trim() || null,
        cat: current ? metadata.get('Category:') || null : /CAT:\s+(.*)/.exec(info)?.[1].trim() || null,
        rows,
    };
};

export const fetchMatchResult = async (matchId: number, matchUrl: string, BROWSER: BrowserRun, DB: D1Database): Promise<any> => {

    if (!Number.isInteger(matchId) || matchId <= 0) {
        throw new Error(`Invalid match ID: ${matchId}`);
    }

    const matchTableName = `match-${matchUrl}-${matchId}`;
    const resultTableName = `match-result-${matchUrl}-${matchId}`;

    await DB.batch([
        DB.prepare(`
            CREATE TABLE IF NOT EXISTS "${matchTableName}" (
                name TEXT PRIMARY KEY,
                div TEXT,
                class_name TEXT,
                cat TEXT
            )
        `),
        DB.prepare(`
            CREATE TABLE IF NOT EXISTS "${resultTableName}" (
                name TEXT NOT NULL,
                shooter_id INTEGER,
                stage INTEGER NOT NULL,
                factor TEXT,
                pts TEXT,
                a TEXT,
                c TEXT,
                d TEXT,
                mi TEXT,
                ns TEXT,
                pe TEXT,
                time TEXT,
                last_updated_at INTEGER,
                PRIMARY KEY (name, stage)
            )
        `),
    ]);

    const now = Math.floor(Date.now() / 1000);
    const recentShooters = await DB.prepare(`
        SELECT DISTINCT shooter_id
        FROM "${resultTableName}"
        WHERE shooter_id IS NOT NULL AND last_updated_at >= ?
    `).bind(now - 15 * 60).all<{ shooter_id: number }>();
    const recentShooterIds = new Set(recentShooters.results.map((row) => row.shooter_id));
    const browser = await puppeteer.launch(BROWSER);
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on("request", (req) => {
        if (req.resourceType() === "stylesheet" ||
            req.resourceType() === "font" ||
            req.resourceType() === "image" ||
            req.url().endsWith(".js") ||
            req.url().endsWith(".ico")) {
            req.abort();
        }
        else {
            req.continue();
        }
    });

    try {
        let retryCount = 0;
        for (let shooterId = 1; shooterId <= 400; shooterId++) {
            if (recentShooterIds.has(shooterId)) {
                console.log(`Shooter ${shooterId} was updated less than 15 minutes ago, skipping.`);
                continue;
            }
            const verifyUrl = new URL(String(matchUrl));
            // https://hkg.as.ipscess.org/portal/verify/40?shooter=40
            verifyUrl.pathname = verifyUrl.pathname.replace(/\/portal$/, `/portal/verify/${matchId}`);
            verifyUrl.search = new URLSearchParams({
                shooter: String(shooterId)
            }).toString();
            console.log(verifyUrl.href)
            await page.goto(verifyUrl.href, { waitUntil: "domcontentloaded" });
            const html = await page.content();
            if (html.includes("Shooter not found.")) {
                retryCount++;
                if (retryCount >= 5) {
                    console.log(`Shooter ${shooterId} not found, stopping after 5 consecutive not found.`);
                    break;
                }
                console.log(`Shooter ${shooterId} not found, retry count: ${retryCount}`);
                continue;
            } else {
                retryCount = 0;
            }

            const { name, div, className, cat, rows } = parseMatchVerification(html, shooterId);

            const existingRows = await DB.prepare(`
                SELECT stage, factor, pts, a, c, d, mi, ns, pe, time
                FROM "${resultTableName}"
                WHERE name = ?
                ORDER BY stage
            `).bind(name).all<ResultRow>();
            const resultDataChanged = JSON.stringify(rows) !== JSON.stringify(existingRows.results);
            if (!resultDataChanged) {
                await DB.prepare(`
                    UPDATE "${resultTableName}"
                    SET shooter_id = ?
                    WHERE name = ? AND (shooter_id IS NULL OR shooter_id != ?)
                `).bind(shooterId, name, shooterId).run();
                console.log(`Shooter ${shooterId} (${name}) data has not changed, skipping update.`);
                continue;
            }

            const statements = [
                DB.prepare(`
                    INSERT INTO "${matchTableName}" (name, div, class_name, cat)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT (name) DO UPDATE SET
                        div = excluded.div,
                        class_name = excluded.class_name,
                        cat = excluded.cat
                `).bind(name, div, className, cat),
                DB.prepare(`DELETE FROM "${resultTableName}" WHERE name = ?`).bind(name),
                ...rows.map((row) => DB.prepare(`
                    INSERT INTO "${resultTableName}" (
                        name, shooter_id, stage, factor, pts, a, c, d, mi, ns, pe, time, last_updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT (name, stage) DO UPDATE SET
                        shooter_id = excluded.shooter_id,
                        factor = excluded.factor,
                        pts = excluded.pts,
                        a = excluded.a,
                        c = excluded.c,
                        d = excluded.d,
                        mi = excluded.mi,
                        ns = excluded.ns,
                        pe = excluded.pe,
                        time = excluded.time,
                        last_updated_at = excluded.last_updated_at
                `).bind(
                    name,
                    shooterId,
                    Number(row.stage),
                    row.factor,
                    row.pts,
                    row.a,
                    row.c,
                    row.d,
                    row.mi,
                    row.ns,
                    row.pe,
                    row.time,
                    now,
                )),
            ];

            await DB.batch(statements);
            console.log(`Shooter ${shooterId} (${name}) data updated successfully.`);
        }
    } finally {
        await browser.close();
        console.log("Browser closed");
    }
}
