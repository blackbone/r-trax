import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
	type CfAction,
	CfApiError,
	type CfFailure,
	cloudflareApi,
	toApiError,
} from "../../worker/cloudflare";
import { ApiError } from "../../worker/errors";
import { Budget, BudgetExhausted } from "../../worker/operations";
import { type Fault, fakeCloudflare } from "../helpers/cloudflare";
import { network } from "../helpers/network";

const Z = "a".repeat(32);
const API = "https://api.cloudflare.com/client/v4";

function client(budget = new Budget(100)) {
	const lines: string[] = [];
	const api = cloudflareApi(env, budget, (level, event, fields) =>
		lines.push(JSON.stringify({ level, event, ...fields })),
	);
	return { api, lines, budget };
}

async function failure(p: Promise<unknown>): Promise<CfApiError> {
	const e = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(e).toBeInstanceOf(CfApiError);
	return e as CfApiError;
}

const seed = () =>
	fakeCloudflare([
		{
			id: Z,
			name: "example.org",
			plan: "pro",
			dns: [
				{ type: "A", name: "example.org", proxied: true },
				{ type: "AAAA", name: "example.org", proxied: true },
				{ type: "CNAME", name: "cdn.example.org", proxied: true },
				{ type: "TXT", name: "txt.example.org", proxied: false },
				{ type: "MX", name: "example.org", proxied: false },
				{ type: "A", name: "*.example.org", proxied: true },
			],
			routes: [{ pattern: "cdn.example.org/*" }],
		},
		{ id: "b".repeat(32), name: "example.net", plan: "Business" },
		{ id: "c".repeat(32), name: "example.com", plan: "platinum" },
	]);

