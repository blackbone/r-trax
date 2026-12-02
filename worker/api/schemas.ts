// Every DTO of the API (architecture §3.12). Imports nothing except @hono/zod-openapi; the SPA takes its
// types from here with `export type *`.
import { z } from "@hono/zod-openapi";

export const ErrorBodySchema = z
	.object({
		code: z.string(),
		message: z.string(),
		requestId: z.string(),
		details: z.record(z.string(), z.unknown()).optional(),
	})
	.openapi("ErrorBody");
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

const OperationKind = z.enum([
	"track_apply",
	"version_finalize",
	"version_abort",
	"version_import",
	"activation",
]);
const OperationState = z.enum(["running", "succeeded", "failed", "conflict"]);

export const OperationDtoSchema = z
	.object({
		id: z.string(),
		kind: OperationKind,
		state: OperationState,
		trackId: z.string(),
		versionId: z.string().nullable(),
		progress: z
			.object({ done: z.number(), total: z.number().nullable() })
			.nullable(),
		result: z.unknown().nullable(),
		error: z
			.object({
				code: z.string(),
				message: z.string(),
				details: z.record(z.string(), z.unknown()).optional(),
			})
			.nullable(),
		retryAfterSeconds: z.number().nullable(),
		createdAt: z.string(),
		updatedAt: z.string(),
		finishedAt: z.string().nullable(),
	})
	.openapi("OperationDto");
export type OperationDto = z.infer<typeof OperationDtoSchema>;

const TrackPermission = z.object({
	trackId: z.string(),
	read: z.boolean(),
	upload: z.boolean(),
	activate: z.boolean(),
});

const TokenStatus = z.enum(["missing", "rejected", "ok"]);

export const MeDtoSchema = z
	.object({
		type: z.enum(["user", "service"]),
		id: z.string(),
		admin: z.boolean(),
		tracks: z.array(TrackPermission),
		limits: z.object({
			urlsPerRequest: z.number(),
			singleMaxBytes: z.number(),
			partBytes: z.number(),
			urlTtlSeconds: z.number(),
		}),
		setup: z
			.object({
				apiToken: TokenStatus,
				r2Token: TokenStatus,
			})
			.openapi({
				description:
					"CF_API_TOKEN and CF_R2_TOKEN: not set, not accepted by Cloudflare (or Cloudflare did not answer), or set and accepted",
			}),
	})
	.openapi("MeDto");
export type MeDto = z.infer<typeof MeDtoSchema>;

