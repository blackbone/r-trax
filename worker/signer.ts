import { AwsClient, AwsV4Signer } from "aws4fetch";
import { type BucketProfile, secret } from "./env";
import { ApiError } from "./errors";
import { encodeKey } from "./shared/route.js";

export type ObjectMeta = {
	contentType: string;
	cacheControl?: string;
	contentEncoding?: string;
	contentDisposition?: string;
	contentLanguage?: string;
};
export type SignedRequest = {
	method: "PUT";
	url: string;
	headers: Record<string, string>;
	/** epoch ms */
	expiresAt: number;
};
export type PartInfo = { partNumber: number; size: number; etag: string };
/** Can the upload key reach the bucket: 200 / 403 / anything else to ListObjectsV2. */
export type UploadAccess = "reachable" | "not_in_token" | "unknown";

export interface UploadSigner {
	/**
	 * Presigned PUT for exactly one key. Signed headers: host, if-none-match (*), content-type,
	 * content-length (= size) and every provided meta header; all are returned in `headers`.
	 * `at` (epoch ms, whole seconds) is the signing time shared by all URLs of one request.
	 */
	signPut(
		key: string,
		meta: ObjectMeta,
		size: number,
		ttlSeconds: number,
		at?: number,
	): Promise<SignedRequest>;
	/** Presigned UploadPart (PUT ?partNumber=&uploadId=) with a signed content-length (= partBytes). */
	signPart(
		key: string,
		uploadId: string,
		partNumber: number,
		partBytes: number,
		ttlSeconds: number,
		at?: number,
	): Promise<SignedRequest>;
	/** Server-side, header-signed S3 ListParts, one call with max-parts=1000 (a file has at most LIMITS.maxParts parts). */
	listParts(
		key: string,
		uploadId: string,
	): Promise<PartInfo[] | "no_such_upload">;
	/** Server-side S3 CompleteMultipartUpload with If-None-Match: * (the binding's complete() cannot carry a condition). */
	completeMultipart(
		key: string,
		uploadId: string,
		parts: PartInfo[],
	): Promise<"completed" | "exists" | "no_such_upload" | "invalid_parts">;
	/** Server-side, header-signed S3 ListObjectsV2 with max-keys=1; never throws. */
	uploadAccess(): Promise<UploadAccess>;
}

/** Derived signing keys, one map per isolate: the four-step HMAC derivation runs once per day and secret. */
export const signingKeys = new Map<string, ArrayBuffer>();

const META_HEADERS = [
	["cacheControl", "Cache-Control"],
	["contentEncoding", "Content-Encoding"],
	["contentDisposition", "Content-Disposition"],
	["contentLanguage", "Content-Language"],
] as const;

const S3_TIMEOUT_MS = 15_000;
const PART_RE = /<Part>([\s\S]*?)<\/Part>/g;
const unavailable = () =>
	new ApiError(
		"provider_unavailable",
		"R2 did not answer the multipart request. Retry in a few seconds.",
		undefined,
		5,
	);

/**
 * The signing keys of a bucket: its own `signer` profile, else DEFAULT (the R2 token from Setup).
 * no_profile: no `signer` and no DEFAULT secrets; secret_missing: the named profile lacks a secret.
 */
export function signerKeys(
	env: Env,
	signer: string | null | undefined,
):
	| { accessKeyId: string; secretAccessKey: string }
	| "no_profile"
	| "secret_missing" {
	const name = signer ?? "DEFAULT";
	const accessKeyId = secret(env, `R2_SIGNER_${name}_ACCESS_KEY_ID`);
	const secretAccessKey = secret(env, `R2_SIGNER_${name}_SECRET_ACCESS_KEY`);
	if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey };
	return signer ? "secret_missing" : "no_profile";
}

