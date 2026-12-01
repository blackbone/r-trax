import { env, exports } from "cloudflare:workers";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { loadConfig } from "../../worker/env";
import { encodeKey } from "../../worker/shared/route.js";
import { registerUploads } from "../../worker/uploads";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import {
	abortSession,
	putPart,
	S3_HOST,
	s3Calls,
	serveS3,
	upload,
} from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
afterEach(() => vi.restoreAllMocks());

type Item = {
	path: string;
	status: "pending" | "uploaded";
	mode: "single" | "multipart";
	method: string;
	url: string;
	headers: Record<string, string>;
	expiresAt: string;
	uploadId?: string;
	partSize?: number;
	partCount?: number;
};
type Err = { code: string; details?: Record<string, unknown> };
type FileIn = { path: string; size: number; contentType: string } & Record<
	string,
	unknown
>;

const T = "up";
const bucket = env.R2_WEB;
const enc = (s: string) => new TextEncoder().encode(s);
const file = (path: string, body = path, extra = {}): FileIn => ({
	path,
	size: enc(body).length,
	contentType: "text/plain",
	...extra,
});

const register = (v: string, files: unknown[], t = T) =>
	call("POST", `/tracks/${t}/versions/${v}/uploads`, {
		as: SERVICE,
		body: { files },
	});
async function registerOk(v: string, files: unknown[], t = T) {
	const res = await register(v, files, t);
	expect(res.status).toBe(200);
	return (await res.json<{ items: Item[] }>()).items;
}
async function reserve(v: string, t = T) {
	const res = await call("POST", `/tracks/${t}/versions`, {
		as: SERVICE,
		body: { version: v },
	});
	expect(res.status).toBe(201);
}
const sql = (q: string, ...p: unknown[]) =>
	env.DB.prepare(q)
		.bind(...p)
		.run();
const rows = async (v: string, t = T) =>
	(
		await env.DB.prepare(
			"SELECT * FROM version_files WHERE track_id = ?1 AND version_id = ?2 ORDER BY path",
		)
			.bind(t, v)
			.all<Record<string, unknown>>()
	).results;

beforeAll(async () => {
	await seedFullTrack({ id: T });
	await seedFullTrack({ id: "upnum", pinned: "numeric" });
});

