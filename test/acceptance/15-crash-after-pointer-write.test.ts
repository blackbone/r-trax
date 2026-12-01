// Scenario 15: pointer written, operation left running; continue → succeeded with one history row and
// no extra R2 write; externally overwritten variant → conflict; a write that lands after the operation
// was settled as interrupted is attributed to that operation's actor, not to `external`.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writePointer } from "../../worker/storage";
import { serveJwks } from "../helpers/access";
import {
	continueOp,
	getCurrent,
	historyOf,
	readyVersion,
	seedActivation,
} from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
const bucket = env.R2_WEB;
const input = { version: "v1", expectedRevision: 0, expectedPointerEtag: null };

async function crashedAfterWrite(t: string): Promise<string> {
	await seedFullTrack({ id: t });
	await readyVersion(t, "v1");
	const id = `op_${t}`;
	await seedActivation(t, id, input);
	await writePointer(bucket, `${t}/current`, "v1", null, id);
	return id;
}

describe("scenario 15: crash after the pointer write", () => {
	it("continue confirms the write once, without writing again", async () => {
		const id = await crashedAfterWrite("s15a");
		expect((await getCurrent("s15a")).pendingOperationId).toBe(id);
		const put = vi.spyOn(bucket, "put");
		expect((await continueOp(id)).operation.state).toBe("succeeded");
		expect((await continueOp(id)).operation.state).toBe("succeeded");
		expect(put).not.toHaveBeenCalled();
		expect(await historyOf("s15a")).toMatchObject([
			{ action: "version.create" },
			{ action: "version.finalize" },
			{ action: "pointer.activate", outcome: "succeeded", operation_id: id },
		]);
	});

	it("an external overwrite before continue ends in conflict", async () => {
		const id = await crashedAfterWrite("s15b");
		await bucket.put("s15b/current", "other");
		expect((await continueOp(id)).operation).toMatchObject({
			state: "conflict",
			error: { code: "pointer_conflict" },
		});
		const outcomes = (await historyOf("s15b")).map(
			(h) => `${h.action}/${h.outcome}`,
		);
		expect(outcomes).toContain("pointer.external_change/succeeded");
		expect(outcomes).toContain("pointer.activate/conflict");
		expect(outcomes).not.toContain("pointer.activate/succeeded");
	});

	it("a write landing after the interrupted settlement keeps the operation's actor", async () => {
		await seedFullTrack({ id: "s15c" });
		await readyVersion("s15c", "v1");
		await seedActivation("s15c", "op_s15c", input, {
			actor: "carol@example.org",
		});
		expect((await continueOp("op_s15c")).operation.error?.code).toBe(
			"interrupted",
		);
		await writePointer(bucket, "s15c/current", "v1", null, "op_s15c");
		expect(await getCurrent("s15c")).toMatchObject({
			version: "v1",
			source: "service",
			drift: false,
		});
		const last = (await historyOf("s15c")).at(-1);
		expect(last).toMatchObject({
			action: "pointer.activate",
			outcome: "succeeded",
			actor_id: "carol@example.org",
		});
		expect(await historyOf("s15c", "pointer.external_change")).toEqual([]);
	});
});
