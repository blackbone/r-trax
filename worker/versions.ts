import type {
	FileDto,
	OperationDto,
	TrackConfig,
	VersionDto,
} from "./api/schemas";
import { actorOf } from "./auth";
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
import type { Actor, BucketProfile, Ctx } from "./env";
import { ApiError } from "./errors";
import { historyStmt } from "./history";
import type { Idem } from "./idempotency";
import { generatedVersionId, newOperationId } from "./ids";
import {
	getOperation,
	getRunningOperation,
	type OperationRow,
	operationStmt,
	registerStep,
	runStep,
	type StepContext,
	type StepResult,
	supersedeStmt,
	toOperationDto,
} from "./operations";
import { fileUrl, publicUrls, relativePathProblem } from "./paths";
import { isVersionId, NUMERIC_ID_RE, objectKey } from "./shared/route.js";
import { abortMultipart, getBucket, listPage, storageStatus } from "./storage";

/** R2 list page size; tests lower it to force paging. */
export const tuning = { listPageSize: 1000 };

export type TrackRow = {
	id: string;
	binding: string;
	bucket_identity: string;
	storage_prefix: string;
	pointer_file: string;
	config: string;
	live_config: string | null;
	live_mode: "worker" | "snippet" | null;
	pointer_revision: number;
	pointer_value: string | null;
	pointer_etag: string | null;
	pointer_source: "none" | "service" | "external";
	pointer_observed_at: number | null;
};

export type VersionRow = {
	id: string;
	state: VersionDto["state"];
	origin: VersionDto["origin"];
	file_count: number | null;
	total_bytes: number | null;
	verify_error: string | null;
	created_by_type: string;
	created_by_id: string;
	created_at: number;
	frozen_at: number | null;
	ready_at: number | null;
	aborted_at: number | null;
	has_files?: number;
};

// L1 (design 02 §1)
const L1 = `SELECT t.id, t.binding, t.bucket_identity, t.storage_prefix, t.pointer_file, t.config, t.live_config, t.live_mode,
	t.pointer_revision, t.pointer_value, t.pointer_etag, t.pointer_source, t.pointer_observed_at,
	v.id AS v_id, v.state AS v_state, v.origin AS v_origin, v.file_count, v.total_bytes, v.verify_error,
	v.created_by_type, v.created_by_id, v.created_at AS v_created_at, v.frozen_at, v.ready_at, v.aborted_at,
	EXISTS (SELECT 1 FROM version_files f WHERE f.track_id = t.id AND f.version_id = ?2) AS v_has_files
	FROM tracks t LEFT JOIN versions v ON v.track_id = t.id AND v.id = ?2
	WHERE t.id = ?1`;

type L1Row = TrackRow &
	Omit<VersionRow, "id" | "state" | "origin" | "created_at" | "has_files"> & {
		v_id: string | null;
		v_state: VersionRow["state"];
		v_origin: VersionRow["origin"];
		v_created_at: number;
		v_has_files: number;
	};

async function readTrack(
	ctx: Ctx,
	trackId: string,
	versionId: string | null,
): Promise<{ track: TrackRow; version: VersionRow | null }> {
	const r = await one<L1Row>(ctx.db, L1, trackId, versionId);
	if (!r)
		throw new ApiError(
			"track_not_found",
			`Track ${trackId} does not exist. Check the id in the track list.`,
			{ trackId },
		);
	const version: VersionRow | null =
		r.v_id === null
			? null
			: {
					id: r.v_id,
					state: r.v_state,
					origin: r.v_origin,
					file_count: r.file_count,
					total_bytes: r.total_bytes,
					verify_error: r.verify_error,
					created_by_type: r.created_by_type,
					created_by_id: r.created_by_id,
					created_at: r.v_created_at,
					frozen_at: r.frozen_at,
					ready_at: r.ready_at,
					aborted_at: r.aborted_at,
					has_files: r.v_has_files,
				};
	return { track: r, version };
}

/** L1; throws track_not_found, and version_not_found when a requested version does not exist. */
export async function loadTrack(
	ctx: Ctx,
	trackId: string,
	versionId?: string,
): Promise<{ track: TrackRow; version: VersionRow | null }> {
	const res = await readTrack(ctx, trackId, versionId ?? null);
	if (versionId !== undefined && res.version === null)
		throw new ApiError(
			"version_not_found",
			`Version ${versionId} does not exist on track ${trackId}.`,
			{ trackId, versionId },
		);
	return res;
}

