// Scenario 23: rename touches nothing; a move serves the new route, stops the old one and releases its
// resources (Worker mode after the route-table wait, Snippet mode at once); disable removes only managed
// objects and no R2 object.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import { fakeCloudflare } from "../helpers/cloudflare";
import type { Op } from "../helpers/publish";
import {
	AZONE,
	create,
	input,
	opOf,
	patch,
	proceed,
	type Result,
	readySnippet,
	settle,
	snippetOf,
	snippetZone,
	TZONE,
	track,
	writes,
	zones,
} from "../helpers/tracks";

serveJwks();

const etags = async (prefix = "mv/") =>
	(await env.R2_WEB.list({ prefix })).objects
		.map((o) => `${o.key}:${o.etag}`)
		.sort();

describe("scenario 23: rename, move, disable (Worker mode)", () => {
	it("keeps Cloudflare objects on rename, moves make-before-break, disable writes no R2 object", async () => {
		const cf = fakeCloudflare(zones({ routes: [] }));
		cf.mutate((z) =>
			z.get(AZONE)?.routes.push({
				id: "operator",
				pattern: "p9.test/*",
				script: "r-trax",
			}),
		);
		const r = await create(
			input({
				id: "mv",
				prefix: "mv/",
				zoneId: AZONE,
				hostname: "p8.test",
				mount: "/m/",
				suffix: ".j",
			}),
		);
		await env.R2_WEB.put("mv/current", "v1");
		await env.R2_WEB.put("mv/v1/a", "A");
		const get = (url: string) => exports.default.fetch(url);
		expect(await (await get("https://p8.test/m/a.j")).text()).toBe("A");

		// Rename.
		const calls = cf.calls.length;
		const renamed = await patch("mv", { expectedRevision: 1, name: "Moved" });
		expect(await renamed.json()).toMatchObject({
			operation: null,
			track: { name: "Moved", revision: 1 },
		});
		expect(cf.calls.length).toBe(calls);

		// Move to another hostname (an operator route there is reused).
		const route = { ...r.track.config.route, hostname: "p9.test", mount: "/" };
		const moved = await (
			await patch("mv", { expectedRevision: 1, route })
		).json<Result>();
		expect(moved.operation).toMatchObject({ state: "running" });
		expect(moved.operation?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
		let t = await track("mv");
		expect(t).toMatchObject({
			revision: 2,
			appliedRevision: 2,
			live: { route: { hostname: "p9.test" } },
		});
		// The old route is still in Cloudflare during the wait; delivery already follows `live`.
		expect(cf.zone(AZONE).routes.map((x) => x.pattern)).toContain(
			"p8.test/m/*",
		);
		expect(await (await get("https://p9.test/a.j")).text()).toBe("A");
		expect((await get("https://p8.test/m/a.j")).status).toBe(404);

		const done = await proceed(moved.operation?.id as string);
		expect(done).toMatchObject({
			state: "succeeded",
			result: {
				applied: [{ zoneId: AZONE, key: "p9.test/*", action: "reused" }],
				released: [{ zoneId: AZONE, key: "p8.test/m/*", action: "deleted" }],
			},
		});
		expect(cf.zone(AZONE).routes.map((x) => x.pattern)).toEqual(["p9.test/*"]);
		t = await track("mv");
		expect(t.resources.map((x) => [x.key, x.ownership])).toEqual([
			["p9.test/*", "external"],
		]);

		// Disable: the operator route stays, no R2 object changes.
		const before = await etags();
		const dis = await call("POST", "/tracks/mv/disable", { as: SERVICE });
		const d = await dis.json<Result>();
		expect(d.operation).toMatchObject({
			state: "succeeded",
			result: { routeStatus: "disabled" },
		});
		expect(cf.zone(AZONE).routes.map((x) => x.id)).toEqual(["operator"]);
		expect(await etags()).toEqual(before);
		expect((await get("https://p9.test/a.j")).status).toBe(404);
		expect(await track("mv")).toMatchObject({
			routeStatus: "disabled",
			live: null,
			resources: [],
			config: { enabled: false },
		});

		// Disable again re-checks (reconcile) and stays disabled.
		const again = await (
			await call("POST", "/tracks/mv/disable", { as: SERVICE })
		).json<Result>();
		expect(again.operation).toMatchObject({ state: "succeeded" });
		expect(again.track.revision).toBe(3);
	});

	it("Snippet mode: rename touches nothing, a move replaces the rule in place, disable removes both objects", async () => {
		// Four snippets at the fake's default page size of 2 would not fit one step of STEP_BUDGET 12.
		const cf = snippetZone({ snippetPage: 10 });
		const foreign = (n: string) => ({
			id: n,
			snippet_name: n,
			expression: `http.host eq "${n}.example.org"`,
			description: "",
			enabled: true,
			last_updated: "",
		});
		cf.mutate((z) => {
			const zone = z.get(TZONE);
			for (const n of ["before", "after"])
				zone?.snippets.set(n, { files: { "m.js": n }, main: "m.js" });
			zone?.rules.push(foreign("before"));
		});
		await env.R2_WEB.put("sm/v1/a", "A");
		await readySnippet(cf, {
			id: "sm",
			prefix: "sm/",
			hostname: "h1.example.org",
		});
		cf.mutate((z) => z.get(TZONE)?.rules.push(foreign("after")));
		const z = cf.zone(TZONE);
		const old = snippetOf(await track("sm"));
		expect(z.rules.map((r) => r.snippet_name)).toEqual([
			"before",
			old,
			"after",
		]);

		// Rename.
		let calls = cf.calls.length;
		const renamed = await patch("sm", { expectedRevision: 1, name: "Renamed" });
		expect((await renamed.json<Result>()).operation).toBeNull();
		expect(cf.calls.length).toBe(calls);

		// Move to another hostname in the same zone: new snippet, one rules PUT, old snippet deleted.
		cf.probe("h2.example.org", "sm");
		const t = await track("sm");
		calls = cf.calls.length;
		const moved = await settle(
			await opOf(
				await patch("sm", {
					expectedRevision: 1,
					route: { ...t.config.route, hostname: "h2.example.org" },
				}),
			),
		);
		const now = snippetOf(await track("sm"));
		expect(now).not.toBe(old);
		expect(moved).toMatchObject({
			state: "succeeded",
			result: {
				routeStatus: "verified",
				applied: [
					{ zoneId: TZONE, kind: "snippet", key: now, action: "created" },
					{ zoneId: TZONE, kind: "snippet_rule", key: now, action: "created" },
				],
				released: [
					{ zoneId: TZONE, kind: "snippet_rule", key: old, action: "deleted" },
					{ zoneId: TZONE, kind: "snippet", key: old, action: "deleted" },
				],
			},
		});
		expect(writes(cf, calls)).toEqual([
			`PUT /zones/${TZONE}/snippets/${now}`,
			`PUT /zones/${TZONE}/snippets/snippet_rules`,
			`DELETE /zones/${TZONE}/snippets/${old}`,
		]);
		expect(z.rules.map((r) => r.snippet_name)).toEqual([
			"before",
			now,
			"after",
		]);
		expect(z.snippets.has(old)).toBe(false);
		expect((await track("sm")).live?.route.hostname).toBe("h2.example.org");

		// Disable: rule and snippet go, foreign objects and R2 stay.
		const before = await etags("sm/");
		const dis = await call("POST", "/tracks/sm/disable", { as: SERVICE });
		const op = (await dis.json<Result>()).operation as Op;
		expect(await settle(op)).toMatchObject({
			state: "succeeded",
			result: { routeStatus: "disabled" },
		});
		expect(z.rules.map((r) => r.snippet_name)).toEqual(["before", "after"]);
		expect([...z.snippets.keys()].sort()).toEqual(["after", "before"]);
		expect(await etags("sm/")).toEqual(before);
		expect(await track("sm")).toMatchObject({
			routeStatus: "disabled",
			live: null,
			resources: [],
		});
	});
});
