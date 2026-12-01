import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "../../worker/api/app";
import type { Ctx } from "../../worker/env";
import { ApiError, toErrorBody } from "../../worker/errors";
import { idempotent } from "../../worker/idempotency";

// The middleware is exercised on a small app: no endpoint that honours Idempotency-Key exists yet.
let calls = 0;
const app = new Hono<AppEnv>();
app.onError((e, c) => {
	const r = toErrorBody(e, "req");
	if (r.retryAfterSeconds) c.header("Retry-After", String(r.retryAfterSeconds));
	return c.json(r.body, r.status as 400);
});
app.use(async (c, next) => {
	c.set("ctx", {
		db: env.DB,
		id: { type: "user", id: "a@example.org", admin: true, tracks: {} },
		requestId: "req",
		waitUntil: () => {},
	} as unknown as Ctx);
	await next();
});
app.post("/things", idempotent(), async (c) => {
	calls++;
	const body = (await c.req.json()) as { fail?: string; op?: string };
	if (body.fail === "transient")
		throw new ApiError("provider_unavailable", "down", undefined, 5);
	if (body.fail === "invalid") throw new ApiError("invalid_route", "bad");
	const idem = c.var.idem;
	if (body.op) {
		if (idem?.replayOperationId)
			return c.json({ replayOf: idem.replayOperationId }, 200);
		if (idem) await env.DB.batch([idem.operationStmt(body.op)]);
		return c.json({ created: body.op }, 201);
	}
	const res = { n: calls };
	if (idem) await env.DB.batch([idem.resultStmt(201, res)]);
	return c.json(res, 201);
});

const post = (body: unknown, key?: string) =>
	app.request("/things", {
		method: "POST",
		body: JSON.stringify(body),
		headers: {
			"Content-Type": "application/json",
			...(key && { "Idempotency-Key": key }),
		},
	});

describe("Idempotency-Key", () => {
	it("replays the stored response for the same key and body", async () => {
		calls = 0;
		const a = await post({ x: 1 }, "k1");
		expect(a.status).toBe(201);
		const b = await post({ x: 1 }, "k1");
		expect(b.status).toBe(201);
		expect(b.headers.get("Idempotency-Replayed")).toBe("true");
		expect(await b.json()).toEqual(await a.json());
		expect(calls).toBe(1);
		await post({ x: 1 });
		expect(calls).toBe(2);
	});

	it("refuses the same key with a different body", async () => {
		await post({ x: 1 }, "k2");
		const res = await post({ x: 2 }, "k2");
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code: "idempotency_key_reused" });
	});

	it("validates the header", async () => {
		const res = await post({}, "bad key!");
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_idempotency_key" });
	});

	it("stores definitive errors, forgets transient ones", async () => {
		calls = 0;
		expect((await post({ fail: "invalid" }, "k3")).status).toBe(422);
		expect(
			(await post({ fail: "invalid" }, "k3")).headers.get(
				"Idempotency-Replayed",
			),
		).toBe("true");
		expect(calls).toBe(1);
		expect((await post({ fail: "transient" }, "k4")).status).toBe(503);
		expect((await post({ fail: "transient" }, "k4")).status).toBe(503);
		expect(calls).toBe(3);
	});

	it("re-runs the handler in replay mode for a key bound to an operation", async () => {
		expect((await post({ op: "op_1" }, "k5")).status).toBe(201);
		const replay = await post({ op: "op_1" }, "k5");
		expect(await replay.json()).toEqual({ replayOf: "op_1" });
		expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
	});

	it("answers operation_in_progress while the first attempt is fresh, then retries a dead one", async () => {
		await post({ y: 1 }, "k6");
		await env.DB.prepare(
			"UPDATE idempotency_keys SET state = 'started', status = NULL, response = NULL, created_at = ?1 WHERE key = 'k6'",
		)
			.bind(Date.now())
			.run();
		const busy = await post({ y: 1 }, "k6");
		expect(busy.status).toBe(409);
		expect(busy.headers.get("Retry-After")).toBe("2");
		expect(await busy.json()).toMatchObject({ code: "operation_in_progress" });
		await env.DB.prepare(
			"UPDATE idempotency_keys SET created_at = 0 WHERE key = 'k6'",
		).run();
		const retried = await post({ y: 1 }, "k6");
		expect(retried.status).toBe(201);
		expect(retried.headers.get("Idempotency-Replayed")).toBeNull();
	});
});
