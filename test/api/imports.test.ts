import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tuning } from "../../worker/versions";
import { serveJwks } from "../helpers/access";
import { call, seedUser } from "../helpers/api";
import {
	continueOp,
	type Err,
	type Op,
	post,
	reserve,
	type VersionResult,
} from "../helpers/publish";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
const T = "imp";
const bucket = env.R2_WEB;
const before = tuning.listPageSize;
beforeAll(async () => {
	tuning.listPageSize = 3;
	await seedFullTrack({ id: T });
});
afterAll(() => {
	tuning.listPageSize = before;
});

type ImportResult = VersionResult & { operation: Op };

async function importVersion(
	v: string,
	headers?: Record<string, string>,
): Promise<{ status: number; body: ImportResult }> {
	const res = await post(`/tracks/${T}/imports`, { version: v }, headers);
	return { status: res.status, body: await res.json<ImportResult>() };
}

/** Continues until the operation is terminal; returns it and the number of continue calls. */
async function settle(op: Op): Promise<{ op: Op; calls: number }> {
	let calls = 0;
	while (op.state === "running") {
		op = (await continueOp(op.id)).operation;
		calls++;
	}
	return { op, calls };
}

const files = async (v: string) =>
	(
		await env.DB.prepare(
			"SELECT path, size, upload_mode, state FROM version_files WHERE track_id = ?1 AND version_id = ?2 ORDER BY path",
		)
			.bind(T, v)
			.all<{ path: string; size: number; upload_mode: string; state: string }>()
	).results;

