// Pure helpers of the admin UI: no DOM, no React, no api.ts (design 04 §A.2), so the Workers test pool
// can load this file. The URL → key example uses the delivery code itself.

import type { MeDto, TrackConfig } from "../worker/api/schemas";
import {
	decodePathname,
	encodeKey,
	matchRoute,
	objectKey,
	pointerKey,
	ruleOf,
} from "../worker/shared/route.js";

export type ExampleRow = { label: string; url: string | null; result: string };
type ExampleConfig = Pick<TrackConfig, "storage" | "route" | "delivery">;

function resolve(c: ExampleConfig, url: string): string {
	let path: string | null;
	try {
		path = decodePathname(new URL(url).pathname);
	} catch {
		return "—";
	}
	const m = path === null ? null : matchRoute(ruleOf(c), path);
	if (m === null) return "not served by this track";
	if (m.kind === "not_found") return "404";
	if (m.kind === "redirect") return `308 → ${m.location}`;
	const version = m.kind === "pinned" ? m.version : "<active version>";
	const note =
		c.route.suffix && !c.route.stripSuffix
			? " (the suffix is part of the file name)"
			: "";
	return `${c.storage.binding}: ${objectKey(c.storage.prefix, version, m.relPath)}${note}`;
}

/** Example URLs of a track and what delivery serves for them (design 04 §A.7.3). */
export function routeExamples(
	c: ExampleConfig,
	file: string,
	version: string,
): ExampleRow[] {
	const { storage: s, route: r } = c;
	const blank = !r.hostname || !r.mount || !s.pointerFile;
	const tail = encodeKey(file + (r.suffix && r.stripSuffix ? r.suffix : ""));
	const base = `https://${r.hostname}${r.mount}`;
	const pinned =
		c.delivery.pinnedPaths === "tagged" ? `~v/${version}/` : `${version}/`;
	const urls: [string, string][] = [
		["Stable URL", base + tail],
		["Version link", base + pinned + tail],
	];
	if (r.suffix === "") urls.push(["Mount root", base]);
	return [
		{
			label: "Pointer object",
			url: null,
			result: blank
				? "—"
				: `${s.binding}: ${pointerKey(s.prefix, s.pointerFile)}`,
		},
		...urls.map(([label, url]) =>
			blank
				? { label, url: null, result: "—" }
				: { label, url, result: resolve(c, url) },
		),
	];
}

/** Skipped by default when a folder is uploaded (last path segment; PROVISIONAL C1). */
export const JUNK: ReadonlySet<string> = new Set([
	".DS_Store",
	"Thumbs.db",
	"desktop.ini",
]);

/**
 * webkitRelativePath "dist/assets/a.js" → "assets/a.js" (the chosen folder is the version root); a
 * plain file → its name. Sent exactly as the browser reports it: no Unicode normalisation.
 */
export function relativePath(name: string, webkitRelativePath: string): string {
	return webkitRelativePath
		? webkitRelativePath.slice(webkitRelativePath.indexOf("/") + 1)
		: name;
}

const TEXT = "; charset=utf-8";
const TYPES: Record<string, string> = {
	html: `text/html${TEXT}`,
	htm: `text/html${TEXT}`,
	css: `text/css${TEXT}`,
	js: `text/javascript${TEXT}`,
	mjs: `text/javascript${TEXT}`,
	json: `application/json${TEXT}`,
	map: `application/json${TEXT}`,
	txt: `text/plain${TEXT}`,
	xml: `application/xml${TEXT}`,
	csv: `text/csv${TEXT}`,
	md: `text/markdown${TEXT}`,
	webmanifest: `application/manifest+json${TEXT}`,
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	ico: "image/x-icon",
	pdf: "application/pdf",
	wasm: "application/wasm",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	mp3: "audio/mpeg",
	mp4: "video/mp4",
	webm: "video/webm",
	zip: "application/zip",
};

/** Built-in extension table first, then the browser's type, then application/octet-stream. */
export function contentType(path: string, browserType: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	return TYPES[ext] ?? (browserType || "application/octet-stream");
}

/** Byte range [start, end) of part n (1-based); all parts equal except the last. */
export function partRange(
	n: number,
	partSize: number,
	size: number,
): [number, number] {
	return [(n - 1) * partSize, Math.min(n * partSize, size)];
}

export function chunks<T>(items: T[], n: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
	return out;
}

/**
 * Until both Cloudflare tokens are accepted, admins get Setup for every page but Setup and Users, and
 * everyone else gets a one-line notice. null: show the page asked for.
 */
export function setupGate(
	path: string,
	me: Pick<MeDto, "admin" | "setup">,
): "setup" | "notice" | null {
	if (me.setup.apiToken === "ok" && me.setup.r2Token === "ok") return null;
	if (!me.admin) return "notice";
	return path === "setup" || path === "users" ? null : "setup";
}
