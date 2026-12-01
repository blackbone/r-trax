import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { handlePublic } from "../../worker/delivery";

type Track = {
	id: string;
	host: string;
	mount?: string;
	suffix?: string;
	stripSuffix?: boolean;
	binding?: string;
	prefix: string;
	pointerFile?: string;
	indexFile?: string | null;
	pinned?: "tagged" | "numeric";
};

function trackConfig(t: Track) {
	return JSON.stringify({
		storage: {
			binding: t.binding ?? "R2_WEB",
			prefix: t.prefix,
			pointerFile: t.pointerFile ?? "release",
		},
		route: {
			zoneId: "zone",
			hostname: t.host,
			mount: t.mount ?? "/",
			suffix: t.suffix ?? "",
			stripSuffix: t.stripSuffix ?? true,
		},
		delivery: {
			mode: "worker",
			pointerTtlSeconds: 60,
			indexFile: t.indexFile === undefined ? "index.html" : t.indexFile,
			pinnedPaths: t.pinned ?? "tagged",
		},
		enabled: true,
	});
}

/** A track whose applied (live) state is Worker mode with the given config. */
async function insertTrack(t: Track): Promise<void> {
	const config = trackConfig(t);
	await env.DB.prepare(
		`INSERT INTO tracks (id, short_id, name, binding, bucket_identity, storage_prefix, pointer_file, zone_id,
			hostname, mount, suffix, mode, config, applied_revision, live_config, live_zone_id, live_hostname,
			live_mount, live_suffix, live_mode, created_by_type, created_by_id, created_at, updated_at)
		VALUES (?1, ?1, ?1, ?2, ?3, ?4, ?5, 'zone', ?6, ?7, ?8, 'worker', ?9, 1, ?9, 'zone', ?6, ?7, ?8, 'worker',
			'system', 'test', 0, 0)`,
	)
		.bind(
			t.id,
			t.binding ?? "R2_WEB",
			`acct/default/${t.binding ?? "R2_WEB"}`,
			t.prefix,
			t.pointerFile ?? "release",
			t.host,
			t.mount ?? "/",
			t.suffix ?? "",
			config,
		)
		.run();
}

const bucket = (name = "R2_WEB") =>
	(env as unknown as Record<string, R2Bucket>)[name];

const get = (url: string, init?: RequestInit) =>
	exports.default.fetch(new Request(url, { redirect: "manual", ...init }));

async function gzip(text: string): Promise<ArrayBuffer> {
	const stream = new Blob([text])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	return new Response(stream).arrayBuffer();
}

const BINARY = new Uint8Array(256).map((_, i) => 255 - i);
const TEXT = "Hello, r-trax! 0123456789 abcdefghijklmn\n"; // 41 bytes

beforeAll(async () => {
	// Two prefixes in one bucket, the same prefix in two buckets.
	await insertTrack({ id: "site", host: "www.example.org", prefix: "site/" });
	await insertTrack({
		id: "docs",
		host: "docs.example.org",
		mount: "/docs/",
		prefix: "docs/",
		indexFile: null,
	});
	await insertTrack({
		id: "docs-config",
		host: "cfg.example.org",
		mount: "/docs/",
		prefix: "docs/",
		binding: "R2_CONFIG",
		indexFile: null,
	});
	// Two suffix tracks sharing one mount.
	await insertTrack({
		id: "files-live",
		host: "files.example.org",
		mount: "/files/",
		suffix: ".live",
		prefix: "live/",
	});
	await insertTrack({
		id: "files-json",
		host: "files.example.org",
		mount: "/files/",
		suffix: ".json",
		stripSuffix: false,
		prefix: "json/",
		binding: "R2_CONFIG",
	});
	await insertTrack({
		id: "numeric",
		host: "n.example.org",
		mount: "/n/",
		prefix: "num/",
		pinned: "numeric",
	});
	await insertTrack({
		id: "nobucket",
		host: "nobucket.example.org",
		prefix: "x/",
		binding: "R2_MISSING",
	});

	const web = bucket("R2_WEB");
	const cfg = bucket("R2_CONFIG");
	await web.put("site/release", "v1\n");
	await web.put("site/v1/index.html", "<h1>v1</h1>", {
		httpMetadata: { contentType: "text/html; charset=utf-8" },
	});
	await web.put("site/v2/index.html", "<h1>v2</h1>", {
		httpMetadata: { contentType: "text/html; charset=utf-8" },
	});
	await web.put("site/v1/about/index.html", "about v1");
	await web.put("site/v1/text.txt", TEXT, {
		httpMetadata: { contentType: "text/plain" },
	});
	await web.put("site/v1/bin.dat", BINARY);
	await web.put("site/v1/empty.txt", "");
	await web.put("site/v1/my file (1)/Руководство.txt", "unicode");
	await web.put("site/v1/same.txt", "same bytes");
	await web.put("site/v2/same.txt", "same bytes");
	await web.put("site/v1/gz.txt", await gzip("compressed once"), {
		httpMetadata: {
			contentType: "text/plain",
			contentEncoding: "gzip",
			cacheControl: "max-age=999",
		},
	});

	await web.put("docs/release", "7");
	await web.put("docs/7/a.txt", "web docs 7");
	await cfg.put("docs/release", "7");
	await cfg.put("docs/7/a.txt", "config docs 7");

	await web.put("live/release", "b1");
	await web.put("live/b1/ui.pack", "live pack");
	await cfg.put("json/release", "j1");
	await cfg.put("json/j1/shop.json", '{"shop":1}', {
		httpMetadata: { contentType: "application/json" },
	});

	await web.put("num/release", "2");
	await web.put("num/2/index.html", "num 2");
	await web.put("num/1/index.html", "num 1");
});

