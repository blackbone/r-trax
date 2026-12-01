const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** Lower-case base32 (Crockford-like alphabet), crypto.getRandomValues; 32 divides 256, so no bias. */
export function randomId(length: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	let s = "";
	for (const b of bytes) s += ALPHABET[b & 31];
	return s;
}

export function newTrackShortId(): string {
	return randomId(8);
}

export function newOperationId(): string {
	return `op_${randomId(20)}`;
}

export function newUploadId(): string {
	return `upl_${randomId(20)}`;
}

export function newRequestId(): string {
	return crypto.randomUUID();
}

/** "YYYYMMDD-HHMMSS-" + randomId(4), UTC (PROVISIONAL, architecture §5.2). */
export function generatedVersionId(nowMs: number): string {
	const iso = new Date(nowMs).toISOString(); // 2026-12-01T12:15:00.000Z
	const d = iso.slice(0, 10).replaceAll("-", "");
	const t = iso.slice(11, 19).replaceAll(":", "");
	return `${d}-${t}-${randomId(4)}`;
}
