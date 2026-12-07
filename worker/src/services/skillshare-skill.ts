import { fillPlaceholders, parseSkillMd, sha256Hex, utf8Encode, type Frontmatter } from "@skillshare/core";
import source from "../../../skills/skillshare/SKILL.md?raw";

/**
 * The built-in `skillshare` skill (docs/SPEC.md §15 "The skillshare skill").
 *
 * The single source is `skills/skillshare/SKILL.md` at the repo root, inlined
 * at build time (Vite `?raw`). Its `{{ORIGIN}}` / `{{MCP_URL}}` / `{{HOST}}`
 * placeholders are filled from the serving origin with `fillPlaceholders`
 * from @skillshare/core (the CLI's `install-self-skill` uses the same filler).
 *
 * Shipped by: the skills extension (`skill://<host>/_builtin/skillshare/SKILL.md`,
 * src/mcp/skills.ts), the `setup_skillshare` tool, and
 * `GET /skills/skillshare/SKILL.md` on the web.
 */

export const SKILLSHARE_SKILL_NAME = "skillshare";

/** The skillshare skill's SKILL.md with every placeholder filled for `origin` (e.g. `https://skillshare.example.com`). */
export function skillshareSkillMarkdown(origin: string): string {
	return fillPlaceholders(source, origin);
}

export interface SkillshareSkillFile {
	/** The filled SKILL.md. */
	text: string;
	/** Its UTF-8 bytes (what the digest and size are computed from). */
	bytes: Uint8Array;
	/** Lowercase hex sha256 of `bytes`. */
	sha256: string;
	size: number;
	frontmatter: Frontmatter;
}

const cache = new Map<string, Promise<SkillshareSkillFile>>();

/** The filled SKILL.md for `origin` with its sha256, size and frontmatter (memoized per origin per isolate). */
export function skillshareSkillFile(origin: string): Promise<SkillshareSkillFile> {
	const key = new URL(origin).origin;
	let file = cache.get(key);
	if (!file) {
		file = (async () => {
			const text = skillshareSkillMarkdown(key);
			const bytes = utf8Encode(text);
			const parsed = parseSkillMd(text);
			if (!parsed.frontmatter || parsed.frontmatter.name !== SKILLSHARE_SKILL_NAME) {
				throw new Error("skills/skillshare/SKILL.md must have frontmatter with name: skillshare");
			}
			return { text, bytes, sha256: await sha256Hex(bytes), size: bytes.byteLength, frontmatter: parsed.frontmatter };
		})();
		file.catch(() => cache.delete(key));
		cache.set(key, file);
	}
	return file;
}
