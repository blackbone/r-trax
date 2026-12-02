import { type Ctx, LIMITS, secret } from "./env";
import { ApiError } from "./errors";

const BASE = "https://api.cloudflare.com/client/v4";

export type CfFailure =
	| "permission"
	| "not_found"
	| "rate_limited"
	| "unavailable"
	| "rejected";
export type CfAction =
	| "zones.list"
	| "zone.get"
	| "dns.list"
	| "routes.list"
	| "routes.create"
	| "routes.delete"
	| "snippets.list"
	| "snippets.get"
	| "snippets.put"
	| "snippets.delete"
	| "rules.get"
	| "rules.put"
	| "worker.settings";

export class CfApiError extends Error {
	readonly failure: CfFailure;
	/** 0 = no HTTP response. */
	readonly status: number;
	readonly codes: number[];
	readonly retryAfterSeconds: number | null;
	readonly action: CfAction;
	readonly zoneId: string | null;
	/** The method is not GET. */
	readonly write: boolean;
	constructor(
		f: {
			failure: CfFailure;
			status: number;
			codes?: number[];
			retryAfterSeconds?: number | null;
		},
		call: { action: CfAction; zoneId: string | null; write: boolean },
	) {
		super(`Cloudflare ${call.action}: ${f.failure} (HTTP ${f.status})`);
		this.name = "CfApiError";
		this.failure = f.failure;
		this.status = f.status;
		this.codes = f.codes ?? [];
		this.retryAfterSeconds = f.retryAfterSeconds ?? null;
		this.action = call.action;
		this.zoneId = call.zoneId;
		this.write = call.write;
	}
}

/** Token permission each action needs (03 §2.2). */
export const PERMISSION: Record<CfAction, string> = {
	"zones.list": "Zone Read",
	"zone.get": "Zone Read",
	"dns.list": "DNS Read",
	"routes.list": "Workers Routes Read",
	"routes.create": "Workers Routes Write",
	"routes.delete": "Workers Routes Write",
	"snippets.list": "Snippets Read",
	"snippets.get": "Snippets Read",
	"rules.get": "Snippets Read",
	"snippets.put": "Snippets Write",
	"snippets.delete": "Snippets Write",
	"rules.put": "Snippets Write",
	"worker.settings": "Workers Scripts Read",
};

const ZONE_SCOPED_READS = new Set<CfAction>([
	"zone.get",
	"dns.list",
	"routes.list",
	"snippets.list",
	"rules.get",
]);

export function toApiError(e: CfApiError): ApiError {
	const cf = { cfStatus: e.status, cfCodes: e.codes };
	switch (e.failure) {
		case "permission":
			return new ApiError(
				"cloudflare_permission_missing",
				`The Cloudflare API token lacks the "${PERMISSION[e.action]}" permission${e.zoneId ? ` for zone ${e.zoneId}` : ""}.`,
				{ permission: PERMISSION[e.action], zoneId: e.zoneId, ...cf },
			);
		case "rate_limited":
			return new ApiError(
				"rate_limited",
				"The Cloudflare API rate limit was reached; try again later.",
				undefined,
				e.retryAfterSeconds ?? 60,
			);
		case "unavailable":
			return new ApiError(
				"provider_unavailable",
				"The Cloudflare API is not reachable right now; try again.",
				{ cfStatus: e.status },
				5,
			);
		case "not_found":
			if (ZONE_SCOPED_READS.has(e.action))
				return new ApiError(
					"zone_not_found",
					`Zone ${e.zoneId} was not found or is not visible to the API token.`,
					{ zoneId: e.zoneId },
				);
	}
	return new ApiError(
		"provider_rejected",
		`The Cloudflare API refused ${e.action}.`,
		{ zoneId: e.zoneId, ...cf },
	);
}

export type CfZone = {
	id: string;
	name: string;
	status: string;
	account: { id: string; name: string };
	planLegacyId: string | null;
};
export type CfDnsRecord = {
	id: string;
	type: string;
	name: string;
	proxied: boolean;
	proxiable: boolean;
};
export type CfRoute = { id: string; pattern: string; script: string | null };
export type CfSnippetRule = {
	id?: string;
	snippet_name: string;
	expression: string;
	description: string;
	enabled: boolean;
	last_updated?: string;
};
/** An R2 binding of a Worker as its settings list it. */
export type CfR2Binding = {
	name: string;
	bucket_name: string;
	jurisdiction: string | null;
};
export type CfSnippetPackage = {
	mainModule: string;
	files: Record<string, string>;
};

