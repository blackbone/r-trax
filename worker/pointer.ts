// Current pointer, drift and activation (design 02 §10–§11). No Cloudflare REST call is made here.
import type {
	ActivationInput,
	CurrentDto,
	OperationDto,
	VersionDto,
} from "./api/schemas";
import {
	AssertFailed,
	assertStmt,
	batch,
	isUniqueViolation,
	now,
	one,
	stmt,
} from "./db";
import { type Actor, type Ctx, LIMITS } from "./env";
import { ApiError, type ErrorBody } from "./errors";
import { historyStmt } from "./history";
import type { Idem } from "./idempotency";
import { newOperationId } from "./ids";
import {
	getOperation,
	getRunningOperation,
	type OperationRow,
	operationStmt,
	registerStep,
	runStep,
	type StepContext,
	type StepResult,
	toOperationDto,
} from "./operations";
import { publicUrls } from "./paths";
import { isVersionId, pointerKey } from "./shared/route.js";
import { type PointerObject, readPointer, writePointer } from "./storage";
import {
	loadTrack,
	servedConfig,
	type TrackRow,
	trackBucket,
} from "./versions";

const pointerTarget = (trackId: string) => `pointer:${trackId}`;
const PK = (t: TrackRow) => pointerKey(t.storage_prefix, t.pointer_file);
const trimmed = (p: PointerObject | null) =>
	p ? p.raw.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "").slice(0, 256) : null;
const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString();

type Observed = {
	version: string | null;
	revision: number;
	etag: string | null;
};

// P4 / P5: commit an own write.  P1 / P2: record an external observation.
function recordStmts(
	ctx: Ctx,
	track: TrackRow,
	value: string | null,
	etag: string | null,
	source: "service" | "external",
): D1PreparedStatement[] {
	const { db } = ctx;
	const rev = track.pointer_revision;
	return [
		// Fails when another request already committed this or any other change.
		assertStmt(
			db,
			"state",
			"EXISTS (SELECT 1 FROM tracks WHERE id = ?1 AND pointer_revision = ?2)",
			track.id,
			rev,
		),
		stmt(
			db,
			`UPDATE tracks SET pointer_revision = pointer_revision + 1, pointer_value = ?2, pointer_etag = ?3,
			 pointer_source = ?6, pointer_observed_at = ?4 WHERE id = ?1 AND pointer_revision = ?5`,
			track.id,
			value,
			etag,
			now(),
			rev,
			source,
		),
		assertStmt(
			db,
			"state",
			"EXISTS (SELECT 1 FROM tracks WHERE id = ?1 AND pointer_revision = ?2 + 1 AND pointer_etag IS ?3 AND pointer_source = ?4)",
			track.id,
			rev,
			etag,
			source,
		),
	];
}

/**
 * Design 02 §10.2, the only place where an external change is recorded. Returns the statements that
 * record a change (none when the etag is unchanged), or the running activation that wrote the object.
 */
async function observe(
	ctx: Ctx,
	track: TrackRow,
	p: PointerObject | null,
): Promise<{ commit: D1PreparedStatement[]; pending: string | null }> {
	const etag = p?.etag ?? null;
	if (etag === track.pointer_etag) return { commit: [], pending: null };
	const value = trimmed(p);
	const revision = track.pointer_revision + 1;
	if (p?.operationId) {
		// P6
		const op = await one<{
			id: string;
			state: string;
			actor_type: Actor["actorType"];
			actor_id: string;
			request_id: string;
			error: string | null;
		}>(
			ctx.db,
			"SELECT id, state, actor_type, actor_id, request_id, error FROM operations WHERE id = ?1 AND track_id = ?2 AND kind = 'activation'",
			p.operationId,
			track.id,
		);
		if (op?.state === "running") return { commit: [], pending: op.id };
		if (
			op?.state === "failed" &&
			op.error !== null &&
			JSON.parse(op.error).code === "interrupted"
		)
			return {
				pending: null,
				commit: [
					...recordStmts(ctx, track, value, etag, "service"),
					historyStmt(ctx.db, {
						trackId: track.id,
						actor: { actorType: op.actor_type, actorId: op.actor_id },
						action: "pointer.activate",
						outcome: "succeeded",
						oldValue: track.pointer_value,
						newValue: value,
						revision,
						operationId: op.id,
						requestId: op.request_id,
						details: { late: true },
					}),
				],
			};
	}
	ctx.log("warn", "pointer.external_change", { trackId: track.id });
	return {
		pending: null,
		commit: [
			...recordStmts(ctx, track, value, etag, "external"),
			historyStmt(ctx.db, {
				trackId: track.id,
				actor: { actorType: "external", actorId: "unknown" },
				action: "pointer.external_change",
				outcome: "succeeded",
				oldValue: track.pointer_value,
				newValue: value,
				revision,
				requestId: ctx.requestId,
			}),
		],
	};
}

