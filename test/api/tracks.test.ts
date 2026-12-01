import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Ctx, loadConfig } from "../../worker/env";
import { validateTrack } from "../../worker/tracks";
import { serveJwks } from "../helpers/access";
import { call, SERVICE, seedUser } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";
import { network } from "../helpers/network";
import type { Op } from "../helpers/publish";
import { configOf, seedFullTrack, ZONE } from "../helpers/seed";
import {
	AZONE,
	create,
	input,
	patch,
	type Result,
	TZONE,
	track,
	validate,
	zones,
} from "../helpers/tracks";

serveJwks();

const READER = { email: "track-reader@example.org" };
const outbound: string[] = [];

beforeEach(() => {
	outbound.length = 0;
	// Everything except the Access JWKS counts as an outbound call.
	network.use(
		http.all(/^https:\/\/(?!team\.test\/)/, ({ request }) => {
			outbound.push(request.url);
			return HttpResponse.error();
		}),
	);
});

beforeAll(async () => {
	await seedFullTrack({ id: "alpha", suffix: ".json", mount: "/cfg/" });
	await seedFullTrack({ id: "beta", pinned: "numeric" });
	await seedFullTrack({ id: "gamma", identity: "other/default/elsewhere" });
	await seedFullTrack({
		id: "delta",
		binding: "R2_GONE",
		identity: "acc/default/gone",
	});
	await seedUser(READER.email, false, {
		alpha: { read: true, upload: false, activate: false },
		gamma: { read: false, upload: false, activate: false },
	});
	const db = env.DB;
	await db.batch([
		db
			.prepare(
				`INSERT INTO cf_resources (id, zone_id, kind, cf_key, ownership, check_result, check_detail, applied_at, created_at)
			 VALUES (1, ?1, 'worker_route', 'alpha.example.org/cfg/*', 'managed', 'ok', NULL, 1000, 0),
			        (2, ?1, 'worker_route', 'shared.example.org/*', 'external', 'drift', '{"field":"script"}', NULL, 0)`,
			)
			.bind(ZONE),
		db.prepare(
			"INSERT INTO cf_resource_users VALUES (1, 'alpha'), (2, 'alpha'), (2, 'beta')",
		),
		db.prepare(
			`INSERT INTO operations (id, kind, target, state, track_id, actor_type, actor_id, request_id, input, cursor, created_at, updated_at)
			 VALUES ('op_alpha_running', 'track_apply', 'route:alpha', 'running', 'alpha', 'user', 'a@example.org', 'r', '{}', '{"secret":1}', 5, 5),
			        ('op_alpha_done', 'track_apply', 'route:alpha', 'succeeded', 'alpha', 'user', 'a@example.org', 'r', '{}', NULL, 1, 1)`,
		),
		db.prepare(
			"INSERT INTO versions (track_id, id, state, origin, created_by_type, created_by_id, created_at) VALUES ('alpha', 'v1', 'uploading', 'uploaded', 'user', 'x', 0), ('beta', '1', 'aborted', 'uploaded', 'user', 'x', 0)",
		),
		db.prepare(
			"UPDATE tracks SET pointer_value = 'v1', pointer_revision = 3, pointer_source = 'service', pointer_observed_at = 2000 WHERE id = 'alpha'",
		),
	]);
});

