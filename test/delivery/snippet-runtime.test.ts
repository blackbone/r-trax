import { env } from "cloudflare:workers";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import routeSource from "../../worker/shared/route.js?raw";
import {
	handle,
	type SnippetConfig,
} from "../../worker/shared/snippet-runtime.js";
import runtimeSource from "../../worker/shared/snippet-runtime.js?raw";
import {
	type OriginCall,
	type OriginSpy,
	PASS_BODY,
	spyOrigin,
} from "../helpers/origin";

const ORIGIN = "https://web-origin.test";
const HOST = "snip.example.org";
const CACHE_PINNED = "public, max-age=31536000, immutable";

const CFG: SnippetConfig = {
	track: "snip",
	hostname: HOST,
	rule: {
		mount: "/app/",
		suffix: "",
		stripSuffix: true,
		indexFile: "index.html",
		pinned: "tagged",
	},
	origin: ORIGIN,
	storagePrefix: "snip/",
	pointerFile: "release",
	pointerTtlSeconds: 30,
};
const SUFFIX: SnippetConfig = {
	...CFG,
	track: "snip-json",
	rule: {
		mount: "/files/",
		suffix: ".json",
		stripSuffix: false,
		indexFile: null,
		pinned: "tagged",
	},
	storagePrefix: "sj/",
};
const NO_POINTER: SnippetConfig = { ...CFG, storagePrefix: "none/" };

const TEXT = "Hello, r-trax! 0123456789 abcdefghijklmn\n"; // 41 bytes

const bucket = () => env.R2_WEB;
let origin: OriginSpy;

function req(path: string, init?: RequestInit, host = HOST): Request {
	return new Request(`https://${host}${path}`, init);
}
function originCalls(calls: OriginCall[]) {
	return calls.filter((c) => c.kind === "origin");
}

beforeAll(async () => {
	const b = bucket();
	await b.put("snip/release", "v1\n");
	await b.put("snip/v1/index.html", "<h1>v1</h1>", {
		httpMetadata: { contentType: "text/html; charset=utf-8" },
	});
	await b.put("snip/v2/index.html", "<h1>v2</h1>", {
		httpMetadata: { contentType: "text/html; charset=utf-8" },
	});
	await b.put("snip/v1/text.txt", TEXT, {
		httpMetadata: { contentType: "text/plain", cacheControl: "max-age=999" },
	});
	await b.put("snip/v1/bin.dat", new Uint8Array([1, 2, 3]));
	await b.put("sj/release", "j1");
	await b.put("sj/j1/shop.json", '{"shop":1}', {
		httpMetadata: { contentType: "application/json" },
	});
});

beforeEach(() => {
	origin = spyOrigin(ORIGIN, bucket());
});

// Scenario 19 guarantees for one `handle` invocation.
function assertBudget() {
	const passes = origin.calls.filter((c) => c.kind === "pass").length;
	expect(origin.calls.length).toBeLessThanOrEqual(2);
	expect(passes).toBeLessThanOrEqual(1);
	if (passes === 1) expect(origin.calls.length).toBe(1);
}
/** Next invocation in the same test: check the previous one, then start a clean spy. */
function fresh() {
	assertBudget();
	vi.restoreAllMocks();
	origin = spyOrigin(ORIGIN, bucket());
}

// Asserted after every test of this file.
afterEach(() => {
	assertBudget();
	vi.restoreAllMocks();
});

