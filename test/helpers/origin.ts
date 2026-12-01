// The R2 public origin, answering the way a public R2 custom domain does (01 §7.6 "Observed on a real
// public R2 endpoint"), backed by an R2 binding. Two forms: a fetch spy that records every call of the
// snippet runtime (design 10 M05), and an msw handler for the origin check of the apply (M19).
import { http } from "msw";
import { type MockInstance, vi } from "vitest";
import { parseRange, precondition, resolveRange } from "../../worker/delivery";
import { network } from "./network";

export type OriginCall =
	| {
			kind: "origin";
			url: string;
			method: string;
			headers: Headers;
			init: RequestInit;
	  }
	| { kind: "pass"; request: Request };

/** Return a Response to replace the fake origin's answer for one call, or undefined to let it answer. */
export type Override = (
	url: string,
	init: RequestInit,
) => Response | Promise<Response> | undefined;

/** Body of a pass-through answer; marks responses that came from `fetch(request)`. */
export const PASS_BODY = "zone origin\n";

// Headers a real origin may add that must never reach the client.
const NOISE: Record<string, string> = {
	"set-cookie": "session=secret",
	"x-amz-meta-owner": "someone",
	"cf-cache-status": "MISS",
	vary: "Accept-Encoding",
	expires: "Thu, 01 Jan 2099 00:00:00 GMT",
};

function keyOf(url: URL): string {
	return url.pathname.slice(1).split("/").map(decodeURIComponent).join("/");
}

function ifRangeHolds(value: string | null, obj: R2Object): boolean {
	if (value === null) return true;
	if (value.startsWith('"')) return value === obj.httpEtag;
	const t = Date.parse(value);
	return (
		!Number.isNaN(t) && Math.floor(obj.uploaded.getTime() / 1000) * 1000 <= t
	);
}

/** A public R2 custom domain in front of `bucket`: GET/HEAD, preconditions, single ranges, HTML 404. */
export async function r2Origin(
	bucket: R2Bucket,
	url: URL,
	method: string,
	h: Headers,
): Promise<Response> {
	const key = keyOf(url);
	const meta = await bucket.head(key);
	if (meta === null)
		return new Response(
			method === "HEAD" ? null : "<!doctype html><h1>404 Not Found</h1>",
			{ status: 404, headers: { "content-type": "text/html", ...NOISE } },
		);
	const headers = new Headers({
		etag: meta.httpEtag,
		"last-modified": meta.uploaded.toUTCString(),
		"accept-ranges": "bytes",
		...NOISE,
	});
	const hm = meta.httpMetadata ?? {};
	if (hm.contentType) headers.set("content-type", hm.contentType);
	if (hm.contentEncoding) headers.set("content-encoding", hm.contentEncoding);
	if (hm.contentLanguage) headers.set("content-language", hm.contentLanguage);
	if (hm.contentDisposition)
		headers.set("content-disposition", hm.contentDisposition);
	if (hm.cacheControl) headers.set("cache-control", hm.cacheControl);

	const status = precondition(h, meta.httpEtag, meta.uploaded.getTime());
	if (status === 412)
		return new Response(null, { status: 412, headers: NOISE });
	if (status === 304) return new Response(null, { status: 304, headers });

	const spec =
		method === "HEAD" || !ifRangeHolds(h.get("if-range"), meta)
			? null
			: parseRange(h.get("range"));
	const range = spec && resolveRange(spec, meta.size);
	if (spec && range === null)
		return new Response(null, {
			status: 416,
			headers: { "content-range": `bytes */${meta.size}`, ...NOISE },
		});
	let code = 200;
	let length = meta.size;
	if (range) {
		code = 206;
		length = range.end - range.start + 1;
		headers.set(
			"content-range",
			`bytes ${range.start}-${range.end}/${meta.size}`,
		);
	}
	headers.set("content-length", String(length));
	if (method === "HEAD") return new Response(null, { status: code, headers });
	const obj = await bucket.get(
		key,
		range ? { range: { offset: range.start, length } } : undefined,
	);
	if (obj === null) return new Response(null, { status: 404 });
	return new Response(obj.body, { status: code, headers });
}

export type OriginSpy = {
	calls: OriginCall[];
	spy: MockInstance<typeof fetch>;
	/** Replace the next answers (one override for all calls until reset). */
	override(fn: Override | null): void;
};

/**
 * Spies on `globalThis.fetch`. Calls to `origin` are answered by `r2Origin(bucket, …)`; a call with a
 * `Request` argument is a pass-through (`fetch(request)`) and answers `PASS_BODY`; anything else throws.
 * Restore with `vi.restoreAllMocks()`.
 */
export function spyOrigin(origin: string, bucket: R2Bucket): OriginSpy {
	const calls: OriginCall[] = [];
	let custom: Override | null = null;
	const spy = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input, init = {}) => {
			if (input instanceof Request) {
				calls.push({ kind: "pass", request: input });
				return new Response(PASS_BODY, { status: 200 });
			}
			const url = new URL(String(input));
			const method = init.method ?? "GET";
			const headers = new Headers(init.headers);
			calls.push({ kind: "origin", url: url.href, method, headers, init });
			if (url.origin !== origin)
				throw new Error(`unexpected fetch to ${url.origin}`);
			const replaced = await custom?.(url.href, init);
			return replaced ?? r2Origin(bucket, url, method, headers);
		});
	return {
		calls,
		spy,
		override(fn) {
			custom = fn;
		},
	};
}

/** msw form: `origin` answers like `r2Origin(bucket, …)`; `override` replaces an answer when it returns one. */
export function serveOrigin(
	origin: string,
	bucket: R2Bucket,
	override?: (url: URL, method: string) => Response | undefined,
): { calls: string[] } {
	const calls: string[] = [];
	network.use(
		http.all(`${origin}/*`, ({ request }) => {
			const url = new URL(request.url);
			calls.push(`${request.method} ${url.pathname}`);
			return (
				override?.(url, request.method) ??
				r2Origin(bucket, url, request.method, request.headers)
			);
		}),
	);
	return { calls };
}
