// Snippet-mode apply against the fake Cloudflare API (design 03 §9, §10.2, §10.3, §11 snippets-apply).
import { env } from "cloudflare:workers";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";
import { serveOrigin } from "../helpers/origin";
import type { Err, Op } from "../helpers/publish";
import {
	create,
	input,
	ORIGIN,
	opOf,
	patch,
	proceed,
	readySnippet as ready,
	reconcile,
	ripen,
	settle,
	snippetZone as setup,
	snip,
	snippetOf,
	TZONE,
	track,
	validate,
	writes,
	zones,
} from "../helpers/tracks";

serveJwks();

const W = "r-trax";
const statuses = async (id: string) =>
	(
		await env.DB.prepare(
			"SELECT details FROM history WHERE track_id = ?1 AND action = 'track.apply' ORDER BY id",
		)
			.bind(id)
			.all<{ details: string }>()
	).results.map((r) => JSON.parse(r.details).routeStatus);
describe("create", () => {
	it("installs code and one enabled rule after the foreign rules; marker probe → verified", async () => {
		const cf = setup();
		cf.mutate((z) => {
			const zone = z.get(TZONE);
			if (!zone) return;
			for (const n of ["foreign_a", "foreign_b"]) {
				zone.snippets.set(n, { files: { "m.js": "x" }, main: "m.js" });
				zone.rules.push({
					id: n,
					snippet_name: n,
					expression: `http.host eq "${n}.example.org"`,
					description: "",
					enabled: true,
					last_updated: "",
				});
			}
		});
		const op = await ready(cf, { id: "s1", hostname: "h1.example.org" });
		expect(op.state).toBe("succeeded");
		expect(op.result).toMatchObject({
			routeStatus: "verified",
			probe: { state: "verified", attempts: 1, reason: null },
		});
		const t = await track("s1");
		const name = snippetOf(t);
		expect(name).toMatch(/^rtrax_h1_example_org_/);
		const z = cf.zone(TZONE);
		expect(z.rules.map((r) => [r.snippet_name, r.enabled])).toEqual([
			["foreign_a", true],
			["foreign_b", true],
			[name, true],
		]);
		expect(z.rules[2].expression).toBe('http.host eq "h1.example.org"');
		expect([...z.snippets.keys()]).toContain(name);
		expect(t).toMatchObject({
			routeStatus: "verified",
			ready: true,
			appliedRevision: 1,
			templateOutdated: false,
		});
		expect(t.live).toEqual(t.config);
		expect(t.resources.map((r) => [r.kind, r.ownership, r.check])).toEqual([
			["snippet", "managed", "ok"],
			["snippet_rule", "managed", "ok"],
		]);
		expect(cf.probes).toEqual(["https://h1.example.org/~v/rtrax-probe/probe"]);
		expect(cf.calls.some((c) => c.path.includes("workers/routes"))).toBe(false);
	});

	it("passes pending → applying → propagating → accepted after two probes without a marker", async () => {
		const cf = setup();
		await env.R2_WEB.put("s2/current", "v1");
		cf.probe("h2.example.org", null);
		const r = await create(snip({ id: "s2", hostname: "h2.example.org" }));
		let op = r.operation as Op;
		const seen = new Set<string>([r.track.routeStatus]);
		for (let i = 0; i < 10 && cf.probes.length === 0; i++) {
			op = await proceed(op.id);
			seen.add((await track("s2")).routeStatus);
		}
		expect(op).toMatchObject({ state: "running", retryAfterSeconds: 10 });
		expect((await track("s2")).routeStatus).toBe("propagating");
		// A continue before retry_at makes no call.
		const before = cf.calls.length + cf.probes.length;
		await call("POST", `/operations/${op.id}/continue`, { as: SERVICE });
		expect(cf.calls.length + cf.probes.length).toBe(before);
		op = await settle(op);
		expect(op.result).toMatchObject({
			routeStatus: "accepted",
			probe: { state: "unconfirmed", attempts: 2, reason: "no_marker" },
		});
		expect(cf.probes).toHaveLength(2);
		expect([...seen]).toEqual(
			expect.arrayContaining(["pending", "propagating"]),
		);
		expect(await statuses("s2")).toEqual(["accepted"]);
	});
});

