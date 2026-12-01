// Workers Route patterns, the pure planner and the step of the `track_apply` operation (design 03 §8,
// §9). The planner is pure: the step reads the facts, the planner only decides.
import type { TrackConfig } from "./api/schemas";
import {
	CfApiError,
	type CfRoute,
	type CfSnippetPackage,
	type CfSnippetRule,
	type CfZone,
	type CloudflareApi,
	cloudflareApi,
	toApiError,
} from "./cloudflare";
import { AssertFailed, all, assertStmt, batch, now, stmt } from "./db";
import type { Actor, BucketProfile } from "./env";
import { ApiError, type ErrorCode } from "./errors";
import { historyStmt } from "./history";
import {
	checkHostname,
	listAllSnippets,
	ROUTE_LIMIT,
	SNIPPET_LIMIT,
} from "./inventory";
import {
	type Budget,
	BudgetExhausted,
	leaseAssert,
	registerStep,
	type StepContext,
	type StepResult,
} from "./operations";
import { encodeKey, pointerKey } from "./shared/route.js";
import {
	buildSnippet,
	packageHash,
	type RuleFields,
	routeHash,
	ruleHash,
} from "./snippet";
import { getBucket, headObject } from "./storage";
import type { TrackDbRow } from "./tracks";

// ---- §8 Workers Route patterns -------------------------------------------------------------------

/** §8.1: `autoCreate` is false only for mount "/" with a suffix (r-trax never claims a whole host). */
export function routePatterns(
	hostname: string,
	mount: string,
	suffix: string,
): { pattern: string; autoCreate: boolean }[] {
	if (mount === "/")
		return [{ pattern: `${hostname}/*`, autoCreate: suffix === "" }];
	const wide = { pattern: `${hostname}${mount}*`, autoCreate: true };
	return suffix === ""
		? [wide, { pattern: `${hostname}${mount.slice(0, -1)}`, autoCreate: true }]
		: [wide];
}

export type Pat = {
	scheme: "http" | "https" | null;
	host: string;
	path: string;
};

/** Strips the scheme, lower-cases the host; no "/" → path "/". */
export function parsePattern(p: string): Pat {
	const m = /^(https?):\/\//i.exec(p);
	const scheme = m ? (m[1].toLowerCase() as "http" | "https") : null;
	const rest = m ? p.slice(m[0].length) : p;
	const i = rest.indexOf("/");
	return {
		scheme,
		host: (i < 0 ? rest : rest.slice(0, i)).toLowerCase(),
		path: i < 0 ? "/" : rest.slice(i),
	};
}

const hostCovers = (a: Pat, b: Pat) =>
	a.host === b.host ||
	(a.host.startsWith("*") && b.host.endsWith(a.host.slice(1)));
const pathCovers = (a: Pat, b: Pat) =>
	a.path.endsWith("*")
		? b.path.replace(/\*$/, "").startsWith(a.path.slice(0, -1))
		: a.path === b.path;

/** Every URL of b is matched by a (an http://-only route does not cover HTTPS delivery). */
export function covers(a: Pat, b: Pat): boolean {
	return a.scheme !== "http" && hostCovers(a, b) && pathCovers(a, b);
}

export function overlaps(a: Pat, b: Pat): boolean {
	return (
		(hostCovers(a, b) || hostCovers(b, a)) &&
		(pathCovers(a, b) || pathCovers(b, a))
	);
}

const samePat = (a: Pat, b: Pat) =>
	a.scheme === b.scheme && a.host === b.host && a.path === b.path;

// ---- §9.1 shapes ---------------------------------------------------------------------------------

export type ResourceKind = "snippet" | "snippet_rule" | "worker_route";
export type ApplyInput = {
	revision: number;
	reason: "create" | "update" | "disable" | "reconcile";
	overwriteDrift: boolean;
	zones: string[];
};
export type ResultItem = {
	zoneId: string;
	kind: ResourceKind;
	key: string;
	action:
		| "created"
		| "updated"
		| "unchanged"
		| "reused"
		| "deleted"
		| "released";
};
export type ApplyCursor = {
	accepted: boolean;
	applied: ResultItem[];
	released: ResultItem[];
	releaseAfter: number | null;
	origin: null | "ok" | "unverified";
	probes: number;
	probe: null | "verified" | "unconfirmed";
	probeReason: string | null;
};
export type ApplyResult = {
	revision: number;
	routeStatus: "verified" | "accepted" | "disabled";
	applied: ResultItem[];
	released: ResultItem[];
	probe: {
		state: "verified" | "unconfirmed" | "skipped";
		attempts: number;
		reason: string | null;
	};
};

// ---- §9.2 desired resources ----------------------------------------------------------------------

export type Need =
	| {
			kind: "snippet";
			zoneId: string;
			key: string;
			pkg: CfSnippetPackage;
			hash: string;
	  }
	| {
			kind: "snippet_rule";
			zoneId: string;
			key: string;
			rule: RuleFields;
			hash: string;
	  }
	| { kind: "worker_route"; zoneId: string; key: string; autoCreate: boolean };

export async function needsOf(
	track: { id: string; shortId: string; config: TrackConfig },
	profile: BucketProfile,
	installationId: string,
): Promise<Need[]> {
	const { route, delivery, enabled } = track.config;
	if (!enabled) return [];
	const zoneId = route.zoneId;
	if (delivery.mode === "worker")
		return routePatterns(route.hostname, route.mount, route.suffix).map(
			(p) => ({
				kind: "worker_route",
				zoneId,
				key: p.pattern,
				autoCreate: p.autoCreate,
			}),
		);
	const s = await buildSnippet(track, profile, installationId);
	return [
		{ kind: "snippet", zoneId, key: s.name, pkg: s.pkg, hash: s.hash },
		{
			kind: "snippet_rule",
			zoneId,
			key: s.name,
			rule: s.rule,
			hash: s.ruleHash,
		},
	];
}

// ---- §9.4 planner --------------------------------------------------------------------------------

/** A registry row of this track (`cf_resources` + its user count). */
export type HeldRow = {
	id: number;
	zoneId: string;
	kind: ResourceKind;
	key: string;
	cfId: string | null;
	ownership: "managed" | "external";
	desiredHash: string | null;
	appliedHash: string | null;
	/** Rows of `cf_resource_users` for the resource (all tracks). */
	users: number;
};

/** What Cloudflare has now in one zone; a list is null when it was not read. */
export type ZoneFacts = {
	planHint: string | null;
	/** The zone answered not_found: its rows are treated as absent. */
	gone?: boolean;
	snippets: string[] | null;
	/** `packageHash` and files of every needed or held snippet present in `snippets`. */
	packages: Record<string, { hash: string; files: Record<string, string> }>;
	/** Ordered rule list, each with its `ruleHash`. */
	rules: (CfSnippetRule & { hash: string })[] | null;
	routes: CfRoute[] | null;
};

