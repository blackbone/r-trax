// Scenario 07: a failure between the snippet PUT and the rules PUT, and a 429: the track is not ready
// meanwhile, and `continue` completes the same operation without repeating the snippet PUT.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import type { Op } from "../helpers/publish";
import {
	create,
	proceed,
	settle,
	snip,
	snippetZone,
	TZONE,
	track,
	writes,
} from "../helpers/tracks";

serveJwks();

describe("scenario 07: partial failure", () => {
	it("502 on the rules PUT, then 429 on the retry: not ready, continue completes the same operation", async () => {
		const cf = snippetZone();
		await env.R2_WEB.put("pf/current", "v1");
		cf.probe("cdn.example.org", "pf");
		const rules = `PUT /zones/${TZONE}/snippets/snippet_rules`;
		cf.failNext(rules, { status: 502 });
		cf.failNext(rules, { status: 429 });
		const r = await create(snip({ id: "pf", hostname: "cdn.example.org" }));
		let op = r.operation as Op;
		const errors: string[] = [];
		for (let i = 0; i < 10 && op.state === "running"; i++) {
			if (op.error) {
				errors.push(op.error.code);
				expect((await track("pf")).ready).toBe(false);
			}
			op = await proceed(op.id);
		}
		expect(errors).toEqual(
			expect.arrayContaining(["provider_unavailable", "rate_limited"]),
		);
		op = await settle(op);
		expect(op).toMatchObject({
			id: r.operation?.id,
			state: "succeeded",
			result: { routeStatus: "verified" },
		});
		const snippetPuts = writes(cf).filter((w) => /snippets\/rtrax_/.test(w));
		expect(snippetPuts).toHaveLength(1);
		expect(await track("pf")).toMatchObject({
			ready: true,
			appliedRevision: 1,
		});
	});
});