describe("origin check", () => {
	it("an origin serving another bucket or redirecting → origin_mismatch before any Snippets write", async () => {
		const cf = fakeCloudflare(zones({ plan: "pro" }));
		await env.R2_WEB.put("o1/current", "v1");
		serveOrigin(ORIGIN, env.R2_WEB, () =>
			HttpResponse.text("", { status: 200, headers: { etag: '"other"' } }),
		);
		const v = await validate(snip({ id: "o1", hostname: "h3.example.org" }));
		expect(v.issues).toEqual([
			expect.objectContaining({
				code: "origin_mismatch",
				details: { binding: "R2_WEB", cfStatus: 200 },
			}),
		]);
		serveOrigin(
			ORIGIN,
			env.R2_WEB,
			() => new HttpResponse(null, { status: 302, headers: { location: "/" } }),
		);
		const res = await call("POST", "/tracks", {
			as: SERVICE,
			body: snip({ id: "o1", hostname: "h3.example.org" }),
		});
		expect(res.status).toBe(422);
		expect(await res.json<Err>()).toMatchObject({
			code: "origin_mismatch",
			details: { cfStatus: 302 },
		});
		expect(writes(cf)).toEqual([]);
	});

	it("an origin that changes after create fails the reconcile before any write", async () => {
		const cf = setup();
		await ready(cf, { id: "o2", hostname: "h4.example.org" });
		const before = writes(cf).length;
		serveOrigin(
			ORIGIN,
			env.R2_WEB,
			() => new HttpResponse(null, { status: 403 }),
		);
		const op = await reconcile("o2");
		expect(op).toMatchObject({
			state: "failed",
			error: { code: "origin_mismatch", details: { binding: "R2_WEB" } },
		});
		expect(writes(cf).length).toBe(before);
		expect((await track("o2")).routeStatus).toBe("error");
	});

	it("no pointer yet → accepted with origin_unverified; after the first activation reconcile → verified", async () => {
		const cf = setup();
		cf.probe("h5.example.org", "o3");
		const v = await validate(snip({ id: "o3", hostname: "h5.example.org" }));
		expect(v.warnings).toContainEqual(
			expect.objectContaining({
				code: "origin_mismatch",
				reason: "unverified",
			}),
		);
		const r = await create(snip({ id: "o3", hostname: "h5.example.org" }));
		const op = await settle(r.operation as Op);
		expect(op.result).toMatchObject({
			routeStatus: "accepted",
			probe: { state: "unconfirmed", reason: "origin_unverified" },
		});
		await env.R2_WEB.put("o3/current", "v1");
		const again = await settle(await reconcile("o3"));
		expect(again.result).toMatchObject({ routeStatus: "verified" });
		expect((await track("o3")).routeStatus).toBe("verified");
	});
});

