// Zones, hosts, hostname check and capability detection (design 03 §3). Read-only: nothing is created
// to probe a permission. The hosts list reads ONE DNS page (500 records, CPU bound on Free). Each
// endpoint has its own call budget; selector results are cached in D1.
import type {
	Capability,
	HostDto,
	HostnameCheck,
	ZoneCapabilities,
	ZoneDetailResponse,
	ZoneDto,
	ZonesResponse,
} from "./api/schemas";
import {
	CfApiError,
	type CfDnsRecord,
	type CfFailure,
	type CfRoute,
	type CfZone,
	type CloudflareApi,
	cloudflareApi,
	toApiError,
} from "./cloudflare";
import { now, one, run } from "./db";
import { type Config, type Ctx, isAdminHostname, LIMITS } from "./env";
import { ApiError } from "./errors";
import { Budget, BudgetExhausted } from "./operations";
import { validateHostname } from "./paths";

export const SNIPPET_LIMIT: Record<string, number> = {
	pro: 25,
	business: 50,
	enterprise: 300,
};
export const ROUTE_LIMIT = 1000;

type ErrorInfo = NonNullable<ZonesResponse["error"]>;

const iso = (ms: number) => new Date(ms).toISOString();

/** CfApiError → its ApiError; budget exhaustion → provider_unavailable; anything else is rethrown. */
function asApiError(e: unknown): ApiError {
	if (e instanceof CfApiError) return toApiError(e);
	if (e instanceof ApiError) return e;
	if (e instanceof BudgetExhausted)
		return new ApiError(
			"provider_unavailable",
			"This request reached its Cloudflare call budget before it finished; the result is incomplete.",
			{ reason: "budget" },
			5,
		);
	throw e;
}

function info(e: ApiError): ErrorInfo {
	return {
		code: e.code,
		message: e.message,
		...(e.details && { details: e.details }),
	};
}

/** Failure class of a read, with budget exhaustion counted as transient. */
function failureOf(e: unknown): CfFailure {
	if (e instanceof CfApiError) return e.failure;
	if (e instanceof BudgetExhausted) return "unavailable";
	throw e;
}

async function cached<T>(
	ctx: Ctx,
	key: string,
	refresh: boolean,
	load: () => Promise<{ value: T; cacheable: boolean }>,
): Promise<{ value: T; fetchedAt: number }> {
	if (!refresh) {
		const row = await one<{ value: string; fetched_at: number }>(
			ctx.db,
			"SELECT value, fetched_at FROM inventory_cache WHERE key = ?1",
			key,
		);
		if (row && now() - row.fetched_at < LIMITS.inventoryTtlMs)
			return { value: JSON.parse(row.value) as T, fetchedAt: row.fetched_at };
	}
	const { value, cacheable } = await load();
	const fetchedAt = now();
	if (cacheable)
		await run(
			ctx.db,
			`INSERT INTO inventory_cache (key, value, fetched_at) VALUES (?1, ?2, ?3)
			 ON CONFLICT (key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at`,
			key,
			JSON.stringify(value),
			fetchedAt,
		);
	return { value, fetchedAt };
}

function zoneDto(z: CfZone, cfg: Config): ZoneDto {
	const sameAccount = z.account.id === cfg.accountId;
	const reasons: ZoneDto["reasons"] = [];
	if (z.status !== "active") reasons.push("zone_not_active");
	if (!sameAccount) reasons.push("other_account");
	return {
		id: z.id,
		name: z.name,
		status: z.status,
		account: z.account,
		sameAccount,
		planHint: z.planLegacyId as ZoneDto["planHint"],
		selectable: z.status === "active",
		reasons,
	};
}

const client = (ctx: Ctx) =>
	cloudflareApi(ctx.env, new Budget(ctx.cfg.stepBudget), ctx.log);

