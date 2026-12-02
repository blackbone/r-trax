import {
	type CfResourceDto,
	type Issue,
	type OperationDto,
	type PlannedChange,
	type TrackConfig,
	TrackConfigSchema,
	type TrackDto,
	type TrackInput,
	type TrackPatch,
	type TrackSummaryDto,
	type TrackValidation,
	type ValidateInput,
} from "./api/schemas";
import {
	type Action,
	type ApplyInput,
	checkOrigin,
	type HeldRow,
	loadHeld,
	type Need,
	planApply,
	routePatterns,
	type Stop,
	type ZoneFacts,
} from "./apply";
import { actorOf } from "./auth";
import { CfApiError, cloudflareApi, toApiError } from "./cloudflare";
import {
	AssertFailed,
	all,
	assertStmt,
	batch,
	decodeCursor,
	isUniqueViolation,
	now,
	one,
	type Page,
	stmt,
	toPage,
} from "./db";
import { type Ctx, isAdminHostname } from "./env";
import { ApiError, type ErrorCode } from "./errors";
import { historyStmt } from "./history";
import type { Idem } from "./idempotency";
import { newOperationId, newTrackShortId } from "./ids";
import { checkHostname, SNIPPET_LIMIT, zoneCapabilities } from "./inventory";
import {
	Budget,
	BudgetExhausted,
	getOperation,
	getRunningOperation,
	type OperationDbRow,
	type OperationRow,
	operationStmt,
	runStep,
	supersedeStmt,
	toOperationDto,
	toRow,
} from "./operations";
import {
	validateHostname,
	validateIndexFile,
	validateMount,
	validatePointerFile,
	validateStoragePrefix,
	validateSuffix,
} from "./paths";
import { pointerKey } from "./shared/route.js";
import { buildSnippet, ruleExpression, snippetName } from "./snippet";
import {
	bucketUnavailable,
	getBucket,
	listBuckets,
	storageStatus,
} from "./storage";

type RouteStatus = TrackDto["routeStatus"];

export type TrackDbRow = {
	id: string;
	short_id: string;
	name: string;
	binding: string;
	bucket_identity: string;
	storage_prefix: string;
	pointer_file: string;
	zone_id: string;
	hostname: string;
	mount: string;
	suffix: string;
	mode: "worker" | "snippet";
	enabled: number;
	config: string;
	config_revision: number;
	applied_revision: number;
	live_config: string | null;
	live_zone_id: string | null;
	live_hostname: string | null;
	live_mount: string | null;
	live_suffix: string | null;
	live_mode: "worker" | "snippet" | null;
	route_status: RouteStatus;
	route_error: string | null;
	route_checked_at: number | null;
	pointer_revision: number;
	pointer_value: string | null;
	pointer_etag: string | null;
	pointer_source: "none" | "service" | "external";
	pointer_observed_at: number | null;
	created_by_type: string;
	created_by_id: string;
	created_at: number;
	updated_at: number;
};

type ResourceRow = {
	zone_id: string;
	kind: CfResourceDto["kind"];
	cf_key: string;
	ownership: CfResourceDto["ownership"];
	desired_hash: string | null;
	check_result: CfResourceDto["check"];
	check_detail: string | null;
	applied_at: number | null;
	checked_at: number | null;
	users: number;
};

const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString();

const isReady = (r: TrackDbRow) =>
	(r.route_status === "accepted" || r.route_status === "verified") &&
	r.applied_revision === r.config_revision;

/** Public URL templates of 03 §5.3 (literal `{path}` / `{version}` placeholders). */
export function urlTemplates(c: TrackConfig): {
	stableTemplate: string;
	pinnedTemplate: string;
} {
	const base = `https://${c.route.hostname}${c.route.mount}`;
	const sfx = c.route.stripSuffix ? c.route.suffix : "";
	const head =
		c.delivery.pinnedPaths === "tagged" ? "~v/{version}/" : "{version}/";
	return {
		stableTemplate: `${base}{path}${sfx}`,
		pinnedTemplate: `${base}${head}{path}${sfx}`,
	};
}

const trackNotFound = (trackId: string) =>
	new ApiError(
		"track_not_found",
		`Track ${trackId} does not exist. Check the id in the track list.`,
		{ trackId },
	);

