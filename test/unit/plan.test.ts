// Pure planner of track_apply (design 03 §8.3, §9.4): classification, route decisions, quota, order.
import { describe, expect, it } from "vitest";
import {
	type HeldRow,
	type Need,
	type Plan,
	type PlanInput,
	planApply,
	type ZoneFacts,
} from "../../worker/apply";
import type { CfRoute } from "../../worker/cloudflare";

const Z = "a".repeat(32);
const Z2 = "b".repeat(32);
const W = "r-trax";

const snippet = (key = "snip", hash = "D", zoneId = Z): Need => ({
	kind: "snippet",
	zoneId,
	key,
	pkg: { mainModule: "main.js", files: { "main.js": "new" } },
	hash,
});
const rule = (key = "snip", hash = "R", zoneId = Z): Need => ({
	kind: "snippet_rule",
	zoneId,
	key,
	rule: { expression: "e", snippet_name: key, description: "d", enabled: true },
	hash,
});
const route = (key: string, autoCreate = true, zoneId = Z): Need => ({
	kind: "worker_route",
	zoneId,
	key,
	autoCreate,
});
let ids = 0;
const row = (o: Partial<HeldRow> & Pick<HeldRow, "kind" | "key">): HeldRow => ({
	id: ++ids,
	zoneId: Z,
	cfId: null,
	ownership: "managed",
	desiredHash: null,
	appliedHash: null,
	users: 1,
	...o,
});
const pkg = (hash: string) => ({ hash, files: { "main.js": "old" } });
const ruleFact = (key: string, hash: string) => ({
	snippet_name: key,
	expression: "e",
	description: "d",
	enabled: true,
	hash,
});
const zf = (o: Partial<ZoneFacts> = {}): ZoneFacts => ({
	planHint: "pro",
	snippets: [],
	packages: {},
	rules: [],
	routes: [],
	...o,
});
const plan = (o: Partial<PlanInput>): Plan =>
	planApply({
		track: { id: "t", enabled: true, mode: "snippet" },
		workerName: W,
		needs: [],
		held: [],
		facts: { [Z]: zf() },
		overwriteDrift: false,
		accepted: false,
		probeDone: false,
		releaseAfter: null,
		now: 1000,
		...o,
	});
const types = (p: Plan) => p.actions.map((a) => a.type);
const withSnippet = (hash: string, o: Partial<ZoneFacts> = {}) =>
	zf({ snippets: ["snip"], packages: { snip: pkg(hash) }, ...o });