/** getBucket + identity check → bucket_unavailable | bucket_mismatch (design 03 §1.3). */
export function trackBucket(
	ctx: Ctx,
	track: TrackRow,
): { bucket: R2Bucket; profile: BucketProfile } {
	if (storageStatus(track, ctx.cfg, ctx.env) === "mismatch")
		throw new ApiError(
			"bucket_mismatch",
			`Binding ${track.binding} now points to another bucket than the one this track was created on. Restore the BUCKETS entry of ${track.binding} and deploy again.`,
			{
				binding: track.binding,
				expected: track.bucket_identity,
				actual: ctx.cfg.buckets[track.binding].identity,
			},
		);
	return getBucket(ctx.env, ctx.cfg, track.binding);
}

/** The configuration public links are built from: the live one, else the desired one. */
export const servedConfig = (t: TrackRow): TrackConfig =>
	JSON.parse(t.live_config ?? t.config);

const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString();

export function toVersionDto(
	track: TrackRow,
	v: VersionRow,
	hasIndex: boolean,
): VersionDto {
	const c = servedConfig(track);
	const urls = publicUrls(c.route, c.delivery, v.id);
	return {
		trackId: track.id,
		id: v.id,
		state: v.state,
		origin: v.origin,
		active: v.id === track.pointer_value,
		fileCount: v.file_count,
		totalBytes: v.total_bytes,
		verifyError: v.verify_error === null ? null : JSON.parse(v.verify_error),
		createdBy: { type: v.created_by_type, id: v.created_by_id },
		createdAt: iso(v.created_at) as string,
		frozenAt: iso(v.frozen_at),
		readyAt: iso(v.ready_at),
		abortedAt: iso(v.aborted_at),
		urls: {
			...urls,
			previewUrl:
				c.delivery.indexFile !== null && hasIndex ? urls.baseUrl : null,
		},
	};
}

const versionExists = (
	versionId: string,
	reason: "id_used" | "objects_exist",
	state?: string,
	operationId?: string,
) =>
	new ApiError(
		"version_exists",
		reason === "id_used"
			? `Version ${versionId} already exists on this track (state ${state}). Version ids are never reused: choose another id, or continue that version.`
			: `Objects already exist under the prefix of version ${versionId}. Choose another id, or import the existing objects as a version.`,
		{
			reason,
			versionId,
			...(state !== undefined && { state }),
			...(operationId !== undefined && { operationId }),
		},
	);

/** Id rules of design 02 §4.1 step 2 → 422 invalid_version_id. */
function checkVersionId(track: TrackRow, id: string): void {
	const reason = !isVersionId(id, "")
		? "grammar"
		: id === track.pointer_file
			? "pointer_file"
			: servedPinned(track) === "numeric" && !NUMERIC_ID_RE.test(id)
				? "numeric_required"
				: null;
	if (reason !== null)
		throw new ApiError(
			"invalid_version_id",
			reason === "grammar"
				? "The version id must be 1 to 64 characters of A-Z, a-z, 0-9, '.', '_' or '-', starting with a letter or digit."
				: reason === "pointer_file"
					? `The version id must differ from the pointer file name ${track.pointer_file}.`
					: "This track uses numeric pinned paths: the version id must consist of digits only.",
			{ reason, versionId: id },
		);
}

/** POST /tracks/{t}/versions (design 02 §4.1). */
export async function createVersion(
	ctx: Ctx,
	trackId: string,
	input: { version?: string },
	idem?: Idem,
): Promise<{ version: VersionDto }> {
	const { db } = ctx;
	const supplied = input.version;
	const { track, version: used } = await readTrack(
		ctx,
		trackId,
		supplied ?? null,
	);
	const { bucket } = trackBucket(ctx, track);
	const numeric = servedPinned(track) === "numeric";
	if (supplied !== undefined) {
		checkVersionId(track, supplied);
		if (used) throw versionExists(supplied, "id_used", used.state);
	}
	const actor = actorOf(ctx.id);
	for (let attempt = 0; ; attempt++) {
		const id = supplied ?? (await nextId(ctx, track, numeric));
		const { objects } = await listPage(
			bucket,
			objectKey(track.storage_prefix, id, ""),
			null,
			1,
		);
		if (objects.length > 0) throw versionExists(id, "objects_exist");
		const t = now();
		const row: VersionRow = {
			id,
			state: "uploading",
			origin: "uploaded",
			file_count: null,
			total_bytes: null,
			verify_error: null,
			created_by_type: actor.actorType,
			created_by_id: actor.actorId,
			created_at: t,
			frozen_at: null,
			ready_at: null,
			aborted_at: null,
		};
		const dto = toVersionDto(track, row, false);
		try {
			await batch(db, [
				stmt(
					db,
					"INSERT INTO versions (track_id, id, state, origin, created_by_type, created_by_id, created_at) VALUES (?1, ?2, 'uploading', 'uploaded', ?3, ?4, ?5)",
					trackId,
					id,
					actor.actorType,
					actor.actorId,
					t,
				),
				historyStmt(db, {
					trackId,
					actor,
					action: "version.create",
					outcome: "succeeded",
					newValue: id,
					requestId: ctx.requestId,
				}),
				...(idem ? [idem.resultStmt(201, { version: dto })] : []),
			]);
			ctx.log("info", "version.created", { trackId, versionId: id });
			return { version: dto };
		} catch (e) {
			if (!isUniqueViolation(e, "versions.")) throw e;
			if (supplied !== undefined) {
				const again = await loadTrack(ctx, trackId, supplied);
				throw versionExists(supplied, "id_used", again.version?.state);
			}
			if (attempt >= 2) throw e;
		}
	}
}

