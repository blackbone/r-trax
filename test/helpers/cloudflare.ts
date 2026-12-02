import { env } from "cloudflare:workers";
import {
	type DefaultBodyType,
	HttpResponse,
	http,
	type StrictRequest,
} from "msw";
import { network } from "./network";

/**
 * In-memory fake Cloudflare API (design 03 §11) as one msw handler on api.cloudflare.com. Paging is
 * forced small: zones 1 per page, DNS 2 per cursor page, snippets 2 per page (`snippetPage`).
 */

/** A permission the token lacks on a zone: answered with 403 (9109 for the zone, 10000 otherwise). */
export type Deny =
	| "zone"
	| "dns"
	| "routes.read"
	| "routes.write"
	| "snippets.read"
	| "snippets.write";

export type FakeDns = {
	id: string;
	type: string;
	name: string;
	content: string;
	proxied: boolean;
	proxiable: boolean;
};
export type FakeRoute = { id: string; pattern: string; script?: string };
export type FakeRule = {
	id: string;
	snippet_name: string;
	expression: string;
	description: string;
	enabled: boolean;
	last_updated: string;
};
export type FakeZone = {
	zone: {
		id: string;
		name: string;
		status: string;
		account: { id: string; name: string };
		plan?: { legacy_id: string };
	};
	dns: FakeDns[];
	routes: FakeRoute[];
	snippets: Map<string, { files: Record<string, string>; main: string }>;
	rules: FakeRule[];
	deny: Set<Deny>;
	/** Free zones: `forbidden` answers every Snippets call with 403/10000, `empty` lists nothing and refuses writes. */
	snippetsMode: "ok" | "forbidden" | "empty";
};
export type ZoneSeed = {
	id: string;
	name: string;
	plan?: string | null;
	accountId?: string;
	dns?: Omit<FakeDns, "id" | "content" | "proxiable">[];
	routes?: Omit<FakeRoute, "id">[];
	deny?: Deny[];
	snippetsMode?: FakeZone["snippetsMode"];
};
export type Fault = { status: number; code?: number } | "network";
export type Call = { method: string; path: string; search: string };

const API = "https://api.cloudflare.com/client/v4";
const TOKEN = "test-token";
/** The id every token verify answers with: the Access Key ID uploads are signed with. */
export const TOKEN_ID = "fedcba9876543210fedcba9876543210";
const VERIFY = /^\/(user|accounts\/[^/]+)\/tokens\/verify$/;
const verified = () =>
	HttpResponse.json({
		success: true,
		errors: [],
		result: { id: TOKEN_ID, status: "active" },
	});

/** Both token verify endpoints accept every token (test/setup.ts serves this before each test). */
export function serveTokenVerify(): void {
	network.use(
		http.get(`${API}/user/tokens/verify`, verified),
		http.get(`${API}/accounts/:account/tokens/verify`, verified),
	);
}

const hex = () => crypto.randomUUID().replaceAll("-", "");
const ok = (result: unknown, result_info?: unknown, status = 200) =>
	HttpResponse.json(
		{ success: true, errors: [], messages: [], result, result_info },
		{ status },
	);
const err = (status: number, code: number, message: string) =>
	HttpResponse.json(
		{ success: false, errors: [{ code, message }], messages: [], result: null },
		{ status },
	);

function faultResponse(f: Fault): Response {
	if (f === "network") return HttpResponse.error();
	if (f.status === 429)
		return new HttpResponse("Too many requests", {
			status: 429,
			headers: { "retry-after": "30", "content-type": "text/plain" },
		});
	if (f.status >= 500)
		return new HttpResponse("Bad gateway", { status: f.status });
	return err(
		f.status,
		f.code ?? (f.status === 403 ? 10000 : 1000),
		f.status === 403 ? "Authentication error" : "Fault injected",
	);
}

function page<T>(items: T[], size: number, n: number) {
	return {
		items: items.slice((n - 1) * size, n * size),
		info: {
			page: n,
			per_page: size,
			total_pages: Math.max(1, Math.ceil(items.length / size)),
			total_count: items.length,
		},
	};
}