describe("cloudflare client: surface (03 §2.1)", () => {
	it("listZones pages with per_page 50 and normalises planLegacyId", async () => {
		const cf = seed();
		const { api } = client();
		const p1 = await api.listZones(1);
		expect(cf.calls[0].search).toBe(
			"?page=1&per_page=50&order=name&direction=asc",
		);
		expect(p1.totalPages).toBe(3);
		expect(p1.zones).toEqual([
			{
				id: Z,
				name: "example.org",
				status: "active",
				account: { id: env.CF_ACCOUNT_ID, name: "Example" },
				planLegacyId: "pro",
			},
		]);
		expect((await api.listZones(2)).zones[0].planLegacyId).toBe("business");
		expect((await api.listZones(3)).zones[0].planLegacyId).toBeNull();
		cf.zone(Z).zone.plan = undefined;
		expect((await api.listZones(1)).zones[0].planLegacyId).toBeNull();
	});

	it("listZones without result_info.total_pages counts one page", async () => {
		network.use(
			http.get(`${API}/zones`, () =>
				HttpResponse.json({ success: true, errors: [], result: [] }),
			),
		);
		expect(await client().api.listZones(1)).toEqual({
			zones: [],
			totalPages: 1,
		});
	});

	it("getZone returns one zone", async () => {
		seed();
		expect((await client().api.getZone(Z)).name).toBe("example.org");
	});

	it("listDnsRecords walks every cursor page and ends with null", async () => {
		const cf = seed();
		const { api } = client();
		const names: string[] = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const r = await api.listDnsRecords(Z, { cursor });
			names.push(...r.records.map((d) => `${d.type} ${d.name}`));
			cursor = r.cursor;
			pages++;
		} while (cursor !== null);
		expect(pages).toBe(3);
		expect(names).toHaveLength(6);
		expect(names).toContain("MX example.org");
		expect(cf.calls[0].search).toBe("?per_page=500&cursor=");
		expect(cf.calls[1].search).toBe("?per_page=500&cursor=2");
	});

	it("listDnsRecords by name uses name.exact, one page, no cursor", async () => {
		const cf = seed();
		const r = await client().api.listDnsRecords(Z, { name: "example.org" });
		expect(cf.calls[0].search).toBe("?name.exact=example.org&per_page=100");
		expect(r.cursor).toBeNull();
		expect(r.records.map((d) => d.type).sort()).toEqual(["A", "AAAA", "MX"]);
		expect(r.records[0]).toEqual({
			id: expect.any(String),
			type: "A",
			name: "example.org",
			proxied: true,
			proxiable: true,
		});
	});

	it("routes: list (script null), create, delete; delete of a missing route resolves", async () => {
		const cf = seed();
		const { api } = client();
		expect(await api.listRoutes(Z)).toEqual([
			{ id: expect.any(String), pattern: "cdn.example.org/*", script: null },
		]);
		const r = await api.createRoute(Z, "cdn.example.org/files/*", "r-trax");
		expect(r).toEqual({
			id: expect.any(String),
			pattern: "cdn.example.org/files/*",
			script: "r-trax",
		});
		await api.deleteRoute(Z, r.id);
		expect(cf.zone(Z).routes).toHaveLength(1);
		await expect(api.deleteRoute(Z, r.id)).resolves.toBeUndefined();
	});

	it("snippets: put, list with paging, get content, delete; missing → null / resolves", async () => {
		const cf = seed();
		const { api } = client();
		const pkg = {
			mainModule: "snippet.js",
			files: {
				"snippet.js": 'import "./route.js";\nexport default {};\n',
				"route.js": "export const x = 1;\n",
			},
		};
		for (const n of ["rtrax_a", "rtrax_b", "rtrax_c"])
			await api.putSnippet(Z, n, pkg);
		expect(cf.zone(Z).snippets.get("rtrax_a")).toEqual({
			files: pkg.files,
			main: "snippet.js",
		});
		const p1 = await api.listSnippets(Z, 1);
		expect(cf.calls.at(-1)?.search).toBe("?page=1");
		expect(p1).toEqual({ names: ["rtrax_a", "rtrax_b"], totalPages: 2 });
		expect((await api.listSnippets(Z, 2)).names).toEqual(["rtrax_c"]);
		expect(await api.getSnippet(Z, "rtrax_b")).toEqual(pkg);
		expect(await api.getSnippet(Z, "missing")).toBeNull();
		await api.deleteSnippet(Z, "rtrax_b");
		expect(await api.getSnippet(Z, "rtrax_b")).toBeNull();
		await expect(api.deleteSnippet(Z, "rtrax_b")).resolves.toBeUndefined();
	});

	it("snippet rules: ordered read; PUT never sends id / last_updated and always sends enabled", async () => {
		const cf = seed();
		const { api } = client();
		const pkg = { mainModule: "m.js", files: { "m.js": "export default {};" } };
		await api.putSnippet(Z, "one", pkg);
		await api.putSnippet(Z, "two", pkg);
		let sent: unknown;
		network.use(
			http.put(
				`${API}/zones/${Z}/snippets/snippet_rules`,
				async ({ request }) => {
					sent = await request.clone().json();
				},
			),
		);
		const written = await api.putSnippetRules(Z, [
			{
				id: "f".repeat(32),
				last_updated: "2026-01-01T00:00:00Z",
				snippet_name: "two",
				expression: 'http.host eq "b.example.org"',
				description: "r-trax",
				enabled: false,
			},
			{
				snippet_name: "one",
				expression: "true",
				description: "",
				enabled: true,
			},
		]);
		expect(sent).toEqual({
			rules: [
				{
					expression: 'http.host eq "b.example.org"',
					snippet_name: "two",
					description: "r-trax",
					enabled: false,
				},
				{
					expression: "true",
					snippet_name: "one",
					description: "",
					enabled: true,
				},
			],
		});
		expect(written.map((r) => r.snippet_name)).toEqual(["two", "one"]);
		const read = await api.getSnippetRules(Z);
		expect(read.map((r) => [r.snippet_name, r.enabled])).toEqual([
			["two", false],
			["one", true],
		]);
		expect(read[0].id).toMatch(/^[0-9a-f]{32}$/);
		expect(cf.zone(Z).rules).toHaveLength(2);
	});

	it("an empty rule list is sent as DELETE and returns []", async () => {
		const cf = seed();
		const { api } = client();
		await api.putSnippet(Z, "one", {
			mainModule: "m.js",
			files: { "m.js": "" },
		});
		await api.putSnippetRules(Z, [
			{
				snippet_name: "one",
				expression: "true",
				description: "",
				enabled: true,
			},
		]);
		expect(await api.putSnippetRules(Z, [])).toEqual([]);
		expect(cf.calls.at(-1)?.method).toBe("DELETE");
		expect(cf.zone(Z).rules).toEqual([]);
	});

	it('rules result null reads as []; a missing description reads as ""', async () => {
		network.use(
			http.get(`${API}/zones/${Z}/snippets/snippet_rules`, () =>
				HttpResponse.json({ success: true, errors: [], result: null }),
			),
		);
		const { api } = client();
		expect(await api.getSnippetRules(Z)).toEqual([]);
		network.use(
			http.get(`${API}/zones/${Z}/snippets/snippet_rules`, () =>
				HttpResponse.json({
					success: true,
					errors: [],
					result: [{ snippet_name: "a", expression: "true" }],
				}),
			),
		);
		expect(await api.getSnippetRules(Z)).toEqual([
			{
				snippet_name: "a",
				expression: "true",
				description: "",
				enabled: false,
			},
		]);
	});
});