describe("GET /tracks/{t}", () => {
	it("returns the full DTO with resources, running operations and storage facts", async () => {
		const res = await call("GET", "/tracks/alpha", { as: SERVICE });
		expect(res.status).toBe(200);
		const t = await res.json<Record<string, unknown>>();
		expect(t).toMatchObject({
			id: "alpha",
			shortId: "alpha",
			revision: 1,
			appliedRevision: 1,
			ready: true,
			routeStatus: "accepted",
			routeError: null,
			templateOutdated: false,
			storageStatus: "ok",
			storageLocked: true,
			pointerKey: "alpha/current",
			pointer: {
				value: "v1",
				revision: 3,
				source: "service",
				observedAt: "1970-01-01T00:00:02.000Z",
			},
			urls: {
				stableTemplate: "https://alpha.example.org/cfg/{path}.json",
				pinnedTemplate:
					"https://alpha.example.org/cfg/~v/{version}/{path}.json",
			},
			bucket: { binding: "R2_WEB", status: "ok" },
			createdBy: { type: "system", id: "test" },
		});
		expect(t.resources).toEqual([
			{
				zoneId: ZONE,
				kind: "worker_route",
				key: "alpha.example.org/cfg/*",
				ownership: "managed",
				shared: false,
				check: "ok",
				detail: null,
				appliedAt: "1970-01-01T00:00:01.000Z",
				checkedAt: null,
			},
			expect.objectContaining({
				key: "shared.example.org/*",
				ownership: "external",
				shared: true,
				check: "drift",
				detail: { field: "script" },
			}),
		]);
		const ops = t.unfinishedOperations as Record<string, unknown>[];
		expect(ops.map((o) => o.id)).toEqual(["op_alpha_running"]);
		expect(ops[0]).not.toHaveProperty("cursor");
		expect(outbound).toEqual([]);
	});

	it("reports numeric templates, aborted-only versions, mismatch and unmapped bindings", async () => {
		const beta = await (
			await call("GET", "/tracks/beta", { as: SERVICE })
		).json<Record<string, unknown>>();
		expect(beta).toMatchObject({
			storageLocked: false,
			unfinishedOperations: [],
			urls: { pinnedTemplate: "https://beta.example.org/{version}/{path}" },
		});
		const gamma = await (
			await call("GET", "/tracks/gamma", { as: SERVICE })
		).json<Record<string, unknown>>();
		expect(gamma.storageStatus).toBe("mismatch");
		const delta = await (
			await call("GET", "/tracks/delta", { as: SERVICE })
		).json<Record<string, unknown>>();
		expect(delta).toMatchObject({ storageStatus: "unmapped", bucket: null });
	});

	it("answers 404 to admins and 403 track_forbidden to others for unknown ids", async () => {
		const admin = await call("GET", "/tracks/nope", { as: SERVICE });
		expect(admin.status).toBe(404);
		expect((await admin.json<{ code: string }>()).code).toBe("track_not_found");
		for (const t of ["nope", "beta", "gamma"]) {
			const res = await call("GET", `/tracks/${t}`, { as: READER });
			expect(res.status).toBe(403);
			expect((await res.json<{ code: string }>()).code).toBe("track_forbidden");
		}
		expect((await call("GET", "/tracks/alpha", { as: READER })).status).toBe(
			200,
		);
	});
});

describe("GET /tracks", () => {
	it("lists every track for admins, by id, with keyset paging", async () => {
		const p1 = await (
			await call("GET", "/tracks?limit=3", { as: SERVICE })
		).json<{ items: { id: string }[]; nextCursor: string }>();
		expect(p1.items.map((t) => t.id)).toEqual(["alpha", "beta", "delta"]);
		const p2 = await (
			await call("GET", `/tracks?limit=3&cursor=${p1.nextCursor}`, {
				as: SERVICE,
			})
		).json<{ items: { id: string }[]; nextCursor: null }>();
		expect(p2).toMatchObject({ items: [{ id: "gamma" }], nextCursor: null });
		expect(p1.items[0]).toEqual({
			id: "alpha",
			name: "alpha",
			hostname: "alpha.example.org",
			mount: "/cfg/",
			suffix: ".json",
			binding: "R2_WEB",
			storagePrefix: "alpha/",
			pointerFile: "current",
			mode: "worker",
			enabled: true,
			routeStatus: "accepted",
			revision: 1,
			appliedRevision: 1,
			ready: true,
			pointerValue: "v1",
			pointerSource: "service",
			pointerObservedAt: "1970-01-01T00:00:02.000Z",
			stableTemplate: "https://alpha.example.org/cfg/{path}.json",
			updatedAt: "1970-01-01T00:00:00.000Z",
		});
		expect(outbound).toEqual([]);
	});

	it("shows non-admins only the tracks they can read", async () => {
		const res = await call("GET", "/tracks", { as: READER });
		expect(res.status).toBe(200);
		const body = await res.json<{ items: { id: string }[] }>();
		expect(body.items.map((t) => t.id)).toEqual(["alpha"]);
	});

	it("rejects a malformed cursor", async () => {
		const res = await call("GET", "/tracks?cursor=xyz", { as: SERVICE });
		expect(res.status).toBe(400);
	});
});