describe("routing", () => {
	it("serves the alias with no-cache and no Last-Modified", async () => {
		const res = await get("https://www.example.org/");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("<h1>v1</h1>");
		expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(res.headers.get("cache-control")).toBe("no-cache");
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
		expect(res.headers.get("accept-ranges")).toBe("bytes");
		expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);
		expect(res.headers.has("last-modified")).toBe(false);
	});

	it("serves index files and redirects bare pinned roots", async () => {
		expect(await (await get("https://www.example.org/about/")).text()).toBe(
			"about v1",
		);
		const r = await get("https://www.example.org/~v/v2?x=1");
		expect(r.status).toBe(308);
		expect(r.headers.get("location")).toBe("/~v/v2/?x=1");
		expect(r.headers.get("cache-control")).toBe("no-store");
	});

	it("keeps two prefixes of one bucket and one prefix of two buckets apart", async () => {
		expect(
			await (await get("https://docs.example.org/docs/a.txt")).text(),
		).toBe("web docs 7");
		expect(await (await get("https://cfg.example.org/docs/a.txt")).text()).toBe(
			"config docs 7",
		);
		// docs/ prefix is not reachable through the site/ track.
		expect((await get("https://www.example.org/~v/7/a.txt")).status).toBe(404);
	});

	it("redirects the bare mount, keeping the query, and 404s without an index file", async () => {
		const r = await get("https://docs.example.org/docs?q=1");
		expect(r.status).toBe(308);
		expect(r.headers.get("location")).toBe("/docs/?q=1");
		expect((await get("https://docs.example.org/docs/")).status).toBe(404);
		expect((await get("https://docs.example.org/documents/a.txt")).status).toBe(
			404,
		);
	});

	it("routes suffix tracks that share a mount", async () => {
		const live = await get("https://files.example.org/files/ui.pack.live");
		expect(await live.text()).toBe("live pack");
		const json = await get("https://files.example.org/files/shop.json");
		expect(await json.text()).toBe('{"shop":1}');
		expect(json.headers.get("content-type")).toBe("application/json");
		const pinned = await get("https://files.example.org/files/~v/j1/shop.json");
		expect(pinned.status).toBe(200);
		expect(pinned.headers.get("cache-control")).toBe(
			"public, max-age=31536000, immutable",
		);
		expect((await get("https://files.example.org/files/ui.pack")).status).toBe(
			404,
		);
		expect((await get("https://files.example.org/files/a.txt")).status).toBe(
			404,
		);
	});

	it("serves numeric direct links", async () => {
		expect(await (await get("https://n.example.org/n/")).text()).toBe("num 2");
		const r = await get("https://n.example.org/n/1/");
		expect(await r.text()).toBe("num 1");
		expect(r.headers.get("cache-control")).toBe(
			"public, max-age=31536000, immutable",
		);
		expect((await get("https://n.example.org/n/1")).status).toBe(308);
	});

	it("round-trips Unicode and spaces", async () => {
		const res = await get(
			"https://www.example.org/my%20file%20(1)/%D0%A0%D1%83%D0%BA%D0%BE%D0%B2%D0%BE%D0%B4%D1%81%D1%82%D0%B2%D0%BE.txt",
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("unicode");
	});

	it.each([
		"/a%2Fb",
		"/a%5Cb",
		"/a%00b",
		"/%C3%28",
		"/..%2fsite/release",
		"/a//b",
		"/~v/release/x",
		"/~v/bad%20id/x",
	])("404s hostile or reserved path %s", async (p) => {
		const res = await get(`https://www.example.org${p}`);
		expect(res.status).toBe(404);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.text()).toBe("Not found\n");
	});

	it("404s unknown hostnames and API paths on public hostnames", async () => {
		expect((await get("https://unknown.example.org/")).status).toBe(404);
		const api = await get("https://www.example.org/api/v1/health");
		expect(api.status).toBe(404);
		expect(api.headers.get("content-type")).toBe("text/plain; charset=utf-8");
	});

	it.each(["POST", "PUT", "DELETE", "OPTIONS", "PATCH"])(
		"answers %s with 405",
		async (method) => {
			const res = await get("https://www.example.org/text.txt", { method });
			expect(res.status).toBe(405);
			expect(res.headers.get("allow")).toBe("GET, HEAD");
			expect(res.headers.get("cache-control")).toBe("no-store");
			await res.text();
		},
	);
});