describe("cloudflare client: error classification (03 §2.2)", () => {
	const cases: [string, Fault, CfFailure, number][] = [
		["network failure", "network", "unavailable", 0],
		["HTTP 429", { status: 429 }, "rate_limited", 429],
		["HTTP 502", { status: 502 }, "unavailable", 502],
		["HTTP 401", { status: 401, code: 10000 }, "permission", 401],
		["HTTP 403", { status: 403, code: 9109 }, "permission", 403],
		["HTTP 404", { status: 404, code: 7003 }, "not_found", 404],
		["HTTP 400", { status: 400, code: 1004 }, "rejected", 400],
	];
	for (const [name, fault, want, status] of cases)
		it(`${name} → ${want}`, async () => {
			const cf = seed();
			cf.failNext("GET /zones", fault);
			const e = await failure(client().api.getZone(Z));
			expect(e.failure).toBe(want);
			expect(e.status).toBe(status);
			expect(e).toMatchObject({ action: "zone.get", zoneId: Z, write: false });
		});

	it("429 takes Retry-After without reading the body, defaults to 60, clamps to 1..600", async () => {
		const cf = seed();
		cf.failNext("GET", { status: 429 });
		expect((await failure(client().api.getZone(Z))).retryAfterSeconds).toBe(30);
		for (const [h, want] of [
			[null, 60],
			["soon", 60],
			["0", 60],
			["100000", 600],
			["7", 7],
		] as const) {
			network.use(
				http.get(`${API}/zones/${Z}`, () =>
					h === null
						? new HttpResponse("{", { status: 429 })
						: new HttpResponse("{", {
								status: 429,
								headers: { "retry-after": h },
							}),
				),
			);
			expect((await failure(client().api.getZone(Z))).retryAfterSeconds).toBe(
				want,
			);
		}
	});

	it("keeps the envelope's error codes", async () => {
		const cf = seed();
		cf.zone(Z).deny.add("dns");
		const e = await failure(client().api.listDnsRecords(Z, { cursor: null }));
		expect(e).toMatchObject({
			failure: "permission",
			status: 403,
			codes: [10000],
		});
		cf.zone(Z).deny.add("zone");
		expect((await failure(client().api.getZone(Z))).codes).toEqual([9109]);
	});

	it("a write without permission is a permission failure flagged as a write", async () => {
		const cf = seed();
		cf.zone(Z).deny.add("routes.write");
		const { api } = client();
		await api.listRoutes(Z);
		const e = await failure(
			api.createRoute(Z, "cdn.example.org/x/*", "r-trax"),
		);
		expect(e).toMatchObject({
			failure: "permission",
			action: "routes.create",
			write: true,
		});
	});

	it("duplicate route pattern (409) is rejected with its codes", async () => {
		seed();
		const e = await failure(
			client().api.createRoute(Z, "cdn.example.org/*", "r-trax"),
		);
		expect(e).toMatchObject({
			failure: "rejected",
			status: 409,
			codes: [10020],
		});
	});

	it("2xx with success false, a non-JSON body or an unexpected shape is rejected", async () => {
		const { api } = client();
		network.use(
			http.get(`${API}/zones/${Z}`, () =>
				HttpResponse.json({
					success: false,
					errors: [{ code: 1 }],
					result: null,
				}),
			),
		);
		expect(await failure(api.getZone(Z))).toMatchObject({
			failure: "rejected",
			codes: [1],
		});
		network.use(
			http.get(`${API}/zones/${Z}`, () => new HttpResponse("<html>")),
		);
		expect((await failure(api.getZone(Z))).failure).toBe("rejected");
		network.use(
			http.get(`${API}/zones/${Z}/workers/routes`, () =>
				HttpResponse.json({ success: true, errors: [], result: { id: 1 } }),
			),
		);
		expect((await failure(api.listRoutes(Z))).failure).toBe("rejected");
		network.use(
			http.get(
				`${API}/zones/${Z}/snippets/x/content`,
				() => new HttpResponse("code"),
			),
		);
		expect((await failure(api.getSnippet(Z, "x"))).failure).toBe("rejected");
	});

	it("404 on a write that does not resolve 404 is not_found", async () => {
		seed();
		const e = await failure(
			client().api.putSnippet("d".repeat(32), "x", {
				mainModule: "m.js",
				files: { "m.js": "" },
			}),
		);
		expect(e).toMatchObject({
			failure: "not_found",
			action: "snippets.put",
			write: true,
		});
	});
});