// ---- write side (03 §5, §6) ----------------------------------------------------------------------

const rows = async () => {
	const r = await env.DB.prepare(
		"SELECT (SELECT count(*) FROM tracks) + (SELECT count(*) FROM cf_resources) * 1000 + (SELECT count(*) FROM operations) * 100000 + (SELECT count(*) FROM history) * 10000000 AS n",
	).first<{ n: number }>();
	return r?.n;
};
const codes = (is: { code: string; reason: string | null }[]) =>
	is.map((i) => `${i.code}/${i.reason}`);
const ctxWith = (e: Env): Ctx => ({
	env: e,
	cfg: loadConfig(env),
	db: env.DB,
	id: { type: "service", id: "t", admin: true, tracks: {} },
	requestId: "r",
	log: () => {},
	waitUntil: () => {},
});
const seedVersion = (track: string, v: string, state = "ready") =>
	env.DB.prepare(
		"INSERT INTO versions (track_id, id, state, origin, created_by_type, created_by_id, created_at) VALUES (?1, ?2, ?3, 'uploaded', 'user', 'x', 0)",
	)
		.bind(track, v, state)
		.run();

describe("POST /tracks/validate: local checks", () => {
	it("L1 reports every invalid field with its reason", async () => {
		fakeCloudflare(zones());
		const body = input({
			id: "l1",
			prefix: "zz",
			pointerFile: "a/b",
			hostname: "bad host",
			mount: "files",
			suffix: "*",
			indexFile: "x/y",
		});
		const v = await validate(body);
		expect(v.ok).toBe(false);
		expect(v.issues.map((i) => [i.code, i.reason, i.field])).toEqual([
			["invalid_storage", "missing_trailing_slash", "storage.prefix"],
			["invalid_storage", "not_single_segment", "storage.pointerFile"],
			["invalid_route", "invalid_hostname", "route.hostname"],
			["invalid_route", "not_slash_bounded", "route.mount"],
			["invalid_route", "invalid_char", "route.suffix"],
			["invalid_route", "not_single_segment", "delivery.indexFile"],
		]);
		expect(v.capabilities).toBeNull();
	});

	it("L2 L3 L4: reserved hostnames, unusable bindings, Snippet mode without an origin", async () => {
		fakeCloudflare(zones());
		expect(
			codes((await validate(input({ hostname: "admin.test" }))).issues),
		).toContain("invalid_route/reserved_hostname");
		expect(
			codes((await validate(input({ hostname: "web-origin.test" }))).issues),
		).toContain("invalid_route/reserved_hostname");
		expect(
			codes((await validate(input({ binding: "R2_NOPE" }))).issues),
		).toEqual(["bucket_unavailable/not_found"]);
		const unbound = await call("POST", "/tracks", {
			as: SERVICE,
			body: input({ binding: "R2_NOPE" }),
		});
		expect(unbound.status).toBe(422);
		expect(await unbound.json()).toMatchObject({
			code: "bucket_unavailable",
			details: { reason: "not_found" },
		});
		expect(
			codes(
				(
					await validate(
						input({ prefix: "o/", binding: "R2_CONFIG", mode: "snippet" }),
					)
				).issues,
			),
		).toEqual(["origin_not_configured/null"]);
	});

	it("L5 warns when the bucket's signer is not configured", async () => {
		fakeCloudflare(zones());
		const e = {
			...env,
			R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY: "",
		} as unknown as Env;
		const { validation } = await validateTrack(
			ctxWith(e),
			{ ...input({ prefix: "l5/" }), enabled: true },
			{},
		);
		expect(codes(validation.warnings)).toEqual(["signer_not_configured/null"]);
		expect(validation.ok).toBe(true);
	});

	it("L6 L7 L8 L11: existing id, locked storage and pinned paths, bucket mismatch", async () => {
		fakeCloudflare(zones());
		expect(
			codes((await validate(input({ id: "alpha", prefix: "x/" }))).issues),
		).toEqual(["track_exists/null"]);
		const alpha = configOf({ id: "alpha", suffix: ".json", mount: "/cfg/" });
		const v7 = await validate({
			...alpha,
			storage: { ...alpha.storage, prefix: "alpha2/" },
			trackId: "alpha",
		});
		expect(codes(v7.issues)).toEqual(["storage_immutable/storage"]);
		const v11 = await validate({
			...alpha,
			delivery: { ...alpha.delivery, pinnedPaths: "numeric" },
			trackId: "alpha",
		});
		expect(codes(v11.issues)).toEqual(["storage_immutable/pinned_paths"]);
		// beta has only an aborted version: pinned paths may still change.
		const beta = configOf({ id: "beta", pinned: "numeric" });
		const vb = await validate({
			...beta,
			delivery: { ...beta.delivery, pinnedPaths: "tagged" },
			trackId: "beta",
		});
		expect(
			codes(vb.issues).filter((c) => c.startsWith("storage_immutable")),
		).toEqual([]);
		const gamma = configOf({ id: "gamma" });
		expect(
			codes((await validate({ ...gamma, trackId: "gamma" })).warnings),
		).toContain("bucket_mismatch/null");
	});

	it("L9 storage conflicts are by physical bucket: equal and nested prefixes", async () => {
		fakeCloudflare(zones());
		const eq = await validate(
			input({ binding: "R2_WEB_ALIAS", prefix: "alpha/" }),
		);
		expect(eq.issues).toEqual([
			expect.objectContaining({
				code: "storage_conflict",
				reason: "equal_prefix",
				conflictsWith: ["alpha"],
			}),
		]);
		const nested = await validate(input({ prefix: "alpha/sub/" }));
		expect(nested.issues[0]).toMatchObject({
			code: "storage_conflict",
			reason: "nested_prefix",
		});
		expect(
			codes(
				(await validate(input({ binding: "R2_CONFIG", prefix: "alpha/" })))
					.issues,
			),
		).not.toContain("storage_conflict/equal_prefix");
	});

	it("L10 route conflicts with desired and still-live routes; disabled input skips them", async () => {
		fakeCloudflare(zones());
		const desired = await validate(
			input({
				prefix: "l10/",
				zoneId: ZONE,
				hostname: "alpha.example.org",
				mount: "/cfg/sub/",
			}),
		);
		expect(desired.issues).toEqual([
			expect.objectContaining({
				code: "route_conflict",
				reason: "overlapping_route",
				conflictsWith: ["alpha"],
			}),
		]);
		expect(
			codes(
				(
					await validate(
						input({
							prefix: "l10/",
							zoneId: ZONE,
							hostname: "alpha.example.org",
							mount: "/cfg/",
							suffix: ".xml",
						}),
					)
				).issues,
			),
		).toEqual([
			// another suffix on the same mount coexists; only the zone is unknown to the fake
			"zone_not_found/null",
		]);
		await seedFullTrack({ id: "leaving", hostname: "leaving.example.org" });
		await env.DB.prepare(
			"UPDATE tracks SET enabled = 0 WHERE id = 'leaving'",
		).run();
		const live = await validate(
			input({ prefix: "l10/", hostname: "leaving.example.org" }),
		);
		expect(codes(live.issues)).toEqual([
			"route_conflict/overlapping_live_route",
		]);
		const off = await validate({
			...input({ prefix: "l10/", hostname: "leaving.example.org" }),
			enabled: false,
		});
		expect(off.issues).toEqual([]);
	});

	it("L12 L13: pointer file extension in Snippet mode; in-place suffix change of a live snippet", async () => {
		fakeCloudflare(zones());
		const v12 = await validate(
			input({ prefix: "l12/", mode: "snippet", pointerFile: "current.txt" }),
		);
		expect(codes(v12.warnings)).toContain(
			"invalid_storage/pointer_file_extension",
		);
		await seedFullTrack({
			id: "snip",
			hostname: "snip.example.org",
			mount: "/s/",
			suffix: ".a",
		});
		const cfg = {
			...configOf({
				id: "snip",
				hostname: "snip.example.org",
				mount: "/s/",
				suffix: ".a",
			}),
		};
		cfg.delivery = { ...cfg.delivery, mode: "snippet" as never };
		await env.DB.prepare(
			"UPDATE tracks SET mode = 'snippet', live_mode = 'snippet', config = ?1, live_config = ?1 WHERE id = 'snip'",
		)
			.bind(JSON.stringify(cfg))
			.run();
		const v13 = await validate({
			...cfg,
			route: { ...cfg.route, suffix: ".b" },
			trackId: "snip",
		});
		expect(codes(v13.issues)).toEqual([
			"route_conflict/incompatible_in_place_change",
		]);
		const res = await call("PATCH", "/tracks/snip", {
			as: SERVICE,
			body: { expectedRevision: 1, route: { ...cfg.route, suffix: ".b" } },
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			code: "route_conflict",
			details: { reason: "incompatible_in_place_change" },
		});
	});

	it("never writes D1 and makes only GET calls", async () => {
		const cf = fakeCloudflare(zones());
		const before = await rows();
		const v = await validate(
			input({ prefix: "ro/", hostname: "h1.example.org", mount: "/files/" }),
		);
		expect(v).toMatchObject({
			ok: true,
			pointerKey: "ro/current",
			rewrite: {
				stable: {
					url: "https://h1.example.org/files/{path}",
					key: "ro/{current}/{path}",
				},
				pinned: {
					url: "https://h1.example.org/files/~v/{version}/{path}",
					key: "ro/{version}/{path}",
				},
			},
			hostname: { status: "ok" },
			capabilities: {
				worker: { status: "available" },
				snippet: { status: "unknown", reason: null },
			},
			snippet: null,
			routes: ["h1.example.org/files/*", "h1.example.org/files"],
			plan: [
				{
					zoneId: TZONE,
					kind: "worker_route",
					key: "h1.example.org/files/*",
					action: "create",
				},
				{
					zoneId: TZONE,
					kind: "worker_route",
					key: "h1.example.org/files",
					action: "create",
				},
			],
		});
		expect(await rows()).toBe(before);
		expect(cf.calls.every((c) => c.method === "GET")).toBe(true);
		expect(cf.calls.some((c) => c.path.includes("/snippets"))).toBe(false);
	});
});

