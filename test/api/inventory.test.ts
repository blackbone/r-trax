import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Capability,
	ZoneDetailResponse,
	ZonesResponse,
} from "../../worker/api/schemas";
import { cloudflareApi } from "../../worker/cloudflare";
import { type Ctx, loadConfig } from "../../worker/env";
import { listZones, zoneCapabilities } from "../../worker/inventory";
import { Budget } from "../../worker/operations";
import { listBuckets, withUploadAccess } from "../../worker/storage";
import { serveJwks } from "../helpers/access";
import { call, SERVICE, seedUser } from "../helpers/api";
import {
	type FakeCloudflare,
	fakeCloudflare,
	TOKEN_ID,
	type ZoneSeed,
} from "../helpers/cloudflare";
import { network } from "../helpers/network";

serveJwks();

const deps = (e: Env, cfg: ReturnType<typeof loadConfig>) => ({
	env: e,
	cfg,
	log: () => {},
});

const FIELDS = [
	"binding",
	"bucket",
	"jurisdiction",
	"publicOrigin",
	"reasons",
	"signer",
	"status",
];

describe("GET /buckets", () => {
	it("returns exactly the bound R2 buckets with safe fields only", async () => {
		const res = await call("GET", "/buckets", { as: SERVICE });
		expect(res.status).toBe(200);
		const text = await res.text();
		const body = JSON.parse(text) as {
			items: Record<string, unknown>[];
			nextCursor: null;
		};
		expect(body.nextCursor).toBeNull();
		expect(body.items.map((b) => b.binding)).toEqual([
			"R2_CONFIG",
			"R2_WEB",
			"R2_WEB_ALIAS",
		]);
		for (const b of body.items) expect(Object.keys(b).sort()).toEqual(FIELDS);
		expect(body.items[1]).toEqual({
			binding: "R2_WEB",
			bucket: "example-web",
			jurisdiction: "default",
			status: "ok",
			signer: "configured",
			publicOrigin: "https://web-origin.test",
			reasons: ["alias_of:R2_WEB_ALIAS"],
		});
		expect(body.items[0].reasons).toEqual(["no_public_origin"]);
		for (const v of [
			"test-token",
			"test-r2-token",
			TOKEN_ID,
			env.CF_ACCOUNT_ID,
			"test-aud",
			"DEFAULT",
			"DB",
			"ASSETS",
		])
			expect(text).not.toContain(v);
	});

	it("reports unmapped, unbound and missing-token buckets", async () => {
		const e = {
			...env,
			R2_EXTRA: env.R2_WEB,
			R2_WEB_ALIAS: undefined,
			CF_R2_TOKEN: "",
		} as unknown as Env;
		const items = await listBuckets(deps(e, loadConfig(env)));
		expect(items.map((b) => [b.binding, b.status, b.signer])).toEqual([
			["R2_CONFIG", "ok", "missing"],
			["R2_EXTRA", "unmapped", "missing"],
			["R2_WEB", "ok", "missing"],
			["R2_WEB_ALIAS", "unbound", "missing"],
		]);
		expect(items[1].reasons).toEqual([
			"unmapped",
			"r2_token_missing",
			"no_public_origin",
		]);
	});

	it("reports a token Cloudflare does not accept as rejected", async () => {
		network.use(
			http.get("https://api.cloudflare.com/client/v4/user/tokens/verify", () =>
				HttpResponse.json({
					success: true,
					result: { id: "x", status: "disabled" },
				}),
			),
		);
		const e = { ...env, CF_R2_TOKEN: "disabled-token" } as unknown as Env;
		const items = await listBuckets(deps(e, loadConfig(env)));
		expect(items.every((b) => b.signer === "rejected")).toBe(true);
		expect(items[0].reasons).toContain("r2_token_rejected");
	});
});