export interface CloudflareApi {
	/** per_page 50 */
	listZones(page: number): Promise<{ zones: CfZone[]; totalPages: number }>;
	getZone(zoneId: string): Promise<CfZone>;
	/** Name form = `name.exact`, one page; all record types are returned, callers filter. */
	listDnsRecords(
		zoneId: string,
		q: { cursor: string | null } | { name: string },
	): Promise<{ records: CfDnsRecord[]; cursor: string | null }>;
	listRoutes(zoneId: string): Promise<CfRoute[]>;
	createRoute(
		zoneId: string,
		pattern: string,
		script: string,
	): Promise<CfRoute>;
	/** 404 resolves (already gone). */
	deleteRoute(zoneId: string, routeId: string): Promise<void>;
	listSnippets(
		zoneId: string,
		page: number,
	): Promise<{ names: string[]; totalPages: number }>;
	/** 404 → null. */
	getSnippet(zoneId: string, name: string): Promise<CfSnippetPackage | null>;
	putSnippet(
		zoneId: string,
		name: string,
		pkg: CfSnippetPackage,
	): Promise<void>;
	/** 404 resolves. */
	deleteSnippet(zoneId: string, name: string): Promise<void>;
	/** Ordered. */
	getSnippetRules(zoneId: string): Promise<CfSnippetRule[]>;
	/** Full replace; sends expression, snippet_name, description, enabled only; an empty list is sent as DELETE. */
	putSnippetRules(
		zoneId: string,
		rules: CfSnippetRule[],
	): Promise<CfSnippetRule[]>;
	/** The R2 bindings of a Worker script (its other bindings are dropped). */
	getWorkerR2Bindings(
		accountId: string,
		scriptName: string,
	): Promise<CfR2Binding[]>;
}

type Req = {
	method: "GET" | "POST" | "PUT" | "DELETE";
	action: CfAction;
	zoneId: string | null;
	/** Path template for the log line, e.g. "/zones/:zone/workers/routes". */
	template: string;
	path: string;
	body?: unknown;
	/** 404 is a result, not a failure. */
	allow404?: boolean;
	/** Return the 2xx response unread (non-envelope bodies). */
	raw?: boolean;
};

type Envelope = {
	success?: unknown;
	errors?: { code?: unknown }[];
	result?: unknown;
	result_info?: Record<string, unknown> | null;
};

const PLANS = new Set(["free", "pro", "business", "enterprise"]);
const isObj = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const seg = encodeURIComponent;

