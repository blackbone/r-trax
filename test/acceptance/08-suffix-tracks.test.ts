// Scenario 08: two suffix tracks share one Workers Route; each serves its own object; disabling one keeps
// the shared route and the other track serving.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";
import {
	AZONE,
	create,
	input,
	type Result,
	settle,
	zones,
} from "../helpers/tracks";

serveJwks();

const users = async () =>
	(
		await env.DB.prepare(
			"SELECT u.track_id FROM cf_resources r JOIN cf_resource_users u ON u.resource_id = r.id WHERE r.cf_key = 'pub.test/cfg/*' ORDER BY 1",
		).all<{ track_id: string }>()
	).results.map((r) => r.track_id);

describe("scenario 08: suffix tracks", () => {
	it("share one route; disabling one keeps the route and the other track", async () => {
		const cf = fakeCloudflare(zones());
		for (const [id, suffix] of [
			["live", ".live"],
			["json", ".json"],
		]) {
			await create(
				input({
					id,
					zoneId: AZONE,
					hostname: "pub.test",
					mount: "/cfg/",
					suffix,
				}),
			);
			await env.R2_WEB.put(`${id}/current`, "v1");
			await env.R2_WEB.put(`${id}/v1/app`, `body of ${id}`);
		}
		expect(cf.zone(AZONE).routes.map((r) => r.pattern)).toEqual([
			"pub.test/cfg/*",
		]);
		expect(await users()).toEqual(["json", "live"]);

		const get = (path: string) =>
			exports.default.fetch(`https://pub.test${path}`);
		expect(await (await get("/cfg/app.live")).text()).toBe("body of live");
		expect(await (await get("/cfg/app.json")).text()).toBe("body of json");
		expect((await get("/cfg/app.xml")).status).toBe(404);

		const res = await call("POST", "/tracks/live/disable", { as: SERVICE });
		const op = await settle(
			(await res.json<Result>()).operation as NonNullable<Result["operation"]>,
		);
		expect(op).toMatchObject({
			state: "succeeded",
			result: { routeStatus: "disabled", released: [{ action: "released" }] },
		});
		expect(cf.zone(AZONE).routes.map((r) => r.pattern)).toEqual([
			"pub.test/cfg/*",
		]);
		expect(cf.calls.some((c) => c.method === "DELETE")).toBe(false);
		expect(await users()).toEqual(["json"]);
		expect((await get("/cfg/app.live")).status).toBe(404);
		expect(await (await get("/cfg/app.json")).text()).toBe("body of json");
	});
});
