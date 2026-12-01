// The only code that calls the management API (design 04 §A.5).
import type { ErrorBody } from "../worker/api/schemas";

export type * from "../worker/api/schemas";

export class ApiFailure extends Error {
	/** 0 = no HTTP response reached the script (offline, DNS, cross-origin redirect). */
	readonly status: number;
	/** null when the response was not an r-trax error body. */
	readonly body: ErrorBody | null;
	/** Seconds, from Retry-After. */
	readonly retryAfter: number | null;
	constructor(
		status: number,
		body: ErrorBody | null,
		retryAfter: number | null,
	) {
		super(
			body?.message ?? (status ? `HTTP ${status}` : "No response from r-trax"),
		);
		this.status = status;
		this.body = body;
		this.retryAfter = retryAfter;
	}
	get code(): string | null {
		return this.body?.code ?? null;
	}
}

export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

const isErrorBody = (v: unknown): v is ErrorBody =>
	typeof v === "object" &&
	v !== null &&
	typeof (v as ErrorBody).code === "string" &&
	typeof (v as ErrorBody).message === "string";

/** Reloads the page once so Access can log in again; false when it just did (configuration problem). */
function loginReload(): boolean {
	try {
		if (Date.now() - Number(sessionStorage.getItem("rtrax.reload")) < 15_000)
			return false;
		sessionStorage.setItem("rtrax.reload", String(Date.now()));
		sessionStorage.setItem("rtrax.hash", location.hash);
	} catch {}
	location.reload();
	return true;
}

export async function api<T>(
	method: Method,
	path: string,
	body?: unknown,
	opt: { idem?: string; signal?: AbortSignal } = {},
): Promise<T> {
	const headers: Record<string, string> = {
		"X-Requested-With": "XMLHttpRequest",
	};
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (opt.idem) headers["Idempotency-Key"] = opt.idem;
	let res: Response;
	try {
		res = await fetch(`/api/v1${path}`, {
			method,
			signal: opt.signal,
			credentials: "same-origin",
			cache: "no-store",
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	} catch (e) {
		if (e instanceof DOMException && e.name === "AbortError") throw e;
		throw new ApiFailure(0, null, null);
	}
	if (res.status === 204) return undefined as T;
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(await res.text());
	} catch {}
	const errBody = isErrorBody(parsed) ? parsed : null;
	if (res.status === 401) {
		if (loginReload()) return new Promise<never>(() => {});
		throw new ApiFailure(401, errBody, null);
	}
	if (res.ok) return parsed as T;
	throw new ApiFailure(
		res.status,
		errBody,
		Number(res.headers.get("Retry-After")) || null,
	);
}
