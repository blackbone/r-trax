import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { devIdentity } from "../../worker/auth";
import { IS_DEV } from "../../worker/env";
import worker from "../../worker/index";
import { foreignKey, mintJwt, serveJwks } from "../helpers/access";
import { call, SERVICE } from "../helpers/api";

serveJwks();

const withToken = async (token: string) =>
	call("GET", "/me", { headers: { "Cf-Access-Jwt-Assertion": token } });

async function expectError(res: Response, status: number, code: string) {
	expect(res.status).toBe(status);
	const body = (await res.json()) as Record<string, unknown>;
	expect(body).toMatchObject({
		code,
		requestId: res.headers.get("X-Request-Id"),
	});
	expect(typeof body.message).toBe("string");
	expect(
		Object.keys(body).every((k) =>
			["code", "message", "requestId", "details"].includes(k),
		),
	).toBe(true);
	return body;
}

describe("Access JWT verification", () => {
	it("rejects a request without a token", async () => {
		const res = await call("GET", "/me");
		expect(res.headers.get("cache-control")).toBe("no-store");
		await expectError(res, 401, "unauthenticated");
	});

	it.each([
		["wrong audience", { aud: "other-aud" }],
		["wrong issuer", { iss: "https://evil.test" }],
		["expired", { exp: Math.floor(Date.now() / 1000) - 60 }],
		["bad signature", { key: foreignKey }],
	])("rejects a token with %s", async (_name, o) => {
		await expectError(
			await withToken(await mintJwt({ email: "a@example.org" }, o)),
			401,
			"unauthenticated",
		);
	});

	it("rejects garbage and a token that is neither human nor service", async () => {
		await expectError(await withToken("not-a-jwt"), 401, "unauthenticated");
		const token = await mintJwt(
			{ commonName: "x" },
			{ claims: { sub: "someone" } },
		);
		await expectError(await withToken(token), 401, "unauthenticated");
	});

	it("accepts a service token as the master admin without a user record", async () => {
		const res = await call("GET", "/me", { as: SERVICE });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			type: "service",
			id: "ci.access",
			admin: true,
			tracks: [],
			limits: { urlsPerRequest: 5, partBytes: 5242880 },
		});
		const n = await env.DB.prepare("SELECT count(*) AS n FROM users").first(
			"n",
		);
		expect(n).toBe(0);
	});
});

describe("bootstrap admin (owner addendum A1)", () => {
	it("makes the first human an admin; the next unregistered human gets 403", async () => {
		const first = await call("GET", "/me", {
			as: { email: "Owner@Example.org" },
		});
		expect(first.status).toBe(200);
		expect(await first.json()).toMatchObject({
			type: "user",
			id: "owner@example.org",
			admin: true,
		});
		const row = await env.DB.prepare("SELECT email, is_admin FROM users").all();
		expect(row.results).toEqual([{ email: "owner@example.org", is_admin: 1 }]);
		const hist = await env.DB.prepare(
			"SELECT actor_type, action, new_value FROM history WHERE track_id IS NULL",
		).all();
		expect(hist.results).toEqual([
			{
				actor_type: "system",
				action: "user.upsert",
				new_value: "owner@example.org",
			},
		]);

		// The owner stays admin on later requests (now from the users row).
		expect(
			(await call("GET", "/me", { as: { email: "owner@example.org" } })).status,
		).toBe(200);

		const second = await call("GET", "/me", {
			as: { email: "late@example.org" },
		});
		const body = await expectError(second, 403, "user_not_registered");
		expect(body.message).toContain("late@example.org");
	});

	it("accepts the CF_Authorization cookie when the header is absent", async () => {
		const token = await mintJwt({ email: "owner@example.org" });
		const res = await call("GET", "/me", {
			headers: { Cookie: `x=1; CF_Authorization=${token}` },
		});
		expect(res.status).toBe(200);
	});
});

