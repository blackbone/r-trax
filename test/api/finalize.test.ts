import { env } from "cloudflare:workers";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { tuning } from "../../worker/versions";
import { serveJwks } from "../helpers/access";
import {
	abort,
	continueOp,
	type Err,
	finalize,
	putFiles,
	register,
	reserve,
	versionState,
} from "../helpers/publish";
import { serveS3, upload } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
afterEach(() => vi.restoreAllMocks());
const T = "fin";
const bucket = env.R2_WEB;
const before = tuning.listPageSize;
beforeAll(async () => {
	tuning.listPageSize = 3;
	await seedFullTrack({ id: T });
});
afterAll(() => {
	tuning.listPageSize = before;
});

const files = (n: number) =>
	Object.fromEntries(
		Array.from({ length: n }, (_, i) => [
			`f${String(i).padStart(2, "0")}.txt`,
			`body ${i}`,
		]),
	);
const history = async (v: string) =>
	(
		await env.DB.prepare(
			"SELECT action, outcome, details FROM history WHERE track_id = ?1 AND new_value = ?2 AND action = 'version.finalize' ORDER BY id",
		)
			.bind(T, v)
			.all<{ action: string; outcome: string; details: string }>()
	).results;

/** finalize, then continue until the operation is terminal. */
async function finalizeAll(v: string) {
	let { status, body } = await finalize(T, v);
	let op = body.operation;
	while (status === 202 && op) {
		({ status, operation: op } = await continueOp(op.id));
	}
	return { status, op };
}

