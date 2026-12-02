// Scenario 01: the bucket list follows the Worker's R2 bindings and exposes only safe fields.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../worker/env";
import { listBuckets } from "../../worker/storage";
import { serveJwks } from "../helpers/access";
import { call, SERVICE, seedUser } from "../helpers/api";

serveJwks();

const FIELDS = [
	"binding",
	"bucket",
	"jurisdiction",
	"publicOrigin",
	"reasons",
	"signer",
	"status",
];
const SECRETS = [
	"test-token",
	"test-r2-token",
	"test-aud",
	"https://team.test",
	"0123456789abcdef0123456789abcdef",
	"DEFAULT",
];

describe("scenario 01: buckets", () => {
	it("lists two, then three bindings with whitelisted fields only", async () => {
		const cfg = loadConfig(env);
		const two = { ...env, R2_WEB_ALIAS: undefined } as unknown as Env;
		const log = () => {};
		const before = (await listBuckets({ env: two, cfg, log })).filter(
			(b) => b.status === "ok",
		);
		expect(before.map((b) => b.binding)).toEqual(["R2_CONFIG", "R2_WEB"]);
		const after = (await listBuckets({ env, cfg, log })).filter(
			(b) => b.status === "ok",
		);
		expect(after.map((b) => b.binding)).toEqual([
			"R2_CONFIG",
			"R2_WEB",
			"R2_WEB_ALIAS",
		]);
		for (const b of after) expect(Object.keys(b).sort()).toEqual(FIELDS);
	});

	it("serves the list over the API without any secret or variable value", async () => {
		const res = await call("GET", "/buckets", { as: SERVICE });
		expect(res.status).toBe(200);
		const text = await res.text();
		for (const s of SECRETS) expect(text).not.toContain(s);
		const body = JSON.parse(text) as { items: Record<string, unknown>[] };
		expect(body.items).toHaveLength(3);
		for (const b of body.items) expect(Object.keys(b).sort()).toEqual(FIELDS);
	});

	it("is admin only", async () => {
		await seedUser("nobody-01@example.org", false);
		const res = await call("GET", "/buckets", {
			as: { email: "nobody-01@example.org" },
		});
		expect(res.status).toBe(403);
	});
});
