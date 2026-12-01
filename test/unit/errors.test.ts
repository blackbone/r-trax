import { describe, expect, it } from "vitest";
import { ApiError, HTTP_STATUS, toErrorBody } from "../../worker/errors";
import { errorFields, scrub } from "../../worker/log";

describe("errors", () => {
	it("maps an ApiError to its status and body", () => {
		const e = new ApiError(
			"operation_in_progress",
			"busy",
			{ operationId: "op_x" },
			2,
		);
		expect(toErrorBody(e, "r1")).toEqual({
			status: 409,
			body: {
				code: "operation_in_progress",
				message: "busy",
				requestId: "r1",
				details: { operationId: "op_x" },
			},
			retryAfterSeconds: 2,
		});
	});

	it("hides unknown errors behind internal_error", () => {
		expect(toErrorBody(new Error("secret detail"), "r2")).toEqual({
			status: 500,
			body: {
				code: "internal_error",
				message: "Internal error",
				requestId: "r2",
			},
		});
	});

	it("has the status classes of the contract", () => {
		expect(HTTP_STATUS.unauthenticated).toBe(401);
		expect(HTTP_STATUS.payload_too_large).toBe(413);
		expect(HTTP_STATUS.provider_rejected).toBe(502);
		expect(HTTP_STATUS.setup_incomplete).toBe(503);
	});
});

describe("log scrubbing", () => {
	it("removes query strings from URLs in messages and stacks", () => {
		const s =
			"PUT https://acc.r2.cloudflarestorage.com/b/k?X-Amz-Signature=abc&X-Amz-Credential=x failed";
		expect(scrub(s)).toBe(
			"PUT https://acc.r2.cloudflarestorage.com/b/k failed",
		);
		const f = errorFields(new Error(s));
		expect(JSON.stringify(f)).not.toContain("X-Amz");
	});
});
