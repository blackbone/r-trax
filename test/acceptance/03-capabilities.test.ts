// Scenario 03: mode availability comes from read-only capability checks; a Free zone is offered Worker
// mode, and every unavailable mode names the operator action.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { ZoneDetailResponse } from "../../worker/api/schemas";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";

serveJwks();

const FREE = "3".repeat(32);
const PRO = "4".repeat(32);
const NOPLAN = "5".repeat(32);
const FOREIGN = "6".repeat(32);

beforeEach(async () => {
	await env.DB.prepare("DELETE FROM inventory_cache").run();
});

const caps = async (zoneId: string) => {
	const res = await call("GET", `/zones/${zoneId}/hosts`, { as: SERVICE });
	expect(res.status).toBe(200);
	return (await res.json<ZoneDetailResponse>()).capabilities;
};

describe("scenario 03: capabilities", () => {
	it("derives each zone's modes from reads only", async () => {
		const cf = fakeCloudflare([
			{
				id: FREE,
				name: "free.example",
				plan: "free",
				snippetsMode: "forbidden",
			},
			{ id: PRO, name: "pro.example", plan: "pro", deny: ["routes.read"] },
			{
				id: NOPLAN,
				name: "noplan.example",
				plan: null,
				deny: ["snippets.read"],
			},
			{
				id: FOREIGN,
				name: "foreign.example",
				plan: "business",
				accountId: "f".repeat(32),
			},
		]);

		const free = await caps(FREE);
		expect(free.recommendedMode).toBe("worker");
		expect(free.worker).toMatchObject({
			status: "available",
			write: "checked_at_apply",
		});
		expect(free.snippet).toMatchObject({
			status: "unavailable",
			reason: "plan",
		});
		expect(free.snippet.message).toContain(
			"Use Worker mode or upgrade the zone",
		);

		const pro = await caps(PRO);
		expect(pro.recommendedMode).toBe("snippet");
		expect(pro.worker).toMatchObject({
			status: "unavailable",
			reason: "permission",
			permission: "Workers Routes Read",
		});
		expect(pro.worker.message).toContain('"Workers Routes: Read"');
		expect(pro.snippet).toMatchObject({
			status: "available",
			used: 0,
			limit: 25,
		});

		const noplan = await caps(NOPLAN);
		expect(noplan.snippet).toMatchObject({
			status: "unavailable",
			reason: "permission_or_plan",
			permission: "Snippets Write",
		});
		expect(noplan.recommendedMode).toBe("worker");

		const foreign = await caps(FOREIGN);
		expect(foreign.worker).toMatchObject({
			status: "unavailable",
			reason: "other_account",
		});
		expect(foreign.worker.message).toContain("Use Snippet mode");
		expect(foreign.recommendedMode).toBe("snippet");

		// Read-only: no call other than GET reached the API.
		expect(cf.calls.every((c) => c.method === "GET")).toBe(true);
	});
});
