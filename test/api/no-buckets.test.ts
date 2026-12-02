import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import worker from "../../worker/index";
import { mintJwt, serveJwks } from "../helpers/access";
import { SERVICE } from "../helpers/api";
import { network } from "../helpers/network";
import { input } from "../helpers/tracks";

serveJwks();

// The configuration the Deploy to Cloudflare button produces: D1, the two Access values, nothing else.
const {
	R2_WEB: _w,
	R2_CONFIG: _c,
	R2_WEB_ALIAS: _a,
	BUCKETS: _b,
	ADMIN_HOSTNAME: _h,
	CF_ACCOUNT_ID: _i,
	WORKER_NAME: _n,
	CF_API_TOKEN: _t,
	CF_R2_TOKEN: _k,
	...minimal
} = env;
const ctx = {
	waitUntil: () => {},
	passThroughOnException: () => {},
	props: {},
} as unknown as ExecutionContext;

async function admin(
	method: string,
	path: string,
	body?: unknown,
	e = minimal as Env,
) {
	return worker.fetch(
		new Request(`https://r-trax.acct.workers.dev${path}`, {
			method,
			headers: {
				"Cf-Access-Jwt-Assertion": await mintJwt(SERVICE),
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		e,
		ctx,
	);
}

describe("minimal deploy: no R2 binding, no optional vars or secrets", () => {
	it("serves the admin shell and an empty bucket list", async () => {
		const shell = await admin("GET", "/");
		expect(shell.status).toBe(200);
		expect(await shell.text()).toContain("<title>r-trax</title>");
		const buckets = await admin("GET", "/api/v1/buckets");
		expect(buckets.status).toBe(200);
		expect(await buckets.json()).toMatchObject({ items: [] });
		const tracks = await admin("GET", "/api/v1/tracks");
		expect(tracks.status).toBe(200);
		expect(await tracks.json()).toMatchObject({ items: [] });
	});

	it("refuses track creation with an explanation that no bucket is bound", async () => {
		const res = await admin("POST", "/api/v1/tracks", input({ id: "nob" }));
		expect(res.status).toBe(422);
		const body = (await res.json()) as { code: string; message: string };
		expect(body.code).toBe("bucket_unavailable");
		expect(body.message).toContain("wrangler.jsonc");
	});

	it("answers the Cloudflare API pages with a setup error naming CF_API_TOKEN", async () => {
		const res = await admin("GET", "/api/v1/zones");
		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({
			code: "setup_incomplete",
			details: { missing: ["CF_API_TOKEN"] },
		});
	});

	it("GET /me reports both tokens missing", async () => {
		const res = await admin("GET", "/api/v1/me");
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			setup: { apiToken: "missing", r2Token: "missing" },
		});
	});

	it("GET /me reports a rejected or unanswered token and ok, always 200", async () => {
		network.use(
			http.get("https://api.cloudflare.com/client/v4/*", ({ request }) => {
				const auth = request.headers.get("authorization");
				if (auth === "Bearer me-down-token") return HttpResponse.error();
				if (auth === "Bearer me-bad-token")
					return HttpResponse.json({ success: false }, { status: 401 });
				return HttpResponse.json({
					success: true,
					result: { id: "me-token-id", status: "active" },
				});
			}),
		);
		for (const [token, r2Token] of [
			["me-bad-token", "rejected"],
			["me-down-token", "rejected"],
			["me-good-token", "ok"],
		]) {
			const res = await admin("GET", "/api/v1/me", undefined, {
				...minimal,
				CF_API_TOKEN: "me-good-token",
				CF_R2_TOKEN: token,
			} as Env);
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(JSON.parse(text)).toMatchObject({
				setup: { apiToken: "ok", r2Token },
			});
			expect(text).not.toMatch(/me-.*-token|me-token-id/);
		}
	});

	it("answers public hostnames with 404", async () => {
		const res = await worker.fetch(
			new Request("https://www.example.test/index.html"),
			minimal as Env,
			ctx,
		);
		expect(res.status).toBe(404);
		await res.text();
	});
});