describe("fetch sequence", () => {
	it("alias: pointer, then file, both to the origin with redirect manual and edge TTLs", async () => {
		const res = await handle(req("/app/?q=1"), CFG);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("<h1>v1</h1>");
		const [p, f] = originCalls(origin.calls);
		expect(origin.calls).toHaveLength(2);
		expect(p.url).toBe(`${ORIGIN}/snip/release`);
		expect(p.method).toBe("GET");
		expect(p.init.redirect).toBe("manual");
		expect(p.init.cf).toEqual({
			cacheEverything: true,
			cacheTtlByStatus: { "200-299": 30, "300-599": 0 },
		});
		expect(f.url).toBe(`${ORIGIN}/snip/v1/index.html`);
		expect(f.init.redirect).toBe("manual");
		expect(f.init.cf).toEqual({
			cacheEverything: true,
			cacheTtlByStatus: { "200-299": 86400, "300-599": 0 },
		});
	});

	it("pinned: one file fetch, the pointer is never read", async () => {
		const res = await handle(req("/app/~v/v2/"), NO_POINTER);
		expect(res.status).toBe(404); // NO_POINTER has no objects at all
		expect(origin.calls).toHaveLength(1);
		fresh();
		const res2 = await handle(req("/app/~v/v2/"), CFG);
		expect(await res2.text()).toBe("<h1>v2</h1>");
		expect(originCalls(origin.calls).map((c) => c.url)).toEqual([
			`${ORIGIN}/snip/v2/index.html`,
		]);
	});

	it("encodes the key in the origin URL", async () => {
		await bucket().put("snip/v1/my file (1)/Руководство.txt", "unicode");
		const res = await handle(
			req(
				"/app/my%20file%20(1)/%D0%A0%D1%83%D0%BA%D0%BE%D0%B2%D0%BE%D0%B4%D1%81%D1%82%D0%B2%D0%BE.txt",
			),
			CFG,
		);
		expect(await res.text()).toBe("unicode");
		expect(originCalls(origin.calls)[1].url).toBe(
			`${ORIGIN}/snip/v1/my%20file%20(1)/%D0%A0%D1%83%D0%BA%D0%BE%D0%B2%D0%BE%D0%B4%D1%81%D1%82%D0%B2%D0%BE.txt`,
		);
	});

	it.each([
		["other hostname", req("/app/", undefined, "other.example.org"), CFG],
		["outside the mount", req("/elsewhere/x"), CFG],
		["suffix mismatch", req("/files/shop.txt"), SUFFIX],
	])("not owned (%s): fetch(request) exactly once", async (_, request, cfg) => {
		const res = await handle(request, cfg);
		expect(await res.text()).toBe(PASS_BODY);
		expect(origin.calls).toEqual([{ kind: "pass", request }]);
		expect(origin.spy).toHaveBeenCalledTimes(1);
		expect(origin.spy.mock.calls[0][0]).toBe(request);
	});

	it("passes a non-GET request it does not own through unchanged", async () => {
		const request = req("/elsewhere/", { method: "POST", body: "x" });
		await handle(request, CFG);
		expect(origin.spy.mock.calls[0][0]).toBe(request);
	});

	it.each([
		["/app", 308],
		["/app/~v/v1", 308],
		["/app/%2Fx", 404],
		["/app/~v/bad!id/x", 404],
	])(
		"%s is decided from the URL with zero fetches (%i)",
		async (path, status) => {
			const res = await handle(req(path), CFG);
			expect(res.status).toBe(status);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(origin.calls).toHaveLength(0);
		},
	);

	it("keeps the query in a 308", async () => {
		const res = await handle(req("/app?x=1"), CFG);
		expect(res.headers.get("location")).toBe("/app/?x=1");
	});

	it.each(["POST", "PUT", "DELETE", "OPTIONS"])(
		"%s on a matched path → 405 with zero fetches",
		async (method) => {
			const res = await handle(req("/app/x.txt", { method }), CFG);
			expect(res.status).toBe(405);
			expect(res.headers.get("allow")).toBe("GET, HEAD");
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.text()).toBe("Method not allowed\n");
			expect(origin.calls).toHaveLength(0);
		},
	);

	it("HEAD: file fetched as HEAD, pointer as GET", async () => {
		const res = await handle(req("/app/text.txt", { method: "HEAD" }), CFG);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-length")).toBe("41");
		expect(res.body).toBeNull();
		expect(originCalls(origin.calls).map((c) => c.method)).toEqual([
			"GET",
			"HEAD",
		]);
	});
});