const servedPinned = (t: TrackRow) => servedConfig(t).delivery.pinnedPaths;

async function nextId(
	ctx: Ctx,
	track: TrackRow,
	numeric: boolean,
): Promise<string> {
	if (!numeric) return generatedVersionId(now());
	const r = await one<{ n: number }>(
		ctx.db,
		`SELECT COALESCE(MAX(CAST(id AS INTEGER)), 0) AS n FROM versions
		 WHERE track_id = ?1 AND id NOT GLOB '*[^0-9]*' AND length(id) <= 15`,
		track.id,
	);
	const p = track.pointer_value;
	const fromPointer =
		p !== null && /^[0-9]{1,15}$/.test(p) ? Number.parseInt(p, 10) : 0;
	return String(Math.max(r?.n ?? 0, fromPointer) + 1);
}

/** GET /tracks/{t}/versions: newest first, keyset [createdAt, id]; no R2 call. */
export async function listVersions(
	ctx: Ctx,
	trackId: string,
	cursor: string | undefined,
	limit: number,
): Promise<Page<VersionDto>> {
	const after = decodeCursor(cursor, 2);
	const { track } = await loadTrack(ctx, trackId);
	const rows = await all<VersionRow & { has_index: number }>(
		ctx.db,
		`SELECT v.*, EXISTS (SELECT 1 FROM version_files f WHERE f.track_id = v.track_id AND f.version_id = v.id AND f.path = ?4) AS has_index
		 FROM versions v
		 WHERE v.track_id = ?1 AND (v.created_at, v.id) < (?2, ?3)
		 ORDER BY v.created_at DESC, v.id DESC LIMIT ?5`,
		trackId,
		after ? Number(after[0]) : Number.MAX_SAFE_INTEGER,
		after ? String(after[1]) : "",
		servedConfig(track).delivery.indexFile ?? "",
		limit + 1,
	);
	const page = toPage(rows, limit, (r) => [r.created_at, r.id]);
	return {
		items: page.items.map((r) => toVersionDto(track, r, r.has_index === 1)),
		nextCursor: page.nextCursor,
	};
}

/** GET /tracks/{t}/versions/{v}: the version and its unfinished finalize / abort / import. */
export async function getVersion(
	ctx: Ctx,
	trackId: string,
	versionId: string,
): Promise<{ version: VersionDto; operation: OperationDto | null }> {
	const op = await getRunningOperation(
		ctx.db,
		`version:${trackId}/${versionId}`,
	);
	return withVersion(ctx, trackId, versionId, op);
}

/** The current version DTO next to `op`. */
async function withVersion(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	op: OperationRow | null,
): Promise<{ version: VersionDto; operation: OperationDto | null }> {
	const { track, version } = await loadTrack(ctx, trackId, versionId);
	const index = servedConfig(track).delivery.indexFile;
	const hasIndex =
		index !== null &&
		(await one(
			ctx.db,
			"SELECT 1 FROM version_files WHERE track_id = ?1 AND version_id = ?2 AND path = ?3",
			trackId,
			versionId,
			index,
		)) !== null;
	return {
		version: toVersionDto(track, version as VersionRow, hasIndex),
		operation: op && toOperationDto(op),
	};
}

type FileRow = {
	path: string;
	size: number;
	content_type: string | null;
	upload_mode: FileDto["mode"];
	upload_id: string | null;
	part_size: number | null;
	part_count: number | null;
	state: "pending" | "complete" | "aborted";
};

/** API file status (design 02 §3.2). */
export function fileStatus(
	state: FileRow["state"],
	versionState: VersionRow["state"],
): FileDto["status"] {
	if (state === "complete" || versionState === "ready") return "uploaded";
	return state === "aborted" ? "aborted" : "pending";
}

