// Scenario 04: storage conflicts are decided by physical bucket and prefix, not by binding name.
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";
import { AZONE, create, input, zones } from "../helpers/tracks";

serveJwks();

const at = (id: string, host: string, binding: string, prefix: string) =>
	input({
		id,
		binding,
		prefix,
		zoneId: AZONE,
		hostname: host,
		mount: "/m/",
		suffix: ".j",
	});

describe("scenario 04: storage conflicts", () => {
	it("two prefixes in one bucket and one prefix in two buckets coexist; aliases and nesting conflict", async () => {
		fakeCloudflare(zones());
		await create(at("web-a", "p1.test", "R2_WEB", "a/"));
		await create(at("web-b", "p2.test", "R2_WEB", "b/"));
		await create(at("cfg-a", "p3.test", "R2_CONFIG", "a/"));

		const alias = await call("POST", "/tracks", {
			as: SERVICE,
			body: at("alias-a", "p4.test", "R2_WEB_ALIAS", "a/"),
		});
		expect(alias.status).toBe(409);
		expect(await alias.json()).toMatchObject({
			code: "storage_conflict",
			details: { reason: "equal_prefix", conflictsWith: ["web-a"] },
		});
		for (const prefix of ["a/b/", ""]) {
			const nested = await call("POST", "/tracks", {
				as: SERVICE,
				body: at("nested", "p5.test", "R2_WEB", prefix),
			});
			expect(nested.status).toBe(409);
			expect(await nested.json()).toMatchObject({
				code: "storage_conflict",
				details: { reason: "nested_prefix" },
			});
		}
		const list = await (await call("GET", "/tracks", { as: SERVICE })).json<{
			items: { id: string }[];
		}>();
		expect(list.items.map((t) => t.id)).toEqual(["cfg-a", "web-a", "web-b"]);
	});
});
