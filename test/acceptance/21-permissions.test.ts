// Scenario 21: an upload-only user cannot activate; a foreign track is invisible in the list and 403 by
// id; the API on a non-admin hostname is answered by delivery (404); a public GET needs no token.
import { exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, seedUser } from "../helpers/api";
import { activateFresh, getCurrent, readyVersion } from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
const UPLOADER = { email: "ci-upload@example.org" };
beforeAll(async () => {
	await seedFullTrack({ id: "s21" });
	await seedFullTrack({ id: "s21x" });
	await seedUser(UPLOADER.email, false, {
		s21: { read: true, upload: true, activate: false },
	});
});

describe("scenario 21: permissions", () => {
	it("an upload-only user publishes but cannot activate", async () => {
		const reserve = await call("POST", "/tracks/s21/versions", {
			as: UPLOADER,
			body: { version: "v1" },
		});
		expect(reserve.status).toBe(201);
		await readyVersion("s21", "v2");
		const c = await getCurrent("s21", UPLOADER);
		const res = await call("POST", "/tracks/s21/activations", {
			as: UPLOADER,
			body: {
				version: "v2",
				expectedRevision: c.revision,
				expectedPointerEtag: c.etag,
			},
		});
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "track_forbidden" });
	});

	it("a foreign track is invisible in the list and 403 by id", async () => {
		const list = await call("GET", "/tracks", { as: UPLOADER });
		const ids = (await list.json<{ items: { id: string }[] }>()).items.map(
			(t) => t.id,
		);
		expect(ids).toEqual(["s21"]);
		for (const path of [
			"/tracks/s21x",
			"/tracks/s21x/current",
			"/tracks/s21x/history",
			"/tracks/nope",
		]) {
			const res = await call("GET", path, { as: UPLOADER });
			expect([path, res.status]).toEqual([path, 403]);
		}
	});

	it("the API is not served on a public hostname; public GET needs no token", async () => {
		await readyVersion("s21x", "v1", { "index.html": "public page" });
		await activateFresh("s21x", "v1");
		const api = await call("GET", "/tracks", {
			as: UPLOADER,
			base: "https://s21x.example.org",
		});
		expect(api.status).toBe(404);
		const page = await exports.default.fetch(
			new Request("https://s21x.example.org/index.html"),
		);
		expect(page.status).toBe(200);
		expect(await page.text()).toBe("public page");
	});
});
