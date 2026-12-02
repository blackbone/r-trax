// Worker-mode public delivery (design 01 §5, §6). Reads only env.DB, ROUTE_CACHE_SECONDS and the bucket
// binding named by a live track config; never the admin configuration.

import { routeCacheSeconds } from "./env";
import {
	byteLength,
	CACHE_ALIAS,
	CACHE_PINNED,
	decodePathname,
	errorResponse,
	isVersionId,
	KEY_MAX_BYTES,
	matchRoute,
	objectKey,
	parsePointer,
	pointerKey,
	type RouteMatch,
	type RouteRule,
	redirectResponse,
	ruleOf,
	type TrackConfigLike,
} from "./shared/route.js";
import { isR2Bucket, readPointer } from "./storage";

export type LiveRoute = {
	trackId: string;
	binding: string;
	prefix: string;
	pointerFile: string;
	rule: RouteRule;
};
export type RangeSpec =
	| { start: number; end: number | null }
	| { suffix: number };

const logged = new Map<string, number>();
/** At most one line per event and track (or host) per 60 s per isolate. */
function logOnce(
	level: "warn" | "error",
	event: string,
	fields: Record<string, string>,
): void {
	const key = `${event}:${fields.trackId ?? fields.host}`;
	const now = Date.now();
	if (now - (logged.get(key) ?? Number.NEGATIVE_INFINITY) < 60_000) return;
	if (logged.size >= 1000) logged.clear();
	logged.set(key, now);
	console.log(
		JSON.stringify({
			ts: new Date(now).toISOString(),
			level,
			event,
			...fields,
		}),
	);
}

const routeCache = new Map<string, { at: number; routes: LiveRoute[] }>();

/** The Worker-mode routes of a hostname: the only place that knows where the route table comes from. */
export async function liveRoutes(
	env: Env,
	host: string,
	fresh = false,
): Promise<LiveRoute[]> {
	const ttl =
		routeCacheSeconds(
			(env as unknown as Record<string, unknown>).ROUTE_CACHE_SECONDS,
		) * 1000;
	const hit = routeCache.get(host);
	if (hit && !fresh && Date.now() - hit.at < ttl) return hit.routes;
	let rows: { id: string; live_config: string }[];
	try {
		rows = (
			await env.DB.prepare(
				"SELECT id, live_config FROM tracks WHERE live_hostname = ?1 AND live_mode = 'worker' AND live_config IS NOT NULL ORDER BY id",
			)
				.bind(host)
				.all<{ id: string; live_config: string }>()
		).results;
	} catch (e) {
		if (!hit) throw e;
		logOnce("warn", "delivery.error", { host, reason: "route_table_stale" });
		return hit.routes;
	}
	const routes = rows.map((r): LiveRoute => {
		const c = JSON.parse(r.live_config) as TrackConfigLike;
		return {
			trackId: r.id,
			binding: c.storage.binding,
			prefix: c.storage.prefix,
			pointerFile: c.storage.pointerFile,
			rule: ruleOf(c),
		};
	});
	if (ttl > 0) {
		if (routeCache.size >= 1000) routeCache.clear();
		routeCache.set(host, { at: Date.now(), routes });
	}
	return routes;
}

export async function handlePublic(
	request: Request,
	env: Env,
): Promise<Response> {
	const url = new URL(request.url);
	try {
		// A control request (03 §9.7) reads the committed route table and gets the track marker.
		const probe = request.headers.has("x-rtrax-probe");
		const routes = await liveRoutes(env, url.hostname, probe);
		const path = routes.length === 0 ? null : decodePathname(url.pathname);
		if (path !== null) {
			for (const route of routes) {
				const m = matchRoute(route.rule, path);
				if (m === null) continue;
				if (!probe) return await serveMatch(request, env, url, route, m);
				const res = await serveMatch(request, env, url, route, m).catch(() =>
					errorResponse(503),
				);
				const marked = new Response(res.body, res);
				marked.headers.set("x-rtrax-track", route.trackId);
				return marked;
			}
		}
		// Unknown hostname, undecodable path, or no track owns the path.
		return errorResponse(404);
	} catch (e) {
		logOnce("error", "delivery.error", {
			host: url.hostname,
			reason: e instanceof Error ? e.name : "unknown",
		});
		return errorResponse(503);
	}
}

async function serveMatch(
	request: Request,
	env: Env,
	url: URL,
	route: LiveRoute,
	m: RouteMatch,
): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD")
		return errorResponse(405, { allow: "GET, HEAD" });
	if (m.kind === "not_found") return errorResponse(404);
	if (m.kind === "redirect") return redirectResponse(m.location, url.search);
	const bucket = (env as unknown as Record<string, unknown>)[route.binding];
	if (!isR2Bucket(bucket)) {
		logOnce("error", "delivery.error", {
			trackId: route.trackId,
			reason: "binding_missing",
		});
		return errorResponse(503);
	}
	let version: string | null = m.kind === "pinned" ? m.version : null;
	if (version === null) {
		const ptr = await readPointer(
			bucket,
			pointerKey(route.prefix, route.pointerFile),
		);
		version = ptr && parsePointer(ptr.raw, route.pointerFile);
		if (version === null) {
			logOnce("warn", "delivery.pointer_invalid", {
				trackId: route.trackId,
				reason: ptr ? "invalid" : "missing",
			});
			return errorResponse(503);
		}
	} else if (!isVersionId(version, route.pointerFile)) {
		return errorResponse(404);
	}
	const key = objectKey(route.prefix, version, m.relPath);
	if (byteLength(key) > KEY_MAX_BYTES) return errorResponse(404);
	return serveObject(bucket, key, request, m.kind === "alias");
}

