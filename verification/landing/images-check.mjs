import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { launchBrowser } from "../browser.cjs";

const origin = process.env.YAFFW_LANDING_ORIGIN || "http://127.0.0.1:4174";
const output = resolve("tmp/landing-images");
const originalBytes = (await stat("landing/src/assets/workbench-dark.jpg"))
	.size;
const widths = [480, 640, 800, 1200, 1400, 1600];
const browser = await launchBrowser();
const results = [];

async function imageInfo(image) {
	return image.evaluate((element) => ({
		url: element.currentSrc,
		width: element.getBoundingClientRect().width,
		height: element.getBoundingClientRect().height,
		intrinsicWidth: element.getAttribute("width"),
		intrinsicHeight: element.getAttribute("height"),
		loading: element.loading,
		priority: element.fetchPriority,
		alt: element.alt,
	}));
}

try {
	await mkdir(output, { recursive: true });
	console.log(`Browser ${browser.version()}; built landing ${origin}`);
	for (const [width, density] of [
		[390, 1],
		[390, 2],
		[768, 1],
		[1440, 1],
	]) {
		const context = await browser.newContext({
			viewport: { width, height: 1000 },
			deviceScaleFactor: density,
			reducedMotion: "reduce",
		});
		try {
			await context.route("https://fonts.**/*", (route) => route.abort());
			const page = await context.newPage();
			const requests = [];
			const responses = new Map();
			page.on("request", (request) => {
				if (
					request.resourceType() === "image" &&
					request.url().includes("workbench")
				)
					requests.push(request.url());
			});
			page.on("response", (response) => {
				if (
					response.request().resourceType() === "image" &&
					response.url().includes("workbench")
				)
					responses.set(response.url(), response);
			});
			await page.goto(origin);
			const hero = page.locator('.hero__shot [data-hero-shot="dark"] img');
			await hero.evaluate((element) => element.decode());
			const before = await imageInfo(hero);
			assert.equal(before.loading, "eager");
			assert.equal(before.priority, "high");
			assert.match(
				before.alt,
				/video preview.*output settings.*selection timeline/i,
			);
			assert.equal(before.intrinsicWidth, "1600");
			assert.equal(before.intrinsicHeight, "900");
			assert.ok(Math.abs(before.width / before.height - 1600 / 900) < 0.01);
			const picture = hero.locator("..");
			for (const type of ["image/avif", "image/webp"]) {
				const source = picture.locator(`source[type="${type}"]`);
				assert.deepEqual(
					(await source.getAttribute("srcset"))
						.split(",")
						.map((candidate) =>
							Number(candidate.trim().split(/\s+/)[1].slice(0, -1)),
						),
					widths,
				);
				assert.ok(await source.getAttribute("sizes"));
			}
			assert.match(await hero.getAttribute("src"), /\.jpg$/);
			assert.equal(
				(await hero.getAttribute("srcset")).split(",").length,
				widths.length,
			);
			const selected = (
				await picture
					.locator('source[type="image/avif"]')
					.getAttribute("srcset")
			)
				.split(",")
				.map((candidate) => candidate.trim().split(/\s+/))
				.find(([url]) => new URL(url, origin).href === before.url);
			assert.ok(selected, "Chromium must select a generated AVIF candidate");
			const selectedWidth = Number(selected[1].slice(0, -1));
			assert.ok(selectedWidth >= before.width * density - 1);
			assert.ok(selectedWidth <= before.width * density * 1.5);
			const response = responses.get(before.url);
			assert.ok(response);
			assert.equal(response.status(), 200);
			const bytes = (await response.body()).length;
			assert.ok(
				bytes < originalBytes * 0.8,
				"Selected image must materially reduce the original payload",
			);
			assert.equal(
				requests.filter((url) => url === before.url).length,
				1,
				"The eager hero candidate transfers once",
			);
			const detail = page.locator(".selection-detail img");
			assert.equal(await detail.getAttribute("loading"), "lazy");
			assert.match(
				await detail.getAttribute("alt"),
				/Selection timeline.*waveform/,
			);
			for (const panel of await page.locator(".feature__media img").all()) {
				assert.equal(await panel.getAttribute("loading"), "lazy");
				assert.ok((await panel.getAttribute("alt")).length > 30);
			}

			await page
				.locator(".hero__shot")
				.screenshot({ path: resolve(output, `${width}-${density}x-hero.png`) });
			await page.locator(".selection-detail").scrollIntoViewIfNeeded();
			await detail.evaluate((element) => element.decode());
			const after = await imageInfo(detail);
			assert.equal(after.intrinsicWidth, "1600");
			assert.equal(after.intrinsicHeight, "900");
			const crop = await page.locator(".selection-detail").boundingBox();
			assert.ok(
				after.height > crop.height,
				"The detail intentionally clips the full editor image",
			);
			assert.ok(after.width >= crop.width);
			assert.equal(requests.filter((url) => url === before.url).length, 1);
			if (after.url === before.url)
				assert.equal(
					requests.filter((url) => url === after.url).length,
					1,
					"Matching candidates reuse the resource",
				);
			await page.locator(".selection-detail").screenshot({
				path: resolve(output, `${width}-${density}x-selection.png`),
			});

			// Verify progressively enhanced Dark / Light hero appearance toggle.
			const lightButton = page.locator('[data-hero-theme="light"]');
			assert.ok(await lightButton.isVisible(), "Light toggle must be visible");
			await lightButton.click();
			const lightHero = page.locator(
				'.hero__shot [data-hero-shot="light"] img',
			);
			await lightHero.evaluate((element) => element.decode());
			assert.equal(await lightButton.getAttribute("aria-pressed"), "true");
			assert.equal(await hero.isVisible(), false);
			assert.equal(await lightHero.isVisible(), true);
			await page.locator('[data-hero-theme="dark"]').click();
			assert.equal(await hero.isVisible(), true);

			const canonical = page.locator('head link[rel="canonical"]');
			const metadata = page.locator('meta[property="og:image"]');
			if (await canonical.count()) {
				const url = new URL(await metadata.getAttribute("content"));
				assert.equal(
					url.origin,
					new URL(await canonical.getAttribute("href")).origin,
				);
				assert.equal(
					(
						await context.request.head(new URL(url.pathname, origin).href)
					).status(),
					200,
				);
			} else {
				assert.equal(
					await metadata.count(),
					0,
					"Unconfigured previews omit production sharing identity",
				);
			}

			results.push({
				width,
				density,
				selectedWidth,
				bytes,
				originalBytes,
				hero: before,
				detail: after,
				requests,
			});
			console.log(
				`PASS ${width}px ${density}x: ${selectedWidth}w, ${bytes} bytes; lazy detail and reuse`,
			);
		} finally {
			await context.close();
		}
	}
	const delayed = await browser.newContext({
		viewport: { width: 390, height: 1000 },
		reducedMotion: "reduce",
	});
	const gate = Promise.withResolvers();
	try {
		await delayed.route("https://fonts.**/*", (route) => route.abort());
		await delayed.route("**/workbench-dark.*", async (route) => {
			await gate.promise;
			await route.continue();
		});
		const page = await delayed.newPage();
		await page.goto(origin, { waitUntil: "domcontentloaded" });
		const hero = page.locator('.hero__shot [data-hero-shot="dark"] img');
		const reserved = await hero.boundingBox();
		assert.ok(
			reserved.height > 150,
			"The unloaded hero must reserve its space",
		);
		gate.resolve();
		await hero.evaluate((element) => element.decode());
		const loaded = await hero.boundingBox();
		assert.ok(Math.abs(loaded.height - reserved.height) < 1);
		assert.ok(Math.abs(loaded.width - reserved.width) < 1);
		console.log(
			"PASS delayed hero: intrinsic dimensions reserve the final layout",
		);
	} finally {
		gate.resolve();
		await delayed.close();
	}
	await writeFile(
		resolve(output, "report.json"),
		JSON.stringify(results, null, 2),
	);
} finally {
	await browser.close();
}
