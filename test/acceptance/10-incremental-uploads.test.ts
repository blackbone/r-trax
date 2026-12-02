// Scenario 10: a client registers paths one by one and in batches while it walks a directory; the
// release's file list is never needed up front and file bytes go only to the (fake) S3 endpoint.
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { serveTokenVerify } from "../helpers/cloudflare";
import { network } from "../helpers/network";
import { S3_HOST, s3Calls, serveS3, upload } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
const other: string[] = [];
beforeEach(() => {
	other.length = 0;
	network.use(
		http.all(/^https:\/\/(?!team\.test\/)/, ({ request }) => {
			other.push(request.url);
			return HttpResponse.error();
		}),
	);
	serveTokenVerify();
	serveS3();
});
beforeAll(() => seedFullTrack({ id: "walk" }));

type Item = {
	path: string;
	status: string;
	url: string;
	method: string;
	headers: Record<string, string>;
};

const register = async (files: { path: string; body: string }[]) => {
	const res = await call("POST", "/tracks/walk/versions/w1/uploads", {
		as: SERVICE,
		body: {
			files: files.map((f) => ({
				path: f.path,
				size: f.body.length,
				contentType: "text/plain",
			})),
		},
	});
	expect(res.status).toBe(200);
	return (await res.json<{ items: Item[] }>()).items;
};

describe("scenario 10: incremental uploads", () => {
	it("registers and uploads during an ongoing walk, one by one and in batches", async () => {
		expect(
			(
				await call("POST", "/tracks/walk/versions", {
					as: SERVICE,
					body: { version: "w1" },
				})
			).status,
		).toBe(201);
		const tree = Array.from({ length: 12 }, (_, i) => ({
			path: `dir${i % 3}/file${i}.txt`,
			body: `content ${i}`,
		}));
		// First three files one at a time, then the rest in batches of up to five, interleaved with PUTs.
		const walk = [
			[tree[0]],
			[tree[1]],
			[tree[2]],
			tree.slice(3, 8),
			tree.slice(8),
		];
		for (const step of walk) {
			const items = await register(step);
			expect(items.map((i) => i.path)).toEqual(step.map((f) => f.path));
			for (const [i, item] of items.entries()) {
				expect(item.status).toBe("pending");
				expect(new URL(item.url).origin).toBe(S3_HOST);
				expect((await upload(item, step[i].body)).status).toBe(200);
			}
		}
		expect(s3Calls).toHaveLength(12);
		expect(other.filter((u) => !u.startsWith(S3_HOST))).toEqual([]);
		for (const f of tree)
			expect(await (await env.R2_WEB.get(`walk/w1/${f.path}`))?.text()).toBe(
				f.body,
			);

		// Asking again for anything already sent is a status lookup, not a second upload.
		const again = await register(tree.slice(0, 5));
		expect(again.every((i) => i.status === "uploaded" && !i.url)).toBe(true);
		const files = await (
			await call("GET", "/tracks/walk/versions/w1/files?limit=100", {
				as: SERVICE,
			})
		).json<{ items: { path: string }[] }>();
		expect(files.items.map((f) => f.path).sort()).toEqual(
			tree.map((f) => f.path).sort(),
		);
	});
});