describe("updates", () => {
	it("in-place update (index file): one snippet PUT, no rules PUT, live = new config", async () => {
		const cf = setup();
		await ready(cf, { id: "u1", hostname: "h6.example.org" });
		const before = cf.calls.length;
		const t = await track("u1");
		const res = await patch("u1", {
			expectedRevision: 1,
			delivery: { ...t.config.delivery, indexFile: "start.html" },
		});
		const op = await settle(await opOf(res));
		expect(op.state).toBe("succeeded");
		expect(writes(cf, before)).toEqual([
			`PUT /zones/${TZONE}/snippets/${snippetOf(t)}`,
		]);
		expect(op.result).toMatchObject({
			applied: [{ kind: "snippet", action: "updated" }],
			released: [],
		});
		const after = await track("u1");
		expect(after.live?.delivery.indexFile).toBe("start.html");
		expect(after.appliedRevision).toBe(2);
	});

	it("in-place update whose snippet PUT fails once is sent again, not taken as in sync", async () => {
		const cf = setup();
		await ready(cf, { id: "u1b", hostname: "h24.example.org" });
		const before = cf.calls.length;
		const t = await track("u1b");
		cf.failNext(/^PUT \/zones\/[^/]+\/snippets\/rtrax_/, { status: 502 });
		const res = await patch("u1b", {
			expectedRevision: 1,
			delivery: { ...t.config.delivery, indexFile: "start.html" },
		});
		const op = await settle(await opOf(res));
		expect(op.state).toBe("succeeded");
		const put = `PUT /zones/${TZONE}/snippets/${snippetOf(t)}`;
		expect(writes(cf, before)).toEqual([put, put]);
		const pkg = cf.zone(TZONE).snippets.get(snippetOf(t));
		expect(JSON.stringify(pkg?.files)).toContain("start.html");
	});

	it("a revision bump that does not touch the snippet's inputs makes no Snippets write", async () => {
		const cf = setup();
		await ready(cf, { id: "u2", hostname: "h7.example.org" });
		// The package carries no revision: the same config at revision 2 yields the same hash.
		await env.DB.prepare(
			"UPDATE tracks SET config_revision = 2 WHERE id = 'u2'",
		).run();
		const before = writes(cf).length;
		const op = await settle(await reconcile("u2"));
		expect(op.state).toBe("succeeded");
		expect(writes(cf).length).toBe(before);
		expect(op.result).toMatchObject({
			revision: 2,
			applied: [],
			released: [],
		});
		expect((await track("u2")).appliedRevision).toBe(2);
	});

	it("Snippet → Worker: release waits ROUTE_CACHE_SECONDS + 5 after accept, then removes rule and snippet", async () => {
		const cf = setup();
		await ready(cf, { id: "u3", hostname: "h8.example.org", mount: "/m/" });
		const t = await track("u3");
		const name = snippetOf(t);
		const res = await patch("u3", {
			expectedRevision: 1,
			delivery: { ...t.config.delivery, mode: "worker" },
		});
		let op = await opOf(res);
		for (
			let i = 0;
			i < 5 &&
			op.state === "running" &&
			(await track("u3")).live?.delivery.mode !== "worker";
			i++
		)
			op = await proceed(op.id);
		expect(op).toMatchObject({ state: "running", retryAfterSeconds: 5 });
		expect((await track("u3")).live?.delivery.mode).toBe("worker");
		const z = cf.zone(TZONE);
		expect(z.snippets.has(name)).toBe(true);
		expect(z.rules.some((r) => r.snippet_name === name)).toBe(true);
		op = await settle(op);
		expect(op.state).toBe("succeeded");
		expect(z.snippets.has(name)).toBe(false);
		expect(z.rules.some((r) => r.snippet_name === name)).toBe(false);
		expect(z.routes.map((r) => [r.pattern, r.script])).toEqual([
			["h8.example.org/m/*", W],
			["h8.example.org/m", W],
		]);
		expect(op.result).toMatchObject({
			released: [
				{ kind: "snippet_rule", key: name, action: "deleted" },
				{ kind: "snippet", key: name, action: "deleted" },
			],
		});
	});

	it("Worker → Snippet: rule installed and accepted, then the routes are released at once", async () => {
		const cf = setup();
		cf.probe("h9.example.org", "u4");
		await env.R2_WEB.put("u4/current", "v1");
		const r = await create(input({ id: "u4", hostname: "h9.example.org" }));
		await settle(r.operation as Op);
		expect(cf.zone(TZONE).routes).toHaveLength(1);
		const op = await settle(
			await opOf(
				await patch("u4", {
					expectedRevision: 1,
					delivery: { ...r.track.config.delivery, mode: "snippet" },
				}),
			),
		);
		expect(op.state).toBe("succeeded");
		expect(cf.zone(TZONE).routes).toEqual([]);
		const t = await track("u4");
		expect(t.live?.delivery.mode).toBe("snippet");
		expect(t.resources.map((x) => x.kind)).toEqual(["snippet", "snippet_rule"]);
	});
});

