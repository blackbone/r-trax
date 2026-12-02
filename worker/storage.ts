import {
	CfApiError,
	type CfR2Binding,
	cloudflareApi,
	verifyToken,
} from "./cloudflare";
import {
	type BucketEntry,
	type BucketProfile,
	bucketProfile,
	type Config,
	type Ctx,
	LIMITS,
	secret,
} from "./env";
import { ApiError } from "./errors";
import { Budget } from "./operations";
import { POINTER_MAX_BYTES } from "./shared/route.js";
import { getSigner, type ObjectMeta, type UploadAccess } from "./signer";

export function isR2Bucket(v: unknown): v is R2Bucket {
	const b = v as Record<string, unknown> | null;
	return (
		typeof b === "object" &&
		b !== null &&
		[
			"head",
			"get",
			"put",
			"list",
			"createMultipartUpload",
			"resumeMultipartUpload",
		].every((m) => typeof b[m] === "function") &&
		// Service bindings and RPC stubs answer every property with a function; R2 has no fetch().
		typeof b.fetch !== "function"
	);
}

export type BucketInfo = {
	binding: string;
	bucket: string | null;
	jurisdiction: string | null;
	/** unbound: BUCKETS entry without a binding in env. */
	status: "ok" | "unmapped" | "unbound";
	/** From CF_R2_TOKEN: set and accepted, not set, or not accepted by Cloudflare. */
	signer: "configured" | "missing" | "rejected";
	publicOrigin: string | null;
	reasons: string[];
	/** Only from withUploadAccess, for ok buckets with a configured signer. */
	uploadAccess?: UploadAccess;
};

function r2Bindings(env: Env): string[] {
	const e = env as unknown as Record<string, unknown>;
	return Object.keys(e).filter((k) => {
		try {
			return isR2Bucket(e[k]);
		} catch {
			return false;
		}
	});
}

const JURISDICTIONS = new Set(["eu", "fedramp", "us"]);
const FAILURE_TTL_MS = 60_000;
/** Per isolate: bindings change only with a new Worker version, which starts new isolates. */
const discovered = new WeakMap<
	object,
	{ until: number; result: Promise<CfR2Binding[] | string> }
>();

async function workerR2Bindings(
	env: Env,
	cfg: Config,
	log: Ctx["log"],
): Promise<CfR2Binding[] | string> {
	try {
		return await cloudflareApi(env, new Budget(1), log).getWorkerR2Bindings(
			cfg.accountId,
			cfg.workerName,
		);
	} catch (e) {
		if (!(e instanceof CfApiError)) return "cloudflare_unavailable";
		return e.failure === "permission"
			? "token_permission_missing"
			: e.failure === "not_found"
				? "worker_not_found"
				: "cloudflare_unavailable";
	}
}

/**
 * Completes cfg.buckets for R2 bindings whose BUCKETS entry names no bucket, from the Worker's own
 * settings in the Cloudflare API. Calls the API only when such a binding exists; never throws.
 */
export async function withDiscoveredBuckets(
	env: Env,
	cfg: Config,
	log: Ctx["log"],
): Promise<Config> {
	const missing = r2Bindings(env).filter((b) => !cfg.buckets[b]);
	if (missing.length === 0) return cfg;
	if (!secret(env, "CF_API_TOKEN"))
		return { ...cfg, discoveryFailure: "no_api_token" };
	if (!cfg.accountId) return { ...cfg, discoveryFailure: "no_account_id" };
	let hit = discovered.get(env);
	if (!hit || hit.until < Date.now()) {
		const entry = {
			until: Number.POSITIVE_INFINITY,
			result: workerR2Bindings(env, cfg, log),
		};
		entry.result.then((r) => {
			if (typeof r === "string") entry.until = Date.now() + FAILURE_TTL_MS;
		});
		discovered.set(env, entry);
		hit = entry;
	}
	const result = await hit.result;
	if (typeof result === "string") return { ...cfg, discoveryFailure: result };
	const buckets = { ...cfg.buckets };
	for (const binding of missing) {
		const b = result.find((r) => r.name === binding);
		const entry: BucketEntry = cfg.bucketEntries[binding] ?? {};
		const j = b?.jurisdiction ?? "default";
		// A jurisdiction r-trax has no S3 endpoint for (fedramp-high) leaves the binding unmapped.
		if (!b || (j !== "default" && !JURISDICTIONS.has(j) && !entry.jurisdiction))
			continue;
		buckets[binding] = bucketProfile(
			binding,
			entry,
			b.bucket_name,
			cfg.accountId,
			j === "default" ? undefined : (j as BucketEntry["jurisdiction"]),
		);
	}
	return { ...cfg, buckets };
}

