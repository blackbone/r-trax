// Scenario 14: two activations from one revision: one succeeds, the other ends in 409 stale_revision
// with `current`; a replay of the first with its Idempotency-Key creates no second switch.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serveJwks } from "../helpers/access";
import {
	activate,
	getCurrent,
	historyOf,
	readyVersion,
} from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
beforeAll(() => seedFullTrack({ id: "s14" }));

describe("scenario 14: concurrent activation", () => {
	it("exactly one of two activations from one revision wins", async () => {
		await readyVersion("s14", "a");
		await readyVersion("s14", "b");
		const put = vi.spyOn(env.R2_WEB, "put");
		const c = await getCurrent("s14");
		const send = async (version: string) => {
			const body = {
				version,
				expectedRevision: c.revision,
				expectedPointerEtag: c.etag,
			};
			const headers = { "Idempotency-Key": `s14-${version}` };
			let r = await activate("s14", body, { headers });
			while (r.body.code === "operation_in_progress")
				r = await activate("s14", body, { headers });
			return { version, ...r };
		};
		const [x, y] = await Promise.all([send("a"), send("b")]);
		const [won, lost] = x.status === 200 ? [x, y] : [y, x];
		expect(won.status).toBe(200);
		expect(lost.status).toBe(409);
		expect(lost.body).toMatchObject({
			code: "stale_revision",
			details: { current: { version: won.version, revision: 1 } },
		});
		const replay = await send(won.version);
		expect(replay.status).toBe(200);
		expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
		expect(replay.body.operation.id).toBe(won.body.operation.id);
		expect(put).toHaveBeenCalledTimes(1);
		expect(await getCurrent("s14")).toMatchObject({
			version: won.version,
			revision: 1,
		});
		expect(
			(await historyOf("s14", "pointer.activate")).map((h) => h.outcome).sort(),
		).toEqual(["failed", "succeeded"]);
	});
});
