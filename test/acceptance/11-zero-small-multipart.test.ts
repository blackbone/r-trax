// Scenario 11: a zero-byte file, a small file and an 11 MiB multipart file (one part sent twice) end up
// in R2 with the declared sizes and pass finalize; no API route accepts file bodies (bytes go only to the S3 endpoint).
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { S3_HOST, s3Calls, serveS3, upload } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
beforeAll(() => seedFullTrack({ id: "sizes" }));

type Item = {
	path: string;
	status: string;
	mode: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	uploadId?: string;
};
const MiB = 1024 * 1024;

const post = async <T>(path: string, body?: unknown) => {
	const res = await call("POST", `/tracks/sizes${path}`, { as: SERVICE, body });
	expect(res.status).toBeLessThan(300);
	return res.json<T>();
};

describe("scenario 11: zero, small and multipart", () => {
	it("stores every file with its declared size; a re-sent part replaces the first", async () => {
		await post("/versions", { version: "v1" });
		const big = Uint8Array.from({ length: 11 * MiB }, (_, i) => i % 253);
		const { items } = await post<{ items: Item[] }>("/versions/v1/uploads", {
			files: [
				{ path: "empty.txt", size: 0, contentType: "text/plain" },
				{ path: "small.txt", size: 5, contentType: "text/plain" },
				{ path: "big.bin", size: big.length, contentType: "video/mp4" },
			],
		});
		expect(items.map((i) => i.mode)).toEqual(["single", "single", "multipart"]);
		expect((await upload(items[0], "")).status).toBe(200);
		expect((await upload(items[1], "small")).status).toBe(200);
		const u = items[2].uploadId as string;
		const { items: parts } = await post<{ items: Item[] }>(
			`/versions/v1/uploads/${u}/parts`,
			{ partNumbers: [1, 2, 3] },
		);
		const slice = (n: number) => big.slice((n - 1) * 5 * MiB, n * 5 * MiB);
		await upload(parts[0], new Uint8Array(5 * MiB).fill(9));
		for (const [i, p] of parts.entries())
			expect((await upload(p, slice(i + 1))).status).toBe(200);
		expect(await post(`/versions/v1/uploads/${u}/complete`)).toMatchObject({
			status: "uploaded",
			mode: "multipart",
		});

		const sizes = await Promise.all(
			["empty.txt", "small.txt", "big.bin"].map(
				async (p) => (await env.R2_WEB.head(`sizes/v1/${p}`))?.size,
			),
		);
		expect(sizes).toEqual([0, 5, 11 * MiB]);
		const obj = (await env.R2_WEB.get("sizes/v1/big.bin")) as R2ObjectBody;
		expect(new Uint8Array(await obj.arrayBuffer())).toEqual(big);
		expect(
			(await env.R2_WEB.head("sizes/v1/big.bin"))?.httpMetadata?.contentType,
		).toBe("video/mp4");
		// Verified with the declared sizes.
		const fin = await post<{
			version: { state: string; fileCount: number; totalBytes: number };
		}>("/versions/v1/finalize");
		expect(fin.version).toMatchObject({
			state: "ready",
			fileCount: 3,
			totalBytes: 11 * MiB + 5,
		});
		// Every byte went to the S3 endpoint, none through the API.
		expect(s3Calls.filter((c) => c.method === "PUT")).toHaveLength(6);
		expect(
			items.every((i) => i.mode === "multipart" || i.url.startsWith(S3_HOST)),
		).toBe(true);
	});

	it("no API route accepts a file body", async () => {
		await post("/versions", { version: "v2" });
		const res = await call("POST", "/tracks/sizes/versions/v2/uploads", {
			as: SERVICE,
			body: {
				files: [
					{ path: "a.txt", size: 1, contentType: "text/plain", body: "x" },
				],
			},
		});
		expect(res.status).toBe(400);
		const put = await call("PUT", "/tracks/sizes/versions/v2/files/a.txt", {
			as: SERVICE,
			body: "x",
		});
		expect(put.status).toBe(404);
	});
});