describe("upload key reach (GET /buckets?access=true)", () => {
	const S3 = `https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`;
	/** Answers ListObjectsV2 per bucket and counts the calls. */
	function s3(status: Record<string, number>) {
		const calls: string[] = [];
		network.use(
			http.get(`${S3}/:bucket`, ({ params }) => {
				const b = String(params.bucket);
				calls.push(b);
				return new HttpResponse("", { status: status[b] ?? 500 });
			}),
		);
		return calls;
	}

	it("checks only ok + configured buckets, caches 5 minutes and refresh bypasses", async () => {
		const e = { ...env, R2_WEB_ALIAS: undefined } as unknown as Env;
		const cfg = loadConfig(e);
		const calls = s3({ "example-web": 200, "example-config": 403 });
		const access = async (refresh = false) =>
			(
				await withUploadAccess(
					deps(e, cfg),
					await listBuckets(deps(e, cfg)),
					refresh,
				)
			).map((b) => [b.binding, b.uploadAccess]);
		expect(await access()).toEqual([
			["R2_CONFIG", "not_in_token"],
			["R2_WEB", "reachable"],
			["R2_WEB_ALIAS", undefined],
		]);
		await access();
		expect(calls).toHaveLength(2);
		await access(true);
		expect(calls).toHaveLength(4);
		vi.useFakeTimers({ now: Date.now() + 300_001 });
		try {
			await access();
		} finally {
			vi.useRealTimers();
		}
		expect(calls).toHaveLength(6);
	});

	it("makes no S3 call for buckets without a configured signer", async () => {
		const e = {
			...env,
			CF_R2_TOKEN: "",
		} as unknown as Env;
		const cfg = loadConfig(e);
		const items = await withUploadAccess(
			deps(e, cfg),
			await listBuckets(deps(e, cfg)),
			true,
		);
		expect(items.every((b) => b.uploadAccess === undefined)).toBe(true);
	});

	it("returns the field on the Setup query and no key or signature", async () => {
		s3({ "example-web": 200, "example-config": 200 });
		const res = await call("GET", "/buckets?access=true&refresh=true", {
			as: SERVICE,
		});
		expect(res.status).toBe(200);
		const text = await res.text();
		const { items } = JSON.parse(text) as { items: Record<string, unknown>[] };
		expect(items.find((b) => b.binding === "R2_WEB")?.uploadAccess).toBe(
			"reachable",
		);
		for (const v of ["Signature", "Credential", "X-Amz", "AWS4"])
			expect(text).not.toContain(v);
	});
});

const ZA = "a".repeat(32);
const ZB = "b".repeat(32);
const ZC = "c".repeat(32);
const OTHER = "f".repeat(32);

beforeEach(async () => {
	await env.DB.prepare("DELETE FROM inventory_cache").run();
});

const get = async <T>(path: string) => {
	const res = await call("GET", path, { as: SERVICE });
	return { res, body: (await res.json()) as T };
};
const zones = (cf: FakeCloudflare) =>
	cf.calls.filter((c) => c.path === "/zones").length;

function ctxWith(e: Env): Ctx {
	return {
		env: e,
		cfg: loadConfig(env),
		db: env.DB,
		id: { type: "service", id: "t", admin: true, tracks: {} },
		requestId: "r",
		log: () => {},
		waitUntil: () => {},
	};
}