describe("toApiError", () => {
	const err = (
		failure: CfFailure,
		action: CfAction,
		extra: Partial<{
			status: number;
			codes: number[];
			retryAfterSeconds: number;
		}> = {},
	) =>
		toApiError(
			new CfApiError(
				{
					failure,
					status: extra.status ?? 403,
					codes: extra.codes ?? [],
					retryAfterSeconds: extra.retryAfterSeconds,
				},
				{ action, zoneId: Z, write: false },
			),
		);

	it("permission → 403 cloudflare_permission_missing naming the permission", () => {
		const permissions: [CfAction, string][] = [
			["zones.list", "Zone Read"],
			["zone.get", "Zone Read"],
			["dns.list", "DNS Read"],
			["routes.list", "Workers Routes Read"],
			["routes.create", "Workers Routes Write"],
			["routes.delete", "Workers Routes Write"],
			["snippets.list", "Snippets Read"],
			["snippets.get", "Snippets Read"],
			["rules.get", "Snippets Read"],
			["snippets.put", "Snippets Write"],
			["snippets.delete", "Snippets Write"],
			["rules.put", "Snippets Write"],
		];
		for (const [action, permission] of permissions) {
			const e = err("permission", action, { codes: [10000] });
			expect(e).toBeInstanceOf(ApiError);
			expect(e.status).toBe(403);
			expect(e.code).toBe("cloudflare_permission_missing");
			expect(e.details).toEqual({
				permission,
				zoneId: Z,
				cfStatus: 403,
				cfCodes: [10000],
			});
			expect(e.message).toContain(permission);
		}
	});

	it("rate_limited → 429 with Retry-After", () => {
		const e = err("rate_limited", "rules.put", {
			status: 429,
			retryAfterSeconds: 30,
		});
		expect([e.status, e.code, e.retryAfterSeconds]).toEqual([
			429,
			"rate_limited",
			30,
		]);
	});

	it("unavailable → 503 provider_unavailable with Retry-After 5", () => {
		const e = err("unavailable", "routes.list", { status: 0 });
		expect([e.status, e.code, e.retryAfterSeconds]).toEqual([
			503,
			"provider_unavailable",
			5,
		]);
		expect(e.details).toEqual({ cfStatus: 0 });
	});

	it("rejected → 502 provider_rejected with zone, status and codes", () => {
		const e = err("rejected", "routes.create", { status: 409, codes: [10020] });
		expect([e.status, e.code]).toEqual([502, "provider_rejected"]);
		expect(e.details).toEqual({ zoneId: Z, cfStatus: 409, cfCodes: [10020] });
	});

	it("not_found → zone_not_found for zone-scoped reads, provider_rejected otherwise", () => {
		for (const a of [
			"zone.get",
			"dns.list",
			"routes.list",
			"snippets.list",
			"rules.get",
		] as const) {
			const e = err("not_found", a, { status: 404 });
			expect([e.status, e.code, e.details]).toEqual([
				404,
				"zone_not_found",
				{ zoneId: Z },
			]);
		}
		for (const a of [
			"zones.list",
			"routes.create",
			"snippets.get",
			"snippets.put",
			"rules.put",
		] as const)
			expect(err("not_found", a, { status: 404 }).code).toBe(
				"provider_rejected",
			);
	});
});