describe("import", () => {
	it("48: registers every object with its size and writes nothing to R2", async () => {
		await bucket.put("imp/v48/index.html", "<p>hi</p>");
		await bucket.put("imp/v48/a/b c.txt", "12345");
		await bucket.put("imp/current", "v47");
		const keys = ["imp/v48/index.html", "imp/v48/a/b c.txt", "imp/current"];
		const facts = async () =>
			Promise.all(
				keys.map(async (k) => {
					const o = await bucket.head(k);
					return [o?.etag, o?.uploaded.getTime()];
				}),
			);
		const was = await facts();
		const put = vi.spyOn(bucket, "put");
		const { status, body } = await importVersion("v48");
		expect(status).toBe(201);
		expect(body.version).toMatchObject({
			id: "v48",
			state: "ready",
			origin: "imported",
			fileCount: 2,
			totalBytes: 14,
		});
		expect(body.operation).toMatchObject({
			kind: "version_import",
			state: "succeeded",
			result: { fileCount: 2, totalBytes: 14, skipped: 0, problems: [] },
		});
		expect(await files("v48")).toEqual([
			{
				path: "a/b c.txt",
				size: 5,
				upload_mode: "imported",
				state: "complete",
			},
			{
				path: "index.html",
				size: 9,
				upload_mode: "imported",
				state: "complete",
			},
		]);
		expect(put).not.toHaveBeenCalled();
		expect(await facts()).toEqual(was);
		const h = await env.DB.prepare(
			"SELECT outcome, details FROM history WHERE track_id = ?1 AND action = 'version.import' AND new_value = 'v48'",
		)
			.bind(T)
			.first<{ outcome: string; details: string }>();
		expect(h?.outcome).toBe("succeeded");
		expect(JSON.parse(h?.details ?? "")).toMatchObject({
			versionOrigin: "imported",
			fileCount: 2,
			totalBytes: 14,
			skipped: 0,
		});
		const list = await call("GET", `/tracks/${T}/versions/v48/files`, {
			as: { commonName: "ci.access" },
		});
		const page = await list.json<{
			items: { status: string; mode: string }[];
		}>();
		expect(page.items.every((f) => f.status === "uploaded")).toBe(true);
		expect(page.items[0].mode).toBe("imported");
	});

	it("49: a multi-page import runs through continue and registers each key once", async () => {
		const list = vi.spyOn(bucket, "list");
		for (let i = 0; i < 10; i++)
			await bucket.put(`imp/v49/f${String(i).padStart(2, "0")}`, "x".repeat(i));
		const { status, body } = await importVersion("v49");
		expect(status).toBe(201);
		expect(body.operation.state).toBe("running");
		expect(body.version.state).toBe("verifying");
		expect(body.operation.progress).toEqual({ done: 3, total: null });
		const { op, calls } = await settle(body.operation);
		expect(calls).toBe(3);
		expect(op).toMatchObject({
			state: "succeeded",
			result: { fileCount: 10, totalBytes: 45, skipped: 0 },
		});
		const rows = await files("v49");
		expect(rows.map((r) => r.path)).toEqual(
			Array.from({ length: 10 }, (_, i) => `f${String(i).padStart(2, "0")}`),
		);
		// One existence check, then four pages resumed by startAfter only.
		const opts = list.mock.calls.map((c) => c[0] as R2ListOptions);
		expect(opts).toHaveLength(5);
		expect(opts.slice(2).every((o) => o.startAfter !== undefined)).toBe(true);
		expect(opts.every((o) => o.cursor === undefined)).toBe(true);
	});

	it("50: folder markers and dot segments are skipped and reported; an only-invalid prefix fails", async () => {
		await bucket.put("imp/v50/ok.txt", "ok");
		await bucket.put("imp/v50/dir/", "");
		await bucket.put("imp/v50/a/../b.txt", "b");
		const { body } = await importVersion("v50");
		const { op } = await settle(body.operation);
		expect(op).toMatchObject({
			state: "succeeded",
			result: {
				fileCount: 1,
				skipped: 2,
				problems: expect.arrayContaining([
					{ path: "dir/", problem: "invalid_path:trailing_slash" },
					{ path: "a/../b.txt", problem: "invalid_path:dot_segment" },
				]),
			},
		});
		expect((await files("v50")).map((r) => r.path)).toEqual(["ok.txt"]);

		await bucket.put("imp/v50b/only/", "");
		await bucket.put("imp/v50b/./x", "x");
		const bad = await importVersion("v50b");
		const done = await settle(bad.body.operation);
		expect(done.op).toMatchObject({
			state: "failed",
			error: { code: "empty_version" },
		});
		const v = await call("GET", `/tracks/${T}/versions/v50b`, {
			as: { commonName: "ci.access" },
		});
		const vb = await v.json<VersionResult>();
		expect(vb.version.state).toBe("aborted");
		expect(vb.version.verifyError?.problems[0]).toEqual({
			path: "",
			problem: "no_importable_objects",
		});
		expect(await files("v50b")).toEqual([]);
	});

	it("51: empty prefix, existing id, bad id and non-admin are refused", async () => {
		const empty = await importVersion("v51");
		expect(empty.status).toBe(404);
		expect(empty.body as unknown as Err).toMatchObject({
			code: "version_not_found",
			details: { reason: "no_objects" },
		});

		await reserve(T, "v51u");
		await bucket.put("imp/v51u/x", "x");
		const used = await importVersion("v51u");
		expect(used.status).toBe(409);
		expect(used.body as unknown as Err).toMatchObject({
			code: "version_exists",
			details: { reason: "id_used", state: "uploading" },
		});
		const again = await importVersion("v48");
		expect(again.status).toBe(409);

		const bad = await importVersion("current");
		expect(bad.status).toBe(422);
		expect(bad.body as unknown as Err).toMatchObject({
			code: "invalid_version_id",
		});

		const user = { email: "uploader@example.org" };
		await seedUser(user.email, false, {
			[T]: { read: true, upload: true, activate: true },
		});
		const denied = await call("POST", `/tracks/${T}/imports`, {
			as: user,
			body: { version: "v48" },
		});
		expect(denied.status).toBe(403);
		expect(await denied.json()).toMatchObject({ code: "admin_required" });
		const opId = await env.DB.prepare(
			"SELECT id FROM operations WHERE track_id = ?1 AND version_id = 'v48'",
		)
			.bind(T)
			.first<string>("id");
		const cont = await call("POST", `/operations/${opId}/continue`, {
			as: user,
		});
		expect(cont.status).toBe(403);
		expect(await cont.json()).toMatchObject({ code: "operation_forbidden" });
	});

	it("replays the same Idempotency-Key without a second import", async () => {
		await bucket.put("imp/v52/a", "a");
		const key = { "Idempotency-Key": "imp-v52" };
		const first = await importVersion("v52", key);
		const second = await importVersion("v52", key);
		expect(first.status).toBe(201);
		expect(second.status).toBe(201);
		expect(second.body.operation.id).toBe(first.body.operation.id);
		const n = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM operations WHERE track_id = ?1 AND version_id = 'v52'",
		)
			.bind(T)
			.first<number>("n");
		expect(n).toBe(1);
	});
});