describe("GET /zones (03 §3.2)", () => {
	const three = () =>
		fakeCloudflare([
			{ id: ZB, name: "b.example", plan: "pro" },
			{ id: ZA, name: "a.example", plan: null },
			{ id: ZC, name: "c.example", plan: "free", accountId: OTHER },
		]);

	it("merges every page, sorts by name and makes no per-zone call", async () => {
		const cf = three();
		cf.zone(ZB).zone.status = "pending";
		const { res, body } = await get<ZonesResponse>("/zones");
		expect(res.status).toBe(200);
		expect(cf.calls.map((c) => c.path)).toEqual(["/zones", "/zones", "/zones"]);
		expect(body).toMatchObject({
			complete: true,
			error: null,
			nextCursor: null,
		});
		expect(body.items.map((z) => z.name)).toEqual([
			"a.example",
			"b.example",
			"c.example",
		]);
		expect(body.items[0]).toEqual({
			id: ZA,
			name: "a.example",
			status: "active",
			account: { id: env.CF_ACCOUNT_ID, name: "Example" },
			sameAccount: true,
			planHint: null,
			selectable: true,
			reasons: [],
		});
		expect(body.items[1]).toMatchObject({
			planHint: "pro",
			selectable: false,
			reasons: ["zone_not_active"],
		});
		expect(body.items[2]).toMatchObject({
			sameAccount: false,
			selectable: true,
			reasons: ["other_account"],
		});
		expect(Object.keys(body.items[0])).not.toContain("capabilities");
	});

	it("a failing later page gives complete: false with the pages read, not cached", async () => {
		const cf = three();
		network.use(
			http.get("https://api.cloudflare.com/client/v4/zones", ({ request }) =>
				new URL(request.url).searchParams.get("page") === "2"
					? new HttpResponse("Bad gateway", { status: 502 })
					: undefined,
			),
		);
		const { res, body } = await get<ZonesResponse>("/zones");
		expect(res.status).toBe(200);
		expect(body.complete).toBe(false);
		expect(body.items.map((z) => z.id)).toEqual([ZB]);
		expect(body.error?.code).toBe("provider_unavailable");
		const before = zones(cf);
		await get("/zones");
		expect(zones(cf)).toBeGreaterThan(before);
	});

	it("a refused first page is 403 cloudflare_permission_missing (Zone Read)", async () => {
		const cf = three();
		cf.failNext("GET /zones", { status: 403 });
		const { res, body } = await get<{ code: string; details: object }>(
			"/zones",
		);
		expect(res.status).toBe(403);
		expect(body).toMatchObject({
			code: "cloudflare_permission_missing",
			details: { permission: "Zone Read" },
		});
	});

	it("a cache hit makes no call; refresh=true bypasses the cache", async () => {
		const cf = three();
		const first = await get<ZonesResponse>("/zones");
		expect(zones(cf)).toBe(3);
		const second = await get<ZonesResponse>("/zones");
		expect(zones(cf)).toBe(3);
		expect(second.body).toEqual(first.body);
		await get("/zones?refresh=true");
		expect(zones(cf)).toBe(6);
	});

	it("without CF_API_TOKEN answers 503 setup_incomplete", async () => {
		const e = { ...env, CF_API_TOKEN: "" } as unknown as Env;
		await expect(listZones(ctxWith(e), false)).rejects.toMatchObject({
			code: "setup_incomplete",
			status: 503,
			details: { missing: ["CF_API_TOKEN"] },
		});
	});

	it("requires an admin", async () => {
		const cf = fakeCloudflare();
		await seedUser("u@example.org", false);
		const res = await call("GET", "/zones", { as: { email: "u@example.org" } });
		expect(res.status).toBe(403);
		expect(cf.calls).toEqual([]);
	});
});

