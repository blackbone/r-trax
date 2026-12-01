import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { Principal } from "./access";
import { call, SERVICE } from "./api";
import { upload } from "./s3";

export type Op = {
	id: string;
	kind: string;
	state: string;
	versionId?: string | null;
	progress: { done: number; total: number | null } | null;
	result: Record<string, unknown> | null;
	error: { code: string; details?: Record<string, unknown> } | null;
	retryAfterSeconds: number | null;
};
export type VersionResult = {
	version: {
		id: string;
		state: string;
		fileCount: number | null;
		totalBytes: number | null;
		verifyError: {
			retryable: boolean;
			truncated: boolean;
			counts: Record<string, number>;
			problems: { path: string; problem: string }[];
		} | null;
	};
	operation: Op | null;
};
export type Err = { code: string; details?: Record<string, unknown> };
type Item = {
	path: string;
	status: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	uploadId?: string;
};

export const post = (
	path: string,
	body?: unknown,
	headers?: Record<string, string>,
) => call("POST", path, { as: SERVICE, body, headers });

export async function reserve(t: string, v: string): Promise<void> {
	expect((await post(`/tracks/${t}/versions`, { version: v })).status).toBe(
		201,
	);
}

export async function register(
	t: string,
	v: string,
	files: { path: string; size: number; contentType?: string }[],
): Promise<Item[]> {
	const res = await post(`/tracks/${t}/versions/${v}/uploads`, {
		files: files.map((f) => ({ contentType: "text/plain", ...f })),
	});
	expect(res.status).toBe(200);
	return (await res.json<{ items: Item[] }>()).items;
}

/** Registers and uploads `files` (path → body) through signed URLs, in batches of five. */
export async function putFiles(
	t: string,
	v: string,
	files: Record<string, string>,
): Promise<void> {
	const entries = Object.entries(files);
	for (let i = 0; i < entries.length; i += 5) {
		const batch = entries.slice(i, i + 5);
		const items = await register(
			t,
			v,
			batch.map(([path, body]) => ({ path, size: body.length })),
		);
		for (const [j, item] of items.entries())
			expect((await upload(item, batch[j][1])).status).toBe(200);
	}
}

export async function finalize(
	t: string,
	v: string,
	headers?: Record<string, string>,
): Promise<{ status: number; body: VersionResult }> {
	const res = await post(
		`/tracks/${t}/versions/${v}/finalize`,
		undefined,
		headers,
	);
	return { status: res.status, body: await res.json<VersionResult>() };
}

export async function abort(
	t: string,
	v: string,
): Promise<{ status: number; body: VersionResult }> {
	const res = await post(`/tracks/${t}/versions/${v}/abort`);
	return { status: res.status, body: await res.json<VersionResult>() };
}

export async function continueOp(
	id: string,
): Promise<{ status: number; operation: Op }> {
	const res = await post(`/operations/${id}/continue`);
	return {
		status: res.status,
		operation: (await res.json<{ operation: Op }>()).operation,
	};
}

export async function versionState(t: string, v: string): Promise<string> {
	const r = await env.DB.prepare(
		"SELECT state FROM versions WHERE track_id = ?1 AND id = ?2",
	)
		.bind(t, v)
		.first<{ state: string }>();
	return r?.state ?? "";
}

export type Current = {
	trackId: string;
	version: string | null;
	valid: boolean;
	versionState: string | null;
	revision: number;
	etag: string | null;
	source: string;
	drift: boolean;
	pendingOperationId: string | null;
	previousVersion: string | null;
	observedAt: string | null;
	urls: { stableTemplate: string };
};
export type Activation = { current: Current; operation: Op };

/** Reserves, uploads and finalizes `files` (path → body); the version ends ready. */
export async function readyVersion(
	t: string,
	v: string,
	files: Record<string, string> = { "index.html": `<p>${v}</p>` },
): Promise<void> {
	await reserve(t, v);
	await putFiles(t, v, files);
	expect((await finalize(t, v)).body.version.state).toBe("ready");
}

export async function getCurrent(t: string, as = SERVICE): Promise<Current> {
	const res = await call("GET", `/tracks/${t}/current`, { as });
	expect(res.status).toBe(200);
	return res.json<Current>();
}

export async function activate(
	t: string,
	body: {
		version: string;
		expectedRevision: number;
		expectedPointerEtag: string | null;
	},
	o: { headers?: Record<string, string>; as?: Principal } = {},
): Promise<{ status: number; headers: Headers; body: Activation & Err }> {
	const res = await call("POST", `/tracks/${t}/activations`, {
		as: o.as ?? SERVICE,
		body,
		headers: o.headers,
	});
	return {
		status: res.status,
		headers: res.headers,
		body: await res.json<Activation & Err>(),
	};
}

/** Activates `v` with the revision and etag of a fresh GET current. */
export async function activateFresh(
	t: string,
	v: string,
	headers?: Record<string, string>,
) {
	const c = await getCurrent(t);
	return activate(
		t,
		{ version: v, expectedRevision: c.revision, expectedPointerEtag: c.etag },
		{ headers },
	);
}

/** History rows of a track, oldest first. */
export async function historyOf(t: string, action?: string) {
	return (
		await env.DB.prepare(
			`SELECT action, outcome, actor_type, actor_id, old_value, new_value, revision, operation_id, details
			 FROM history WHERE track_id = ?1 AND (?2 IS NULL OR action = ?2) ORDER BY id`,
		)
			.bind(t, action ?? null)
			.all<{
				action: string;
				outcome: string;
				actor_type: string;
				actor_id: string;
				old_value: string | null;
				new_value: string | null;
				revision: number | null;
				operation_id: string | null;
				details: string | null;
			}>()
	).results;
}

/**
 * A running activation operation inserted with direct SQL: `attempts` steps already started (a crashed
 * first attempt counts 1), created `ageMs` ago.
 */
export async function seedActivation(
	t: string,
	id: string,
	input: {
		version: string;
		expectedRevision: number;
		expectedPointerEtag: string | null;
	},
	o: { attempts?: number; ageMs?: number; actor?: string } = {},
): Promise<void> {
	const at = Date.now() - (o.ageMs ?? 0);
	await env.DB.prepare(
		`INSERT INTO operations (id, kind, target, state, track_id, version_id, actor_type, actor_id, request_id, input, attempts, created_at, updated_at)
		 VALUES (?1, 'activation', 'pointer:' || ?2, 'running', ?2, ?3, 'user', ?4, 'req_seed', ?5, ?6, ?7, ?7)`,
	)
		.bind(
			id,
			t,
			input.version,
			o.actor ?? "alice@example.org",
			JSON.stringify(input),
			o.attempts ?? 1,
			at,
		)
		.run();
}
