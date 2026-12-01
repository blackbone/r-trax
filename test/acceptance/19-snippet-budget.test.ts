// Scenario 19: the snippet r-trax generates for a track stays within the Snippets subrequest budget:
// alias request → exactly two origin fetches, pinned → exactly one, not owned → fetch(request) once.
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../worker/env";
import {
	handle,
	type SnippetConfig,
} from "../../worker/shared/snippet-runtime.js";
import { buildSnippet } from "../../worker/snippet";
import { PASS_BODY, spyOrigin } from "../helpers/origin";
import { configOf } from "../helpers/seed";

const ORIGIN = "https://web-origin.test";
const config = {
	...configOf({ id: "sb19", mount: "/app/" }),
	delivery: { ...configOf({ id: "sb19" }).delivery, mode: "snippet" as const },
};
let cfg: SnippetConfig;

beforeAll(async () => {
	const row = await env.DB.prepare(
		"SELECT installation_id FROM installation",
	).first<{ installation_id: string }>();
	const s = await buildSnippet(
		{ id: "sb19", shortId: "abcd1234", config },
		loadConfig(env).buckets.R2_WEB,
		row?.installation_id ?? "",
	);
	const main = s.pkg.files["main.js"];
	const start = main.indexOf("const config = ") + "const config = ".length;
	cfg = JSON.parse(main.slice(start, main.indexOf(";\nexport default")));
	await env.R2_WEB.put("sb19/current", "v1");
	await env.R2_WEB.put("sb19/v1/a.txt", "one");
	await env.R2_WEB.put("sb19/v2/a.txt", "two");
});

afterEach(() => {
	vi.restoreAllMocks();
});

const req = (path: string, host = "sb19.example.org") =>
	new Request(`https://${host}${path}`);

describe("scenario 19: snippet subrequest budget", () => {
	it("uses the generated config", () => {
		expect(cfg).toMatchObject({
			track: "sb19",
			hostname: "sb19.example.org",
			origin: ORIGIN,
			storagePrefix: "sb19/",
			pointerFile: "current",
		});
	});

	it("alias: exactly two origin fetches, pointer then file", async () => {
		const o = spyOrigin(ORIGIN, env.R2_WEB);
		const res = await handle(req("/app/a.txt"), cfg);
		expect(await res.text()).toBe("one");
		expect(o.calls.map((c) => (c.kind === "origin" ? c.url : "pass"))).toEqual([
			`${ORIGIN}/sb19/current`,
			`${ORIGIN}/sb19/v1/a.txt`,
		]);
	});

	it("pinned: exactly one origin fetch", async () => {
		const o = spyOrigin(ORIGIN, env.R2_WEB);
		const res = await handle(req("/app/~v/v2/a.txt"), cfg);
		expect(await res.text()).toBe("two");
		expect(o.calls).toHaveLength(1);
	});

	it.each([
		["outside the mount", req("/other/a.txt")],
		["another hostname", req("/app/a.txt", "elsewhere.example.org")],
	])("not owned (%s): fetch(request) exactly once", async (_, request) => {
		const o = spyOrigin(ORIGIN, env.R2_WEB);
		const res = await handle(request, cfg);
		expect(await res.text()).toBe(PASS_BODY);
		expect(o.calls).toEqual([{ kind: "pass", request }]);
	});
});
