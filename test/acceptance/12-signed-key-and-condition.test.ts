// Scenario 12: no URL can be issued for the pointer key or outside the version prefix; a second PUT to a
// written key is refused (412, bytes unchanged); a re-issue for a written path says "uploaded"; a part
// URL is bound to its key, session and length.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { serveS3, upload } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
beforeAll(() => seedFullTrack({ id: "cond", pointerFile: "current" }));

type Item = {
	status: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	uploadId?: string;
};
const MiB = 1024 * 1024;
const file = (path: string, size: number) => ({
	path,
	size,
	contentType: "text/plain",
});
const register = (files: unknown[]) =>
	call("POST", "/tracks/cond/versions/v1/uploads", {
		as: SERVICE,
		body: { files },
	});

describe("scenario 12: signed key and condition", () => {
	it("keeps every URL inside the version prefix and refuses overwrites", async () => {
		await call("POST", "/tracks/cond/versions", {
			as: SERVICE,
			body: { version: "v1" },
		});
		for (const path of [
			"../current",
			"../v2/a.txt",
			"/current",
			"a/../../current",
		]) {
			const res = await register([file(path, 1)]);
			expect(res.status).toBe(422);
		}
		const id = await call("POST", "/tracks/cond/versions", {
			as: SERVICE,
			body: { version: "current" },
		});
		expect((await id.json<{ code: string }>()).code).toBe("invalid_version_id");

		const res = await register([file("current", 5), file("big.bin", 7 * MiB)]);
		const { items } = await res.json<{ items: Item[] }>();
		expect(new URL(items[0].url).pathname).toBe("/example-web/cond/v1/current");
		expect(items[0].headers["If-None-Match"]).toBe("*");
		expect((await upload(items[0], "first")).status).toBe(200);
		expect((await upload(items[0], "again")).status).toBe(412);
		expect(await (await env.R2_WEB.get("cond/v1/current"))?.text()).toBe(
			"first",
		);
		expect(await env.R2_WEB.head("cond/current")).toBeNull();

		const again = await (await register([file("current", 5)])).json<{
			items: Item[];
		}>();
		expect(again.items[0]).toEqual({
			path: "current",
			status: "uploaded",
			mode: "single",
		});

		// Part URLs: path inside the prefix, signed length per part; a body of another length is refused.
		const u = items[1].uploadId as string;
		const parts = await (
			await call("POST", `/tracks/cond/versions/v1/uploads/${u}/parts`, {
				as: SERVICE,
				body: { partNumbers: [1, 2] },
			})
		).json<{ items: Item[] }>();
		for (const p of parts.items)
			expect(new URL(p.url).pathname).toBe("/example-web/cond/v1/big.bin");
		const wrong = await fetch(parts.items[1].url, {
			method: "PUT",
			headers: parts.items[1].headers,
			body: new Uint8Array(5),
		}).catch(() => null);
		expect(wrong === null || wrong.status === 403).toBe(true);
	});
});