describe("POST …/uploads: single PUT", () => {
	it("10: returns exactly the signed headers, the encoded key path and the expiry", async () => {
		await reserve("s10");
		const before = Date.now();
		const [a, b] = await registerOk("s10", [
			file("assets/logo.svg", "<svg/>", { contentType: "image/svg+xml" }),
			file("index.html", "<p>", {
				contentType: "text/html; charset=utf-8",
				cacheControl: "no-cache",
				contentLanguage: "en",
			}),
		]);
		expect(a).toMatchObject({
			status: "pending",
			mode: "single",
			method: "PUT",
		});
		expect(a.headers).toEqual({
			"If-None-Match": "*",
			"Content-Type": "image/svg+xml",
			"Content-Length": "6",
		});
		expect(b.headers).toEqual({
			"If-None-Match": "*",
			"Content-Type": "text/html; charset=utf-8",
			"Content-Length": "3",
			"Cache-Control": "no-cache",
			"Content-Language": "en",
		});
		const u = new URL(a.url);
		expect(u.origin).toBe(S3_HOST);
		expect(u.pathname).toBe(
			`/example-web/${encodeKey("up/s10/assets/logo.svg")}`,
		);
		expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe(
			"content-length;content-type;host;if-none-match",
		);
		expect(new URL(b.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
			"cache-control;content-language;content-length;content-type;host;if-none-match",
		);
		expect(u.searchParams.get("X-Amz-Expires")).toBe("900");
		const exp = Date.parse(a.expiresAt);
		expect(exp % 1000).toBe(0);
		expect(exp).toBeGreaterThanOrEqual(
			Math.floor(before / 1000) * 1000 + 900_000,
		);
		expect(exp).toBeLessThanOrEqual(Date.now() + 900_000);
		expect(b.expiresAt).toBe(a.expiresAt);
		const stored = await rows("s10");
		expect(stored.map((r) => r.url_expires_at)).toEqual([exp, exp]);
		expect(stored[1].meta).toBe(
			'{"cacheControl":"no-cache","contentLanguage":"en"}',
		);
	});

	it("11: accepts a batch of N, refuses N + 1 and duplicate paths", async () => {
		await reserve("s11");
		const n = loadConfig(env).upload.urlsPerRequest;
		const five = Array.from({ length: n }, (_, i) => file(`f${i}.txt`));
		expect(await registerOk("s11", five)).toHaveLength(n);
		const six = await register("s11", [...five, file("extra.txt")]);
		expect(six.status).toBe(400);
		expect(await six.json<Err>()).toMatchObject({
			code: "invalid_request",
			details: { max: n },
		});
		const dup = await register("s11", [file("d.txt"), file("d.txt")]);
		expect(dup.status).toBe(400);
		expect((await rows("s11")).map((r) => r.path)).not.toContain("d.txt");
	});

	it("12: re-request before upload re-issues, after upload says uploaded, wrong size is a mismatch", async () => {
		await reserve("s12");
		const [first] = await registerOk("s12", [file("a.txt", "hello")]);
		await sql(
			"UPDATE version_files SET url_expires_at = 1 WHERE track_id = ?1 AND version_id = 's12'",
			T,
		);
		const [again] = await registerOk("s12", [file("a.txt", "hello")]);
		expect(again.status).toBe("pending");
		expect(again.url).toBeTruthy();
		const stored = await rows("s12");
		expect(stored).toHaveLength(1);
		expect(stored[0].url_expires_at).toBe(Date.parse(again.expiresAt));
		expect((await upload(first, "hello")).status).toBe(200);
		const [done] = await registerOk("s12", [file("a.txt", "hello")]);
		expect(done).toEqual({ path: "a.txt", status: "uploaded", mode: "single" });

		await registerOk("s12", [file("b.txt", "four")]);
		await bucket.put("up/s12/b.txt", "longer body");
		const res = await register("s12", [file("b.txt", "four")]);
		expect(res.status).toBe(409);
		expect(await res.json<Err>()).toMatchObject({
			code: "object_mismatch",
			details: { path: "b.txt", expected: 4, actual: 11 },
		});
	});

	it("13: the same path with other parameters is a file_conflict", async () => {
		await reserve("s13");
		await registerOk("s13", [
			file("a.txt", "abc", { cacheControl: "no-cache" }),
		]);
		for (const changed of [
			file("a.txt", "abcd", { cacheControl: "no-cache" }),
			file("a.txt", "abc", {
				cacheControl: "no-cache",
				contentType: "text/css",
			}),
			file("a.txt", "abc", { cacheControl: "no-store" }),
			file("a.txt", "abc"),
		]) {
			const res = await register("s13", [changed]);
			expect(res.status).toBe(409);
			expect(await res.json<Err>()).toMatchObject({
				code: "file_conflict",
				details: { path: "a.txt", reason: "different_parameters" },
			});
		}
	});

	it("14: a second PUT with a still valid URL gets 412 and the bytes stay", async () => {
		await reserve("s14");
		const [it1] = await registerOk("s14", [file("a.txt", "first")]);
		expect((await upload(it1, "first")).status).toBe(200);
		expect((await upload(it1, "other")).status).toBe(412);
		expect(await (await bucket.get("up/s14/a.txt"))?.text()).toBe("first");
	});

	it("15: refuses every invalid path before registering anything", async () => {
		await reserve("s15");
		const cases: [string, string][] = [
			["", "empty"],
			["a\uD800", "malformed_unicode"],
			["a\u0001b", "control_char"],
			["a\\b", "backslash"],
			["/a", "absolute"],
			["a/", "trailing_slash"],
			["a//b", "empty_segment"],
			["../current", "dot_segment"],
			["a/./b", "dot_segment"],
			["a%2Fb", "encoded_separator"],
			["~v/x/a", "reserved_segment"],
			["x".repeat(1020), "too_long"],
		];
		for (const [path, reason] of cases) {
			const res = await register("s15", [
				file("ok.txt"),
				{ ...file("p"), path },
			]);
			expect(res.status).toBe(422);
			expect(await res.json<Err>()).toMatchObject({
				code: "invalid_path",
				details: { reason },
			});
		}
		await reserve("1", "upnum");
		const num = await register("1", [file("12/a.txt")], "upnum");
		expect((await num.json<Err>()).details?.reason).toBe("reserved_segment");
		expect(await rows("s15")).toEqual([]);
		// Every URL stays inside the version prefix; the pointer key ("up/current") is unreachable.
		const items = await registerOk("s15", [file("current"), file("x/current")]);
		for (const i of items)
			expect(new URL(i.url).pathname.startsWith("/example-web/up/s15/")).toBe(
				true,
			);
	});

	it("16: Unicode, space and % survive registration → URL → object key → files list → public URL", async () => {
		await reserve("s16");
		const path = "dir with space/ü 100%+x.txt";
		const [item] = await registerOk("s16", [file(path, "bytes")]);
		expect((await upload(item, "bytes")).status).toBe(200);
		const key = `up/s16/${path}`;
		expect(s3Calls).toEqual([{ method: "PUT", bucket: "example-web", key }]);
		expect(await (await bucket.get(key))?.text()).toBe("bytes");
		const files = await (
			await call("GET", "/tracks/up/versions/s16/files", { as: SERVICE })
		).json<{ items: { path: string; urls: { pinned: string } }[] }>();
		expect(files.items[0].path).toBe(path);
		const res = await exports.default.fetch(
			new Request(files.items[0].urls.pinned),
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("bytes");
	});

	it("17: refuses unsupported metadata and unknown keys", async () => {
		await reserve("s17");
		for (const [extra, field] of [
			[{ cacheControl: "no-cache\u0007" }, "cacheControl"],
			[{ contentType: "text" }, "contentType"],
			[{ contentType: "text/plain\u0000" }, "contentType"],
			[{ contentLanguage: "" }, "contentLanguage"],
		] as const) {
			const res = await register("s17", [file("a.txt", "a", extra)]);
			expect(res.status).toBe(422);
			expect(await res.json<Err>()).toMatchObject({
				code: "unsupported_metadata",
				details: { field },
			});
		}
		const unknown = await register("s17", [
			file("a.txt", "a", { checksum: "x" }),
		]);
		expect(unknown.status).toBe(400);
		expect((await unknown.json<Err>()).code).toBe("invalid_request");
		expect(await rows("s17")).toEqual([]);
	});

	it("18: refuses files larger than partBytes × 1000", async () => {
		await reserve("s18");
		const max = loadConfig(env).upload.partBytes * 1000;
		const res = await register("s18", [
			{
				path: "huge.bin",
				size: max + 1,
				contentType: "application/octet-stream",
			},
		]);
		expect(res.status).toBe(422);
		expect(await res.json<Err>()).toMatchObject({
			code: "file_too_large",
			details: { max },
		});
	});

	it("19: without signing secrets nothing is registered (503 signer_not_configured)", async () => {
		await reserve("s19");
		const e = {
			...env,
			R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY: "",
		} as unknown as Env;
		const ctx = {
			env: e,
			cfg: loadConfig(e),
			db: env.DB,
			id: { type: "service" as const, id: "t", admin: true, tracks: {} },
			requestId: "r",
			log: () => {},
			waitUntil: () => {},
		};
		await expect(
			registerUploads(ctx, T, "s19", [file("a.txt")]),
		).rejects.toMatchObject({ code: "signer_not_configured", status: 503 });
		expect(await rows("s19")).toEqual([]);
	});

	it("20: version states: ready / aborted / imported refuse, verifying accepts only registered paths", async () => {
		for (const [v, set] of [
			["s20r", "state = 'ready'"],
			["s20a", "state = 'aborted'"],
			["s20i", "origin = 'imported'"],
		]) {
			await reserve(v);
			await sql(
				`UPDATE versions SET ${set} WHERE track_id = ?1 AND id = ?2`,
				T,
				v,
			);
			const res = await register(v, [file("a.txt")]);
			expect(res.status).toBe(409);
			expect((await res.json<Err>()).code).toBe("version_state_conflict");
		}
		await reserve("s20v");
		await registerOk("s20v", [file("a.txt")]);
		await sql(
			"UPDATE versions SET state = 'verifying' WHERE track_id = ?1 AND id = 's20v'",
			T,
		);
		const closed = await register("s20v", [file("a.txt"), file("new.txt")]);
		expect(closed.status).toBe(409);
		expect(await closed.json<Err>()).toMatchObject({
			code: "upload_set_closed",
			details: { path: "new.txt", state: "verifying" },
		});
		const [again] = await registerOk("s20v", [file("a.txt")]);
		expect(again.url).toBeTruthy();
	});

	it("21: a zero-byte file is registered, uploaded and verified", async () => {
		await reserve("s21");
		const [item] = await registerOk("s21", [file("empty.txt", "")]);
		expect(item.headers["Content-Length"]).toBe("0");
		expect((await upload(item, "")).status).toBe(200);
		expect((await bucket.head("up/s21/empty.txt"))?.size).toBe(0);
		const [done] = await registerOk("s21", [file("empty.txt", "")]);
		expect(done.status).toBe("uploaded");
		const fin = await call("POST", `/tracks/${T}/versions/s21/finalize`, {
			as: SERVICE,
		});
		expect(await fin.json()).toMatchObject({
			version: { state: "ready", fileCount: 1, totalBytes: 0 },
		});
	});
});

describe("POST …/uploads: multipart registration", () => {
	it("returns the session descriptor and keeps it on re-request", async () => {
		await reserve("m1");
		const big = {
			path: "video/intro.mp4",
			size: 11 * 1024 * 1024,
			contentType: "video/mp4",
		};
		const [d] = await registerOk("m1", [big]);
		expect(d).toEqual({
			path: big.path,
			status: "pending",
			mode: "multipart",
			uploadId: expect.stringMatching(/^upl_[0-9a-z]{20}$/),
			partSize: 5242880,
			partCount: 3,
		});
		const [r] = await rows("m1");
		expect(r.r2_upload_id).toEqual(expect.any(String));
		expect(r.url_expires_at).toBeNull();
		const [again] = await registerOk("m1", [big]);
		expect(again).toEqual(d);
		expect((await rows("m1"))[0].r2_upload_id).toBe(r.r2_upload_id);
		expect(JSON.stringify(d)).not.toContain(String(r.r2_upload_id));
	});
});

const MiB = 1024 * 1024;
type PartUrl = {
	partNumber: number;
	method: string;
	url: string;
	headers: Record<string, string>;
	expiresAt: string;
};
const bytes = (n: number, seed = 1) =>
	Uint8Array.from({ length: n }, (_, i) => (i * seed) % 251);
const bigFile = (path: string, size = 11 * MiB) => ({
	path,
	size,
	contentType: "application/octet-stream",
});
const parts = (v: string, u: string, partNumbers: number[]) =>
	call("POST", `/tracks/${T}/versions/${v}/uploads/${u}/parts`, {
		as: SERVICE,
		body: { partNumbers },
	});
async function partsOk(v: string, u: string, partNumbers: number[]) {
	const res = await parts(v, u, partNumbers);
	expect(res.status).toBe(200);
	return (await res.json<{ items: PartUrl[] }>()).items;
}
const complete = (v: string, u: string) =>
	call("POST", `/tracks/${T}/versions/${v}/uploads/${u}/complete`, {
		as: SERVICE,
	});
/** Registers an 11 MiB file and returns its descriptor, body and stored R2 upload id. */
async function startBig(v: string, path = "big.bin") {
	await reserve(v);
	const [d] = await registerOk(v, [bigFile(path)]);
	const body = bytes(11 * MiB);
	const r2 = String((await rows(v)).find((r) => r.path === path)?.r2_upload_id);
	return { d, body, r2, key: `up/${v}/${path}` };
}
/** Uploads the given parts (1-based) of `body` with fresh part URLs. */
async function sendParts(v: string, u: string, body: Uint8Array, ns: number[]) {
	for (const p of await partsOk(v, u, ns)) {
		const from = (p.partNumber - 1) * 5 * MiB;
		const res = await upload(p, body.slice(from, from + 5 * MiB));
		expect(res.status).toBe(200);
	}
}

describe("multipart parts and complete", () => {
	it("22: part URLs carry partNumber/uploadId and the exact part lengths; range and count are checked", async () => {
		const { d, r2 } = await startBig("m22");
		expect(d).toMatchObject({
			mode: "multipart",
			partCount: 3,
			partSize: 5 * MiB,
		});
		const items = await partsOk("m22", d.uploadId as string, [1, 2, 3]);
		expect(items.map((p) => p.partNumber)).toEqual([1, 2, 3]);
		expect(items.map((p) => p.headers)).toEqual([
			{ "Content-Length": "5242880" },
			{ "Content-Length": "5242880" },
			{ "Content-Length": "1048576" },
		]);
		const u = new URL(items[0].url);
		expect(u.pathname).toBe(`/example-web/${encodeKey("up/m22/big.bin")}`);
		expect(u.searchParams.get("partNumber")).toBe("1");
		expect(u.searchParams.get("uploadId")).toBe(r2);
		expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe(
			"content-length;host",
		);
		expect(items[0]).toMatchObject({ method: "PUT" });
		for (const bad of [[0], [4], [1, 1]]) {
			const res = await parts("m22", d.uploadId as string, bad);
			expect(res.status).toBe(400);
			expect((await res.json<Err>()).code).toBe("invalid_request");
		}
		const n = loadConfig(env).upload.urlsPerRequest;
		const many = await parts(
			"m22",
			d.uploadId as string,
			Array.from({ length: n + 1 }, (_, i) => i + 1),
		);
		expect(many.status).toBe(400);
		expect(await many.json<Err>()).toMatchObject({
			code: "invalid_request",
			details: { max: n },
		});
		expect(s3Calls).toEqual([]);
	});

	it("23: complete (no body) assembles from ListParts ETags; replays and re-requests say uploaded", async () => {
		const { d, body, key } = await startBig("m23");
		const u = d.uploadId as string;
		await sendParts("m23", u, body, [1, 2, 3]);
		const res = await complete("m23", u);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			path: "big.bin",
			status: "uploaded",
			mode: "multipart",
			uploadId: u,
		});
		const obj = await bucket.get(key);
		expect(obj?.size).toBe(11 * MiB);
		expect(new Uint8Array(await (obj as R2ObjectBody).arrayBuffer())).toEqual(
			body,
		);
		expect(s3Calls.map((c) => c.op)).toEqual([
			"part",
			"part",
			"part",
			"listParts",
			"complete",
		]);
		expect((await rows("m23"))[0].state).toBe("complete");
		s3Calls.length = 0;
		const again = await complete("m23", u);
		expect(again.status).toBe(200);
		expect(s3Calls).toEqual([]);
		const [re] = await registerOk("m23", [bigFile("big.bin")]);
		expect(re).toEqual({
			path: "big.bin",
			status: "uploaded",
			mode: "multipart",
			uploadId: u,
		});
		expect((await parts("m23", u, [1])).status).toBe(409);
	});

	it("23: the ETags sent to Complete are exactly those ListParts returned", async () => {
		const { d, body } = await startBig("m23e");
		const u = d.uploadId as string;
		const etags: string[] = [];
		for (const p of await partsOk("m23e", u, [1, 2, 3])) {
			const from = (p.partNumber - 1) * 5 * MiB;
			const res = await upload(p, body.slice(from, from + 5 * MiB));
			etags.push(res.headers.get("etag") as string);
		}
		expect((await complete("m23e", u)).status).toBe(200);
		expect(s3Calls.find((c) => c.op === "complete")?.etags).toEqual(etags);
	});

	it("24: a re-sent part replaces the first one (scenario 11)", async () => {
		const { d, body, key } = await startBig("m24");
		const u = d.uploadId as string;
		const [p2] = await partsOk("m24", u, [2]);
		await upload(p2, bytes(5 * MiB, 7));
		await sendParts("m24", u, body, [1, 2, 3]);
		expect((await complete("m24", u)).status).toBe(200);
		const obj = (await bucket.get(key)) as R2ObjectBody;
		expect(new Uint8Array(await obj.arrayBuffer())).toEqual(body);
	});

	it("25: missing part and wrong part size are invalid_parts; the session stays usable", async () => {
		const { d, body, key, r2 } = await startBig("m25");
		const u = d.uploadId as string;
		await sendParts("m25", u, body, [1, 3]);
		const missing = await complete("m25", u);
		expect(missing.status).toBe(422);
		expect(await missing.json<Err>()).toMatchObject({
			code: "invalid_parts",
			details: {
				reason: "missing_part",
				field: "parts[2]",
				expected: 5 * MiB,
				actual: null,
			},
		});
		await putPart(bucket, key, r2, 2, bytes(10));
		const wrong = await complete("m25", u);
		expect(wrong.status).toBe(422);
		expect(await wrong.json<Err>()).toMatchObject({
			code: "invalid_parts",
			details: {
				reason: "wrong_part_size",
				field: "parts[2]",
				expected: 5 * MiB,
				actual: 10,
			},
		});
		expect(s3Calls.some((c) => c.op === "complete")).toBe(false);
		await sendParts("m25", u, body, [2]);
		expect((await complete("m25", u)).status).toBe(200);
		expect((await bucket.head(key))?.size).toBe(11 * MiB);
	});

	it("26: a session lost behind the service's back is upload_expired; uploads opens a new one under the same uploadId", async () => {
		const { d, body, key, r2 } = await startBig("m26");
		const u = d.uploadId as string;
		await sendParts("m26", u, body, [1]);
		await abortSession(bucket, key, r2);
		const res = await complete("m26", u);
		expect(res.status).toBe(409);
		expect((await res.json<Err>()).code).toBe("upload_expired");
		expect((await rows("m26"))[0].r2_upload_id).toBeNull();
		const expired = await parts("m26", u, [1]);
		expect((await expired.json<Err>()).code).toBe("upload_expired");
		const [again] = await registerOk("m26", [bigFile("big.bin")]);
		expect(again).toEqual(d);
		const r2b = (await rows("m26"))[0].r2_upload_id;
		expect(r2b).toEqual(expect.any(String));
		expect(r2b).not.toBe(r2);
		await sendParts("m26", u, body, [1, 2, 3]);
		expect((await complete("m26", u)).status).toBe(200);
	});

	it("27: an object already present decides without ListParts/Complete; a 412 race is resolved by a second head", async () => {
		const a = await startBig("m27a");
		await bucket.put(a.key, bytes(11 * MiB));
		expect((await complete("m27a", a.d.uploadId as string)).status).toBe(200);
		expect(s3Calls).toEqual([]);
		expect((await rows("m27a"))[0].state).toBe("complete");

		const b = await startBig("m27b");
		await bucket.put(b.key, "short");
		const mismatch = await complete("m27b", b.d.uploadId as string);
		expect(mismatch.status).toBe(409);
		expect(await mismatch.json<Err>()).toMatchObject({
			code: "object_mismatch",
			details: { expected: 11 * MiB, actual: 5 },
		});

		// Race: the object appears between the key-free check and Complete → the fake answers 412.
		const c = await startBig("m27c");
		const u = c.d.uploadId as string;
		await sendParts("m27c", u, c.body, [1, 2, 3]);
		const head = bucket.head.bind(bucket);
		let heads = 0;
		vi.spyOn(bucket, "head").mockImplementation(async (k) => {
			if (k === c.key && ++heads === 1) {
				const r = await head(k);
				await bucket.put(c.key, bytes(11 * MiB, 3));
				return r;
			}
			return head(k);
		});
		const race = await complete("m27c", u);
		expect(race.status).toBe(200);
		// key-free check, the fake's conditional Complete (412), the second head
		expect(heads).toBe(3);
		expect(s3Calls.filter((x) => x.op === "complete")).toHaveLength(1);
		const won = (await bucket.get(c.key)) as R2ObjectBody;
		expect(new Uint8Array(await won.arrayBuffer())).toEqual(bytes(11 * MiB, 3));
		expect((await rows("m27c"))[0].state).toBe("complete");
	});

	it("28: unknown upload id, or one of another version, is upload_not_found", async () => {
		const { d } = await startBig("m28");
		await reserve("m28b");
		for (const [v, u] of [
			["m28", "upl_00000000000000000000"],
			["m28b", d.uploadId as string],
		]) {
			for (const res of [await parts(v, u, [1]), await complete(v, u)]) {
				expect(res.status).toBe(404);
				expect((await res.json<Err>()).code).toBe("upload_not_found");
			}
		}
	});
});

describe("logging", () => {
	it("29: no log line carries a signed URL, X-Amz- parameters or an R2 upload id", async () => {
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
			lines.push(a.map(String).join(" "));
		});
		await reserve("s29");
		const items = await registerOk("s29", [
			file("a.txt", "abc"),
			{
				path: "big.bin",
				size: 7 * 1024 * 1024,
				contentType: "application/octet-stream",
			},
		]);
		await upload(items[0], "abc");
		await registerOk("s29", [file("a.txt", "abc")]);
		const r2Id = String((await rows("s29"))[1].r2_upload_id);
		expect(lines.length).toBeGreaterThan(0);
		expect(lines.some((l) => l.includes("upload.registered"))).toBe(true);
		for (const l of lines) {
			expect(l).not.toContain("X-Amz-");
			expect(l).not.toContain(S3_HOST);
			expect(l).not.toContain(r2Id);
		}
	});
});
