import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { SHARED_SKILL_FILES } from "../skills/dist/skills";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill, type StoredPlaybook } from "./playbook";
import type { CompanySettings } from "./settings";

// ---------------------------------------------------------------------------
// Skills over MCP (step 10), with the SDK's own extension
// (@modelcontextprotocol/server/ext/skills). The SDK does the protocol:
//   - skills/list and skills/get, and the capability in the server's extensions
//   - resources/read for every skill file, through one skill:// template
//   - SKILL.md frontmatter parsing, SHA-256 digests and sizes for every file,
//     and the Agent Skills rules (name matches its folder, description length)
// What we decide:
//   - WHICH skills a caller sees: the shared ones for everyone, plus ONE
//     company-playbook built for the caller's company (from the tenant
//     context, never from input)
//   - the cache scope: "private" for everything, because the list and the
//     playbook depend on who is asking
//
// There is no company in any skill URI. Every company's playbook lives at the
// same skill://stockroom/company-playbook/SKILL.md, and what it holds depends
// only on the verified caller, so no URI can name another company's playbook.
//
// The extension has no version field. Clients notice a change by the files'
// digests: a new playbook changes SKILL.md's bytes, so its digest changes and
// the client asks the user to approve the skill again.
// ---------------------------------------------------------------------------

export const SKILLS_BASE_URI = "skill://stockroom/";

/** skills/list, skills/get and skill files all depend on the caller: never cache them for others. */
export const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

export const skillUri = (skill: string, file = "SKILL.md") => `${SKILLS_BASE_URI}${skill}/${file}`;

/** What the per-company skill needs, already bound to the caller's company. */
export interface PlaybookSource {
  playbook: () => Promise<StoredPlaybook | null>;
  settings: () => Promise<CompanySettings>;
}

interface BuiltSkill {
  entry: Skill;
  /** File URI to its text. */
  files: Map<string, string>;
}

async function build(name: string, files: Record<string, string>): Promise<BuiltSkill> {
  const entry = await skillEntry(name, files, { baseUri: SKILLS_BASE_URI });
  return { entry, files: new Map(Object.entries(files).map(([file, text]) => [skillUri(name, file), text])) };
}

/** The shared skills: the same files for every company, holding no company's data. */
export function sharedSkills(): Promise<BuiltSkill[]> {
  return Promise.all(Object.entries(SHARED_SKILL_FILES).map(([name, files]) => build(name, files)));
}

/** The caller's company's playbook skill, built fresh from Neon on each request. */
export async function playbookSkill(source: PlaybookSource): Promise<BuiltSkill> {
  const [playbook, settings] = await Promise.all([source.playbook(), source.settings()]);
  return build(PLAYBOOK_SKILL_NAME, { "SKILL.md": renderPlaybookSkill(playbook, settings) });
}

const mimeTypeOf = (uri: string) => (uri.endsWith(".md") ? "text/markdown" : "text/plain");

/**
 * The skill source for ONE request. Created by the per-request server
 * factory with functions already bound to the caller's company.
 */
export function tenantSkillSource(source: PlaybookSource, onPlaybookError: (error: unknown) => void = () => {}): SkillSource {
  const isPlaybook = (uri: string) => uri.startsWith(`${SKILLS_BASE_URI}${PLAYBOOK_SKILL_NAME}/`);
  // Built at most once per request; a request is one list, get or read.
  let shared: Promise<BuiltSkill[]> | undefined;
  let mine: Promise<BuiltSkill> | undefined;
  const getShared = () => (shared ??= sharedSkills());
  const getMine = () => (mine ??= playbookSkill(source));

  const find = async (uri: string): Promise<BuiltSkill | undefined> => {
    if (isPlaybook(uri)) return getMine();
    return (await getShared()).find((skill) => uri.startsWith(`${SKILLS_BASE_URI}${skill.entry.frontmatter.name}/`));
  };

  return {
    async list() {
      const skills = (await getShared()).map((s) => s.entry);
      try {
        skills.push((await getMine()).entry);
      } catch (error) {
        // The sales database is down: still list the shared skill, which needs
        // no database, rather than failing the whole list.
        onPlaybookError(error);
      }
      return { skills };
    },
    async get(uri) {
      const skill = await find(uri);
      return skill && skill.entry.uri === uri ? skill.entry : undefined;
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      const text = (await find(uri))?.files.get(uri);
      return text === undefined ? undefined : { text, mimeType: mimeTypeOf(uri) };
    },
  };
}

/** The skills extension for one request's server, private-cached. */
export function skillsFor(source: PlaybookSource, onPlaybookError?: (error: unknown) => void): SkillsExtension {
  return new SkillsExtension({
    source: tenantSkillSource(source, onPlaybookError),
    baseUri: SKILLS_BASE_URI,
    cacheHint: SKILLS_CACHE,
    // A malformed skill is our bug: fail loudly in tests rather than drop it quietly.
    strict: true,
  });
}