describe("cloudflare client: budget, logging, setup", () => {
	it("takes one budget unit before each call; an exhausted budget sends nothing", async () => {
		const cf = seed();
		const { api, budget } = client(new Budget(2));
		await api.getZone(Z);
		expect(budget.left).toBe(1);
		await api.listRoutes(Z);
		expect(budget.left).toBe(0);
		await expect(api.listRoutes(Z)).rejects.toBeInstanceOf(BudgetExhausted);
		expect(cf.calls).toHaveLength(2);
	});

	it("a failed call also consumes its unit", async () => {
		const cf = seed();
		cf.failNext("GET", "network");
		const { api, budget } = client(new Budget(5));
		await failure(api.getZone(Z));
		expect(budget.left).toBe(4);
	});

	it("logs one cf.call line per call with the path template and never the token", async () => {
		const cf = seed();
		cf.zone(Z).deny.add("dns");
		const { api, lines } = client();
		await api.getZone(Z);
		await failure(api.listDnsRecords(Z, { name: "secret.example.org" }));
		await api.putSnippet(Z, "one", {
			mainModule: "m.js",
			files: { "m.js": "SNIPPET_BODY" },
		});
		expect(lines).toHaveLength(3);
		const parsed = lines.map((l) => JSON.parse(l));
		expect(parsed[0]).toMatchObject({
			level: "info",
			event: "cf.call",
			method: "GET",
			path: "/zones/:zone",
			status: 200,
		});
		expect(parsed[1]).toMatchObject({
			level: "warn",
			path: "/zones/:zone/dns_records",
			status: 403,
			cfCodes: "10000",
			failure: "permission",
		});
		expect(typeof parsed[1].durationMs).toBe("number");
		for (const l of lines) {
			expect(l).not.toContain("test-token");
			expect(l).not.toContain(Z);
			expect(l).not.toContain("secret.example.org");
			expect(l).not.toContain("SNIPPET_BODY");
		}
	});

	it("sends the token as a bearer header", async () => {
		let auth: string | null = null;
		network.use(
			http.get(`${API}/zones/${Z}/workers/routes`, ({ request }) => {
				auth = request.headers.get("authorization");
				return HttpResponse.json({ success: true, errors: [], result: [] });
			}),
		);
		await client().api.listRoutes(Z);
		expect(auth).toBe("Bearer test-token");
	});

	it("missing CF_API_TOKEN → setup_incomplete naming only the variable", () => {
		const e = (() => {
			try {
				cloudflareApi(
					{ ...env, CF_API_TOKEN: "" } as Env,
					new Budget(1),
					() => {},
				);
			} catch (e) {
				return e;
			}
		})() as ApiError;
		expect(e).toBeInstanceOf(ApiError);
		expect([e.status, e.code, e.details]).toEqual([
			503,
			"setup_incomplete",
			{ missing: ["CF_API_TOKEN"] },
		]);
	});
});

describe("fake Cloudflare", () => {
	it("refuses rule bodies with id, unknown snippets; normalize collapses spaces", async () => {
		fakeCloudflare([{ id: Z, name: "example.org", plan: "pro" }], {
			normalize: true,
		});
		const { api } = client();
		await api.putSnippet(Z, "one", {
			mainModule: "m.js",
			files: { "m.js": "" },
		});
		const res = await fetch(`${API}/zones/${Z}/snippets/snippet_rules`, {
			method: "PUT",
			headers: { authorization: "Bearer test-token" },
			body: JSON.stringify({
				rules: [{ id: "x", snippet_name: "one", expression: "true" }],
			}),
		});
		expect(res.status).toBe(400);
		expect(
			(
				await failure(
					api.putSnippetRules(Z, [
						{
							snippet_name: "nope",
							expression: "true",
							description: "",
							enabled: true,
						},
					]),
				)
			).status,
		).toBe(400);
		const [r] = await api.putSnippetRules(Z, [
			{
				snippet_name: "one",
				expression: "a  eq   b",
				description: "",
				enabled: true,
			},
		]);
		expect(r.expression).toBe("a eq b");
	});

	it("Free zone modes: forbidden refuses every Snippets call, empty lists nothing", async () => {
		fakeCloudflare([
			{ id: Z, name: "example.org", plan: "free", snippetsMode: "forbidden" },
			{
				id: "e".repeat(32),
				name: "example.net",
				plan: "free",
				snippetsMode: "empty",
			},
		]);
		const { api } = client();
		expect((await failure(api.listSnippets(Z, 1))).failure).toBe("permission");
		expect(await api.listSnippets("e".repeat(32), 1)).toEqual({
			names: [],
			totalPages: 1,
		});
		expect(
			(
				await failure(
					api.putSnippet("e".repeat(32), "x", {
						mainModule: "m.js",
						files: { "m.js": "" },
					}),
				)
			).failure,
		).toBe("permission");
	});

	it("mutate edits state and probe answers 404 with or without the marker", async () => {
		const cf = seed();
		cf.mutate((zones) => {
			zones.get(Z)?.routes.push({
				id: "r1",
				pattern: "x.example.org/*",
				script: "other",
			});
		});
		expect((await client().api.listRoutes(Z)).map((r) => r.script)).toEqual([
			null,
			"other",
		]);
		cf.probe("cdn.example.org", "trk_1");
		const res = await fetch("https://cdn.example.org/files/x");
		expect([res.status, res.headers.get("x-rtrax-track")]).toEqual([
			404,
			"trk_1",
		]);
		expect(cf.probes).toEqual(["https://cdn.example.org/files/x"]);
	});
});