describe("objects", () => {
	it("serves text and binary bytes with length", async () => {
		const t = await get("https://www.example.org/text.txt");
		expect(t.headers.get("content-length")).toBe("41");
		expect(await t.text()).toBe(TEXT);
		const b = await get("https://www.example.org/bin.dat");
		expect(b.headers.get("content-type")).toBe("application/octet-stream");
		expect(b.headers.get("content-length")).toBe("256");
		expect(new Uint8Array(await b.arrayBuffer())).toEqual(BINARY);
	});

	it("answers HEAD with the GET headers and no body, ignoring Range", async () => {
		const g = await get("https://www.example.org/bin.dat");
		await g.arrayBuffer();
		const h = await get("https://www.example.org/bin.dat", {
			method: "HEAD",
			headers: { range: "bytes=0-9" },
		});
		expect(h.status).toBe(200);
		expect(h.headers.get("content-length")).toBe("256");
		expect(h.headers.get("etag")).toBe(g.headers.get("etag"));
		expect(h.headers.get("content-type")).toBe(g.headers.get("content-type"));
		expect(await h.text()).toBe("");
	});

	it.each([
		["bytes=0-9", "bytes 0-9/41", TEXT.slice(0, 10)],
		["bytes=10-", "bytes 10-40/41", TEXT.slice(10)],
		["bytes=-5", "bytes 36-40/41", TEXT.slice(36)],
		["bytes=0-999", "bytes 0-40/41", TEXT],
		["bytes=-500", "bytes 0-40/41", TEXT],
	])("serves %s as 206", async (range, contentRange, body) => {
		const res = await get("https://www.example.org/text.txt", {
			headers: { range },
		});
		expect(res.status).toBe(206);
		expect(res.headers.get("content-range")).toBe(contentRange);
		expect(res.headers.get("content-length")).toBe(String(body.length));
		expect(await res.text()).toBe(body);
	});

	it("serves a binary range", async () => {
		const res = await get("https://www.example.org/bin.dat", {
			headers: { range: "bytes=250-" },
		});
		expect(res.status).toBe(206);
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(BINARY.slice(250));
	});

	it.each([
		["text.txt", "bytes=41-", "bytes */41"],
		["text.txt", "bytes=-0", "bytes */41"],
		["empty.txt", "bytes=0-", "bytes */0"],
		["empty.txt", "bytes=-1", "bytes */0"],
	])("answers %s %s with 416", async (file, range, contentRange) => {
		const res = await get(`https://www.example.org/${file}`, {
			headers: { range },
		});
		expect(res.status).toBe(416);
		expect(res.headers.get("content-range")).toBe(contentRange);
		expect(res.headers.get("cache-control")).toBe("no-store");
		await res.text();
	});

	it("ignores multi-range and serves an empty object", async () => {
		const res = await get("https://www.example.org/text.txt", {
			headers: { range: "bytes=0-1,5-6" },
		});
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(TEXT);
		const empty = await get("https://www.example.org/empty.txt");
		expect(empty.status).toBe(200);
		expect(await empty.text()).toBe("");
	});

	it("handles conditional GET on alias and pinned links", async () => {
		const first = await get("https://www.example.org/text.txt");
		await first.text();
		const etag = first.headers.get("etag") as string;
		const nm = await get("https://www.example.org/text.txt", {
			headers: { "if-none-match": etag },
		});
		expect(nm.status).toBe(304);
		expect(nm.headers.get("etag")).toBe(etag);
		expect(nm.headers.get("cache-control")).toBe("no-cache");
		expect(await nm.text()).toBe("");
		const weak = await get("https://www.example.org/text.txt", {
			headers: { "if-none-match": `W/${etag}` },
		});
		expect(weak.status).toBe(304);
		const stale = await get("https://www.example.org/text.txt", {
			headers: { "if-none-match": '"stale"' },
		});
		expect(stale.status).toBe(200);
		await stale.text();
		const im = await get("https://www.example.org/text.txt", {
			headers: { "if-match": '"zzz"' },
		});
		expect(im.status).toBe(412);
		await im.text();

		const future = new Date(Date.now() + 3600_000).toUTCString();
		const aliasIms = await get("https://www.example.org/text.txt", {
			headers: { "if-modified-since": future },
		});
		expect(aliasIms.status).toBe(200);
		await aliasIms.text();
		const pinned = await get("https://www.example.org/~v/v1/text.txt", {
			headers: { "if-modified-since": future },
		});
		expect(pinned.status).toBe(304);
		expect(pinned.headers.has("last-modified")).toBe(true);
	});

	it("honours If-Range only for the current strong ETag", async () => {
		const first = await get("https://www.example.org/text.txt");
		await first.text();
		const etag = first.headers.get("etag") as string;
		const cases: [string, number][] = [
			[etag, 206],
			['"stale"', 200],
			[new Date().toUTCString(), 200],
		];
		for (const [ifRange, status] of cases) {
			const res = await get("https://www.example.org/text.txt", {
				headers: { range: "bytes=0-9", "if-range": ifRange },
			});
			expect(res.status).toBe(status);
			await res.text();
		}
	});

	it("keeps stored Content-Encoding bytes and drops stored Cache-Control", async () => {
		const res = await get("https://www.example.org/gz.txt");
		expect(res.headers.get("content-encoding")).toBe("gzip");
		expect(res.headers.get("cache-control")).toBe("no-cache");
		// The client decodes once: a second compression by the runtime would garble this.
		expect(await res.text()).toBe("compressed once");
	});

	it("404s a missing object with no-store", async () => {
		const res = await get("https://www.example.org/missing.txt");
		expect(res.status).toBe(404);
		expect(res.headers.get("cache-control")).toBe("no-store");
		await res.text();
	});
});

