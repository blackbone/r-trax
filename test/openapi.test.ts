import { describe, expect, it } from "vitest";
import { api } from "../worker/api/app";
import { serveJwks } from "./helpers/access";
import { call, SERVICE } from "./helpers/api";

serveJwks();

describe("OpenAPI document", () => {
	it("is served to authenticated callers", async () => {
		expect((await call("GET", "/openapi.json")).status).toBe(401);
		const res = await call("GET", "/openapi.json", { as: SERVICE });
		expect(res.status).toBe(200);
		const doc = (await res.json()) as {
			openapi: string;
			paths: Record<string, unknown>;
		};
		expect(doc.openapi).toBe("3.1.0");
		expect(Object.keys(doc.paths)).toEqual(
			expect.arrayContaining(
				[
					"/me",
					"/buckets",
					"/tracks",
					"/tracks/{t}",
					"/tracks/{t}/versions",
					"/tracks/{t}/versions/{v}",
					"/tracks/{t}/versions/{v}/files",
					"/tracks/{t}/versions/{v}/uploads",
					"/users",
					"/users/{email}",
					"/operations/{id}",
					"/operations/{id}/continue",
				].map((p) => `/api/v1${p}`),
			),
		);
	});

	it("matches the committed snapshot (npm run openapi updates it)", async () => {
		const doc = api.getOpenAPI31Document({
			openapi: "3.1.0",
			info: { title: "r-trax API", version: "1" },
		});
		await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot(
			"../docs/openapi.json",
		);
	});
});