export type Check = {
	zoneId: string;
	kind: ResourceKind;
	key: string;
	/** null = no registry row yet. */
	rowId: number | null;
	result: "ok" | "missing" | "drift" | "unknown";
	detail: Record<string, unknown> | null;
	/** Registry update for an object found in sync (rows 4 and 6). */
	adopt: { appliedHash: string; desiredHash: string } | null;
};

export type Stop = {
	code: ErrorCode;
	reason: string;
	message: string;
	details: Record<string, unknown>;
};

export type Action =
	| {
			type: "put_snippet";
			zoneId: string;
			key: string;
			pkg: CfSnippetPackage;
			hash: string;
			create: boolean;
	  }
	/** Ensure (upsert non-empty) or release (upsert empty): one rules PUT for the zone. */
	| {
			type: "put_rules";
			zoneId: string;
			upsert: { key: string; rule: RuleFields; hash: string }[];
			remove: string[];
	  }
	| { type: "create_route"; zoneId: string; pattern: string }
	/** D1 only: register `route` (an existing route to this Worker covering `pattern`). */
	| { type: "reuse_route"; zoneId: string; pattern: string; route: CfRoute }
	| { type: "accept"; enabled: boolean }
	| { type: "probe" }
	/** Release must not start before `until`; null = the accept of this step sets it. */
	| { type: "wait"; until: number | null }
	| { type: "delete_snippet"; zoneId: string; key: string; rowId: number }
	| {
			type: "delete_route";
			zoneId: string;
			key: string;
			rowId: number;
			cfId: string;
	  }
	| {
			type: "unregister";
			zoneId: string;
			kind: ResourceKind;
			key: string;
			rowId: number;
	  };

export type PlanInput = {
	track: { id: string; enabled: boolean; mode: "worker" | "snippet" };
	workerName: string;
	needs: Need[];
	held: HeldRow[];
	facts: Record<string, ZoneFacts>;
	overwriteDrift: boolean;
	accepted: boolean;
	probeDone: boolean;
	releaseAfter: number | null;
	now: number;
};
export type Plan = {
	checks: Check[];
	stop: Stop | null;
	actions: Action[];
	warnings: Stop[];
};

type Class = "create" | "update" | "in_sync";

const same = (
	a: { zoneId: string; kind: string; key: string },
	b: { zoneId: string; kind: string; key: string },
) => a.zoneId === b.zoneId && a.kind === b.kind && a.key === b.key;

const routeConflict = (
	reason: string,
	message: string,
	details: Record<string, unknown>,
): Stop => ({
	code: "route_conflict",
	reason,
	message,
	details: { reason, ...details },
});

