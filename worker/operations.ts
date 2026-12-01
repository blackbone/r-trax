import type { OperationDto } from "./api/schemas";
import { actorOf } from "./auth";
import { AssertFailed, assertStmt, batch, now, one, run, stmt } from "./db";
import { type Ctx, LIMITS } from "./env";
import { ApiError, type ErrorBody } from "./errors";
import { errorFields } from "./log";

export type OperationKind =
	| "track_apply"
	| "version_finalize"
	| "version_abort"
	| "version_import"
	| "activation";
export type OperationState = "running" | "succeeded" | "failed" | "conflict";
export type OperationRow = {
	id: string;
	kind: OperationKind;
	target: string;
	state: OperationState;
	trackId: string;
	versionId: string | null;
	actorType: string;
	actorId: string;
	requestId: string;
	input: unknown;
	cursor: unknown;
	progressDone: number;
	progressTotal: number | null;
	result: unknown;
	error: ErrorBody | null;
	retryAt: number | null;
	attempts: number;
	createdAt: number;
	updatedAt: number;
	finishedAt: number | null;
};
export type Lease = {
	scope: string;
	generation: number;
	holder: string;
	expiresAt: number;
};

export class BudgetExhausted extends Error {
	constructor() {
		super("step budget exhausted");
		this.name = "BudgetExhausted";
	}
}