/** Throws setup_incomplete without CF_API_TOKEN. */
export function cloudflareApi(
	env: Env,
	budget: { take(n?: number): void },
	log: Ctx["log"],
): CloudflareApi {
	const token = secret(env, "CF_API_TOKEN");
	if (token === undefined)
		throw new ApiError(
			"setup_incomplete",
			"The Worker secret CF_API_TOKEN is not set.",
			{ missing: ["CF_API_TOKEN"] },
		);

	async function request(r: Req): Promise<Response | Envelope | null> {
		budget.take();
		const call = {
			action: r.action,
			zoneId: r.zoneId,
			write: r.method !== "GET",
		};
		const started = Date.now();
		let status = 0;
		let codes: number[] = [];
		const done = (failure?: CfFailure) =>
			log(failure ? "warn" : "info", "cf.call", {
				method: r.method,
				path: r.template,
				status,
				cfCodes: codes.join(",") || undefined,
				failure,
				durationMs: Date.now() - started,
			});
		const fail = (failure: CfFailure, retryAfterSeconds?: number) => {
			done(failure);
			return new CfApiError(
				{ failure, status, codes, retryAfterSeconds },
				call,
			);
		};

		const headers: Record<string, string> = {
			authorization: `Bearer ${token}`,
		};
		let body: BodyInit | undefined;
		if (r.body instanceof FormData) body = r.body;
		else if (r.body !== undefined) {
			body = JSON.stringify(r.body);
			headers["content-type"] = "application/json";
		}
		let res: Response;
		try {
			res = await fetch(BASE + r.path, {
				method: r.method,
				headers,
				body,
				signal: AbortSignal.timeout(LIMITS.cfTimeoutMs),
			});
		} catch {
			throw fail("unavailable");
		}
		status = res.status;
		if (status === 429) {
			const n = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
			throw fail("rate_limited", Math.min(600, Math.max(1, n || 60)));
		}
		if (r.raw && res.ok) {
			done();
			return res;
		}
		if (r.allow404 && status === 404) {
			done();
			return null;
		}
		let envelope: Envelope | null = null;
		try {
			const parsed: unknown = JSON.parse(await res.text());
			if (isObj(parsed)) envelope = parsed;
		} catch {
			// Not JSON: classified by status below; a 2xx without an envelope is rejected.
		}
		if (Array.isArray(envelope?.errors))
			codes = envelope.errors
				.map((e) => e?.code)
				.filter((c): c is number => typeof c === "number");
		if (status >= 500) throw fail("unavailable");
		if (status === 401 || status === 403) throw fail("permission");
		if (status === 404) throw fail("not_found");
		if (status >= 400 || envelope?.success !== true) throw fail("rejected");
		done();
		return envelope;
	}

	/** Runs a request and maps its envelope; a mapper returning undefined means "unexpected shape". */
	async function json<T>(
		r: Req,
		map: (result: unknown, info: Record<string, unknown>) => T | undefined,
	): Promise<T> {
		const envelope = (await request(r)) as Envelope | null;
		if (envelope === null) return undefined as T;
		const info = envelope.result_info;
		const out = map(envelope.result, isObj(info) ? info : {});
		if (out === undefined)
			throw new CfApiError(
				{ failure: "rejected", status: 200 },
				{ action: r.action, zoneId: r.zoneId, write: r.method !== "GET" },
			);
		return out;
	}

	const list = <T>(v: unknown, f: (x: unknown) => T | undefined) => {
		if (!Array.isArray(v)) return undefined;
		const out = v.map(f);
		return out.every((x) => x !== undefined) ? (out as T[]) : undefined;
	};
	const zone = (z: unknown): CfZone | undefined => {
		if (!isObj(z) || !str(z.id) || !str(z.name)) return undefined;
		const account = isObj(z.account) ? z.account : {};
		const legacy = isObj(z.plan) ? z.plan.legacy_id : undefined;
		const plan = str(legacy) ? legacy.toLowerCase() : null;
		return {
			id: z.id,
			name: z.name,
			status: str(z.status) ? z.status : "",
			account: {
				id: str(account.id) ? account.id : "",
				name: str(account.name) ? account.name : "",
			},
			planLegacyId: plan !== null && PLANS.has(plan) ? plan : null,
		};
	};
	const dns = (d: unknown): CfDnsRecord | undefined =>
		isObj(d) && str(d.id) && str(d.type) && str(d.name)
			? {
					id: d.id,
					type: d.type,
					name: d.name,
					proxied: d.proxied === true,
					proxiable: d.proxiable === true,
				}
			: undefined;
	const route = (x: unknown): CfRoute | undefined =>
		isObj(x) && str(x.id) && str(x.pattern)
			? {
					id: x.id,
					pattern: x.pattern,
					script: str(x.script) ? x.script : null,
				}
			: undefined;
	const rule = (x: unknown): CfSnippetRule | undefined =>
		isObj(x) && str(x.snippet_name) && str(x.expression)
			? {
					...(str(x.id) && { id: x.id }),
					snippet_name: x.snippet_name,
					expression: x.expression,
					description: str(x.description) ? x.description : "",
					enabled: x.enabled === true,
					...(str(x.last_updated) && { last_updated: x.last_updated }),
				}
			: undefined;
	const pages = (info: Record<string, unknown>) =>
		typeof info.total_pages === "number" ? info.total_pages : 1;
	const z = (zoneId: string) => `/zones/${seg(zoneId)}`;
	const RULES = "/zones/:zone/snippets/snippet_rules";

	return {
		listZones: (page) =>
			json(
				{
					method: "GET",
					action: "zones.list",
					zoneId: null,
					template: "/zones",
					path: `/zones?page=${page}&per_page=50&order=name&direction=asc`,
				},
				(res, info) => {
					const zones = list(res, zone);
					return zones && { zones, totalPages: pages(info) };
				},
			),

		getZone: (zoneId) =>
			json(
				{
					method: "GET",
					action: "zone.get",
					zoneId,
					template: "/zones/:zone",
					path: z(zoneId),
				},
				zone,
			),

		listDnsRecords: (zoneId, q) =>
			json(
				{
					method: "GET",
					action: "dns.list",
					zoneId,
					template: "/zones/:zone/dns_records",
					path: `${z(zoneId)}/dns_records?${
						"name" in q
							? `name.exact=${seg(q.name)}&per_page=100`
							: `per_page=500&cursor=${seg(q.cursor ?? "")}`
					}`,
				},
				(res, info) => {
					const records = list(res, dns);
					const next =
						"cursor" in q && str(info.cursor) && info.cursor !== ""
							? info.cursor
							: null;
					return records && { records, cursor: next };
				},
			),

		listRoutes: (zoneId) =>
			json(
				{
					method: "GET",
					action: "routes.list",
					zoneId,
					template: "/zones/:zone/workers/routes",
					path: `${z(zoneId)}/workers/routes`,
				},
				(res) => list(res, route),
			),

		createRoute: (zoneId, pattern, script) =>
			json(
				{
					method: "POST",
					action: "routes.create",
					zoneId,
					template: "/zones/:zone/workers/routes",
					path: `${z(zoneId)}/workers/routes`,
					body: { pattern, script },
				},
				route,
			),

		deleteRoute: (zoneId, routeId) =>
			json(
				{
					method: "DELETE",
					action: "routes.delete",
					zoneId,
					template: "/zones/:zone/workers/routes/:route",
					path: `${z(zoneId)}/workers/routes/${seg(routeId)}`,
					allow404: true,
				},
				() => null,
			).then(() => undefined),

		listSnippets: (zoneId, page) =>
			json(
				{
					method: "GET",
					action: "snippets.list",
					zoneId,
					template: "/zones/:zone/snippets",
					path: `${z(zoneId)}/snippets?page=${page}`,
				},
				(res, info) => {
					const names = list(res ?? [], (s) =>
						isObj(s) && str(s.snippet_name) ? s.snippet_name : undefined,
					);
					return names && { names, totalPages: pages(info) };
				},
			),

		async getSnippet(zoneId, name) {
			const r: Req = {
				method: "GET",
				action: "snippets.get",
				zoneId,
				template: "/zones/:zone/snippets/:name/content",
				path: `${z(zoneId)}/snippets/${seg(name)}/content`,
				allow404: true,
				raw: true,
			};
			const res = (await request(r)) as Response | null;
			if (res === null) return null;
			const files: Record<string, string> = {};
			const mainModule = res.headers.get("cf-entrypoint");
			try {
				for (const v of (await res.formData()).values())
					if (typeof v !== "string") files[v.name] = await v.text();
			} catch {
				// Not multipart: rejected below.
			}
			if (!mainModule || !(mainModule in files))
				throw new CfApiError(
					{ failure: "rejected", status: res.status },
					{ action: r.action, zoneId, write: false },
				);
			return { mainModule, files };
		},

		putSnippet(zoneId, name, pkg) {
			const form = new FormData();
			for (const [fileName, text] of Object.entries(pkg.files))
				form.append(
					"files",
					new File([text], fileName, { type: "application/javascript" }),
				);
			form.append("metadata", JSON.stringify({ main_module: pkg.mainModule }));
			return json(
				{
					method: "PUT",
					action: "snippets.put",
					zoneId,
					template: "/zones/:zone/snippets/:name",
					path: `${z(zoneId)}/snippets/${seg(name)}`,
					body: form,
				},
				() => null,
			).then(() => undefined);
		},

		deleteSnippet: (zoneId, name) =>
			json(
				{
					method: "DELETE",
					action: "snippets.delete",
					zoneId,
					template: "/zones/:zone/snippets/:name",
					path: `${z(zoneId)}/snippets/${seg(name)}`,
					allow404: true,
				},
				() => null,
			).then(() => undefined),

		getSnippetRules: (zoneId) =>
			json(
				{
					method: "GET",
					action: "rules.get",
					zoneId,
					template: RULES,
					path: `${z(zoneId)}/snippets/snippet_rules`,
				},
				(res) => list(res ?? [], rule),
			),

		putSnippetRules: (zoneId, rules) =>
			json(
				{
					// "Remove all rules" is documented as DELETE; an empty PUT is unverified.
					method: rules.length === 0 ? "DELETE" : "PUT",
					action: "rules.put",
					zoneId,
					template: RULES,
					path: `${z(zoneId)}/snippets/snippet_rules`,
					...(rules.length > 0 && {
						body: {
							rules: rules.map((x) => ({
								expression: x.expression,
								snippet_name: x.snippet_name,
								description: x.description,
								enabled: x.enabled,
							})),
						},
					}),
				},
				(res) => (rules.length === 0 ? [] : list(res ?? [], rule)),
			),

		getWorkerR2Bindings: (accountId, scriptName) =>
			json(
				{
					method: "GET",
					action: "worker.settings",
					zoneId: null,
					template: "/accounts/:account/workers/scripts/:script/settings",
					path: `/accounts/${seg(accountId)}/workers/scripts/${seg(scriptName)}/settings`,
				},
				(res) =>
					isObj(res) && Array.isArray(res.bindings)
						? res.bindings.flatMap((b: unknown) =>
								isObj(b) &&
								b.type === "r2_bucket" &&
								str(b.name) &&
								str(b.bucket_name)
									? [
											{
												name: b.name,
												bucket_name: b.bucket_name,
												jurisdiction: str(b.jurisdiction)
													? b.jurisdiction
													: null,
											},
										]
									: [],
							)
						: undefined,
			),
	};
}