describe("pointer", () => {
	it("switches the alias without touching direct links, with no false 304", async () => {
		const a = await get("https://www.example.org/");
		expect(await a.text()).toBe("<h1>v1</h1>");
		const oldEtag = a.headers.get("etag") as string;
		const same = await get("https://www.example.org/same.txt");
		await same.text();

		await bucket().put("site/release", "  v2 \r\n");
		const b = await get("https://www.example.org/", {
			headers: { "if-none-match": oldEtag },
		});
		expect(b.status).toBe(200);
		expect(await b.text()).toBe("<h1>v2</h1>");
		expect(b.headers.get("etag")).not.toBe(oldEtag);
		// Identical bytes in both versions legitimately revalidate.
		const sameAfter = await get("https://www.example.org/same.txt", {
			headers: { "if-none-match": same.headers.get("etag") as string },
		});
		expect(sameAfter.status).toBe(304);
		// Direct links are unaffected by the pointer.
		expect(await (await get("https://www.example.org/~v/v1/")).text()).toBe(
			"<h1>v1</h1>",
		);
		expect(await (await get("https://www.example.org/~v/v2/")).text()).toBe(
			"<h1>v2</h1>",
		);
		// Rollback: the now-current object is older; If-Modified-Since must not give 304.
		await bucket().put("site/release", "v1");
		const back = await get("https://www.example.org/", {
			headers: { "if-modified-since": new Date().toUTCString() },
		});
		expect(back.status).toBe(200);
		expect(await back.text()).toBe("<h1>v1</h1>");
	});

	it.each([["not a version"], [""], ["release"], ["x".repeat(300)]])(
		"answers 503 no-store for pointer %j",
		async (body) => {
			await bucket().put("site/release", body);
			const res = await get("https://www.example.org/");
			expect(res.status).toBe(503);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.text()).toBe("Service unavailable\n");
			// Direct links still work without a valid pointer.
			expect((await get("https://www.example.org/~v/v1/")).status).toBe(200);
			await bucket().put("site/release", "v1");
		},
	);

	it("answers 503 for a missing pointer and a missing binding", async () => {
		await bucket().delete("site/release");
		const res = await get("https://www.example.org/");
		expect(res.status).toBe(503);
		expect(res.headers.get("cache-control")).toBe("no-store");
		await res.text();
		await bucket().put("site/release", "v1");
		const nb = await get("https://nobucket.example.org/");
		expect(nb.status).toBe(503);
		await nb.text();
	});
});

