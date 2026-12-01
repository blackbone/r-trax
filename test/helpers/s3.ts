import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { loadConfig } from "../../worker/env";
import { network } from "./network";

export const S3_HOST = `https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`;

export type S3Call = {
	method: string;
	bucket: string;
	key: string;
	/** Absent for a plain object PUT. */
	op?: "part" | "listParts" | "complete";
	/** complete: the ETags sent by the caller, in part order. */
	etags?: string[];
};

type Session = { parts: Map<number, { size: number; etag: string }> };
/** Parts accepted per R2 uploadId (the fake's own record, served by ListParts). */
const sessions = new Map<string, Session>();
/** Upload ids that are completed, aborted or otherwise gone. */
const dead = new Set<string>();
const session = (id: string) => {
	const s = sessions.get(id) ?? { parts: new Map() };
	sessions.set(id, s);
	return s;
};

/** Every request that reached the fake S3 endpoint in the current test. */
export const s3Calls: S3Call[] = [];

/** First binding (sorted) mapped to the physical bucket name. */
function bindingOf(bucket: string): R2Bucket {
	const name = Object.values(loadConfig(env).buckets)
		.filter((p) => p.bucket === bucket)
		.map((p) => p.binding)
		.sort()[0];
	return (env as unknown as Record<string, R2Bucket>)[name];
}

const s3Error = (status: number, code: string) =>
	new HttpResponse(`<Error><Code>${code}</Code></Error>`, {
		status,
		headers: { "content-type": "application/xml" },
	});

/**
 * Fake R2 S3 endpoint backed by the R2 bindings. Signatures are NOT checked; the fake checks what R2
 * enforces through the signed header set: every signed header present, body length equal to the signed
 * Content-Length, and If-None-Match: * (412 on an existing key, bytes unchanged). Multipart: PUT part
 * (?partNumber&uploadId), ListParts (GET ?uploadId, from the fake's own record of accepted parts) and
 * CompleteMultipartUpload (POST ?uploadId; 412 on an existing key with If-None-Match: *, dropping the session).
 */
