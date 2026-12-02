import type { PartUrlDto, UploadFileInput, UploadItemDto } from "./api/schemas";
import { all, batch, now, one, run, stmt } from "./db";
import { type Ctx, LIMITS } from "./env";
import { ApiError } from "./errors";
import { newUploadId } from "./ids";
import { validateRelativePath } from "./paths";
import { objectKey } from "./shared/route.js";
import { getSigner, type ObjectMeta, type PartInfo } from "./signer";
import { abortMultipart, createMultipart, headObject } from "./storage";
import {
	loadTrack,
	servedConfig,
	trackBucket,
	type VersionRow,
} from "./versions";

const META_FIELDS = [
	"cacheControl",
	"contentEncoding",
	"contentDisposition",
	"contentLanguage",
] as const;
const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/;
const PRINTABLE_RE = /^[\x20-\x7e]+$/;

type Planned = {
	path: string;
	size: number;
	contentType: string;
	/** Canonical JSON of the optional metadata, or null. */
	meta: string | null;
	mode: "single" | "multipart";
	uploadId: string | null;
	partSize: number | null;
	partCount: number | null;
};

type StoredRow = {
	path: string;
	size: number;
	content_type: string;
	meta: string | null;
	upload_mode: "single" | "multipart" | "imported";
	upload_id: string | null;
	r2_upload_id: string | null;
	part_size: number | null;
	part_count: number | null;
	state: "pending" | "complete" | "aborted";
};

const badMeta = (path: string, field: string) =>
	new ApiError(
		"unsupported_metadata",
		`The ${field} of ${path} is not supported: use printable ASCII${field === "contentType" ? ' of the form "type/subtype; parameters"' : ""}.`,
		{ path, field },
	);

/** §6.1 validation and derivation; throws on the first problem, before anything is written. */
function plan(
	ctx: Ctx,
	files: UploadFileInput[],
	t: { storagePrefix: string; version: string; pinned: "tagged" | "numeric" },
): Planned[] {
	const { upload } = ctx.cfg;
	const seen = new Set<string>();
	const max = upload.partBytes * LIMITS.maxParts;
	return files.map((f) => {
		if (seen.has(f.path))
			throw new ApiError(
				"invalid_request",
				`The path ${f.path} appears twice in one request. Send each path once.`,
				{ path: f.path },
			);
		seen.add(f.path);
		validateRelativePath(f.path, t);
		if (f.size > max)
			throw new ApiError(
				"file_too_large",
				`${f.path} is larger than ${max} bytes (UPLOAD_PART_BYTES × ${LIMITS.maxParts} parts). Raise UPLOAD_PART_BYTES to upload bigger files.`,
				{ path: f.path, max },
			);
		if (
			f.contentType.length > 255 ||
			!PRINTABLE_RE.test(f.contentType) ||
			!CONTENT_TYPE_RE.test(f.contentType)
		)
			throw badMeta(f.path, "contentType");
		const meta: Record<string, string> = {};
		for (const k of META_FIELDS) {
			const v = f[k];
			if (v === undefined) continue;
			if (v.length > 1024 || !PRINTABLE_RE.test(v)) throw badMeta(f.path, k);
			meta[k] = v;
		}
		const multipart = f.size > upload.singleMaxBytes;
		return {
			path: f.path,
			size: f.size,
			contentType: f.contentType,
			meta: Object.keys(meta).length > 0 ? JSON.stringify(meta) : null,
			mode: multipart ? "multipart" : "single",
			uploadId: multipart ? newUploadId() : null,
			partSize: multipart ? upload.partBytes : null,
			partCount: multipart ? Math.ceil(f.size / upload.partBytes) : null,
		};
	});
}

const objectMeta = (p: { contentType: string; meta: string | null }) =>
	({ contentType: p.contentType, ...JSON.parse(p.meta ?? "{}") }) as ObjectMeta;