describe("GET /zones/{zoneId}/hosts (03 §3.3)", () => {
	const seed = () =>
		fakeCloudflare([
			{
				id: ZA,
				name: "example.org",
				plan: "pro",
				dns: [
					{ type: "A", name: "cdn.example.org", proxied: true },
					{ type: "AAAA", name: "CDN.example.org", proxied: true },
				],
			},
			{
				id: ZB,
				name: "example.net",
				plan: "pro",
				deny: ["routes.read"],
				dns: [
					{ type: "CNAME", name: "*.example.net", proxied: true },
					{ type: "A", name: "mail.example.net", proxied: false },
					{ type: "A", name: "old.example.net", proxied: false },
					{ type: "TXT", name: "example.net", proxied: false },
					{ type: "A", name: "www.example.net", proxied: true },
				],
			},
		]);

	it("merges one DNS page into hosts; zones are independent", async () => {
		const cf = seed();
		const a = await get<ZoneDetailResponse>(`/zones/${ZA}/hosts`);
		expect(a.res.status).toBe(200);
		expect(a.body.dns).toEqual({ status: "ok", truncated: false, error: null });
		expect(a.body.items).toEqual([
			{
				hostname: "cdn.example.org",
				kind: "exact",
				types: ["A", "AAAA"],
				proxied: true,
				proxiable: true,
				status: "ok",
				usable: true,
			},
		]);
		expect(a.body.capabilities.worker.status).toBe("available");
		expect(a.body.capabilities.snippet.status).toBe("available");
		expect(a.body.capabilities.recommendedMode).toBe("snippet");
		expect(a.body.check).toBeNull();
		expect(a.body.zone.id).toBe(ZA);

		cf.mutate((z) => {
			const old = z.get(ZB)?.dns.find((d) => d.name === "old.example.net");
			if (old) old.proxiable = false;
		});
		const b = await get<ZoneDetailResponse>(`/zones/${ZB}/hosts`);
		expect(b.body.capabilities.worker).toMatchObject({
			status: "unavailable",
			reason: "permission",
			permission: "Workers Routes Read",
		});
		expect(b.body.capabilities.snippet.status).toBe("available");
		// Fake DNS page size is 2: more records exist → truncated, only the first page is merged.
		expect(b.body.dns.truncated).toBe(true);
		expect(
			cf.calls.filter((c) => c.path === `/zones/${ZB}/dns_records`),
		).toHaveLength(1);
		expect(b.body.items.map((h) => [h.hostname, h.kind, h.status])).toEqual([
			["*.example.net", "wildcard", "ok"],
			["mail.example.net", "exact", "not_proxied"],
		]);
		// Truncated results are not cached; the old record is not_proxiable once it is on the page.
		cf.mutate((z) => {
			const zb = z.get(ZB);
			if (zb) zb.dns = zb.dns.filter((r) => r.name === "old.example.net");
		});
		const c = await get<ZoneDetailResponse>(`/zones/${ZB}/hosts`);
		expect(c.body.items.map((h) => [h.hostname, h.status, h.usable])).toEqual([
			["old.example.net", "not_proxiable", false],
		]);
	});

	it("DNS 403 → dns.status permission_missing, capabilities still returned", async () => {
		const cf = seed();
		cf.zone(ZA).deny.add("dns");
		const { res, body } = await get<ZoneDetailResponse>(`/zones/${ZA}/hosts`);
		expect(res.status).toBe(200);
		expect(body.dns.status).toBe("permission_missing");
		expect(body.dns.error?.code).toBe("cloudflare_permission_missing");
		expect(body.items).toEqual([]);
		expect(body.capabilities.worker.status).toBe("available");
	});

	it("DNS 502 → dns.status unavailable; DNS 429 → HTTP 429", async () => {
		const cf = seed();
		cf.failNext("/dns_records", { status: 502 });
		const a = await get<ZoneDetailResponse>(`/zones/${ZA}/hosts`);
		expect(a.body.dns.status).toBe("unavailable");
		cf.failNext("/dns_records", { status: 429 });
		const b = await get<ZoneDetailResponse>(`/zones/${ZA}/hosts?refresh=true`);
		expect(b.res.status).toBe(429);
		expect(b.res.headers.get("retry-after")).toBe("30");
	});

	it("unknown zone → 404 zone_not_found; refused zone → 403", async () => {
		const cf = seed();
		const a = await get<{ code: string }>(`/zones/${ZC}/hosts`);
		expect(a.res.status).toBe(404);
		expect(a.body.code).toBe("zone_not_found");
		cf.zone(ZA).deny.add("zone");
		const b = await get<{ code: string }>(`/zones/${ZA}/hosts`);
		expect(b.res.status).toBe(403);
		expect(b.body.code).toBe("cloudflare_permission_missing");
	});

	it("caches hosts and capabilities; refresh=true reads again", async () => {
		const cf = seed();
		await get(`/zones/${ZA}/hosts`);
		const n = cf.calls.length;
		await get(`/zones/${ZA}/hosts`);
		expect(cf.calls.length).toBe(n + 1); // getZone only
		await get(`/zones/${ZA}/hosts?refresh=true`);
		expect(cf.calls.length).toBe(n + 1 + n);
	});
});

