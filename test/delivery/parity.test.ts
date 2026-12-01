// 01 §10 item 43: one fixture set served through Worker mode (handlePublic) and Snippet mode (handle).
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handlePublic } from "../../worker/delivery";
import type { RouteRule } from "../../worker/shared/route.js";
import {
	handle,
	type SnippetConfig,
} from "../../worker/shared/snippet-runtime.js";
import { spyOrigin } from "../helpers/origin";

const ORIGIN = "https://web-origin.test";

type Fixture = { id: string; host: string; prefix: string; rule: RouteRule };

const TRACKS: Fixture[] = [
	{
		id: "par",
		host: "par.example.org",
		prefix: "par/",
		rule: {
			mount: "/p/",
			suffix: "",
			stripSuffix: true,
			indexFile: "index.html",
			pinned: "tagged",
		},
	},
	{
		id: "par-sfx",
		host: "sfx.example.org",
		prefix: "psx/",
		rule: {
			mount: "/s/",
			suffix: ".json",
			stripSuffix: false,
			indexFile: null,
			pinned: "tagged",
		},
	},
	{
		id: "par-num",
		host: "num.example.org",
		prefix: "pnum/",
		rule: {
			mount: "/n/",
			suffix: ".pack",
			stripSuffix: true,
			indexFile: null,
			pinned: "numeric",
		},
	},
	{
		id: "par-none",
		host: "none.example.org",
		prefix: "pnone/",
		rule: {
			mount: "/",
			suffix: "",
			stripSuffix: true,
			indexFile: "index.html",
			pinned: "tagged",
		},
	},
];

/** Seeds a track whose live (applied) config is Worker mode. */
async function insertTrack(t: Fixture): Promise<void> {
	const config = JSON.stringify({
		storage: { binding: "R2_WEB", prefix: t.prefix, pointerFile: "release" },
		route: {
			zoneId: "zone",
			hostname: t.host,
			mount: t.rule.mount,
			suffix: t.rule.suffix,
			stripSuffix: t.rule.stripSuffix,
		},
		delivery: {
			mode: "worker",
			pointerTtlSeconds: 60,
			indexFile: t.rule.indexFile,
			pinnedPaths: t.rule.pinned,
		},
		enabled: true,
	});
	await env.DB.prepare(
		`INSERT INTO tracks (id, short_id, name, binding, bucket_identity, storage_prefix, pointer_file, zone_id,
			hostname, mount, suffix, mode, config, applied_revision, live_config, live_zone_id, live_hostname,
			live_mount, live_suffix, live_mode, created_by_type, created_by_id, created_at, updated_at)
		VALUES (?1, ?1, ?1, 'R2_WEB', 'acct/default/R2_WEB', ?2, 'release', 'zone', ?3, ?4, ?5, 'worker', ?6, 1, ?6,
			'zone', ?3, ?4, ?5, 'worker', 'system', 'test', 0, 0)`,
	)
		.bind(t.id, t.prefix, t.host, t.rule.mount, t.rule.suffix, config)
		.run();
}

function snippetConfig(t: Fixture): SnippetConfig {
	return {
		track: t.id,
		hostname: t.host,
		rule: t.rule,
		origin: ORIGIN,
		storagePrefix: t.prefix,
		pointerFile: "release",
		pointerTtlSeconds: 60,
	};
}

const UNICODE =
	"my%20file%20(1)/%D0%A0%D1%83%D0%BA%D0%BE%D0%B2%D0%BE%D0%B4%D1%81%D1%82%D0%B2%D0%BE.txt";

beforeAll(async () => {
	for (const t of TRACKS) await insertTrack(t);
	const b = env.R2_WEB;
	const html = { httpMetadata: { contentType: "text/html; charset=utf-8" } };
	await b.put("par/release", "v2\n");
	await b.put("par/v1/index.html", "<h1>v1</h1>", html);
	await b.put("par/v2/index.html", "<h1>v2</h1>", html);
	await b.put("par/v1/my file (1)/Руководство.txt", "unicode v1", {
		httpMetadata: { contentType: "text/plain; charset=utf-8" },
	});
	await b.put("par/v2/my file (1)/Руководство.txt", "unicode v2", {
		httpMetadata: { contentType: "text/plain; charset=utf-8" },
	});
	await b.put("par/v2/bin.dat", new Uint8Array([0, 255, 7]));
	await b.put("psx/release", "j1");
	await b.put("psx/j1/shop.json", '{"shop":1}', {
		httpMetadata: { contentType: "application/json" },
	});
	await b.put("pnum/release", "2");
	await b.put("pnum/1/ui", "pack 1");
	await b.put("pnum/2/ui", "pack 2");
});

afterEach(() => {
	vi.restoreAllMocks();
});

const CASES: [url: string, method?: string][] = [
	// alias
	["https://par.example.org/p/"],
	[`https://par.example.org/p/${UNICODE}?q=1`],
	["https://par.example.org/p/bin.dat"],
	["https://sfx.example.org/s/shop.json"],
	["https://num.example.org/n/ui.pack"],
	["https://par.example.org/p/", "HEAD"],
	// pinned
	["https://par.example.org/p/~v/v1/"],
	[`https://par.example.org/p/~v/v1/${UNICODE}`],
	["https://sfx.example.org/s/~v/j1/shop.json"],
	["https://num.example.org/n/1/ui.pack"],
	// redirect
	["https://par.example.org/p?x=1"],
	["https://par.example.org/p/~v/v1?x=%C3%A9"],
	// 404
	["https://par.example.org/p/missing.txt"],
	["https://par.example.org/p/~v/v3/index.html"],
	["https://par.example.org/p/~v/bad!/x"],
	["https://par.example.org/p/~v/release/x"],
	["https://par.example.org/p/a%2Fb"],
	["https://num.example.org/n/1.pack"],
	// 405
	["https://par.example.org/p/", "POST"],
	["https://sfx.example.org/s/shop.json", "OPTIONS"],
	// 503
	["https://none.example.org/"],
	["https://none.example.org/x.txt", "HEAD"],
];

async function snapshot(res: Response) {
	const h = res.headers;
	return {
		status: res.status,
		contentType: h.get("content-type"),
		cacheControl: h.get("cache-control"),
		etag: h.get("etag"),
		cors: h.get("access-control-allow-origin"),
		location: h.get("location"),
		body: [...new Uint8Array(await res.arrayBuffer())],
	};
}

describe("Worker mode and Snippet mode agree", () => {
	it.each(CASES)("%s %s", async (url, method = "GET") => {
		const host = new URL(url).hostname;
		const track = TRACKS.find((t) => t.host === host);
		if (!track) throw new Error(host);
		const worker = await handlePublic(new Request(url, { method }), env);
		spyOrigin(ORIGIN, env.R2_WEB);
		const snippet = await handle(
			new Request(url, { method }),
			snippetConfig(track),
		);
		const w = await snapshot(worker);
		expect(await snapshot(snippet)).toEqual(w);
	});

	it("covers every response kind", async () => {
		const statuses = new Set<number>();
		for (const [url, method = "GET"] of CASES)
			statuses.add(
				(await handlePublic(new Request(url, { method }), env)).status,
			);
		expect([...statuses].sort()).toEqual([200, 308, 404, 405, 503]);
	});
});
