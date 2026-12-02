import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writePointer } from "../../worker/storage";
import { serveJwks } from "../helpers/access";
import { seedUser } from "../helpers/api";
import { serveTokenVerify } from "../helpers/cloudflare";
import { network } from "../helpers/network";
import {
	activate,
	activateFresh,
	continueOp,
	getCurrent,
	historyOf,
	post,
	readyVersion,
	seedActivation,
} from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
afterEach(() => vi.restoreAllMocks());
const bucket = env.R2_WEB;

/** A fresh track with ready versions v1 and v2. */
async function track(id: string, versions = ["v1", "v2"]): Promise<string> {
	await seedFullTrack({ id });
	for (const v of versions) await readyVersion(id, v);
	return id;
}
const pointerPuts = (put: { mock: { calls: unknown[][] } }, t: string) =>
	put.mock.calls.filter((c) => c[0] === `${t}/current`).length;
const opCount = async (t: string) =>
	env.DB.prepare(
		"SELECT COUNT(*) AS n FROM operations WHERE track_id = ?1 AND kind = 'activation'",
	)
		.bind(t)
		.first<number>("n");

describe("activation", () => {
	it("53: the first activation creates the pointer object", async () => {
		const t = await track("ac53");
		const r = await activate(t, {
			version: "v1",
			expectedRevision: 0,
			expectedPointerEtag: null,
		});
		expect(r.status).toBe(200);
		expect(r.body.operation).toMatchObject({
			kind: "activation",
			state: "succeeded",
			versionId: "v1",
			result: {
				changed: true,
				from: null,
				to: "v1",
				revision: 1,
				propagation: { mode: "worker", maxDelaySeconds: 0 },
			},
		});
		expect(r.body.current).toMatchObject({
			version: "v1",
			valid: true,
			versionState: "ready",
			revision: 1,
			source: "service",
			drift: false,
			pendingOperationId: null,
		});
		const o = await bucket.get(`${t}/current`);
		expect(await o?.text()).toBe("v1");
		expect(o?.customMetadata?.operationId).toBe(r.body.operation.id);
		expect(o?.httpMetadata?.contentType).toBe("text/plain");
		expect(r.body.current.etag).toBe(o?.etag);
		expect(await historyOf(t, "pointer.activate")).toMatchObject([
			{
				outcome: "succeeded",
				actor_type: "service",
				old_value: null,
				new_value: "v1",
				revision: 1,
				operation_id: r.body.operation.id,
			},
		]);
	});

	it("54: a second activation with the values from current → revision 2, previousVersion", async () => {
		const t = await track("ac54");
		await activateFresh(t, "v1");
		const r = await activateFresh(t, "v2");
		expect(r.status).toBe(200);
		expect(r.body.current).toMatchObject({
			version: "v2",
			revision: 2,
			previousVersion: "v1",
		});
		expect((await getCurrent(t)).previousVersion).toBe("v1");
	});

	it("55: a stale revision is 409 with details.current; pointer unchanged; history failed", async () => {
		const t = await track("ac55");
		await activateFresh(t, "v1");
		const c = await getCurrent(t);
		const r = await activate(t, {
			version: "v2",
			expectedRevision: 0,
			expectedPointerEtag: null,
		});
		expect(r.status).toBe(409);
		expect(r.body).toMatchObject({
			code: "stale_revision",
			details: {
				current: { version: "v1", revision: 1, etag: c.etag },
				operationId: expect.any(String),
			},
		});
		expect(await (await bucket.get(`${t}/current`))?.text()).toBe("v1");
		expect((await historyOf(t, "pointer.activate")).at(-1)).toMatchObject({
			outcome: "failed",
			old_value: "v1",
			new_value: "v2",
			revision: 1,
		});
	});

	it("56: two activations from one revision: one wins; the winner's key replays without a second write", async () => {
		const t = await track("ac56");
		const put = vi.spyOn(bucket, "put");
		const c = await getCurrent(t);
		const send = async (v: string) => {
			const headers = { "Idempotency-Key": `k56-${v}` };
			const body = {
				version: v,
				expectedRevision: c.revision,
				expectedPointerEtag: c.etag,
			};
			let r = await activate(t, body, { headers });
			for (let i = 0; i < 5 && r.body.code === "operation_in_progress"; i++)
				r = await activate(t, body, { headers });
			return r;
		};
		const results = await Promise.all([send("v1"), send("v2")]);
		const won = results.filter((r) => r.status === 200);
		const lost = results.filter((r) => r.status === 409);
		expect(won).toHaveLength(1);
		expect(lost).toHaveLength(1);
		expect(lost[0].body.code).toBe("stale_revision");
		const winner = won[0].body.operation;
		expect(pointerPuts(put, t)).toBe(1);

		const replay = await activate(
			t,
			{
				version: winner.versionId as string,
				expectedRevision: c.revision,
				expectedPointerEtag: c.etag,
			},
			{ headers: { "Idempotency-Key": `k56-${winner.versionId}` } },
		);
		expect(replay.status).toBe(200);
		expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
		expect(replay.body.operation.id).toBe(winner.id);
		expect(Object.keys(replay.body)).toEqual(["current", "operation"]);
		expect(pointerPuts(put, t)).toBe(1);
	});

	it("57: an already-active target with a current expectation changes nothing", async () => {
		const t = await track("ac57");
		await activateFresh(t, "v1");
		const rows = (await historyOf(t)).length;
		const put = vi.spyOn(bucket, "put");
		const r = await activateFresh(t, "v1");
		expect(r.status).toBe(200);
		expect(r.body.operation.result).toMatchObject({
			changed: false,
			from: "v1",
			to: "v1",
			revision: 1,
		});
		expect(put).not.toHaveBeenCalled();
		expect((await historyOf(t)).length).toBe(rows);
	});

	it("58: a version that is not ready or unknown creates no operation", async () => {
		const t = await track("ac58", []);
		await post(`/tracks/${t}/versions`, { version: "up" });
		const body = { expectedRevision: 0, expectedPointerEtag: null };
		const notReady = await activate(t, { version: "up", ...body });
		expect(notReady.status).toBe(409);
		expect(notReady.body).toMatchObject({
			code: "version_not_ready",
			details: { state: "uploading" },
		});
		const unknown = await activate(t, { version: "nope", ...body });
		expect(unknown.status).toBe(404);
		expect(unknown.body.code).toBe("version_not_found");
		expect(await opCount(t)).toBe(0);
	});

	it("59: crash after the R2 write: current shows the pending value; continue commits once", async () => {
		const t = await track("ac59");
		const input = {
			version: "v1",
			expectedRevision: 0,
			expectedPointerEtag: null,
		};
		await seedActivation(t, "op_ac59", input);
		await writePointer(bucket, `${t}/current`, "v1", null, "op_ac59");
		const c = await getCurrent(t);
		expect(c).toMatchObject({
			version: "v1",
			revision: 0,
			source: "service",
			drift: false,
			pendingOperationId: "op_ac59",
		});
		expect(await historyOf(t, "pointer.external_change")).toEqual([]);
		const put = vi.spyOn(bucket, "put");
		const r = await continueOp("op_ac59");
		expect(r.status).toBe(200);
		expect(r.operation).toMatchObject({
			state: "succeeded",
			result: { changed: true, to: "v1", revision: 1 },
		});
		expect(put).not.toHaveBeenCalled();
		expect(await historyOf(t, "pointer.activate")).toMatchObject([
			{ outcome: "succeeded", actor_id: "alice@example.org", revision: 1 },
		]);
		expect(await getCurrent(t)).toMatchObject({
			version: "v1",
			revision: 1,
			source: "service",
			pendingOperationId: null,
		});
	});

	it("59a: a write landing after the operation was settled as interrupted is its late success", async () => {
		const t = await track("ac59a");
		const input = {
			version: "v1",
			expectedRevision: 0,
			expectedPointerEtag: null,
		};
		await seedActivation(t, "op_ac59a", input, { actor: "bob@example.org" });
		expect((await continueOp("op_ac59a")).operation).toMatchObject({
			state: "failed",
			error: { code: "interrupted" },
		});
		await writePointer(bucket, `${t}/current`, "v1", null, "op_ac59a");
		const c = await getCurrent(t);
		expect(c).toMatchObject({
			version: "v1",
			revision: 1,
			source: "service",
			drift: false,
		});
		const h = await historyOf(t, "pointer.activate");
		expect(h.map((r) => r.outcome)).toEqual(["interrupted", "succeeded"]);
		expect(h[1]).toMatchObject({
			actor_type: "user",
			actor_id: "bob@example.org",
			operation_id: "op_ac59a",
			new_value: "v1",
			revision: 1,
		});
		expect(JSON.parse(h[1].details ?? "")).toEqual({ late: true });
		expect(await historyOf(t, "pointer.external_change")).toEqual([]);
	});

	it("60: crash after the write, then an external overwrite → conflict, no succeeded row", async () => {
		const t = await track("ac60");
		const input = {
			version: "v1",
			expectedRevision: 0,
			expectedPointerEtag: null,
		};
		await seedActivation(t, "op_ac60", input);
		await writePointer(bucket, `${t}/current`, "v1", null, "op_ac60");
		await bucket.put(`${t}/current`, "v2");
		const r = await continueOp("op_ac60");
		expect(r.operation).toMatchObject({
			state: "conflict",
			error: {
				code: "pointer_conflict",
				details: { current: { version: "v2", revision: 1 } },
			},
		});
		expect(
			(await historyOf(t)).filter((h) => h.action.startsWith("pointer.")),
		).toMatchObject([
			{
				action: "pointer.external_change",
				actor_type: "external",
				actor_id: "unknown",
				new_value: "v2",
			},
			{ action: "pointer.activate", outcome: "conflict" },
		]);
		expect(await getCurrent(t)).toMatchObject({
			version: "v2",
			source: "external",
			revision: 1,
		});
	});

	it("61: crash before the R2 write → interrupted, pointer untouched; a new activation succeeds", async () => {
		const t = await track("ac61");
		await seedActivation(t, "op_ac61", {
			version: "v1",
			expectedRevision: 0,
			expectedPointerEtag: null,
		});
		const r = await continueOp("op_ac61");
		expect(r.operation).toMatchObject({
			state: "failed",
			error: { code: "interrupted" },
		});
		expect(await bucket.head(`${t}/current`)).toBeNull();
		expect((await activateFresh(t, "v2")).status).toBe(200);
	});

	it("62: the next activation settles an old unfinished one without a late write", async () => {
		const t = await track("ac62");
		await seedActivation(
			t,
			"op_ac62",
			{ version: "v1", expectedRevision: 0, expectedPointerEtag: null },
			{ attempts: 0, ageMs: 120_000 },
		);
		const put = vi.spyOn(bucket, "put");
		const r = await activateFresh(t, "v2");
		expect(r.status).toBe(200);
		expect(r.body.current.version).toBe("v2");
		expect(pointerPuts(put, t)).toBe(1);
		expect(put.mock.calls[0][1]).toBe("v2");
		expect(
			(await historyOf(t, "pointer.activate")).map((h) => h.outcome),
		).toEqual(["interrupted", "succeeded"]);
	});

	it("63: an external write between the read and the conditional write → stale_revision", async () => {
		const t = await track("ac63");
		const key = `${t}/current`;
		vi.spyOn(bucket, "get").mockImplementationOnce(async () => {
			await bucket.put(key, "ext");
			return null;
		});
		const r = await activate(t, {
			version: "v1",
			expectedRevision: 0,
			expectedPointerEtag: null,
		});
		expect(r.status).toBe(409);
		expect(r.body).toMatchObject({
			code: "stale_revision",
			details: { current: { version: "ext", revision: 1 } },
		});
		expect(await (await bucket.get(key))?.text()).toBe("ext");
		expect(await historyOf(t, "pointer.external_change")).toHaveLength(1);
	});

	it("an external change recorded by a concurrent reader is not recorded again by a stale activation", async () => {
		const t = await track("ac63b");
		const key = `${t}/current`;
		await bucket.put(key, "ext");
		const get = bucket.get.bind(bucket);
		vi.spyOn(bucket, "get").mockImplementationOnce(async (k: string) => {
			const o = await get(k);
			await getCurrent(t);
			return o;
		});
		const r = await activate(t, {
			version: "v1",
			expectedRevision: 0,
			expectedPointerEtag: null,
		});
		expect(r.status).toBe(409);
		expect(r.body).toMatchObject({
			code: "stale_revision",
			details: { current: { version: "ext", revision: 1 } },
		});
		expect(await historyOf(t, "pointer.external_change")).toHaveLength(1);
		expect(await historyOf(t, "pointer.activate")).toMatchObject([
			{ outcome: "failed" },
		]);
	});

	it("64: A → B → A: a client holding the first revision is stale although the etag matches", async () => {
		const t = await track("ac64");
		await activateFresh(t, "v1");
		const first = await getCurrent(t);
		await activateFresh(t, "v2");
		await activateFresh(t, "v1");
		const now = await getCurrent(t);
		expect(now.etag).toBe(first.etag);
		expect(now.revision).toBe(3);
		const r = await activate(t, {
			version: "v2",
			expectedRevision: first.revision,
			expectedPointerEtag: first.etag,
		});
		expect(r.status).toBe(409);
		expect(r.body.code).toBe("stale_revision");
	});

	it("65: rollback is the same request; propagation follows the live mode and TTL", async () => {
		const t = await track("ac65");
		await activateFresh(t, "v1");
		await activateFresh(t, "v2");
		const c = await getCurrent(t);
		expect(c.previousVersion).toBe("v1");
		await env.DB.prepare(
			"UPDATE tracks SET live_mode = 'snippet', live_config = json_set(live_config, '$.delivery.pointerTtlSeconds', 30) WHERE id = ?1",
		)
			.bind(t)
			.run();
		const r = await activateFresh(t, c.previousVersion as string);
		expect(r.status).toBe(200);
		expect(r.body.operation.result).toMatchObject({
			from: "v2",
			to: "v1",
			propagation: { mode: "snippet", maxDelaySeconds: 30 },
		});
		expect(r.body.current.previousVersion).toBe("v2");
	});

	it("66: switching between a 1-file and a many-file version writes only the pointer", async () => {
		await seedFullTrack({ id: "ac66" });
		await readyVersion("ac66", "small");
		await readyVersion(
			"ac66",
			"large",
			Object.fromEntries(
				Array.from({ length: 12 }, (_, i) => [`f${i}.txt`, `${i}`]),
			),
		);
		const cf: string[] = [];
		network.use(
			http.all("https://api.cloudflare.com/*", ({ request }) => {
				cf.push(request.url);
				return HttpResponse.json({ success: false }, { status: 500 });
			}),
		);
		serveTokenVerify();
		const calls = ["put", "delete", "createMultipartUpload"].map((m) =>
			vi.spyOn(bucket, m as "put"),
		);
		for (const v of ["small", "large", "small"])
			expect((await activateFresh("ac66", v)).status).toBe(200);
		expect(calls[0].mock.calls.map((c) => c[0])).toEqual([
			"ac66/current",
			"ac66/current",
			"ac66/current",
		]);
		expect(calls[1]).not.toHaveBeenCalled();
		expect(calls[2]).not.toHaveBeenCalled();
		expect(cf).toEqual([]);
	});

	it("67: an upload-only user cannot activate", async () => {
		const t = await track("ac67", ["v1"]);
		const user = { email: "uploader67@example.org" };
		await seedUser(user.email, false, {
			[t]: { read: true, upload: true, activate: false },
		});
		const r = await activate(
			t,
			{ version: "v1", expectedRevision: 0, expectedPointerEtag: null },
			{ as: user },
		);
		expect(r.status).toBe(403);
		expect(r.body.code).toBe("track_forbidden");
		expect(await opCount(t)).toBe(0);
	});

	it("52: an imported version can be activated; history shows the origin", async () => {
		const t = await track("ac52", []);
		await bucket.put(`${t}/v9/index.html`, "imported");
		expect((await post(`/tracks/${t}/imports`, { version: "v9" })).status).toBe(
			201,
		);
		const r = await activateFresh(t, "v9");
		expect(r.status).toBe(200);
		const [h] = await historyOf(t, "pointer.activate");
		expect(JSON.parse(h.details ?? "")).toEqual({ versionOrigin: "imported" });
	});
});