export function planApply(p: PlanInput): Plan {
	const W = p.workerName;
	const checks: Check[] = [];
	const warnings: Stop[] = [];
	let stop: Stop | null = null;
	const halt = (s: Stop) => {
		stop ??= s;
	};
	const facts = (z: string): ZoneFacts =>
		p.facts[z] ?? {
			planHint: null,
			snippets: null,
			packages: {},
			rules: null,
			routes: null,
		};
	const rowOf = (n: { zoneId: string; kind: string; key: string }) =>
		p.held.find((r) => same(r, n)) ?? null;

	/** Hash of what Cloudflare holds for a snippet or rule key; "duplicate" for several rules. */
	const current = (
		zoneId: string,
		kind: ResourceKind,
		key: string,
	): string | null | "duplicate" => {
		const f = facts(zoneId);
		if (f.gone) return null;
		if (kind === "snippet") return f.packages[key]?.hash ?? null;
		const rs = (f.rules ?? []).filter((r) => r.snippet_name === key);
		return rs.length === 0 ? null : rs.length === 1 ? rs[0].hash : "duplicate";
	};

	const driftDetail = (
		zoneId: string,
		kind: ResourceKind,
		key: string,
		expected: Need | null,
		row: HeldRow,
	): Record<string, unknown> => {
		const f = facts(zoneId);
		if (kind === "snippet") {
			const actual = f.packages[key];
			const exp = expected?.kind === "snippet" ? expected.pkg.files : {};
			const bytes = (s: string | undefined) =>
				s === undefined ? null : new TextEncoder().encode(s).length;
			const names = [
				...new Set([...Object.keys(exp), ...Object.keys(actual?.files ?? {})]),
			].sort();
			return {
				expectedHash:
					expected?.kind === "snippet" ? expected.hash : row.appliedHash,
				actualHash: actual?.hash ?? null,
				files: names.map((name) => ({
					name,
					expectedBytes: bytes(exp[name]),
					actualBytes: bytes(actual?.files[name]),
					changed: exp[name] !== actual?.files[name],
				})),
			};
		}
		const pick = (r: {
			expression: string;
			enabled: boolean;
			description: string;
		}) => ({
			expression: r.expression,
			enabled: r.enabled,
			description: r.description,
		});
		const actual = (f.rules ?? [])
			.filter((r) => r.snippet_name === key)
			.map(pick);
		return {
			expected: expected?.kind === "snippet_rule" ? pick(expected.rule) : null,
			actual: actual.length === 1 ? actual[0] : actual,
		};
	};

	const drift = (
		zoneId: string,
		kind: ResourceKind,
		key: string,
		reason: string,
	) =>
		halt({
			code: "configuration_drift",
			reason,
			message: `The ${kind === "snippet" ? "snippet" : "snippet rule"} ${key} was changed outside r-trax. Undo the change, or reconcile with overwriteDrift.`,
			details: { reason, zoneId, key },
		});

	/** §9.4 classification of a snippet or rule need. */
	function classify(
		n: Extract<Need, { kind: "snippet" | "snippet_rule" }>,
	): Class | null {
		const row = rowOf(n);
		const C = current(n.zoneId, n.kind, n.key);
		const D = n.hash;
		const check = (
			result: Check["result"],
			adopt: Check["adopt"] = null,
			detail: Check["detail"] = null,
		) =>
			row &&
			checks.push({
				zoneId: n.zoneId,
				kind: n.kind,
				key: n.key,
				rowId: row.id,
				result,
				detail,
				adopt,
			});
		if (!row) {
			if (C === null) return "create";
			halt(
				routeConflict(
					"foreign_snippet",
					`A snippet or rule named ${n.key} exists in the zone but r-trax has no record of creating it. Delete it in the dashboard or choose another hostname or mount.`,
					{ zoneId: n.zoneId, key: n.key },
				),
			);
			return null;
		}
		if (C === null) {
			if (row.appliedHash !== null) check("missing");
			return "create";
		}
		if (C === D) {
			check("ok", { appliedHash: C, desiredHash: D });
			return "in_sync";
		}
		if (C === row.appliedHash && D === row.desiredHash) {
			check("ok");
			return "in_sync";
		}
		if (C !== "duplicate" && C === row.desiredHash) {
			if (D === row.desiredHash) {
				check("ok", { appliedHash: C, desiredHash: D });
				return "in_sync";
			}
			check("ok");
			return "update";
		}
		if (C !== "duplicate" && C === row.appliedHash) {
			check("ok");
			return "update";
		}
		check("drift", null, driftDetail(n.zoneId, n.kind, n.key, n, row));
		if (p.overwriteDrift) return "update";
		drift(
			n.zoneId,
			n.kind,
			n.key,
			C === "duplicate"
				? "duplicate_rule"
				: n.kind === "snippet"
					? "snippet_changed"
					: "rule_changed",
		);
		return null;
	}

	const ensure: Action[] = [];
	const inUse = new Set<number>();
	const rulesUpsert = new Map<
		string,
		{ key: string; rule: RuleFields; hash: string }[]
	>();
	const creates = new Map<string, number>();
	const routeCreates = new Map<string, number>();

	for (const n of p.needs) {
		const row = rowOf(n);
		if (row) inUse.add(row.id);
		if (n.kind === "snippet") {
			const c = classify(n);
			if (c === "create")
				creates.set(n.zoneId, (creates.get(n.zoneId) ?? 0) + 1);
			if (c === "create" || c === "update")
				ensure.push({
					type: "put_snippet",
					zoneId: n.zoneId,
					key: n.key,
					pkg: n.pkg,
					hash: n.hash,
					create: c === "create",
				});
		} else if (n.kind === "snippet_rule") {
			const c = classify(n);
			if (c === "create" || c === "update")
				rulesUpsert.set(n.zoneId, [
					...(rulesUpsert.get(n.zoneId) ?? []),
					{ key: n.key, rule: n.rule, hash: n.hash },
				]);
		} else {
			const a = decideRoute(n, row);
			if (a) ensure.push(a);
		}
	}

	/** §8.3: decision for one needed pattern. */
	function decideRoute(
		n: Extract<Need, { kind: "worker_route" }>,
		row: HeldRow | null,
	): Action | null {
		const routes = facts(n.zoneId).routes ?? [];
		const N = parsePattern(n.key);
		const mine = routes
			.filter((r) => r.script === W && covers(parsePattern(r.pattern), N))
			.sort((a, b) => {
				const eq = (r: CfRoute) =>
					samePat(parsePattern(r.pattern), N) ? 0 : 1;
				return (
					eq(a) - eq(b) ||
					a.pattern.length - b.pattern.length ||
					(a.pattern < b.pattern ? -1 : 1)
				);
			});
		const check = (
			result: Check["result"],
			detail: Check["detail"] = null,
			rowId = row?.id ?? null,
		) =>
			rowId !== null &&
			checks.push({
				zoneId: n.zoneId,
				kind: "worker_route",
				key: n.key,
				rowId,
				result,
				detail,
				adopt: null,
			});
		for (const r of routes) {
			const rp = parsePattern(r.pattern);
			if (r.script !== W && covers(N, rp) && !covers(rp, N))
				warnings.push(
					routeConflict(
						"shadowed_by_route",
						`The route ${r.pattern} sends part of ${n.key} to another Worker; those paths are not served by r-trax.`,
						{
							zoneId: n.zoneId,
							pattern: r.pattern,
						},
					),
				);
		}
		if (mine.length > 0) {
			const r = mine[0];
			const reg = p.held.find(
				(h) =>
					h.zoneId === n.zoneId &&
					h.kind === "worker_route" &&
					h.key === r.pattern,
			);
			if (reg) inUse.add(reg.id);
			check("ok", null, reg?.id ?? row?.id ?? null);
			return {
				type: "reuse_route",
				zoneId: n.zoneId,
				pattern: n.key,
				route: r,
			};
		}
		const byId =
			row?.ownership === "managed" && row.cfId
				? routes.find((r) => r.id === row.cfId)
				: undefined;
		if (byId && byId.script !== W) {
			check("drift", {
				expected: `${n.key} → ${W}`,
				actual: `${byId.pattern} → ${byId.script}`,
			});
			halt({
				code: "configuration_drift",
				reason: "route_script_changed",
				message: `The route ${byId.pattern} that r-trax created now points at ${byId.script ?? "no Worker"}. Point it back at ${W} or delete it.`,
				details: {
					reason: "route_script_changed",
					zoneId: n.zoneId,
					key: n.key,
				},
			});
			return null;
		}
		const equal = routes.find(
			(r) => r.script !== W && samePat(parsePattern(r.pattern), N),
		);
		if (equal) {
			halt(
				routeConflict(
					"foreign_route",
					`The route ${equal.pattern} already sends these requests to ${equal.script ?? "no Worker (exclusion)"}.`,
					{
						zoneId: n.zoneId,
						pattern: equal.pattern,
						script: equal.script,
					},
				),
			);
			return null;
		}
		const over = routes.find((r) => {
			const rp = parsePattern(r.pattern);
			return (
				r.script !== W && overlaps(rp, N) && !(covers(N, rp) && !covers(rp, N))
			);
		});
		if (over) {
			halt(
				routeConflict(
					"foreign_route_overlap",
					`The route ${over.pattern} overlaps ${n.key} and sends requests to ${over.script ?? "no Worker (exclusion)"}. Create the route ${n.key} → ${W} by hand if that is intended.`,
					{
						zoneId: n.zoneId,
						pattern: over.pattern,
						script: over.script,
						expected: n.key,
					},
				),
			);
			return null;
		}
		if (!n.autoCreate) {
			halt(
				routeConflict(
					"operator_route_required",
					`Create the Workers Route ${n.key} → ${W} in the dashboard; r-trax does not claim a whole hostname for one suffix.`,
					{
						zoneId: n.zoneId,
						expected: n.key,
					},
				),
			);
			return null;
		}
		const k = routeCreates.get(n.zoneId) ?? 0;
		if (routes.length + k >= ROUTE_LIMIT) {
			halt({
				code: "quota_exceeded",
				reason: "routes",
				message: `The zone already has ${routes.length} of ${ROUTE_LIMIT} Workers Routes.`,
				details: { zoneId: n.zoneId, max: ROUTE_LIMIT, actual: routes.length },
			});
			return null;
		}
		routeCreates.set(n.zoneId, k + 1);
		if (row?.appliedHash) check("missing");
		return { type: "create_route", zoneId: n.zoneId, pattern: n.key };
	}

	// Snippet quota per zone, before any write.
	for (const [zoneId, k] of creates) {
		const f = facts(zoneId);
		const L = f.planHint === null ? undefined : SNIPPET_LIMIT[f.planHint];
		const n = f.snippets?.length ?? 0;
		if (L !== undefined && n + k > L)
			halt({
				code: "quota_exceeded",
				reason: "snippets",
				message: `The zone already has ${n} of ${L} snippets.`,
				details: { zoneId, max: L, actual: n },
			});
	}

	// Rows to release: classified like needs; drift blocks their removal too.
	const releaseRules = new Map<string, string[]>();
	const release: Action[] = [];
	for (const row of p.held) {
		if (inUse.has(row.id)) continue;
		const f = facts(row.zoneId);
		const unregister: Action = {
			type: "unregister",
			zoneId: row.zoneId,
			kind: row.kind,
			key: row.key,
			rowId: row.id,
		};
		const check = (result: Check["result"], detail: Check["detail"] = null) =>
			checks.push({
				zoneId: row.zoneId,
				kind: row.kind,
				key: row.key,
				rowId: row.id,
				result,
				detail,
				adopt: null,
			});
		if (row.kind === "worker_route") {
			const r = f.gone
				? undefined
				: (f.routes ?? []).find((x) => x.id === row.cfId);
			if (r && row.ownership === "managed" && r.script !== W) {
				check("drift", {
					expected: `${row.key} → ${W}`,
					actual: `${r.pattern} → ${r.script}`,
				});
				halt({
					code: "configuration_drift",
					reason: "route_script_changed",
					message: `The route ${r.pattern} that r-trax created now points at ${r.script ?? "no Worker"}; r-trax will not delete it.`,
					details: {
						reason: "route_script_changed",
						zoneId: row.zoneId,
						key: row.key,
					},
				});
				continue;
			}
			check(r ? "ok" : "missing");
			release.push(
				r && row.cfId && row.ownership === "managed" && row.users === 1
					? {
							type: "delete_route",
							zoneId: row.zoneId,
							key: row.key,
							rowId: row.id,
							cfId: row.cfId,
						}
					: unregister,
			);
			continue;
		}
		const C = current(row.zoneId, row.kind, row.key);
		if (C === null) {
			check("missing");
			release.push(unregister);
			continue;
		}
		if (C !== row.appliedHash && C !== row.desiredHash) {
			check("drift", driftDetail(row.zoneId, row.kind, row.key, null, row));
			if (!p.overwriteDrift) {
				drift(
					row.zoneId,
					row.kind,
					row.key,
					C === "duplicate"
						? "duplicate_rule"
						: row.kind === "snippet"
							? "snippet_changed"
							: "rule_changed",
				);
				continue;
			}
		} else check("ok");
		if (row.kind === "snippet")
			release.push({
				type: "delete_snippet",
				zoneId: row.zoneId,
				key: row.key,
				rowId: row.id,
			});
		else
			releaseRules.set(row.zoneId, [
				...(releaseRules.get(row.zoneId) ?? []),
				row.key,
			]);
	}

	if (stop) return { checks, stop, actions: [], warnings };

	// Ensure: code before rule (a rule never references a missing snippet), then routes.
	const actions: Action[] = ensure.filter((a) => a.type === "put_snippet");
	for (const [zoneId, upsert] of rulesUpsert) {
		// A moved rule is replaced in the same PUT, keeping its list position.
		actions.push({
			type: "put_rules",
			zoneId,
			upsert,
			remove: releaseRules.get(zoneId) ?? [],
		});
		releaseRules.delete(zoneId);
	}
	actions.push(...ensure.filter((a) => a.type !== "put_snippet"));

	const releasing: Action[] = [
		...[...releaseRules].map(
			([zoneId, remove]): Action => ({
				type: "put_rules",
				zoneId,
				upsert: [],
				remove,
			}),
		),
		...release.filter((a) => a.type === "delete_snippet"),
		...release.filter(
			(a) => a.type === "delete_route" || a.type === "unregister",
		),
	];

	if (!p.track.enabled) {
		actions.push(...releasing);
		if (!p.accepted) actions.push({ type: "accept", enabled: false });
		return { checks, stop: null, actions, warnings };
	}
	if (!p.accepted) actions.push({ type: "accept", enabled: true });
	if (!p.probeDone) {
		actions.push({ type: "probe" });
		return { checks, stop: null, actions, warnings };
	}
	if (releasing.length > 0 && p.track.mode === "worker") {
		const until = p.accepted ? p.releaseAfter : null;
		if (until === null || until > p.now) {
			actions.push({ type: "wait", until });
			return { checks, stop: null, actions, warnings };
		}
	}
	actions.push(...releasing);
	return { checks, stop: null, actions, warnings };
}