describe("foreign rules and partial failure", () => {
	it("keeps foreign rules' content and order across two tracks and a rule added between steps", async () => {
		const cf = setup();
		const foreign = {
			id: "f1",
			snippet_name: "foreign_c",
			expression: 'http.host  eq "x.example.org"',
			description: "keep me",
			enabled: false,
			last_updated: "",
		};
		cf.mutate((z) => {
			const zone = z.get(TZONE);
			zone?.snippets.set("foreign_c", { files: { "m.js": "x" }, main: "m.js" });
			zone?.rules.push(foreign);
		});
		await ready(cf, { id: "f1", hostname: "h10.example.org" });
		cf.mutate((z) => {
			const zone = z.get(TZONE);
			zone?.snippets.set("foreign_d", { files: { "m.js": "y" }, main: "m.js" });
			zone?.rules.push({ ...foreign, id: "f2", snippet_name: "foreign_d" });
		});
		await ready(cf, { id: "f2", hostname: "h11.example.org" });
		const rules = cf.zone(TZONE).rules;
		const a = snippetOf(await track("f1"));
		const b = snippetOf(await track("f2"));
		expect(rules.map((r) => r.snippet_name)).toEqual([
			"foreign_c",
			a,
			"foreign_d",
			b,
		]);
		expect(rules[0]).toMatchObject({
			expression: foreign.expression,
			description: "keep me",
			enabled: false,
		});
	});

	it("502 on the rules PUT after the snippet PUT: uncertain, then continue finishes without a second snippet PUT", async () => {
		const cf = setup();
		await env.R2_WEB.put("p1/current", "v1");
		cf.probe("h12.example.org", "p1");
		cf.failNext(`PUT /zones/${TZONE}/snippets/snippet_rules`, {
			status: 502,
		});
		const r = await create(snip({ id: "p1", hostname: "h12.example.org" }));
		let op = r.operation as Op;
		for (let i = 0; i < 5 && op.state === "running" && !op.error; i++)
			op = await proceed(op.id);
		expect(op).toMatchObject({
			state: "running",
			error: { code: "provider_unavailable" },
		});
		expect(await track("p1")).toMatchObject({
			routeStatus: "uncertain",
			ready: false,
		});
		op = await settle(op);
		expect(op.state).toBe("succeeded");
		expect(op.id).toBe(r.operation?.id);
		const puts = writes(cf).filter((w) => /snippets\/rtrax_/.test(w));
		expect(puts).toHaveLength(1);
		expect(cf.zone(TZONE).rules).toHaveLength(1);
	});

	it("429 on the snippet PUT: running with retryAfterSeconds 30, an immediate continue makes no call", async () => {
		const cf = setup();
		await env.R2_WEB.put("p2/current", "v1");
		cf.probe("h13.example.org", "p2");
		cf.failNext(/^PUT \/zones\/[^/]+\/snippets\/rtrax_/, { status: 429 });
		const r = await create(snip({ id: "p2", hostname: "h13.example.org" }));
		let op = r.operation as Op;
		for (let i = 0; i < 5 && op.state === "running" && !op.error; i++)
			op = await proceed(op.id);
		expect(op).toMatchObject({
			state: "running",
			retryAfterSeconds: 30,
			error: { code: "rate_limited" },
		});
		const n = cf.calls.length;
		const again = await call("POST", `/operations/${op.id}/continue`, {
			as: SERVICE,
		});
		expect(again.status).toBeLessThan(300);
		expect(cf.calls.length).toBe(n);
		op = await settle(op);
		expect(op.state).toBe("succeeded");
	});

	it("a snippet already uploaded with the desired package (crash after the write) is adopted", async () => {
		const cf = setup();
		await env.R2_WEB.put("p3/current", "v1");
		cf.probe("h14.example.org", "p3");
		// Run the first step up to the intent batch, then put the package "behind its back".
		cf.failNext(/^PUT \/zones\/[^/]+\/snippets\/rtrax_/, { status: 502 });
		const r = await create(snip({ id: "p3", hostname: "h14.example.org" }));
		let op = r.operation as Op;
		for (let i = 0; i < 5 && op.state === "running" && !op.error; i++)
			op = await proceed(op.id);
		const row = await env.DB.prepare(
			"SELECT cf_key, desired_hash, applied_hash FROM cf_resources WHERE kind = 'snippet' AND cf_key LIKE 'rtrax_h14%'",
		).first<{ cf_key: string; desired_hash: string; applied_hash: null }>();
		expect(row?.applied_hash).toBeNull();
		const { snippetPackage } = await import("../../worker/snippet");
		const t = await track("p3");
		const inst = await env.DB.prepare(
			"SELECT installation_id FROM installation",
		).first<{ installation_id: string }>();
		const pkg = snippetPackage(
			"p3",
			t.config,
			{ binding: "R2_WEB", publicOrigin: ORIGIN } as never,
			inst?.installation_id as string,
		);
		cf.mutate((z) =>
			z.get(TZONE)?.snippets.set(row?.cf_key as string, {
				files: pkg.files,
				main: pkg.mainModule,
			}),
		);
		const before = writes(cf).length;
		op = await settle(op);
		expect(op.state).toBe("succeeded");
		expect(writes(cf).slice(before)).toEqual([
			`PUT /zones/${TZONE}/snippets/snippet_rules`,
		]);
	});
});