export function serveS3(): void {
	s3Calls.length = 0;
	sessions.clear();
	dead.clear();
	network.use(
		http.put(`${S3_HOST}/:bucket/*`, async ({ request, params }) => {
			const { url, bucket, key } = target(request.url, params);
			const uploadId = url.searchParams.get("uploadId");
			s3Calls.push({
				method: "PUT",
				bucket,
				key,
				...(uploadId !== null && { op: "part" as const }),
			});
			const signed = (url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(
				";",
			);
			if (signed.some((h) => h !== "host" && !request.headers.has(h)))
				return s3Error(403, "SignatureDoesNotMatch");
			const body = new Uint8Array(await request.arrayBuffer());
			const declared = request.headers.get("content-length");
			if (declared !== null && Number(declared) !== body.length)
				return s3Error(403, "SignatureDoesNotMatch");
			const b = bindingOf(bucket);
			if (uploadId !== null) {
				const n = Number(url.searchParams.get("partNumber"));
				const etag = await putPart(b, key, uploadId, n, body);
				return etag === null
					? s3Error(404, "NoSuchUpload")
					: new HttpResponse(null, {
							status: 200,
							headers: { etag: `"${etag}"` },
						});
			}
			const h = request.headers;
			if (h.get("if-none-match") === "*" && (await b.head(key)) !== null)
				return s3Error(412, "PreconditionFailed");
			const put = await b.put(key, body, {
				httpMetadata: {
					contentType: h.get("content-type") ?? undefined,
					cacheControl: h.get("cache-control") ?? undefined,
					contentEncoding: h.get("content-encoding") ?? undefined,
					contentDisposition: h.get("content-disposition") ?? undefined,
					contentLanguage: h.get("content-language") ?? undefined,
				},
			});
			return new HttpResponse(null, {
				status: 200,
				headers: { etag: `"${put.etag}"` },
			});
		}),
		http.get(`${S3_HOST}/:bucket/*`, ({ request, params }) => {
			const { url, bucket, key } = target(request.url, params);
			const uploadId = url.searchParams.get("uploadId") ?? "";
			s3Calls.push({ method: "GET", bucket, key, op: "listParts" });
			if (dead.has(uploadId)) return s3Error(404, "NoSuchUpload");
			const parts = [...session(uploadId).parts]
				.sort(([a], [b]) => a - b)
				.map(
					([n, p]) =>
						`<Part><PartNumber>${n}</PartNumber><ETag>&quot;${p.etag}&quot;</ETag><Size>${p.size}</Size></Part>`,
				);
			return new HttpResponse(
				`<ListPartsResult><UploadId>${uploadId}</UploadId><PartNumberMarker>0</PartNumberMarker>${parts.join("")}</ListPartsResult>`,
				{ status: 200, headers: { "content-type": "application/xml" } },
			);
		}),
		http.post(`${S3_HOST}/:bucket/*`, async ({ request, params }) => {
			const { url, bucket, key } = target(request.url, params);
			const uploadId = url.searchParams.get("uploadId") ?? "";
			const xml = await request.text();
			const parts = [
				...xml.matchAll(
					/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]*)<\/ETag><\/Part>/g,
				),
			].map((m) => ({
				partNumber: Number(m[1]),
				etag: m[2].replaceAll("&quot;", '"'),
			}));
			s3Calls.push({
				method: "POST",
				bucket,
				key,
				op: "complete",
				etags: parts.map((p) => p.etag),
			});
			if (dead.has(uploadId)) return s3Error(404, "NoSuchUpload");
			const b = bindingOf(bucket);
			const upload = b.resumeMultipartUpload(key, uploadId);
			if (
				request.headers.get("if-none-match") === "*" &&
				(await b.head(key)) !== null
			) {
				await abortSession(b, key, uploadId);
				return s3Error(412, "PreconditionFailed");
			}
			try {
				await upload.complete(
					parts.map((p) => ({
						partNumber: p.partNumber,
						etag: p.etag.replaceAll('"', ""),
					})),
				);
			} catch {
				return s3Error(400, "InvalidPart");
			}
			dead.add(uploadId);
			return new HttpResponse(
				"<CompleteMultipartUploadResult></CompleteMultipartUploadResult>",
				{ status: 200, headers: { "content-type": "application/xml" } },
			);
		}),
	);
}

function target(href: string, params: Record<string, unknown>) {
	const url = new URL(href);
	const bucket = String(params.bucket);
	const key = url.pathname
		.slice(bucket.length + 2)
		.split("/")
		.map(decodeURIComponent)
		.join("/");
	return { url, bucket, key };
}

/** Uploads a part through the binding and records it for ListParts; null when the session is gone. */
export async function putPart(
	b: R2Bucket,
	key: string,
	uploadId: string,
	n: number,
	body: Uint8Array,
): Promise<string | null> {
	if (dead.has(uploadId)) return null;
	try {
		const p = await b.resumeMultipartUpload(key, uploadId).uploadPart(n, body);
		session(uploadId).parts.set(n, { size: body.length, etag: p.etag });
		return p.etag;
	} catch {
		dead.add(uploadId);
		return null;
	}
}

/** Aborts a session behind the service's back (or as R2 does after a 412 completion). */
export async function abortSession(
	b: R2Bucket,
	key: string,
	uploadId: string,
): Promise<void> {
	await b.resumeMultipartUpload(key, uploadId).abort();
	dead.add(uploadId);
}

/** fetch() of an UploadItemDto / PartUrlDto with the returned method and headers. */
export function upload(
	item: { url: string; method: string; headers: Record<string, string> },
	body: BodyInit,
): Promise<Response> {
	return fetch(item.url, {
		method: item.method,
		headers: item.headers,
		body,
	});
}