describe("dev identity guard", () => {
	it("is active only on a loopback hostname under the dev build", async () => {
		expect(IS_DEV).toBe(true);
		expect(devIdentity(new Request("https://admin.test/api/v1/me"))).toBeNull();
		expect(devIdentity(new Request("http://localhost.evil.test/"))).toBeNull();
		const res = await call("GET", "/me", { base: "http://localhost" });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			id: "dev@example.org",
			admin: true,
		});
	});

	it("ignores identity headers other than the verified JWT", async () => {
		const res = await call("GET", "/me", {
			headers: { "Cf-Access-Authenticated-User-Email": "owner@example.org" },
		});
		await expectError(res, 401, "unauthenticated");
	});
});

describe("API conventions", () => {
	it("keeps /health unauthenticated", async () => {
		expect((await call("GET", "/health")).status).toBe(200);
	});

	it("refuses cross-origin state changes", async () => {
		const body = { admin: false, tracks: [] };
		await expectError(
			await call("PUT", "/users/x@example.org", {
				as: SERVICE,
				body,
				headers: { Origin: "https://evil.test" },
			}),
			403,
			"cross_origin_forbidden",
		);
		await expectError(
			await call("PUT", "/users/x@example.org", {
				as: SERVICE,
				body,
				headers: { "Sec-Fetch-Site": "cross-site" },
			}),
			403,
			"cross_origin_forbidden",
		);
		const same = await call("PUT", "/users/x@example.org", {
			as: SERVICE,
			body,
			headers: {
				Origin: "https://admin.test",
				"Sec-Fetch-Site": "same-origin",
			},
		});
		expect(same.status).toBe(200);
	});

	it("answers schema violations with invalid_request and issues", async () => {
		const res = await call("PUT", "/users/not-an-email", {
			as: SERVICE,
			body: { admin: "yes" },
		});
		const body = await expectError(res, 400, "invalid_request");
		expect(
			(body.details as { issues: unknown[] }).issues.length,
		).toBeGreaterThan(0);
	});

	it("rejects bodies over 2 MiB", async () => {
		const res = await call("PUT", "/users/x@example.org", {
			as: SERVICE,
			body: JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) }),
		});
		await expectError(res, 413, "payload_too_large");
	});

	it("returns not_found for unknown API paths", async () => {
		await expectError(
			await call("GET", "/nope", { as: SERVICE }),
			404,
			"not_found",
		);
	});
});

describe("admin shell", () => {
	it("needs an Access token and adds security headers", async () => {
		const anon = await exports.default.fetch(
			new Request("https://admin.test/"),
		);
		expect(anon.status).toBe(401);
		expect(anon.headers.get("content-type")).toBe("text/plain");
		await anon.text();
		const res = await exports.default.fetch(
			new Request("https://admin.test/", {
				headers: {
					"Cf-Access-Jwt-Assertion": await mintJwt({
						email: "anyone@example.org",
					}),
				},
			}),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("x-frame-options")).toBe("DENY");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await res.text()).toContain("<title>r-trax</title>");
		const post = await exports.default.fetch(
			new Request("https://admin.test/", { method: "POST" }),
		);
		expect(post.status).toBe(405);
		await post.text();
	});
});