describe("POST /tracks/validate: remote checks", () => {
	it("R1 zone not active, R2 hostname, R3 capabilities", async () => {
		const cf = fakeCloudflare(zones({ deny: ["routes.read"] }));
		cf.mutate((z) => {
			const a = z.get(AZONE);
			if (a) a.zone.status = "pending";
			z.get(TZONE)?.dns.push({
				id: "w",
				type: "A",
				name: "*.wild.example.org",
				content: "192.0.2.1",
				proxied: true,
				proxiable: true,
			});
		});
		expect(
			codes(
				(
					await validate(
						input({ prefix: "r/", zoneId: AZONE, hostname: "pub.test" }),
					)
				).issues,
			),
		).toEqual(["invalid_route/zone_not_active"]);
		expect(
			codes(
				(await validate(input({ prefix: "r/", hostname: "none.example.org" })))
					.issues,
			),
		).toEqual(["invalid_route/hostname_no_record"]);
		expect(
			codes(
				(await validate(input({ prefix: "r/", hostname: "other.org" }))).issues,
			),
		).toEqual(["invalid_route/hostname_outside_zone"]);
		const w = await validate(
			input({ prefix: "r/", hostname: "x.wild.example.org" }),
		);
		expect(codes(w.warnings)).toContain("invalid_route/hostname_wildcard");
		expect(w.issues).toEqual([
			expect.objectContaining({
				code: "cloudflare_permission_missing",
				details: expect.objectContaining({ permission: "Workers Routes Read" }),
			}),
		]);
	});

	it("R3 Snippet mode on a Free zone → snippets_unavailable; a 502 → provider_unavailable, never valid", async () => {
		const cf = fakeCloudflare(zones());
		cf.mutate((z) => {
			const t = z.get(TZONE);
			if (t) t.snippetsMode = "forbidden";
		});
		expect(
			codes((await validate(input({ prefix: "r3/", mode: "snippet" }))).issues),
		).toEqual(["snippets_unavailable/plan"]);
		cf.failNext("/dns_records", { status: 502 });
		expect(codes((await validate(input({ prefix: "r3/" }))).issues)).toEqual([
			"provider_unavailable/null",
		]);
	});

	it("disable preview: plan lists delete and release without Cloudflare calls", async () => {
		const cf = fakeCloudflare(zones());
		const v = await validate({
			...configOf({ id: "alpha", suffix: ".json", mount: "/cfg/" }),
			enabled: false,
			trackId: "alpha",
		});
		expect(v.plan).toEqual([
			{
				zoneId: ZONE,
				kind: "worker_route",
				key: "alpha.example.org/cfg/*",
				action: "delete",
			},
			{
				zoneId: ZONE,
				kind: "worker_route",
				key: "shared.example.org/*",
				action: "release",
			},
		]);
		expect(cf.calls).toEqual([]);
	});
});

