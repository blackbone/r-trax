// Snippet-mode request handler (design 01 §7). Runs inside a Cloudflare Snippet: no bindings, at most two
// subrequests, both to the bucket's public R2 custom domain. Imports only the sibling route.js.
import {
	byteLength,
	CACHE_ALIAS,
	CACHE_PINNED,
	decodePathname,
	encodeKey,
	errorResponse,
	isVersionId,
	KEY_MAX_BYTES,
	matchRoute,
	objectKey,
	POINTER_MAX_BYTES,
	parsePointer,
	pointerKey,
	redirectResponse,
} from "./route.js";

/** @typedef {import("./route.js").RouteRule} RouteRule */
/** @typedef {import("./route.js").RouteMatch} RouteMatch */
/** @typedef {{ track: string; hostname: string; rule: RouteRule; origin: string; storagePrefix: string; pointerFile: string; pointerTtlSeconds: number }} SnippetConfig */

const FILE_EDGE_TTL = 86400;
const FORWARD = [
	"range",
	"if-none-match",
	"if-match",
	"if-range",
	"if-modified-since",
	"if-unmodified-since",
];
const KEEP = new Set([
	"content-type",
	"content-length",
	"content-range",
	"content-encoding",
	"content-language",
	"content-disposition",
	"etag",
	"accept-ranges",
	"last-modified",
]);

/** Edge cache for successes only; errors expire at once. @param {number} ttl */
function edge(ttl) {
	return {
		cacheEverything: true,
		cacheTtlByStatus: { "200-299": ttl, "300-599": 0 },
	};
}

/** @param {SnippetConfig} cfg @returns {Promise<string | null>} */
async function readPointer(cfg) {
	const url = `${cfg.origin}/${encodeKey(pointerKey(cfg.storagePrefix, cfg.pointerFile))}`;
	const res = await fetch(url, {
		redirect: "manual",
		cf: edge(cfg.pointerTtlSeconds),
	});
	if (
		res.status !== 200 ||
		Number(res.headers.get("content-length")) > POINTER_MAX_BYTES
	) {
		await res.body?.cancel();
		return null;
	}
	return parsePointer(await res.text(), cfg.pointerFile);
}

/** Request headers sent to the origin: an allow-list on a fresh object. @param {Headers} h @param {boolean} alias */
function forward(h, alias) {
	const out = new Headers();
	for (const name of FORWARD) {
		const v = h.get(name);
		if (v !== null) out.set(name, v);
	}
	if (alias) {
		out.delete("if-modified-since");
		out.delete("if-unmodified-since");
		const ifRange = out.get("if-range");
		if (ifRange !== null && !ifRange.startsWith('"')) {
			out.delete("if-range");
			out.delete("range");
		}
	}
	return out;
}

/** @param {Request} request @param {URL} url @param {RouteMatch} m @param {SnippetConfig} cfg @returns {Promise<Response>} */
async function serve(request, url, m, cfg) {
	if (request.method !== "GET" && request.method !== "HEAD")
		return errorResponse(405, { allow: "GET, HEAD" });
	if (m.kind === "not_found") return errorResponse(404);
	if (m.kind === "redirect") return redirectResponse(m.location, url.search);
	const alias = m.kind === "alias";
	const version = alias ? await readPointer(cfg) : m.version;
	if (version === null) return errorResponse(503);
	const key = objectKey(cfg.storagePrefix, version, m.relPath);
	if (!isVersionId(version, cfg.pointerFile) || byteLength(key) > KEY_MAX_BYTES)
		return errorResponse(404);
	const res = await fetch(`${cfg.origin}/${encodeKey(key)}`, {
		method: request.method,
		headers: forward(request.headers, alias),
		redirect: "manual",
		cf: edge(FILE_EDGE_TTL),
	});
	const s = res.status;
	if (s !== 200 && s !== 206 && s !== 304) {
		await res.body?.cancel();
		if (s === 416)
			return errorResponse(416, {
				"content-range": res.headers.get("content-range") ?? "bytes */*",
			});
		return errorResponse(s === 404 || s === 412 ? s : 503);
	}
	const out = new Response(res.body, res);
	for (const name of [...out.headers.keys()])
		if (!KEEP.has(name)) out.headers.delete(name);
	if (alias) out.headers.delete("last-modified");
	if (s !== 304 && !out.headers.has("content-type"))
		out.headers.set("content-type", "application/octet-stream");
	out.headers.set("cache-control", alias ? CACHE_ALIAS : CACHE_PINNED);
	out.headers.set("access-control-allow-origin", "*");
	return out;
}

/** The snippet's fetch handler. A request the rule does not own goes on with `fetch(request)`, once. @param {Request} request @param {SnippetConfig} cfg @returns {Promise<Response>} */
export async function handle(request, cfg) {
	const url = new URL(request.url);
	const path =
		url.hostname === cfg.hostname ? decodePathname(url.pathname) : undefined;
	if (path === null) return errorResponse(404);
	const m = path === undefined ? null : matchRoute(cfg.rule, path);
	if (m === null) return fetch(request);
	let res;
	try {
		res = await serve(request, url, m, cfg);
	} catch {
		res = errorResponse(503);
	}
	if (request.headers.has("x-rtrax-probe"))
		res.headers.set("x-rtrax-track", cfg.track);
	return res;
}
