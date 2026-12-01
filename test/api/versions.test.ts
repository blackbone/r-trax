import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE, seedUser } from "../helpers/api";
import { serveS3, upload } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);

type Version = {
	id: string;
	state: string;
	active: boolean;
	urls: { previewUrl: string | null; baseUrl: string | null };
};
type Err = { code: string; details?: Record<string, unknown> };

const READER = { email: "versions-reader@example.org" };
const bucket = env.R2_WEB;

const reserve = (t: string, body: unknown, headers?: Record<string, string>) =>
	call("POST", `/tracks/${t}/versions`, { as: SERVICE, body, headers });

async function reserveOk(t: string, version?: string): Promise<Version> {
	const res = await reserve(t, version === undefined ? {} : { version });
	expect(res.status).toBe(201);
	return (await res.json<{ version: Version }>()).version;
}

const sql = (q: string, ...p: unknown[]) =>
	env.DB.prepare(q)
		.bind(...p)
		.run();
const count = async (q: string, ...p: unknown[]) =>
	(
		await env.DB.prepare(q)
			.bind(...p)
			.first<{ n: number }>()
	)?.n;

beforeAll(async () => {
	await seedFullTrack({ id: "ver" });
	await seedFullTrack({ id: "num", pinned: "numeric" });
	await seedFullTrack({ id: "remap", identity: "other/default/elsewhere" });
	await seedFullTrack({ id: "list" });
	await seedFullTrack({ id: "files", indexFile: null });
	await seedUser(READER.email, false, {
		ver: { read: true, upload: false, activate: false },
	});
});

describe("POST /tracks/{t}/versions", () => {
	it("1: reserves a client id as uploading and records version.create", async () => {
		const v = await reserveOk("ver", "release-1");
		expect(v).toMatchObject({
			id: "release-1",
			state: "uploading",
			origin: "uploaded",
			active: false,
			createdBy: { type: "service", id: "ci.access" },
		});
		expect(
			await count(
				"SELECT count(*) AS n FROM history WHERE track_id = 'ver' AND action = 'version.create' AND new_value = 'release-1' AND outcome = 'succeeded'",
			),
		).toBe(1);
	});

	it("2: generates ids: timestamp form on tagged tracks, next integer on numeric tracks", async () => {
		expect((await reserveOk("ver")).id).toMatch(
			/^\d{8}-\d{6}-[0-9a-hjkmnp-tv-z]{4}$/,
		);
		expect((await reserveOk("num", "7")).id).toBe("7");
		expect((await reserveOk("num")).id).toBe("8");
		await sql("UPDATE tracks SET pointer_value = '41' WHERE id = 'num'");
		expect((await reserveOk("num")).id).toBe("42");
		expect((await reserveOk("num")).id).toBe("43");
	});

	it("3: rejects bad grammar, the pointer file name and non-numeric ids on numeric tracks", async () => {
		for (const [t, version, reason] of [
			["ver", "-bad", "grammar"],
			["ver", "a/b", "grammar"],
			["ver", "current", "pointer_file"],
			["num", "abc", "numeric_required"],
		]) {
			const res = await reserve(t, { version });
			expect(res.status).toBe(422);
			const e = await res.json<Err>();
			expect(e.code).toBe("invalid_version_id");
			expect(e.details?.reason).toBe(reason);
		}
	});

	it("4: never reuses an id, aborted ones included", async () => {
		await reserveOk("ver", "dup");
		const res = await reserve("ver", { version: "dup" });
		expect(res.status).toBe(409);
		expect(await res.json<Err>()).toMatchObject({
			code: "version_exists",
			details: { reason: "id_used", state: "uploading" },
		});
		await sql(
			"UPDATE versions SET state = 'aborted' WHERE track_id = 'ver' AND id = 'dup'",
		);
		expect(
			(await (await reserve("ver", { version: "dup" })).json<Err>()).details,
		).toMatchObject({ reason: "id_used", state: "aborted" });
	});

	it("5: refuses an id whose prefix already holds objects, without creating a row", async () => {
		await bucket.put("ver/taken/x.txt", "x");
		const res = await reserve("ver", { version: "taken" });
		expect(res.status).toBe(409);
		expect(await res.json<Err>()).toMatchObject({
			code: "version_exists",
			details: { reason: "objects_exist" },
		});
		expect(
			await count(
				"SELECT count(*) AS n FROM versions WHERE track_id = 'ver' AND id = 'taken'",
			),
		).toBe(0);
	});

	it("6: replays the 201 for the same Idempotency-Key and refuses it for another body", async () => {
		const h = { "Idempotency-Key": "reserve-idem-1" };
		const a = await reserve("ver", { version: "idem" }, h);
		const b = await reserve("ver", { version: "idem" }, h);
		expect(a.status).toBe(201);
		expect(b.status).toBe(201);
		expect(b.headers.get("Idempotency-Replayed")).toBe("true");
		expect(await b.json()).toEqual(await a.json());
		expect(
			await count(
				"SELECT count(*) AS n FROM versions WHERE track_id = 'ver' AND id = 'idem'",
			),
		).toBe(1);
		const c = await reserve("ver", { version: "idem-2" }, h);
		expect(c.status).toBe(409);
		expect((await c.json<Err>()).code).toBe("idempotency_key_reused");
	});

	it("6: a lost response is replayed from the result committed with the row", async () => {
		const h = { "Idempotency-Key": "reserve-crash-1" };
		const first = await (await reserve("ver", {}, h)).json<{
			version: Version;
		}>();
		// The row and the completed key were written in one batch; the retry reserves nothing new.
		const before = await count(
			"SELECT count(*) AS n FROM versions WHERE track_id = 'ver'",
		);
		const retry = await reserve("ver", {}, h);
		expect(retry.status).toBe(201);
		expect(await retry.json()).toEqual(first);
		expect(
			await count("SELECT count(*) AS n FROM versions WHERE track_id = 'ver'"),
		).toBe(before);
	});

	it("7: refuses a track whose binding now maps to another bucket", async () => {
		const res = await reserve("remap", { version: "v1" });
		expect(res.status).toBe(409);
		expect(await res.json<Err>()).toMatchObject({
			code: "bucket_mismatch",
			details: {
				binding: "R2_WEB",
				expected: "other/default/elsewhere",
				actual: `${env.CF_ACCOUNT_ID}/default/example-web`,
			},
		});
	});

	it("needs the upload permission; unknown tracks are 404 for admins", async () => {
		const res = await call("POST", "/tracks/ver/versions", {
			as: READER,
			body: {},
		});
		expect(res.status).toBe(403);
		expect((await res.json<Err>()).code).toBe("track_forbidden");
		expect((await reserve("nope", {})).status).toBe(404);
	});
});