export const UserDtoSchema = z
	.object({
		email: z.string(),
		admin: z.boolean(),
		tracks: z.array(TrackPermission),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.openapi("UserDto");
export type UserDto = z.infer<typeof UserDtoSchema>;

export const UserInputSchema = z
	.object({
		admin: z.boolean(),
		tracks: z.array(TrackPermission).max(1000),
	})
	.openapi("UserInput");
export type UserInput = z.infer<typeof UserInputSchema>;

export const BucketInfoSchema = z
	.object({
		binding: z.string(),
		bucket: z.string().nullable(),
		jurisdiction: z.string().nullable(),
		status: z.enum(["ok", "unmapped", "unbound"]),
		signer: z.enum(["configured", "missing", "rejected"]),
		publicOrigin: z.string().nullable(),
		reasons: z.array(z.string()),
		uploadAccess: z
			.enum(["reachable", "not_in_token", "unknown"])
			.optional()
			.openapi({
				description:
					"Only with ?access=true, for ok buckets with a configured signer: can the upload key list the bucket (200 / 403 / other)",
			}),
	})
	.openapi("BucketInfo");
export type BucketInfo = z.infer<typeof BucketInfoSchema>;

const ErrorInfo = z.object({
	code: z.string(),
	message: z.string(),
	details: z.record(z.string(), z.unknown()).optional(),
});

/** Design 03 §3.2. */
export const ZoneDtoSchema = z
	.object({
		id: z.string(),
		name: z.string(),
		status: z.string(),
		account: z.object({ id: z.string(), name: z.string() }),
		sameAccount: z.boolean(),
		planHint: z.enum(["free", "pro", "business", "enterprise"]).nullable(),
		selectable: z.boolean(),
		reasons: z.array(z.enum(["zone_not_active", "other_account"])),
	})
	.openapi("ZoneDto");
export type ZoneDto = z.infer<typeof ZoneDtoSchema>;

export const ZonesResponseSchema = z
	.object({
		items: z.array(ZoneDtoSchema),
		nextCursor: z.null(),
		complete: z.boolean(),
		error: ErrorInfo.nullable(),
		fetchedAt: z.string(),
	})
	.openapi("ZonesResponse");
export type ZonesResponse = z.infer<typeof ZonesResponseSchema>;

/** Design 03 §3.5. */
export const CapabilitySchema = z
	.object({
		status: z.enum(["available", "unavailable", "unknown"]),
		reason: z
			.enum([
				"plan",
				"permission",
				"permission_or_plan",
				"other_account",
				"quota",
				"zone_not_active",
				"transient",
				"rejected",
			])
			.nullable(),
		permission: z.string().nullable(),
		write: z.literal("checked_at_apply"),
		used: z.number().nullable(),
		limit: z.number().nullable(),
		message: z.string(),
	})
	.openapi("Capability");
export type Capability = z.infer<typeof CapabilitySchema>;

export const ZoneCapabilitiesSchema = z
	.object({
		worker: CapabilitySchema,
		snippet: CapabilitySchema,
		recommendedMode: z.enum(["worker", "snippet"]).nullable(),
	})
	.openapi("ZoneCapabilities");
export type ZoneCapabilities = z.infer<typeof ZoneCapabilitiesSchema>;

/** Design 03 §3.3. */
export const HostDtoSchema = z
	.object({
		hostname: z.string(),
		kind: z.enum(["exact", "wildcard"]),
		types: z.array(z.enum(["A", "AAAA", "CNAME"])),
		proxied: z.boolean(),
		proxiable: z.boolean(),
		status: z.enum(["ok", "not_proxied", "not_proxiable"]),
		usable: z.boolean(),
	})
	.openapi("HostDto");
export type HostDto = z.infer<typeof HostDtoSchema>;

/** Design 03 §3.4. */
export const HostnameCheckSchema = z
	.object({
		hostname: z.string(),
		status: z.enum([
			"ok",
			"wildcard",
			"not_proxied",
			"not_proxiable",
			"no_record",
			"outside_zone",
			"reserved",
			"unknown",
		]),
		coveredBy: z.string().nullable(),
		message: z.string(),
	})
	.openapi("HostnameCheck");
export type HostnameCheck = z.infer<typeof HostnameCheckSchema>;

export const ZoneDetailResponseSchema = z
	.object({
		zone: ZoneDtoSchema,
		capabilities: ZoneCapabilitiesSchema,
		dns: z.object({
			status: z.enum(["ok", "permission_missing", "unavailable"]),
			truncated: z.boolean(),
			error: ErrorInfo.nullable(),
		}),
		items: z.array(HostDtoSchema),
		nextCursor: z.null(),
		check: HostnameCheckSchema.nullable(),
		fetchedAt: z.string(),
	})
	.openapi("ZoneDetailResponse");
export type ZoneDetailResponse = z.infer<typeof ZoneDetailResponseSchema>;

/** Track configuration (architecture §5.3); zod constraints of 03 §4. Semantic checks are in tracks.ts. */
export const TrackConfigSchema = z
	.object({
		storage: z.object({
			binding: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
			prefix: z.string(),
			pointerFile: z.string(),
		}),
		route: z.object({
			zoneId: z.string().regex(/^[0-9a-f]{32}$/),
			hostname: z.string(),
			mount: z.string(),
			suffix: z.string(),
			stripSuffix: z.boolean().default(true),
		}),
		delivery: z.object({
			mode: z.enum(["worker", "snippet"]),
			pointerTtlSeconds: z.number().int().min(0).max(86400).default(60),
			indexFile: z.string().nullable().default(null),
			pinnedPaths: z.enum(["tagged", "numeric"]).default("tagged"),
		}),
		enabled: z.boolean(),
	})
	.openapi("TrackConfig");
export type TrackConfig = z.infer<typeof TrackConfigSchema>;

const RouteStatus = z.enum([
	"pending",
	"applying",
	"propagating",
	"accepted",
	"verified",
	"error",
	"uncertain",
	"drift",
	"disabled",
]);
const PointerSource = z.enum(["none", "service", "external"]);

export const CfResourceDtoSchema = z
	.object({
		zoneId: z.string(),
		kind: z.enum(["snippet", "snippet_rule", "worker_route"]),
		key: z.string(),
		ownership: z.enum(["managed", "external"]),
		shared: z.boolean(),
		check: z.enum(["ok", "missing", "drift", "unknown"]).nullable(),
		detail: z.record(z.string(), z.unknown()).nullable(),
		appliedAt: z.string().nullable(),
		checkedAt: z.string().nullable(),
	})
	.openapi("CfResourceDto");
export type CfResourceDto = z.infer<typeof CfResourceDtoSchema>;

export const TrackDtoSchema = z
	.object({
		id: z.string(),
		shortId: z.string(),
		name: z.string(),
		config: TrackConfigSchema,
		revision: z.number(),
		appliedRevision: z.number(),
		live: TrackConfigSchema.nullable(),
		ready: z.boolean(),
		routeStatus: RouteStatus,
		routeError: z
			.object({
				code: z.string(),
				message: z.string(),
				details: z.record(z.string(), z.unknown()).optional(),
			})
			.nullable(),
		routeCheckedAt: z.string().nullable(),
		templateOutdated: z.boolean(),
		resources: z.array(CfResourceDtoSchema),
		bucket: BucketInfoSchema.nullable(),
		storageStatus: z.enum(["ok", "unbound", "unmapped", "mismatch"]),
		storageLocked: z.boolean(),
		pointerKey: z.string(),
		pointer: z.object({
			value: z.string().nullable(),
			revision: z.number(),
			source: PointerSource,
			observedAt: z.string().nullable(),
		}),
		urls: z.object({ stableTemplate: z.string(), pinnedTemplate: z.string() }),
		unfinishedOperations: z.array(OperationDtoSchema),
		createdBy: z.object({ type: z.string(), id: z.string() }),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.openapi("TrackDto");
export type TrackDto = z.infer<typeof TrackDtoSchema>;
export type RouteStatus = TrackDto["routeStatus"];
export type Mode = TrackConfig["delivery"]["mode"];

export const TrackSummaryDtoSchema = z
	.object({
		id: z.string(),
		name: z.string(),
		hostname: z.string(),
		mount: z.string(),
		suffix: z.string(),
		binding: z.string(),
		storagePrefix: z.string(),
		pointerFile: z.string(),
		mode: z.enum(["worker", "snippet"]),
		enabled: z.boolean(),
		routeStatus: RouteStatus,
		revision: z.number(),
		appliedRevision: z.number(),
		ready: z.boolean(),
		pointerValue: z.string().nullable(),
		pointerSource: PointerSource,
		pointerObservedAt: z.string().nullable(),
		stableTemplate: z.string(),
		updatedAt: z.string(),
	})
	.openapi("TrackSummaryDto");
export type TrackSummaryDto = z.infer<typeof TrackSummaryDtoSchema>;

const TrackSections = TrackConfigSchema.shape;
const TrackId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const TrackName = z.string().trim().min(1).max(100);

/** Design 03 §4: body of POST /tracks (`enabled` starts true). */
export const TrackInputSchema = z
	.object({
		id: TrackId.optional(),
		name: TrackName,
		storage: TrackSections.storage,
		route: TrackSections.route,
		delivery: TrackSections.delivery,
	})
	.openapi("TrackInput");
export type TrackInput = z.infer<typeof TrackInputSchema>;

/** Sections are replaced whole, not merged field by field. */
export const TrackPatchSchema = z
	.object({
		expectedRevision: z.number().int().min(0),
		name: TrackName.optional(),
		storage: TrackSections.storage.optional(),
		route: TrackSections.route.optional(),
		delivery: TrackSections.delivery.optional(),
		enabled: z.boolean().optional(),
	})
	.openapi("TrackPatch");
export type TrackPatch = z.infer<typeof TrackPatchSchema>;

/** `trackId` = the existing track being edited. */
export const ValidateInputSchema = TrackInputSchema.extend({
	name: TrackName.optional(),
	enabled: z.boolean().optional(),
	trackId: z.string().max(64).optional(),
}).openapi("ValidateInput");
export type ValidateInput = z.infer<typeof ValidateInputSchema>;

export const ReconcileInputSchema = z
	.object({ overwriteDrift: z.boolean().default(false) })
	.openapi("ReconcileInput");

export const IssueSchema = z
	.object({
		code: z.string(),
		reason: z.string().nullable(),
		field: z.string().nullable(),
		message: z.string(),
		conflictsWith: z.array(z.string()).optional(),
		details: z.record(z.string(), z.unknown()).optional(),
	})
	.openapi("Issue");
export type Issue = z.infer<typeof IssueSchema>;

export const PlannedChangeSchema = z
	.object({
		zoneId: z.string(),
		kind: z.enum(["snippet", "snippet_rule", "worker_route"]),
		key: z.string(),
		action: z.enum(["create", "update", "keep", "delete", "release"]),
	})
	.openapi("PlannedChange");
export type PlannedChange = z.infer<typeof PlannedChangeSchema>;

const Rewrite = z.object({ url: z.string(), key: z.string() });

export const TrackValidationSchema = z
	.object({
		ok: z.boolean(),
		issues: z.array(IssueSchema),
		warnings: z.array(IssueSchema),
		pointerKey: z.string(),
		rewrite: z.object({ stable: Rewrite, pinned: Rewrite }),
		bucket: BucketInfoSchema.nullable(),
		hostname: HostnameCheckSchema.nullable(),
		capabilities: ZoneCapabilitiesSchema.nullable(),
		snippet: z.object({ name: z.string(), expression: z.string() }).nullable(),
		routes: z.array(z.string()).nullable(),
		plan: z.array(PlannedChangeSchema),
	})
	.openapi("TrackValidation");
export type TrackValidation = z.infer<typeof TrackValidationSchema>;

/** Response of POST /tracks, PATCH, disable and reconcile. */
export const TrackResultSchema = z
	.object({ track: TrackDtoSchema, operation: OperationDtoSchema.nullable() })
	.openapi("TrackResult");
export type TrackResult = z.infer<typeof TrackResultSchema>;

const VerifyErrorSchema = z.object({
	retryable: z.boolean(),
	counts: z.object({
		missing: z.number(),
		sizeMismatch: z.number(),
		unexpected: z.number(),
	}),
	truncated: z.boolean(),
	problems: z.array(z.object({ path: z.string(), problem: z.string() })),
});

export const VersionDtoSchema = z
	.object({
		trackId: z.string(),
		id: z.string(),
		state: z.enum(["uploading", "verifying", "ready", "aborted"]),
		origin: z.enum(["uploaded", "imported"]),
		active: z.boolean(),
		fileCount: z.number().nullable(),
		totalBytes: z.number().nullable(),
		verifyError: VerifyErrorSchema.nullable(),
		createdBy: z.object({ type: z.string(), id: z.string() }),
		createdAt: z.string(),
		frozenAt: z.string().nullable(),
		readyAt: z.string().nullable(),
		abortedAt: z.string().nullable(),
		urls: z.object({
			stableTemplate: z.string(),
			pinnedTemplate: z.string().nullable(),
			baseUrl: z.string().nullable(),
			previewUrl: z.string().nullable(),
		}),
	})
	.openapi("VersionDto");
export type VersionDto = z.infer<typeof VersionDtoSchema>;
export type VersionState = VersionDto["state"];

/** Response of finalize, abort and GET …/versions/{v}; operation = the unfinished finalize, abort or import. */
export const VersionResultSchema = z.object({
	version: VersionDtoSchema,
	operation: OperationDtoSchema.nullable(),
});
export type VersionResult = z.infer<typeof VersionResultSchema>;

export const VersionInputSchema = z
	.object({ version: z.string().max(64).optional() })
	.openapi("VersionInput");

export const FileDtoSchema = z
	.object({
		path: z.string(),
		size: z.number(),
		contentType: z.string().nullable(),
		mode: z.enum(["single", "multipart", "imported"]),
		status: z.enum(["pending", "uploaded", "aborted"]),
		uploadId: z.string().nullable(),
		partSize: z.number().nullable(),
		partCount: z.number().nullable(),
		urls: z.object({
			pinned: z.string().nullable(),
			stable: z.string().nullable(),
		}),
	})
	.openapi("FileDto");
export type FileDto = z.infer<typeof FileDtoSchema>;

export const UploadFileInputSchema = z
	.object({
		path: z.string(),
		size: z.number().int().min(0),
		contentType: z.string(),
		cacheControl: z.string().optional(),
		contentEncoding: z.string().optional(),
		contentDisposition: z.string().optional(),
		contentLanguage: z.string().optional(),
	})
	.strict()
	.openapi("UploadFileInput");
export type UploadFileInput = z.infer<typeof UploadFileInputSchema>;

export const UploadItemDtoSchema = z
	.union([
		z.object({
			path: z.string(),
			status: z.literal("pending"),
			mode: z.literal("single"),
			method: z.literal("PUT"),
			url: z.string(),
			headers: z.record(z.string(), z.string()),
			expiresAt: z.string(),
		}),
		z.object({
			path: z.string(),
			status: z.literal("pending"),
			mode: z.literal("multipart"),
			uploadId: z.string(),
			partSize: z.number(),
			partCount: z.number(),
		}),
		z.object({
			path: z.string(),
			status: z.literal("uploaded"),
			mode: z.enum(["single", "multipart"]),
			uploadId: z.string().optional(),
		}),
	])
	.openapi("UploadItemDto");
export type UploadItemDto = z.infer<typeof UploadItemDtoSchema>;

export const PartUrlDtoSchema = z
	.object({
		partNumber: z.number(),
		method: z.literal("PUT"),
		url: z.string(),
		headers: z.record(z.string(), z.string()),
		expiresAt: z.string(),
	})
	.openapi("PartUrlDto");
export type PartUrlDto = z.infer<typeof PartUrlDtoSchema>;

export const CurrentDtoSchema = z
	.object({
		trackId: z.string(),
		version: z.string().nullable(),
		valid: z.boolean(),
		versionState: z
			.enum(["uploading", "verifying", "ready", "aborted"])
			.nullable(),
		revision: z.number(),
		etag: z.string().nullable(),
		source: PointerSource,
		drift: z.boolean(),
		pendingOperationId: z.string().nullable(),
		previousVersion: z.string().nullable(),
		observedAt: z.string().nullable(),
		urls: z.object({ stableTemplate: z.string() }),
	})
	.openapi("CurrentDto");
export type CurrentDto = z.infer<typeof CurrentDtoSchema>;

export const ActivationInputSchema = z
	.object({
		version: z.string().max(64),
		expectedRevision: z.number().int().min(0),
		expectedPointerEtag: z.string().max(128).nullable(),
	})
	.strict()
	.openapi("ActivationInput");
export type ActivationInput = z.infer<typeof ActivationInputSchema>;

export const HistoryDtoSchema = z
	.object({
		id: z.number(),
		at: z.string(),
		trackId: z.string().nullable(),
		actor: z.object({ type: z.string(), id: z.string() }),
		action: z.string(),
		outcome: z.enum(["succeeded", "failed", "interrupted", "conflict"]),
		oldValue: z.string().nullable(),
		newValue: z.string().nullable(),
		revision: z.number().nullable(),
		versionOrigin: z.enum(["uploaded", "imported"]).nullable(),
		operationId: z.string().nullable(),
		requestId: z.string(),
		details: z.record(z.string(), z.unknown()).nullable(),
	})
	.openapi("HistoryDto");
export type HistoryDto = z.infer<typeof HistoryDtoSchema>;

/** `?limit=&cursor=` of every list (architecture §5.4). */
export const ListQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(500).default(100),
	cursor: z.string().optional(),
});

/** `{ items, nextCursor }` envelope of every list. */
export type Page<T> = { items: T[]; nextCursor: string | null };
export function pageOf<T extends z.ZodType>(item: T) {
	return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}

export const jsonContent = <T extends z.ZodType>(
	schema: T,
	description: string,
) => ({
	content: { "application/json": { schema } },
	description,
});

/** Error responses shared by every authenticated route. */
export const errorResponses = {
	default: jsonContent(ErrorBodySchema, "Error (see code)"),
} as const;