/** GET /tracks/{t}/versions/{v}/files: keyset [path], byte order; no R2 call. */
export async function listFiles(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	cursor: string | undefined,
	limit: number,
): Promise<Page<FileDto>> {
	const after = decodeCursor(cursor, 1);
	const { track, version } = await loadTrack(ctx, trackId, versionId);
	const v = version as VersionRow;
	const { route, delivery } = servedConfig(track);
	const rows = await all<FileRow>(
		ctx.db,
		`SELECT path, size, content_type, upload_mode, upload_id, part_size, part_count, state
		 FROM version_files WHERE track_id = ?1 AND version_id = ?2 AND path > ?3 ORDER BY path LIMIT ?4`,
		trackId,
		versionId,
		after ? String(after[0]) : "",
		limit + 1,
	);
	const page = toPage(rows, limit, (r) => [r.path]);
	return {
		items: page.items.map((r) => ({
			path: r.path,
			size: r.size,
			contentType: r.content_type,
			mode: r.upload_mode,
			status: fileStatus(r.state, v.state),
			uploadId: r.upload_id,
			partSize: r.part_size,
			partCount: r.part_count,
			urls: {
				pinned: fileUrl(route, delivery, r.path, v.id),
				stable: fileUrl(route, delivery, r.path),
			},
		})),
		nextCursor: page.nextCursor,
	};
}

// ---- Finalize and abort (design 02 §7, §8) ----

const target = (trackId: string, versionId: string) =>
	`version:${trackId}/${versionId}`;

const stateConflict = (
	versionId: string,
	v: VersionRow,
	action: string,
	reason?: string,
) =>
	new ApiError(
		"version_state_conflict",
		`Version ${versionId} is ${v.origin === "imported" ? "imported" : reason === "active" ? "the active version" : v.state} and cannot be ${action}.`,
		{ versionId, state: v.state, ...(reason !== undefined && { reason }) },
	);

/** Runs one step of the operation and returns it with the reloaded version. */
async function stepAndRespond(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	opId: string,
) {
	return withVersion(ctx, trackId, versionId, await runStep(ctx, opId));
}

/** Idempotent replay (design 02 §1 rule 6): no write, no step; the stored operation and current state. */
async function replay(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	opId: string,
) {
	return withVersion(ctx, trackId, versionId, await getOperation(ctx.db, opId));
}

// F3
const verifyingCond =
	"EXISTS (SELECT 1 FROM versions WHERE track_id = ?1 AND id = ?2 AND origin = 'uploaded' AND state = 'verifying')";

/** POST /tracks/{t}/versions/{v}/finalize (design 02 §7.1). */
export async function finalize(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	idem?: Idem,
): Promise<{ version: VersionDto; operation: OperationDto | null }> {
	const { db } = ctx;
	if (idem?.replayOperationId)
		return replay(ctx, trackId, versionId, idem.replayOperationId);
	for (let attempt = 0; ; attempt++) {
		const { track, version } = await loadTrack(ctx, trackId, versionId);
		const v = version as VersionRow;
		trackBucket(ctx, track);
		if (v.origin === "imported" || v.state === "aborted")
			throw stateConflict(versionId, v, "finalized");
		if (v.state === "ready") return withVersion(ctx, trackId, versionId, null);
		if (
			v.state === "verifying" &&
			v.verify_error !== null &&
			!(JSON.parse(v.verify_error) as { retryable: boolean }).retryable
		)
			throw new ApiError(
				"object_mismatch",
				`Version ${versionId} has objects of the wrong size and can never become ready. Abort it and publish under a new id.`,
				{ versionId },
			);
		if (!v.has_files)
			throw new ApiError(
				"empty_version",
				`Version ${versionId} has no registered files. Register and upload files before finalizing.`,
				{ versionId },
			);
		let opId = newOperationId();
		try {
			await batch(db, [
				// F2: freeze
				stmt(
					db,
					`UPDATE versions SET state = 'verifying', frozen_at = COALESCE(frozen_at, ?3), verify_error = NULL
					 WHERE track_id = ?1 AND id = ?2 AND origin = 'uploaded' AND state IN ('uploading', 'verifying')`,
					trackId,
					versionId,
					now(),
				),
				assertStmt(db, "state", verifyingCond, trackId, versionId),
				operationStmt(
					db,
					{
						id: opId,
						kind: "version_finalize",
						target: target(trackId, versionId),
						trackId,
						versionId,
						input: {},
					},
					ctx,
				),
				...(idem ? [idem.operationStmt(opId)] : []),
			]);
		} catch (e) {
			if (e instanceof AssertFailed && attempt === 0) continue;
			if (!isUniqueViolation(e, "operations.")) throw e;
			const running = await getRunningOperation(db, target(trackId, versionId));
			if (!running) {
				if (attempt === 0) continue;
				throw e;
			}
			if (running.kind !== "version_finalize")
				throw new ApiError(
					"operation_in_progress",
					`Another operation (${running.kind}) is running on version ${versionId}. Wait for it to finish.`,
					{ operationId: running.id },
					1,
				);
			opId = running.id;
			if (idem) await idem.operationStmt(opId).run();
		}
		return stepAndRespond(ctx, trackId, versionId, opId);
	}
}

type FinalizeCursor = {
	after: string;
	total: number;
	ok: number;
	bytes: number;
	missing: number;
	sizeMismatch: number;
	unexpected: number;
	problems: { path: string; problem: string }[];
};