/** At most `n` promises in flight. */
async function pool<T, R>(
	items: T[],
	n: number,
	fn: (x: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
	return out;
}

/** Uploads, parts and complete need a version that still accepts files (design 02 §3.1). */
function assertUploadable(v: VersionRow): void {
	if (v.origin === "imported" || v.state === "ready" || v.state === "aborted")
		throw new ApiError(
			"version_state_conflict",
			`Version ${v.id} is ${v.origin === "imported" ? "imported" : v.state} and accepts no uploads. Create a new version.`,
			{ versionId: v.id, state: v.state },
		);
}

/** POST /tracks/{t}/versions/{v}/uploads (design 02 §6.2). */
export async function registerUploads(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	files: UploadFileInput[],
): Promise<{ items: UploadItemDto[] }> {
	const { db, cfg } = ctx;
	const { track, version } = await loadTrack(ctx, trackId, versionId);
	const v = version as VersionRow;
	assertUploadable(v);
	const { bucket, profile } = trackBucket(ctx, track);
	const signer = await getSigner(ctx, profile);

	const P = track.storage_prefix;
	const planned = plan(ctx, files, {
		storagePrefix: P,
		version: versionId,
		pinned: servedConfig(track).delivery.pinnedPaths,
	});
	// One signing time per request, in whole seconds (X-Amz-Date precision).
	const at = Math.floor(now() / 1000) * 1000;
	const exp = at + cfg.upload.urlTtlSeconds * 1000;
	const key = (path: string) => objectKey(P, versionId, path);

	// U1: register the batch, atomic with the freeze check.
	const inserted = new Set(
		(
			await all<{ path: string }>(
				db,
				`INSERT INTO version_files (track_id, version_id, path, size, content_type, meta, upload_mode, upload_id, part_size, part_count, url_expires_at, created_at)
				 SELECT ?1, ?2, j.value ->> 'path', j.value ->> 'size', j.value ->> 'contentType', j.value ->> 'meta', j.value ->> 'mode',
				        j.value ->> 'uploadId', j.value ->> 'partSize', j.value ->> 'partCount',
				        CASE j.value ->> 'mode' WHEN 'single' THEN ?5 END, ?4
				 FROM json_each(?3) j
				 WHERE EXISTS (SELECT 1 FROM versions WHERE track_id = ?1 AND id = ?2 AND state = 'uploading' AND origin = 'uploaded')
				 ON CONFLICT DO NOTHING
				 RETURNING path`,
				trackId,
				versionId,
				JSON.stringify(planned),
				now(),
				exp,
			)
		).map((r) => r.path),
	);

	// Per path: the stored row (new rows: as planned, without a session).
	const rows = new Map<string, StoredRow>();
	for (const p of planned)
		if (inserted.has(p.path))
			rows.set(p.path, {
				path: p.path,
				size: p.size,
				content_type: p.contentType,
				meta: p.meta,
				upload_mode: p.mode,
				upload_id: p.uploadId,
				r2_upload_id: null,
				part_size: p.partSize,
				part_count: p.partCount,
				state: "pending",
			});
	const rest = planned.filter((p) => !inserted.has(p.path));
	if (rest.length > 0) {
		// U2
		const stored = await all<StoredRow>(
			db,
			`SELECT path, size, content_type, meta, upload_mode, upload_id, r2_upload_id, part_size, part_count, state
			 FROM version_files WHERE track_id = ?1 AND version_id = ?2 AND path IN (SELECT value FROM json_each(?3))`,
			trackId,
			versionId,
			JSON.stringify(rest.map((p) => p.path)),
		);
		for (const s of stored) rows.set(s.path, s);
		for (const p of rest) {
			const s = rows.get(p.path);
			if (!s) {
				const cur = await one<{ state: string }>(
					db,
					"SELECT state FROM versions WHERE track_id = ?1 AND id = ?2",
					trackId,
					versionId,
				);
				throw new ApiError(
					"upload_set_closed",
					`The file set of version ${versionId} is frozen: ${p.path} was not registered before finalize. Create a new version to add files.`,
					{ path: p.path, state: cur?.state ?? v.state },
				);
			}
			if (
				s.size !== p.size ||
				s.content_type !== p.contentType ||
				s.meta !== p.meta
			)
				throw new ApiError(
					"file_conflict",
					`${p.path} is already registered with a different size or metadata. Send the original parameters, or publish the change as a new version.`,
					{ path: p.path, reason: "different_parameters" },
				);
		}
	}

	// Step 5: existing single rows — is the object already there?
	const existingSingles = rest.filter(
		(p) => rows.get(p.path)?.upload_mode === "single",
	);
	const heads = new Map(
		await pool(existingSingles, 6, async (p) => {
			const o = await headObject(bucket, key(p.path));
			if (o !== null && o.size !== p.size)
				throw new ApiError(
					"object_mismatch",
					`The uploaded object for ${p.path} has ${o.size} bytes instead of the registered ${p.size}. Abort this version and publish a new one.`,
					{ path: p.path, expected: p.size, actual: o.size },
				);
			return [p.path, o !== null] as const;
		}),
	);
	const reissue = existingSingles
		.filter((p) => !heads.get(p.path))
		.map((p) => p.path);

	// Step 7: multipart rows without a session (new, or reset after loss).
	const opening = planned.filter((p) => {
		const s = rows.get(p.path) as StoredRow;
		return (
			s.upload_mode === "multipart" &&
			s.state === "pending" &&
			s.r2_upload_id === null
		);
	});
	const sessions = await pool(opening, 6, async (p) => ({
		path: p.path,
		r2: await createMultipart(bucket, key(p.path), objectMeta(p)),
	}));
	if (sessions.length > 0 || reissue.length > 0) {
		const res = await batch(db, [
			...sessions.map((s) =>
				stmt(
					db,
					`UPDATE version_files SET r2_upload_id = ?4
					 WHERE track_id = ?1 AND version_id = ?2 AND path = ?3 AND state = 'pending' AND r2_upload_id IS NULL
					   AND EXISTS (SELECT 1 FROM versions WHERE track_id = ?1 AND id = ?2 AND state IN ('uploading', 'verifying'))`,
					trackId,
					versionId,
					s.path,
					s.r2,
				),
			),
			...(reissue.length > 0
				? [
						stmt(
							db,
							`UPDATE version_files SET url_expires_at = ?4
							 WHERE track_id = ?1 AND version_id = ?2 AND upload_mode = 'single' AND path IN (SELECT value FROM json_each(?3))
							   AND EXISTS (SELECT 1 FROM versions WHERE track_id = ?1 AND id = ?2 AND state IN ('uploading', 'verifying'))`,
							trackId,
							versionId,
							JSON.stringify(reissue),
							exp,
						),
					]
				: []),
		]);
		const lost = sessions.filter((_, i) => res[i].meta.changes === 0);
		if (lost.length > 0) {
			await Promise.all(
				lost.map((s) => abortMultipart(bucket, key(s.path), s.r2)),
			);
			throw new ApiError(
				"operation_in_progress",
				"Another request is registering the same files. Retry in a moment.",
				undefined,
				1,
			);
		}
		if (
			reissue.length > 0 &&
			res[sessions.length].meta.changes < reissue.length
		)
			throw new ApiError(
				"version_state_conflict",
				`Version ${versionId} was finalized or aborted meanwhile and accepts no uploads.`,
				{ versionId },
			);
		for (const s of sessions)
			(rows.get(s.path) as StoredRow).r2_upload_id = s.r2;
	}

	// Step 9: build the items, signing a URL for every single file that needs one.
	const items = await Promise.all(
		planned.map(async (p): Promise<UploadItemDto> => {
			const s = rows.get(p.path) as StoredRow;
			if (s.upload_mode === "multipart")
				return s.state === "complete"
					? {
							path: p.path,
							status: "uploaded",
							mode: "multipart",
							uploadId: s.upload_id as string,
						}
					: {
							path: p.path,
							status: "pending",
							mode: "multipart",
							uploadId: s.upload_id as string,
							partSize: s.part_size as number,
							partCount: s.part_count as number,
						};
			if (heads.get(p.path))
				return { path: p.path, status: "uploaded", mode: "single" };
			const r = await signer.signPut(
				key(p.path),
				objectMeta(p),
				p.size,
				cfg.upload.urlTtlSeconds,
				at,
			);
			return {
				path: p.path,
				status: "pending",
				mode: "single",
				method: r.method,
				url: r.url,
				headers: r.headers,
				expiresAt: new Date(r.expiresAt).toISOString(),
			};
		}),
	);
	ctx.log("info", "upload.registered", {
		trackId,
		versionId,
		count: inserted.size,
		bytes: planned
			.filter((p) => inserted.has(p.path))
			.reduce((n, p) => n + p.size, 0),
	});
	return { items };
}

type UploadRow = StoredRow & { track_id: string; version_id: string };

const sessionGone = (path: string) =>
	new ApiError(
		"upload_expired",
		`The multipart session of ${path} no longer exists in R2. Request the path again through uploads and send all parts again.`,
		{ path },
	);

/** U5 + L1 + the state checks shared by parts and complete (design 02 §6.3 steps 1–2). */
async function loadUpload(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	uploadId: string,
) {
	// U5
	const row = await one<UploadRow>(
		ctx.db,
		`SELECT track_id, version_id, path, size, content_type, meta, upload_mode, upload_id, r2_upload_id, part_size, part_count, state
		 FROM version_files WHERE upload_id = ?1`,
		uploadId,
	);
	if (!row || row.track_id !== trackId || row.version_id !== versionId)
		throw new ApiError(
			"upload_not_found",
			`Upload ${uploadId} does not exist in version ${versionId} of track ${trackId}.`,
			{ uploadId },
		);
	const { track, version } = await loadTrack(ctx, trackId, versionId);
	assertUploadable(version as VersionRow);
	if (row.state === "aborted")
		throw new ApiError(
			"version_state_conflict",
			`The upload of ${row.path} was cancelled when version ${versionId} was aborted.`,
			{ versionId, state: "aborted" },
		);
	return {
		row,
		track,
		key: objectKey(track.storage_prefix, versionId, row.path),
	};
}

/** Exact byte length of part n (1-based) of a planned multipart file. */
const partBytes = (r: StoredRow, n: number) => {
	const size = r.part_size as number;
	const count = r.part_count as number;
	return n < count ? size : r.size - (count - 1) * size;
};

/** POST …/uploads/{u}/parts (design 02 §6.3): presigned UploadPart URLs; no D1 write, no R2 call. */
export async function signParts(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	uploadId: string,
	partNumbers: number[],
): Promise<{ items: PartUrlDto[] }> {
	const { row, track, key } = await loadUpload(
		ctx,
		trackId,
		versionId,
		uploadId,
	);
	if (row.state === "complete")
		throw new ApiError(
			"file_conflict",
			`${row.path} is already complete; no more parts can be sent.`,
			{ path: row.path, reason: "already_complete" },
		);
	if (row.r2_upload_id === null) throw sessionGone(row.path);
	const count = row.part_count as number;
	if (
		new Set(partNumbers).size !== partNumbers.length ||
		partNumbers.some((n) => n < 1 || n > count)
	)
		throw new ApiError(
			"invalid_request",
			`Part numbers must be unique integers from 1 to ${count}.`,
			{ field: "partNumbers", max: count },
		);
	const signer = await getSigner(ctx, trackBucket(ctx, track).profile);
	const at = Math.floor(now() / 1000) * 1000;
	const r2Id = row.r2_upload_id;
	const items = await Promise.all(
		partNumbers.map(async (n): Promise<PartUrlDto> => {
			const r = await signer.signPart(
				key,
				r2Id,
				n,
				partBytes(row, n),
				ctx.cfg.upload.urlTtlSeconds,
				at,
			);
			return {
				partNumber: n,
				method: r.method,
				url: r.url,
				headers: r.headers,
				expiresAt: new Date(r.expiresAt).toISOString(),
			};
		}),
	);
	return { items };
}

/** POST …/uploads/{u}/complete (design 02 §6.4): part facts come from R2's ListParts, never from the client. */
export async function completeUpload(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	uploadId: string,
): Promise<UploadItemDto> {
	const { db } = ctx;
	const { row, track, key } = await loadUpload(
		ctx,
		trackId,
		versionId,
		uploadId,
	);
	const done: UploadItemDto = {
		path: row.path,
		status: "uploaded",
		mode: "multipart",
		uploadId,
	};
	if (row.state === "complete") return done;
	const { bucket, profile } = trackBucket(ctx, track);
	const signer = await getSigner(ctx, profile);
	// U6 / U7
	const markComplete = () =>
		run(
			db,
			"UPDATE version_files SET state = 'complete' WHERE upload_id = ?1 AND state = 'pending'",
			uploadId,
		);
	const resetSession = async () => {
		await run(
			db,
			"UPDATE version_files SET r2_upload_id = NULL WHERE upload_id = ?1 AND state = 'pending'",
			uploadId,
		);
		return sessionGone(row.path);
	};
	/** The object is there: complete when its size is the declared one. Absent → false. */
	const present = async () => {
		const o = await headObject(bucket, key);
		if (o === null) return false;
		if (o.size !== row.size)
			throw new ApiError(
				"object_mismatch",
				`The object for ${row.path} has ${o.size} bytes instead of the registered ${row.size}. Abort this version and publish a new one.`,
				{ path: row.path, expected: row.size, actual: o.size },
			);
		await markComplete();
		return true;
	};

	// Key must be free first: a 412 at completion would destroy the whole upload.
	if (await present()) return done;
	if (row.r2_upload_id === null) throw sessionGone(row.path);
	const listed = await signer.listParts(key, row.r2_upload_id);
	if (listed === "no_such_upload") throw await resetSession();
	const res = await signer.completeMultipart(
		key,
		row.r2_upload_id,
		checkPlan(row, listed),
	);
	if (res === "invalid_parts")
		throw new ApiError(
			"invalid_parts",
			`R2 refused to assemble ${row.path} from its parts. Upload the parts again and retry.`,
			{ path: row.path, reason: "rejected" },
		);
	if (res === "completed") await markComplete();
	else if (!(await present())) throw await resetSession();
	ctx.log("info", "multipart.completed", {
		trackId,
		versionId,
		bytes: row.size,
	});
	return done;
}

/**
 * Parts 1..part_count in order, each of its planned length (design 02 §6.4 step 5); a part outside
 * the plan (only possible behind the service's back) is left out of the completion.
 */
function checkPlan(row: StoredRow, listed: PartInfo[]): PartInfo[] {
	const count = row.part_count as number;
	const byNumber = new Map(listed.map((p) => [p.partNumber, p]));
	const parts: PartInfo[] = [];
	for (let n = 1; n <= count; n++) {
		const p = byNumber.get(n);
		const expected = partBytes(row, n);
		if (!p || p.size !== expected)
			throw new ApiError(
				"invalid_parts",
				p
					? `Part ${n} of ${row.path} has ${p.size} bytes instead of ${expected}. Upload it again with a fresh part URL.`
					: `Part ${n} of ${row.path} has not been uploaded yet. Upload it and call complete again.`,
				{
					path: row.path,
					reason: p ? "wrong_part_size" : "missing_part",
					field: `parts[${n}]`,
					expected,
					actual: p ? p.size : null,
				},
			);
		parts.push(p);
	}
	return parts;
}