/** Scans the env for R2 bindings (design 03 §1.1); returns ONLY the safe fields of BucketInfo. */
export async function listBuckets(
	ctx: Pick<Ctx, "env" | "cfg" | "log">,
): Promise<BucketInfo[]> {
	const { env, cfg } = ctx;
	const r2 = (await verifyToken(env, "CF_R2_TOKEN", cfg.accountId, ctx.log))
		.status;
	const signer = r2 === "ok" ? "configured" : r2;
	const found = r2Bindings(env);
	const names = [...new Set([...found, ...Object.keys(cfg.buckets)])].sort();
	const okIdentity = new Map<string, string[]>();
	for (const b of names)
		if (found.includes(b) && cfg.buckets[b]) {
			const id = cfg.buckets[b].identity;
			okIdentity.set(id, [...(okIdentity.get(id) ?? []), b]);
		}
	return names.map((binding): BucketInfo => {
		const p = cfg.buckets[binding];
		const bound = found.includes(binding);
		const reasons = [
			...(!p ? ["unmapped"] : []),
			...(!p && bound && cfg.discoveryFailure ? [cfg.discoveryFailure] : []),
			...(!bound ? ["unbound"] : []),
			...(signer === "missing" ? ["r2_token_missing"] : []),
			...(signer === "rejected" ? ["r2_token_rejected"] : []),
			...(!p?.publicOrigin ? ["no_public_origin"] : []),
			...(p && bound
				? (okIdentity.get(p.identity) ?? [])
						.filter((o) => o !== binding)
						.map((o) => `alias_of:${o}`)
				: []),
		];
		return {
			binding,
			bucket: p?.bucket ?? null,
			jurisdiction: p?.jurisdiction ?? null,
			status: !p ? "unmapped" : bound ? "ok" : "unbound",
			signer,
			publicOrigin: p?.publicOrigin ?? null,
			reasons,
		};
	});
}

/** Per isolate, per binding: the last upload-key check (design: at most one S3 call per TTL). */
const accessChecks = new WeakMap<
	object,
	Map<string, { until: number; result: Promise<UploadAccess> }>
>();

/**
 * Adds uploadAccess to ok buckets with a configured signer: one S3 ListObjectsV2 per bucket,
 * cached LIMITS.inventoryTtlMs per isolate; `refresh` bypasses the cache. Only for the Setup page.
 */
export async function withUploadAccess(
	ctx: Pick<Ctx, "env" | "cfg" | "log">,
	items: BucketInfo[],
	refresh: boolean,
): Promise<BucketInfo[]> {
	const checks = accessChecks.get(ctx.env) ?? new Map();
	accessChecks.set(ctx.env, checks);
	return Promise.all(
		items.map(async (b) => {
			if (b.status !== "ok" || b.signer !== "configured") return b;
			let hit = checks.get(b.binding);
			if (refresh || !hit || hit.until < Date.now()) {
				hit = {
					until: Date.now() + LIMITS.inventoryTtlMs,
					result: getSigner(ctx, ctx.cfg.buckets[b.binding]).then((s) =>
						s.uploadAccess(),
					),
				};
				checks.set(b.binding, hit);
			}
			return { ...b, uploadAccess: await hit.result };
		}),
	);
}

/** The bucket_unavailable message for a binding's status (also used by track validation). */
export function bucketUnavailable(binding: string, reason: string): string {
	return reason === "unmapped"
		? `R2 binding ${binding} cannot be used: r-trax could not learn its bucket name. Give the API token the "Workers Scripts Read" permission (see the Setup page), or name the bucket in BUCKETS and deploy again.`
		: `R2 binding ${binding} cannot be used (${reason}): bind it to the Worker in wrangler.jsonc or the dashboard, then deploy again.`;
}