export type TokenCheck =
	| { status: "missing" | "rejected" }
	| { status: "ok"; id: string };

const TOKEN_FAILURE_TTL_MS = 60_000;
/** Per isolate, by token value: a new secret value means a new Worker version, so success is kept. */
const tokenChecks = new Map<
	string,
	{ until: number; result: Promise<TokenCheck> }
>();

/**
 * Is the secret `name` set and active? Asks Cloudflare's token verify endpoint with the token itself:
 * the account endpoint first for a `cfat_` token, else the user endpoint; the other one on a 4xx.
 * Success is cached for the isolate, failure for a minute. Never throws.
 */
export function verifyToken(
	env: Env,
	name: "CF_API_TOKEN" | "CF_R2_TOKEN",
	accountId: string,
	log: Ctx["log"],
): Promise<TokenCheck> {
	const token = secret(env, name);
	if (token === undefined) return Promise.resolve({ status: "missing" });
	let hit = tokenChecks.get(token);
	if (!hit || hit.until < Date.now()) {
		const entry = {
			until: Number.POSITIVE_INFINITY,
			result: checkToken(token, accountId, log),
		};
		entry.result.then((r) => {
			if (r.status !== "ok") entry.until = Date.now() + TOKEN_FAILURE_TTL_MS;
		});
		tokenChecks.set(token, entry);
		hit = entry;
	}
	return hit.result;
}

