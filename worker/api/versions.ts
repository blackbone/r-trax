import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { type Permission, requireAdmin, requireTrack } from "../auth";
import { LIMITS } from "../env";
import { ApiError } from "../errors";
import { idempotent } from "../idempotency";
import { completeUpload, registerUploads, signParts } from "../uploads";
import {
	abort,
	createVersion,
	finalize,
	getVersion,
	listFiles,
	listVersions,
	startImport,
} from "../versions";
import type { AppEnv } from "./app";
import {
	errorResponses,
	FileDtoSchema,
	jsonContent,
	ListQuerySchema,
	OperationDtoSchema,
	PartUrlDtoSchema,
	pageOf,
	UploadFileInputSchema,
	UploadItemDtoSchema,
	VersionDtoSchema,
	VersionInputSchema,
	VersionResultSchema,
} from "./schemas";
import { TrackParam } from "./tracks";

/** Permission check on {t}, before any lookup or idempotency handling (architecture §6.6). */
export const perm =
	(p: Permission): MiddlewareHandler<AppEnv> =>
	async (c, next) => {
		requireTrack(c.var.ctx.id, c.req.param("t") ?? "", p);
		await next();
	};

/** Admin check before any lookup or idempotency handling. */
const admin: MiddlewareHandler<AppEnv> = async (c, next) => {
	requireAdmin(c.var.ctx.id);
	await next();
};

const VersionParams = TrackParam.extend({
	v: z
		.string()
		.max(64)
		.openapi({ param: { name: "v", in: "path" } }),
});
const VersionResponse = z.object({ version: VersionDtoSchema });

const listRoute = createRoute({
	method: "get",
	path: "/tracks/{t}/versions",
	middleware: [perm("read")] as const,
	request: { params: TrackParam, query: ListQuerySchema },
	responses: {
		200: jsonContent(pageOf(VersionDtoSchema), "Versions, newest first"),
		...errorResponses,
	},
});

const createVersionRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/versions",
	middleware: [perm("upload"), idempotent()] as const,
	request: {
		params: TrackParam,
		body: { content: { "application/json": { schema: VersionInputSchema } } },
	},
	responses: {
		201: jsonContent(VersionResponse, "The reserved version (uploading)"),
		...errorResponses,
	},
});

const getRoute = createRoute({
	method: "get",
	path: "/tracks/{t}/versions/{v}",
	middleware: [perm("read")] as const,
	request: { params: VersionParams },
	responses: {
		200: jsonContent(
			VersionResultSchema,
			"The version and its unfinished finalize, abort or import",
		),
		...errorResponses,
	},
});

const operationRoute = (action: "finalize" | "abort", done: string) =>
	createRoute({
		method: "post",
		path: `/tracks/{t}/versions/{v}/${action}`,
		middleware: [perm("upload"), idempotent()] as const,
		request: { params: VersionParams },
		responses: {
			200: jsonContent(VersionResultSchema, done),
			202: jsonContent(
				VersionResultSchema,
				"Still running: call POST /operations/{id}/continue",
			),
			...errorResponses,
		},
	});
const finalizeRoute = operationRoute(
	"finalize",
	"Verification finished (operation succeeded or failed), or the version was already ready (operation null)",
);
const abortRoute = operationRoute(
	"abort",
	"The version is aborted and its multipart sessions are cancelled (operation null when nothing was left to do)",
);

const importRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/imports",
	middleware: [admin, idempotent()] as const,
	request: {
		params: TrackParam,
		body: {
			content: {
				"application/json": {
					schema: z.object({ version: z.string().max(64) }),
				},
			},
		},
	},
	responses: {
		201: jsonContent(
			z.object({ version: VersionDtoSchema, operation: OperationDtoSchema }),
			"The imported version; while operation.state is running, call POST /operations/{id}/continue",
		),
		...errorResponses,
	},
});

const filesRoute = createRoute({
	method: "get",
	path: "/tracks/{t}/versions/{v}/files",
	middleware: [perm("read")] as const,
	request: { params: VersionParams, query: ListQuerySchema },
	responses: {
		200: jsonContent(pageOf(FileDtoSchema), "Registered files in byte order"),
		...errorResponses,
	},
});

const uploadsRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/versions/{v}/uploads",
	middleware: [perm("upload")] as const,
	request: {
		params: VersionParams,
		body: {
			content: {
				"application/json": {
					schema: z.object({
						files: z
							.array(UploadFileInputSchema)
							.min(1)
							.max(LIMITS.urlsPerRequestMax),
					}),
				},
			},
		},
	},
	responses: {
		200: jsonContent(
			z.object({ items: z.array(UploadItemDtoSchema) }),
			"One item per requested file, same order",
		),
		...errorResponses,
	},
});

const UploadParams = VersionParams.extend({
	u: z
		.string()
		.max(64)
		.openapi({ param: { name: "u", in: "path" } }),
});

const partsRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/versions/{v}/uploads/{u}/parts",
	middleware: [perm("upload")] as const,
	request: {
		params: UploadParams,
		body: {
			content: {
				"application/json": {
					schema: z.object({
						partNumbers: z
							.array(z.number().int())
							.min(1)
							.max(LIMITS.urlsPerRequestMax),
					}),
				},
			},
		},
	},
	responses: {
		200: jsonContent(
			z.object({ items: z.array(PartUrlDtoSchema) }),
			"One presigned part URL per requested part number, same order",
		),
		...errorResponses,
	},
});

const completeRoute = createRoute({
	method: "post",
	path: "/tracks/{t}/versions/{v}/uploads/{u}/complete",
	middleware: [perm("upload")] as const,
	request: { params: UploadParams },
	responses: {
		200: jsonContent(
			UploadItemDtoSchema,
			"The file is complete (part facts are read from R2)",
		),
		...errorResponses,
	},
});

/** At most N items per request (N = effective UPLOAD_URLS_PER_REQUEST). */
function checkBatch(n: number, max: number, what: string): void {
	if (n > max)
		throw new ApiError(
			"invalid_request",
			`At most ${max} ${what} per request. Split the list into smaller batches.`,
			{ max },
		);
}

export function registerVersions(app: OpenAPIHono<AppEnv>): void {
	app.openapi(listRoute, async (c) => {
		const { t } = c.req.valid("param");
		const q = c.req.valid("query");
		return c.json(await listVersions(c.var.ctx, t, q.cursor, q.limit), 200);
	});

	app.openapi(createVersionRoute, async (c) => {
		const { t } = c.req.valid("param");
		return c.json(
			await createVersion(c.var.ctx, t, c.req.valid("json"), c.var.idem),
			201,
		);
	});

	app.openapi(getRoute, async (c) => {
		const { t, v } = c.req.valid("param");
		return c.json(await getVersion(c.var.ctx, t, v), 200);
	});

	app.openapi(filesRoute, async (c) => {
		const { t, v } = c.req.valid("param");
		const q = c.req.valid("query");
		return c.json(await listFiles(c.var.ctx, t, v, q.cursor, q.limit), 200);
	});

	app.openapi(uploadsRoute, async (c) => {
		const ctx = c.var.ctx;
		const { t, v } = c.req.valid("param");
		const { files } = c.req.valid("json");
		checkBatch(
			files.length,
			ctx.cfg.upload.urlsPerRequest,
			"files can be registered",
		);
		return c.json(await registerUploads(ctx, t, v, files), 200);
	});

	app.openapi(partsRoute, async (c) => {
		const ctx = c.var.ctx;
		const { t, v, u } = c.req.valid("param");
		const { partNumbers } = c.req.valid("json");
		checkBatch(
			partNumbers.length,
			ctx.cfg.upload.urlsPerRequest,
			"part URLs can be requested",
		);
		return c.json(await signParts(ctx, t, v, u, partNumbers), 200);
	});

	app.openapi(finalizeRoute, async (c) => {
		const { t, v } = c.req.valid("param");
		const r = await finalize(c.var.ctx, t, v, c.var.idem);
		return r.operation?.state === "running" ? c.json(r, 202) : c.json(r, 200);
	});

	app.openapi(abortRoute, async (c) => {
		const { t, v } = c.req.valid("param");
		const r = await abort(c.var.ctx, t, v, c.var.idem);
		return r.operation?.state === "running" ? c.json(r, 202) : c.json(r, 200);
	});

	app.openapi(importRoute, async (c) => {
		const { t } = c.req.valid("param");
		return c.json(
			await startImport(c.var.ctx, t, c.req.valid("json"), c.var.idem),
			201,
		);
	});

	app.openapi(completeRoute, async (c) => {
		const { t, v, u } = c.req.valid("param");
		return c.json(await completeUpload(c.var.ctx, t, v, u), 200);
	});
}