describe("classification of a snippet need (03 §9.4)", () => {
	it("1: no row, nothing in Cloudflare → create", () => {
		const p = plan({ needs: [snippet()] });
		expect(p.stop).toBeNull();
		expect(p.actions[0]).toMatchObject({
			type: "put_snippet",
			key: "snip",
			create: true,
			hash: "D",
		});
		expect(p.checks).toEqual([]);
	});

	it("2: no row, object present → route_conflict / foreign_snippet, no action", () => {
		const p = plan({ needs: [snippet()], facts: { [Z]: withSnippet("D") } });
		expect(p.stop).toMatchObject({
			code: "route_conflict",
			reason: "foreign_snippet",
		});
		expect(p.actions).toEqual([]);
	});

	it("3: row, object absent → create; check missing only when it was confirmed once", () => {
		const r = row({
			kind: "snippet",
			key: "snip",
			appliedHash: "A",
			desiredHash: "A",
		});
		const p = plan({ needs: [snippet()], held: [r] });
		expect(p.actions[0]).toMatchObject({ type: "put_snippet", create: true });
		expect(p.checks).toEqual([
			expect.objectContaining({ rowId: r.id, result: "missing" }),
		]);
		const intent = row({ kind: "snippet", key: "snip", desiredHash: "D" });
		const q = plan({ needs: [snippet()], held: [intent] });
		expect(q.actions[0]).toMatchObject({ type: "put_snippet", create: true });
		expect(q.checks).toEqual([]);
	});

	it("4: C === D → in sync, adopted", () => {
		const r = row({
			kind: "snippet",
			key: "snip",
			appliedHash: "A",
			desiredHash: "OLD",
		});
		const p = plan({
			needs: [snippet()],
			held: [r],
			facts: { [Z]: withSnippet("D") },
			accepted: true,
			probeDone: true,
		});
		expect(p.actions).toEqual([]);
		expect(p.checks).toEqual([
			expect.objectContaining({
				result: "ok",
				adopt: { appliedHash: "D", desiredHash: "D" },
			}),
		]);
	});

	it("5: C === applied and D === desired → in sync without adoption", () => {
		const r = row({
			kind: "snippet",
			key: "snip",
			appliedHash: "N",
			desiredHash: "D",
		});
		const p = plan({
			needs: [snippet()],
			held: [r],
			facts: { [Z]: withSnippet("N") },
			accepted: true,
			probeDone: true,
		});
		expect(p.actions).toEqual([]);
		expect(p.checks[0]).toMatchObject({ result: "ok", adopt: null });
	});

	it("6: C === desired (lost confirmation) with a new D → update", () => {
		const r = row({
			kind: "snippet",
			key: "snip",
			appliedHash: null,
			desiredHash: "X",
		});
		const p = plan({
			needs: [snippet()],
			held: [r],
			facts: { [Z]: withSnippet("X") },
		});
		expect(p.actions[0]).toMatchObject({ type: "put_snippet", create: false });
		expect(p.checks[0]).toMatchObject({ result: "ok" });
	});

	it("7: C === applied, D changed → update", () => {
		const r = row({
			kind: "snippet",
			key: "snip",
			appliedHash: "C1",
			desiredHash: "X",
		});
		const p = plan({
			needs: [snippet()],
			held: [r],
			facts: { [Z]: withSnippet("C1") },
		});
		expect(p.actions[0]).toMatchObject({ type: "put_snippet", create: false });
	});

	it("8: anything else → configuration_drift with detail; overwriteDrift → update", () => {
		const r = row({
			kind: "snippet",
			key: "snip",
			appliedHash: "A",
			desiredHash: "B",
		});
		const facts = { [Z]: withSnippet("EDITED") };
		const p = plan({ needs: [snippet()], held: [r], facts });
		expect(p.stop).toMatchObject({
			code: "configuration_drift",
			reason: "snippet_changed",
			details: { reason: "snippet_changed", zoneId: Z, key: "snip" },
		});
		expect(p.actions).toEqual([]);
		expect(p.checks[0]).toMatchObject({
			result: "drift",
			detail: {
				expectedHash: "D",
				actualHash: "EDITED",
				files: [
					{ name: "main.js", expectedBytes: 3, actualBytes: 3, changed: true },
				],
			},
		});
		const q = plan({
			needs: [snippet()],
			held: [r],
			facts,
			overwriteDrift: true,
		});
		expect(q.stop).toBeNull();
		expect(q.actions[0]).toMatchObject({ type: "put_snippet", create: false });
	});
});

