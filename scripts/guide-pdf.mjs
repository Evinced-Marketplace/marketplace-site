#!/usr/bin/env node
// Print a built guide page to a PDF, with page numbers in the footer.
//
//   npm run build && npx astro preview --port 4329 &
//   node scripts/guide-pdf.mjs http://localhost:4329/guides/site-scanner-mcp/microsoft-365-copilot/ \
//     public/guides/site-scanner-mcp/microsoft-365-copilot.pdf
//
// It runs Chrome headless with a throwaway profile, through the DevTools protocol, so it can
// set the footer. Set CHROME to the browser binary when it isn't the default macOS Chrome.
// Links to other site pages are rewritten to https://marketplace.evinced.com, so the PDF
// doesn't point at the local preview server. Links inside the page stay as PDF links.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SITE = 'https://marketplace.evinced.com';
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const [url, out] = process.argv.slice(2);
if (!url || !out) {
	console.error('usage: node scripts/guide-pdf.mjs <page-url> <out.pdf>');
	process.exit(2);
}

const profile = mkdtempSync(join(tmpdir(), 'guide-pdf-'));
const chrome = spawn(CHROME, [
	'--headless=new',
	'--disable-gpu',
	'--no-first-run',
	'--no-default-browser-check',
	'--remote-debugging-port=0',
	`--user-data-dir=${profile}`,
	'about:blank',
]);

try {
	const wsUrl = await new Promise((resolve, reject) => {
		let log = '';
		const timer = setTimeout(() => reject(new Error(`Chrome did not start:\n${log}`)), 20000);
		chrome.stderr.on('data', (chunk) => {
			log += chunk;
			const m = log.match(/DevTools listening on (ws:\/\/\S+)/);
			if (m) {
				clearTimeout(timer);
				resolve(m[1]);
			}
		});
		chrome.on('exit', (code) => reject(new Error(`Chrome exited with ${code}:\n${log}`)));
	});

	const ws = new WebSocket(wsUrl);
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = reject;
	});
	let nextId = 0;
	const pending = new Map();
	const waiters = [];
	ws.onmessage = (event) => {
		const msg = JSON.parse(event.data);
		if (msg.id !== undefined && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
			else resolve(msg.result);
		} else if (msg.method) {
			for (const w of waiters.filter((w) => w.method === msg.method)) {
				waiters.splice(waiters.indexOf(w), 1);
				w.resolve(msg.params);
			}
		}
	};
	const send = (method, params = {}, sessionId) =>
		new Promise((resolve, reject) => {
			const id = ++nextId;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
	const once = (method) => new Promise((resolve) => waiters.push({ method, resolve }));

	const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
	const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
	const page = (method, params) => send(method, params, sessionId);

	await page('Page.enable');
	const loaded = once('Page.loadEventFired');
	await page('Page.navigate', { url });
	await loaded;

	// Load every image now (Astro marks them lazy), then point site links at the live site.
	const { result } = await page('Runtime.evaluate', {
		awaitPromise: true,
		returnByValue: true,
		expression: `(async () => {
			const imgs = [...document.images];
			imgs.forEach((img) => { img.loading = 'eager'; });
			await Promise.all(imgs.map((img) => img.decode().catch(() => {})));
			const here = location.origin + location.pathname;
			let rewritten = 0;
			for (const a of document.querySelectorAll('a[href]')) {
				if (!a.href.startsWith(location.origin)) continue;
				if (a.href.split('#')[0] === here && a.hash) continue;
				a.href = ${JSON.stringify(SITE)} + a.href.slice(location.origin.length);
				rewritten++;
			}
			return { images: imgs.length, broken: imgs.filter((i) => !i.naturalWidth).length, rewritten };
		})()`,
	});
	if (result.value.broken) throw new Error(`${result.value.broken} of ${result.value.images} images did not load`);

	const footer = `<div style="width:100%;margin:0 0.5in;display:flex;justify-content:space-between;
		font:8px 'Avenir Next',Avenir,'Segoe UI',sans-serif;color:#4b5563">
		<span>Evinced Marketplace · marketplace.evinced.com</span>
		<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
	const { data } = await page('Page.printToPDF', {
		printBackground: true,
		displayHeaderFooter: true,
		headerTemplate: '<span></span>',
		footerTemplate: footer,
		paperWidth: 8.5,
		paperHeight: 11,
		marginTop: 0.45,
		marginBottom: 0.6,
		marginLeft: 0.5,
		marginRight: 0.5,
	});
	writeFileSync(out, Buffer.from(data, 'base64'));
	console.log(`${out}: ${result.value.images} images, ${result.value.rewritten} links rewritten`);
	ws.close();
} finally {
	chrome.kill();
	rmSync(profile, { recursive: true, force: true });
}
