// Scenario 06: foreign rules keep their relative order across two creations; an external edit of a
// managed rule is reported as drift and nothing is written until overwriteDrift.
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import {
	readySnippet,
	reconcile,
	settle,
	snippetOf,
	snippetZone,
	TZONE,
	track,
	writes,
} from "../helpers/tracks";

serveJwks();

describe("scenario 06: foreign rules and drift", () => {
	it("keeps foreign order; a manual rule edit stops the apply as drift", async () => {
		// Five snippets at the fake's default page size of 2 would not fit one step of STEP_BUDGET 12.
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
			for (const n of ["first", "second"]) {
				zone?.snippets.set(n, { files: { "m.js": n }, main: "m.js" });
				zone?.rules.push(foreign(n));
			}
		});
		await readySnippet(cf, { id: "a", hostname: "h1.example.org" });
		cf.mutate((z) => {
			const zone = z.get(TZONE);
			zone?.snippets.set("third", { files: { "m.js": "3" }, main: "m.js" });
			zone?.rules.splice(1, 0, foreign("third"));
		});
		await readySnippet(cf, { id: "b", hostname: "h2.example.org" });
		const a = snippetOf(await track("a"));
		const b = snippetOf(await track("b"));
		const z = cf.zone(TZONE);
		expect(z.rules.map((r) => r.snippet_name)).toEqual([
			"first",
			"third",
			"second",
			a,
			b,
		]);

		cf.mutate(() => {
			const r = z.rules.find((x) => x.snippet_name === a);
			if (r) r.enabled = false;
		});
		const calls = cf.calls.length;
		const op = await reconcile("a");
		expect(op).toMatchObject({
			state: "conflict",
			error: {
				code: "configuration_drift",
				details: { reason: "rule_changed" },
			},
		});
		expect(writes(cf, calls)).toEqual([]);
		const t = await track("a");
		expect(t.routeStatus).toBe("drift");
		expect(t.resources.find((r) => r.kind === "snippet_rule")).toMatchObject({
			check: "drift",
			detail: { expected: { enabled: true }, actual: { enabled: false } },
		});
		expect(
			(await settle(await reconcile("a", { overwriteDrift: true }))).state,
		).toBe("succeeded");
		expect(z.rules.map((r) => [r.snippet_name, r.enabled])).toEqual([
			["first", true],
			["third", true],
			["second", true],
			[a, true],
			[b, true],
		]);
	});
});