describe("?hostname= check (03 §3.4)", () => {
	const seed = () =>
		fakeCloudflare([
			{
				id: ZA,
				name: "example.org",
				plan: "pro",
				dns: [
					{ type: "A", name: "cdn.example.org", proxied: true },
					{ type: "CNAME", name: "*.example.org", proxied: true },
					{ type: "CNAME", name: "*.b.example.org", proxied: true },
					{ type: "A", name: "plain.example.org", proxied: false },
					{ type: "TXT", name: "txt.example.org", proxied: false },
				],
			},
			{ id: ZB, name: "test", plan: "pro" },
		]);
	const check = async (zone: string, h: string) =>
		(
			await get<ZoneDetailResponse>(
				`/zones/${zone}/hosts?hostname=${encodeURIComponent(h)}`,
			)
		).body.check;

	it.each([
		["cdn.example.org", "ok", "cdn.example.org"],
		["CDN.Example.org", "ok", "cdn.example.org"],
		["x.example.org", "wildcard", "*.example.org"],
		["a.b.example.org", "wildcard", "*.b.example.org"],
		["deep.a.b.example.org", "wildcard", "*.b.example.org"],
		["plain.example.org", "not_proxied", "plain.example.org"],
		["txt.example.org", "no_record", null],
		["example.org", "no_record", null],
		["cdn.example.net", "outside_zone", null],
	])("%s → %s", async (h, status, coveredBy) => {
		seed();
		expect(await check(ZA, h)).toMatchObject({ status, coveredBy });
	});

	it("an unproxiable record is not_proxiable", async () => {
		const cf = seed();
		cf.mutate((z) => {
			for (const d of z.get(ZA)?.dns ?? [])
				if (d.name === "plain.example.org") d.proxiable = false;
		});
		expect(await check(ZA, "plain.example.org")).toMatchObject({
			status: "not_proxiable",
		});
	});

	it("the admin hostname and bucket origins are reserved", async () => {
		seed();
		expect((await check(ZB, "admin.test"))?.status).toBe("reserved");
		expect((await check(ZB, "web-origin.test"))?.status).toBe("reserved");
	});

	it("a failed DNS read is status unknown; a malformed name is 422 invalid_route", async () => {
		const cf = seed();
		// The first fault hits the host list, the second the targeted check.
		cf.failNext(`GET /zones/${ZA}/dns_records`, { status: 502 });
		cf.failNext(`GET /zones/${ZA}/dns_records`, { status: 502 });
		expect((await check(ZA, "cdn.example.org"))?.status).toBe("unknown");
		const res = await call("GET", `/zones/${ZA}/hosts?hostname=a%2Fb`, {
			as: SERVICE,
		});
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({
			code: "invalid_route",
			details: { reason: "invalid_hostname" },
		});
	});
});