/** 03 §6.2: one D1 batch, no R2 and no Cloudflare call. */
export async function getTrack(ctx: Ctx, id: string): Promise<TrackDto> {
	const { db, env, cfg } = ctx;
	const [t, res, ops, lock, inst] = await db.batch([
		stmt(db, "SELECT * FROM tracks WHERE id = ?1", id),
		stmt(
			db,
			`SELECT r.*, (SELECT count(*) FROM cf_resource_users x WHERE x.resource_id = r.id) AS users
			 FROM cf_resources r JOIN cf_resource_users u ON u.resource_id = r.id
			 WHERE u.track_id = ?1 ORDER BY r.zone_id, r.kind, r.cf_key`,
			id,
		),
		stmt(
			db,
			"SELECT * FROM operations WHERE track_id = ?1 AND state = 'running' ORDER BY created_at",
			id,
		),
		stmt(
			db,
			"SELECT EXISTS (SELECT 1 FROM versions WHERE track_id = ?1 AND state <> 'aborted') AS locked",
			id,
		),
		stmt(db, "SELECT installation_id FROM installation WHERE id = 1"),
	]);
	const r = t.results[0] as TrackDbRow | undefined;
	if (!r) throw trackNotFound(id);
	const config = JSON.parse(r.config) as TrackConfig;
	const resources = res.results as ResourceRow[];
	return {
		id: r.id,
		shortId: r.short_id,
		name: r.name,
		config,
		revision: r.config_revision,
		appliedRevision: r.applied_revision,
		live: r.live_config === null ? null : JSON.parse(r.live_config),
		ready: isReady(r),
		routeStatus: r.route_status,
		routeError: r.route_error === null ? null : JSON.parse(r.route_error),
		routeCheckedAt: iso(r.route_checked_at),
		templateOutdated: await templateOutdated(
			ctx,
			r,
			resources,
			(inst.results[0] as { installation_id: string }).installation_id,
		),
		resources: resources.map((x) => ({
			zoneId: x.zone_id,
			kind: x.kind,
			key: x.cf_key,
			ownership: x.ownership,
			shared: x.users > 1,
			check: x.check_result,
			detail: x.check_detail === null ? null : JSON.parse(x.check_detail),
			appliedAt: iso(x.applied_at),
			checkedAt: iso(x.checked_at),
		})),
		bucket: listBuckets(env, cfg).find((b) => b.binding === r.binding) ?? null,
		storageStatus: storageStatus(r, cfg, env),
		storageLocked: (lock.results[0] as { locked: number }).locked === 1,
		pointerKey: pointerKey(r.storage_prefix, r.pointer_file),
		pointer: {
			value: r.pointer_value,
			revision: r.pointer_revision,
			source: r.pointer_source,
			observedAt: iso(r.pointer_observed_at),
		},
		urls: urlTemplates(config),
		unfinishedOperations: (ops.results as OperationDbRow[]).map((o) =>
			toOperationDto(toRow(o)),
		),
		createdBy: { type: r.created_by_type, id: r.created_by_id },
		createdAt: iso(r.created_at) as string,
		updatedAt: iso(r.updated_at) as string,
	};
}

/**
 * 03 §10.6: the package the running app generates for the live config differs from what r-trax last
 * decided to install (its snippet row's desired_hash).
 */
async function templateOutdated(
	ctx: Ctx,
	r: TrackDbRow,
	resources: ResourceRow[],
	installationId: string,
): Promise<boolean> {
	if (r.live_mode !== "snippet" || r.live_config === null) return false;
	const live = JSON.parse(r.live_config) as TrackConfig;
	const profile = ctx.cfg.buckets[live.storage.binding];
	if (!profile) return false;
	try {
		const s = await buildSnippet(
			{ id: r.id, shortId: r.short_id, config: live },
			profile,
			installationId,
		);
		const row = resources.find(
			(x) => x.kind === "snippet" && x.cf_key === s.name,
		);
		return row !== undefined && row.desired_hash !== s.hash;
	} catch {
		return false;
	}
}

/** 03 §6.2: keyset by id; non-admins see only the tracks they can read. */
export async function listTracks(
	ctx: Ctx,
	cursor: string | undefined,
	limit: number,
): Promise<Page<TrackSummaryDto>> {
	const after = decodeCursor(cursor, 1);
	const { id } = ctx;
	const readable = Object.entries(id.tracks)
		.filter(([, p]) => p.read)
		.map(([t]) => t);
	const rows = await all<TrackDbRow>(
		ctx.db,
		`SELECT * FROM tracks WHERE id > ?1 ${id.admin ? "" : "AND id IN (SELECT value FROM json_each(?3))"} ORDER BY id LIMIT ?2`,
		after ? String(after[0]) : "",
		limit + 1,
		...(id.admin ? [] : [JSON.stringify(readable)]),
	);
	const page = toPage(rows, limit, (r) => [r.id]);
	return {
		items: page.items.map((r) => ({
			id: r.id,
			name: r.name,
			hostname: r.hostname,
			mount: r.mount,
			suffix: r.suffix,
			binding: r.binding,
			storagePrefix: r.storage_prefix,
			pointerFile: r.pointer_file,
			mode: r.mode,
			enabled: r.enabled === 1,
			routeStatus: r.route_status,
			revision: r.config_revision,
			appliedRevision: r.applied_revision,
			ready: isReady(r),
			pointerValue: r.pointer_value,
			pointerSource: r.pointer_source,
			pointerObservedAt: iso(r.pointer_observed_at),
			stableTemplate: urlTemplates(JSON.parse(r.config)).stableTemplate,
			updatedAt: iso(r.updated_at) as string,
		})),
		nextCursor: page.nextCursor,
	};
}

// ---- 03 §5 validation and conflict rules ---------------------------------------------------------

// Atomic guards of 00 §4.3 (?1 own id or '', ?2 bucket identity, ?3 prefix, ?4 hostname, ?5 mount,
// ?6 suffix). The S and R queries below are their read-side twins: the guards decide, the queries explain.
const STORAGE_CONFLICTS = `SELECT id, storage_prefix FROM tracks o
	WHERE o.id <> ?1 AND o.bucket_identity = ?2
	AND (substr(?3, 1, length(o.storage_prefix)) = o.storage_prefix OR substr(o.storage_prefix, 1, length(?3)) = ?3)`;
