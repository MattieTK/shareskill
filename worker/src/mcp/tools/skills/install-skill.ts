import { ClientSchema, DownloadRequestSchema } from "@skillshare/core/api";
import { z } from "zod";
import { recordInstall } from "../../../services/installs.ts";
import { createDownload } from "../../../services/skills.ts";
import { defineTool, jsonResult } from "../../tool.ts";

/** Single-quotes a value for POSIX sh. */
export function sq(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function installSteps(input: { url: string; sha256: string; name: string }): { description: string; command: string }[] {
	const dir = sq(input.name);
	return [
		{ description: "Download to a temporary directory", command: `TMP="$(mktemp -d)" && curl -fsSL -o "$TMP/skill.tar.gz" ${sq(input.url)}` },
		{ description: "Verify the sha256 (macOS)", command: `echo ${sq(`${input.sha256}  `)}"$TMP/skill.tar.gz" | shasum -a 256 -c -` },
		{ description: "Verify the sha256 (Linux)", command: `echo ${sq(`${input.sha256}  `)}"$TMP/skill.tar.gz" | sha256sum -c -` },
		{ description: "Extract into a staging directory", command: `mkdir "$TMP/"${dir} && tar -xzf "$TMP/skill.tar.gz" -C "$TMP/"${dir}` },
		{
			description: "Move into place. Set SKILLS_DIR to your client's skills directory; if the skill is already there, move the old copy aside first",
			command: `test ! -e "$SKILLS_DIR/"${dir} && mv "$TMP/"${dir} "$SKILLS_DIR/"${dir} && rm -rf "$TMP"`,
		},
	];
}

export const installSkillTool = defineTool({
	name: "install_skill",
	description:
		"Get a signed 5-minute download URL, sha256, manifest and flags for a skill, plus shell steps to install it. Records the install. Prefer the skillshare CLI when available.",
	inputSchema: {
		id: z.string().describe("@handle/skill-name"),
		version: DownloadRequestSchema.shape.version.describe("Default: latest"),
		client: ClientSchema.describe("The agent client it is being installed into"),
	},
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	async handler({ id, version, client }, ctx) {
		const download = await createDownload(ctx, { id, version });
		await recordInstall(ctx, { id: download.id, version: download.version, client });
		const name = download.id.slice(download.id.indexOf("/") + 1);
		const warnings: string[] = [];
		if (download.flags.executables.length) warnings.push(`Contains executable files: ${download.flags.executables.join(", ")}. Show them to the user before installing.`);
		if (download.flags.allowed_tools) warnings.push(`Requests allowed-tools: ${download.flags.allowed_tools}.`);
		return jsonResult({
			...download,
			client,
			recommended: `If the skillshare CLI is installed, run: skillshare install ${download.id} --client ${client}. It knows each client's skills directory, verifies the download and keeps the skill updated.`,
			steps: installSteps({ url: download.url, sha256: download.sha256, name }),
			...(warnings.length ? { warnings } : {}),
		});
	},
});
