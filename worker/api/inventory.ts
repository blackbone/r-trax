import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { requireAdmin } from "../auth";
import { listHosts, listZones } from "../inventory";
import { listBuckets, withUploadAccess } from "../storage";
import type { AppEnv } from "./app";
import {
	BucketInfoSchema,
	errorResponses,
	jsonContent,
	pageOf,
	ZoneDetailResponseSchema,
	ZonesResponseSchema,
} from "./schemas";

const Refresh = z
	.enum(["true", "false"])
	.optional()
	.openapi({ description: "true bypasses the 5-minute cache" });

const bucketsRoute = createRoute({
	method: "get",
	path: "/buckets",
	request: {
		query: z.object({
			refresh: Refresh,
			access: z.enum(["true", "false"]).optional().openapi({
				description:
					"true adds uploadAccess: one S3 list call per bucket with the upload key, cached 5 minutes (the Setup page)",
			}),
		}),
	},
	responses: {
		200: jsonContent(pageOf(BucketInfoSchema), "R2 bindings of this Worker"),
		...errorResponses,
	},
});

const zonesRoute = createRoute({
	method: "get",
	path: "/zones",
	request: { query: z.object({ refresh: Refresh }) },
	responses: {
		200: jsonContent(ZonesResponseSchema, "Zones the API token can read"),
		...errorResponses,
	},
});

const hostsRoute = createRoute({
	method: "get",
	path: "/zones/{zoneId}/hosts",
	request: {
		params: z.object({
			zoneId: z
				.string()
				.regex(/^[0-9a-f]{32}$/)
				.openapi({ param: { name: "zoneId", in: "path" } }),
		}),
		query: z.object({
			refresh: Refresh,
			hostname: z.string().max(253).optional(),
		}),
	},
	responses: {
		200: jsonContent(
			ZoneDetailResponseSchema,
			"Zone, capabilities, proxied hosts and an optional hostname check",
		),
		...errorResponses,
	},
});

export function registerInventory(app: OpenAPIHono<AppEnv>): void {
	app.openapi(bucketsRoute, async (c) => {
		const { env, cfg, id } = c.var.ctx;
		requireAdmin(id);
		const q = c.req.valid("query");
		const items = listBuckets(env, cfg);
		return c.json(
			{
				items:
					q.access === "true"
						? await withUploadAccess(env, cfg, items, q.refresh === "true")
						: items,
				nextCursor: null,
			},
			200,
		);
	});

	app.openapi(zonesRoute, async (c) => {
		const ctx = c.var.ctx;
		requireAdmin(ctx.id);
		const q = c.req.valid("query");
		return c.json(await listZones(ctx, q.refresh === "true"), 200);
	});

	app.openapi(hostsRoute, async (c) => {
		const ctx = c.var.ctx;
		requireAdmin(ctx.id);
		const { zoneId } = c.req.valid("param");
		const q = c.req.valid("query");
		return c.json(
			await listHosts(ctx, zoneId, {
				refresh: q.refresh === "true",
				hostname: q.hostname,
			}),
			200,
		);
	});
}
