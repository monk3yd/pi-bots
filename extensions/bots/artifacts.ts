import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { basename, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
	type DiscordArtifactsConfig,
	extractMarkdownImages,
} from "./discord-config.ts";
import type { InlineImageBlock, SessionTurn } from "./profiles.ts";

const execFileAsync = promisify(execFile);

export type ArtifactServerConfig = DiscordArtifactsConfig;

export interface ArtifactMediaItem {
	alt?: string;
	url: string;
}

const TOKEN_RE = /^[a-f0-9]{24,64}$/;
const TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

export function escapeHtml(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function safeHref(url: string): string | null {
	const trimmed = url.trim();
	if (/^(?:https?:|mailto:)/i.test(trimmed)) return trimmed;
	return null;
}

function renderInlineMarkdown(text: string): string {
	// Tokenize inline code first so code spans aren't mangled by bold/link rules.
	const codeTokens: string[] = [];
	let work = text.replace(/`([^`]+)`/g, (_m, code: string) => {
		const idx = codeTokens.length;
		codeTokens.push(`<code>${escapeHtml(code)}</code>`);
		return `@@PI_CODE_${idx}@@`;
	});

	work = escapeHtml(work);

	// Markdown links [label](url)
	work = work.replace(
		/\[([^\]]+)\]\(([^)\s]+)\)/g,
		(_m, label: string, rawUrl: string) => {
			const unescaped = rawUrl.replace(/&amp;/g, "&");
			const href = safeHref(unescaped);
			if (!href) return `${label} (${rawUrl})`;
			return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
		},
	);

	// Bare URLs (not already inside an href attribute)
	work = work.replace(
		/(^|[\s(>])(https?:\/\/[^\s<)]+)/g,
		(_m, lead: string, rawUrl: string) => {
			const clean = rawUrl.replace(/[.,;:!?]+$/, "");
			const trail = rawUrl.slice(clean.length);
			return `${lead}<a href="${clean}" target="_blank" rel="noopener noreferrer">${clean}</a>${trail}`;
		},
	);

	// Bold **text** and italic *text*
	work = work.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	work = work.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1<em>$2</em>");

	// Restore inline code spans
	work = work.replace(
		/@@PI_CODE_(\d+)@@/g,
		(_m, idx: string) => codeTokens[Number(idx)] ?? "",
	);
	return work;
}

function splitTableCells(line: string): string[] {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
		trimmed = trimmed.slice(0, -1);
	}
	const cells: string[] = [];
	let cur = "";
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === "\\" && trimmed[i + 1] === "|") {
			cur += "|";
			i++;
			continue;
		}
		if (ch === "|") {
			cells.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	cells.push(cur.trim());
	return cells;
}

/**
 * Render Markdown text to sanitized HTML with real tables, headings, lists,
 * blockquotes, fenced code blocks, and clickable links.
 */
export function renderMarkdownToHtml(markdown: string): string {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";

		// Fenced code block
		const fenceMatch = line.match(/^\s*```(\S*)\s*$/);
		if (fenceMatch) {
			const lang = fenceMatch[1]
				? ` class="lang-${escapeHtml(fenceMatch[1])}"`
				: "";
			const codeLines: string[] = [];
			i++;
			while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? "")) {
				codeLines.push(lines[i] ?? "");
				i++;
			}
			if (i < lines.length) i++;
			out.push(
				`<pre><code${lang}>${escapeHtml(codeLines.join("\n"))}</code></pre>`,
			);
			continue;
		}

		// Blank line
		if (!line.trim()) {
			i++;
			continue;
		}

		// Horizontal rule
		if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
			out.push("<hr>");
			i++;
			continue;
		}

		// Headings
		const heading = line.match(/^(#{1,6})\s+(.*)$/);
		if (heading) {
			const level = heading[1]?.length ?? 2;
			out.push(
				`<h${level}>${renderInlineMarkdown(heading[2] ?? "")}</h${level}>`,
			);
			i++;
			continue;
		}

		// GFM pipe table
		const next = lines[i + 1];
		if (line.includes("|") && next !== undefined && TABLE_SEP_RE.test(next)) {
			const headers = splitTableCells(line);
			const rows: string[][] = [];
			let j = i + 2;
			while (j < lines.length) {
				const rl = lines[j] ?? "";
				if (!rl.trim() || !rl.includes("|") || /^\s*```/.test(rl)) break;
				rows.push(splitTableCells(rl));
				j++;
			}
			if (headers.length >= 2 && rows.length > 0) {
				const ths = headers
					.map((h) => `<th>${renderInlineMarkdown(h)}</th>`)
					.join("");
				const trs = rows
					.map((row) => {
						const tds = headers
							.map(
								(_, idx) => `<td>${renderInlineMarkdown(row[idx] ?? "")}</td>`,
							)
							.join("");
						return `<tr>${tds}</tr>`;
					})
					.join("");
				out.push(
					`<div class="table-wrap"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`,
				);
				i = j;
				continue;
			}
		}

		// Blockquote
		if (/^\s*>\s?/.test(line)) {
			const quoteLines: string[] = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
				quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
				i++;
			}
			out.push(
				`<blockquote>${quoteLines.map((l) => renderInlineMarkdown(l)).join("<br>")}</blockquote>`,
			);
			continue;
		}

		// Unordered list
		if (/^\s*[-*•]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i] ?? "")) {
				const item = (lines[i] ?? "").replace(/^\s*[-*•]\s+/, "");
				items.push(`<li>${renderInlineMarkdown(item)}</li>`);
				i++;
			}
			out.push(`<ul>${items.join("")}</ul>`);
			continue;
		}

		// Ordered list
		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
				const item = (lines[i] ?? "").replace(/^\s*\d+\.\s+/, "");
				items.push(`<li>${renderInlineMarkdown(item)}</li>`);
				i++;
			}
			out.push(`<ol>${items.join("")}</ol>`);
			continue;
		}

		// Paragraph
		const paraLines: string[] = [];
		while (i < lines.length) {
			const pl = lines[i] ?? "";
			if (
				!pl.trim() ||
				/^\s*```/.test(pl) ||
				/^#{1,6}\s+/.test(pl) ||
				/^\s*[-*•]\s+/.test(pl) ||
				/^\s*\d+\.\s+/.test(pl) ||
				/^\s*>\s?/.test(pl) ||
				(pl.includes("|") &&
					lines[i + 1] !== undefined &&
					TABLE_SEP_RE.test(lines[i + 1] ?? ""))
			) {
				break;
			}
			paraLines.push(pl);
			i++;
		}
		out.push(
			`<p>${paraLines.map((l) => renderInlineMarkdown(l)).join("<br>")}</p>`,
		);
	}

	return out.join("\n");
}

function mimeFromPath(filePath: string): string {
	switch (extname(filePath).toLowerCase()) {
		case ".png":
			return "image/png";
		case ".webp":
			return "image/webp";
		case ".gif":
			return "image/gif";
		default:
			return "image/jpeg";
	}
}

function collectTurnGallery(
	rawText: string,
	inlineImages: InlineImageBlock[] | undefined,
	workspaceDir: string,
): { cleanedMarkdown: string; gallery: ArtifactMediaItem[] } {
	const { text, images } = extractMarkdownImages(rawText);
	const gallery: ArtifactMediaItem[] = [];
	const resolvedWorkspace = resolve(workspaceDir);

	for (const img of images) {
		if (img.kind === "url") {
			const href = safeHref(img.source);
			if (href) gallery.push({ alt: img.alt || undefined, url: href });
			continue;
		}
		const abs = resolve(resolvedWorkspace, img.source);
		const rel = relative(resolvedWorkspace, abs);
		if (rel.startsWith("..") || rel.includes("/../")) continue;
		try {
			const buf = readFileSync(abs);
			if (buf.length === 0 || buf.length > MAX_INLINE_IMAGE_BYTES) continue;
			const mime = mimeFromPath(abs);
			gallery.push({
				alt: img.alt || basename(abs),
				url: `data:${mime};base64,${buf.toString("base64")}`,
			});
		} catch {
			// Skip unreadable local image files.
		}
	}

	if (inlineImages) {
		for (let idx = 0; idx < inlineImages.length; idx++) {
			const img = inlineImages[idx];
			if (!img) continue;
			if (img.data.length > Math.ceil((MAX_INLINE_IMAGE_BYTES * 4) / 3)) {
				continue;
			}
			gallery.push({
				alt: img.filename ?? `Foto ${idx + 1}`,
				url: `data:${img.mimeType};base64,${img.data}`,
			});
		}
	}

	return { cleanedMarkdown: text, gallery };
}

function renderGalleryHtml(gallery: ArtifactMediaItem[]): string {
	if (gallery.length === 0) return "";
	const figs = gallery
		.map((item) => {
			const alt = escapeHtml(item.alt ?? "Imagen");
			const caption = item.alt
				? `<figcaption>${escapeHtml(item.alt)}</figcaption>`
				: "";
			return `<figure><a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(item.url)}" alt="${alt}" loading="lazy"></a>${caption}</figure>`;
		})
		.join("");
	return `<div class="gallery">${figs}</div>`;
}

const PAGE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f8fafc;
  --card: #ffffff;
  --text: #0f172a;
  --muted: #64748b;
  --border: #e2e8f0;
  --accent: #2563eb;
  --user-bg: #eff6ff;
  --code-bg: #f1f5f9;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b1120;
    --card: #111827;
    --text: #e5e7eb;
    --muted: #94a3b8;
    --border: #1f2937;
    --accent: #60a5fa;
    --user-bg: #172554;
    --code-bg: #1e293b;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 1.25rem 1rem 3rem;
  background: var(--bg);
  color: var(--text);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  line-height: 1.6;
}
main { max-width: 920px; margin: 0 auto; }
header {
  margin-bottom: 1.5rem;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid var(--border);
}
header h1 { margin: 0 0 0.25rem; font-size: 1.4rem; }
header .meta { color: var(--muted); font-size: 0.85rem; }
article.turn {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1rem 1.25rem;
  margin-bottom: 1rem;
}
article.turn.user { background: var(--user-bg); }
.role {
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted);
  margin-bottom: 0.5rem;
}
h1, h2, h3, h4 { margin: 1.1em 0 0.4em; line-height: 1.3; }
p { margin: 0.6em 0; }
a { color: var(--accent); word-break: break-word; }
ul, ol { padding-left: 1.35rem; margin: 0.5em 0; }
li { margin: 0.25em 0; }
blockquote {
  margin: 0.75em 0;
  padding: 0.4rem 0.9rem;
  border-left: 3px solid var(--accent);
  color: var(--muted);
}
code {
  background: var(--code-bg);
  padding: 0.12rem 0.35rem;
  border-radius: 4px;
  font-size: 0.9em;
}
pre {
  background: var(--code-bg);
  padding: 0.85rem;
  border-radius: 8px;
  overflow-x: auto;
}
pre code { background: none; padding: 0; }
.table-wrap { overflow-x: auto; margin: 0.9em 0; }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.92rem;
}
th, td {
  border: 1px solid var(--border);
  padding: 0.5rem 0.65rem;
  text-align: left;
  vertical-align: top;
}
th { background: var(--code-bg); font-weight: 600; }
.gallery {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 0.75rem;
  margin-top: 0.9rem;
}
figure {
  margin: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--bg);
}
figure img {
  display: block;
  width: 100%;
  height: 190px;
  object-fit: cover;
}
figcaption {
  padding: 0.4rem 0.6rem;
  font-size: 0.8rem;
  color: var(--muted);
}
`;

export function buildArtifactHtmlDocument(opts: {
	title: string;
	profile: string;
	turns: SessionTurn[];
	workspaceDir: string;
	generatedAt?: Date;
}): string {
	const when = (opts.generatedAt ?? new Date())
		.toISOString()
		.slice(0, 16)
		.replace("T", " ");
	const body = opts.turns
		.map((turn) => {
			const speaker = turn.role === "user" ? "User" : opts.profile;
			const { cleanedMarkdown, gallery } = collectTurnGallery(
				turn.text,
				turn.images,
				opts.workspaceDir,
			);
			const contentHtml = renderMarkdownToHtml(cleanedMarkdown);
			const galleryHtml = renderGalleryHtml(gallery);
			return `<article class="turn ${turn.role}"><div class="role">${escapeHtml(speaker)}</div>${contentHtml}${galleryHtml}</article>`;
		})
		.join("\n");

	return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(opts.title)}</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
<header>
  <h1>${escapeHtml(opts.title)}</h1>
  <div class="meta">${escapeHtml(opts.profile)} · ${escapeHtml(when)} UTC</div>
</header>
${body}
</main>
</body>
</html>`;
}

