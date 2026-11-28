import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface DiagnosticPlaybookSection {
  id: string;
  heading: string;
  content: string;
}

export interface DiagnosticPlaybook {
  id: string;
  title: string;
  version: string;
  integrityDigest: string;
  sections: DiagnosticPlaybookSection[];
  content: string;
}

const DEFAULT_PLAYBOOK_ID = "first-screen-sop";
const PLAYBOOK_VERSION = "1.0.0";

function resolvePlaybookPath(playbookId: string, customPlaybookRoot?: string): string {
  const safeId = playbookId.replace(/[^a-zA-Z0-9_-]/g, "");
  const fileName = `${safeId || DEFAULT_PLAYBOOK_ID}.md`;
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(customPlaybookRoot ? [resolve(customPlaybookRoot, fileName)] : []),
    resolve(moduleDir, "../playbooks", fileName),
    resolve(moduleDir, "../../playbooks", fileName),
    resolve(process.cwd(), "packages/guidance/playbooks", fileName)
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Diagnostic playbook not found: ${fileName}`);
}

function parsePlaybookSections(markdown: string): DiagnosticPlaybookSection[] {
  const lines = markdown.split(/\r?\n/);
  const sections: DiagnosticPlaybookSection[] = [];
  let current: { id: string; heading: string; lines: string[] } | undefined;

  for (const line of lines) {
    const match = line.match(/^##\s+(.+)$/);
    if (match) {
      if (current) {
        sections.push({
          id: current.id,
          heading: current.heading,
          content: current.lines.join("\n").trim()
        });
      }
      const heading = match[1]!.trim();
      const numPrefix = heading.match(/^(\d+)\./)?.[1];
      const id = numPrefix ? `dim-${numPrefix}` : heading.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-|-$/g, "");
      current = { id, heading, lines: [line] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  if (current) {
    sections.push({
      id: current.id,
      heading: current.heading,
      content: current.lines.join("\n").trim()
    });
  }
  return sections;
}

/** 加载内置或自定义的中文性能排查 SOP Playbook，并按二级标题切分章节，支持 MCP 按需读取。 */
export async function loadDiagnosticPlaybook(
  playbookId = DEFAULT_PLAYBOOK_ID,
  customPlaybookRoot?: string
): Promise<DiagnosticPlaybook> {
  const filePath = resolvePlaybookPath(playbookId, customPlaybookRoot);
  const content = await readFile(filePath, "utf8");
  const titleMatch = content.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1]!.trim() : playbookId;
  const integrityDigest = createHash("sha256").update(content, "utf8").digest("hex");
  return {
    id: playbookId,
    title,
    version: PLAYBOOK_VERSION,
    integrityDigest,
    sections: parsePlaybookSections(content),
    content
  };
}

export function formatPlaybookSummary(playbook: DiagnosticPlaybook): {
  playbookId: string;
  title: string;
  version: string;
  integrityDigest: string;
  sections: Array<{ id: string; heading: string }>;
} {
  return {
    playbookId: playbook.id,
    title: playbook.title,
    version: playbook.version,
    integrityDigest: playbook.integrityDigest,
    sections: playbook.sections.map((s) => ({ id: s.id, heading: s.heading }))
  };
}

export function getPlaybookFilePath(playbookId = DEFAULT_PLAYBOOK_ID): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../playbooks", `${playbookId}.md`);
}