/** Commits an observation; a no-op when a concurrent request already recorded a change. */
async function record(ctx: Ctx, commit: D1PreparedStatement[]) {
	try {
		if (commit.length > 0) await batch(ctx.db, commit);
	} catch (e) {
		if (!(e instanceof AssertFailed)) throw e;
	}
}

/** CurrentDto from the track row (+ P7); `live` overrides the value of an unconfirmed own write. */
async function toCurrentDto(
	ctx: Ctx,
	track: TrackRow,
	live?: { value: string | null; etag: string; pending: string },
): Promise<CurrentDto> {
	const value = live ? live.value : track.pointer_value;
	// P7
	const r = await one<{
		version_state: VersionDto["state"] | null;
		previous: string | null;
	}>(
		ctx.db,
		`WITH prev AS (SELECT old_value AS id FROM history
		  WHERE track_id = ?1 AND action = 'pointer.activate' AND outcome = 'succeeded' ORDER BY id DESC LIMIT 1)
		 SELECT (SELECT state FROM versions WHERE track_id = ?1 AND id = ?2) AS version_state,
		  (SELECT v.id FROM prev JOIN versions v ON v.track_id = ?1 AND v.id = prev.id AND v.state = 'ready' AND v.id IS NOT ?2) AS previous`,
		track.id,
		value,
	);
	const source = live ? "service" : track.pointer_source;
	const { route, delivery } = servedConfig(track);
	return {
		trackId: track.id,
		version: value,
		valid: value !== null && isVersionId(value, track.pointer_file),
		versionState: r?.version_state ?? null,
		revision: track.pointer_revision,
		etag: live ? live.etag : track.pointer_etag,
		source,
		drift: source === "external",
		pendingOperationId: live?.pending ?? null,
		previousVersion: r?.previous ?? null,
		observedAt: iso(track.pointer_observed_at),
		urls: { stableTemplate: publicUrls(route, delivery).stableTemplate },
	};
}

/** GET /tracks/{t}/current (design 02 §10.1): one R2 read; records an external change. */
export async function getCurrent(
	ctx: Ctx,
	trackId: string,
): Promise<CurrentDto> {
	const { track } = await loadTrack(ctx, trackId);
	const { bucket } = trackBucket(ctx, track);
	const p = await readPointer(bucket, PK(track));
	const o = await observe(ctx, track, p);
	if (o.pending !== null && p !== null)
		return toCurrentDto(ctx, track, {
			value: trimmed(p),
			etag: p.etag,
			pending: o.pending,
		});
	if (o.commit.length === 0) return toCurrentDto(ctx, track);
	await record(ctx, o.commit);
	return toCurrentDto(ctx, (await loadTrack(ctx, trackId)).track);
}

/** The HTTP outcome of an activation operation (design 02 §11.1 step 4). */
async function respond(
	ctx: Ctx,
	trackId: string,
	op: OperationRow,
): Promise<{ current: CurrentDto; operation: OperationDto }> {
	if (
		(op.state === "failed" && op.error?.code !== "interrupted") ||
		op.state === "conflict"
	) {
		const e: Omit<ErrorBody, "requestId"> = op.error ?? {
			code: "internal_error",
			message: "Internal error",
		};
		throw new ApiError(e.code, e.message, {
			...e.details,
			operationId: op.id,
		});
	}
	const { track } = await loadTrack(ctx, trackId);
	return {
		current: await toCurrentDto(ctx, track),
		operation: toOperationDto(op),
	};
}

/** POST /tracks/{t}/activations (design 02 §11.1); rollback is the same call with an older version. */
export async function activate(
	ctx: Ctx,
	trackId: string,
	input: ActivationInput,
	idem?: Idem,
): Promise<{ current: CurrentDto; operation: OperationDto }> {
	const { db } = ctx;
	if (idem?.replayOperationId)
		return respond(
			ctx,
			trackId,
			(await getOperation(db, idem.replayOperationId)) as OperationRow,
		);
	const { track, version } = await loadTrack(ctx, trackId, input.version);
	if (version?.state !== "ready")
		throw new ApiError(
			"version_not_ready",
			`Version ${input.version} is ${version?.state} and cannot be activated. Finalize it first.`,
			{ versionId: input.version, state: version?.state },
		);
	trackBucket(ctx, track);
	const opId = newOperationId();
	for (let attempt = 0; ; attempt++) {
		try {
			// The intent record.
			await batch(db, [
				operationStmt(
					db,
					{
						id: opId,
						kind: "activation",
						target: pointerTarget(trackId),
						trackId,
						versionId: input.version,
						input,
					},
					ctx,
				),
				...(idem ? [idem.operationStmt(opId)] : []),
			]);
			break;
		} catch (e) {
			if (!isUniqueViolation(e, "operations.")) throw e;
			const running = await getRunningOperation(db, pointerTarget(trackId));
			if (attempt > 0)
				throw new ApiError(
					"operation_in_progress",
					`Another activation of track ${trackId} is unfinished. Retry in a moment.`,
					running ? { operationId: running.id } : undefined,
					1,
				);
			// Settles an unfinished activation (never with a late write), then retries once.
			if (running) await runStep(ctx, running.id);
		}
	}
	return respond(ctx, trackId, await runStep(ctx, opId));
}