/** version_finalize step (design 02 §7.2): the R2 listing of VP(v) against version_files, window by window. */
async function finalizeStep({
	ctx,
	op,
	budget,
}: StepContext): Promise<StepResult> {
	const { db, cfg } = ctx;
	const trackId = op.trackId;
	const versionId = op.versionId as string;
	budget.take();
	const { track, version } = await loadTrack(ctx, trackId, versionId);
	const v = version as VersionRow;
	if (v.origin !== "uploaded" || v.state !== "verifying")
		return {
			state: "failed",
			error: {
				code: "version_state_conflict",
				message: `Version ${versionId} is ${v.state} and can no longer be verified.`,
				details: { state: v.state },
			},
		};
	const { bucket } = trackBucket(ctx, track);
	const VP = objectKey(track.storage_prefix, versionId, "");
	let c = op.cursor as FinalizeCursor | null;
	if (c === null) {
		budget.take();
		// F4
		const n = await one<{ n: number }>(
			db,
			"SELECT COUNT(*) AS n FROM version_files WHERE track_id = ?1 AND version_id = ?2",
			trackId,
			versionId,
		);
		c = {
			after: "",
			total: n?.n ?? 0,
			ok: 0,
			bytes: 0,
			missing: 0,
			sizeMismatch: 0,
			unexpected: 0,
			problems: [],
		};
	}
	const cur = c;
	const problem = (path: string, p: string) => {
		if (cur.problems.length < 20) cur.problems.push({ path, problem: p });
	};
	const size = tuning.listPageSize;
	let concluded = false;
	let truncated = false;
	for (let i = 0; i < cfg.verifyPagesPerStep && budget.left >= 2; i++) {
		const page = await listPage(
			bucket,
			VP,
			cur.after === "" ? null : VP + cur.after,
			size,
		);
		budget.take();
		const objects = new Map(
			page.objects.map((o) => [o.key.slice(VP.length), o.size]),
		);
		const last = page.objects.at(-1);
		const hi =
			page.truncated && last !== undefined ? last.key.slice(VP.length) : null;
		const rows = await all<{ path: string; size: number }>(
			db,
			hi !== null
				? // F5a
					`SELECT path, size FROM version_files
					 WHERE track_id = ?1 AND version_id = ?2 AND path > ?3 AND path <= ?4 ORDER BY path LIMIT ?5`
				: // F5b
					`SELECT path, size FROM version_files
					 WHERE track_id = ?1 AND version_id = ?2 AND path > ?3 ORDER BY path LIMIT ?4`,
			trackId,
			versionId,
			cur.after,
			...(hi !== null ? [hi, 2 * size + 1] : [2 * size + 1]),
		);
		budget.take();
		for (const r of rows) {
			const s = objects.get(r.path);
			if (s === undefined) {
				cur.missing++;
				problem(r.path, "missing");
			} else if (s !== r.size) {
				cur.sizeMismatch++;
				problem(r.path, "size_mismatch");
			} else {
				cur.ok++;
				cur.bytes += s;
			}
			objects.delete(r.path);
		}
		if (rows.length > 2 * size) {
			// More registered files without an object than a page holds: the window was cut short.
			truncated = true;
			concluded = true;
			break;
		}
		for (const path of objects.keys()) {
			cur.unexpected++;
			problem(path, "unexpected_object");
		}
		cur.after = hi ?? cur.after;
		if (!page.truncated) {
			concluded = true;
			break;
		}
	}
	const progress = {
		done: cur.ok + cur.missing + cur.sizeMismatch,
		total: cur.total,
	};
	if (!concluded) return { state: "running", cursor: cur, progress };

	const actor = {
		actorType: op.actorType as Actor["actorType"],
		actorId: op.actorId,
	};
	const assertVerifying = assertStmt(
		db,
		"state",
		verifyingCond,
		trackId,
		versionId,
	);
	if (cur.missing + cur.sizeMismatch + cur.unexpected === 0) {
		ctx.log("info", "version.finalized", {
			trackId,
			versionId,
			operationId: op.id,
			count: cur.ok,
			bytes: cur.bytes,
		});
		const result = { fileCount: cur.ok, totalBytes: cur.bytes };
		return {
			state: "succeeded",
			cursor: cur,
			progress,
			result,
			commit: [
				assertVerifying,
				// F6
				stmt(
					db,
					`UPDATE versions SET state = 'ready', ready_at = ?3, file_count = ?4, total_bytes = ?5, verify_error = NULL
					 WHERE track_id = ?1 AND id = ?2 AND state = 'verifying'`,
					trackId,
					versionId,
					now(),
					cur.ok,
					cur.bytes,
				),
				historyStmt(db, {
					trackId,
					actor,
					action: "version.finalize",
					outcome: "succeeded",
					newValue: versionId,
					operationId: op.id,
					requestId: ctx.requestId,
					details: result,
				}),
			],
		};
	}
	const retryable = cur.sizeMismatch === 0;
	const counts = {
		missing: cur.missing,
		sizeMismatch: cur.sizeMismatch,
		unexpected: cur.unexpected,
	};
	ctx.log("warn", "version.verify_failed", {
		trackId,
		versionId,
		operationId: op.id,
		count: counts.missing + counts.sizeMismatch + counts.unexpected,
	});
	return {
		state: "failed",
		cursor: cur,
		progress,
		error: {
			code: "verification_failed",
			message: `${counts.missing + counts.sizeMismatch + counts.unexpected} of ${cur.total} files failed verification`,
			details: { retryable, problems: cur.problems },
		},
		commit: [
			assertVerifying,
			// F7
			stmt(
				db,
				"UPDATE versions SET verify_error = ?3 WHERE track_id = ?1 AND id = ?2 AND state = 'verifying'",
				trackId,
				versionId,
				JSON.stringify({
					retryable,
					counts,
					truncated,
					problems: cur.problems,
				}),
			),
			historyStmt(db, {
				trackId,
				actor,
				action: "version.finalize",
				outcome: "failed",
				newValue: versionId,
				operationId: op.id,
				requestId: ctx.requestId,
				details: { retryable, ...counts },
			}),
		],
	};
}

