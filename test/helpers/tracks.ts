import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type {
	TrackDto,
	TrackInput,
	TrackValidation,
} from "../../worker/api/schemas";
import { call, SERVICE } from "./api";
import {
	type Deny,
	type FakeCloudflare,
	fakeCloudflare,
	type ZoneSeed,
} from "./cloudflare";
import { serveOrigin } from "./origin";
import type { Op } from "./publish";

/** Zone of the track helpers; its name is not the admin hostname's zone, so the probe runs. */
export const TZONE = "a".repeat(32);
/** A zone that holds the admin hostname: the probe is skipped there. */
export const AZONE = "b".repeat(32);

export type Result = { track: TrackDto; operation: Op | null };

export function input(
	o: {
		id?: string;
		name?: string;
		binding?: string;
		prefix?: string;
		pointerFile?: string;
		zoneId?: string;
		hostname?: string;
		mount?: string;
		suffix?: string;
		stripSuffix?: boolean;
		mode?: "worker" | "snippet";
		indexFile?: string | null;
		pinned?: "tagged" | "numeric";
	} = {},
): TrackInput {
	const id = o.id ?? "t";
	return {
		...(o.id !== undefined && { id: o.id }),
		name: o.name ?? `Track ${id}`,
		storage: {
			binding: o.binding ?? "R2_WEB",
			prefix: o.prefix ?? `${id}/`,
			pointerFile: o.pointerFile ?? "current",
		},
		route: {
			zoneId: o.zoneId ?? TZONE,
			hostname: o.hostname ?? "cdn.example.org",
			mount: o.mount ?? "/",
			suffix: o.suffix ?? "",
			stripSuffix: o.stripSuffix ?? true,
		},
		delivery: {
			mode: o.mode ?? "worker",
			pointerTtlSeconds: 60,
			indexFile: o.indexFile === undefined ? "index.html" : o.indexFile,
			pinnedPaths: o.pinned ?? "tagged",
		},
	};
}

/** Hostnames with a proxied A record in TZONE (`example.org`). */
export const HOSTS = [
	"cdn",
	"new",
	"files",
	...Array.from({ length: 30 }, (_, i) => `h${i + 1}`),
].map((h) => `${h}.example.org`);

/** Hostnames in AZONE (`test`, the admin hostname's zone): Worker-mode probes are skipped there. */
export const ATEST = [
	"pub",
	...Array.from({ length: 20 }, (_, i) => `p${i + 1}`),
].map((h) => `${h}.test`);

/** Fake zones of the helpers: TZONE holds HOSTS; AZONE (`test`) holds the admin hostname. */
export const zones = (
	o: {
		routes?: { pattern: string; script?: string }[];
		accountId?: string;
		deny?: Deny[];
		plan?: string | null;
	} = {},
): ZoneSeed[] => [
	{
		id: TZONE,
		name: "example.org",
		plan: o.plan === undefined ? "free" : o.plan,
		dns: HOSTS.map((name) => ({ type: "A", name, proxied: true })),
		routes: o.routes,
		accountId: o.accountId,
		deny: o.deny,
	},
	{
		id: AZONE,
		name: "test",
		plan: "free",
		dns: ATEST.map((name) => ({ type: "A", name, proxied: true })),
	},
];

export async function validate(body: unknown): Promise<TrackValidation> {
	const res = await call("POST", "/tracks/validate", { as: SERVICE, body });
	expect(res.status).toBe(200);
	return res.json<TrackValidation>();
}

export async function create(
	body: TrackInput,
	headers?: Record<string, string>,
): Promise<Result> {
	const res = await call("POST", "/tracks", { as: SERVICE, body, headers });
	if (res.status !== 201)
		throw new Error(`create: ${res.status} ${await res.text()}`);
	return res.json<Result>();
}

export async function patch(id: string, body: unknown): Promise<Response> {
	return call("PATCH", `/tracks/${id}`, { as: SERVICE, body });
}

/** Clears `retry_at` (and an operation's release wait) so `continue` runs at once. */
export async function ripen(opId: string): Promise<void> {
	await env.DB.prepare(
		"UPDATE operations SET retry_at = NULL, cursor = json_set(coalesce(cursor, '{}'), '$.releaseAfter', 0) WHERE id = ?1",
	)
		.bind(opId)
		.run();
}

export async function proceed(opId: string): Promise<Op> {
	await ripen(opId);
	const res = await call("POST", `/operations/${opId}/continue`, {
		as: SERVICE,
	});
	expect(res.status).toBeLessThan(300);
	return (await res.json<{ operation: Op }>()).operation;
}

/** Continues until the operation is terminal. */
export async function settle(op: Op): Promise<Op> {
	let o = op;
	for (let i = 0; o.state === "running" && i < 10; i++) o = await proceed(o.id);
	return o;
}

export async function track(id: string): Promise<TrackDto> {
	const res = await call("GET", `/tracks/${id}`, { as: SERVICE });
	expect(res.status).toBe(200);
	return res.json<TrackDto>();
}

/** Non-GET calls to the fake, optionally only those after the first `from` calls. */
export const writes = (cf: FakeCloudflare, from = 0) =>
	cf.calls
		.slice(from)
		.filter((c) => c.method !== "GET")
		.map((c) => `${c.method} ${c.path}`);

export const opOf = async (res: Response) =>
	(await res.json<Result>()).operation as Op;

export const reconcile = async (id: string, body: unknown = {}) =>
	opOf(await call("POST", `/tracks/${id}/reconcile`, { as: SERVICE, body }));

// ---- Snippet mode --------------------------------------------------------------------------------

/** Public origin of R2_WEB (vitest.config.ts). */
export const ORIGIN = "https://web-origin.test";

/** Fake Cloudflare with TZONE on Pro, and R2_WEB's public origin answered from the binding. */
export function snippetZone(
	opts?: Parameters<typeof fakeCloudflare>[1],
): FakeCloudflare {
	const cf = fakeCloudflare(zones({ plan: "pro" }), opts);
	serveOrigin(ORIGIN, env.R2_WEB);
	return cf;
}

export const snip = (o: Parameters<typeof input>[0]) =>
	input({ mode: "snippet", ...o });

/** Creates a Snippet-mode track whose pointer exists (the origin check confirms), probe marked; settles. */
export async function readySnippet(
	cf: FakeCloudflare,
	o: Parameters<typeof input>[0] & { id: string; hostname: string },
): Promise<Op> {
	await env.R2_WEB.put(`${o.prefix ?? `${o.id}/`}current`, "v1");
	cf.probe(o.hostname, o.id);
	const r = await create(snip(o));
	return settle(r.operation as Op);
}

export const snippetOf = (t: TrackDto) =>
	t.resources.find((r) => r.kind === "snippet")?.key as string;
