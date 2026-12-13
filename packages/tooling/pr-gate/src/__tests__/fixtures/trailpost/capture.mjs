// Fixture maintenance only. Tests read retained files and never launch a browser/process.
import { chromium } from 'playwright';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
const home = dirname(fileURLToPath(import.meta.url));
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
try {
    for (const [platform, width, height] of [
        ['browser', 1440, 900],
        ['mobile', 390, 844],
    ]) {
        const page = await browser.newPage({ viewport: { width, height } });
        for (const state of ['approved', 'faulty', 'corrected']) {
            const url = pathToFileURL(join(home, 'index.html'));
            if (state === 'faulty') url.search = 'faulty';
            await page.goto(url.href);
            await page.screenshot({ path: join(home, `${state}-${platform}.png`), fullPage: true });
        }
        await page.close();
    }
} finally {
    await browser.close();
}