describe("GET versions", () => {
	it("8: lists newest first with cursor paging, active and previewUrl", async () => {
		for (const [id, at] of [
			["a", 1000],
			["b", 2000],
			["c", 3000],
		] as const)
			await sql(
				"INSERT INTO versions (track_id, id, state, origin, created_by_type, created_by_id, created_at) VALUES ('list', ?1, 'ready', 'uploaded', 'user', 'x', ?2)",
				id,
				at,
			);
		await sql(
			"INSERT INTO version_files (track_id, version_id, path, size, content_type, upload_mode, created_at) VALUES ('list', 'b', 'index.html', 1, 'text/html', 'single', 0)",
		);
		await sql("UPDATE tracks SET pointer_value = 'a' WHERE id = 'list'");
		const p1 = await (
			await call("GET", "/tracks/list/versions?limit=2", { as: SERVICE })
		).json<{ items: Version[]; nextCursor: string }>();
		expect(p1.items.map((v) => v.id)).toEqual(["c", "b"]);
		const p2 = await (
			await call(
				"GET",
				`/tracks/list/versions?limit=2&cursor=${p1.nextCursor}`,
				{
					as: SERVICE,
				},
			)
		).json<{ items: Version[]; nextCursor: null }>();
		expect(p2.items.map((v) => v.id)).toEqual(["a"]);
		expect(p2.nextCursor).toBeNull();
		expect(p2.items[0].active).toBe(true);
		expect(p1.items.map((v) => v.active)).toEqual([false, false]);
		expect(p1.items[1].urls.previewUrl).toBe("https://list.example.org/~v/b/");
		expect(p1.items[0].urls.previewUrl).toBeNull();

		const one = await (
			await call("GET", "/tracks/list/versions/b", { as: SERVICE })
		).json<{ version: Version; operation: null }>();
		expect(one.operation).toBeNull();
		expect(one.version.urls.previewUrl).toBe("https://list.example.org/~v/b/");
		const missing = await call("GET", "/tracks/list/versions/zzz", {
			as: SERVICE,
		});
		expect(missing.status).toBe(404);
		expect((await missing.json<Err>()).code).toBe("version_not_found");
	});

	it("9: lists files in byte order; pending until ready; the pinned URL is served by delivery", async () => {
		await reserveOk("files", "v1");
		const paths = ["ä.txt", "a/b.txt", "B.txt", "a.txt"];
		const reg = await call("POST", "/tracks/files/versions/v1/uploads", {
			as: SERVICE,
			body: {
				files: paths.map((path) => ({
					path,
					size: new TextEncoder().encode(path).length,
					contentType: "text/plain",
				})),
			},
		});
		expect(reg.status).toBe(200);
		const { items } = await reg.json<{
			items: { url: string; method: string; headers: Record<string, string> }[];
		}>();
		for (const [i, it] of items.entries())
			expect((await upload(it, paths[i])).status).toBe(200);

		type F = { path: string; status: string; urls: { pinned: string } };
		const list = async (q = "") =>
			(
				await call("GET", `/tracks/files/versions/v1/files${q}`, {
					as: SERVICE,
				})
			).json<{ items: F[]; nextCursor: string | null }>();
		const p1 = await list("?limit=3");
		const p2 = await list(`?limit=3&cursor=${p1.nextCursor}`);
		expect([...p1.items, ...p2.items].map((f) => f.path)).toEqual([
			"B.txt",
			"a.txt",
			"a/b.txt",
			"ä.txt",
		]);
		expect(p1.items.every((f) => f.status === "pending")).toBe(true);
		await sql(
			"UPDATE versions SET state = 'ready' WHERE track_id = 'files' AND id = 'v1'",
		);
		const after = await list();
		expect(after.items.every((f) => f.status === "uploaded")).toBe(true);
		const u = after.items.find((f) => f.path === "ä.txt") as F;
		expect(u.urls.pinned).toBe("https://files.example.org/~v/v1/%C3%A4.txt");
		const res = await exports.default.fetch(new Request(u.urls.pinned));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("ä.txt");
	});
});
