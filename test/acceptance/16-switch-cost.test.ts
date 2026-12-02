// Scenario 16: activation and rollback between a 1-file and a many-file version change only the
// pointer object; no content object is written and the Cloudflare API is never called.
import { env, exports } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serveJwks } from "../helpers/access";
import { serveTokenVerify } from "../helpers/cloudflare";
import { network } from "../helpers/network";
import { activateFresh, readyVersion } from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
beforeAll(() => seedFullTrack({ id: "s16" }));

async function versions() {
	await readyVersion("s16", "one", { "index.html": "one" });
	await readyVersion(
		"s16",
		"many",
		Object.fromEntries(
			Array.from({ length: 20 }, (_, i) => [
				i === 0 ? "index.html" : `p${i}.html`,
				`many ${i}`,
			]),
		),
	);
}

describe("scenario 16: switch cost", () => {
	it("only the pointer object changes", async () => {
		await versions();
		const cf: string[] = [];
		network.use(
			http.all("https://api.cloudflare.com/*", ({ request }) => {
				cf.push(request.url);
				return HttpResponse.json({ success: false }, { status: 500 });
			}),
		);
		serveTokenVerify();
		const b = env.R2_WEB;
		const writes = ["put", "delete", "createMultipartUpload"].map((m) =>
			vi.spyOn(b, m as "put"),
		);
		const listed = async () =>
			(await b.list({ prefix: "s16/" })).objects.map((o) => [o.key, o.etag]);
		const before = (await listed()).filter(([k]) => k !== "s16/current");
		for (const v of ["many", "one", "many", "one"]) {
			expect((await activateFresh("s16", v)).status).toBe(200);
			const page = await exports.default.fetch(
				new Request("https://s16.example.org/index.html"),
			);
			expect(await page.text()).toBe(v === "one" ? "one" : "many 0");
		}
		expect(writes[0].mock.calls.map((c) => c[0])).toEqual(
			Array(4).fill("s16/current"),
		);
		expect(writes[1]).not.toHaveBeenCalled();
		expect(writes[2]).not.toHaveBeenCalled();
		expect((await listed()).filter(([k]) => k !== "s16/current")).toEqual(
			before,
		);
		expect(cf).toEqual([]);
	});
});
