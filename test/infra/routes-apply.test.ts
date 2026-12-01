// Worker-mode apply against the fake Cloudflare API (design 03 §8.3, §9, §11 routes-apply).
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";
import type { Err } from "../helpers/publish";
import {
	AZONE,
	create,
	input,
	patch,
	type Result,
	settle,
	TZONE,
	track,
	validate,
	zones,
} from "../helpers/tracks";

serveJwks();

const W = "r-trax";
const writes = (cf: ReturnType<typeof fakeCloudflare>) =>
	cf.calls.filter((c) => c.method !== "GET");
const users = async (pattern: string) =>
	(
		await env.DB.prepare(
			"SELECT u.track_id FROM cf_resources r JOIN cf_resource_users u ON u.resource_id = r.id WHERE r.cf_key = ?1 ORDER BY u.track_id",
		)
			.bind(pattern)
			.all<{ track_id: string }>()
	).results.map((r) => r.track_id);
const row = (pattern: string) =>
	env.DB.prepare("SELECT * FROM cf_resources WHERE cf_key = ?1")
		.bind(pattern)
		.first<{ ownership: string; cf_id: string; applied_hash: string | null }>();
const post = (path: string, body?: unknown) =>
	call("POST", path, { as: SERVICE, body });

describe("routes a track needs", () => {
	it("mount /files/ without suffix: two routes, verified by the control request", async () => {
		const cf = fakeCloudflare(zones());
		cf.probe("h1.example.org", "r1");
		const r = await create(
			input({ id: "r1", hostname: "h1.example.org", mount: "/files/" }),
		);
		const op = await settle(r.operation as Result["operation"] & object);
		expect(op.state).toBe("succeeded");
		expect(cf.zone(TZONE).routes.map((x) => [x.pattern, x.script])).toEqual([
			["h1.example.org/files/*", W],
			["h1.example.org/files", W],
		]);
		expect(op.result).toMatchObject({
			revision: 1,
			routeStatus: "verified",
			probe: { state: "verified", attempts: 1, reason: null },
		});
		expect(cf.probes).toEqual([
			"https://h1.example.org/files/~v/rtrax-probe/probe",
		]);
		const t = await track("r1");
		expect(t).toMatchObject({
			routeStatus: "verified",
			ready: true,
			appliedRevision: 1,
		});
		expect(t.live).toEqual(t.config);
		expect(t.resources.map((x) => [x.key, x.ownership, x.check])).toEqual([
			["h1.example.org/files", "managed", "ok"],
			["h1.example.org/files/*", "managed", "ok"],
		]);
	});

	it("mount with a suffix: one route; admin hostname in the zone → accepted, probe skipped", async () => {
		const cf = fakeCloudflare(zones());
		const r = await create(
			input({
				id: "r2",
				zoneId: AZONE,
				hostname: "pub.test",
				mount: "/cfg/",
				suffix: ".json",
			}),
		);
		const op = await settle(r.operation as NonNullable<Result["operation"]>);
		expect(op.state).toBe("succeeded");
		expect(op.result).toMatchObject({
			routeStatus: "accepted",
			probe: { state: "skipped", attempts: 0, reason: "same_zone" },
		});
		expect(cf.zone(AZONE).routes.map((x) => x.pattern)).toEqual([
			"pub.test/cfg/*",
		]);
		expect(cf.probes).toEqual([]);
		expect((await track("r2")).routeStatus).toBe("accepted");
	});

	it("mount / with a suffix needs an operator route; an existing one is reused as external", async () => {
		const cf = fakeCloudflare(zones());
		const v = await validate(
			input({ id: "r3", hostname: "h3.example.org", suffix: ".live" }),
		);
		expect(v.issues).toEqual([
			expect.objectContaining({
				code: "route_conflict",
				reason: "operator_route_required",
				details: expect.objectContaining({ expected: "h3.example.org/*" }),
			}),
		]);
		const res = await post(
			"/tracks",
			input({ id: "r3", hostname: "h3.example.org", suffix: ".live" }),
		);
		expect(res.status).toBe(409);
		expect((await res.json<Err>()).details?.reason).toBe(
			"operator_route_required",
		);

		cf.mutate((z) =>
			z.get(TZONE)?.routes.push({
				id: "op-route",
				pattern: "h3.example.org/*",
				script: W,
			}),
		);
		cf.probe("h3.example.org", "r3");
		const before = writes(cf).length;
		const r = await create(
			input({ id: "r3", hostname: "h3.example.org", suffix: ".live" }),
		);
		expect(
			(await settle(r.operation as NonNullable<Result["operation"]>)).state,
		).toBe("succeeded");
		expect(writes(cf).length).toBe(before);
		expect(await row("h3.example.org/*")).toMatchObject({
			ownership: "external",
			cf_id: "op-route",
		});
		expect(
			(await settle(r.operation as NonNullable<Result["operation"]>)).result,
		).toMatchObject({
			applied: [
				{
					zoneId: TZONE,
					kind: "worker_route",
					key: "h3.example.org/*",
					action: "reused",
				},
			],
		});
	});
});

