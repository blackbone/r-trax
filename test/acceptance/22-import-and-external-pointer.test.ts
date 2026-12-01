// Scenario 22: import registers files without any object write (ETags unchanged); an external pointer
// change is shown by `current` with source "external"; a stale client gets 409 stale_revision.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { serveJwks } from "../helpers/access";
import { activate, activateFresh, getCurrent, post } from "../helpers/publish";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
const b = env.R2_WEB;
beforeAll(async () => {
	await seedFullTrack({ id: "s22" });
	// A prefix filled before r-trax: two versions and a pointer naming the first.
	await b.put("s22/120/index.html", "v120");
	await b.put("s22/121/index.html", "v121");
	await b.put("s22/121/app.js", "js");
	await b.put("s22/current", "120\n");
});

describe("scenario 22: import and external pointer", () => {
	it("imports without writing and shows the external pointer", async () => {
		const etags = async () =>
			(await b.list({ prefix: "s22/" })).objects.map((o) => [o.key, o.etag]);
		const was = await etags();
		const put = vi.spyOn(b, "put");

		const first = await getCurrent("s22");
		expect(first).toMatchObject({
			version: "120",
			source: "external",
			drift: true,
			revision: 1,
			versionState: null,
		});
		for (const v of ["120", "121"]) {
			const res = await post("/tracks/s22/imports", { version: v });
			expect(res.status).toBe(201);
			expect(
				(await res.json<{ version: { state: string; origin: string } }>())
					.version,
			).toMatchObject({ state: "ready", origin: "imported" });
		}
		expect(put).not.toHaveBeenCalled();
		expect(await etags()).toEqual(was);
		expect((await getCurrent("s22")).versionState).toBe("ready");

		expect((await activateFresh("s22", "121")).status).toBe(200);
		await b.put("s22/current", "120");
		const ext = await getCurrent("s22");
		expect(ext).toMatchObject({
			version: "120",
			source: "external",
			drift: true,
			revision: 3,
		});
		const stale = await activate("s22", {
			version: "121",
			expectedRevision: 2,
			expectedPointerEtag: (await b.head("s22/current"))?.etag ?? null,
		});
		expect(stale.status).toBe(409);
		expect(stale.body).toMatchObject({
			code: "stale_revision",
			details: { current: { version: "120", revision: 3 } },
		});
	});
});