describe("route table copy", () => {
	it("reuses the in-isolate copy for ROUTE_CACHE_SECONDS and survives a D1 outage", async () => {
		await insertTrack({
			id: "cached",
			host: "cache.example.org",
			prefix: "cache/",
		});
		await bucket().put("cache/release", "v1");
		await bucket().put("cache/v1/text.txt", "cached");
		const cached = { ...env, ROUTE_CACHE_SECONDS: 60 } as Env;
		const url = "https://cache.example.org/text.txt";
		expect((await handlePublic(new Request(url), cached)).status).toBe(200);

		// The track moves away: the copy still serves it, a fresh read does not.
		await env.DB.prepare(
			"UPDATE tracks SET live_hostname = 'moved.example.org' WHERE id = 'cached'",
		).run();
		expect((await handlePublic(new Request(url), cached)).status).toBe(200);
		expect((await handlePublic(new Request(url), env)).status).toBe(404);

		const broken = {
			...cached,
			DB: {
				prepare() {
					throw new Error("D1 down");
				},
			},
		} as unknown as Env;
		// Warm copy of a host: served; cold host: 503.
		expect((await handlePublic(new Request(url), broken)).status).toBe(200);
		const cold = await handlePublic(
			new Request("https://www.example.org/"),
			broken,
		);
		expect(cold.status).toBe(503);
		expect(cold.headers.get("cache-control")).toBe("no-store");
	});
});

describe("probe marker (01 §5 step 12)", () => {
	const probe = { "x-rtrax-probe": "1" };

	it("marks every response of a matched path, only on probe requests", async () => {
		const pinned = await get("https://www.example.org/~v/rtrax-probe/probe", {
			headers: probe,
		});
		expect(pinned.status).toBe(404);
		expect(pinned.headers.get("x-rtrax-track")).toBe("site");
		const post = await get("https://www.example.org/x", {
			method: "POST",
			headers: probe,
		});
		expect(post.status).toBe(405);
		expect(post.headers.get("x-rtrax-track")).toBe("site");
		const plain = await get("https://www.example.org/~v/rtrax-probe/probe");
		expect(plain.headers.get("x-rtrax-track")).toBeNull();
		const unknown = await get("https://unknown.example.org/", {
			headers: probe,
		});
		expect(unknown.status).toBe(404);
		expect(unknown.headers.get("x-rtrax-track")).toBeNull();
	});

	it("bypasses a warm route-table copy and refreshes it", async () => {
		await insertTrack({
			id: "probed",
			host: "probe.example.org",
			prefix: "probed/",
		});
		await bucket().put("probed/release", "v1");
		await bucket().put("probed/v1/a.txt", "a");
		const cached = { ...env, ROUTE_CACHE_SECONDS: 60 } as Env;
		const url = "https://probe.example.org/a.txt";
		const plain = () => handlePublic(new Request(url), cached);
		expect((await plain()).status).toBe(200);
		await env.DB.prepare(
			"UPDATE tracks SET live_hostname = 'gone.example.org' WHERE id = 'probed'",
		).run();
		expect((await plain()).status).toBe(200);
		const fresh = await handlePublic(
			new Request(url, { headers: probe }),
			cached,
		);
		expect(fresh.status).toBe(404);
		expect(fresh.headers.get("x-rtrax-track")).toBeNull();
		expect((await plain()).status).toBe(404);
	});
});
