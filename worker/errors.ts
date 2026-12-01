/** Error codes and their HTTP status (architecture §5.5). */
export const HTTP_STATUS = {
	invalid_request: 400,
	invalid_cursor: 400,
	invalid_idempotency_key: 400,
	unauthenticated: 401,
	user_not_registered: 403,
	admin_required: 403,
	track_forbidden: 403,
	operation_forbidden: 403,
	cross_origin_forbidden: 403,
	cloudflare_permission_missing: 403,
	not_found: 404,
	track_not_found: 404,
	version_not_found: 404,
	upload_not_found: 404,
	operation_not_found: 404,
	user_not_found: 404,
	zone_not_found: 404,
	track_exists: 409,
	route_conflict: 409,
	storage_conflict: 409,
	storage_immutable: 409,
	bucket_mismatch: 409,
	version_exists: 409,
	version_state_conflict: 409,
	version_not_ready: 409,
	upload_set_closed: 409,
	file_conflict: 409,
	upload_expired: 409,
	object_mismatch: 409,
	stale_revision: 409,
	pointer_conflict: 409,
	configuration_drift: 409,
	idempotency_key_reused: 409,
	operation_in_progress: 409,
	last_admin: 409,
	payload_too_large: 413,
	invalid_path: 422,
	invalid_route: 422,
	invalid_storage: 422,
	invalid_version_id: 422,
	unsupported_metadata: 422,
	file_too_large: 422,
	empty_version: 422,
	invalid_parts: 422,
	bucket_unavailable: 422,
	origin_not_configured: 422,
	origin_mismatch: 422,
	snippets_unavailable: 422,
	quota_exceeded: 422,
	rate_limited: 429,
	internal_error: 500,
	provider_rejected: 502,
	provider_unavailable: 503,
	setup_incomplete: 503,
	signer_not_configured: 503,
	// Only inside operation.error.
	verification_failed: 422,
	superseded: 409,
	interrupted: 409,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof HTTP_STATUS;

export type ErrorBody = {
	code: ErrorCode;
	message: string;
	requestId: string;
	details?: Record<string, unknown>;
};

export class ApiError extends Error {
	readonly code: ErrorCode;
	readonly status: number;
	readonly details?: Record<string, unknown>;
	readonly retryAfterSeconds?: number;
	constructor(
		code: ErrorCode,
		message: string,
		details?: Record<string, unknown>,
		retryAfterSeconds?: number,
	) {
		super(message);
		this.name = "ApiError";
		this.code = code;
		this.status = HTTP_STATUS[code];
		this.details = details;
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

/** Unknown errors become internal_error with the fixed message "Internal error". */
export function toErrorBody(
	e: unknown,
	requestId: string,
): { status: number; body: ErrorBody; retryAfterSeconds?: number } {
	if (!(e instanceof ApiError)) {
		return {
			status: 500,
			body: { code: "internal_error", message: "Internal error", requestId },
		};
	}
	const body: ErrorBody = { code: e.code, message: e.message, requestId };
	if (e.details !== undefined) body.details = e.details;
	return {
		status: e.status,
		body,
		...(e.retryAfterSeconds !== undefined && {
			retryAfterSeconds: e.retryAfterSeconds,
		}),
	};
}
