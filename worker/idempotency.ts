import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./api/app";
import { now, one, run, stmt } from "./db";
import { LIMITS } from "./env";
import { ApiError } from "./errors";

export type Idem = {
	/** Non-null on a replay of a request that created an operation: the handler skips its write path and builds its normal response from current state. */
	replayOperationId: string | null;
	/** Binds the key to the operation; goes into the batch that inserts the operation. */
	operationStmt(operationId: string): D1PreparedStatement;
	/** Marks the key completed with a stored response; goes into the batch of the domain write of a handler that creates no operation. */
	resultStmt(status: number, body: unknown): D1PreparedStatement;
};

type KeyRow = {
	fingerprint: string;
	state: "started" | "completed";
	status: number | null;
	response: string | null;
	operation_id: string | null;
	created_at: number;
	expires_at: number;
};

const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const WHERE = "actor = ?1 AND scope = ?2 AND key = ?3";

async function sha256Hex(text: string): Promise<string> {
	const d = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return [...new Uint8Array(d)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** Route-level middleware (architecture §5.6); sets c.var.idem when the header is present. */
export function idempotent(): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		const key = c.req.header("Idempotency-Key");
		if (key === undefined) return next();
		if (!KEY_RE.test(key))
			throw new ApiError(
				"invalid_idempotency_key",
				"The Idempotency-Key header must be 1 to 128 characters of A-Z, a-z, 0-9, '.', '_', ':' or '-'.",
				{ field: "Idempotency-Key" },
			);
		const { db, id, waitUntil } = c.var.ctx;
		const keys = [
			`${id.type}:${id.id}`,
			`${c.req.method} ${new URL(c.req.url).pathname}`,
			key,
		];
		const fingerprint = await sha256Hex(await c.req.text());
		const t = now();

		let existing: KeyRow | null = null;
		for (let attempt = 0; attempt < 2; attempt++) {
			const inserted = await one(
				db,
				"INSERT INTO idempotency_keys (actor, scope, key, fingerprint, state, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, 'started', ?5, ?6) ON CONFLICT DO NOTHING RETURNING key",
				...keys,
				fingerprint,
				t,
				t + LIMITS.idempotencyTtlMs,
			);
			if (inserted) {
				existing = null;
				break;
			}
			existing = await one<KeyRow>(
				db,
				`SELECT fingerprint, state, status, response, operation_id, created_at, expires_at FROM idempotency_keys WHERE ${WHERE}`,
				...keys,
			);
			const dead =
				existing !== null &&
				(existing.expires_at <= t ||
					(existing.state === "started" &&
						existing.operation_id === null &&
						t - existing.created_at >= 30_000));
			if (existing !== null && !dead) break;
			// Expired, or the first attempt died before committing anything: process as new.
			if (existing !== null)
				await run(db, `DELETE FROM idempotency_keys WHERE ${WHERE}`, ...keys);
			existing = null;
			if (attempt === 1)
				throw new ApiError(
					"operation_in_progress",
					"The same request is still being processed. Retry in a few seconds.",
					undefined,
					2,
				);
		}

		if (existing) {
			if (existing.fingerprint !== fingerprint)
				throw new ApiError(
					"idempotency_key_reused",
					"This Idempotency-Key was already used with a different request body. Use a new key for a new request.",
				);
			if (existing.operation_id === null && existing.state === "completed") {
				c.header("Idempotency-Replayed", "true");
				c.header("Content-Type", "application/json");
				return c.body(existing.response ?? "", existing.status as 200);
			}
			if (existing.operation_id === null)
				throw new ApiError(
					"operation_in_progress",
					"The same request is still being processed. Retry in a few seconds.",
					undefined,
					2,
				);
		}

		const replayOperationId = existing?.operation_id ?? null;
		c.set("idem", {
			replayOperationId,
			operationStmt: (operationId) =>
				stmt(
					db,
					`UPDATE idempotency_keys SET operation_id = ?4 WHERE ${WHERE}`,
					...keys,
					operationId,
				),
			resultStmt: (status, body) =>
				stmt(
					db,
					`UPDATE idempotency_keys SET state = 'completed', status = ?4, response = ?5 WHERE ${WHERE}`,
					...keys,
					status,
					JSON.stringify(body),
				),
		});
		await next();

		if (replayOperationId !== null) {
			c.header("Idempotency-Replayed", "true");
			return;
		}
		// Only a row the handler did not complete itself: store a definitive answer, else forget the key.
		const res = c.res;
		let code: unknown;
		const text = await res.clone().text();
		try {
			code = JSON.parse(text)?.code;
		} catch {}
		const store =
			res.status < 500 &&
			res.status !== 429 &&
			!res.headers.has("Retry-After") &&
			code !== "operation_in_progress";
		const cond = `${WHERE} AND state = 'started' AND operation_id IS NULL`;
		await (store
			? run(
					db,
					`UPDATE idempotency_keys SET state = 'completed', status = ?4, response = ?5 WHERE ${cond}`,
					...keys,
					res.status,
					text,
				)
			: run(db, `DELETE FROM idempotency_keys WHERE ${cond}`, ...keys));
		waitUntil(
			run(db, "DELETE FROM idempotency_keys WHERE expires_at <= ?1", now()),
		);
	};
}