describe("finalize", () => {
	it("30: a complete version becomes ready in one step", async () => {
		await reserve(T, "v30");
		await putFiles(T, "v30", { "a.txt": "aaa", "b/c.txt": "cc" });
		const { status, body } = await finalize(T, "v30");
		expect(status).toBe(200);
		expect(body.version).toMatchObject({
			state: "ready",
			fileCount: 2,
			totalBytes: 5,
			verifyError: null,
		});
		expect(body.operation).toMatchObject({
			kind: "version_finalize",
			state: "succeeded",
			result: { fileCount: 2, totalBytes: 5 },
		});
		expect(await history("v30")).toEqual([
			{
				action: "version.finalize",
				outcome: "succeeded",
				details: '{"fileCount":2,"totalBytes":5}',
			},
		]);
	});

	it("31: many files page through continue with startAfter only, and never head or get", async () => {
		await reserve(T, "v31");
		await putFiles(T, "v31", files(10));
		const list = vi.spyOn(bucket, "list");
		const head = vi.spyOn(bucket, "head");
		const get = vi.spyOn(bucket, "get");
		const first = await finalize(T, "v31");
		expect(first.status).toBe(202);
		expect(first.body.version.state).toBe("verifying");
		expect(first.body.operation?.progress).toEqual({ done: 3, total: 10 });
		let op = first.body.operation;
		let status = 202;
		while (status === 202 && op)
			({ status, operation: op } = await continueOp(op.id));
		expect(status).toBe(200);
		expect(op?.state).toBe("succeeded");
		expect(await versionState(T, "v31")).toBe("ready");
		expect(list).toHaveBeenCalledTimes(4);
		const opts = list.mock.calls.map((c) => c[0] as R2ListOptions);
		expect(opts[0].startAfter).toBeUndefined();
		for (const o of opts.slice(1)) {
			expect(o.startAfter).toMatch(/^fin\/v31\/f\d\d\.txt$/);
			expect(o.cursor).toBeUndefined();
		}
		expect(opts.every((o) => o.prefix === "fin/v31/" && o.limit === 3)).toBe(
			true,
		);
		expect(head).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
	});

	it("32: a missing file fails retryably; after the upload a second finalize succeeds", async () => {
		await reserve(T, "v32");
		await putFiles(T, "v32", { "a.txt": "a" });
		await register(T, "v32", [{ path: "b.txt", size: 2 }]);
		const { status, body } = await finalize(T, "v32");
		expect(status).toBe(200);
		expect(body.operation).toMatchObject({
			state: "failed",
			error: {
				code: "verification_failed",
				details: {
					retryable: true,
					problems: [{ path: "b.txt", problem: "missing" }],
				},
			},
		});
		expect(body.version.state).toBe("verifying");
		expect(body.version.verifyError).toMatchObject({
			retryable: true,
			truncated: false,
			counts: { missing: 1, sizeMismatch: 0, unexpected: 0 },
		});
		expect((await history("v32"))[0].outcome).toBe("failed");
		const [item] = await register(T, "v32", [{ path: "b.txt", size: 2 }]);
		expect((await upload(item, "bb")).status).toBe(200);
		const again = await finalize(T, "v32");
		expect(again.body.version).toMatchObject({
			state: "ready",
			fileCount: 2,
			verifyError: null,
		});
	});

	it("33: a wrong size is not retryable; finalize again is object_mismatch, abort works", async () => {
		await reserve(T, "v33");
		await register(T, "v33", [{ path: "a.txt", size: 3 }]);
		await bucket.put("fin/v33/a.txt", "12345");
		const { body } = await finalize(T, "v33");
		expect(body.version.verifyError).toMatchObject({
			retryable: false,
			counts: { sizeMismatch: 1 },
			problems: [{ path: "a.txt", problem: "size_mismatch" }],
		});
		const again = await finalize(T, "v33");
		expect(again.status).toBe(409);
		expect((again.body as unknown as Err).code).toBe("object_mismatch");
		const a = await abort(T, "v33");
		expect(a.status).toBe(200);
		expect(a.body.version.state).toBe("aborted");
	});

	it("34: an unregistered object under the prefix blocks ready", async () => {
		await reserve(T, "v34");
		await putFiles(T, "v34", { "a.txt": "a" });
		await bucket.put("fin/v34/stray.txt", "x");
		const { body } = await finalize(T, "v34");
		expect(body.operation?.error?.details).toMatchObject({
			retryable: true,
			problems: [{ path: "stray.txt", problem: "unexpected_object" }],
		});
		expect(body.version.state).toBe("verifying");
	});

	it("35: an empty version is empty_version and stays uploading", async () => {
		await reserve(T, "v35");
		const { status, body } = await finalize(T, "v35");
		expect(status).toBe(422);
		expect((body as unknown as Err).code).toBe("empty_version");
		expect(await versionState(T, "v35")).toBe("uploading");
	});

	it("37: two concurrent finalize calls share one operation", async () => {
		await reserve(T, "v37");
		await putFiles(T, "v37", files(10));
		const [a, b] = await Promise.all([finalize(T, "v37"), finalize(T, "v37")]);
		expect(a.body.operation?.id).toBeTruthy();
		expect(b.body.operation?.id).toBe(a.body.operation?.id);
		const n = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM operations WHERE target = 'version:fin/v37'",
		).first<{ n: number }>();
		expect(n?.n).toBe(1);
		const { op } = await finalizeAll("v37");
		expect(op?.state).toBe("succeeded");
	});

	it("38: finalize of a ready version is operation null; the original key replays the first response", async () => {
		await reserve(T, "v38");
		await putFiles(T, "v38", { "a.txt": "a" });
		const key = { "Idempotency-Key": "fin-v38" };
		const first = await finalize(T, "v38", key);
		expect(first.status).toBe(200);
		const plain = await finalize(T, "v38");
		expect(plain).toMatchObject({
			status: 200,
			body: { version: { state: "ready" }, operation: null },
		});
		const res = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM operations WHERE target = 'version:fin/v38'",
		).first<{ n: number }>();
		expect(res?.n).toBe(1);
		const replay = await finalize(T, "v38", key);
		expect(replay.status).toBe(200);
		expect(replay.body.operation?.id).toBe(first.body.operation?.id);
		expect(replay.body.operation?.state).toBe("succeeded");
	});

	it("39: more missing files in one window than a page holds is truncated", async () => {
		await reserve(T, "v39");
		await register(
			T,
			"v39",
			Array.from({ length: 5 }, (_, i) => ({ path: `m${i}`, size: 1 })),
		);
		await register(T, "v39", [
			{ path: "m5", size: 1 },
			{ path: "m6", size: 1 },
		]);
		const { body } = await finalize(T, "v39");
		expect(body.operation?.state).toBe("failed");
		expect(body.version.verifyError).toMatchObject({
			retryable: true,
			truncated: true,
			counts: { missing: 7 },
		});
	});

	it("40: a step whose lease was taken over commits nothing; the next continue resumes from the cursor", async () => {
		await reserve(T, "v40");
		await putFiles(T, "v40", files(10));
		const first = await finalize(T, "v40");
		const id = first.body.operation?.id as string;
		const list = bucket.list.bind(bucket);
		vi.spyOn(bucket, "list").mockImplementationOnce(async (o) => {
			// Another invocation takes the expired lease over (generation + 1) while this step runs.
			await env.DB.prepare(
				"UPDATE leases SET generation = generation + 1, expires_at = 0 WHERE scope = 'version:fin/v40'",
			).run();
			return list(o);
		});
		const lost = await continueOp(id);
		expect(lost.status).toBe(409);
		const stored = await env.DB.prepare(
			"SELECT cursor, progress_done FROM operations WHERE id = ?1",
		)
			.bind(id)
			.first<{ cursor: string; progress_done: number }>();
		expect(stored?.progress_done).toBe(3);
		expect(JSON.parse(stored?.cursor ?? "{}").after).toBe("f02.txt");
		await env.DB.prepare(
			"UPDATE leases SET holder = NULL, expires_at = NULL WHERE scope = 'version:fin/v40'",
		).run();
		const next = await continueOp(id);
		expect(next.operation.progress).toEqual({ done: 6, total: 10 });
	});

	it("41: abort during a running finalize supersedes it; a late finalize commit writes nothing", async () => {
		await reserve(T, "v41");
		await putFiles(T, "v41", files(10));
		const first = await finalize(T, "v41");
		const a = await abort(T, "v41");
		expect(a.body.version.state).toBe("aborted");
		const fin = await continueOp(first.body.operation?.id as string);
		expect(fin.status).toBe(200);
		expect(fin.operation).toMatchObject({
			state: "failed",
			error: { code: "superseded" },
		});

		// Late commit: the abort lands while a finalize step is listing.
		await reserve(T, "v41b");
		await putFiles(T, "v41b", files(4));
		const list = bucket.list.bind(bucket);
		vi.spyOn(bucket, "list").mockImplementationOnce(async (o) => {
			await env.DB.batch([
				env.DB.prepare(
					`UPDATE operations SET state = 'failed', error = '{"code":"superseded","message":"x"}' WHERE target = 'version:fin/v41b' AND state = 'running'`,
				),
				env.DB.prepare(
					"UPDATE versions SET state = 'aborted', aborted_at = 1 WHERE track_id = 'fin' AND id = 'v41b'",
				),
			]);
			return list(o);
		});
		const late = await finalize(T, "v41b");
		expect(late.status).toBe(200);
		expect(late.body.operation).toMatchObject({
			state: "failed",
			error: { code: "superseded" },
		});
		expect(late.body.version.state).toBe("aborted");
		expect(await history("v41b")).toEqual([]);
	});

	it("refuses aborted and imported versions", async () => {
		for (const [v, set] of [
			["v42a", "state = 'aborted'"],
			["v42i", "origin = 'imported', state = 'verifying'"],
		]) {
			await reserve(T, v);
			await env.DB.prepare(
				`UPDATE versions SET ${set} WHERE track_id = ?1 AND id = ?2`,
			)
				.bind(T, v)
				.run();
			const { status, body } = await finalize(T, v);
			expect(status).toBe(409);
			expect((body as unknown as Err).code).toBe("version_state_conflict");
		}
	});
});
