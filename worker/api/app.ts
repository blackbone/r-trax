import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { assertSameOrigin, authenticate } from "../auth";
import { type Ctx, LIMITS, loadConfig } from "../env";
import { ApiError, toErrorBody } from "../errors";
import type { Idem } from "../idempotency";
import { newRequestId } from "../ids";
import { errorFields, log } from "../log";
import { withDiscoveredBuckets } from "../storage";
import { registerActivations } from "./activations";
import { registerInventory } from "./inventory";
import { registerOperations } from "./operations";
import { registerTracks } from "./tracks";
import { registerUsers } from "./users";
import { registerVersions } from "./versions";

export type AppEnv = {
	Bindings: Env;
	Variables: { requestId: string; ctx: Ctx; idem?: Idem };
};

const HealthSchema = z.object({ status: z.literal("ok") }).openapi("Health");

const healthRoute = createRoute({
	method: "get",
	path: "/health",
	responses: {
		200: {
			content: { "application/json": { schema: HealthSchema } },
			description: "The Worker is running",
		},
	},
});

/** The admin HTTP API, mounted at /api/v1 on the admin hostname. Built at module scope. */
export const api = new OpenAPIHono<AppEnv>({
	defaultHook: (result) => {
		if (!result.success)
			throw new ApiError(
				"invalid_request",
				"The request does not match the API schema; see details.issues.",
				{
					issues: result.error.issues.map((i) => ({
						path: i.path.join("."),
						message: i.message,
					})),
				},
			);
	},
}).basePath("/api/v1");

api.onError((e, c) => {
	const { status, body, retryAfterSeconds } = toErrorBody(
		e,
		c.var.requestId ?? "",
	);
	if (status === 500)
		log("error", "api.error", { requestId: body.requestId, ...errorFields(e) });
	if (retryAfterSeconds !== undefined)
		c.header("Retry-After", String(retryAfterSeconds));
	return c.json(body, status as 500);
});

api.notFound(() => {
	throw new ApiError("not_found", "There is no API endpoint at this path.");
});

api.use(async (c, next) => {
	const started = Date.now();
	const requestId = newRequestId();
	c.set("requestId", requestId);
	await next();
	c.header("X-Request-Id", requestId);
	c.header("Cache-Control", "no-store");
	const id = c.var.ctx?.id;
	log("info", "api.request", {
		requestId,
		method: c.req.method,
		route: c.req.routePath,
		status: c.res.status,
		durationMs: Date.now() - started,
		actorType: id?.type,
		actorId: id?.id,
	});
});

api.use(
	bodyLimit({
		maxSize: LIMITS.bodyBytes,
		onError: () => {
			throw new ApiError(
				"payload_too_large",
				"The request body is larger than 2 MiB. Send fewer items per request.",
				{ max: LIMITS.bodyBytes },
			);
		},
	}),
);

api.openapi(healthRoute, (c) => c.json({ status: "ok" as const }, 200));

// Every route below needs an authenticated identity.
api.use(async (c, next) => {
	const cfg = loadConfig(c.env);
	const requestId = c.var.requestId;
	const id = await authenticate(c.req.raw, c.env, cfg, requestId);
	assertSameOrigin(c.req.raw);
	const ctxLog: Ctx["log"] = (level, event, fields) =>
		log(level, event, {
			requestId,
			actorType: id.type,
			actorId: id.id,
			...fields,
		});
	c.set("ctx", {
		env: c.env,
		cfg: await withDiscoveredBuckets(c.env, cfg, ctxLog),
		db: c.env.DB,
		id,
		requestId,
		log: ctxLog,
		waitUntil: (p) => c.executionCtx.waitUntil(p),
	});
	await next();
});

registerInventory(api);
registerTracks(api);
registerVersions(api);
registerActivations(api);
registerUsers(api);
registerOperations(api);

api.get("/openapi.json", (c) =>
	c.json(
		api.getOpenAPI31Document({
			openapi: "3.1.0",
			info: { title: "r-trax API", version: "1" },
		}),
	),
);