describe("POST /tracks", () => {
	it("creates a Worker track: 201, stored with revision 1, apply finished in the same request", async () => {
		const cf = fakeCloudflare(zones());
		const res = await call("POST", "/tracks", {
			as: SERVICE,
			body: input({
				id: "c1",
				zoneId: AZONE,
				hostname: "p1.test",
				mount: "/m/",
				suffix: ".j",
			}),
		});
		expect(res.status).toBe(201);
		const r = await res.json<Result>();
		expect(r.track).toMatchObject({
			id: "c1",
			name: "Track c1",
			revision: 1,
			appliedRevision: 1,
			routeStatus: "accepted",
			ready: true,
		});
		expect(r.track.shortId).toMatch(/^[0-9a-z]{8}$/);
		expect(r.operation).toMatchObject({
			kind: "track_apply",
			state: "succeeded",
		});
		expect(cf.zone(AZONE).routes.map((x) => x.pattern)).toEqual([
			"p1.test/m/*",
		]);
		const h = await (
			await call("GET", "/tracks/c1/history", { as: SERVICE })
		).json<{ items: { action: string; outcome: string }[] }>();
		expect(h.items.map((i) => i.action)).toEqual([
			"track.apply",
			"track.create",
		]);
	});

	it("generates the id when none is given and stores the normalised hostname", async () => {
		fakeCloudflare(zones());
		const body = input({
			prefix: "gen/",
			zoneId: AZONE,
			hostname: "P2.Test",
			mount: "/m/",
			suffix: ".j",
		});
		const r = await create(body);
		expect(r.track.id).toBe(r.track.shortId);
		expect(r.track.config.route.hostname).toBe("p2.test");
	});

	it("stores nothing for an invalid request; a taken slug → 409 track_exists", async () => {
		fakeCloudflare(zones());
		const before = await rows();
		const bad = await call("POST", "/tracks", {
			as: SERVICE,
			body: input({
				id: "c2",
				prefix: "c2/",
				zoneId: AZONE,
				hostname: "p3.test",
				suffix: ".x",
			}),
		});
		expect(bad.status).toBe(409);
		expect(await bad.json()).toMatchObject({
			code: "route_conflict",
			details: { reason: "operator_route_required" },
		});
		expect(await rows()).toBe(before);
		const taken = await call("POST", "/tracks", {
			as: SERVICE,
			body: input({ id: "c1", prefix: "c1b/" }),
		});
		expect(taken.status).toBe(409);
		expect((await taken.json<{ code: string }>()).code).toBe("track_exists");
	});

	it("replays the same Idempotency-Key with the same operation and one route", async () => {
		const cf = fakeCloudflare(zones());
		const body = input({
			id: "c3",
			zoneId: AZONE,
			hostname: "p4.test",
			mount: "/m/",
			suffix: ".j",
		});
		const first = await create(body, { "Idempotency-Key": "create-c3" });
		const res = await call("POST", "/tracks", {
			as: SERVICE,
			body,
			headers: { "Idempotency-Key": "create-c3" },
		});
		expect(res.status).toBe(201);
		expect(res.headers.get("Idempotency-Replayed")).toBe("true");
		const again = await res.json<Result>();
		expect(again.operation?.id).toBe(first.operation?.id);
		expect(
			cf.zone(AZONE).routes.filter((x) => x.pattern === "p4.test/m/*"),
		).toHaveLength(1);
		expect(cf.calls.filter((c) => c.method === "POST")).toHaveLength(1);
	});

	it("needs an admin", async () => {
		const res = await call("POST", "/tracks", {
			as: READER,
			body: input({ id: "c4" }),
		});
		expect(res.status).toBe(403);
		expect((await res.json<{ code: string }>()).code).toBe("admin_required");
	});
});