describe("zoneCapabilities (03 §3.5)", () => {
	const caps = async (
		seed: ZoneSeed,
		prep: (cf: FakeCloudflare) => void = () => {},
	) => {
		const cf = fakeCloudflare([seed]);
		prep(cf);
		const api = cloudflareApi(env, new Budget(100), () => {});
		return zoneCapabilities(api, loadConfig(env), await api.getZone(seed.id));
	};
	const pick = (c: Capability) => [
		c.status,
		c.reason,
		c.permission,
		c.used,
		c.limit,
	];
	const snippets = (n: number) => (cf: FakeCloudflare) => {
		for (let i = 0; i < n; i++)
			cf.zone(ZA).snippets.set(`s${i}`, {
				files: { "a.js": "" },
				main: "a.js",
			});
	};
	const routes = (n: number) => (cf: FakeCloudflare) => {
		for (let i = 0; i < n; i++)
			cf.zone(ZA).routes.push({ id: `r${i}`, pattern: `h${i}.example.org/*` });
	};
	const Z = { id: ZA, name: "example.org" };

	it.each<
		[
			string,
			Parameters<typeof caps>[0],
			((cf: FakeCloudflare) => void) | undefined,
			unknown[],
		]
	>([
		[
			"zone not active",
			{ ...Z, plan: "pro" },
			(cf) => {
				cf.zone(ZA).zone.status = "pending";
			},
			["unavailable", "zone_not_active", null, null, null],
		],
		[
			"other account",
			{ ...Z, plan: "pro", accountId: OTHER },
			undefined,
			["unavailable", "other_account", null, null, null],
		],
		[
			"routes 403",
			{ ...Z, plan: "pro", deny: ["routes.read"] },
			undefined,
			["unavailable", "permission", "Workers Routes Read", null, null],
		],
		[
			"routes 429",
			{ ...Z, plan: "pro" },
			(cf) => cf.failNext("workers/routes", { status: 429 }),
			["unknown", "transient", null, null, null],
		],
		[
			"routes network",
			{ ...Z, plan: "pro" },
			(cf) => cf.failNext("workers/routes", "network"),
			["unknown", "transient", null, null, null],
		],
		[
			"routes 400",
			{ ...Z, plan: "pro" },
			(cf) => cf.failNext("workers/routes", { status: 400 }),
			["unknown", "rejected", null, null, null],
		],
		[
			"route quota full",
			{ ...Z, plan: "pro" },
			routes(1000),
			["available", null, null, 1000, 1000],
		],
		[
			"routes readable",
			{ ...Z, plan: "pro" },
			routes(3),
			["available", null, null, 3, 1000],
		],
	])("worker: %s", async (_, seed, prep, want) => {
		const r = await caps(seed, prep);
		expect(pick(r.caps.worker)).toEqual(want);
		expect(r.caps.worker.write).toBe("checked_at_apply");
		if (want[2] === null && want[1] === "rejected")
			expect(r.caps.worker.message).toContain("HTTP 400");
		if (want[3] === 1000)
			expect(r.caps.worker.message).toContain("quota is full");
	});

	it.each<
		[
			string,
			Parameters<typeof caps>[0],
			((cf: FakeCloudflare) => void) | undefined,
			unknown[],
		]
	>([
		[
			"any plan, 502",
			{ ...Z, plan: "pro" },
			(cf) => cf.failNext("/snippets", { status: 502 }),
			["unknown", "transient", null, null, null],
		],
		[
			"free, 429",
			{ ...Z, plan: "free" },
			(cf) => cf.failNext("/snippets", { status: 429 }),
			["unknown", "transient", null, null, null],
		],
		[
			"free, forbidden",
			{ ...Z, plan: "free", snippetsMode: "forbidden" },
			undefined,
			["unavailable", "plan", null, null, null],
		],
		[
			"free, 400",
			{ ...Z, plan: "free" },
			(cf) => cf.failNext("/snippets", { status: 400 }),
			["unavailable", "plan", null, null, null],
		],
		[
			"free, 404",
			{ ...Z, plan: "free" },
			(cf) => cf.failNext("/snippets", { status: 404 }),
			["unavailable", "plan", null, null, null],
		],
		[
			"free, empty list",
			{ ...Z, plan: "free", snippetsMode: "empty" },
			undefined,
			["unavailable", "plan", null, null, null],
		],
		[
			"free, snippets exist",
			{ ...Z, plan: "free" },
			snippets(1),
			["available", null, null, 1, null],
		],
		[
			"pro, 403",
			{ ...Z, plan: "pro", deny: ["snippets.read"] },
			undefined,
			["unavailable", "permission", "Snippets Write", null, null],
		],
		[
			"pro, full",
			{ ...Z, plan: "pro" },
			snippets(25),
			["unavailable", "quota", null, 25, 25],
		],
		[
			"business, room",
			{ ...Z, plan: "business" },
			snippets(3),
			["available", null, null, 3, 50],
		],
		[
			"enterprise, empty",
			{ ...Z, plan: "enterprise" },
			undefined,
			["available", null, null, 0, 300],
		],
		[
			"no plan, 403",
			{ ...Z, plan: null, deny: ["snippets.read"] },
			undefined,
			["unavailable", "permission_or_plan", "Snippets Write", null, null],
		],
		[
			"no plan, 200",
			{ ...Z, plan: null },
			snippets(3),
			["available", null, null, 3, null],
		],
		[
			"pro, 400",
			{ ...Z, plan: "pro" },
			(cf) => cf.failNext("/snippets", { status: 400 }),
			["unknown", "rejected", null, null, null],
		],
		[
			"no plan, 404",
			{ ...Z, plan: null },
			(cf) => cf.failNext("/snippets", { status: 404 }),
			["unknown", "rejected", null, null, null],
		],
	])("snippet: %s", async (_, seed, prep, want) => {
		const r = await caps(seed, prep);
		expect(pick(r.caps.snippet)).toEqual(want);
	});

	it("messages name the operator action; snippets are listed across pages", async () => {
		const full = await caps({ ...Z, plan: "pro" }, snippets(25));
		expect(full.snippets).toHaveLength(25);
		expect(full.caps.snippet.message).toBe(
			"The zone already has 25 of 25 snippets.",
		);
		const free = await caps({ ...Z, plan: "free", snippetsMode: "forbidden" });
		expect(free.caps.snippet.message).toMatch(/plan/);
		const perm = await caps({ ...Z, plan: "pro", deny: ["snippets.read"] });
		expect(perm.caps.snippet.message).toContain('"Snippets: Edit"');
	});

	it("recommendedMode: snippet on a paid plan, else worker, else null", async () => {
		expect((await caps({ ...Z, plan: "pro" })).caps.recommendedMode).toBe(
			"snippet",
		);
		expect(
			(await caps({ ...Z, plan: null }, snippets(1))).caps.recommendedMode,
		).toBe("worker");
		expect(
			(await caps({ ...Z, plan: "free", snippetsMode: "forbidden" })).caps
				.recommendedMode,
		).toBe("worker");
		expect(
			(
				await caps({
					...Z,
					plan: "free",
					snippetsMode: "forbidden",
					accountId: OTHER,
				})
			).caps.recommendedMode,
		).toBeNull();
	});
});