/**
 * POST /tracks/{t}/versions/{v}/abort (design 02 §8.1). Owner decision: uploaded objects are NOT
 * deleted; abort cancels the open multipart sessions and marks their rows.
 */
export async function abort(
	ctx: Ctx,
	trackId: string,
	versionId: string,
	idem?: Idem,
): Promise<{ version: VersionDto; operation: OperationDto | null }> {
	const { db } = ctx;
	if (idem?.replayOperationId)
		return replay(ctx, trackId, versionId, idem.replayOperationId);
	for (let attempt = 0; ; attempt++) {
		const { track, version } = await loadTrack(ctx, trackId, versionId);
		const v = version as VersionRow;
		trackBucket(ctx, track);
		if (v.origin === "imported" || v.state === "ready")
			throw stateConflict(
				versionId,
				v,
				"aborted",
				v.origin === "imported" ? "imported" : "ready",
			);
		if (v.state === "aborted") {
			const running = await getRunningOperation(db, target(trackId, versionId));
			return running
				? stepAndRespond(ctx, trackId, versionId, running.id)
				: withVersion(ctx, trackId, versionId, null);
		}
		if (track.pointer_value === versionId)
			throw stateConflict(versionId, v, "aborted", "active");
		const opId = newOperationId();
		const t = now();
		try {
			await batch(db, [
				supersedeStmt(db, target(trackId, versionId)),
				// A1
				stmt(
					db,
					`UPDATE versions SET state = 'aborted', aborted_at = ?3, frozen_at = COALESCE(frozen_at, ?3)
					 WHERE track_id = ?1 AND id = ?2 AND origin = 'uploaded' AND state IN ('uploading', 'verifying')`,
					trackId,
					versionId,
					t,
				),
				// A2
				assertStmt(
					db,
					"state",
					"EXISTS (SELECT 1 FROM versions WHERE track_id = ?1 AND id = ?2 AND state = 'aborted' AND aborted_at = ?3)",
					trackId,
					versionId,
					t,
				),
				operationStmt(
					db,
					{
						id: opId,
						kind: "version_abort",
						target: target(trackId, versionId),
						trackId,
						versionId,
						input: {},
					},
					ctx,
				),
				historyStmt(db, {
					trackId,
					actor: actorOf(ctx.id),
					action: "version.abort",
					outcome: "succeeded",
					newValue: versionId,
					operationId: opId,
					requestId: ctx.requestId,
					details: { fromState: v.state },
				}),
				...(idem ? [idem.operationStmt(opId)] : []),
			]);
		} catch (e) {
			if (e instanceof AssertFailed && attempt === 0) continue;
			throw e;
		}
		return stepAndRespond(ctx, trackId, versionId, opId);
	}
}

type AbortCursor = { after: string; sessions: number };

