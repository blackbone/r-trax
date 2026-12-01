import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { can, type Identity, type Permission } from "../auth";
import { ApiError } from "../errors";
import {
	getOperation,
	type OperationKind,
	type OperationRow,
	runStep,
	toOperationDto,
} from "../operations";
import type { AppEnv } from "./app";
import { errorResponses, jsonContent, OperationDtoSchema } from "./schemas";

const IdParam = z.object({
	id: z
		.string()
		.max(64)
		.openapi({ param: { name: "id", in: "path" } }),
});
const OperationResponse = z.object({ operation: OperationDtoSchema });

const getRoute = createRoute({
	method: "get",
	path: "/operations/{id}",
	request: { params: IdParam },
	responses: {
		200: jsonContent(OperationResponse, "The operation"),
		...errorResponses,
	},
});

const continueRoute = createRoute({
	method: "post",
	path: "/operations/{id}/continue",
	request: { params: IdParam },
	responses: {
		200: jsonContent(OperationResponse, "The operation is finished"),
		202: jsonContent(OperationResponse, "Still running: call continue again"),
		...errorResponses,
	},
});

/** Permission needed to continue an operation: that of the action which created it (architecture §6.6). */
const CONTINUE_PERMISSION: Record<OperationKind, Permission | "admin"> = {
	track_apply: "admin",
	version_import: "admin",
	version_finalize: "upload",
	version_abort: "upload",
	activation: "activate",
};

async function loadAuthorized(
	db: D1Database,
	id: Identity,
	opId: string,
	mode: "view" | "continue",
): Promise<OperationRow> {
	const op = await getOperation(db, opId);
	if (!op)
		throw new ApiError(
			"operation_not_found",
			`Operation ${opId} does not exist.`,
		);
	const p = mode === "view" ? "read" : CONTINUE_PERMISSION[op.kind];
	if (!(p === "admin" ? id.admin : can(id, op.trackId, p)))
		throw new ApiError(
			"operation_forbidden",
			`You may not ${mode} operation ${opId}. Ask an administrator for the permission on track ${op.trackId}.`,
			{ operationId: opId, trackId: op.trackId },
		);
	return op;
}

export function registerOperations(app: OpenAPIHono<AppEnv>): void {
	app.openapi(getRoute, async (c) => {
		const { db, id } = c.var.ctx;
		const op = await loadAuthorized(db, id, c.req.valid("param").id, "view");
		return c.json({ operation: toOperationDto(op) }, 200);
	});

	app.openapi(continueRoute, async (c) => {
		const ctx = c.var.ctx;
		const { id } = c.req.valid("param");
		const op = await loadAuthorized(ctx.db, ctx.id, id, "continue");
		const after = await runStep(ctx, op.id);
		const dto = toOperationDto(after);
		return dto.state === "running"
			? c.json({ operation: dto }, 202)
			: c.json({ operation: dto }, 200);
	});
}