const DESIRED_OVERLAP = `o.id <> ?1 AND o.enabled = 1 AND o.hostname = ?4
	AND (substr(?5, 1, length(o.mount)) = o.mount OR substr(o.mount, 1, length(?5)) = ?5)
	AND (o.suffix = '' OR ?6 = '' OR substr(?6, -length(o.suffix)) = o.suffix OR substr(o.suffix, -length(?6)) = ?6)`;
const LIVE_OVERLAP = `o.id <> ?1 AND o.live_hostname = ?4
	AND (substr(?5, 1, length(o.live_mount)) = o.live_mount OR substr(o.live_mount, 1, length(?5)) = ?5)
	AND (o.live_suffix = '' OR ?6 = '' OR substr(?6, -length(o.live_suffix)) = o.live_suffix OR substr(o.live_suffix, -length(?6)) = ?6)`;
const ROUTE_CONFLICTS = `SELECT id, 'desired' AS side FROM tracks o WHERE ${DESIRED_OVERLAP}
	UNION ALL SELECT id, 'live' FROM tracks o WHERE ${LIVE_OVERLAP}`;
const STORAGE_GUARD = `NOT EXISTS (${STORAGE_CONFLICTS})`;
const ROUTE_GUARD = `NOT EXISTS (SELECT 1 FROM tracks o WHERE (${DESIRED_OVERLAP}) OR (${LIVE_OVERLAP}))`;
const LOCKED =
	"EXISTS (SELECT 1 FROM versions v WHERE v.track_id = ?1 AND v.state <> 'aborted')";

/** The six guard parameters, in order. */
const guardParams = (id: string, identity: string, c: TrackConfig) => [
	id,
	identity,
	c.storage.prefix,
	c.route.hostname,
	c.route.mount,
	c.route.suffix,
];

const issueOf = (e: ApiError): Issue => {
	const { reason, field, conflictsWith, ...details } = e.details ?? {};
	return {
		code: e.code,
		reason: typeof reason === "string" ? reason : null,
		field: typeof field === "string" ? field : null,
		message: e.message,
		...(Array.isArray(conflictsWith) && {
			conflictsWith: conflictsWith as string[],
		}),
		...(Object.keys(details).length > 0 && { details }),
	};
};
const issue = (
	code: ErrorCode,
	reason: string | null,
	field: string | null,
	message: string,
	details?: Record<string, unknown>,
) => issueOf(new ApiError(code, message, { reason, field, ...details }));

/** Throws the first issue as an ApiError. */
export function assertValid(v: TrackValidation): void {
	const i = v.issues[0];
	if (i)
		throw new ApiError(i.code as ErrorCode, i.message, {
			reason: i.reason,
			field: i.field,
			...(i.conflictsWith && { conflictsWith: i.conflictsWith }),
			...i.details,
		});
}

const canon = (c: TrackConfig) => JSON.stringify(TrackConfigSchema.parse(c));
const sameJson = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

/** The hostname as validateHostname stores it; unchanged when invalid (L1 reports it). */
function normalized(c: TrackConfig): TrackConfig {
	try {
		return {
			...c,
			route: { ...c.route, hostname: validateHostname(c.route.hostname) },
		};
	} catch {
		return c;
	}
}

/** Plan rows from the registry alone (no Cloudflare facts). */
function localPlan(
	needs: { zoneId: string; kind: PlannedChange["kind"]; key: string }[],
	held: HeldRow[],
): PlannedChange[] {
	const sameKey = (a: (typeof needs)[0], b: (typeof needs)[0]) =>
		a.zoneId === b.zoneId && a.kind === b.kind && a.key === b.key;
	return [
		...needs.map((n): PlannedChange => {
			const row = held.find((h) => sameKey(h, n));
			return {
				...n,
				action: !row ? "create" : n.kind === "worker_route" ? "keep" : "update",
			};
		}),
		...held
			.filter((h) => !needs.some((n) => sameKey(h, n)))
			.map(
				(h): PlannedChange => ({
					zoneId: h.zoneId,
					kind: h.kind,
					key: h.key,
					action:
						h.kind === "worker_route" &&
						(h.ownership === "external" || h.users > 1)
							? "release"
							: "delete",
				}),
			),
	];
}

const PLAN_ACTION: Partial<Record<Action["type"], PlannedChange["action"]>> = {
	create_route: "create",
	reuse_route: "keep",
	delete_route: "delete",
	unregister: "release",
};

type Remote = Pick<TrackValidation, "hostname" | "capabilities"> & {
	plan: PlannedChange[] | null;
};

