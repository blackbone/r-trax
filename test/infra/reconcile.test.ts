// POST /tracks/{t}/reconcile (design 03 §6.5, §10.6, §11 reconcile).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { packageHash } from "../../worker/snippet";
import { serveJwks } from "../helpers/access";
import type { Op } from "../helpers/publish";
import {
	create,
	readySnippet,
	reconcile,
	settle,
	snip,
	snippetOf,
	snippetZone,
	TZONE,
	track,
	writes,
} from "../helpers/tracks";

serveJwks();

const checkedAt = async (trackId: string) =>
	(
		await env.DB.prepare(
			"SELECT r.checked_at FROM cf_resources r JOIN cf_resource_users u ON u.resource_id = r.id WHERE u.track_id = ?1 ORDER BY r.kind",
		)
			.bind(trackId)
			.all<{ checked_at: number }>()
	).results.map((r) => r.checked_at);

describe("reconcile", () => {
	it("an in-sync track: only GET calls plus one probe; check times refreshed", async () => {
		const cf = snippetZone();
		await readySnippet(cf, { id: "rc1", hostname: "h24.example.org" });
		const calls = cf.calls.length;
		const probes = cf.probes.length;
		const before = await checkedAt("rc1");
		await new Promise((r) => setTimeout(r, 5));
		const op = await settle(await reconcile("rc1"));
		expect(op).toMatchObject({
			state: "succeeded",
			result: { routeStatus: "verified", applied: [], released: [] },
		});
		expect(writes(cf, calls)).toEqual([]);
		expect(cf.probes.length - probes).toBe(1);
		const after = await checkedAt("rc1");
		expect(after).toHaveLength(2);
		after.forEach((t, i) => {
			expect(t).toBeGreaterThan(before[i]);
		});
	});

	it("continues a running apply instead of starting a new one", async () => {
		const cf = snippetZone();
		await env.R2_WEB.put("rc2/current", "v1");
		cf.probe("h25.example.org", null);
		const r = await create(snip({ id: "rc2", hostname: "h25.example.org" }));
		const first = r.operation as Op;
		expect(first.state).toBe("running");
		const op = await reconcile("rc2");
		expect(op.id).toBe(first.id);
		expect(op.state).toBe("running");
	});

	it("an older r-trax package → templateOutdated; reconcile PUTs the snippet once", async () => {
		const cf = snippetZone();
		await readySnippet(cf, { id: "rc3", hostname: "h26.example.org" });
		const name = snippetOf(await track("rc3"));
		// What an older release installed: other code, recorded as desired and applied.
		const s = cf.zone(TZONE).snippets.get(name);
		if (!s) throw new Error("snippet missing");
		s.files["snippet-runtime.js"] += "\n// older template";
		const old = await packageHash({ mainModule: s.main, files: s.files });
		await env.DB.prepare(
			"UPDATE cf_resources SET desired_hash = ?1, applied_hash = ?1 WHERE kind = 'snippet' AND cf_key = ?2",
		)
			.bind(old, name)
			.run();
		expect((await track("rc3")).templateOutdated).toBe(true);
		const calls = cf.calls.length;
		const op = await settle(await reconcile("rc3"));
		expect(op.state).toBe("succeeded");
		expect(writes(cf, calls)).toEqual([`PUT /zones/${TZONE}/snippets/${name}`]);
		expect((await track("rc3")).templateOutdated).toBe(false);
		expect(
			cf.zone(TZONE).snippets.get(name)?.files["snippet-runtime.js"],
		).not.toContain("older template");
	});
});
