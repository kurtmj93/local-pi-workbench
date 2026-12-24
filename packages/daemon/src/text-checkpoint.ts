import path from "node:path";

export interface CheckpointContentBlock {
  type: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  text?: string;
}

export interface ProjectedEntry {
  sourceEntry: { id: string };
  messages: readonly {
    role: string;
    content?: string | readonly CheckpointContentBlock[];
    toolCallId?: string;
    isError?: boolean;
  }[];
}

export interface EvidenceRecord {
  label: string;
  output: string;
  isError: boolean;
  pinned?: boolean;
}

export interface CheckpointInput {
  entries: readonly ProjectedEntry[];
  firstKeptEntryId: string;
  workdir: string;
  brief: string;
  deliverablePaths: readonly string[];
  summary: string;
  keepRecentTokens: number;
  previousEvidence?: readonly EvidenceRecord[];
  todoChecklist?: string;
}

export interface TextCheckpointResult {
  text: string;
  evidence: EvidenceRecord[];
  evidenceChars: number;
}

const MAX_BRIEF_CHARS = 16_000;
const MAX_RESULT_CHARS = 12_000;
const MAX_LABEL_CHARS = 1_600;
const CLIPPED = "\n[Excerpt shortened in checkpoint]\n";

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor((limit - CLIPPED.length) * 0.65);
  const tail = limit - CLIPPED.length - head;
  return text.slice(0, head) + CLIPPED + text.slice(-tail);
}

function describeCall(block: CheckpointContentBlock, workdir: string): string {
  const args = block.arguments ?? {};
  const cwd = typeof args.cwd === "string" ? path.posix.resolve(workdir, args.cwd) : workdir;
  if (block.name === "bash" && typeof args.command === "string") {
    return "bash in " + cwd + "\n" + args.command;
  }
  if (typeof args.path === "string") {
    const { path: _original, ...parameters } = args;
    const locator = path.posix.resolve(cwd, args.path);
    if (block.name === "write" || block.name === "edit" || block.name === "edit_lines") {
      return block.name + " " + locator;
    }
    return (
      block.name +
      " " +
      locator +
      (Object.keys(parameters).length ? " " + JSON.stringify(parameters) : "")
    );
  }
  return block.name + " " + JSON.stringify(args);
}

function renderLabel(record: EvidenceRecord): string {
  return "\n" + record.label + (record.isError ? " (error)" : "") + "\n";
}

/**
 * Deterministic compaction checkpoint builder: renders completed tool observations
 * with source labels, pinned files (task.md/facts.md), latest error, and checklist,
 * while omitting raw reasoning and image bytes.
 */