describe("request headers to the origin", () => {
	const secrets = {
		cookie: "a=b",
		authorization: "Bearer x",
		"cf-access-jwt-assertion": "jwt",
		"cf-access-client-id": "id",
		"cf-access-client-secret": "secret",
		origin: "https://evil.example",
		referer: "https://evil.example/",
		"user-agent": "ua",
		"x-rtrax-probe": "1",
	};

	it("forwards only the allow-list; the pointer fetch gets no headers", async () => {
		await handle(
			req("/app/text.txt?token=1", {
				headers: { ...secrets, range: "bytes=0-4", "if-none-match": '"x"' },
			}),
			CFG,
		);
		const [p, f] = originCalls(origin.calls);
		expect([...p.headers.keys()]).toEqual([]);
		expect([...f.headers.keys()].sort()).toEqual(["if-none-match", "range"]);
		expect(f.url).not.toContain("token");
		expect(p.url).not.toContain("token");
	});

	it("pinned forwards every conditional and range header", async () => {
		const date = new Date(Date.now() + 60_000).toUTCString();
		await handle(
			req("/app/~v/v1/text.txt", {
				headers: {
					...secrets,
					range: "bytes=0-4",
					"if-none-match": '"x"',
					"if-match": "*",
					"if-range": date,
					"if-modified-since": date,
					"if-unmodified-since": date,
				},
			}),
			CFG,
		);
		const [f] = originCalls(origin.calls);
		expect([...f.headers.keys()].sort()).toEqual([
			"if-match",
			"if-modified-since",
			"if-none-match",
			"if-range",
			"if-unmodified-since",
			"range",
		]);
	});

	it("alias drops date validators, and a date If-Range together with Range", async () => {
		const date = new Date().toUTCString();
		await handle(
			req("/app/text.txt", {
				headers: {
					range: "bytes=0-4",
					"if-range": date,
					"if-modified-since": date,
					"if-unmodified-since": date,
				},
			}),
			CFG,
		);
		expect([...originCalls(origin.calls)[1].headers.keys()]).toEqual([]);
	});

	it("alias keeps a strong-ETag If-Range with its Range", async () => {
		await handle(
			req("/app/text.txt", {
				headers: { range: "bytes=0-4", "if-range": '"abc"' },
			}),
			CFG,
		);
		expect([...originCalls(origin.calls)[1].headers.keys()].sort()).toEqual([
			"if-range",
			"range",
		]);
	});
});

