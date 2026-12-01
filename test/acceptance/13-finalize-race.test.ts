// Scenario 13: finalize with a missing file never yields `ready`; a registration racing the freeze is
// either part of the verified set or refused with `upload_set_closed` — never registered but unverified.
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import {
	type Err,
	finalize,
	post,
	putFiles,
	register,
	reserve,
	versionState,
} from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
beforeAll(() => seedFullTrack({ id: "race" }));

const hasRow = async (v: string, path: string) =>
	(await env.DB.prepare(
		"SELECT 1 FROM version_files WHERE track_id = 'race' AND version_id = ?1 AND path = ?2",
	)
		.bind(v, path)
		.first()) !== null;

describe("scenario 13: finalize race", () => {
	it("a missing file never yields ready", async () => {
		await reserve("race", "m1");
		await putFiles("race", "m1", { "a.txt": "a" });
		await register("race", "m1", [{ path: "late.txt", size: 4 }]);
		const { body } = await finalize("race", "m1");
		expect(body.operation?.error?.code).toBe("verification_failed");
		expect(await versionState("race", "m1")).toBe("verifying");
	});

	it("a registration racing the freeze is verified or refused", async () => {
		const seen = new Set<string>();
		for (let i = 0; i < 8; i++) {
			const v = `r${i}`;
			await reserve("race", v);
			await putFiles("race", v, { "a.txt": "a" });
			const [fin, reg] = await Promise.all([
				finalize("race", v),
				post(`/tracks/race/versions/${v}/uploads`, {
					files: [{ path: "new.txt", size: 3, contentType: "text/plain" }],
				}),
			]);
			const state = await versionState("race", v);
			if (reg.status === 200) {
				// Registered before the freeze: verification saw it and reported it missing.
				seen.add("registered");
				expect(state).toBe("verifying");
				expect(fin.body.operation?.error?.details?.problems).toEqual([
					{ path: "new.txt", problem: "missing" },
				]);
			} else {
				seen.add("refused");
				expect(reg.status).toBe(409);
				expect(["upload_set_closed", "version_state_conflict"]).toContain(
					(await reg.json<Err>()).code,
				);
				expect(await hasRow(v, "new.txt")).toBe(false);
				expect(state).toBe("ready");
			}
			if (state === "ready") expect(await hasRow(v, "new.txt")).toBe(false);
		}
		expect(seen.size).toBeGreaterThan(0);
	});
});
