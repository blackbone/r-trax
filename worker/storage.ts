import { type BucketProfile, type Config, secret } from "./env";
import { ApiError } from "./errors";
import { POINTER_MAX_BYTES } from "./shared/route.js";
import type { ObjectMeta } from "./signer";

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
	signer: "configured" | "no_profile" | "secret_missing";
	publicOrigin: string | null;
	reasons: string[];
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

/** Scans the env for R2 bindings (design 03 §1.1); returns ONLY the safe fields of BucketInfo. */
export function listBuckets(env: Env, cfg: Config): BucketInfo[] {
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
		const signer: BucketInfo["signer"] = !p?.signer
			? "no_profile"
			: secret(env, `R2_SIGNER_${p.signer}_ACCESS_KEY_ID`) &&
					secret(env, `R2_SIGNER_${p.signer}_SECRET_ACCESS_KEY`)
				? "configured"
				: "secret_missing";
		const reasons = [
			...(!p ? ["unmapped"] : []),
			...(!bound ? ["unbound"] : []),
			...(signer === "no_profile" ? ["no_signer_profile"] : []),
			...(signer === "secret_missing" ? ["signer_secret_missing"] : []),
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
			`R2 binding ${binding} cannot be used (${reason}): bind it in wrangler.jsonc and map it in BUCKETS, then deploy again.`,
			{ binding, reason },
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
