// The single definition of the snippet artefacts (design 03 §7): name, config, package, package hash,
// rule expression and the canonical hashes. Inputs never contain a secret; values reach generated code
// only through JSON.stringify.
import type { TrackConfig } from "./api/schemas";
import type { CfSnippetPackage } from "./cloudflare";
import type { BucketProfile } from "./env";
import { ApiError } from "./errors";
import { type RouteRule, ruleOf } from "./shared/route.js";
import routeSrc from "./shared/route.js?raw";
import runtimeSrc from "./shared/snippet-runtime.js?raw";

export const SNIPPET_MAX_BYTES = 32_000;
const NAME_MAX = 64;

/** NO revision, account, zone or binding id: a change the snippet does not use yields the same package. */
export type SnippetConfig = {
	track: string;
	hostname: string;
	rule: RouteRule;
	origin: string;
	storagePrefix: string;
	pointerFile: string;
	pointerTtlSeconds: number;
};
export type RuleFields = {
	expression: string;
	snippet_name: string;
	description: string;
	enabled: boolean;
};

const sanitize = (s: string) =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");

/** "rtrax_<host>_<mount>_<shortId>", hostname+mount part cut from the right to 64 chars (architecture §3.12). */
export function snippetName(
	hostname: string,
	mount: string,
	shortId: string,
): string {
	const head = [sanitize(hostname), sanitize(mount)].filter(Boolean).join("_");
	const room = NAME_MAX - "rtrax_".length - (shortId ? shortId.length + 1 : 0);
	return `rtrax_${[head.slice(0, room), shortId].filter(Boolean).join("_")}`;
}

export function snippetConfig(
	trackId: string,
	config: TrackConfig,
	profile: BucketProfile,
): SnippetConfig {
	if (profile.publicOrigin === null)
		throw new ApiError(
			"origin_not_configured",
			`Snippet mode needs a publicOrigin for bucket binding ${profile.binding} in BUCKETS.`,
			{ binding: profile.binding },
		);
	return {
		track: trackId,
		hostname: config.route.hostname,
		rule: ruleOf(config),
		origin: profile.publicOrigin,
		storagePrefix: config.storage.prefix,
		pointerFile: config.storage.pointerFile,
		pointerTtlSeconds: config.delivery.pointerTtlSeconds,
	};
}

export function snippetPackage(
	trackId: string,
	config: TrackConfig,
	profile: BucketProfile,
	installationId: string,
): CfSnippetPackage {
	// U+2028/U+2029 are valid in JSON strings, but some JS toolchains treat them as line ends.
	const json = JSON.stringify(snippetConfig(trackId, config, profile)).replace(
		/[\u2028\u2029]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16)}`,
	);
	const main = `// r-trax ${installationId} ${trackId} — generated, do not edit: edits are reported as drift
import { handle } from "./snippet-runtime.js";
const config = ${json};
export default { fetch: (request) => handle(request, config) };
`;
	const files = {
		"main.js": main,
		"route.js": routeSrc,
		"snippet-runtime.js": runtimeSrc,
	};
	const size = new TextEncoder().encode(main + routeSrc + runtimeSrc).length;
	if (size > SNIPPET_MAX_BYTES)
		throw new ApiError(
			"internal_error",
			`The generated snippet is ${size} bytes, above ${SNIPPET_MAX_BYTES}.`,
		);
	return { mainModule: "main.js", files };
}

async function sha256(s: string): Promise<string> {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return [...new Uint8Array(d)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** Same function for the generated package and the one read back: file order and CRLF do not matter. */
export function packageHash(pkg: CfSnippetPackage): Promise<string> {
	const names = Object.keys(pkg.files).sort();
	return sha256(
		`${pkg.mainModule}\0${names
			.map((n) => `${n}\0${pkg.files[n].replaceAll("\r\n", "\n")}`)
			.join("\0")}`,
	);
}

/** Rule expression of 03 §7 (eq, and, or, starts_with, ends_with only); values are inserted verbatim. */
export function ruleExpression(
	hostname: string,
	mount: string,
	suffix: string,
): string {
	if (
		!/^[a-z0-9.-]+$/.test(hostname) ||
		!/^[A-Za-z0-9._~/-]*$/.test(mount) ||
		!/^[A-Za-z0-9._~/-]*$/.test(suffix)
	)
		throw new ApiError(
			"internal_error",
			"Hostname, mount or suffix contains characters a rule expression cannot hold.",
		);
	const path = "http.request.uri.path";
	const parts = [`http.host eq "${hostname}"`];
	if (mount !== "/")
		parts.push(
			suffix === ""
				? `(${path} eq "${mount.slice(0, -1)}" or starts_with(${path}, "${mount}"))`
				: `starts_with(${path}, "${mount}")`,
		);
	if (suffix !== "") parts.push(`ends_with(${path}, "${suffix}")`);
	return parts.join(" and ");
}

/** Canonical rule hash: ignores id and last_updated; a missing description counts as "". */
export function ruleHash(r: {
	expression: string;
	snippet_name: string;
	description?: string | null;
	enabled?: boolean;
}): Promise<string> {
	return sha256(
		JSON.stringify([
			r.expression,
			r.snippet_name,
			r.description ?? "",
			r.enabled === true,
		]),
	);
}

export function routeHash(pattern: string, script: string): Promise<string> {
	return sha256(JSON.stringify([pattern, script]));
}

export async function buildSnippet(
	track: { id: string; shortId: string; config: TrackConfig },
	profile: BucketProfile,
	installationId: string,
): Promise<{
	name: string;
	pkg: CfSnippetPackage;
	hash: string;
	expression: string;
	description: string;
	rule: RuleFields;
	ruleHash: string;
}> {
	const { hostname, mount, suffix } = track.config.route;
	const name = snippetName(hostname, mount, track.shortId);
	const pkg = snippetPackage(track.id, track.config, profile, installationId);
	const expression = ruleExpression(hostname, mount, suffix);
	const description = `r-trax ${installationId} ${track.id}`;
	const rule = { expression, snippet_name: name, description, enabled: true };
	return {
		name,
		pkg,
		hash: await packageHash(pkg),
		expression,
		description,
		rule,
		ruleHash: await ruleHash(rule),
	};
}