export async function listZones(
	ctx: Ctx,
	refresh: boolean,
): Promise<ZonesResponse> {
	const cf = client(ctx);
	const { value, fetchedAt } = await cached(ctx, "zones", refresh, async () => {
		const items: ZoneDto[] = [];
		let error: ErrorInfo | null = null;
		for (let page = 1; ; page++) {
			try {
				const r = await cf.listZones(page);
				items.push(...r.zones.map((z) => zoneDto(z, ctx.cfg)));
				if (page >= r.totalPages) break;
			} catch (e) {
				if (page === 1) throw asApiError(e);
				error = info(asApiError(e));
				break;
			}
		}
		items.sort(
			(a, b) =>
				a.name.localeCompare(b.name) ||
				a.account.name.localeCompare(b.account.name),
		);
		return {
			value: { items, complete: error === null, error },
			cacheable: error === null,
		};
	});
	return { ...value, nextCursor: null, fetchedAt: iso(fetchedAt) };
}

/** Design 03 §3.3 step 3. */
export function mergeHosts(records: CfDnsRecord[]): HostDto[] {
	const byName = new Map<string, CfDnsRecord[]>();
	for (const r of records) {
		if (r.type !== "A" && r.type !== "AAAA" && r.type !== "CNAME") continue;
		const name = r.name.toLowerCase();
		byName.set(name, [...(byName.get(name) ?? []), r]);
	}
	return [...byName]
		.map(([hostname, rs]): HostDto => {
			const proxied = rs.every((r) => r.proxied);
			const proxiable = rs.every((r) => r.proxiable);
			const kind = hostname.startsWith("*.") ? "wildcard" : "exact";
			const status = proxied
				? "ok"
				: proxiable
					? "not_proxied"
					: "not_proxiable";
			return {
				hostname,
				kind,
				types: [
					...new Set(rs.map((r) => r.type as HostDto["types"][0])),
				].sort(),
				proxied,
				proxiable,
				status,
				usable: kind === "exact" && status === "ok",
			};
		})
		.sort((a, b) => (a.hostname < b.hostname ? -1 : 1));
}

export async function listHosts(
	ctx: Ctx,
	zoneId: string,
	o: { refresh: boolean; hostname?: string },
): Promise<ZoneDetailResponse> {
	const cf = client(ctx);
	let zone: CfZone;
	try {
		zone = await cf.getZone(zoneId);
	} catch (e) {
		throw asApiError(e);
	}
	const hosts = await cached<Pick<ZoneDetailResponse, "dns" | "items">>(
		ctx,
		`hosts:${zoneId}`,
		o.refresh,
		async () => {
			try {
				const r = await cf.listDnsRecords(zoneId, { cursor: null });
				const truncated = r.cursor !== null;
				return {
					value: {
						dns: { status: "ok", truncated, error: null },
						items: mergeHosts(r.records),
					},
					cacheable: !truncated,
				};
			} catch (e) {
				const f = failureOf(e);
				if (f === "rate_limited") throw asApiError(e);
				return {
					value: {
						dns: {
							status: f === "permission" ? "permission_missing" : "unavailable",
							truncated: false,
							error: info(asApiError(e)),
						},
						items: [],
					},
					cacheable: false,
				};
			}
		},
	);
	const caps = await cached(ctx, `caps:${zoneId}`, o.refresh, async () => {
		const { caps } = await zoneCapabilities(cf, ctx.cfg, zone);
		return {
			value: caps,
			cacheable:
				caps.worker.status !== "unknown" && caps.snippet.status !== "unknown",
		};
	});
	let check: HostnameCheck | null = null;
	if (o.hostname !== undefined)
		try {
			check = await checkHostname(cf, ctx.cfg, zone, o.hostname);
		} catch (e) {
			if (e instanceof ApiError) throw e;
			failureOf(e);
			check = {
				hostname: o.hostname,
				status: "unknown",
				coveredBy: null,
				message: asApiError(e).message,
			};
		}
	return {
		zone: zoneDto(zone, ctx.cfg),
		capabilities: caps.value,
		...hosts.value,
		nextCursor: null,
		check,
		fetchedAt: iso(Math.min(hosts.fetchedAt, caps.fetchedAt)),
	};
}

const ADDR = new Set(["A", "AAAA", "CNAME"]);