describe("classification of a rule need (03 §9.4)", () => {
	const facts = (...rules: ReturnType<typeof ruleFact>[]) => ({
		[Z]: withSnippet("D", { rules: [ruleFact("foreign", "F"), ...rules] }),
	});
	const sn = row({
		kind: "snippet",
		key: "snip",
		appliedHash: "D",
		desiredHash: "D",
	});

	it("new rule → one put_rules after the code", () => {
		const p = plan({ needs: [snippet(), rule()], held: [sn], facts: facts() });
		expect(p.actions[0]).toEqual({
			type: "put_rules",
			zoneId: Z,
			upsert: [
				{ key: "snip", rule: (rule() as { rule: unknown }).rule, hash: "R" },
			],
			remove: [],
		});
	});

	it("in-sync rule → no write", () => {
		const r = row({
			kind: "snippet_rule",
			key: "snip",
			appliedHash: "R",
			desiredHash: "R",
		});
		const p = plan({
			needs: [snippet(), rule()],
			held: [sn, r],
			facts: facts(ruleFact("snip", "R")),
			accepted: true,
			probeDone: true,
		});
		expect(p.actions).toEqual([]);
	});

	it("edited rule → drift with expected and actual; duplicate rules → duplicate_rule", () => {
		const r = row({
			kind: "snippet_rule",
			key: "snip",
			appliedHash: "R0",
			desiredHash: "R0",
		});
		const p = plan({
			needs: [snippet(), rule()],
			held: [sn, r],
			facts: facts(ruleFact("snip", "EDIT")),
		});
		expect(p.stop).toMatchObject({
			code: "configuration_drift",
			reason: "rule_changed",
		});
		expect(p.checks.find((c) => c.kind === "snippet_rule")?.detail).toEqual({
			expected: { expression: "e", enabled: true, description: "d" },
			actual: { expression: "e", enabled: true, description: "d" },
		});
		const q = plan({
			needs: [snippet(), rule()],
			held: [sn, r],
			facts: facts(ruleFact("snip", "R0"), ruleFact("snip", "R0")),
		});
		expect(q.stop).toMatchObject({
			code: "configuration_drift",
			reason: "duplicate_rule",
		});
	});
});

describe("route decisions (03 §8.3)", () => {
	const N = "h.example/m/*";
	const worker = { id: "t", enabled: true, mode: "worker" as const };
	const r = (
		pattern: string,
		script: string | null,
		id = pattern,
	): CfRoute => ({ id, pattern, script });
	const run = (routes: CfRoute[], o: Partial<PlanInput> = {}) =>
		plan({
			track: worker,
			needs: [route(N)],
			facts: { [Z]: zf({ routes }) },
			...o,
		});

	it("1: a route to this Worker covering N is reused (exact first, else shortest)", () => {
		const p = run([r("h.example/*", W), r("*.example/*", W), r(N, W)]);
		expect(p.actions[0]).toMatchObject({
			type: "reuse_route",
			pattern: N,
			route: { pattern: N },
		});
		const q = run([r("h.example/m*", W), r("*.example/*", W)]);
		expect(q.actions[0]).toMatchObject({
			type: "reuse_route",
			route: { pattern: "*.example/*" },
		});
		expect(types(q)).not.toContain("create_route");
	});

	it("1: a held row for the reused route is in use, not released", () => {
		const ext = row({
			kind: "worker_route",
			key: "h.example/*",
			ownership: "external",
			cfId: "x",
		});
		const p = run([r("h.example/*", W, "x")], {
			held: [ext],
			accepted: true,
			probeDone: true,
		});
		expect(types(p)).toEqual(["reuse_route"]);
	});

	it("2: a managed route re-pointed to another script → drift, even with overwriteDrift", () => {
		const m = row({
			kind: "worker_route",
			key: N,
			cfId: "r1",
			appliedHash: "h",
			desiredHash: "h",
		});
		const p = run([r(N, "other", "r1")], { held: [m], overwriteDrift: true });
		expect(p.stop).toMatchObject({
			code: "configuration_drift",
			reason: "route_script_changed",
		});
		expect(p.checks[0]).toMatchObject({
			result: "drift",
			detail: { expected: `${N} → ${W}`, actual: `${N} → other` },
		});
	});

	it("3: same pattern to another Worker or an exclusion → foreign_route", () => {
		expect(run([r(N, "other")]).stop).toMatchObject({
			code: "route_conflict",
			reason: "foreign_route",
		});
		expect(run([r(N, null)]).stop).toMatchObject({ reason: "foreign_route" });
	});

	it("4: an overlapping foreign route not inside N → foreign_route_overlap naming N", () => {
		const p = run([r("h.example/*", "other")]);
		expect(p.stop).toMatchObject({
			code: "route_conflict",
			reason: "foreign_route_overlap",
			details: { expected: N },
		});
		expect(p.stop?.message).toContain(N);
	});

	it("a foreign route strictly inside N → create, warning shadowed_by_route", () => {
		const p = run([r("h.example/m/private/*", "other")]);
		expect(p.stop).toBeNull();
		expect(p.actions[0]).toEqual({
			type: "create_route",
			zoneId: Z,
			pattern: N,
		});
		expect(p.warnings).toEqual([
			expect.objectContaining({ reason: "shadowed_by_route" }),
		]);
	});

	it("5: autoCreate false → operator_route_required with the expected pattern", () => {
		const p = plan({ track: worker, needs: [route("h.example/*", false)] });
		expect(p.stop).toMatchObject({
			code: "route_conflict",
			reason: "operator_route_required",
			details: { expected: "h.example/*" },
		});
	});

	it("6: route quota full → quota_exceeded", () => {
		const full = Array.from({ length: 1000 }, (_, i) =>
			r(`x${i}.example/*`, "other"),
		);
		expect(run(full).stop).toMatchObject({
			code: "quota_exceeded",
			details: { max: 1000, actual: 1000 },
		});
	});

	it("7: otherwise create; a vanished managed route is re-created with check missing", () => {
		const m = row({
			kind: "worker_route",
			key: N,
			cfId: "gone",
			appliedHash: "h",
			desiredHash: "h",
		});
		const p = run([], { held: [m] });
		expect(p.actions[0]).toEqual({
			type: "create_route",
			zoneId: Z,
			pattern: N,
		});
		expect(p.checks[0]).toMatchObject({ rowId: m.id, result: "missing" });
	});
});