describe("PATCH /tracks/{t}", () => {
	it("refuses a stale revision with the current one", async () => {
		const res = await patch("c1", { expectedRevision: 7, name: "x" });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			code: "stale_revision",
			details: { current: { revision: 1 } },
		});
	});

	it("rename only: no operation, no revision bump, no Cloudflare call", async () => {
		const cf = fakeCloudflare(zones());
		const res = await patch("c1", { expectedRevision: 1, name: "Renamed" });
		expect(res.status).toBe(200);
		const r = await res.json<Result>();
		expect(r).toMatchObject({
			operation: null,
			track: { name: "Renamed", revision: 1 },
		});
		expect(cf.calls).toEqual([]);
		const same = await patch("c1", { expectedRevision: 1, name: "Renamed" });
		expect(await same.json()).toMatchObject({ operation: null });
	});

	it("a name-only PATCH with an Idempotency-Key is completed in its own batch and replays", async () => {
		const headers = { "Idempotency-Key": "rename-c1" };
		const body = { expectedRevision: 1, name: "Renamed twice" };
		const first = await call("PATCH", "/tracks/c1", {
			as: SERVICE,
			body,
			headers,
		});
		expect(first.status).toBe(200);
		const key = await env.DB.prepare(
			"SELECT state, status, response FROM idempotency_keys WHERE key = 'rename-c1'",
		).first<{ state: string; response: string }>();
		expect(key?.state).toBe("completed");
		const second = await call("PATCH", "/tracks/c1", {
			as: SERVICE,
			body,
			headers,
		});
		expect(second.headers.get("Idempotency-Replayed")).toBe("true");
		expect(await second.json()).toEqual(JSON.parse(key?.response ?? ""));
	});

	it("storage and pinned paths are immutable once a version exists", async () => {
		fakeCloudflare(zones());
		await seedVersion("c1", "v1", "uploading");
		const t = await (await call("GET", "/tracks/c1", { as: SERVICE })).json<{
			config: ReturnType<typeof configOf>;
		}>();
		const s = await patch("c1", {
			expectedRevision: 1,
			storage: { ...t.config.storage, prefix: "moved/" },
		});
		expect(s.status).toBe(409);
		expect(await s.json()).toMatchObject({
			code: "storage_immutable",
			details: { reason: "storage" },
		});
		const p = await patch("c1", {
			expectedRevision: 1,
			delivery: { ...t.config.delivery, pinnedPaths: "numeric" },
		});
		expect(await p.json()).toMatchObject({
			code: "storage_immutable",
			details: { reason: "pinned_paths" },
		});
		// Without a version the same change is accepted and applied.
		const c3 = await (await call("GET", "/tracks/c3", { as: SERVICE })).json<{
			config: ReturnType<typeof configOf>;
		}>();
		const ok = await patch("c3", {
			expectedRevision: 1,
			delivery: { ...c3.config.delivery, pinnedPaths: "numeric" },
		});
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({
			track: {
				revision: 2,
				appliedRevision: 2,
				config: { delivery: { pinnedPaths: "numeric" } },
			},
			operation: { state: "succeeded" },
		});
	});

	it("a config change supersedes a running apply; the superseded operation then changes nothing", async () => {
		const cf = fakeCloudflare(zones());
		cf.failNext("POST /zones", { status: 502 });
		const r = await create(
			input({
				id: "c5",
				zoneId: AZONE,
				hostname: "p5.test",
				mount: "/m/",
				suffix: ".j",
			}),
		);
		expect(r.operation).toMatchObject({
			state: "running",
			error: { code: "provider_unavailable" },
		});
		expect(r.track).toMatchObject({ routeStatus: "uncertain", ready: false });
		const res = await patch("c5", {
			expectedRevision: 1,
			route: { ...r.track.config.route, suffix: ".k" },
		});
		const p = await res.json<Result>();
		expect(p.operation).toMatchObject({ state: "succeeded" });
		const old = await call("GET", `/operations/${r.operation?.id}`, {
			as: SERVICE,
		});
		expect((await old.json<{ operation: Op }>()).operation).toMatchObject({
			state: "failed",
			error: { code: "superseded" },
		});
		const calls = cf.calls.length;
		const cont = await call("POST", `/operations/${r.operation?.id}/continue`, {
			as: SERVICE,
		});
		expect((await cont.json<{ operation: Op }>()).operation.state).toBe(
			"failed",
		);
		expect(cf.calls.length).toBe(calls);
		expect(await track("c5")).toMatchObject({
			revision: 2,
			appliedRevision: 2,
			ready: true,
		});
	});

	it("two PATCHes from one revision: the one that loses the race is stale_revision and writes nothing", async () => {
		fakeCloudflare(zones());
		const r = await create(
			input({ id: "c6", zoneId: AZONE, hostname: "p6.test" }),
		);
		const body = (indexFile: string) => ({
			expectedRevision: r.track.revision,
			delivery: { ...r.track.config.delivery, indexFile },
		});
		const real = env.DB.batch.bind(env.DB);
		let first = true;
		const spy = vi.spyOn(env.DB, "batch").mockImplementation(async (s) => {
			// The other PATCH commits between this one's revision check and its commit.
			if (first) {
				first = false;
				expect((await patch("c6", body("a.html"))).status).toBe(200);
			}
			return real(s);
		});
		const lost = await patch("c6", body("b.html"));
		spy.mockRestore();
		expect(lost.status).toBe(409);
		expect(await lost.json()).toMatchObject({ code: "stale_revision" });
		expect(await track("c6")).toMatchObject({
			revision: 2,
			config: { delivery: { indexFile: "a.html" } },
		});
		const h = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM history WHERE track_id = 'c6' AND action = 'track.update'",
		).first<number>("n");
		expect(h).toBe(1);
		const ops = await env.DB.prepare(
			"SELECT state FROM operations WHERE track_id = 'c6' AND kind = 'track_apply' ORDER BY created_at",
		).all<{ state: string }>();
		expect(ops.results.map((o) => o.state)).not.toContain("failed");
	});
});