// ---- §9.3 the step -------------------------------------------------------------------------------

const PROBE_MAX = 2;
const PROBE_RETRY_S = 10;
const PROBE_TIMEOUT_MS = 5_000;
const LEASE_MARGIN_MS = 20_000;

type HeldDbRow = {
	id: number;
	zone_id: string;
	kind: ResourceKind;
	cf_key: string;
	cf_id: string | null;
	ownership: "managed" | "external";
	desired_hash: string | null;
	applied_hash: string | null;
	users: number;
};

const HELD_SQL = `SELECT r.*, (SELECT count(*) FROM cf_resource_users x WHERE x.resource_id = r.id) AS users
	FROM cf_resources r JOIN cf_resource_users u ON u.resource_id = r.id
	WHERE u.track_id = ?1 ORDER BY r.zone_id, r.kind, r.cf_key`;

const toHeld = (r: HeldDbRow): HeldRow => ({
	id: r.id,
	zoneId: r.zone_id,
	kind: r.kind,
	key: r.cf_key,
	cfId: r.cf_id,
	ownership: r.ownership,
	desiredHash: r.desired_hash,
	appliedHash: r.applied_hash,
	users: r.users,
});

/** The track's registry rows (03 §9.2 `held`). */
export async function loadHeld(
	db: D1Database,
	trackId: string,
): Promise<HeldRow[]> {
	return (await all<HeldDbRow>(db, HELD_SQL, trackId)).map(toHeld);
}

const EMPTY_CURSOR: ApplyCursor = {
	accepted: false,
	applied: [],
	released: [],
	releaseAfter: null,
	origin: null,
	probes: 0,
	probe: null,
	probeReason: null,
};

type ErrorInfo = {
	code: ErrorCode;
	message: string;
	details?: Record<string, unknown>;
};
const infoOf = (e: ApiError): ErrorInfo => ({
	code: e.code,
	message: e.message,
	...(e.details && { details: e.details }),
});

/** Ends the step without an error (lease margin reached). */
class EndStep extends Error {}

