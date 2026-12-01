import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mintJwt, serveJwks } from "./helpers/access";

serveJwks();

describe("worker dispatch", () => {
	it("answers GET /api/v1/health on the admin hostname", async () => {
		const res = await exports.default.fetch(
			new Request("https://admin.test/api/v1/health"),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^application\/json/);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.json()).toEqual({ status: "ok" });
	});

	it("returns JSON 404 for unknown API paths", async () => {
		const res = await exports.default.fetch(
			new Request("https://admin.test/api/v1/nope", {
				headers: {
					"Cf-Access-Jwt-Assertion": await mintJwt({ commonName: "ci" }),
				},
			}),
		);
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ code: "not_found" });
	});

	it("serves the SPA shell from ASSETS on the admin hostname", async () => {
		const res = await exports.default.fetch(
			new Request("https://admin.test/", {
				headers: {
					"Cf-Access-Jwt-Assertion": await mintJwt({ commonName: "ci" }),
				},
			}),
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("<title>r-trax</title>");
	});

	it("returns 404 on any other hostname, including the API path", async () => {
		const res = await exports.default.fetch(
			new Request("https://cdn.example.test/api/v1/health"),
		);
		expect(res.status).toBe(404);
		expect(res.headers.get("cache-control")).toBe("no-store");
		await res.text();
	});
});

describe("D1 schema", () => {
	it("has the installation row created by 0001_init.sql", async () => {
		const row = await env.DB.prepare(
			"SELECT id, installation_id FROM installation",
		).first<{
			id: number;
			installation_id: string;
		}>();
		expect(row?.id).toBe(1);
		expect(row?.installation_id).toMatch(/^[0-9a-f]{16}$/);
	});
});