/** R1–R5 (03 §5.2). */
async function remoteChecks(
	ctx: Ctx,
	c: TrackConfig,
	shortId: string,
	held: HeldRow[],
	budget: Budget,
	issues: Issue[],
	warnings: Issue[],
): Promise<Remote> {
	const { cfg } = ctx;
	const out: Remote = { hostname: null, capabilities: null, plan: null };
	const mode = c.delivery.mode;
	const zoneId = c.route.zoneId;
	try {
		const api = cloudflareApi(ctx.env, budget, ctx.log);
		const zone = await api.getZone(zoneId);
		if (zone.status !== "active") {
			issues.push(
				issue(
					"invalid_route",
					"zone_not_active",
					"route.zoneId",
					`Zone ${zone.name} is not active. Activate it in Cloudflare first.`,
				),
			);
			return out;
		}
		out.hostname = await checkHostname(api, cfg, zone, c.route.hostname);
		const hs = out.hostname.status;
		if (hs === "wildcard")
			warnings.push(
				issue(
					"invalid_route",
					"hostname_wildcard",
					"route.hostname",
					out.hostname.message,
				),
			);
		else if (hs !== "ok") {
			issues.push(
				issue(
					"invalid_route",
					`hostname_${hs}`,
					"route.hostname",
					out.hostname.message,
				),
			);
			return out;
		}
		const { caps, routes, snippets } = await zoneCapabilities(
			api,
			cfg,
			zone,
			mode,
		);
		out.capabilities = caps;
		const cap = caps[mode];
		const capIssue =
			cap.status === "unknown"
				? issue(
						cap.reason === "transient"
							? "provider_unavailable"
							: "provider_rejected",
						null,
						"route.zoneId",
						cap.message,
					)
				: cap.status !== "unavailable"
					? null
					: cap.reason === "plan" || cap.reason === "permission_or_plan"
						? issue(
								"snippets_unavailable",
								cap.reason,
								"delivery.mode",
								cap.message,
							)
						: cap.reason === "permission"
							? issue(
									"cloudflare_permission_missing",
									null,
									"route.zoneId",
									cap.message,
									{ permission: cap.permission, zoneId },
								)
							: cap.reason === "other_account"
								? issue(
										"invalid_route",
										"zone_other_account",
										"route.zoneId",
										cap.message,
									)
								: null;
		if (capIssue) {
			issues.push(capIssue);
			return out;
		}

		if (mode === "snippet") {
			// R5: the binding's publicOrigin must serve this bucket.
			try {
				const origin = await checkOrigin(
					getBucket(ctx.env, cfg, c.storage.binding).bucket,
					cfg.buckets[c.storage.binding],
					pointerKey(c.storage.prefix, c.storage.pointerFile),
					budget,
				);
				if (origin === "unverified")
					warnings.push(
						issue(
							"origin_mismatch",
							"unverified",
							"storage.binding",
							"The public origin cannot be confirmed until the first activation; run Check route afterwards.",
						),
					);
			} catch (e) {
				if (!(e instanceof ApiError) || e.code !== "origin_mismatch") throw e;
				issues.push(issueOf(e));
				return out;
			}
			const name = snippetName(c.route.hostname, c.route.mount, shortId);
			const own = held.find((h) => h.kind === "snippet" && h.key === name);
			const L =
				zone.planLegacyId === null
					? undefined
					: SNIPPET_LIMIT[zone.planLegacyId];
			const n = snippets?.length ?? 0;
			if (!own && snippets?.includes(name))
				issues.push(
					issue(
						"route_conflict",
						"foreign_snippet",
						"route",
						`A snippet named ${name} exists in the zone but r-trax has no record of creating it. Delete it in the dashboard or choose another hostname or mount.`,
						{ zoneId, key: name },
					),
				);
			else if (!own && L !== undefined && n + 1 > L)
				issues.push(
					issue(
						"quota_exceeded",
						"snippets",
						"route.zoneId",
						`The zone already has ${n} of ${L} snippets.`,
						{ zoneId, max: L, actual: n },
					),
				);
			return out;
		}

		// Worker mode: the pure planner on fresh route lists of every zone involved.
		const facts: Record<string, ZoneFacts> = {};
		for (const z of new Set([zoneId, ...held.map((h) => h.zoneId)]))
			facts[z] = {
				planHint: null,
				snippets: null,
				packages: {},
				rules: null,
				routes: z === zoneId ? routes : await api.listRoutes(z),
			};
		const needs: Need[] = routePatterns(
			c.route.hostname,
			c.route.mount,
			c.route.suffix,
		).map((p) => ({
			kind: "worker_route",
			zoneId,
			key: p.pattern,
			autoCreate: p.autoCreate,
		}));
		const plan = planApply({
			track: { id: "", enabled: true, mode },
			workerName: cfg.workerName,
			needs,
			held,
			facts,
			overwriteDrift: false,
			accepted: true,
			probeDone: true,
			releaseAfter: 0,
			now: 0,
		});
		const asIssue = (s: Stop) =>
			issue(s.code, s.reason, "route", s.message, s.details);
		warnings.push(...plan.warnings.map(asIssue));
		if (plan.stop) issues.push(asIssue(plan.stop));
		else
			out.plan = plan.actions.flatMap((a): PlannedChange[] => {
				const action = PLAN_ACTION[a.type];
				const key = "pattern" in a ? a.pattern : "key" in a ? a.key : null;
				return action && key !== null && "zoneId" in a
					? [{ zoneId: a.zoneId, kind: "worker_route", key, action }]
					: [];
			});
	} catch (e) {
		if (e instanceof CfApiError) issues.push(issueOf(toApiError(e)));
		else if (e instanceof ApiError) issues.push(issueOf(e));
		else if (e instanceof BudgetExhausted)
			issues.push(
				issue(
					"provider_unavailable",
					"budget",
					null,
					"The Cloudflare checks did not finish within this request's call budget; check again.",
				),
			);
		else throw e;
	}
	return out;
}

/**
 * 03 §5.2, read-only: local checks L1–L13 (all evaluated), then the remote checks when nothing local
 * failed, the track is enabled and a budget is given. Returns the validation and the normalised config.
 */
