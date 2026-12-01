export type LogFields = Record<
	string,
	string | number | boolean | null | undefined
>;

/**
 * One JSON object per line (architecture §5.10). Callers pass only safe fields: never presigned URLs,
 * Authorization / Cookie / Cf-Access-Jwt-Assertion / CF-Access-Client-Secret values, S3 keys, the API
 * token, env values, R2 upload ids or upload request/response bodies.
 */
export function log(
	level: "info" | "warn" | "error",
	event: string,
	fields?: LogFields,
): void {
	console.log(
		JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }),
	);
}

/** Removes the query string (and fragment) of every URL in the text. */
export function scrub(text: string): string {
	return text.replace(
		/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/gi,
		"$1",
	);
}

/** Fields for an unexpected error: name, scrubbed message and scrubbed stack. */
export function errorFields(e: unknown): LogFields {
	if (!(e instanceof Error)) return { errorName: typeof e };
	return {
		errorName: e.name,
		errorMessage: scrub(e.message),
		errorStack: e.stack === undefined ? undefined : scrub(e.stack),
	};
}