async function checkToken(
	token: string,
	accountId: string,
	log: Ctx["log"],
): Promise<TokenCheck> {
	const ends = [
		{ path: "/user/tokens/verify", template: "/user/tokens/verify" },
		...(accountId
			? [
					{
						path: `/accounts/${seg(accountId)}/tokens/verify`,
						template: "/accounts/:account/tokens/verify",
					},
				]
			: []),
	];
	if (token.startsWith("cfat_")) ends.reverse();
	for (const { path, template } of ends) {
		const started = Date.now();
		let status = 0;
		let result: unknown;
		try {
			const res = await fetch(BASE + path, {
				headers: { authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(LIMITS.cfTimeoutMs),
			});
			status = res.status;
			const body: unknown = await res.json().catch(() => null);
			if (isObj(body)) result = body.result;
		} catch {
			// No answer: status stays 0, rejected below.
		}
		log(status === 200 ? "info" : "warn", "cf.call", {
			method: "GET",
			path: template,
			status,
			durationMs: Date.now() - started,
		});
		if (status >= 400 && status < 500) continue;
		return status === 200 &&
			isObj(result) &&
			result.status === "active" &&
			str(result.id)
			? { status: "ok", id: result.id }
			: { status: "rejected" };
	}
	return { status: "rejected" };
}