export async function validateTrack(
	ctx: Ctx,
	input: TrackConfig,
	o: { id?: string; existing?: TrackDbRow; budget?: Budget },
): Promise<{ validation: TrackValidation; config: TrackConfig }> {
	const { db, cfg, env } = ctx;
	const c = normalized(input);
	const ex = o.existing;
	const issues: Issue[] = [];
	const warnings: Issue[] = [];
	const check = (f: () => unknown) => {
		try {
			f();
		} catch (e) {
			if (!(e instanceof ApiError)) throw e;
			issues.push(issueOf(e));
		}
	};
	const { storage, route, delivery } = c;

	// L1
	check(() => validateStoragePrefix(storage.prefix));
	check(() => validatePointerFile(storage.pointerFile));
	check(() => validateHostname(route.hostname));
	check(() => validateMount(route.mount));
	check(() => validateSuffix(route.suffix));
	check(() => validateIndexFile(delivery.indexFile, delivery.pinnedPaths));
	// L2
	const origins = Object.values(cfg.buckets).map(
		(b) => b.publicOrigin && new URL(b.publicOrigin).hostname,
	);
	if (
		isAdminHostname(route.hostname, cfg.adminHostname) ||
		origins.includes(route.hostname)
	)
		issues.push(
			issue(
				"invalid_route",
				"reserved_hostname",
				"route.hostname",
				"This hostname is the admin hostname or a bucket's public origin and cannot serve a track.",
			),
		);
	// L3–L5
	const bucket =
		listBuckets(env, cfg).find((b) => b.binding === storage.binding) ?? null;
	if (bucket === null || bucket.status !== "ok") {
		const reason = bucket?.status ?? "not_found";
		issues.push(
			issue(
				"bucket_unavailable",
				reason,
				"storage.binding",
				bucketUnavailable(storage.binding, reason),
				{ binding: storage.binding },
			),
		);
	}
	if (delivery.mode === "snippet" && !bucket?.publicOrigin)
		issues.push(
			issue(
				"origin_not_configured",
				null,
				"delivery.mode",
				`Snippet mode needs a publicOrigin for bucket binding ${storage.binding} in BUCKETS.`,
				{ binding: storage.binding },
			),
		);
	if (bucket && bucket.signer !== "configured")
		warnings.push(
			issue(
				"signer_not_configured",
				null,
				"storage.binding",
				`Upload signing is not set up for ${storage.binding}: uploads to this track will fail until the R2 token from the Setup page (or a signer profile of its own) is stored.`,
			),
		);

	const stored = ex ? (JSON.parse(ex.config) as TrackConfig) : null;
	const storageChanged = stored !== null && !sameJson(stored.storage, storage);
	const pinnedChanged =
		stored !== null && stored.delivery.pinnedPaths !== delivery.pinnedPaths;
	const [exists, locked] = await db.batch([
		stmt(db, "SELECT 1 FROM tracks WHERE id = ?1", o.id ?? ""),
		stmt(db, `SELECT ${LOCKED} AS locked`, ex?.id ?? ""),
	]);
	const isLocked = (locked.results[0] as { locked: number }).locked === 1;
	// L6
	if (!ex && o.id !== undefined && exists.results.length > 0)
		issues.push(
			issue(
				"track_exists",
				null,
				"id",
				`A track with the id ${o.id} already exists. Choose another id.`,
			),
		);
	// L7, L11
	if (storageChanged && isLocked)
		issues.push(
			issue(
				"storage_immutable",
				"storage",
				"storage",
				"Storage cannot change once the track has a version: issued upload URLs embed the prefix. Create a new track instead.",
			),
		);
	if (pinnedChanged && isLocked)
		issues.push(
			issue(
				"storage_immutable",
				"pinned_paths",
				"delivery.pinnedPaths",
				"Pinned paths cannot change once the track has a version: registered paths could turn into pinned URLs.",
			),
		);
	// L8
	if (ex && !storageChanged && storageStatus(ex, cfg, env) === "mismatch")
		warnings.push(
			issue(
				"bucket_mismatch",
				null,
				"storage.binding",
				`Binding ${storage.binding} now points to another bucket than the one this track was created on.`,
			),
		);
	// L12
	if (delivery.mode === "snippet" && storage.pointerFile.includes("."))
		warnings.push(
			issue(
				"invalid_storage",
				"pointer_file_extension",
				"storage.pointerFile",
				"If Cloudflare ignores the snippet's cache settings, a pointer file with an extension can be edge-cached for about two hours; use a name without an extension or add a Cache Rule for it.",
			),
		);
	// L13
	if (
		ex?.live_mode === "snippet" &&
		delivery.mode === "snippet" &&
		ex.live_hostname === route.hostname &&
		ex.live_mount === route.mount &&
		ex.live_config !== null
	) {
		const live = (JSON.parse(ex.live_config) as TrackConfig).route;
		if (live.suffix !== route.suffix || live.stripSuffix !== route.stripSuffix)
			issues.push(
				issue(
					"route_conflict",
					"incompatible_in_place_change",
					"route.suffix",
					"Changing the suffix of a Snippet-mode track in place would make the installed rule and code disagree for a moment. Disable the track, then enable it with the new suffix (short outage).",
				),
			);
	}
	// L9, L10
	const identity =
		ex && !storageChanged
			? ex.bucket_identity
			: cfg.buckets[storage.binding]?.identity;
	const params = guardParams(ex?.id ?? "", identity ?? "", c);
	const [sRows, rRows] = await db.batch([
		stmt(db, STORAGE_CONFLICTS, ...params.slice(0, 3)),
		stmt(db, ROUTE_CONFLICTS, ...params),
	]);
	const sc = sRows.results as { id: string; storage_prefix: string }[];
	if (identity !== undefined && sc.length > 0)
		issues.push(
			issue(
				"storage_conflict",
				sc.some((r) => r.storage_prefix === storage.prefix)
					? "equal_prefix"
					: "nested_prefix",
				"storage.prefix",
				`The storage prefix overlaps the prefix of track ${sc.map((r) => r.id).join(", ")} in the same bucket. Prefixes of one bucket may not be equal or nested.`,
				{ conflictsWith: sc.map((r) => r.id) },
			),
		);
	const rc = rRows.results as { id: string; side: "desired" | "live" }[];
	if (c.enabled && rc.length > 0) {
		const ids = [...new Set(rc.map((r) => r.id))];
		const desired = rc.some((r) => r.side === "desired");
		issues.push(
			issue(
				"route_conflict",
				desired ? "overlapping_route" : "overlapping_live_route",
				"route",
				desired
					? `The route overlaps the route of track ${ids.join(", ")} on the same hostname.`
					: `Track ${ids.join(", ")} still serves an overlapping route that is being moved or disabled; wait until it is released.`,
				{ conflictsWith: ids },
			),
		);
	}

	const held = ex ? await loadHeld(db, ex.id) : [];
	const shortId = ex?.short_id ?? "";
	const name = snippetName(route.hostname, route.mount, shortId);
	const needKeys: Parameters<typeof localPlan>[0] = !c.enabled
		? []
		: delivery.mode === "worker"
			? routePatterns(route.hostname, route.mount, route.suffix).map((p) => ({
					zoneId: route.zoneId,
					kind: "worker_route",
					key: p.pattern,
				}))
			: (["snippet", "snippet_rule"] as const).map((kind) => ({
					zoneId: route.zoneId,
					kind,
					key: name,
				}));
	const remote =
		issues.length === 0 && c.enabled && o.budget
			? await remoteChecks(ctx, c, shortId, held, o.budget, issues, warnings)
			: null;
	const t = urlTemplates(c);
	return {
		config: c,
		validation: {
			ok: issues.length === 0,
			issues,
			warnings,
			pointerKey: pointerKey(storage.prefix, storage.pointerFile),
			rewrite: {
				stable: {
					url: t.stableTemplate,
					key: `${storage.prefix}{current}/{path}`,
				},
				pinned: {
					url: t.pinnedTemplate,
					key: `${storage.prefix}{version}/{path}`,
				},
			},
			bucket,
			hostname: remote?.hostname ?? null,
			capabilities: remote?.capabilities ?? null,
			snippet:
				delivery.mode === "snippet"
					? {
							name,
							expression: (() => {
								try {
									return ruleExpression(
										route.hostname,
										route.mount,
										route.suffix,
									);
								} catch {
									return "";
								}
							})(),
						}
					: null,
			routes:
				delivery.mode === "worker"
					? routePatterns(route.hostname, route.mount, route.suffix).map(
							(p) => p.pattern,
						)
					: null,
			plan: remote?.plan ?? localPlan(needKeys, held),
		},
	};
}

