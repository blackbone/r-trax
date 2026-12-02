import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { requireAdmin } from "../auth";
import { verifyToken } from "../cloudflare";
import { listHistory } from "../history";
import { deleteUser, listUsers, putUser } from "../users";
import type { AppEnv } from "./app";
import {
	errorResponses,
	HistoryDtoSchema,
	jsonContent,
	ListQuerySchema,
	MeDtoSchema,
	pageOf,
	UserDtoSchema,
	UserInputSchema,
} from "./schemas";

const EmailParam = z.object({
	email: z
		.email()
		.max(254)
		.openapi({ param: { name: "email", in: "path" } }),
});

const meRoute = createRoute({
	method: "get",
	path: "/me",
	responses: {
		200: jsonContent(MeDtoSchema, "The caller's identity and limits"),
		...errorResponses,
	},
});

const listUsersRoute = createRoute({
	method: "get",
	path: "/users",
	request: { query: ListQuerySchema },
	responses: {
		200: jsonContent(pageOf(UserDtoSchema), "Registered users"),
		...errorResponses,
	},
});

const usersHistoryRoute = createRoute({
	method: "get",
	path: "/users/history",
	request: { query: ListQuerySchema },
	responses: {
		200: jsonContent(
			pageOf(HistoryDtoSchema),
			"User-management events, newest first",
		),
		...errorResponses,
	},
});

const putUserRoute = createRoute({
	method: "put",
	path: "/users/{email}",
	request: {
		params: EmailParam,
		body: { content: { "application/json": { schema: UserInputSchema } } },
	},
	responses: {
		200: jsonContent(UserDtoSchema, "The stored user"),
		...errorResponses,
	},
});

const deleteUserRoute = createRoute({
	method: "delete",
	path: "/users/{email}",
	request: { params: EmailParam },
	responses: { 204: { description: "Deleted" }, ...errorResponses },
});

export function registerUsers(app: OpenAPIHono<AppEnv>): void {
	app.openapi(meRoute, async (c) => {
		const { id, cfg, env, log } = c.var.ctx;
		const [apiToken, r2Token] = await Promise.all([
			verifyToken(env, "CF_API_TOKEN", cfg.accountId, log),
			verifyToken(env, "CF_R2_TOKEN", cfg.accountId, log),
		]);
		return c.json(
			{
				type: id.type,
				id: id.id,
				admin: id.admin,
				tracks: Object.entries(id.tracks).map(([trackId, p]) => ({
					trackId,
					...p,
				})),
				limits: {
					urlsPerRequest: cfg.upload.urlsPerRequest,
					singleMaxBytes: cfg.upload.singleMaxBytes,
					partBytes: cfg.upload.partBytes,
					urlTtlSeconds: cfg.upload.urlTtlSeconds,
				},
				setup: { apiToken: apiToken.status, r2Token: r2Token.status },
			},
			200,
		);
	});

	app.openapi(listUsersRoute, async (c) => {
		const ctx = c.var.ctx;
		requireAdmin(ctx.id);
		const q = c.req.valid("query");
		return c.json(await listUsers(ctx, q.cursor, q.limit), 200);
	});

	app.openapi(usersHistoryRoute, async (c) => {
		const ctx = c.var.ctx;
		requireAdmin(ctx.id);
		const q = c.req.valid("query");
		return c.json(await listHistory(ctx.db, null, q.cursor, q.limit), 200);
	});

	app.openapi(putUserRoute, async (c) => {
		const ctx = c.var.ctx;
		requireAdmin(ctx.id);
		const { email } = c.req.valid("param");
		return c.json(await putUser(ctx, email, c.req.valid("json")), 200);
	});

	app.openapi(deleteUserRoute, async (c) => {
		const ctx = c.var.ctx;
		requireAdmin(ctx.id);
		await deleteUser(ctx, c.req.valid("param").email);
		return c.body(null, 204);
	});
}
