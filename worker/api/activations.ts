import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { idempotent } from "../idempotency";
import { activate, getCurrent } from "../pointer";
import type { AppEnv } from "./app";
import {
	ActivationInputSchema,
	CurrentDtoSchema,
	errorResponses,
	jsonContent,
	OperationDtoSchema,
} from "./schemas";
import { TrackParam } from "./tracks";
import { perm } from "./versions";

const currentRoute = createRoute({
	method: "get",
	path: "/tracks/{t}/current",
	middleware: [perm("read")] as const,
	request: { params: TrackParam },
	responses: {
		200: jsonContent(
			CurrentDtoSchema,
			"The live pointer value (read from R2) with its revision and etag",
		),
		...errorResponses,
	},
});

const ActivationResponse = z.object({
	current: CurrentDtoSchema,
	operation: OperationDtoSchema,
});

const activationRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/activations",
	middleware: [perm("activate"), idempotent()] as const,
	request: {
		params: TrackParam,
		body: {
			content: { "application/json": { schema: ActivationInputSchema } },
		},
	},
	responses: {
		200: jsonContent(
			ActivationResponse,
			"The pointer names the version (operation.result.changed tells whether it was written)",
		),
		202: jsonContent(
			ActivationResponse,
			"Not finished: call POST /operations/{id}/continue",
		),
		...errorResponses,
	},
});

export function registerActivations(app: OpenAPIHono<AppEnv>): void {
	app.openapi(currentRoute, async (c) => {
		const { t } = c.req.valid("param");
		return c.json(await getCurrent(c.var.ctx, t), 200);
	});

	app.openapi(activationRoute, async (c) => {
		const { t } = c.req.valid("param");
		const r = await activate(c.var.ctx, t, c.req.valid("json"), c.var.idem);
		return r.operation.state === "running" ? c.json(r, 202) : c.json(r, 200);
	});
}
