import { fillPlaceholders, parseSkillMd, sha256Hex, utf8Encode, type Frontmatter } from "@shareskill/core";
import source from "../../../skills/shareskill/SKILL.md?raw";

/**
 * The built-in `shareskill` skill (docs/SPEC.md §15 "The shareskill skill").
 *
 * The single source is `skills/shareskill/SKILL.md` at the repo root, inlined
 * at build time (Vite `?raw`). Its `{{ORIGIN}}` / `{{MCP_URL}}` / `{{HOST}}`
 * placeholders are filled from the serving origin with `fillPlaceholders`
 * from @shareskill/core (the CLI's `install-self-skill` uses the same filler).
 *
 * Shipped by: the skills extension (`skill://<host>/_builtin/shareskill/SKILL.md`,
 * src/mcp/skills.ts), the `setup_shareskill` tool, and
 * `GET /skills/shareskill/SKILL.md` on the web.
 */

export const SHARESKILL_SKILL_NAME = "shareskill";

/** The shareskill skill's SKILL.md with every placeholder filled for `origin` (e.g. `https://shareskill.example.com`). */
export function shareskillSkillMarkdown(origin: string): string {
	return fillPlaceholders(source, origin);
}

export interface ShareskillSkillFile {
	/** The filled SKILL.md. */
	text: string;
	/** Its UTF-8 bytes (what the digest and size are computed from). */
	bytes: Uint8Array;
	/** Lowercase hex sha256 of `bytes`. */
	sha256: string;
	size: number;
	frontmatter: Frontmatter;
}

const cache = new Map<string, Promise<ShareskillSkillFile>>();

/** The filled SKILL.md for `origin` with its sha256, size and frontmatter (memoized per origin per isolate). */
export function shareskillSkillFile(origin: string): Promise<ShareskillSkillFile> {
	const key = new URL(origin).origin;
	let file = cache.get(key);
	if (!file) {
		file = (async () => {
			const text = shareskillSkillMarkdown(key);
			const bytes = utf8Encode(text);
			const parsed = parseSkillMd(text);
			if (!parsed.frontmatter || parsed.frontmatter.name !== SHARESKILL_SKILL_NAME) {
				throw new Error("skills/shareskill/SKILL.md must have frontmatter with name: shareskill");
			}
			return { text, bytes, sha256: await sha256Hex(bytes), size: bytes.byteLength, frontmatter: parsed.frontmatter };
		})();
		file.catch(() => cache.delete(key));
		cache.set(key, file);
	}
	return file;
}
