import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AssertFailed, batch } from "../../worker/db";
import { ApiError } from "../../worker/errors";
import {
	acquireLeases,
	leaseAssert,
	registerStep,
	releaseStmt,
} from "../../worker/operations";
import { type Principal, serveJwks } from "../helpers/access";
import { call, SERVICE, seedTrack, seedUser } from "../helpers/api";
import { activateFresh, post, readyVersion } from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);

const READER = { email: "reader@example.org" };
const ACTIVATOR = { email: "activator@example.org" };

async function seedOperation(
	id: string,
	trackId: string,
	kind = "track_apply",
) {
	await env.DB.prepare(
		`INSERT INTO operations (id, kind, target, state, track_id, actor_type, actor_id, request_id, input, created_at, updated_at)
		 VALUES (?1, ?2, 'pointer:' || ?3 || ':' || ?1, 'running', ?3, 'user', 'x', 'req', '{}', ?4, ?4)`,
	)
		.bind(id, kind, trackId, Date.now())
		.run();
}

// A two-step "track_apply" stand-in: the real step body comes with the track write endpoints (M18).
registerStep(
	"track_apply",
	async ({ op, budget }) => {
		budget.take();
		if (op.input && (op.input as { fail?: string }).fail === "retryable")
			throw new ApiError("provider_unavailable", "down", undefined, 30);
		return op.cursor === null
			? { state: "running", cursor: { n: 1 }, progress: { done: 1, total: 2 } }
			: {
					state: "succeeded",
					result: { done: true },
					progress: { done: 2, total: 2 },
				};
	},
	(op) => [op.target],
);

beforeAll(async () => {
	await seedTrack("alpha");
	await seedTrack("beta");
	await seedUser(READER.email, false, {
		alpha: { read: true, upload: false, activate: false },
	});
	await seedUser(ACTIVATOR.email, false, {
		alpha: { read: true, upload: false, activate: true },
	});
	await seedOperation("op_alpha", "alpha");
	await seedOperation("op_beta", "beta");
});

describe("operations endpoints", () => {
	it("GET needs read on the operation's track", async () => {
		const ok = await call("GET", "/operations/op_alpha", { as: READER });
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({
			operation: {
				id: "op_alpha",
				kind: "track_apply",
				state: "running",
				trackId: "alpha",
				progress: null,
				error: null,
			},
		});
		const foreign = await call("GET", "/operations/op_beta", { as: READER });
		expect(foreign.status).toBe(403);
		expect(await foreign.json()).toMatchObject({ code: "operation_forbidden" });
		const missing = await call("GET", "/operations/op_none", { as: READER });
		expect(missing.status).toBe(404);
		expect(await missing.json()).toMatchObject({ code: "operation_not_found" });
	});

	it("continue needs the creating action's permission and runs one step per call", async () => {
		const denied = await call("POST", "/operations/op_alpha/continue", {
			as: READER,
		});
		expect(denied.status).toBe(403);
		expect(await denied.json()).toMatchObject({ code: "operation_forbidden" });

		const notAdmin = await call("POST", "/operations/op_alpha/continue", {
			as: ACTIVATOR,
		});
		expect(notAdmin.status).toBe(403);

		const first = await call("POST", "/operations/op_alpha/continue", {
			as: SERVICE,
		});
		expect(first.status).toBe(202);
		expect(await first.json()).toMatchObject({
			operation: { state: "running", progress: { done: 1, total: 2 } },
		});

		const second = await call("POST", "/operations/op_alpha/continue", {
			as: SERVICE,
		});
		expect(second.status).toBe(200);
		const done = (await second.json()) as {
			operation: Record<string, unknown>;
		};
		expect(done.operation).toMatchObject({
			state: "succeeded",
			result: { done: true },
		});
		expect(done.operation.finishedAt).toEqual(expect.any(String));

		// A finished operation is a no-op.
		const third = await call("POST", "/operations/op_alpha/continue", {
			as: SERVICE,
		});
		expect(third.status).toBe(200);
		const row = await env.DB.prepare(
			"SELECT attempts FROM operations WHERE id = 'op_alpha'",
		).first("attempts");
		expect(row).toBe(2);
	});

	it("keeps a retryable provider failure running with retryAfterSeconds", async () => {
		await env.DB.prepare(
			`INSERT INTO operations (id, kind, target, state, track_id, actor_type, actor_id, request_id, input, created_at, updated_at)
			 VALUES ('op_retry', 'track_apply', 'route:alpha', 'running', 'alpha', 'user', 'x', 'req', '{"fail":"retryable"}', 0, 0)`,
		).run();
		const res = await call("POST", "/operations/op_retry/continue", {
			as: SERVICE,
		});
		expect(res.status).toBe(202);
		const { operation } = (await res.json()) as {
			operation: Record<string, unknown>;
		};
		expect(operation).toMatchObject({
			state: "running",
			error: { code: "provider_unavailable" },
		});
		expect(operation.retryAfterSeconds).toBeGreaterThan(25);
		// Before retry_at nothing runs.
		await call("POST", "/operations/op_retry/continue", { as: SERVICE });
		const attempts = await env.DB.prepare(
			"SELECT attempts FROM operations WHERE id = 'op_retry'",
		).first("attempts");
		expect(attempts).toBe(1);
	});
});

