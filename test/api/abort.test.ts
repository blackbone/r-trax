import { env } from "cloudflare:workers";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { serveJwks } from "../helpers/access";
import {
	abort,
	continueOp,
	type Err,
	post,
	putFiles,
	register,
	reserve,
} from "../helpers/publish";
import { s3Calls, serveS3, upload } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
afterEach(() => vi.restoreAllMocks());
const T = "abt";
const bucket = env.R2_WEB;
const MiB = 1024 * 1024;
beforeAll(() => seedFullTrack({ id: T }));

const fileRows = async (v: string) =>
	(
		await env.DB.prepare(
			"SELECT path, state, r2_upload_id FROM version_files WHERE track_id = ?1 AND version_id = ?2 ORDER BY path",
		)
			.bind(T, v)
			.all<{ path: string; state: string; r2_upload_id: string | null }>()
	).results;
const big = (path: string) => ({
	path,
	size: 7 * MiB,
	contentType: "application/octet-stream",
});

describe("abort", () => {
	it("42: abort of an uploading version is immediate; uploaded objects are kept", async () => {
		await reserve(T, "v42");
		await putFiles(T, "v42", { "a.txt": "aaa" });
		await bucket.put("abt/v42/stray.txt", "x");
		await bucket.put("abt/v1/other.txt", "y");
		const list = vi.spyOn(bucket, "list");
		const del = vi.spyOn(bucket, "delete");
		const { status, body } = await abort(T, "v42");
		expect(status).toBe(200);
		expect(body.version.state).toBe("aborted");
		expect(body.operation).toMatchObject({
			kind: "version_abort",
			state: "succeeded",
			result: { multipartAborted: 0, objectsDeleted: 0 },
		});
		expect(list).not.toHaveBeenCalled();
		expect(del).not.toHaveBeenCalled();
		for (const k of ["abt/v42/a.txt", "abt/v42/stray.txt", "abt/v1/other.txt"])
			expect(await bucket.head(k)).not.toBeNull();
		const h = await env.DB.prepare(
			"SELECT outcome, details FROM history WHERE track_id = ?1 AND action = 'version.abort' AND new_value = 'v42'",
		)
			.bind(T)
			.first<{ outcome: string; details: string }>();
		expect(h).toEqual({
			outcome: "succeeded",
			details: '{"fromState":"uploading"}',
		});
	});

	it("43: open multipart sessions are aborted in the first step; a later part PUT fails", async () => {
		await reserve(T, "v43");
		const [d] = await register(T, "v43", [big("big.bin")]);
		const parts = await (
			await post(`/tracks/${T}/versions/v43/uploads/${d.uploadId}/parts`, {
				partNumbers: [1],
			})
		).json<{
			items: { url: string; method: string; headers: Record<string, string> }[];
		}>();
		const { body } = await abort(T, "v43");
		expect(body.operation?.result).toEqual({
			multipartAborted: 1,
			objectsDeleted: 0,
		});
		expect(await fileRows("v43")).toEqual([
			{ path: "big.bin", state: "aborted", r2_upload_id: null },
		]);
		const res = await upload(parts.items[0], new Uint8Array(5 * MiB));
		expect(res.status).toBe(404);
	});

	it("44: many sessions take several steps through continue", async () => {
		await reserve(T, "v44");
		await register(
			T,
			"v44",
			Array.from({ length: 5 }, (_, i) => big(`b${i}.bin`)),
		);
		const first = await abort(T, "v44");
		expect(first.status).toBe(202);
		expect(first.body.version.state).toBe("aborted");
		const next = await continueOp(first.body.operation?.id as string);
		expect(next.status).toBe(200);
		expect(next.operation.result).toEqual({
			multipartAborted: 5,
			objectsDeleted: 0,
		});
		expect((await fileRows("v44")).every((r) => r.state === "aborted")).toBe(
			true,
		);
	});

	it("45: ready, imported and the active version cannot be aborted", async () => {
		for (const [v, set, reason] of [
			["v45r", "state = 'ready'", "ready"],
			["v45i", "origin = 'imported', state = 'ready'", "imported"],
		]) {
			await reserve(T, v);
			await env.DB.prepare(
				`UPDATE versions SET ${set} WHERE track_id = ?1 AND id = ?2`,
			)
				.bind(T, v)
				.run();
			const { status, body } = await abort(T, v);
			expect(status).toBe(409);
			expect(body as unknown as Err).toMatchObject({
				code: "version_state_conflict",
				details: { reason },
			});
		}
		await reserve(T, "v45a");
		await env.DB.prepare(
			"UPDATE tracks SET pointer_value = 'v45a' WHERE id = ?1",
		)
			.bind(T)
			.run();
		const active = await abort(T, "v45a");
		expect(active.status).toBe(409);
		expect((active.body as unknown as Err).details?.reason).toBe("active");
		await env.DB.prepare("UPDATE tracks SET pointer_value = NULL WHERE id = ?1")
			.bind(T)
			.run();
	});

	it("46: a second abort returns operation null; the id is never reserved again", async () => {
		await reserve(T, "v46");
		await abort(T, "v46");
		const again = await abort(T, "v46");
		expect(again).toMatchObject({
			status: 200,
			body: { version: { state: "aborted" }, operation: null },
		});
		const res = await post(`/tracks/${T}/versions`, { version: "v46" });
		expect(res.status).toBe(409);
		expect(await res.json<Err>()).toMatchObject({
			code: "version_exists",
			details: { reason: "id_used" },
		});
	});

	it("47: uploads, parts and complete after abort are version_state_conflict", async () => {
		await reserve(T, "v47");
		const [d] = await register(T, "v47", [big("big.bin")]);
		await abort(T, "v47");
		s3Calls.length = 0;
		for (const res of [
			await post(`/tracks/${T}/versions/v47/uploads`, {
				files: [{ path: "a.txt", size: 1, contentType: "text/plain" }],
			}),
			await post(`/tracks/${T}/versions/v47/uploads/${d.uploadId}/parts`, {
				partNumbers: [1],
			}),
			await post(`/tracks/${T}/versions/v47/uploads/${d.uploadId}/complete`),
		]) {
			expect(res.status).toBe(409);
			expect((await res.json<Err>()).code).toBe("version_state_conflict");
		}
		expect(s3Calls).toEqual([]);
	});
});
