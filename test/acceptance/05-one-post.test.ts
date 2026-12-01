// Scenario 05: one POST /tracks installs a snippet and its rule; a PATCH touches only the track's own
// objects; a replay with the same Idempotency-Key creates nothing.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";
import type { Op } from "../helpers/publish";
import {
	create,
	opOf,
	patch,
	type Result,
	settle,
	snip,
	snippetOf,
	snippetZone,
	TZONE,
	track,
	writes,
} from "../helpers/tracks";

serveJwks();

describe("scenario 05: one POST", () => {
	it("creates snippet + rule, patches only its own objects, replays without a second install", async () => {
		const cf = snippetZone();
		cf.mutate((z) => {
			const zone = z.get(TZONE);
			zone?.snippets.set("foreign", { files: { "m.js": "x" }, main: "m.js" });
			zone?.rules.push({
				id: "foreign",
				snippet_name: "foreign",
				expression: 'http.host eq "other.example.org"',
				description: "",
				enabled: true,
				last_updated: "",
			});
		});
		await env.R2_WEB.put("one/current", "v1");
		cf.probe("cdn.example.org", "one");
		const body = snip({
			id: "one",
			hostname: "cdn.example.org",
			mount: "/app/",
		});
		const headers = { "Idempotency-Key": "scenario-05" };
		const first = await create(body, headers);
		const op = await settle(first.operation as Op);
		expect(op).toMatchObject({
			state: "succeeded",
			result: { routeStatus: "verified" },
		});
		const name = snippetOf(await track("one"));
		const z = cf.zone(TZONE);
		expect([...z.snippets.keys()].sort()).toEqual(["foreign", name].sort());
		expect(z.rules.map((r) => r.snippet_name)).toEqual(["foreign", name]);
		expect(writes(cf)).toEqual([
			`PUT /zones/${TZONE}/snippets/${name}`,
			`PUT /zones/${TZONE}/snippets/snippet_rules`,
		]);

		// Replay: same operation, nothing new in Cloudflare.
		const replay = await call("POST", "/tracks", {
			as: SERVICE,
			body,
			headers,
		});
		expect(replay.status).toBe(201);
		expect((await replay.json<Result>()).operation?.id).toBe(op.id);
		expect(z.snippets.size).toBe(2);
		expect(z.rules).toHaveLength(2);

		// PATCH (index file): only the own snippet is written; the foreign objects stay as they are.
		const calls = cf.calls.length;
		const foreignRule = { ...z.rules[0] };
		const t = await track("one");
		const patched = await settle(
			await opOf(
				await patch("one", {
					expectedRevision: 1,
					delivery: { ...t.config.delivery, indexFile: "main.html" },
				}),
			),
		);
		expect(patched.state).toBe("succeeded");
		expect(writes(cf, calls)).toEqual([`PUT /zones/${TZONE}/snippets/${name}`]);
		expect(z.rules[0]).toEqual(foreignRule);
		expect(z.snippets.get("foreign")?.files).toEqual({ "m.js": "x" });
	});
});