describe("publishing operations", () => {
	const UPLOADER = { email: "uploader-g@example.org" };
	const ACT = { email: "activator-g@example.org" };
	const READ = { email: "reader-g@example.org" };

	it("73: GET needs read; continue needs upload, admin or activate by kind", async () => {
		await seedFullTrack({ id: "gamma" });
		const perms = (upload: boolean, activate: boolean) => ({
			gamma: { read: true, upload, activate },
		});
		await seedUser(UPLOADER.email, false, perms(true, false));
		await seedUser(ACT.email, false, perms(false, true));
		await seedUser(READ.email, false, perms(false, false));
		await readyVersion("gamma", "v1");
		await env.R2_WEB.put("gamma/v2/a.txt", "a");
		await post("/tracks/gamma/imports", { version: "v2" });
		await activateFresh("gamma", "v1");
		const ids = Object.fromEntries(
			(
				await env.DB.prepare(
					"SELECT kind, id FROM operations WHERE track_id = 'gamma'",
				).all<{ kind: string; id: string }>()
			).results.map((r) => [r.kind, r.id]),
		);
		const allowed: Record<string, Principal[]> = {
			version_finalize: [UPLOADER, SERVICE],
			version_import: [SERVICE],
			activation: [ACT, SERVICE],
		};
		for (const [kind, ok] of Object.entries(allowed)) {
			const get = await call("GET", `/operations/${ids[kind]}`, { as: READ });
			expect(get.status).toBe(200);
			for (const who of [READ, UPLOADER, ACT, SERVICE]) {
				const res = await call("POST", `/operations/${ids[kind]}/continue`, {
					as: who,
				});
				expect([kind, res.status]).toEqual([
					kind,
					ok.includes(who) ? 200 : 403,
				]);
			}
		}
	});

	it("74: continue of a terminal operation does no work; the DTO never has a cursor", async () => {
		const op = await env.DB.prepare(
			"SELECT id, attempts FROM operations WHERE track_id = 'gamma' AND kind = 'version_import'",
		).first<{ id: string; attempts: number }>();
		const res = await call("POST", `/operations/${op?.id}/continue`, {
			as: SERVICE,
		});
		expect(res.status).toBe(200);
		const body = await res.json<{ operation: Record<string, unknown> }>();
		expect(body.operation.state).toBe("succeeded");
		expect(body.operation).not.toHaveProperty("cursor");
		expect(
			await env.DB.prepare("SELECT attempts FROM operations WHERE id = ?1")
				.bind(op?.id)
				.first("attempts"),
		).toBe(op?.attempts);
	});
});

describe("leases", () => {
	it("are exclusive, fenced by generation and released", async () => {
		const a = (await acquireLeases(env.DB, ["s:1", "s:2"], "op_a")) ?? [];
		expect(a.map((l) => l.generation)).toEqual([1, 1]);
		expect(await acquireLeases(env.DB, ["s:2", "s:3"], "op_b")).toBeNull();
		// The failed attempt holds nothing: s:3 is still free.
		expect(await acquireLeases(env.DB, ["s:3"], "op_c")).not.toBeNull();

		// An expired lease is taken over with a new generation; the old holder can no longer commit.
		await env.DB.prepare(
			"UPDATE leases SET expires_at = 0 WHERE scope = 's:1'",
		).run();
		const b = (await acquireLeases(env.DB, ["s:1"], "op_b")) ?? [];
		expect(b[0]?.generation).toBe(2);
		await expect(batch(env.DB, [leaseAssert(env.DB, a[0])])).rejects.toEqual(
			new AssertFailed("lease_lost"),
		);
		await batch(env.DB, [leaseAssert(env.DB, b[0]), releaseStmt(env.DB, b[0])]);
		expect(await acquireLeases(env.DB, ["s:1"], "op_d")).not.toBeNull();
	});
});