describe("snippet quota (03 §9.4)", () => {
	const names = Array.from({ length: 25 }, (_, i) => `s${i}`);

	it("a create on a full Pro zone stops before any write", () => {
		const p = plan({
			needs: [snippet(), rule()],
			facts: { [Z]: zf({ snippets: names }) },
		});
		expect(p.stop).toMatchObject({
			code: "quota_exceeded",
			details: { zoneId: Z, max: 25, actual: 25 },
		});
		expect(p.actions).toEqual([]);
	});

	it("a track that owns its snippet still updates; no limit without a plan hint", () => {
		const r = row({
			kind: "snippet",
			key: "snip",
			appliedHash: "OLD",
			desiredHash: "OLD",
		});
		const p = plan({
			needs: [snippet()],
			held: [r],
			facts: {
				[Z]: zf({
					snippets: [...names.slice(1), "snip"],
					packages: { snip: pkg("OLD") },
				}),
			},
		});
		expect(p.stop).toBeNull();
		expect(p.actions[0]).toMatchObject({ type: "put_snippet", create: false });
		const q = plan({
			needs: [snippet()],
			facts: { [Z]: zf({ planHint: null, snippets: names }) },
		});
		expect(q.stop).toBeNull();
	});
});

describe("action order (03 §9.4)", () => {
	const synced = (key: string, zoneId = Z) => [
		row({
			kind: "snippet",
			key,
			zoneId,
			appliedHash: `S-${key}`,
			desiredHash: `S-${key}`,
		}),
		row({
			kind: "snippet_rule",
			key,
			zoneId,
			appliedHash: `R-${key}`,
			desiredHash: `R-${key}`,
		}),
	];
	const present = (...keys: string[]) =>
		zf({
			snippets: keys,
			packages: Object.fromEntries(keys.map((k) => [k, pkg(`S-${k}`)])),
			rules: [
				ruleFact("foreign", "F"),
				...keys.map((k) => ruleFact(k, `R-${k}`)),
			],
		});

	it("create: code, rule, accept, probe; then nothing", () => {
		const p = plan({ needs: [snippet(), rule()] });
		expect(types(p)).toEqual(["put_snippet", "put_rules", "accept", "probe"]);
		expect(p.actions[2]).toEqual({ type: "accept", enabled: true });
		const q = plan({ needs: [snippet(), rule()], accepted: true });
		expect(types(q)).toEqual(["put_snippet", "put_rules", "probe"]);
	});

	it("same-zone move: one rules PUT replaces the old rule; the old snippet goes after the probe", () => {
		const held = synced("old");
		const needs = [snippet("new", "S-new"), rule("new", "R-new")];
		const p = plan({ needs, held, facts: { [Z]: present("old") } });
		expect(types(p)).toEqual(["put_snippet", "put_rules", "accept", "probe"]);
		expect(p.actions[1]).toMatchObject({
			upsert: [{ key: "new" }],
			remove: ["old"],
		});
		const after = plan({
			needs,
			held: [...synced("new"), held[0]],
			facts: { [Z]: present("old", "new") },
			accepted: true,
			probeDone: true,
		});
		expect(after.actions).toEqual([
			{ type: "delete_snippet", zoneId: Z, key: "old", rowId: held[0].id },
		]);
	});

	it("cross-zone move: ensure in the new zone first, release rule then snippet in the old zone", () => {
		const held = synced("snip", Z);
		const needs = [snippet("snip", "S-snip", Z2), rule("snip", "R-snip", Z2)];
		const facts = { [Z]: present("snip"), [Z2]: zf() };
		const p = plan({ needs, held, facts });
		expect(
			p.actions.map((a) => [a.type, "zoneId" in a ? a.zoneId : null]),
		).toEqual([
			["put_snippet", Z2],
			["put_rules", Z2],
			["accept", null],
			["probe", null],
		]);
		expect(p.actions[1]).toMatchObject({ remove: [] });
		const q = plan({
			needs,
			held: [...held, ...synced("snip", Z2)],
			facts: { [Z]: present("snip"), [Z2]: present("snip") },
			accepted: true,
			probeDone: true,
		});
		expect(q.actions).toEqual([
			{ type: "put_rules", zoneId: Z, upsert: [], remove: ["snip"] },
			{ type: "delete_snippet", zoneId: Z, key: "snip", rowId: held[0].id },
		]);
	});

	it("snippet → worker: no release before the probe and before releaseAfter", () => {
		const worker = { id: "t", enabled: true, mode: "worker" as const };
		const held = synced("snip");
		const needs = [route("h.example/m/*"), route("h.example/m")];
		const p = plan({
			track: worker,
			needs,
			held,
			facts: { [Z]: present("snip") },
		});
		expect(types(p)).toEqual([
			"create_route",
			"create_route",
			"accept",
			"probe",
		]);
		const routes = [
			{ id: "1", pattern: "h.example/m/*", script: W },
			{ id: "2", pattern: "h.example/m", script: W },
		];
		const rows = [
			row({ kind: "worker_route", key: "h.example/m/*", cfId: "1" }),
			row({ kind: "worker_route", key: "h.example/m", cfId: "2" }),
		];
		const base = {
			track: worker,
			needs,
			held: [...held, ...rows],
			facts: { [Z]: present("snip") },
		};
		base.facts[Z].routes = routes;
		const waiting = plan({
			...base,
			accepted: true,
			probeDone: true,
			releaseAfter: 2000,
			now: 1000,
		});
		expect(types(waiting)).toEqual(["reuse_route", "reuse_route", "wait"]);
		expect(waiting.actions[2]).toEqual({ type: "wait", until: 2000 });
		const done = plan({
			...base,
			accepted: true,
			probeDone: true,
			releaseAfter: 2000,
			now: 2000,
		});
		expect(types(done)).toEqual([
			"reuse_route",
			"reuse_route",
			"put_rules",
			"delete_snippet",
		]);
	});

	it("worker → snippet: routes are released right after the probe, no wait", () => {
		const m = row({ kind: "worker_route", key: "h.example/*", cfId: "1" });
		const facts = {
			[Z]: zf({ routes: [{ id: "1", pattern: "h.example/*", script: W }] }),
		};
		const p = plan({ needs: [snippet(), rule()], held: [m], facts });
		expect(types(p)).toEqual(["put_snippet", "put_rules", "accept", "probe"]);
		const q = plan({
			needs: [snippet("snip", "S-snip"), rule("snip", "R-snip")],
			held: [m, ...synced("snip")],
			facts: { [Z]: { ...present("snip"), routes: facts[Z].routes } },
			accepted: true,
			probeDone: true,
		});
		expect(q.actions).toEqual([
			{
				type: "delete_route",
				zoneId: Z,
				key: "h.example/*",
				rowId: m.id,
				cfId: "1",
			},
		]);
	});

	it("disable: release before accept, no probe", () => {
		const held = synced("snip");
		const p = plan({
			track: { id: "t", enabled: false, mode: "snippet" },
			held,
			facts: { [Z]: present("snip") },
		});
		expect(p.actions).toEqual([
			{ type: "put_rules", zoneId: Z, upsert: [], remove: ["snip"] },
			{ type: "delete_snippet", zoneId: Z, key: "snip", rowId: held[0].id },
			{ type: "accept", enabled: false },
		]);
	});

	it("release blocked by drift unless overwriteDrift", () => {
		const held = synced("snip");
		const facts = {
			[Z]: { ...present("snip"), packages: { snip: pkg("EDITED") } },
		};
		const off = { id: "t", enabled: false, mode: "snippet" as const };
		const p = plan({ track: off, held, facts });
		expect(p.stop).toMatchObject({
			code: "configuration_drift",
			reason: "snippet_changed",
		});
		expect(p.actions).toEqual([]);
		const q = plan({ track: off, held, facts, overwriteDrift: true });
		expect(types(q)).toEqual(["put_rules", "delete_snippet", "accept"]);
	});

	it("routes on release: last managed user → delete, shared or external or absent → unregister", () => {
		const off = { id: "t", enabled: false, mode: "worker" as const };
		const routes = ["a", "b", "c"].map((k) => ({
			id: k,
			pattern: `${k}.example/*`,
			script: W,
		}));
		const last = row({ kind: "worker_route", key: "a.example/*", cfId: "a" });
		const shared = row({
			kind: "worker_route",
			key: "b.example/*",
			cfId: "b",
			users: 2,
		});
		const ext = row({
			kind: "worker_route",
			key: "c.example/*",
			cfId: "c",
			ownership: "external",
		});
		const gone = row({ kind: "worker_route", key: "d.example/*", cfId: "d" });
		const p = plan({
			track: off,
			held: [last, shared, ext, gone],
			facts: { [Z]: zf({ routes }) },
		});
		expect(p.actions).toEqual([
			{
				type: "delete_route",
				zoneId: Z,
				key: "a.example/*",
				rowId: last.id,
				cfId: "a",
			},
			{
				type: "unregister",
				zoneId: Z,
				kind: "worker_route",
				key: "b.example/*",
				rowId: shared.id,
			},
			{
				type: "unregister",
				zoneId: Z,
				kind: "worker_route",
				key: "c.example/*",
				rowId: ext.id,
			},
			{
				type: "unregister",
				zoneId: Z,
				kind: "worker_route",
				key: "d.example/*",
				rowId: gone.id,
			},
			{ type: "accept", enabled: false },
		]);
	});

	it("rows in a zone that is gone are released without Cloudflare calls", () => {
		const held = synced("snip");
		const p = plan({
			track: { id: "t", enabled: false, mode: "snippet" },
			held,
			facts: { [Z]: zf({ gone: true }) },
		});
		expect(types(p)).toEqual(["unregister", "unregister", "accept"]);
	});
});