/** version_abort step (design 02 §8.2, phase "multipart" only: objects are never deleted). */
async function abortStep({
	ctx,
	op,
	budget,
}: StepContext): Promise<StepResult> {
	const { db } = ctx;
	const trackId = op.trackId;
	const versionId = op.versionId as string;
	budget.take();
	const { track, version } = await loadTrack(ctx, trackId, versionId);
	const v = version as VersionRow;
	if (v.origin !== "uploaded" || v.state !== "aborted")
		return {
			state: "failed",
			error: {
				code: "version_state_conflict",
				message: `Version ${versionId} is ${v.state}; there is nothing to abort.`,
				details: { state: v.state },
			},
		};
	const { bucket } = trackBucket(ctx, track);
	const c = (op.cursor as AbortCursor | null) ?? { after: "", sessions: 0 };
	budget.take();
	const limit = Math.max(1, budget.left - 6);
	// A3: open sessions
	const rows = await all<{ path: string; r2_upload_id: string }>(
		db,
		`SELECT path, r2_upload_id FROM version_files
		 WHERE track_id = ?1 AND version_id = ?2 AND path > ?3 AND upload_mode = 'multipart' AND state = 'pending' AND r2_upload_id IS NOT NULL
		 ORDER BY path LIMIT ?4`,
		trackId,
		versionId,
		c.after,
		limit,
	);
	for (const r of rows) {
		budget.take();
		await abortMultipart(
			bucket,
			objectKey(track.storage_prefix, versionId, r.path),
			r.r2_upload_id,
		);
	}
	const cursor: AbortCursor = {
		after: rows.at(-1)?.path ?? c.after,
		sessions: c.sessions + rows.length,
	};
	const commit =
		rows.length > 0
			? [
					// A4
					stmt(
						db,
						`UPDATE version_files SET state = 'aborted', r2_upload_id = NULL
						 WHERE track_id = ?1 AND version_id = ?2 AND path IN (SELECT value FROM json_each(?3))`,
						trackId,
						versionId,
						JSON.stringify(rows.map((r) => r.path)),
					),
				]
			: [];
	if (rows.length > 0)
		ctx.log("info", "multipart.aborted", {
			trackId,
			versionId,
			operationId: op.id,
			count: rows.length,
		});
	return rows.length === limit
		? { state: "running", cursor, commit }
		: {
				state: "succeeded",
				cursor,
				result: { multipartAborted: cursor.sessions, objectsDeleted: 0 },
				commit,
			};
}

// ---- Import of an existing version prefix (design 02 §9) ----

/** POST /tracks/{t}/imports: registers objects already under VP(id); no R2 write, pointer untouched. */
export async function startImport(
	ctx: Ctx,
	trackId: string,
	input: { version: string },
	idem?: Idem,
): Promise<{ version: VersionDto; operation: OperationDto }> {
	const { db } = ctx;
	const id = input.version;
	if (idem?.replayOperationId)
		return replay(ctx, trackId, id, idem.replayOperationId) as Promise<{
			version: VersionDto;
			operation: OperationDto;
		}>;
	const exists = async (state: string | undefined) =>
		versionExists(
			id,
			"id_used",
			state,
			(await getRunningOperation(db, target(trackId, id)))?.id,
		);
	const { track, version } = await readTrack(ctx, trackId, id);
	const { bucket } = trackBucket(ctx, track);
	checkVersionId(track, id);
	if (version) throw await exists(version.state);
	const VP = objectKey(track.storage_prefix, id, "");
	if ((await listPage(bucket, VP, null, 1)).objects.length === 0)
		throw new ApiError(
			"version_not_found",
			`There are no objects under ${VP} in the bucket. Upload the version there first, or check the id.`,
			{ versionId: id, reason: "no_objects" },
		);
	const opId = newOperationId();
	const actor = actorOf(ctx.id);
	try {
		await batch(db, [
			// I1
			stmt(
				db,
				`INSERT INTO versions (track_id, id, state, origin, created_by_type, created_by_id, created_at, frozen_at)
				 VALUES (?1, ?2, 'verifying', 'imported', ?3, ?4, ?5, ?5)`,
				trackId,
				id,
				actor.actorType,
				actor.actorId,
				now(),
			),
			operationStmt(
				db,
				{
					id: opId,
					kind: "version_import",
					target: target(trackId, id),
					trackId,
					versionId: id,
					input: {},
				},
				ctx,
			),
			...(idem ? [idem.operationStmt(opId)] : []),
		]);
	} catch (e) {
		if (!isUniqueViolation(e, "versions.")) throw e;
		throw await exists((await readTrack(ctx, trackId, id)).version?.state);
	}
	ctx.log("info", "version.import_started", {
		trackId,
		versionId: id,
		operationId: opId,
	});
	return stepAndRespond(ctx, trackId, id, opId) as Promise<{
		version: VersionDto;
		operation: OperationDto;
	}>;
}

type ImportCursor = {
	after: string;
	files: number;
	bytes: number;
	skipped: number;
	problems: { path: string; problem: string }[];
};