export function shouldPublishArtifact(
	rawText: string,
	inlineImages: InlineImageBlock[] | undefined,
): boolean {
	if (inlineImages && inlineImages.length > 0) return true;
	if (rawText.length >= 1500) return true;
	const lines = rawText.split("\n");
	for (let i = 0; i < lines.length - 1; i++) {
		if (
			(lines[i] ?? "").includes("|") &&
			TABLE_SEP_RE.test(lines[i + 1] ?? "")
		) {
			return true;
		}
	}
	return false;
}

function formatTimestampSlug(date: Date): string {
	const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
	return `${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

export function publishHtmlArtifact(
	cfg: ArtifactServerConfig,
	opts: {
		title: string;
		profile: string;
		turns: SessionTurn[];
		workspaceDir: string;
		now?: Date;
	},
): { token: string; filePath: string; relPath: string; url: string } {
	mkdirSync(cfg.dir, { recursive: true });
	const html = buildArtifactHtmlDocument({
		...opts,
		generatedAt: opts.now,
	});
	const base = cfg.publicBaseUrl.replace(/\/+$/, "");

	if (cfg.syncCommand) {
		const safeProfile =
			opts.profile.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "bot";
		const token = randomBytes(4).toString("hex");
		const stamp = formatTimestampSlug(opts.now ?? new Date());
		const filename = `${stamp}-${token}.html`;
		const relPath = `${safeProfile}/${filename}`;
		const profileDir = join(cfg.dir, safeProfile);
		mkdirSync(profileDir, { recursive: true });
		const filePath = join(profileDir, filename);
		const tmpPath = `${filePath}.${process.pid}.tmp`;
		writeFileSync(tmpPath, html, { encoding: "utf8", mode: 0o644 });
		renameSync(tmpPath, filePath);

		execFileSync(cfg.syncCommand, [], {
			timeout: 15_000,
			stdio: ["ignore", "ignore", "pipe"],
			env: {
				...process.env,
				PI_BOTS_ARTIFACTS_DIR: cfg.dir,
				PI_BOTS_ARTIFACT_FILE: filePath,
				PI_BOTS_ARTIFACT_REL: relPath,
				PI_BOTS_ARTIFACT_PROFILE: safeProfile,
			},
		});

		return {
			token,
			filePath,
			relPath,
			url: `${base}/${relPath}`,
		};
	}

	const token = randomBytes(16).toString("hex");
	const relPath = `${token}.html`;
	const filePath = join(cfg.dir, relPath);
	const tmpPath = `${filePath}.${process.pid}.tmp`;
	writeFileSync(tmpPath, html, { encoding: "utf8", mode: 0o600 });
	renameSync(tmpPath, filePath);
	return {
		token,
		filePath,
		relPath,
		url: `${base}/v/${token}.html`,
	};
}

export async function publishHtmlArtifactAsync(
	cfg: ArtifactServerConfig,
	opts: {
		title: string;
		profile: string;
		turns: SessionTurn[];
		workspaceDir: string;
		now?: Date;
	},
): Promise<{ token: string; filePath: string; relPath: string; url: string }> {
	if (!cfg.syncCommand) {
		return publishHtmlArtifact(cfg, opts);
	}
	mkdirSync(cfg.dir, { recursive: true });
	const html = buildArtifactHtmlDocument({
		...opts,
		generatedAt: opts.now,
	});
	const base = cfg.publicBaseUrl.replace(/\/+$/, "");
	const safeProfile =
		opts.profile.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "bot";
	const token = randomBytes(4).toString("hex");
	const stamp = formatTimestampSlug(opts.now ?? new Date());
	const filename = `${stamp}-${token}.html`;
	const relPath = `${safeProfile}/${filename}`;
	const profileDir = join(cfg.dir, safeProfile);
	mkdirSync(profileDir, { recursive: true });
	const filePath = join(profileDir, filename);
	const tmpPath = `${filePath}.${process.pid}.tmp`;
	writeFileSync(tmpPath, html, { encoding: "utf8", mode: 0o644 });
	renameSync(tmpPath, filePath);

	await execFileAsync(cfg.syncCommand, [], {
		timeout: 30_000,
		env: {
			...process.env,
			PI_BOTS_ARTIFACTS_DIR: cfg.dir,
			PI_BOTS_ARTIFACT_FILE: filePath,
			PI_BOTS_ARTIFACT_REL: relPath,
			PI_BOTS_ARTIFACT_PROFILE: safeProfile,
		},
	});

	return {
		token,
		filePath,
		relPath,
		url: `${base}/${relPath}`,
	};
}

export function startArtifactServer(
	cfg: ArtifactServerConfig,
	stderr: Pick<NodeJS.WriteStream, "write"> = process.stderr,
): Promise<{ server: Server; close: () => Promise<void> }> {
	const bind = cfg.bind ?? "127.0.0.1";
	const port = cfg.port ?? 8788;
	mkdirSync(cfg.dir, { recursive: true });
	const server = createServer((req, res) => {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Method Not Allowed");
			return;
		}
		const rawUrl = req.url ?? "/";
		const pathname = rawUrl.split("?")[0] ?? "/";
		if (pathname === "/healthz") {
			res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("ok");
			return;
		}
		const match = pathname.match(/^\/v\/([a-f0-9]{24,64})\.html$/);
		if (!match || !TOKEN_RE.test(match[1] ?? "")) {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
			return;
		}
		const filePath = join(cfg.dir, `${match[1]}.html`);
		let html: Buffer;
		try {
			html = readFileSync(filePath);
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Length": String(html.length),
			"Cache-Control": "private, no-store",
			"X-Robots-Tag": "noindex, nofollow",
			"X-Content-Type-Options": "nosniff",
		});
		if (req.method === "HEAD") {
			res.end();
			return;
		}
		res.end(html);
	});

	return new Promise((resolvePromise, rejectPromise) => {
		server.once("error", (err) => {
			stderr.write(
				`pi-bots artifacts: failed to listen on ${bind}:${port}: ${err.message}\n`,
			);
			rejectPromise(err);
		});
		server.listen(port, bind, () => {
			stderr.write(
				`pi-bots artifacts: serving ${cfg.dir} on http://${bind}:${port} (public: ${cfg.publicBaseUrl})\n`,
			);
			resolvePromise({
				server,
				close: () =>
					new Promise<void>((r) => {
						server.close(() => r());
					}),
			});
		});
	});
}