const CHECK_MESSAGE: Record<HostnameCheck["status"], string> = {
	ok: "The hostname has a proxied DNS record.",
	wildcard: "The hostname is covered by a proxied wildcard DNS record.",
	not_proxied:
		"The DNS record is not proxied. Turn on the proxy (orange cloud) for it.",
	not_proxiable:
		"The DNS record cannot be proxied by Cloudflare. Use an A, AAAA or CNAME record that can be proxied.",
	no_record:
		"No A, AAAA or CNAME record covers this hostname. Add a proxied DNS record for it.",
	outside_zone: "The hostname is not inside this zone.",
	reserved:
		"The hostname is the admin hostname or a bucket's public origin and cannot serve a track.",
	unknown: "The DNS records could not be read.",
};

/** Design 03 §3.4: targeted DNS reads, independent of zone size. Throws invalid_route and CfApiError. */
export async function checkHostname(
	api: CloudflareApi,
	cfg: Config,
	zone: CfZone,
	hostname: string,
): Promise<HostnameCheck> {
	const h = validateHostname(hostname);
	const result = (
		status: HostnameCheck["status"],
		coveredBy: string | null = null,
	): HostnameCheck => ({
		hostname: h,
		status,
		coveredBy,
		message: CHECK_MESSAGE[status],
	});
	const decide = (addr: CfDnsRecord[], ok: "ok" | "wildcard", by: string) =>
		result(
			addr.every((r) => r.proxied)
				? ok
				: addr.every((r) => r.proxiable)
					? "not_proxied"
					: "not_proxiable",
			by,
		);

	if (h !== zone.name && !h.endsWith(`.${zone.name}`))
		return result("outside_zone");
	const origins = Object.values(cfg.buckets).map(
		(b) => b.publicOrigin && new URL(b.publicOrigin).hostname,
	);
	if (isAdminHostname(h, cfg.adminHostname) || origins.includes(h))
		return result("reserved");

	const exact = (await api.listDnsRecords(zone.id, { name: h })).records;
	const addr = exact.filter((r) => ADDR.has(r.type));
	if (addr.length > 0) return decide(addr, "ok", h);
	if (exact.length > 0) return result("no_record");

	const labels = h.split(".");
	const depth = zone.name.split(".").length;
	for (let i = 1; labels.length - i >= depth; i++) {
		const name = `*.${labels.slice(i).join(".")}`;
		const w = (await api.listDnsRecords(zone.id, { name })).records.filter(
			(r) => ADDR.has(r.type),
		);
		if (w.length > 0) return decide(w, "wildcard", name);
	}
	return result("no_record");
}

const cap = (
	status: Capability["status"],
	reason: Capability["reason"],
	message: string,
	o: { permission?: string; used?: number; limit?: number | null } = {},
): Capability => ({
	status,
	reason,
	permission: o.permission ?? null,
	write: "checked_at_apply",
	used: o.used ?? null,
	limit: o.limit ?? null,
	message,
});

const TRANSIENT = "Cloudflare API did not answer; retry.";
const rejected = (e: unknown) =>
	e instanceof CfApiError
		? `Cloudflare refused the request (HTTP ${e.status}${e.codes.length ? `, codes ${e.codes.join(", ")}` : ""}).`
		: "Cloudflare refused the request.";

/** Every page of `listSnippets`. */
export async function listAllSnippets(
	api: CloudflareApi,
	zoneId: string,
): Promise<string[]> {
	const names: string[] = [];
	for (let page = 1; ; page++) {
		const r = await api.listSnippets(zoneId, page);
		names.push(...r.names);
		if (page >= r.totalPages) return names;
	}
}

/**
 * Design 03 §3.5: `listRoutes` and every `listSnippets` page; first matching row of each table wins.
 * `only` reads one mode (validateTrack): the other is returned as `unknown` with reason null.
 */
