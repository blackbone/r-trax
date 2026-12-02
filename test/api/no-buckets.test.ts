import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../worker/index";
import { mintJwt, serveJwks } from "../helpers/access";
import { SERVICE } from "../helpers/api";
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
	R2_SIGNER_DEFAULT_ACCESS_KEY_ID: _k,
	R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY: _s,
	...minimal
} = env;
const ctx = {
	waitUntil: () => {},
	passThroughOnException: () => {},
	props: {},
} as unknown as ExecutionContext;

async function admin(method: string, path: string, body?: unknown) {
	return worker.fetch(
		new Request(`https://r-trax.acct.workers.dev${path}`, {
			method,
			headers: {
				"Cf-Access-Jwt-Assertion": await mintJwt(SERVICE),
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		minimal as Env,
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
