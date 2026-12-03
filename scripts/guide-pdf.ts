// Print a built guide page to a PDF, with page numbers in the footer.
//
//   npm run build && npx astro preview --port 4329 --background
//   node scripts/guide-pdf.ts http://localhost:4329/guides/site-scanner-mcp/microsoft-365-copilot/ \
//     public/guides/site-scanner-mcp/microsoft-365-copilot.pdf
//   npx astro preview stop
//
// Node 24 or newer runs this TypeScript file directly. It runs Chrome headless with a throwaway
// profile, through the DevTools protocol, so it can set the footer. Set CHROME to the browser
// binary when it isn't the default macOS Chrome. Links to other site pages are rewritten to
// https://marketplace.evinced.com, so the PDF doesn't point at the local preview server. Links
// inside the page stay as PDF links. It stops, and writes nothing, when the page doesn't load
// (no server, a 404) or an image fails.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SITE = 'https://marketplace.evinced.com';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// The DevTools protocol answers and events this script reads.
type CdpResult = Record<string, unknown>;
interface CdpMessage {
	id?: number;
	method?: string;
	params?: CdpResult;
	result?: CdpResult;
	error?: { message: string; code: number };
}
interface PageFacts {
	status: number;
	images: number;
	broken: number;
	rewritten: number;
}
interface EvaluateResult {
	result: { value?: PageFacts };
	exceptionDetails?: { text: string; exception?: { description?: string } };
}

const [url, out] = process.argv.slice(2);
if (!url || !out) {
	console.error('usage: node scripts/guide-pdf.ts <page-url> <out.pdf>');
	process.exit(2);
}

// Reject when `promise` takes longer than `ms`, so a stuck page can't hang the script.
const within = <T>(ms: number, promise: Promise<T>, what: string): Promise<T> => {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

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
// Settles when Chrome is gone, or never started (a wrong CHROME path emits only 'error').
const exited = new Promise<void>((resolve) => {
	chrome.once('exit', () => resolve());
	chrome.once('error', () => resolve());
});

try {
	const wsUrl = await new Promise<string>((resolve, reject) => {
		let log = '';
		const timer = setTimeout(() => reject(new Error(`Chrome did not start:\n${log}`)), 20000);
		chrome.stderr.on('data', (chunk: Buffer) => {
			log += chunk.toString();
			const m = log.match(/DevTools listening on (ws:\/\/\S+)/);
			if (m) {
				clearTimeout(timer);
				resolve(m[1]);
			}
		});
		chrome.once('error', (err: Error) => {
			clearTimeout(timer);
			reject(new Error(`Could not start Chrome at ${CHROME} (set CHROME to its binary): ${err.message}`));
		});
		chrome.on('exit', (code: number | null) => reject(new Error(`Chrome exited with ${code}:\n${log}`)));
	});

	const ws = new WebSocket(wsUrl);
	await new Promise<void>((resolve, reject) => {
		ws.onopen = () => resolve();
		ws.onerror = () => reject(new Error(`Could not connect to Chrome at ${wsUrl}`));
	});
	let nextId = 0;
	const pending = new Map<number, { resolve: (r: CdpResult) => void; reject: (e: Error) => void }>();
	const waiters: { method: string; resolve: (p: CdpResult | undefined) => void }[] = [];
	ws.onmessage = (event: MessageEvent) => {
		const msg = JSON.parse(String(event.data)) as CdpMessage;
		const call = msg.id === undefined ? undefined : pending.get(msg.id);
		if (call && msg.id !== undefined) {
			pending.delete(msg.id);
			if (msg.error) call.reject(new Error(`${msg.error.message} (${msg.error.code})`));
			else call.resolve(msg.result ?? {});
		} else if (msg.method) {
			for (const w of waiters.filter((w) => w.method === msg.method)) {
				waiters.splice(waiters.indexOf(w), 1);
				w.resolve(msg.params);
			}
		}
	};
	// If Chrome goes away mid-run, fail each open call instead of waiting for it forever.
	ws.onclose = () => {
		for (const { reject } of pending.values()) reject(new Error('The DevTools connection to Chrome closed'));
		pending.clear();
	};
	const send = <T = CdpResult>(method: string, params: CdpResult = {}, sessionId?: string): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			const id = ++nextId;
			pending.set(id, { resolve: (r) => resolve(r as T), reject });
			ws.send(JSON.stringify({ id, method, params, sessionId }));
		});
	const once = (method: string) =>
		new Promise<CdpResult | undefined>((resolve) => waiters.push({ method, resolve }));

	const { targetId } = await send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
	const { sessionId } = await send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
	const page = <T = CdpResult>(method: string, params: CdpResult = {}) => send<T>(method, params, sessionId);

	await page('Page.enable');
	const loaded = once('Page.loadEventFired');
	// A failed navigation (no server) resolves with errorText and loads Chrome's error page.
	const nav = await page<{ errorText?: string }>('Page.navigate', { url });
	if (nav.errorText) throw new Error(`Could not open ${url}: ${nav.errorText}. Is the preview server running?`);
	await within(60000, loaded, 'Loading the page');

	// Load every image now (Astro marks them lazy), then point site links at the live site.
	const { result, exceptionDetails } = await within(
		60000,
		page<EvaluateResult>('Runtime.evaluate', {
			awaitPromise: true,
			returnByValue: true,
			expression: `(async () => {
				const status = performance.getEntriesByType('navigation')[0]?.responseStatus ?? 0;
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
				return { status, images: imgs.length, broken: imgs.filter((i) => !i.naturalWidth).length, rewritten };
			})()`,
		}),
		'Loading the images',
	);
	if (exceptionDetails) {
		throw new Error(`The page script failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
	}
	const facts = result.value;
	if (!facts) throw new Error('The page script returned nothing');
	if (facts.status >= 400) throw new Error(`${url} answered HTTP ${facts.status}`);
	if (facts.broken) throw new Error(`${facts.broken} of ${facts.images} images did not load`);

	const footer = `<div style="width:100%;margin:0 0.5in;display:flex;justify-content:space-between;
		font:8px 'Avenir Next',Avenir,'Segoe UI',sans-serif;color:#4b5563">
		<span>Evinced Marketplace · marketplace.evinced.com</span>
		<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
	const { data } = await page<{ data: string }>('Page.printToPDF', {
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
		// Tags for screen readers, and bookmarks from the headings: don't rely on Chrome's defaults.
		generateTaggedPDF: true,
		generateDocumentOutline: true,
	});
	writeFileSync(out, Buffer.from(data, 'base64'));
	console.log(`${out}: ${facts.images} images, ${facts.rewritten} links rewritten`);
	ws.close();
} finally {
	chrome.kill();
	// Chrome still writes to its profile while it shuts down: wait for it, then retry the removal.
	await within(10000, exited, 'Stopping Chrome').catch(() => chrome.kill('SIGKILL'));
	rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