export function buildTextCheckpoint(input: CheckpointInput): TextCheckpointResult | undefined {
  const cut = input.entries.findIndex((entry) => entry.sourceEntry.id === input.firstKeptEntryId);
  if (cut < 0 || !input.brief.trim() || !input.summary.trim()) return undefined;

  const pending = new Map<string, CheckpointContentBlock>();
  const evidence: EvidenceRecord[] = [...(input.previousEvidence ?? [])];
  for (const [index, entry] of input.entries.entries()) {
    for (const message of entry.messages) {
      const blocks = Array.isArray(message.content) ? message.content : [];
      if (message.role === "assistant") {
        for (const block of blocks) {
          if (block.type === "toolCall" && block.id) pending.set(block.id, block);
        }
      }
      if (message.role !== "toolResult" || !message.toolCallId) continue;
      const call = pending.get(message.toolCallId);
      pending.delete(message.toolCallId);
      if (!call) continue;
      const source = call.arguments?.path;
      const pinned =
        call.name === "read" &&
        typeof source === "string" &&
        /(?:^|[\\/])(?:task|facts)\.md$/i.test(source);
      if (index < cut && !pinned) continue;
      const output =
        typeof message.content === "string"
          ? message.content
          : blocks
              .map((block) => {
                if (block.type === "text") return block.text ?? "";
                if (block.type === "image") {
                  return "[Image omitted from checkpoint. Re-open its source if needed.]";
                }
                return "";
              })
              .filter(Boolean)
              .join("\n");
      if (output.trim()) {
        evidence.push({
          label: excerpt(describeCall(call, input.workdir), MAX_LABEL_CHARS),
          output,
          isError: Boolean(message.isError),
          ...(pinned ? { pinned: true } : {}),
        });
      }
    }
  }
  if (pending.size) return undefined;

  const paths = input.deliverablePaths.map((name) => "- " + name).join("\n");
  const requirements =
    "## Task requirements\n" + (paths ? "Required deliverables:\n" + paths + "\n\n" : "");
  const checklist = input.todoChecklist?.trim()
    ? "\n\n## Checklist\n" + input.todoChecklist.trim()
    : "";
  const budget = Math.floor(input.keepRecentTokens * 4);
  const heading = "\n\n## Recent tool evidence\nThese records are historical tool observations.\n";
  const room = budget - requirements.length - heading.length - checklist.length;
  if (room < 256) return undefined;
  const brief = excerpt(input.brief.trim(), Math.min(MAX_BRIEF_CHARS, Math.floor(room / 2)));
  let remaining = room - brief.length;

  const selected: { index: number; record: EvidenceRecord }[] = [];
  const seen = new Set<string>();
  const newestFirst = evidence.map((_, index) => index).reverse();
  const latestError = evidence.findLastIndex((record) => record.isError);
  const order = [
    ...newestFirst.filter((index) => evidence[index].pinned),
    ...newestFirst.filter((index) => index === latestError),
    ...newestFirst,
  ];
  const seenPinnedSources = new Set<string>();
  for (const index of order) {
    const record = evidence[index];
    if (record.pinned) {
      if (seenPinnedSources.has(record.label)) continue;
      seenPinnedSources.add(record.label);
      if (brief.includes(record.output.trim())) continue;
    }
    const label = renderLabel(record);
    const key = label + record.output;
    if (seen.has(key)) continue;
    seen.add(key);
    const limit = Math.min(MAX_RESULT_CHARS, remaining - label.length);
    if (limit < 256) continue;
    const output = excerpt(record.output, limit);
    selected.push({ index, record: { ...record, output } });
    remaining -= label.length + output.length;
  }

  const keptEvidence = selected.sort((a, b) => a.index - b.index).map((item) => item.record);
  const recent = keptEvidence.length
    ? heading + keptEvidence.map((record) => renderLabel(record) + record.output).join("")
    : "";
  return {
    text: requirements + brief + "\n\n## Work state\n" + input.summary.trim() + checklist + recent,
    evidence: keptEvidence,
    evidenceChars: recent.length,
  };
}

export function checkpointEvidence(details: unknown): EvidenceRecord[] {
  if (!details || typeof details !== "object" || !("textCheckpointEvidence" in details)) {
    return [];
  }
  const evidence = (details as { textCheckpointEvidence?: unknown }).textCheckpointEvidence;
  if (!Array.isArray(evidence)) return [];
  return evidence.filter(
    (record): record is EvidenceRecord =>
      Boolean(record) &&
      typeof record.label === "string" &&
      typeof record.output === "string" &&
      typeof record.isError === "boolean" &&
      (record.pinned === undefined || record.pinned === true),
  );
}

/** Returns messages added since the request snapshot when its prefix is still valid. */
export function messagesAfterRequest<Message>(
  entries: readonly {
    sourceEntry: { id: string; type: string };
    messages: readonly Message[];
  }[],
  requestLeafId: string | null,
): Message[] | undefined {
  if (requestLeafId === null) return undefined;
  const index = entries.findIndex((entry) => entry.sourceEntry.id === requestLeafId);
  if (index < 0) return undefined;
  const suffix = entries.slice(index + 1);
  if (
    suffix.some(
      ({ sourceEntry }) =>
        sourceEntry.type === "context_edit" || sourceEntry.type === "compaction",
    )
  ) {
    return undefined;
  }
  return suffix.flatMap((entry) => entry.messages);
}