async function applyStep({
	ctx,
	op,
	leases,
	budget,
}: StepContext): Promise<StepResult> {
	const { db, cfg } = ctx;
	const W = cfg.workerName;
	const input = op.input as ApplyInput;
	const cursor: ApplyCursor = {
		...EMPTY_CURSOR,
		applied: [],
		released: [],
		...(op.cursor as Partial<ApplyCursor> | null),
	};
	budget.take();
	const [t, h, inst] = await db.batch([
		stmt(db, "SELECT * FROM tracks WHERE id = ?1", op.trackId),
		stmt(db, HELD_SQL, op.trackId),
		stmt(db, "SELECT installation_id FROM installation WHERE id = 1"),
	]);
	const track = t.results[0] as TrackDbRow;
	if (track.config_revision !== input.revision)
		return {
			state: "failed",
			error: {
				code: "superseded",
				message: "A newer revision of the track replaced this apply.",
			},
		};
	const held = (h.results as HeldDbRow[]).map(toHeld);
	const config: TrackConfig = {
		...(JSON.parse(track.config) as TrackConfig),
		enabled: track.enabled === 1,
	};
	const enabled = config.enabled;
	const mode = config.delivery.mode;
	const rev = input.revision;

	/** Unsent statements: everything confirmed in this step goes into the next batch or the commit. */
	const commit: D1PreparedStatement[] = [];
	const record = (item: ResultItem, list: ResultItem[]) => {
		if (!list.some((x) => same(x, item))) list.push(item);
	};
	const status = (
		s: TrackDbRow["route_status"],
		error: ErrorInfo | null = null,
	) =>
		stmt(
			db,
			"UPDATE tracks SET route_status = ?2, route_error = ?3, route_checked_at = ?4, updated_at = ?4 WHERE id = ?1 AND config_revision = ?5",
			track.id,
			s,
			error && JSON.stringify(error),
			now(),
			rev,
		);
	const history = (
		outcome: "succeeded" | "failed" | "conflict",
		routeStatus: string,
	) =>
		historyStmt(db, {
			trackId: track.id,
			actor: {
				actorType: op.actorType as Actor["actorType"],
				actorId: op.actorId,
			},
			action: input.reason === "disable" ? "track.disable" : "track.apply",
			outcome,
			revision: rev,
			operationId: op.id,
			requestId: op.requestId,
			details: { routeStatus, reason: input.reason, zones: input.zones },
		});
	const end = (r: Omit<StepResult, "cursor" | "commit">): StepResult => ({
		...r,
		cursor,
		commit,
	});
	const fail = (e: ErrorInfo, drift = false): StepResult => {
		const s = drift ? "drift" : "error";
		commit.push(status(s, e), history(drift ? "conflict" : "failed", s));
		ctx.log("warn", drift ? "route.drift" : "route.apply_failed", {
			trackId: track.id,
			operationId: op.id,
			errorCode: e.code,
		});
		return end({ state: drift ? "conflict" : "failed", error: e });
	};

	const installationId = (inst.results[0] as { installation_id: string })
		.installation_id;
	let needs: Need[] = [];
	let zone: CfZone | null = null;
	const facts: Record<string, ZoneFacts> = {};
	const minExpiry = Math.min(...leases.map((l) => l.expiresAt));
	let intentSent = false;
	const fence = () => leases.map((l) => leaseAssert(db, l));
	const planNow = () =>
		planApply({
			track: { id: track.id, enabled, mode },
			workerName: W,
			needs,
			held,
			facts,
			overwriteDrift: input.overwriteDrift,
			accepted: cursor.accepted,
			probeDone: cursor.probe !== null,
			releaseAfter: cursor.releaseAfter,
			now: now(),
		});
	const stopWith = (s: Stop) =>
		fail(
			{
				code: s.code,
				message: s.message,
				details: { reason: s.reason, ...s.details },
			},
			s.code === "configuration_drift",
		);
	/** Ambiguous write: the next step re-reads the facts and never replays blindly. */
	const uncertain = () => {
		commit.push(status("uncertain"));
		ctx.log("warn", "route.drift", { trackId: track.id, operationId: op.id });
		return end({ state: "running", retryAfterSeconds: 1 });
	};
	/** Registry update after a confirmed write, mirrored into `held` for the re-plan. */
	const confirm = (
		zoneId: string,
		kind: ResourceKind,
		key: string,
		desired: string,
		applied: string,
		cfId: string | null,
	) => {
		const at = now();
		commit.push(
			stmt(
				db,
				`UPDATE cf_resources SET cf_id = coalesce(?4, cf_id), desired_hash = ?5, applied_hash = ?6, applied_at = ?7, check_result = 'ok',
				 check_detail = NULL, checked_at = ?7 WHERE zone_id = ?1 AND kind = ?2 AND cf_key = ?3`,
				zoneId,
				kind,
				key,
				cfId,
				desired,
				applied,
				at,
			),
		);
		const row = held.find((r) => same(r, { zoneId, kind, key }));
		if (row)
			Object.assign(row, {
				desiredHash: desired,
				appliedHash: applied,
				cfId: cfId ?? row.cfId,
			});
	};

	try {
		needs = await needsOf(
			{ id: track.id, shortId: track.short_id, config },
			cfg.buckets[track.binding],
			installationId,
		);
		const cf = cloudflareApi(ctx.env, budget, ctx.log);
		// 3. Facts, never remembered from a previous step.
		if (needs.length > 0) {
			zone = await cf.getZone(track.zone_id);
			if (zone.status !== "active")
				return fail({
					code: "invalid_route",
					message: `Zone ${zone.name} is not active.`,
					details: { reason: "zone_not_active", zoneId: zone.id },
				});
			if (mode === "worker" && zone.account.id !== cfg.accountId)
				return fail({
					code: "invalid_route",
					message: `Zone ${zone.name} belongs to another account than the Worker; Workers Routes cannot be attached to it.`,
					details: { reason: "zone_other_account", zoneId: zone.id },
				});
			const hc = await checkHostname(cf, cfg, zone, track.hostname);
			if (hc.status !== "ok" && hc.status !== "wildcard")
				return fail({
					code: "invalid_route",
					message: hc.message,
					details: { reason: `hostname_${hc.status}`, hostname: hc.hostname },
				});
		}
		const all = [...needs, ...held];
		const zonesOf = (route: boolean) =>
			new Set(
				all
					.filter((x) => (x.kind === "worker_route") === route)
					.map((x) => x.zoneId),
			);
		const routeZones = zonesOf(true);
		const snippetZones = zonesOf(false);
		for (const z of new Set([...routeZones, ...snippetZones])) {
			const f: ZoneFacts = {
				planHint: z === zone?.id ? zone.planLegacyId : null,
				snippets: null,
				packages: {},
				rules: null,
				routes: null,
			};
			try {
				if (routeZones.has(z)) f.routes = await cf.listRoutes(z);
				if (snippetZones.has(z)) {
					f.snippets = await listAllSnippets(cf, z);
					f.rules = await withHashes(await cf.getSnippetRules(z));
					for (const x of all)
						if (
							x.zoneId === z &&
							x.kind === "snippet" &&
							f.snippets.includes(x.key) &&
							!f.packages[x.key]
						) {
							const pkg = await cf.getSnippet(z, x.key);
							if (pkg)
								f.packages[x.key] = {
									hash: await packageHash(pkg),
									files: pkg.files,
								};
						}
				}
			} catch (e) {
				const releaseOnly = !needs.some((n) => n.zoneId === z);
				if (
					!(e instanceof CfApiError && e.failure === "not_found" && releaseOnly)
				)
					throw e;
				f.gone = true;
			}
			facts[z] = f;
		}
		if (needs.some((n) => n.kind === "snippet") && !cursor.accepted)
			cursor.origin = await checkOrigin(
				getBucket(ctx.env, cfg, track.binding).bucket,
				cfg.buckets[track.binding],
				pointerKey(track.storage_prefix, track.pointer_file),
				budget,
			);

		/**
		 * Lease margin, then (once per step) the intent batch before the first Cloudflare write. An existing
		 * row keeps its hashes until confirm(): a write that does not land must not look applied.
		 */
		const beforeWrite = async (actions: Action[]) => {
			if (now() >= minExpiry - LEASE_MARGIN_MS) throw new EndStep();
			if (intentSent) return;
			const at = now();
			const intent: D1PreparedStatement[] = [];
			const add = (
				zoneId: string,
				kind: ResourceKind,
				key: string,
				hash: string,
			) =>
				intent.push(
					stmt(
						db,
						`INSERT INTO cf_resources (zone_id, kind, cf_key, ownership, desired_hash, created_at) VALUES (?1, ?2, ?3, 'managed', ?4, ?5)
						 ON CONFLICT (zone_id, kind, cf_key) DO NOTHING`,
						zoneId,
						kind,
						key,
						hash,
						at,
					),
					userStmt(db, zoneId, kind, key, track.id),
				);
			for (const a of actions)
				if (a.type === "create_route")
					add(
						a.zoneId,
						"worker_route",
						a.pattern,
						await routeHash(a.pattern, W),
					);
				else if (a.type === "put_snippet")
					add(a.zoneId, "snippet", a.key, a.hash);
				else if (a.type === "put_rules")
					for (const u of a.upsert)
						add(a.zoneId, "snippet_rule", u.key, u.hash);
			budget.take();
			const res = await batch(db, [
				...fence(),
				...intent,
				stmt(
					db,
					"UPDATE tracks SET route_status = 'applying', updated_at = ?2 WHERE id = ?1 AND config_revision = ?3",
					track.id,
					at,
					rev,
				),
				stmt(db, HELD_SQL, track.id),
			]);
			// Intent rows now exist: the re-plan must see them as this track's, not as foreign objects.
			const fresh = (res[res.length - 1].results as HeldDbRow[]).map(toHeld);
			for (const r of fresh) if (!held.some((h) => h.id === r.id)) held.push(r);
			intentSent = true;
		};

		let checked = false;
		for (let pass = 0; pass < 3; pass++) {
			const plan = planNow();
			if (!checked) {
				checked = true;
				const at = now();
				for (const c of plan.checks)
					if (c.rowId !== null)
						commit.push(
							stmt(
								db,
								`UPDATE cf_resources SET check_result = ?2, check_detail = ?3, checked_at = ?4,
								 applied_hash = coalesce(?5, applied_hash), desired_hash = coalesce(?6, desired_hash) WHERE id = ?1`,
								c.rowId,
								c.result,
								c.detail && JSON.stringify(c.detail),
								at,
								c.adopt?.appliedHash ?? null,
								c.adopt?.desiredHash ?? null,
							),
						);
			}
			if (plan.stop) return stopWith(plan.stop);

			let replan = false;
			for (const a of plan.actions) {
				if (a.type === "put_snippet") {
					await beforeWrite(plan.actions);
					await cf.putSnippet(a.zoneId, a.key, a.pkg);
					const back = await cf.getSnippet(a.zoneId, a.key);
					if (back === null) return uncertain();
					const hash = await packageHash(back);
					confirm(a.zoneId, "snippet", a.key, a.hash, hash, null);
					const f = facts[a.zoneId];
					f.packages[a.key] = { hash, files: back.files };
					if (!f.snippets?.includes(a.key)) f.snippets?.push(a.key);
					record(
						{
							zoneId: a.zoneId,
							kind: "snippet",
							key: a.key,
							action: a.create ? "created" : "updated",
						},
						cursor.applied,
					);
				} else if (a.type === "put_rules") {
					// Re-read inside the zone lease; a drift found now stops like a planned one.
					const cur = await withHashes(await cf.getSnippetRules(a.zoneId));
					facts[a.zoneId].rules = cur;
					const again = planNow();
					if (again.stop) return stopWith(again.stop);
					const res = await putRules(
						a,
						cur,
						() => beforeWrite(plan.actions),
						cf,
					);
					if (res === null) return uncertain();
					facts[a.zoneId].rules = res;
					for (const u of a.upsert) {
						const e = res.find((r) => r.snippet_name === u.key) as RuleFact;
						confirm(
							a.zoneId,
							"snippet_rule",
							u.key,
							u.hash,
							e.hash,
							e.id ?? null,
						);
						record(
							{
								zoneId: a.zoneId,
								kind: "snippet_rule",
								key: u.key,
								action: cur.some((r) => r.snippet_name === u.key)
									? "updated"
									: "created",
							},
							cursor.applied,
						);
					}
					for (const key of a.remove) {
						const row = held.find((r) =>
							same(r, { zoneId: a.zoneId, kind: "snippet_rule", key }),
						);
						if (row) commit.push(...unregisterStmts(db, row.id, track.id));
						record(
							{
								zoneId: a.zoneId,
								kind: "snippet_rule",
								key,
								action: "deleted",
							},
							cursor.released,
						);
					}
				} else if (a.type === "delete_snippet") {
					await beforeWrite(plan.actions);
					await cf.deleteSnippet(a.zoneId, a.key);
					commit.push(...unregisterStmts(db, a.rowId, track.id));
					const f = facts[a.zoneId];
					f.snippets = (f.snippets ?? []).filter((n) => n !== a.key);
					delete f.packages[a.key];
					record(
						{
							zoneId: a.zoneId,
							kind: "snippet",
							key: a.key,
							action: "deleted",
						},
						cursor.released,
					);
				} else if (a.type === "create_route") {
					await beforeWrite(plan.actions);
					const r = await cf.createRoute(a.zoneId, a.pattern, W);
					if (
						r.script !== W ||
						!samePat(parsePattern(r.pattern), parsePattern(a.pattern))
					)
						return uncertain();
					const h = await routeHash(a.pattern, W);
					confirm(a.zoneId, "worker_route", a.pattern, h, h, r.id);
					facts[a.zoneId].routes?.push(r);
					record(
						{
							zoneId: a.zoneId,
							kind: "worker_route",
							key: a.pattern,
							action: "created",
						},
						cursor.applied,
					);
				} else if (a.type === "reuse_route") {
					const key = a.route.pattern;
					const at = now();
					commit.push(
						stmt(
							db,
							`INSERT INTO cf_resources (zone_id, kind, cf_key, cf_id, ownership, desired_hash, applied_hash, applied_at, check_result, checked_at, created_at)
							 VALUES (?1, 'worker_route', ?2, ?3, 'external', ?4, ?4, ?5, 'ok', ?5, ?5)
							 ON CONFLICT (zone_id, kind, cf_key) DO UPDATE SET cf_id = excluded.cf_id, applied_hash = excluded.applied_hash,
							 applied_at = coalesce(applied_at, excluded.applied_at), check_result = 'ok', check_detail = NULL, checked_at = excluded.checked_at`,
							a.zoneId,
							key,
							a.route.id,
							await routeHash(key, W),
							at,
						),
						userStmt(db, a.zoneId, "worker_route", key, track.id),
					);
					const own = held.some((r) =>
						same(r, { zoneId: a.zoneId, kind: "worker_route", key }),
					);
					record(
						{
							zoneId: a.zoneId,
							kind: "worker_route",
							key,
							action: own ? "unchanged" : "reused",
						},
						cursor.applied,
					);
				} else if (a.type === "accept") {
					budget.take();
					const at = now();
					await batch(db, [
						...commit.splice(0),
						a.enabled
							? stmt(
									db,
									`UPDATE tracks SET applied_revision = ?2, live_config = config, live_zone_id = zone_id, live_hostname = hostname, live_mount = mount,
									 live_suffix = suffix, live_mode = mode, route_status = 'propagating', route_error = NULL, route_checked_at = ?3, updated_at = ?3
									 WHERE id = ?1 AND config_revision = ?2 AND enabled = 1`,
									track.id,
									rev,
									at,
								)
							: stmt(
									db,
									`UPDATE tracks SET applied_revision = ?2, live_config = NULL, live_zone_id = NULL, live_hostname = NULL, live_mount = NULL,
									 live_suffix = NULL, live_mode = NULL, route_status = 'disabled', route_error = NULL, route_checked_at = ?3, updated_at = ?3
									 WHERE id = ?1 AND config_revision = ?2 AND enabled = 0`,
									track.id,
									rev,
									at,
								),
						assertStmt(
							db,
							"state",
							"EXISTS (SELECT 1 FROM tracks WHERE id = ?1 AND config_revision = ?2 AND applied_revision = ?2)",
							track.id,
							rev,
						),
						assertStmt(
							db,
							"state",
							"EXISTS (SELECT 1 FROM operations WHERE id = ?1 AND state = 'running')",
							op.id,
						),
						...fence(),
					]);
					cursor.accepted = true;
					if (a.enabled && mode === "worker")
						cursor.releaseAfter = at + (cfg.routeCacheSeconds + 5) * 1000;
				} else if (a.type === "probe") {
					const z = zone as CfZone;
					const admin = cfg.adminHostname;
					if (
						mode === "worker" &&
						(admin === z.name || admin.endsWith(`.${z.name}`))
					) {
						cursor.probe = "unconfirmed";
						cursor.probeReason = "same_zone";
						commit.push(status("accepted"));
					} else {
						const marker = await probe(track, config, budget);
						if (marker.track === track.id && cursor.origin === "unverified") {
							// The rule reaches this track, but the origin could not be compared yet.
							cursor.probe = "unconfirmed";
							cursor.probeReason = "origin_unverified";
							commit.push(status("accepted"));
						} else if (marker.track === track.id) {
							cursor.probe = "verified";
							cursor.probeReason = null;
							commit.push(
								stmt(
									db,
									"UPDATE tracks SET route_status = 'verified', route_checked_at = ?2 WHERE id = ?1 AND config_revision = ?3 AND route_status = 'propagating'",
									track.id,
									now(),
									rev,
								),
							);
						} else {
							cursor.probes += 1;
							cursor.probeReason = marker.reason;
							if (cursor.probes < PROBE_MAX)
								return end({
									state: "running",
									retryAfterSeconds: PROBE_RETRY_S,
								});
							cursor.probe = "unconfirmed";
							commit.push(status("accepted"));
						}
					}
					replan = true;
					break;
				} else if (a.type === "wait") {
					cursor.releaseAfter ??= now();
					const until = a.until ?? cursor.releaseAfter;
					if (until > now())
						return end({
							state: "running",
							retryAfterSeconds: Math.ceil((until - now()) / 1000),
						});
					replan = true;
					break;
				} else if (a.type === "delete_route") {
					await beforeWrite(plan.actions);
					await cf.deleteRoute(a.zoneId, a.cfId);
					commit.push(...unregisterStmts(db, a.rowId, track.id));
					const f = facts[a.zoneId];
					f.routes = (f.routes ?? []).filter((r) => r.id !== a.cfId);
					record(
						{
							zoneId: a.zoneId,
							kind: "worker_route",
							key: a.key,
							action: "deleted",
						},
						cursor.released,
					);
				} else if (a.type === "unregister") {
					commit.push(...unregisterStmts(db, a.rowId, track.id));
					record(
						{ zoneId: a.zoneId, kind: a.kind, key: a.key, action: "released" },
						cursor.released,
					);
				}
			}
			if (!replan) break;
			// A released row is no longer held; the next pass plans from the updated facts.
			for (let i = held.length - 1; i >= 0; i--)
				if (cursor.released.some((r) => same(r, held[i]))) held.splice(i, 1);
		}
	} catch (e) {
		if (e instanceof EndStep || e instanceof BudgetExhausted)
			return end({ state: "running" });
		if (e instanceof AssertFailed) return { state: "running" };
		if (e instanceof CfApiError) {
			const a = toApiError(e);
			// A refused create made nothing: its unconfirmed intent row goes, so a route the operator
			// creates later is registered as theirs (external), not as r-trax's.
			if (e.action === "routes.create" && e.failure !== "unavailable")
				commit.push(
					stmt(
						db,
						`DELETE FROM cf_resource_users WHERE track_id = ?1 AND resource_id IN
						 (SELECT id FROM cf_resources WHERE kind = 'worker_route' AND applied_hash IS NULL AND cf_id IS NULL)`,
						track.id,
					),
					stmt(
						db,
						`DELETE FROM cf_resources WHERE kind = 'worker_route' AND applied_hash IS NULL AND cf_id IS NULL
						 AND NOT EXISTS (SELECT 1 FROM cf_resource_users u WHERE u.resource_id = cf_resources.id)`,
					),
				);
			if (e.failure === "rate_limited")
				return end({
					state: "running",
					error: infoOf(a),
					retryAfterSeconds: a.retryAfterSeconds,
				});
			if (e.failure === "unavailable") {
				if (e.write) commit.push(status("uncertain"));
				return end({
					state: "running",
					error: infoOf(a),
					retryAfterSeconds: 5,
				});
			}
			const route = e.action.startsWith("routes.");
			if (e.write && route && e.failure === "permission") {
				const patterns = needs.map((n) => n.key);
				return fail({
					...infoOf(a),
					message: `The Cloudflare API token lacks the "Workers Routes Write" permission. Add it, or create these Workers Routes yourself and reconcile: ${patterns.map((p) => `${p} → ${W}`).join(", ")}.`,
					details: { ...a.details, patterns },
				});
			}
			if (e.write && route && e.failure === "rejected")
				return fail({
					...infoOf(a),
					message: `${a.message} Check that WORKER_NAME equals the deployed Worker name.`,
				});
			if (e.write && (e.failure === "permission" || e.failure === "rejected")) {
				// §9.6 snippet writes: the plan field is deprecated, so an unknown plan blames neither side.
				const f = facts[e.zoneId ?? ""];
				const hint = f?.planHint ?? null;
				const L = hint === null ? undefined : SNIPPET_LIMIT[hint];
				const n = f?.snippets?.length ?? 0;
				if (e.failure === "rejected" && L !== undefined && n >= L)
					return fail({
						code: "quota_exceeded",
						message: `The zone already has ${n} of ${L} snippets.`,
						details: {
							reason: "snippets",
							zoneId: e.zoneId,
							max: L,
							actual: n,
						},
					});
				if (hint === "free" || hint === null)
					return fail({
						code: "snippets_unavailable",
						message:
							hint === "free"
								? "Snippets are not available on this zone's plan. Use Worker mode or upgrade the zone."
								: 'Cloudflare refused to install the snippet. Either the token lacks "Snippets: Edit" or the zone\'s plan has no Snippets; the plan could not be read.',
						details: {
							reason: hint === "free" ? "plan" : "permission_or_plan",
							zoneId: e.zoneId,
							cfStatus: e.status,
						},
					});
			}
			return fail(infoOf(a));
		}
		if (e instanceof ApiError) return fail(infoOf(e));
		throw e;
	}

	const routeStatus = !enabled
		? "disabled"
		: cursor.probe === "verified"
			? "verified"
			: "accepted";
	const result: ApplyResult = {
		revision: rev,
		routeStatus,
		applied: cursor.applied,
		released: cursor.released,
		probe: {
			state:
				!enabled || cursor.probeReason === "same_zone"
					? "skipped"
					: (cursor.probe ?? "unconfirmed"),
			attempts:
				cursor.probes +
				(cursor.probe === "verified" ||
				cursor.probeReason === "origin_unverified"
					? 1
					: 0),
			reason: cursor.probeReason,
		},
	};
	commit.push(history("succeeded", routeStatus));
	ctx.log("info", "route.applied", { trackId: track.id, operationId: op.id });
	return end({ state: "succeeded", result });
}