describe("drift, missing and foreign objects", () => {
	it("an edited rule → conflict / configuration_drift; overwriteDrift restores it", async () => {
		const cf = setup();
		await ready(cf, { id: "d1", hostname: "h15.example.org" });
		const name = snippetOf(await track("d1"));
		cf.mutate((z) => {
			const r = z.get(TZONE)?.rules.find((x) => x.snippet_name === name);
			if (r) r.expression = 'http.host eq "evil.example.org"';
		});
		const before = writes(cf).length;
		const op = await reconcile("d1");
		expect(op).toMatchObject({
			state: "conflict",
			error: {
				code: "configuration_drift",
				details: { reason: "rule_changed", zoneId: TZONE },
			},
		});
		expect(writes(cf).length).toBe(before);
		const t = await track("d1");
		expect(t.routeStatus).toBe("drift");
		const rule = t.resources.find((r) => r.kind === "snippet_rule");
		expect(rule).toMatchObject({
			check: "drift",
			detail: {
				expected: { expression: 'http.host eq "h15.example.org"' },
				actual: { expression: 'http.host eq "evil.example.org"' },
			},
		});
		const fixed = await settle(await reconcile("d1", { overwriteDrift: true }));
		expect(fixed.state).toBe("succeeded");
		expect(
			cf.zone(TZONE).rules.find((x) => x.snippet_name === name)?.expression,
		).toBe('http.host eq "h15.example.org"');
	});

	it("edited snippet code → drift with a file summary; overwriteDrift restores it", async () => {
		const cf = setup();
		await ready(cf, { id: "d2", hostname: "h16.example.org" });
		const name = snippetOf(await track("d2"));
		cf.mutate((z) => {
			const s = z.get(TZONE)?.snippets.get(name);
			if (s) s.files["main.js"] += "\n// edited";
		});
		const op = await reconcile("d2");
		expect(op).toMatchObject({
			state: "conflict",
			error: { details: { reason: "snippet_changed" } },
		});
		const snippet = (await track("d2")).resources.find(
			(r) => r.kind === "snippet",
		);
		expect(snippet?.detail?.files).toContainEqual(
			expect.objectContaining({ name: "main.js", changed: true }),
		);
		expect(
			(await settle(await reconcile("d2", { overwriteDrift: true }))).state,
		).toBe("succeeded");
		expect(cf.zone(TZONE).snippets.get(name)?.files["main.js"]).not.toContain(
			"edited",
		);
	});

	it("normalize on: apply ends in sync and a second reconcile makes no write", async () => {
		const cf = setup({ normalize: true });
		await ready(cf, { id: "d3", hostname: "h17.example.org", mount: "/a/" });
		const before = writes(cf).length;
		const op = await settle(await reconcile("d3"));
		expect(op.state).toBe("succeeded");
		expect(writes(cf).length).toBe(before);
	});

	it("snippet deleted in the dashboard → reconcile re-creates code and rule", async () => {
		const cf = setup();
		await ready(cf, { id: "d4", hostname: "h18.example.org" });
		const name = snippetOf(await track("d4"));
		cf.mutate((z) => {
			const zone = z.get(TZONE);
			zone?.snippets.delete(name);
			if (zone) zone.rules = zone.rules.filter((r) => r.snippet_name !== name);
		});
		const op = await settle(await reconcile("d4"));
		expect(op.state).toBe("succeeded");
		expect(op.result).toMatchObject({
			applied: [
				{ kind: "snippet", action: "created" },
				{ kind: "snippet_rule", action: "created" },
			],
		});
		expect(cf.zone(TZONE).snippets.has(name)).toBe(true);
	});

	it("a snippet with the derived name and no registry row → foreign_snippet, nothing written", async () => {
		const cf = setup();
		await ready(cf, { id: "d5", hostname: "h19.example.org" });
		// r-trax loses its record of the objects: they now look like someone else's.
		await env.DB.prepare(
			"DELETE FROM cf_resources WHERE id IN (SELECT resource_id FROM cf_resource_users WHERE track_id = 'd5')",
		).run();
		const before = writes(cf).length;
		const op = await reconcile("d5");
		expect(op).toMatchObject({
			state: "failed",
			error: { code: "route_conflict", details: { reason: "foreign_snippet" } },
		});
		expect(writes(cf).length).toBe(before);
		expect((await track("d5")).routeStatus).toBe("error");
	});
});