async function cancel(obj: R2Object): Promise<void> {
	if ("body" in obj) await (obj as R2ObjectBody).body.cancel();
}

function toR2(r: RangeSpec): R2Range {
	if ("suffix" in r) return { suffix: r.suffix };
	return r.end === null
		? { offset: r.start }
		: { offset: r.start, length: r.end - r.start + 1 };
}

async function serveObject(
	bucket: R2Bucket,
	key: string,
	request: Request,
	alias: boolean,
): Promise<Response> {
	const h = request.headers;
	const isHead = request.method === "HEAD";
	let range = isHead ? null : parseRange(h.get("range"));
	const ifRange = h.get("if-range");
	if (range && ifRange !== null && !ifRange.startsWith('"')) range = null;

	let obj: R2Object | null;
	if (isHead) {
		obj = await bucket.head(key);
	} else {
		try {
			obj = await bucket.get(key, range ? { range: toR2(range) } : undefined);
		} catch (e) {
			// R2 rejects unsatisfiable ranges by throwing.
			if (!range) throw e;
			const meta = await bucket.head(key);
			if (meta === null) return errorResponse(404);
			const r = resolveRange(range, meta.size);
			if (r === null)
				return errorResponse(416, { "content-range": `bytes */${meta.size}` });
			obj = await bucket.get(key, {
				range: { offset: r.start, length: r.end - r.start + 1 },
			});
		}
	}
	if (obj === null) return errorResponse(404);
	if (range && ifRange !== null && ifRange !== obj.httpEtag) {
		await cancel(obj);
		range = null;
		obj = await bucket.get(key);
		if (obj === null) return errorResponse(404);
	}

	const status = precondition(
		h,
		obj.httpEtag,
		alias ? null : obj.uploaded.getTime(),
	);
	const headers = new Headers({
		etag: obj.httpEtag,
		"cache-control": alias ? CACHE_ALIAS : CACHE_PINNED,
		"access-control-allow-origin": "*",
	});
	if (!alias) headers.set("last-modified", obj.uploaded.toUTCString());
	if (status === 412) {
		await cancel(obj);
		return errorResponse(412);
	}
	if (status === 304) {
		await cancel(obj);
		return new Response(null, { status: 304, headers });
	}

	// Explicit copy: a stored Cache-Control / Expires never reaches the client.
	const meta = obj.httpMetadata ?? {};
	headers.set("content-type", meta.contentType || "application/octet-stream");
	if (meta.contentEncoding)
		headers.set("content-encoding", meta.contentEncoding);
	if (meta.contentLanguage)
		headers.set("content-language", meta.contentLanguage);
	if (meta.contentDisposition)
		headers.set("content-disposition", meta.contentDisposition);
	headers.set("accept-ranges", "bytes");

	let code = 200;
	let length = obj.size;
	if (range) {
		const r = resolveRange(range, obj.size);
		if (r === null) {
			await cancel(obj);
			return errorResponse(416, { "content-range": `bytes */${obj.size}` });
		}
		code = 206;
		length = r.end - r.start + 1;
		headers.set("content-range", `bytes ${r.start}-${r.end}/${obj.size}`);
	}
	headers.set("content-length", String(length));
	const body = isHead ? null : (obj as R2ObjectBody).body;
	return new Response(body, { status: code, headers, encodeBody: "manual" });
}

function listed(value: string, etag: string, weak: boolean): boolean {
	if (value.trim() === "*") return true;
	return value.split(",").some((t) => {
		const tag = t.trim();
		return tag === etag || (weak && tag === `W/${etag}`);
	});
}
/** true/false = comparison result; null = header absent, unparsable, or date validators disabled. */
function since(
	value: string | null,
	lastModified: number | null,
): boolean | null {
	if (value === null || lastModified === null) return null;
	const t = Date.parse(value);
	return Number.isNaN(t) ? null : Math.floor(lastModified / 1000) * 1000 <= t;
}
/** RFC 9110 §13.2.2 for GET/HEAD. lastModified null disables date validators (alias links). */
export function precondition(
	h: Headers,
	etag: string,
	lastModified: number | null,
): 200 | 304 | 412 {
	const im = h.get("if-match");
	if (im !== null) {
		if (!listed(im, etag, false)) return 412;
	} else if (since(h.get("if-unmodified-since"), lastModified) === false)
		return 412;
	const inm = h.get("if-none-match");
	if (inm !== null) return listed(inm, etag, true) ? 304 : 200;
	return since(h.get("if-modified-since"), lastModified) === true ? 304 : 200;
}

/** null = no usable single range → full 200. */
export function parseRange(header: string | null): RangeSpec | null {
	const m =
		header === null
			? null
			: /^bytes=(\d{0,15})-(\d{0,15})$/i.exec(header.trim());
	if (m === null || (m[1] === "" && m[2] === "")) return null;
	if (m[1] === "") return { suffix: Number(m[2]) };
	const start = Number(m[1]);
	const end = m[2] === "" ? null : Number(m[2]);
	return end !== null && end < start ? null : { start, end };
}

/** null = unsatisfiable → 416. */
export function resolveRange(
	r: RangeSpec,
	size: number,
): { start: number; end: number } | null {
	if ("suffix" in r)
		return r.suffix === 0 || size === 0
			? null
			: { start: Math.max(0, size - r.suffix), end: size - 1 };
	return r.start >= size
		? null
		: { start: r.start, end: Math.min(r.end ?? size - 1, size - 1) };
}