/** Work units of one invocation (architecture §5.9). */
export class Budget {
	#left: number;
	constructor(units: number) {
		this.#left = units;
	}
	take(n = 1): void {
		if (this.#left < n) throw new BudgetExhausted();
		this.#left -= n;
	}
	get left(): number {
		return this.#left;
	}
}

export type StepContext = {
	ctx: Ctx;
	op: OperationRow;
	leases: Lease[];
	budget: Budget;
};
export type StepResult = {
	state: OperationState;
	cursor?: unknown;
	progress?: { done: number; total: number | null };
	result?: unknown;
	error?: Omit<ErrorBody, "requestId">;
	retryAfterSeconds?: number;
	commit?: D1PreparedStatement[];
};
export type StepFn = (s: StepContext) => Promise<StepResult>;

const steps = new Map<
	OperationKind,
	{ fn: StepFn; scopes: (op: OperationRow) => string[] }
>();

export function registerStep(
	kind: OperationKind,
	fn: StepFn,
	leaseScopes: (op: OperationRow) => string[],
): void {
	steps.set(kind, { fn, scopes: leaseScopes });
}

const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
const parse = (v: string | null) => (v === null ? null : JSON.parse(v));

export function operationStmt(
	db: D1Database,
	op: {
		id: string;
		kind: OperationKind;
		target: string;
		trackId: string;
		versionId?: string;
		input: unknown;
	},
	ctx: Ctx,
): D1PreparedStatement {
	const a = actorOf(ctx.id);
	return stmt(
		db,
		"INSERT INTO operations (id, kind, target, state, track_id, version_id, actor_type, actor_id, request_id, input, created_at, updated_at) VALUES (?1, ?2, ?3, 'running', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
		op.id,
		op.kind,
		op.target,
		op.trackId,
		op.versionId ?? null,
		a.actorType,
		a.actorId,
		ctx.requestId,
		JSON.stringify(op.input ?? null),
		now(),
	);
}

/** The running operation on `target` → failed / superseded. */
export function supersedeStmt(
	db: D1Database,
	target: string,
): D1PreparedStatement {
	return stmt(
		db,
		"UPDATE operations SET state = 'failed', error = ?2, finished_at = ?3, updated_at = ?3 WHERE target = ?1 AND state = 'running'",
		target,
		JSON.stringify({
			code: "superseded",
			message: "A newer operation on the same target replaced this one.",
		}),
		now(),
	);
}

export type OperationDbRow = {
	id: string;
	kind: OperationKind;
	target: string;
	state: OperationState;
	track_id: string;
	version_id: string | null;
	actor_type: string;
	actor_id: string;
	request_id: string;
	input: string;
	cursor: string | null;
	progress_done: number;
	progress_total: number | null;
	result: string | null;
	error: string | null;
	retry_at: number | null;
	attempts: number;
	created_at: number;
	updated_at: number;
	finished_at: number | null;
};

export function toRow(r: OperationDbRow): OperationRow {
	return {
		id: r.id,
		kind: r.kind,
		target: r.target,
		state: r.state,
		trackId: r.track_id,
		versionId: r.version_id,
		actorType: r.actor_type,
		actorId: r.actor_id,
		requestId: r.request_id,
		input: parse(r.input),
		cursor: parse(r.cursor),
		progressDone: r.progress_done,
		progressTotal: r.progress_total,
		result: parse(r.result),
		error: parse(r.error),
		retryAt: r.retry_at,
		attempts: r.attempts,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
		finishedAt: r.finished_at,
	};
}

export async function getOperation(
	db: D1Database,
	id: string,
): Promise<OperationRow | null> {
	const r = await one<OperationDbRow>(
		db,
		"SELECT * FROM operations WHERE id = ?1",
		id,
	);
	return r && toRow(r);
}

export async function getRunningOperation(
	db: D1Database,
	target: string,
): Promise<OperationRow | null> {
	const r = await one<OperationDbRow>(
		db,
		"SELECT * FROM operations WHERE target = ?1 AND state = 'running'",
		target,
	);
	return r && toRow(r);
}

/** All scopes in ONE db.batch; null (and nothing held) when any is busy. */
export async function acquireLeases(
	db: D1Database,
	scopes: string[],
	holder: string,
): Promise<Lease[] | null> {
	if (scopes.length === 0) return [];
	const t = now();
	const expiresAt = t + LIMITS.leaseTtlMs;
	const res = await db.batch(
		scopes.map((scope) =>
			stmt(
				db,
				`INSERT INTO leases (scope, generation, holder, expires_at) VALUES (?1, 1, ?2, ?3)
				 ON CONFLICT (scope) DO UPDATE SET generation = leases.generation + 1, holder = ?2, expires_at = ?3
				 WHERE leases.holder IS NULL OR leases.expires_at <= ?4
				 RETURNING generation`,
				scope,
				holder,
				expiresAt,
				t,
			),
		),
	);
	const leases = res.map((r, i) => {
		const g = (r.results[0] as { generation: number } | undefined)?.generation;
		return g === undefined
			? null
			: { scope: scopes[i], generation: g, holder, expiresAt };
	});
	if (leases.every((l) => l !== null)) return leases as Lease[];
	const taken = leases.filter((l) => l !== null);
	if (taken.length > 0)
		await run(
			db,
			"UPDATE leases SET holder = NULL, expires_at = NULL WHERE holder = ?1 AND scope IN (SELECT value FROM json_each(?2))",
			holder,
			JSON.stringify(taken.map((l) => l.scope)),
		);
	return null;
}

export function leaseAssert(db: D1Database, lease: Lease): D1PreparedStatement {
	return assertStmt(
		db,
		"lease",
		"EXISTS (SELECT 1 FROM leases WHERE scope = ?1 AND generation = ?2 AND holder = ?3)",
		lease.scope,
		lease.generation,
		lease.holder,
	);
}

export function releaseStmt(db: D1Database, lease: Lease): D1PreparedStatement {
	return stmt(
		db,
		"UPDATE leases SET holder = NULL, expires_at = NULL WHERE scope = ?1 AND generation = ?2",
		lease.scope,
		lease.generation,
	);
}

const RETRYABLE = new Set(["rate_limited", "provider_unavailable"]);

const inProgress = (operationId: string) =>
	new ApiError(
		"operation_in_progress",
		"Another step of this operation is running. Retry in a moment.",
		{ operationId },
		1,
	);

/** One step of an operation (architecture §5.7). */
export async function runStep(
	ctx: Ctx,
	operationId: string,
	budget: Budget = new Budget(ctx.cfg.stepBudget),
): Promise<OperationRow> {
	const { db } = ctx;
	const load = async () => {
		const op = await getOperation(db, operationId);
		if (!op)
			throw new ApiError(
				"operation_not_found",
				`Operation ${operationId} does not exist.`,
			);
		return op;
	};
	let op = await load();
	if (op.state !== "running" || (op.retryAt !== null && op.retryAt > now()))
		return op;
	const step = steps.get(op.kind);
	if (!step) throw new Error(`no step registered for ${op.kind}`);

	const scopes = step.scopes(op);
	let leases = await acquireLeases(db, scopes, op.id);
	for (let i = 0; leases === null && i < 3; i++) {
		await scheduler.wait(200);
		leases = await acquireLeases(db, scopes, op.id);
	}
	if (leases === null) throw inProgress(op.id);
	const held = leases;
	const release = () =>
		held.length > 0
			? db.batch(held.map((l) => releaseStmt(db, l)))
			: Promise.resolve();

	await run(
		db,
		"UPDATE operations SET attempts = attempts + 1, updated_at = ?2 WHERE id = ?1",
		op.id,
		now(),
	);
	op = await load();
	const started = now();

	let r: StepResult;
	try {
		r = await step.fn({ ctx, op, leases: held, budget });
	} catch (e) {
		if (e instanceof BudgetExhausted) r = { state: "running" };
		else if (e instanceof ApiError && RETRYABLE.has(e.code))
			r = {
				state: "running",
				error: { code: e.code, message: e.message, details: e.details },
				retryAfterSeconds: e.retryAfterSeconds,
			};
		else {
			ctx.log("error", "operation.step", {
				operationId: op.id,
				errorCode: "internal_error",
				...errorFields(e),
			});
			await release();
			await run(
				db,
				"UPDATE operations SET error = ?2, updated_at = ?3 WHERE id = ?1 AND state = 'running'",
				op.id,
				JSON.stringify({
					code: "internal_error",
					message: "Internal error",
					requestId: ctx.requestId,
				}),
				now(),
			);
			return load();
		}
	}

	const t = now();
	const terminal = r.state !== "running";
	try {
		await batch(db, [
			...held.map((l) => leaseAssert(db, l)),
			assertStmt(
				db,
				"state",
				"EXISTS (SELECT 1 FROM operations WHERE id = ?1 AND state = 'running')",
				op.id,
			),
			...(r.commit ?? []),
			stmt(
				db,
				`UPDATE operations SET state = ?2, cursor = ?3, progress_done = ?4, progress_total = ?5, result = ?6,
				 error = ?7, retry_at = ?8, updated_at = ?9, finished_at = ?10 WHERE id = ?1 AND state = 'running'`,
				op.id,
				r.state,
				r.cursor === undefined ? json(op.cursor) : json(r.cursor),
				r.progress?.done ?? op.progressDone,
				r.progress ? r.progress.total : op.progressTotal,
				json(r.result),
				r.error
					? JSON.stringify({ ...r.error, requestId: ctx.requestId })
					: null,
				r.retryAfterSeconds ? t + r.retryAfterSeconds * 1000 : null,
				t,
				terminal ? t : null,
			),
			...held.map((l) => releaseStmt(db, l)),
		]);
	} catch (e) {
		if (!(e instanceof AssertFailed)) {
			await release();
			throw e;
		}
		if (e.kind === "lease_lost") throw inProgress(op.id);
		await release();
		return load();
	}
	ctx.log("info", "operation.step", {
		operationId: op.id,
		trackId: op.trackId,
		attempt: op.attempts,
		state: r.state,
		errorCode: r.error?.code,
		durationMs: t - op.createdAt,
		stepMs: t - started,
	});
	return load();
}

const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString();

export function toOperationDto(op: OperationRow): OperationDto {
	const wait = op.retryAt === null ? 0 : op.retryAt - now();
	return {
		id: op.id,
		kind: op.kind,
		state: op.state,
		trackId: op.trackId,
		versionId: op.versionId,
		progress:
			op.progressDone === 0 && op.progressTotal === null
				? null
				: { done: op.progressDone, total: op.progressTotal },
		result: op.result ?? null,
		error: op.error && {
			code: op.error.code,
			message: op.error.message,
			...(op.error.details !== undefined && { details: op.error.details }),
		},
		retryAfterSeconds:
			op.state === "running" && wait > 0 ? Math.ceil(wait / 1000) : null,
		createdAt: iso(op.createdAt) as string,
		updatedAt: iso(op.updatedAt) as string,
		finishedAt: iso(op.finishedAt),
	};
}