describe("quota, plans and permissions", () => {
	it("Pro zone with 25 snippets → quota_exceeded before any write; a track that owns its snippet still updates", async () => {
		const cf = fakeCloudflare(zones({ plan: "pro" }), { snippetPage: 50 });
		serveOrigin(ORIGIN, env.R2_WEB);
		cf.mutate((z) => {
			for (let i = 0; i < 24; i++)
				z.get(TZONE)?.snippets.set(`other_${i}`, {
					files: { "m.js": "x" },
					main: "m.js",
				});
		});
		await ready(cf, { id: "q1", hostname: "h20.example.org" });
		expect(cf.zone(TZONE).snippets.size).toBe(25);
		const before = writes(cf).length;
		const res = await call("POST", "/tracks", {
			as: SERVICE,
			body: snip({ id: "q2", prefix: "q2/", hostname: "new.example.org" }),
		});
		expect(res.status).toBe(422);
		expect(await res.json<Err>()).toMatchObject({
			code: "quota_exceeded",
			details: { zoneId: TZONE, max: 25, actual: 25 },
		});
		expect(writes(cf).length).toBe(before);
		const t = await track("q1");
		const op = await settle(
			await opOf(
				await patch("q1", {
					expectedRevision: 1,
					delivery: { ...t.config.delivery, indexFile: "home.html" },
				}),
			),
		);
		expect(op.state).toBe("succeeded");
	});

	it("Free zone → validate reports snippets_unavailable", async () => {
		fakeCloudflare(zones());
		serveOrigin(ORIGIN, env.R2_WEB);
		const v = await validate(snip({ id: "x1", hostname: "files.example.org" }));
		expect(v.issues).toEqual([
			expect.objectContaining({ code: "snippets_unavailable", reason: "plan" }),
		]);
	});

	it("Pro zone, token without Snippets Write → cloudflare_permission_missing (Snippets Write)", async () => {
		const cf = fakeCloudflare(zones({ plan: "pro", deny: ["snippets.write"] }));
		serveOrigin(ORIGIN, env.R2_WEB);
		await env.R2_WEB.put("x2/current", "v1");
		const r = await create(snip({ id: "x2", hostname: "h21.example.org" }));
		const op = await settle(r.operation as Op);
		expect(op).toMatchObject({
			state: "failed",
			error: {
				code: "cloudflare_permission_missing",
				details: { permission: "Snippets Write" },
			},
		});
		expect(cf.zone(TZONE).snippets.size).toBe(0);
		expect((await track("x2")).routeStatus).toBe("error");
	});

	it("unknown plan and a refused snippet write → snippets_unavailable / permission_or_plan", async () => {
		fakeCloudflare(zones({ plan: null, deny: ["snippets.write"] }));
		serveOrigin(ORIGIN, env.R2_WEB);
		await env.R2_WEB.put("x3/current", "v1");
		const r = await create(snip({ id: "x3", hostname: "h22.example.org" }));
		expect(await settle(r.operation as Op)).toMatchObject({
			state: "failed",
			error: {
				code: "snippets_unavailable",
				details: { reason: "permission_or_plan" },
			},
		});
	});

	it("a second operation on the zone gets 409 operation_in_progress while the first holds zone:<id>", async () => {
		const cf = setup();
		await env.R2_WEB.put("x4/current", "v1");
		cf.probe("h23.example.org", "x4");
		const r = await create(snip({ id: "x4", hostname: "h23.example.org" }));
		await env.DB.prepare(
			"INSERT INTO leases (scope, generation, holder, expires_at) VALUES (?1, 1, 'op_other', ?2) ON CONFLICT (scope) DO UPDATE SET holder = 'op_other', expires_at = ?2",
		)
			.bind(`zone:${TZONE}`, Date.now() + 60_000)
			.run();
		await ripen(r.operation?.id as string);
		const res = await call("POST", `/operations/${r.operation?.id}/continue`, {
			as: SERVICE,
		});
		expect(res.status).toBe(409);
		expect(await res.json<Err>()).toMatchObject({
			code: "operation_in_progress",
		});
		await env.DB.prepare(
			"UPDATE leases SET holder = NULL, expires_at = NULL WHERE scope = ?1",
		)
			.bind(`zone:${TZONE}`)
			.run();
		expect((await settle(r.operation as Op)).state).toBe("succeeded");
	});
});