// ---- 03 §6 track endpoints -----------------------------------------------------------------------

export type TrackResult = { track: TrackDto; operation: OperationDto | null };

async function loadRow(ctx: Ctx, id: string): Promise<TrackDbRow> {
	const r = await one<TrackDbRow>(
		ctx.db,
		"SELECT * FROM tracks WHERE id = ?1",
		id,
	);
	if (!r) throw trackNotFound(id);
	return r;
}

const storedConfig = (r: TrackDbRow): TrackConfig => ({
	...(JSON.parse(r.config) as TrackConfig),
	enabled: r.enabled === 1,
});

/** Zones an apply of this track touches: desired, live, and every zone of its registry rows. */
async function zonesOf(
	ctx: Ctx,
	r: TrackDbRow,
	zoneId: string,
): Promise<string[]> {
	const held = await loadHeld(ctx.db, r.id);
	return [
		...new Set([zoneId, r.live_zone_id, ...held.map((h) => h.zoneId)]),
	].filter((z): z is string => z !== null);
}

/** runStep; a busy zone lease leaves the operation running (the intent is saved). */
async function step(ctx: Ctx, opId: string, b?: Budget): Promise<OperationDto> {
	try {
		return toOperationDto(await runStep(ctx, opId, b));
	} catch (e) {
		if (!(e instanceof ApiError) || e.code !== "operation_in_progress") throw e;
		return toOperationDto((await getOperation(ctx.db, opId)) as OperationRow);
	}
}

async function replay(ctx: Ctx, opId: string): Promise<TrackResult> {
	const op = (await getOperation(ctx.db, opId)) as OperationRow;
	return {
		track: await getTrack(ctx, op.trackId),
		operation: toOperationDto(op),
	};
}

const applyInput = (
	revision: number,
	reason: ApplyInput["reason"],
	zones: string[],
	overwriteDrift = false,
): ApplyInput => ({ revision, reason, overwriteDrift, zones });

