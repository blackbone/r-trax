import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { requireAdmin, requireTrack } from "../auth";
import { listHistory } from "../history";
import { idempotent } from "../idempotency";
import {
	createTrack,
	disableTrack,
	getTrack,
	listTracks,
	patchTrack,
	reconcileTrack,
	type TrackResult,
	validateInput,
} from "../tracks";
import { loadTrack } from "../versions";
import type { AppEnv } from "./app";
import {
	errorResponses,
	HistoryDtoSchema,
	jsonContent,
	ListQuerySchema,
	pageOf,
	ReconcileInputSchema,
	TrackDtoSchema,
	TrackInputSchema,
	TrackPatchSchema,
	TrackResultSchema,
	TrackSummaryDtoSchema,
	TrackValidationSchema,
	ValidateInputSchema,
} from "./schemas";

export const TrackParam = z.object({
	t: z
		.string()
		.max(64)
		.openapi({ param: { name: "t", in: "path" } }),
});

const listRoute = createRoute({
	method: "get",
	path: "/tracks",
	request: { query: ListQuerySchema },
	responses: {
		200: jsonContent(
			pageOf(TrackSummaryDtoSchema),
			"Tracks the caller can read",
		),
		...errorResponses,
	},
});

const getRoute = createRoute({
	method: "get",
	path: "/tracks/{t}",
	request: { params: TrackParam },
	responses: {
		200: jsonContent(TrackDtoSchema, "The track"),
		...errorResponses,
	},
});

const historyRoute = createRoute({
	method: "get",
	path: "/tracks/{t}/history",
	request: { params: TrackParam, query: ListQuerySchema },
	responses: {
		200: jsonContent(pageOf(HistoryDtoSchema), "Track events, newest first"),
		...errorResponses,
	},
});

/** Admin check before any lookup or idempotency handling. */
const admin: MiddlewareHandler<AppEnv> = async (c, next) => {
	requireAdmin(c.var.ctx.id);
	await next();
};

const body = <T extends z.ZodType>(schema: T) => ({
	content: { "application/json": { schema } },
});
const resultResponses = {
	200: jsonContent(TrackResultSchema, "Done (operation finished or null)"),
	202: jsonContent(
		TrackResultSchema,
		"Not finished: call POST /operations/{id}/continue",
	),
	...errorResponses,
};

const validateRoute = createRoute({
	method: "post",
	path: "/tracks/validate",
	middleware: [admin] as const,
	request: { body: body(ValidateInputSchema) },
	responses: {
		200: jsonContent(
			TrackValidationSchema,
			"Issues, warnings and the resource plan; nothing is stored",
		),
		...errorResponses,
	},
});

const createTrackRoute = createRoute({
	method: "post",
	path: "/tracks",
	middleware: [admin, idempotent()] as const,
	request: { body: body(TrackInputSchema) },
	responses: {
		201: jsonContent(TrackResultSchema, "The track and its apply operation"),
		...errorResponses,
	},
});

const patchRoute = createRoute({
	method: "patch",
	path: "/tracks/{t}",
	middleware: [admin, idempotent()] as const,
	request: { params: TrackParam, body: body(TrackPatchSchema) },
	responses: resultResponses,
});

const disableRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/disable",
	middleware: [admin, idempotent()] as const,
	request: { params: TrackParam },
	responses: resultResponses,
});

const reconcileRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/reconcile",
	middleware: [admin, idempotent()] as const,
	request: {
		params: TrackParam,
		body: { ...body(ReconcileInputSchema), required: false },
	},
	responses: resultResponses,
});

const status = (r: TrackResult) =>
	r.operation?.state === "running" ? 202 : 200;

export function registerTracks(app: OpenAPIHono<AppEnv>): void {
	app.openapi(validateRoute, async (c) =>
		c.json(await validateInput(c.var.ctx, c.req.valid("json")), 200),
	);

	app.openapi(createTrackRoute, async (c) =>
		c.json(await createTrack(c.var.ctx, c.req.valid("json"), c.var.idem), 201),
	);

	app.openapi(patchRoute, async (c) => {
		const { t } = c.req.valid("param");
		const r = await patchTrack(c.var.ctx, t, c.req.valid("json"), c.var.idem);
		return c.json(r, status(r));
	});

	app.openapi(disableRoute, async (c) => {
		const { t } = c.req.valid("param");
		const r = await disableTrack(c.var.ctx, t, c.var.idem);
		return c.json(r, status(r));
	});

	app.openapi(reconcileRoute, async (c) => {
		const { t } = c.req.valid("param");
		const input = (await c.req.json().catch(() => ({}))) ?? {};
		const r = await reconcileTrack(
			c.var.ctx,
			t,
			ReconcileInputSchema.parse(input),
			c.var.idem,
		);
		return c.json(r, status(r));
	});

	app.openapi(listRoute, async (c) => {
		const q = c.req.valid("query");
		return c.json(await listTracks(c.var.ctx, q.cursor, q.limit), 200);
	});

	app.openapi(getRoute, async (c) => {
		const ctx = c.var.ctx;
		const { t } = c.req.valid("param");
		requireTrack(ctx.id, t, "read");
		return c.json(await getTrack(ctx, t), 200);
	});

	app.openapi(historyRoute, async (c) => {
		const ctx = c.var.ctx;
		const { t } = c.req.valid("param");
		const q = c.req.valid("query");
		requireTrack(ctx.id, t, "read");
		await loadTrack(ctx, t);
		return c.json(await listHistory(ctx.db, t, q.cursor, q.limit), 200);
	});
}