const userStmt = (
	db: D1Database,
	zoneId: string,
	kind: ResourceKind,
	key: string,
	trackId: string,
) =>
	stmt(
		db,
		`INSERT INTO cf_resource_users (resource_id, track_id)
		 SELECT id, ?4 FROM cf_resources WHERE zone_id = ?1 AND kind = ?2 AND cf_key = ?3 ON CONFLICT DO NOTHING`,
		zoneId,
		kind,
		key,
		trackId,
	);

type RuleFact = CfSnippetRule & { hash: string };

const withHashes = (rules: CfSnippetRule[]): Promise<RuleFact[]> =>
	Promise.all(rules.map(async (r) => ({ ...r, hash: await ruleHash(r) })));

const canonRules = (rs: RuleFields[]) =>
	JSON.stringify(
		rs.map((r) => [
			r.expression,
			r.snippet_name,
			r.description ?? "",
			r.enabled === true,
		]),
	);

/**
 * §9.5 `put_rules` on the list `cur` just re-read: own rules replaced in place (a moved rule keeps the
 * position of the one it supersedes), new ones appended, foreign ones kept verbatim and in order.
 * Returns the resulting list, `cur` when nothing changes, or null when the response fails verification.
 */
async function putRules(
	a: Extract<Action, { type: "put_rules" }>,
	cur: RuleFact[],
	beforeWrite: () => Promise<void>,
	cf: CloudflareApi,
): Promise<RuleFact[] | null> {
	const next: RuleFields[] = [];
	const emitted = new Set<string>();
	const emit = (u: (typeof a.upsert)[number] | undefined) => {
		if (!u || emitted.has(u.key)) return false;
		emitted.add(u.key);
		next.push(u.rule);
		return true;
	};
	const pending = () => a.upsert.find((u) => !emitted.has(u.key));
	for (const r of cur) {
		const u = a.upsert.find((x) => x.key === r.snippet_name);
		if (u) emit(u);
		else if (a.remove.includes(r.snippet_name)) emit(pending());
		else
			next.push({
				expression: r.expression,
				snippet_name: r.snippet_name,
				description: r.description ?? "",
				enabled: r.enabled === true,
			});
	}
	while (emit(pending()));
	if (canonRules(next) === canonRules(cur)) return cur;
	await beforeWrite();
	const res = await withHashes(await cf.putSnippetRules(a.zoneId, next));
	const own = (name: string) =>
		a.remove.includes(name) || a.upsert.some((u) => u.key === name);
	const foreign = (rs: RuleFact[]) =>
		rs
			.filter((r) => !own(r.snippet_name))
			.map((r) => r.hash)
			.join();
	const once = a.upsert.every((u) => {
		const m = res.filter((r) => r.snippet_name === u.key);
		return m.length === 1 && m[0].enabled === true;
	});
	return foreign(res) === foreign(cur) && once ? res : null;
}