/** POST /tracks (03 §6.1) → 201 { track, operation }. Nothing is stored for an invalid request. */
export async function createTrack(
	ctx: Ctx,
	input: TrackInput,
	idem?: Idem,
): Promise<TrackResult> {
	if (idem?.replayOperationId) return replay(ctx, idem.replayOperationId);
	const { db, cfg } = ctx;
	const b = new Budget(cfg.stepBudget);
	const { name, id: slug, ...sections } = input;
	const v = await validateTrack(
		ctx,
		{ ...sections, enabled: true },
		{ id: slug, budget: b },
	);
	assertValid(v.validation);
	const c = v.config;
	const identity = cfg.buckets[c.storage.binding].identity;
	const opId = newOperationId();
	for (let attempt = 0; ; attempt++) {
		const shortId = newTrackShortId();
		const id = slug ?? shortId;
		const t = now();
		const actor = actorOf(ctx.id);
		try {
			await batch(db, [
				stmt(
					db,
					`INSERT INTO tracks (id, short_id, name, binding, bucket_identity, storage_prefix, pointer_file, zone_id, hostname, mount, suffix,
					 mode, enabled, config, config_revision, route_status, created_by_type, created_by_id, created_at, updated_at)
					 SELECT ?1, ?7, ?8, ?9, ?2, ?3, ?10, ?11, ?4, ?5, ?6, ?12, 1, ?13, 1, 'pending', ?14, ?15, ?16, ?16
					 WHERE ${STORAGE_GUARD} AND ${ROUTE_GUARD}`,
					...guardParams(id, identity, c),
					shortId,
					name,
					c.storage.binding,
					c.storage.pointerFile,
					c.route.zoneId,
					c.delivery.mode,
					JSON.stringify(c),
					actor.actorType,
					actor.actorId,
					t,
				),
				assertStmt(
					db,
					"state",
					"EXISTS (SELECT 1 FROM tracks WHERE id = ?1 AND short_id = ?2)",
					id,
					shortId,
				),
				operationStmt(
					db,
					{
						id: opId,
						kind: "track_apply",
						target: `route:${id}`,
						trackId: id,
						input: applyInput(1, "create", [c.route.zoneId]),
					},
					ctx,
				),
				historyStmt(db, {
					trackId: id,
					actor,
					action: "track.create",
					outcome: "succeeded",
					newValue: JSON.stringify(c),
					revision: 1,
					operationId: opId,
					requestId: ctx.requestId,
				}),
				...(idem ? [idem.operationStmt(opId)] : []),
			]);
			const operation = await step(ctx, opId, b);
			return { track: await getTrack(ctx, id), operation };
		} catch (e) {
			if (!(e instanceof AssertFailed) && !isUniqueViolation(e, "tracks."))
				throw e;
			assertValid(
				(await validateTrack(ctx, { ...sections, enabled: true }, { id: slug }))
					.validation,
			);
			if (attempt > 0) throw e;
		}
	}
}

const staleRevision = (current: number) =>
	new ApiError(
		"stale_revision",
		"The track was changed since it was loaded. Reload it and apply your change again.",
		{ current: { revision: current } },
	);