describe("responses", () => {
	it("alias: allow-list only, no Last-Modified, no-cache", async () => {
		const res = await handle(req("/app/text.txt"), CFG);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(TEXT);
		expect([...res.headers.keys()].sort()).toEqual([
			"accept-ranges",
			"access-control-allow-origin",
			"cache-control",
			"content-length",
			"content-type",
			"etag",
		]);
		expect(res.headers.get("cache-control")).toBe("no-cache");
		expect(res.headers.get("content-type")).toBe("text/plain");
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("pinned: Last-Modified kept, immutable Cache-Control, stored Cache-Control dropped", async () => {
		const res = await handle(req("/app/~v/v1/text.txt"), CFG);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe(CACHE_PINNED);
		expect(res.headers.has("last-modified")).toBe(true);
		for (const h of ["set-cookie", "x-amz-meta-owner", "vary", "expires"])
			expect(res.headers.has(h)).toBe(false);
	});

	it("defaults Content-Type", async () => {
		const res = await handle(req("/app/bin.dat"), CFG);
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(
			new Uint8Array([1, 2, 3]),
		);
	});

	it("passes 206 through with Content-Range", async () => {
		const res = await handle(
			req("/app/text.txt", { headers: { range: "bytes=0-4" } }),
			CFG,
		);
		expect(res.status).toBe(206);
		expect(await res.text()).toBe("Hello");
		expect(res.headers.get("content-range")).toBe("bytes 0-4/41");
		expect(res.headers.get("cache-control")).toBe("no-cache");
	});

	it("passes 304 through with ETag and Cache-Control by kind", async () => {
		const etag = (await handle(req("/app/text.txt"), CFG)).headers.get("etag");
		fresh();
		const alias = await handle(
			req("/app/text.txt", { headers: { "if-none-match": `W/${etag}` } }),
			CFG,
		);
		expect(alias.status).toBe(304);
		expect(alias.body).toBeNull();
		expect(alias.headers.get("etag")).toBe(etag);
		expect(alias.headers.get("cache-control")).toBe("no-cache");
		expect(alias.headers.has("last-modified")).toBe(false);
		fresh();
		const pinned = await handle(
			req("/app/~v/v1/text.txt", { headers: { "if-none-match": etag ?? "" } }),
			CFG,
		);
		expect(pinned.status).toBe(304);
		expect(pinned.headers.get("cache-control")).toBe(CACHE_PINNED);
		expect(pinned.headers.has("last-modified")).toBe(true);
	});

	it("maps a failed If-Match to 412", async () => {
		const res = await handle(
			req("/app/~v/v1/text.txt", { headers: { "if-match": '"nope"' } }),
			CFG,
		);
		expect(res.status).toBe(412);
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	it("serves a stripped-suffix-free suffix track", async () => {
		const res = await handle(req("/files/shop.json"), SUFFIX);
		expect(await res.text()).toBe('{"shop":1}');
		expect(res.headers.get("content-type")).toBe("application/json");
	});
});

describe("errors", () => {
	it("origin 404 with an HTML page → text 404 no-store", async () => {
		const res = await handle(req("/app/missing.txt"), CFG);
		expect(res.status).toBe(404);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.has("set-cookie")).toBe(false);
		expect(await res.text()).toBe("Not found\n");
	});

	it("origin 416 → 416 with the origin's Content-Range", async () => {
		const res = await handle(
			req("/app/text.txt", { headers: { range: "bytes=100-200" } }),
			CFG,
		);
		expect(res.status).toBe(416);
		expect(res.headers.get("content-range")).toBe("bytes */41");
	});

	it.each([302, 403, 500])(
		"origin %i for the file → 503, redirect not followed",
		async (status) => {
			origin.override((url) =>
				url.endsWith("/release")
					? undefined
					: new Response("x", {
							status,
							headers: { location: "https://elsewhere.test/" },
						}),
			);
			const res = await handle(req("/app/text.txt"), CFG);
			expect(res.status).toBe(503);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(origin.calls).toHaveLength(2);
		},
	);

	it("missing pointer → 503 no-store after one fetch", async () => {
		const res = await handle(req("/app/"), NO_POINTER);
		expect(res.status).toBe(503);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.text()).toBe("Service unavailable\n");
		expect(origin.calls).toHaveLength(1);
	});

	it.each([
		["500", () => new Response("v1", { status: 500 })],
		["302", () => new Response("v1", { status: 302 })],
		["not a version", () => new Response("not a version")],
		["empty", () => new Response("")],
		["the pointer name", () => new Response("release")],
		["300 bytes", () => new Response("v".repeat(300))],
		[
			"oversized Content-Length",
			() => new Response("v1", { headers: { "content-length": "257" } }),
		],
	])("pointer %s → 503 after one fetch", async (_, answer) => {
		origin.override(() => answer());
		const res = await handle(req("/app/"), CFG);
		expect(res.status).toBe(503);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(origin.calls).toHaveLength(1);
	});

	it("fetch rejecting → 503", async () => {
		origin.override(() => {
			throw new TypeError("network down");
		});
		const res = await handle(req("/app/"), CFG);
		expect(res.status).toBe(503);
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	it("a pinned id equal to the pointer name → 404 with zero fetches", async () => {
		const res = await handle(req("/app/~v/release/x"), CFG);
		expect(res.status).toBe(404);
		expect(origin.calls).toHaveLength(0);
	});
});

describe("probe marker", () => {
	const probe = { "x-rtrax-probe": "1" };

	it.each([
		["200", "/app/", "GET", CFG, 200],
		["404 missing pinned version", "/app/~v/nope/", "GET", CFG, 404],
		["405", "/app/", "POST", CFG, 405],
		["503", "/app/", "GET", NO_POINTER, 503],
	])(
		"matched %s carries X-Rtrax-Track",
		async (_, path, method, cfg, status) => {
			const res = await handle(req(path, { method, headers: probe }), cfg);
			expect(res.status).toBe(status);
			expect(res.headers.get("x-rtrax-track")).toBe("snip");
			fresh();
			const plain = await handle(req(path, { method }), cfg);
			expect(plain.headers.has("x-rtrax-track")).toBe(false);
		},
	);

	it("pass-through responses never carry it", async () => {
		const res = await handle(req("/elsewhere/", { headers: probe }), CFG);
		expect(res.headers.has("x-rtrax-track")).toBe(false);
	});
});

describe("package budget", () => {
	it("route.js + snippet-runtime.js ≤ 16,000 bytes", () => {
		const size = new TextEncoder().encode(routeSource + runtimeSource).length;
		expect(size).toBeLessThanOrEqual(16_000);
		expect(runtimeSource).toContain('from "./route.js"');
		expect(runtimeSource.match(/^import /gm)).toHaveLength(1);
	});
});