export async function zoneCapabilities(
	api: CloudflareApi,
	cfg: Config,
	zone: CfZone,
	only?: "worker" | "snippet",
): Promise<{
	caps: ZoneCapabilities;
	routes: CfRoute[] | null;
	snippets: string[] | null;
}> {
	let routes: CfRoute[] | null = null;
	let routeErr: unknown = null;
	// A route list is useless where Workers Routes cannot be attached.
	if (
		only !== "snippet" &&
		zone.status === "active" &&
		zone.account.id === cfg.accountId
	)
		try {
			routes = await api.listRoutes(zone.id);
		} catch (e) {
			failureOf(e);
			routeErr = e;
		}
	let snippets: string[] | null = null;
	let snippetErr: unknown = null;
	if (only !== "worker")
		try {
			snippets = await listAllSnippets(api, zone.id);
		} catch (e) {
			failureOf(e);
			snippetErr = e;
		}

	let worker: Capability;
	const rf = routeErr === null ? null : failureOf(routeErr);
	if (zone.status !== "active")
		worker = cap("unavailable", "zone_not_active", "Activate the zone.");
	else if (zone.account.id !== cfg.accountId)
		worker = cap(
			"unavailable",
			"other_account",
			"The Worker is deployed in another account and cannot be attached to this zone. Use Snippet mode, or deploy r-trax in the zone's account.",
		);
	else if (rf === "permission")
		worker = cap(
			"unavailable",
			"permission",
			'Add "Workers Routes: Read" to the API token to use routes you create yourself, or "Edit" to let r-trax create them.',
			{ permission: "Workers Routes Read" },
		);
	else if (rf === "rate_limited" || rf === "unavailable")
		worker = cap("unknown", "transient", TRANSIENT);
	else if (rf !== null || routes === null)
		worker = cap("unknown", "rejected", rejected(routeErr));
	else
		worker = cap(
			"available",
			null,
			routes.length >= ROUTE_LIMIT
				? "Route quota is full: only existing routes can be reused."
				: "Workers Routes are readable. Write permission is checked when a route is created.",
			{ used: routes.length, limit: ROUTE_LIMIT },
		);

	const plan = zone.planLegacyId;
	const sf = snippetErr === null ? null : failureOf(snippetErr);
	const n = snippets?.length ?? 0;
	const L = plan === null ? null : (SNIPPET_LIMIT[plan] ?? null);
	const PLAN =
		"Snippets are not available on this zone's plan. Use Worker mode or upgrade the zone.";
	const available = (limit: number | null) =>
		cap(
			"available",
			null,
			"Snippets are readable. Write permission is checked when the snippet is installed.",
			{ used: n, limit },
		);
	let snippet: Capability;
	if (sf === "rate_limited" || sf === "unavailable")
		snippet = cap("unknown", "transient", TRANSIENT);
	else if (plan === "free")
		snippet =
			sf === null && n > 0 ? available(null) : cap("unavailable", "plan", PLAN);
	else if (sf === "permission")
		snippet =
			plan === null
				? cap(
						"unavailable",
						"permission_or_plan",
						'Cloudflare refused to list Snippets. Either the token lacks "Snippets: Edit" or the zone\'s plan has no Snippets; the plan could not be read.',
						{ permission: "Snippets Write" },
					)
				: cap(
						"unavailable",
						"permission",
						'Add "Snippets: Edit" for this zone to the API token.',
						{ permission: "Snippets Write" },
					);
	else if (sf !== null)
		snippet = cap("unknown", "rejected", rejected(snippetErr));
	else if (L !== null && n >= L)
		snippet = cap(
			"unavailable",
			"quota",
			`The zone already has ${n} of ${L} snippets.`,
			{ used: n, limit: L },
		);
	else snippet = available(L);

	const notChecked = (requested: string) =>
		cap("unknown", null, `Not checked: ${requested} mode was requested.`);
	if (only === "worker") snippet = notChecked("Worker");
	if (only === "snippet") worker = notChecked("Snippet");
	const recommendedMode =
		only === undefined && snippet.status === "available" && L !== null
			? "snippet"
			: only === undefined && worker.status === "available"
				? "worker"
				: null;
	return {
		caps: { worker, snippet, recommendedMode },
		routes,
		snippets,
	};
}