describe("shared route of two suffix tracks (scenario 08)", () => {
	it("one route, two users; the last disable deletes it", async () => {
		const cf = fakeCloudflare(zones());
		cf.probe("h4.example.org", null);
		const a = await create(
			input({
				id: "s-a",
				hostname: "h4.example.org",
				mount: "/m/",
				suffix: ".a",
			}),
		);
		await settle(a.operation as NonNullable<Result["operation"]>);
		const b = await create(
			input({
				id: "s-b",
				hostname: "h4.example.org",
				mount: "/m/",
				suffix: ".b",
			}),
		);
		const ob = await settle(b.operation as NonNullable<Result["operation"]>);
		expect(ob.result).toMatchObject({
			routeStatus: "accepted",
			probe: { state: "unconfirmed", attempts: 2, reason: "no_marker" },
		});
		expect(
			cf
				.zone(TZONE)
				.routes.filter((x) => x.pattern.startsWith("h4."))
				.map((x) => x.pattern),
		).toEqual(["h4.example.org/m/*"]);
		expect(await users("h4.example.org/m/*")).toEqual(["s-a", "s-b"]);

		const d1 = await post("/tracks/s-a/disable");
		const o1 = await settle(
			(await d1.json<Result>()).operation as NonNullable<Result["operation"]>,
		);
		expect(o1.state).toBe("succeeded");
		expect(o1.result).toMatchObject({
			routeStatus: "disabled",
			released: [{ key: "h4.example.org/m/*", action: "released" }],
		});
		expect(
			cf.zone(TZONE).routes.some((x) => x.pattern === "h4.example.org/m/*"),
		).toBe(true);
		expect(await users("h4.example.org/m/*")).toEqual(["s-b"]);
		const ta = await track("s-a");
		expect(ta).toMatchObject({
			routeStatus: "disabled",
			live: null,
			resources: [],
		});
		// The other track is still served by the Worker.
		const res = await exports.default.fetch("https://h4.example.org/m/x.b");
		expect(res.status).toBe(503); // matched: no pointer yet
		expect(
			(await exports.default.fetch("https://h4.example.org/m/x.a")).status,
		).toBe(404);

		const d2 = await post("/tracks/s-b/disable");
		const o2 = await settle(
			(await d2.json<Result>()).operation as NonNullable<Result["operation"]>,
		);
		expect(o2.result).toMatchObject({
			released: [{ key: "h4.example.org/m/*", action: "deleted" }],
		});
		expect(
			cf.zone(TZONE).routes.some((x) => x.pattern === "h4.example.org/m/*"),
		).toBe(false);
		expect(await row("h4.example.org/m/*")).toBeNull();
	});
});

describe("foreign routes", () => {
	it("same pattern → foreign_route; covering route → foreign_route_overlap; inner route → warning", async () => {
		fakeCloudflare(
			zones({
				routes: [
					{ pattern: "h5.example.org/files/*", script: "other" },
					{ pattern: "h6.example.org/*", script: "site" },
					{ pattern: "h7.example.org/files/private/*", script: "other" },
				],
			}),
		);
		const same = await validate(
			input({
				id: "f1",
				hostname: "h5.example.org",
				mount: "/files/",
				suffix: ".x",
			}),
		);
		expect(same.issues[0]).toMatchObject({
			code: "route_conflict",
			reason: "foreign_route",
		});
		const over = await validate(
			input({ id: "f2", hostname: "h6.example.org", mount: "/files/" }),
		);
		expect(over.issues[0]).toMatchObject({
			code: "route_conflict",
			reason: "foreign_route_overlap",
			details: expect.objectContaining({ expected: "h6.example.org/files/*" }),
		});
		const inner = await validate(
			input({
				id: "f3",
				hostname: "h7.example.org",
				mount: "/files/",
				suffix: ".x",
			}),
		);
		expect(inner.ok).toBe(true);
		expect(inner.warnings).toContainEqual(
			expect.objectContaining({
				code: "route_conflict",
				reason: "shadowed_by_route",
			}),
		);
		expect(inner.plan).toEqual([
			{
				zoneId: TZONE,
				kind: "worker_route",
				key: "h7.example.org/files/*",
				action: "create",
			},
		]);
	});
});