/** Installs the fake for the current test (call inside `it` or `beforeEach`). */
export function fakeCloudflare(
	seeds: ZoneSeed[] = [],
	opts: { normalize?: boolean; snippetPage?: number } = {},
) {
	const zones = new Map<string, FakeZone>();
	for (const s of seeds)
		zones.set(s.id, {
			zone: {
				id: s.id,
				name: s.name,
				status: "active",
				account: { id: s.accountId ?? env.CF_ACCOUNT_ID, name: "Example" },
				...(s.plan && { plan: { legacy_id: s.plan } }),
			},
			dns: (s.dns ?? []).map((d) => ({
				id: hex(),
				content: "192.0.2.1",
				proxiable: !d.name.startsWith("*") || d.proxied,
				...d,
			})),
			routes: (s.routes ?? []).map((r) => ({ id: hex(), ...r })),
			snippets: new Map(),
			rules: [],
			deny: new Set(s.deny),
			snippetsMode: s.snippetsMode ?? "ok",
		});
	const faults: { pattern: string | RegExp; fault: Fault }[] = [];
	const calls: Call[] = [];
	const probes: string[] = [];

	async function handle(
		request: StrictRequest<DefaultBodyType>,
	): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname.slice("/client/v4".length);
		const method = request.method;
		// Token verify is not part of the fake's call log: it is cached per isolate, not per test.
		if (method === "GET" && VERIFY.test(path)) return verified();
		calls.push({ method, path, search: url.search });
		const line = `${method} ${path}`;
		const fi = faults.findIndex((f) =>
			typeof f.pattern === "string"
				? line.includes(f.pattern)
				: f.pattern.test(line),
		);
		if (fi >= 0) return faultResponse(faults.splice(fi, 1)[0].fault);
		if (request.headers.get("authorization") !== `Bearer ${TOKEN}`)
			return err(401, 10000, "Authentication error");

		if (method === "GET" && path === "/zones") {
			const n = Number(url.searchParams.get("page") ?? 1);
			const p = page(
				[...zones.values()].map((z) => z.zone),
				1,
				n,
			);
			return ok(p.items, p.info);
		}
		const m = /^\/zones\/([^/]+)(\/.*)?$/.exec(path);
		const z = m && zones.get(decodeURIComponent(m[1]));
		if (!m || !z)
			return err(
				404,
				7003,
				"Could not route to /zones, perhaps your object identifier is invalid?",
			);
		const rest = m[2] ?? "";
		const write = method !== "GET";
		const denied = (d: Deny) =>
			z.deny.has(d)
				? d === "zone"
					? err(403, 9109, "Unauthorized to access requested resource")
					: err(403, 10000, "Authentication error")
				: null;

		if (rest === "") return (method === "GET" && denied("zone")) || ok(z.zone);

		if (rest === "/dns_records" && method === "GET") {
			const no = denied("dns");
			if (no) return no;
			const name = url.searchParams.get("name.exact");
			if (name !== null)
				return ok(
					z.dns.filter((d) => d.name.toLowerCase() === name.toLowerCase()),
					{ count: 0, per_page: 100, page: 1, total_pages: 1 },
				);
			const start = Number(url.searchParams.get("cursor") || 0);
			const items = z.dns.slice(start, start + 2);
			const next = start + 2 < z.dns.length ? String(start + 2) : "";
			return ok(items, { count: items.length, per_page: 2, cursor: next });
		}

		if (rest.startsWith("/workers/routes")) {
			const no = denied(write ? "routes.write" : "routes.read");
			if (no) return no;
			if (rest === "/workers/routes" && method === "GET") return ok(z.routes);
			if (rest === "/workers/routes" && method === "POST") {
				const b = (await request.json()) as {
					pattern: string;
					script?: string;
				};
				if (z.routes.some((r) => r.pattern === b.pattern))
					return err(
						409,
						10020,
						"A route with the same pattern already exists",
					);
				const route = { id: hex(), pattern: b.pattern, script: b.script };
				z.routes.push(route);
				return ok(route);
			}
			const id = decodeURIComponent(rest.slice("/workers/routes/".length));
			const i = z.routes.findIndex((r) => r.id === id);
			if (method === "DELETE") {
				if (i < 0) return err(404, 10007, "Route not found");
				z.routes.splice(i, 1);
				return ok({ id });
			}
		}

		if (rest.startsWith("/snippets")) {
			const no =
				z.snippetsMode === "forbidden"
					? err(403, 10000, "Authentication error")
					: z.snippetsMode === "empty" && write
						? err(403, 10000, "Authentication error")
						: denied(write ? "snippets.write" : "snippets.read");
			if (no) return no;

			if (rest === "/snippets/snippet_rules") {
				if (method === "GET") return ok(z.rules);
				if (method === "DELETE") {
					z.rules = [];
					return ok(null);
				}
				if (method === "PUT") {
					const b = (await request.json()) as {
						rules?: Record<string, unknown>[];
					};
					const rules = b.rules ?? [];
					for (const r of rules)
						if (
							"id" in r ||
							"last_updated" in r ||
							typeof r.snippet_name !== "string" ||
							typeof r.expression !== "string" ||
							!z.snippets.has(r.snippet_name)
						)
							return err(400, 1000, "Invalid rule");
					z.rules = rules.map((r) => ({
						id: hex(),
						snippet_name: r.snippet_name as string,
						expression: opts.normalize
							? (r.expression as string).replace(/\s+/g, " ").trim()
							: (r.expression as string),
						description: typeof r.description === "string" ? r.description : "",
						enabled: r.enabled === true,
						last_updated: new Date().toISOString(),
					}));
					return ok(z.rules);
				}
			}
			if (rest === "/snippets" && method === "GET") {
				const n = Number(url.searchParams.get("page") ?? 1);
				const names = z.snippetsMode === "empty" ? [] : [...z.snippets.keys()];
				const p = page(names, opts.snippetPage ?? 2, n);
				return ok(
					p.items.map((snippet_name) => ({ snippet_name })),
					p.info,
				);
			}
			const sm = /^\/snippets\/([^/]+)(\/content)?$/.exec(rest);
			if (sm) {
				const name = decodeURIComponent(sm[1]);
				const s = z.snippets.get(name);
				if (sm[2] && method === "GET") {
					if (!s) return err(404, 1000, "Snippet not found");
					const form = new FormData();
					for (const [f, text] of Object.entries(s.files))
						form.append(
							f,
							new File([text], f, { type: "application/javascript" }),
						);
					return new Response(form, { headers: { "cf-entrypoint": s.main } });
				}
				if (!sm[2] && method === "PUT") {
					if (!/^[a-z0-9_]+$/.test(name)) return err(400, 1000, "Invalid name");
					const form = await request.formData();
					const files: Record<string, string> = {};
					for (const f of form.getAll("files"))
						if (typeof f !== "string") files[f.name] = await f.text();
					let main: unknown;
					try {
						main = JSON.parse(String(form.get("metadata"))).main_module;
					} catch {}
					if (typeof main !== "string" || !(main in files))
						return err(400, 1000, "Invalid snippet");
					z.snippets.set(name, { files, main });
					const at = new Date().toISOString();
					return ok({ snippet_name: name, created_on: at, modified_on: at });
				}
				if (!sm[2] && method === "DELETE") {
					if (!s) return err(404, 1000, "Snippet not found");
					z.snippets.delete(name);
					return ok(null);
				}
			}
		}
		return err(405, 1000, `Fake has no handler for ${line}`);
	}

	network.use(http.all(`${API}/*`, ({ request }) => handle(request)));

	return {
		zones,
		calls,
		probes,
		zone(id: string): FakeZone {
			const z = zones.get(id);
			if (!z) throw new Error(`no fake zone ${id}`);
			return z;
		},
		/** Fails the next call whose `METHOD /path` contains (or matches) the pattern. */
		failNext(pattern: string | RegExp, fault: Fault) {
			faults.push({ pattern, fault });
		},
		/** Edits state "from the dashboard". */
		mutate(fn: (zones: Map<string, FakeZone>) => void) {
			fn(zones);
		},
		/** Control-request target: 404 for every path, with `X-Rtrax-Track: <marker>` when given. */
		probe(hostname: string, marker: string | null) {
			network.use(
				http.all(`https://${hostname}/*`, ({ request }) => {
					probes.push(request.url);
					return new HttpResponse("Not found", {
						status: 404,
						headers: marker ? { "x-rtrax-track": marker } : {},
					});
				}),
			);
		},
	};
}

export type FakeCloudflare = ReturnType<typeof fakeCloudflare>;
