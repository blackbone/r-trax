// Scenario 09: Unicode, space, `%` and look-alike prefixes round-trip registration → signed URL path →
// object key → public URL (single PUT and multipart); encoded separators and dot segments are refused
// before signing and at delivery.
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeKey } from "../../worker/shared/route.js";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { serveS3, upload } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
beforeAll(async () => {
	// `site/prod/` vs `site/production/`, versions `12` vs `122`: none may see the other's objects.
	await seedFullTrack({ id: "prod", prefix: "site/prod/" });
	await seedFullTrack({ id: "production", prefix: "site/production/" });
});

type Item = {
	status: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	uploadId?: string;
};
const MiB = 1024 * 1024;
const PATH = "dir with space/ü 100%+#?.txt";
const BIG = "видео/clip 1%.bin";

const post = async <T>(t: string, path: string, body?: unknown) => {
	const res = await call("POST", `/tracks/${t}${path}`, { as: SERVICE, body });
	expect(res.status).toBeLessThan(300);
	return res.json<T>();
};

async function publish(t: string, v: string, body: string, big: Uint8Array) {
	await post(t, "/versions", { version: v });
	const { items } = await post<{ items: Item[] }>(t, `/versions/${v}/uploads`, {
		files: [
			{ path: PATH, size: body.length, contentType: "text/plain" },
			{ path: BIG, size: big.length, contentType: "application/octet-stream" },
		],
	});
	const prefix = t === "prod" ? "site/prod/" : "site/production/";
	expect(new URL(items[0].url).pathname).toBe(
		`/example-web/${encodeKey(`${prefix}${v}/${PATH}`)}`,
	);
	expect((await upload(items[0], body)).status).toBe(200);
	const u = items[1].uploadId as string;
	const { items: parts } = await post<{ items: Item[] }>(
		t,
		`/versions/${v}/uploads/${encodeURIComponent(u)}/parts`,
		{ partNumbers: [1, 2] },
	);
	expect(new URL(parts[0].url).pathname).toBe(
		`/example-web/${encodeKey(`${prefix}${v}/${BIG}`)}`,
	);
	for (const [i, p] of parts.entries())
		expect(
			(await upload(p, big.slice(i * 5 * MiB, (i + 1) * 5 * MiB))).status,
		).toBe(200);
	await post(t, `/versions/${v}/uploads/${u}/complete`);
	expect(await (await env.R2_WEB.get(`${prefix}${v}/${PATH}`))?.text()).toBe(
		body,
	);
	expect((await env.R2_WEB.head(`${prefix}${v}/${BIG}`))?.size).toBe(
		big.length,
	);
}

describe("scenario 09: paths", () => {
	it("round-trips odd paths through both upload modes and keeps look-alike prefixes apart", async () => {
		const big = (n: number) => new Uint8Array(6 * MiB + 7).fill(n);
		await publish("prod", "12", "prod 12", big(1));
		await publish("prod", "122", "prod 122", big(2));
		await publish("production", "12", "production 12", big(3));
		for (const [t, v, body, fill] of [
			["prod", "12", "prod 12", 1],
			["prod", "122", "prod 122", 2],
			["production", "12", "production 12", 3],
		] as const) {
			const files = await (
				await call("GET", `/tracks/${t}/versions/${v}/files`, { as: SERVICE })
			).json<{ items: { path: string; urls: { pinned: string } }[] }>();
			expect(files.items.map((f) => f.path).sort()).toEqual([PATH, BIG].sort());
			const byPath = new Map(files.items.map((f) => [f.path, f.urls.pinned]));
			const small = await exports.default.fetch(
				new Request(byPath.get(PATH) as string),
			);
			expect(await small.text()).toBe(body);
			const large = await exports.default.fetch(
				new Request(byPath.get(BIG) as string),
			);
			const got = new Uint8Array(await large.arrayBuffer());
			expect(got.length).toBe(6 * MiB + 7);
			expect(got[0]).toBe(fill);
		}
	});

	it("refuses encoded separators and dot segments before signing and at delivery", async () => {
		await post("prod", "/versions", { version: "bad" });
		for (const path of ["a%2Fb", "a%5Cb", "../current", "a/./b", "a/../b"]) {
			const res = await call("POST", "/tracks/prod/versions/bad/uploads", {
				as: SERVICE,
				body: { files: [{ path, size: 1, contentType: "text/plain" }] },
			});
			expect(res.status).toBe(422);
			expect((await res.json<{ code: string }>()).code).toBe("invalid_path");
		}
		for (const p of ["/~v/12/a%2Fb", "/~v/12/..%2f..%2fcurrent", "/a%5Cb"]) {
			const res = await exports.default.fetch(
				new Request(`https://prod.example.org${p}`),
			);
			expect(res.status).toBe(404);
		}
	});
});