describe("admin on workers.dev and missing configuration", () => {
	const WD = "r-trax.acct.workers.dev";
	const ctx = {
		waitUntil: () => {},
		passThroughOnException: () => {},
		props: {},
	} as unknown as ExecutionContext;
	const fetchWith = (
		vars: Partial<Cloudflare.Env>,
		path: string,
		token?: string,
	) =>
		worker.fetch(
			new Request(`https://${WD}${path}`, {
				headers: token ? { "Cf-Access-Jwt-Assertion": token } : {},
			}),
			{ ...env, ...vars } as Env,
			ctx,
		);

	it("serves the admin on the workers.dev hostname only with a verified Access JWT", async () => {
		const vars = { ADMIN_HOSTNAME: WD };
		const anon = await fetchWith(vars, "/");
		expect(anon.status).toBe(401);
		await anon.text();
		const api = await fetchWith(vars, "/api/v1/me");
		await expectError(api, 401, "unauthenticated");
		const token = await mintJwt(SERVICE);
		const shell = await fetchWith(vars, "/", token);
		expect(shell.status).toBe(200);
		expect(await shell.text()).toContain("<title>r-trax</title>");
		const me = await fetchWith(vars, "/api/v1/me", token);
		expect(me.status).toBe(200);
		await me.text();
	});

	it("accepts a team domain written without https://", async () => {
		const vars = { ADMIN_HOSTNAME: WD, ACCESS_TEAM_DOMAIN: "team.test/" };
		const res = await fetchWith(vars, "/api/v1/me", await mintJwt(SERVICE));
		expect(res.status).toBe(200);
		await res.text();
	});

	it("without ADMIN_HOSTNAME serves the admin on workers.dev only with a verified Access JWT", async () => {
		const vars = { ADMIN_HOSTNAME: "" };
		const anon = await fetchWith(vars, "/");
		expect(anon.status).toBe(401);
		await anon.text();
		const api = await fetchWith(vars, "/api/v1/me");
		await expectError(api, 401, "unauthenticated");
		const forged = await fetchWith(
			vars,
			"/api/v1/me",
			await mintJwt(SERVICE, { aud: "other-aud" }),
		);
		await expectError(forged, 401, "unauthenticated");
		const token = await mintJwt(SERVICE);
		const shell = await fetchWith(vars, "/", token);
		expect(shell.status).toBe(200);
		expect(await shell.text()).toContain("<title>r-trax</title>");
		const me = await fetchWith(vars, "/api/v1/me", token);
		expect(me.status).toBe(200);
		await me.text();
	});

	it("without ADMIN_HOSTNAME leaves other hostnames to public delivery", async () => {
		const token = await mintJwt(SERVICE);
		for (const path of ["/", "/api/v1/me"]) {
			const res = await worker.fetch(
				new Request(`https://www.example.test${path}`, {
					headers: { "Cf-Access-Jwt-Assertion": token },
				}),
				{ ...env, ADMIN_HOSTNAME: "" } as Env,
				ctx,
			);
			expect(res.status).toBe(404);
			expect(await res.text()).not.toContain("<title>");
		}
	});

	it("with ADMIN_HOSTNAME set serves the admin on that hostname only", async () => {
		const token = await mintJwt(SERVICE);
		const vars = { ADMIN_HOSTNAME: "admin.example.test" };
		const res = await fetchWith(vars, "/api/v1/me", token);
		expect(res.status).toBe(404);
		expect(await res.text()).not.toContain("<title>");
		const own = await worker.fetch(
			new Request("https://admin.example.test/api/v1/me", {
				headers: { "Cf-Access-Jwt-Assertion": token },
			}),
			{ ...env, ...vars } as Env,
			ctx,
		);
		expect(own.status).toBe(200);
		await own.text();
	});

	it("without ADMIN_HOSTNAME and Access vars answers the setup error on workers.dev", async () => {
		const token = await mintJwt(SERVICE);
		const vars = { ADMIN_HOSTNAME: "", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" };
		const shell = await fetchWith(vars, "/", token);
		expect(shell.status).toBe(503);
		expect(await shell.text()).not.toContain("<title>");
		const api = await fetchWith(vars, "/api/v1/me", token);
		await expectError(api, 503, "setup_incomplete");
	});

	it.each([
		["ACCESS_TEAM_DOMAIN", { ACCESS_TEAM_DOMAIN: "" }],
		["ACCESS_AUD", { ACCESS_AUD: "" }],
	])(
		"with %s empty refuses the admin shell and the API even with a valid JWT",
		async (name, missing) => {
			const vars = { ADMIN_HOSTNAME: WD, ...missing };
			const token = await mintJwt(SERVICE);
			const shell = await fetchWith(vars, "/", token);
			expect(shell.status).toBe(503);
			expect(await shell.text()).toContain(name);
			const api = await fetchWith(vars, "/api/v1/me", token);
			const body = await expectError(api, 503, "setup_incomplete");
			expect(body.details).toEqual({ missing: [name] });
		},
	);
});