/** version_import step (design 02 §9.2): registers each listed object with its size, page by page. */
async function importStep({
	ctx,
	op,
	budget,
}: StepContext): Promise<StepResult> {
	const { db, cfg } = ctx;
	const trackId = op.trackId;
	const versionId = op.versionId as string;
	budget.take();
	const { track, version } = await loadTrack(ctx, trackId, versionId);
	const v = version as VersionRow;
	if (v.origin !== "imported" || v.state !== "verifying")
		return {
			state: "failed",
			error: {
				code: "version_state_conflict",
				message: `Version ${versionId} is ${v.state} and can no longer be imported.`,
				details: { state: v.state },
			},
		};
	const { bucket } = trackBucket(ctx, track);
	const VP = objectKey(track.storage_prefix, versionId, "");
	const pathRules = {
		storagePrefix: track.storage_prefix,
		version: versionId,
		pinned: servedPinned(track),
	};
	const c: ImportCursor = (op.cursor as ImportCursor | null) ?? {
		after: "",
		files: 0,
		bytes: 0,
		skipped: 0,
		problems: [],
	};
	const commit: D1PreparedStatement[] = [];
	let concluded = false;
	for (let i = 0; i < cfg.verifyPagesPerStep && budget.left >= 1; i++) {
		const page = await listPage(
			bucket,
			VP,
			c.after === "" ? null : VP + c.after,
			tuning.listPageSize,
		);
		budget.take();
		const rows: { p: string; s: number }[] = [];
		for (const o of page.objects) {
			const rel = o.key.slice(VP.length);
			const reason = relativePathProblem(rel, pathRules);
			if (reason === null) {
				rows.push({ p: rel, s: o.size });
				c.files++;
				c.bytes += o.size;
			} else {
				c.skipped++;
				if (c.problems.length < 20)
					c.problems.push({
						path: rel.slice(0, 200),
						problem: `invalid_path:${reason}`,
					});
			}
		}
		if (rows.length > 0)
			// I2
			commit.push(
				stmt(
					db,
					`INSERT INTO version_files (track_id, version_id, path, size, content_type, upload_mode, state, created_at)
					 SELECT ?1, ?2, j.value ->> 'p', j.value ->> 's', '', 'imported', 'complete', ?4 FROM json_each(?3) j WHERE true
					 ON CONFLICT DO NOTHING`,
					trackId,
					versionId,
					JSON.stringify(rows),
					now(),
				),
			);
		c.after = page.objects.at(-1)?.key.slice(VP.length) ?? c.after;
		if (!page.truncated) {
			concluded = true;
			break;
		}
	}
	const progress = { done: c.files, total: null };
	if (!concluded) return { state: "running", cursor: c, progress, commit };
	const actor = {
		actorType: op.actorType as Actor["actorType"],
		actorId: op.actorId,
	};
	const event = {
		trackId,
		actor,
		action: "version.import" as const,
		newValue: versionId,
		operationId: op.id,
		requestId: op.requestId,
	};
	if (c.files === 0) {
		ctx.log("warn", "version.import_failed", {
			trackId,
			versionId,
			operationId: op.id,
			count: c.skipped,
		});
		return {
			state: "failed",
			cursor: c,
			progress,
			error: {
				code: "empty_version",
				message: `None of the ${c.skipped} objects under ${VP} can be served as a public path; nothing was imported.`,
				details: { problems: c.problems },
			},
			commit: [
				...commit,
				// I4
				stmt(
					db,
					`UPDATE versions SET state = 'aborted', aborted_at = ?3, verify_error = ?4
					 WHERE track_id = ?1 AND id = ?2 AND origin = 'imported' AND state = 'verifying'`,
					trackId,
					versionId,
					now(),
					JSON.stringify({
						retryable: false,
						counts: { missing: 0, sizeMismatch: 0, unexpected: 0 },
						truncated: false,
						problems: [
							{ path: "", problem: "no_importable_objects" },
							...c.problems.slice(0, 19),
						],
					}),
				),
				historyStmt(db, {
					...event,
					outcome: "failed",
					details: { versionOrigin: "imported" },
				}),
			],
		};
	}
	const result = {
		fileCount: c.files,
		totalBytes: c.bytes,
		skipped: c.skipped,
		problems: c.problems,
	};
	ctx.log("info", "version.imported", {
		trackId,
		versionId,
		operationId: op.id,
		count: c.files,
		bytes: c.bytes,
	});
	return {
		state: "succeeded",
		cursor: c,
		progress,
		result,
		commit: [
			...commit,
			// I3
			stmt(
				db,
				`UPDATE versions SET state = 'ready', ready_at = ?3, file_count = ?4, total_bytes = ?5
				 WHERE track_id = ?1 AND id = ?2 AND origin = 'imported' AND state = 'verifying'`,
				trackId,
				versionId,
				now(),
				c.files,
				c.bytes,
			),
			historyStmt(db, {
				...event,
				outcome: "succeeded",
				details: { versionOrigin: "imported", ...result },
			}),
		],
	};
}

registerStep("version_finalize", finalizeStep, (op) => [op.target]);
registerStep("version_abort", abortStep, (op) => [op.target]);
registerStep("version_import", importStep, (op) => [op.target]);