/** Throws 422 bucket_unavailable with details { binding, reason: not_found | unbound | unmapped }. */
export function getBucket(
	env: Env,
	cfg: Config,
	binding: string,
): { bucket: R2Bucket; profile: BucketProfile } {
	const v = Object.hasOwn(env, binding)
		? (env as unknown as Record<string, unknown>)[binding]
		: undefined;
	const profile = cfg.buckets[binding];
	const reason = !isR2Bucket(v)
		? profile
			? "unbound"
			: "not_found"
		: !profile
			? "unmapped"
			: null;
	if (reason !== null)
		throw new ApiError(
			"bucket_unavailable",
			bucketUnavailable(binding, reason),
			{
				binding,
				reason,
			},
		);
	return { bucket: v as R2Bucket, profile };
}

/** Design 03 §1.3: does the track's binding still map to the physical bucket it recorded? */
export function storageStatus(
	track: { binding: string; bucket_identity: string },
	cfg: Config,
	env: Env,
): "ok" | "unbound" | "unmapped" | "mismatch" {
	const profile = cfg.buckets[track.binding];
	if (!profile) return "unmapped";
	const v = Object.hasOwn(env, track.binding)
		? (env as unknown as Record<string, unknown>)[track.binding]
		: undefined;
	if (!isR2Bucket(v)) return "unbound";
	return profile.identity === track.bucket_identity ? "ok" : "mismatch";
}

export type PointerObject = {
	raw: string;
	etag: string;
	operationId: string | null;
	uploadedAt: number;
};

/**
 * The pointer object, or null when it does not exist. No caching. An object larger than
 * POINTER_MAX_BYTES is not read: its `raw` is "" (never a valid id).
 */
export async function readPointer(
	b: R2Bucket,
	key: string,
): Promise<PointerObject | null> {
	const obj = await b.get(key);
	if (obj === null) return null;
	const oversized = obj.size > POINTER_MAX_BYTES;
	if (oversized) await obj.body.cancel();
	return {
		raw: oversized ? "" : await obj.text(),
		etag: obj.etag,
		operationId: obj.customMetadata?.operationId ?? null,
		uploadedAt: obj.uploaded.getTime(),
	};
}

/**
 * Conditional pointer write: expectedEtag null ⇒ create-only (If-None-Match: *), else If-Match.
 * Body = the version id, text/plain, customMetadata.operationId. null ⇒ precondition failed.
 */
export async function writePointer(
	b: R2Bucket,
	key: string,
	version: string,
	expectedEtag: string | null,
	operationId: string,
): Promise<{ etag: string } | null> {
	const o = await b.put(key, version, {
		onlyIf:
			expectedEtag === null
				? new Headers({ "If-None-Match": "*" })
				: { etagMatches: expectedEtag },
		httpMetadata: { contentType: "text/plain" },
		customMetadata: { operationId },
	});
	return o && { etag: o.etag };
}

export async function headObject(
	b: R2Bucket,
	key: string,
): Promise<{ size: number; etag: string } | null> {
	const o = await b.head(key);
	return o && { size: o.size, etag: o.etag };
}

/** One R2 list call with `startAfter` (full key, exclusive); no R2 cursor is ever stored or passed on. */
export async function listPage(
	b: R2Bucket,
	prefix: string,
	startAfter: string | null,
	limit: number,
): Promise<{ objects: { key: string; size: number }[]; truncated: boolean }> {
	const r = await b.list({
		prefix,
		limit,
		...(startAfter !== null && { startAfter }),
	});
	return {
		objects: r.objects.map((o) => ({ key: o.key, size: o.size })),
		truncated: r.truncated,
	};
}

/** Opens a multipart session through the binding; returns the R2 uploadId (never logged or returned). */
export async function createMultipart(
	b: R2Bucket,
	key: string,
	meta: ObjectMeta,
): Promise<string> {
	const { contentType, ...rest } = meta;
	const u = await b.createMultipartUpload(key, {
		httpMetadata: { contentType, ...rest },
	});
	return u.uploadId;
}

/** A missing upload is not an error. */
export async function abortMultipart(
	b: R2Bucket,
	key: string,
	uploadId: string,
): Promise<void> {
	try {
		await b.resumeMultipartUpload(key, uploadId).abort();
	} catch {}
}