/** Throws ApiError("signer_not_configured", …, { binding }) when the profile or its secrets are missing. */
export function getSigner(env: Env, profile: BucketProfile): UploadSigner {
	const keys = signerKeys(env, profile.signer);
	if (typeof keys === "string")
		throw new ApiError(
			"signer_not_configured",
			profile.signer
				? `Uploads to ${profile.binding} are not possible: store the R2_SIGNER_${profile.signer}_ACCESS_KEY_ID and R2_SIGNER_${profile.signer}_SECRET_ACCESS_KEY secrets with wrangler secret put.`
				: `Uploads to ${profile.binding} are not possible: create the R2 token on the Setup page and store it as the R2_SIGNER_DEFAULT_ACCESS_KEY_ID and R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY secrets with wrangler secret put.`,
			{ binding: profile.binding },
		);
	const { accessKeyId, secretAccessKey } = keys;
	const objectUrl = (key: string) =>
		`${profile.s3Endpoint}/${profile.bucket}/${encodeKey(key)}`;
	const presign = async (
		url: URL,
		headers: Record<string, string>,
		ttlSeconds: number,
		at: number,
	): Promise<SignedRequest> => {
		url.searchParams.set("X-Amz-Expires", String(ttlSeconds));
		const signed = await new AwsV4Signer({
			method: "PUT",
			url: url.toString(),
			headers,
			accessKeyId,
			secretAccessKey,
			service: "s3",
			region: "auto",
			datetime: new Date(at).toISOString().replace(/[:-]|\.\d{3}/g, ""),
			signQuery: true,
			allHeaders: true,
			cache: signingKeys,
		}).sign();
		return {
			method: "PUT",
			url: signed.url.toString(),
			headers,
			expiresAt: at + ttlSeconds * 1000,
		};
	};
	const client = new AwsClient({
		accessKeyId,
		secretAccessKey,
		service: "s3",
		region: "auto",
		cache: signingKeys,
		retries: 0,
	});
	/** Header-signed server-side call; transport failures and 5xx → provider_unavailable. */
	const s3 = async (
		method: "GET" | "POST",
		key: string,
		query: string,
		init: { headers?: Record<string, string>; body?: string } = {},
	): Promise<{ status: number; text: string }> => {
		let res: Response;
		try {
			res = await client.fetch(`${objectUrl(key)}?${query}`, {
				method,
				...init,
				signal: AbortSignal.timeout(S3_TIMEOUT_MS),
			});
		} catch {
			throw unavailable();
		}
		const text = await res.text();
		if (res.status >= 500) throw unavailable();
		return { status: res.status, text };
	};
	return {
		async signPut(key, meta, size, ttlSeconds, at = Date.now()) {
			const headers: Record<string, string> = {
				"If-None-Match": "*",
				"Content-Type": meta.contentType,
				"Content-Length": String(size),
			};
			for (const [field, name] of META_HEADERS) {
				const v = meta[field];
				if (v !== undefined) headers[name] = v;
			}
			return presign(new URL(objectUrl(key)), headers, ttlSeconds, at);
		},
		async signPart(
			key,
			uploadId,
			partNumber,
			partBytes,
			ttlSeconds,
			at = Date.now(),
		) {
			const url = new URL(objectUrl(key));
			url.searchParams.set("partNumber", String(partNumber));
			url.searchParams.set("uploadId", uploadId);
			return presign(
				url,
				{ "Content-Length": String(partBytes) },
				ttlSeconds,
				at,
			);
		},
		async listParts(key, uploadId) {
			const r = await s3(
				"GET",
				key,
				`uploadId=${encodeURIComponent(uploadId)}&max-parts=1000`,
			);
			if (r.status === 404 || r.text.includes("<Code>NoSuchUpload</Code>"))
				return "no_such_upload";
			if (r.status !== 200) throw unavailable();
			return [...r.text.matchAll(PART_RE)].map((m) => {
				const block = m[1];
				const field = (name: string) =>
					block.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] ?? "";
				return {
					partNumber: Number(field("PartNumber")),
					size: Number(field("Size")),
					etag: field("ETag").replaceAll("&quot;", '"'),
				};
			});
		},
		async completeMultipart(key, uploadId, parts) {
			const body = `<CompleteMultipartUpload>${parts
				.map(
					(p) =>
						`<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag.replaceAll('"', "&quot;")}</ETag></Part>`,
				)
				.join("")}</CompleteMultipartUpload>`;
			const r = await s3(
				"POST",
				key,
				`uploadId=${encodeURIComponent(uploadId)}`,
				{ headers: { "If-None-Match": "*" }, body },
			);
			const code = r.text.match(/<Code>([^<]*)<\/Code>/)?.[1];
			if (r.status === 200 && code === undefined) return "completed";
			if (r.status === 412) return "exists";
			if (r.status === 404 || code === "NoSuchUpload") return "no_such_upload";
			if (
				r.status === 400 &&
				(code === "InvalidPart" ||
					code === "InvalidPartOrder" ||
					code === "EntityTooSmall")
			)
				return "invalid_parts";
			throw unavailable();
		},
		async uploadAccess() {
			try {
				const res = await client.fetch(
					`${profile.s3Endpoint}/${profile.bucket}?list-type=2&max-keys=1`,
					{ signal: AbortSignal.timeout(S3_TIMEOUT_MS) },
				);
				await res.body?.cancel();
				return res.status === 200
					? "reachable"
					: res.status === 403
						? "not_in_token"
						: "unknown";
			} catch {
				return "unknown";
			}
		},
	};
}