describe("permissions and accounts", () => {
	it("read-only token: apply fails naming the patterns; an operator route makes reconcile succeed", async () => {
		const cf = fakeCloudflare(zones({ deny: ["routes.write"] }));
		cf.probe("h8.example.org", "p1");
		const r = await create(
			input({
				id: "p1",
				hostname: "h8.example.org",
				mount: "/m/",
				suffix: ".j",
			}),
		);
		const op = r.operation as NonNullable<Result["operation"]>;
		expect(op.state).toBe("failed");
		expect(op.error).toMatchObject({
			code: "cloudflare_permission_missing",
			details: expect.objectContaining({
				permission: "Workers Routes Write",
				patterns: ["h8.example.org/m/*"],
			}),
		});
		expect((op.error as { message?: string }).message).toContain(
			"h8.example.org/m/* → r-trax",
		);
		expect((await track("p1")).routeStatus).toBe("error");

		cf.mutate((z) =>
			z.get(TZONE)?.routes.push({
				id: "byhand",
				pattern: "h8.example.org/m/*",
				script: W,
			}),
		);
		const rec = await post("/tracks/p1/reconcile", {});
		const ro = await settle(
			(await rec.json<Result>()).operation as NonNullable<Result["operation"]>,
		);
		expect(ro.state).toBe("succeeded");
		expect(await row("h8.example.org/m/*")).toMatchObject({
			ownership: "external",
		});

		const dis = await post("/tracks/p1/disable");
		expect(
			(
				await settle(
					(
						await dis.json<Result>()
					).operation as NonNullable<Result["operation"]>,
				)
			).state,
		).toBe("succeeded");
		expect(cf.calls.some((c) => c.method === "DELETE")).toBe(false);
		expect(cf.zone(TZONE).routes.some((x) => x.id === "byhand")).toBe(true);
	});

	it("zone in another account → invalid_route / zone_other_account without a routes call", async () => {
		const cf = fakeCloudflare(zones({ accountId: "f".repeat(32) }));
		const v = await validate(input({ id: "o1", hostname: "h9.example.org" }));
		expect(v.issues[0]).toMatchObject({
			code: "invalid_route",
			reason: "zone_other_account",
		});
		expect(cf.calls.some((c) => c.path.includes("/workers/routes"))).toBe(
			false,
		);
	});
});

describe("drift of managed routes", () => {
	it("a removed managed route is re-created by reconcile", async () => {
		const cf = fakeCloudflare(zones());
		cf.probe("h10.example.org", "d1");
		const r = await create(
			input({
				id: "d1",
				hostname: "h10.example.org",
				mount: "/m/",
				suffix: ".j",
			}),
		);
		await settle(r.operation as NonNullable<Result["operation"]>);
		cf.mutate((z) => {
			const zz = z.get(TZONE);
			if (zz)
				zz.routes = zz.routes.filter(
					(x) => x.pattern !== "h10.example.org/m/*",
				);
		});
		const rec = await post("/tracks/d1/reconcile", {});
		const op = await settle(
			(await rec.json<Result>()).operation as NonNullable<Result["operation"]>,
		);
		expect(op.state).toBe("succeeded");
		expect(op.result).toMatchObject({
			applied: [{ key: "h10.example.org/m/*", action: "created" }],
		});
		expect(
			cf.zone(TZONE).routes.filter((x) => x.pattern === "h10.example.org/m/*"),
		).toHaveLength(1);
	});

	it("a managed route re-pointed to another script is drift, even with overwriteDrift", async () => {
		const cf = fakeCloudflare(zones());
		cf.probe("h11.example.org", "d2");
		const r = await create(
			input({
				id: "d2",
				hostname: "h11.example.org",
				mount: "/m/",
				suffix: ".j",
			}),
		);
		await settle(r.operation as NonNullable<Result["operation"]>);
		cf.mutate((z) => {
			for (const x of z.get(TZONE)?.routes ?? [])
				if (x.pattern === "h11.example.org/m/*") x.script = "other";
		});
		for (const overwriteDrift of [false, true]) {
			const rec = await post("/tracks/d2/reconcile", { overwriteDrift });
			const op = (await rec.json<Result>()).operation as NonNullable<
				Result["operation"]
			>;
			expect(op.state).toBe("conflict");
			expect(op.error).toMatchObject({
				code: "configuration_drift",
				details: expect.objectContaining({ reason: "route_script_changed" }),
			});
		}
		const t = await track("d2");
		expect(t.routeStatus).toBe("drift");
		expect(t.resources[0]).toMatchObject({ check: "drift" });
		expect(
			cf.zone(TZONE).routes.find((x) => x.pattern === "h11.example.org/m/*")
				?.script,
		).toBe("other");
	});
});

describe("PATCH", () => {
	it("is reachable through the helper", async () => {
		expect((await patch("nope", { expectedRevision: 1 })).status).toBe(404);
	});
});