/**
 * §9.5 `checkOrigin` (2 units): the binding's publicOrigin must serve this bucket. "unverified" when
 * the pointer does not exist yet and the origin answers 404; throws origin_mismatch otherwise.
 */
export async function checkOrigin(
	bucket: R2Bucket,
	profile: BucketProfile,
	key: string,
	budget: Budget,
): Promise<"ok" | "unverified"> {
	budget.take(2);
	const p = await headObject(bucket, key);
	let res: Response | null = null;
	try {
		res = await fetch(`${profile.publicOrigin}/${encodeKey(key)}`, {
			method: "HEAD",
			redirect: "manual",
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
	} catch {
		// Unreachable: reported as a mismatch with status 0.
	}
	const status = res?.status ?? 0;
	const etag = res?.headers
		.get("etag")
		?.replace(/^W\//, "")
		.replaceAll('"', "");
	if (p && status === 200 && etag === p.etag) return "ok";
	if (!p && status === 404) return "unverified";
	throw new ApiError(
		"origin_mismatch",
		`The public origin ${profile.publicOrigin} of binding ${profile.binding} does not serve this bucket (HTTP ${status} for the pointer file). Fix BUCKETS[].publicOrigin or the bucket's custom domain, then reconcile.`,
		{ binding: profile.binding, cfStatus: status },
	);
}

const unregisterStmts = (db: D1Database, rowId: number, trackId: string) => [
	stmt(
		db,
		"DELETE FROM cf_resource_users WHERE resource_id = ?1 AND track_id = ?2",
		rowId,
		trackId,
	),
	stmt(
		db,
		"DELETE FROM cf_resources WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM cf_resource_users WHERE resource_id = ?1)",
		rowId,
	),
];

/** §9.7 control request: a pinned URL of a version that does not exist; one budget unit. */
async function probe(
	track: TrackDbRow,
	c: TrackConfig,
	budget: Budget,
): Promise<{ track: string | null; reason: string }> {
	budget.take();
	const { hostname, mount, suffix } = c.route;
	const head =
		c.delivery.pinnedPaths === "tagged" ? "~v/rtrax-probe/probe" : "0/probe";
	try {
		const res = await fetch(`https://${hostname}${mount}${head}${suffix}`, {
			method: "HEAD",
			redirect: "manual",
			headers: { "x-rtrax-probe": "1", "x-rtrax-pass": "1" },
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		const marker = res.headers.get("x-rtrax-track");
		return {
			track: marker,
			reason:
				marker !== null && marker !== track.id
					? "other_track"
					: res.status >= 500
						? `http_${res.status}`
						: "no_marker",
		};
	} catch {
		return { track: null, reason: "fetch_failed" };
	}
}

registerStep("track_apply", applyStep, (op) =>
	[
		`route:${op.trackId}`,
		...(op.input as ApplyInput).zones.map((z) => `zone:${z}`),
	].sort(),
);