/** activation step (design 02 §11.2): single step; a resumed attempt never writes the pointer. */
async function activationStep({
	ctx,
	op,
	budget,
}: StepContext): Promise<StepResult> {
	const { db } = ctx;
	const input = op.input as ActivationInput;
	const resumed = op.attempts > 1 || now() - op.createdAt > LIMITS.leaseTtlMs;
	budget.take(4);
	const { track, version } = await loadTrack(ctx, op.trackId, input.version);
	const { bucket } = trackBucket(ctx, track);
	const key = PK(track);
	const actor = {
		actorType: op.actorType as Actor["actorType"],
		actorId: op.actorId,
	};
	const event = {
		trackId: track.id,
		actor,
		action: "pointer.activate" as const,
		newValue: input.version,
		operationId: op.id,
		requestId: op.requestId,
	};
	const success = (etag: string): StepResult => {
		const revision = track.pointer_revision + 1;
		ctx.log("info", "activation.committed", {
			trackId: track.id,
			versionId: input.version,
			operationId: op.id,
			durationMs: now() - op.createdAt,
		});
		return {
			state: "succeeded",
			result: {
				changed: true,
				from: track.pointer_value,
				to: input.version,
				revision,
				propagation: propagation(track),
			},
			commit: [
				...recordStmts(ctx, track, input.version, etag, "service"),
				historyStmt(db, {
					...event,
					outcome: "succeeded",
					oldValue: track.pointer_value,
					revision,
					details: {
						versionOrigin: version?.origin,
						...(resumed && { resumed: true }),
					},
				}),
			],
		};
	};
	const stale = (current: Observed): StepResult => {
		ctx.log("warn", "activation.failed", {
			trackId: track.id,
			operationId: op.id,
			errorCode: "stale_revision",
		});
		return {
			state: "failed",
			error: {
				code: "stale_revision",
				message: "The pointer changed since it was read",
				details: { current },
			},
			commit: [
				historyStmt(db, {
					...event,
					outcome: "failed",
					oldValue: current.version,
					revision: current.revision,
					details: {
						code: "stale_revision",
						expectedRevision: input.expectedRevision,
					},
				}),
			],
		};
	};
	const observed = (p: PointerObject | null): Observed => ({
		version: trimmed(p),
		revision: track.pointer_revision + 1,
		etag: p?.etag ?? null,
	});

	const p = await readPointer(bucket, key);
	if (p?.operationId === op.id) return success(p.etag);
	if ((p?.etag ?? null) !== track.pointer_etag) {
		// Recorded on its own: a concurrent GET current may already have recorded it.
		await record(ctx, (await observe(ctx, track, p)).commit);
		if (!resumed) return stale(observed(p));
		const current = observed(p);
		return {
			state: "conflict",
			error: {
				code: "pointer_conflict",
				message:
					"The pointer was changed by someone else while this activation was unfinished; check the current value and activate again if needed",
				details: { current },
			},
			commit: [
				historyStmt(db, {
					...event,
					outcome: "conflict",
					oldValue: track.pointer_value,
				}),
			],
		};
	}
	if (resumed)
		return {
			state: "failed",
			error: {
				code: "interrupted",
				message:
					"The activation was interrupted before the pointer was written; submit it again",
			},
			commit: [
				historyStmt(db, {
					...event,
					outcome: "interrupted",
					oldValue: track.pointer_value,
					revision: track.pointer_revision,
				}),
			],
		};
	if (
		input.expectedRevision !== track.pointer_revision ||
		input.expectedPointerEtag !== track.pointer_etag
	)
		return stale({
			version: track.pointer_value,
			revision: track.pointer_revision,
			etag: track.pointer_etag,
		});
	if (track.pointer_value === input.version)
		return {
			state: "succeeded",
			result: {
				changed: false,
				from: input.version,
				to: input.version,
				revision: track.pointer_revision,
				propagation: propagation(track),
			},
		};
	const w = await writePointer(
		bucket,
		key,
		input.version,
		input.expectedPointerEtag,
		op.id,
	);
	if (w) return success(w.etag);
	const p2 = await readPointer(bucket, key);
	if (p2?.operationId === op.id) return success(p2.etag);
	await record(ctx, (await observe(ctx, track, p2)).commit);
	return stale(observed(p2));
}

/** "Written" vs "served everywhere": Snippet mode caches the pointer for pointerTtlSeconds. */
function propagation(track: TrackRow) {
	return {
		mode: track.live_mode,
		maxDelaySeconds:
			track.live_mode === "snippet" && track.live_config !== null
				? (JSON.parse(track.live_config).delivery.pointerTtlSeconds as number)
				: 0,
	};
}

registerStep("activation", activationStep, (op) => [pointerTarget(op.trackId)]);