/** PATCH /tracks/{t} (03 §6.3). */
export async function patchTrack(
	ctx: Ctx,
	id: string,
	patch: TrackPatch,
	idem?: Idem,
): Promise<TrackResult> {
	if (idem?.replayOperationId) return replay(ctx, idem.replayOperationId);
	const { db, cfg } = ctx;
	const row = await loadRow(ctx, id);
	if (patch.expectedRevision !== row.config_revision)
		throw staleRevision(row.config_revision);
	const stored = storedConfig(row);
	const next = normalized({
		storage: patch.storage ?? stored.storage,
		route: patch.route ?? stored.route,
		delivery: patch.delivery ?? stored.delivery,
		enabled: patch.enabled ?? stored.enabled,
	});
	const configChanged = canon(next) !== canon(stored);
	const name = patch.name ?? row.name;
	const actor = actorOf(ctx.id);
	if (!configChanged && name === row.name)
		return { track: await getTrack(ctx, id), operation: null };

	if (!configChanged) {
		const t = now();
		const track = await getTrack(ctx, id);
		const body: TrackResult = {
			track: { ...track, name, updatedAt: new Date(t).toISOString() },
			operation: null,
		};
		await batch(db, [
			stmt(
				db,
				"UPDATE tracks SET name = ?2, updated_at = ?3 WHERE id = ?1",
				id,
				name,
				t,
			),
			historyStmt(db, {
				trackId: id,
				actor,
				action: "track.update",
				outcome: "succeeded",
				oldValue: row.name,
				newValue: name,
				requestId: ctx.requestId,
				details: { field: "name" },
			}),
			...(idem ? [idem.resultStmt(200, body)] : []),
		]);
		return body;
	}

	const b = new Budget(cfg.stepBudget);
	const v = await validateTrack(ctx, next, { existing: row, budget: b });
	assertValid(v.validation);
	const c = v.config;
	const storageChanged = !sameJson(c.storage, stored.storage);
	const lockedChanged =
		storageChanged || c.delivery.pinnedPaths !== stored.delivery.pinnedPaths;
	const identity = storageChanged
		? cfg.buckets[c.storage.binding].identity
		: row.bucket_identity;
	const zones = await zonesOf(ctx, row, c.route.zoneId);
	const revision = row.config_revision + 1;
	const changed = (["storage", "route", "delivery", "enabled"] as const).filter(
		(k) => !sameJson(stored[k], c[k]),
	);
	const pick = (x: TrackConfig) =>
		JSON.stringify(Object.fromEntries(changed.map((k) => [k, x[k]])));
	const opId = newOperationId();
	try {
		await batch(db, [
			// A concurrent PATCH that committed first makes this one stale.
			assertStmt(
				db,
				"state",
				"EXISTS (SELECT 1 FROM tracks WHERE id = ?1 AND config_revision = ?2)",
				id,
				row.config_revision,
			),
			supersedeStmt(db, `route:${id}`),
			stmt(
				db,
				`UPDATE tracks SET name = ?7, binding = ?8, bucket_identity = ?2, storage_prefix = ?3, pointer_file = ?9, zone_id = ?10,
				 hostname = ?4, mount = ?5, suffix = ?6, mode = ?11, enabled = ?12, config = ?13, config_revision = config_revision + 1,
				 route_status = 'pending', route_error = NULL, updated_at = ?14
				 WHERE id = ?1 AND config_revision = ?15 AND ${STORAGE_GUARD} AND (?12 = 0 OR ${ROUTE_GUARD})
				 AND (?16 = 0 OR NOT ${LOCKED})`,
				...guardParams(id, identity, c),
				name,
				c.storage.binding,
				c.storage.pointerFile,
				c.route.zoneId,
				c.delivery.mode,
				c.enabled ? 1 : 0,
				JSON.stringify(c),
				now(),
				row.config_revision,
				lockedChanged ? 1 : 0,
			),
			assertStmt(
				db,
				"state",
				"EXISTS (SELECT 1 FROM tracks WHERE id = ?1 AND config_revision = ?2)",
				id,
				revision,
			),
			operationStmt(
				db,
				{
					id: opId,
					kind: "track_apply",
					target: `route:${id}`,
					trackId: id,
					input: applyInput(revision, c.enabled ? "update" : "disable", zones),
				},
				ctx,
			),
			historyStmt(db, {
				trackId: id,
				actor,
				action: c.enabled ? "track.update" : "track.disable",
				outcome: "succeeded",
				oldValue: pick(stored),
				newValue: pick(c),
				revision,
				operationId: opId,
				requestId: ctx.requestId,
			}),
			...(idem ? [idem.operationStmt(opId)] : []),
		]);
	} catch (e) {
		if (!(e instanceof AssertFailed) && !isUniqueViolation(e, "tracks."))
			throw e;
		const now2 = await loadRow(ctx, id);
		if (now2.config_revision !== row.config_revision)
			throw staleRevision(now2.config_revision);
		assertValid(
			(await validateTrack(ctx, next, { existing: now2 })).validation,
		);
		throw staleRevision(now2.config_revision);
	}
	const operation = await step(ctx, opId, b);
	return { track: await getTrack(ctx, id), operation };
}

/** POST /tracks/{t}/reconcile (03 §6.5): continues a running apply, else starts one at the current revision. */
export async function reconcileTrack(
	ctx: Ctx,
	id: string,
	o: { overwriteDrift: boolean },
	idem?: Idem,
): Promise<TrackResult> {
	if (idem?.replayOperationId) return replay(ctx, idem.replayOperationId);
	const { db } = ctx;
	const row = await loadRow(ctx, id);
	const running = await getRunningOperation(db, `route:${id}`);
	if (running && !o.overwriteDrift) {
		const operation = await step(ctx, running.id);
		return { track: await getTrack(ctx, id), operation };
	}
	const opId = newOperationId();
	await batch(db, [
		supersedeStmt(db, `route:${id}`),
		operationStmt(
			db,
			{
				id: opId,
				kind: "track_apply",
				target: `route:${id}`,
				trackId: id,
				input: applyInput(
					row.config_revision,
					"reconcile",
					await zonesOf(ctx, row, row.zone_id),
					o.overwriteDrift,
				),
			},
			ctx,
		),
		...(idem ? [idem.operationStmt(opId)] : []),
	]);
	const operation = await step(ctx, opId);
	return { track: await getTrack(ctx, id), operation };
}

/** POST /tracks/{t}/disable (03 §6.4). */
export async function disableTrack(
	ctx: Ctx,
	id: string,
	idem?: Idem,
): Promise<TrackResult> {
	if (idem?.replayOperationId) return replay(ctx, idem.replayOperationId);
	const row = await loadRow(ctx, id);
	return row.enabled === 1
		? patchTrack(
				ctx,
				id,
				{ expectedRevision: row.config_revision, enabled: false },
				idem,
			)
		: reconcileTrack(ctx, id, { overwriteDrift: false }, idem);
}

/** POST /tracks/validate (03 §5.4): never writes; `trackId` names the track being edited. */
export async function validateInput(
	ctx: Ctx,
	input: ValidateInput,
): Promise<TrackValidation> {
	const { trackId, id, name: _name, enabled, ...sections } = input;
	const existing =
		trackId === undefined ? undefined : await loadRow(ctx, trackId);
	return (
		await validateTrack(
			ctx,
			{ ...sections, enabled: enabled ?? true },
			{ id, existing, budget: new Budget(ctx.cfg.stepBudget) },
		)
	).validation;
}
