export type FindingSeverity = "error" | "warning" | "info";

export interface AuditFinding {
  severity: FindingSeverity;
  category: string;
  path: string;
  location?: string;
  code?: string;
  message: string;
  metric?: number;
}

export interface AuditReportDTO {
  pluginId: string;
  checkedFiles: string[];
  missingTargets: string[];
  findings: AuditFinding[];
  metrics: Record<string, number>;
  durationMs: number;
  hasErrors: boolean;
  errorCount: number;
  warningCount: number;
  summaryLine: string;
}

export interface RegressionResultDTO {
  regressed: boolean;
  reason: string;
  worsenedCategories: Record<string, { before: number; after: number }>;
  newErrors: AuditFinding[];
}

export interface PreviewArtifactDTO {
  id: string;
  label: string;
  /** Workspace-relative or absolute path on disk. */
  path: string;
  /** Relative URL served by the local daemon (e.g. /previews/<sessionId>/<file>). */
  url?: string;
  kind: "image" | "glb";
  mimeType: string;
  /** Populated for images passed to the VLM; omitted over WS when url is used. */
  dataBase64?: string;
  meta?: Record<string, unknown>;
}

export type SemanticReviewMode = "in_context" | "independent";

export interface SwePluginOptions {
  buildCommand?: string;
  typecheckCommand?: string;
  lintCommand?: string;
  testCommand?: string;
  timeoutSec?: number;
}

export interface BlenderPluginOptions {
  blenderPath?: string;
  entryScript?: string;
  blendFile?: string;
  renderPreviews?: boolean;
  exportGlb?: boolean;
  groundTolerance?: number;
  clashTolerance?: number;
  renderEngine?: "BLENDER_WORKBENCH" | "BLENDER_EEVEE_NEXT" | "BLENDER_EEVEE" | "CYCLES";
  resolution?: number;
  timeoutSec?: number;
}

export interface CustomCheckRule {
  id: string;
  name: string;
  command: string;
  severity: "error" | "warning";
  timeoutSec?: number;
  /** If true, parse stdout as JSON array of AuditFinding objects. */
  jsonFindings?: boolean;
}

export interface CustomPluginOptions {
  checks: CustomCheckRule[];
  previewGlob?: string;
  rubricPrompt?: string;
}

export interface VerificationConfig {
  /** Master toggle: [ ] Deterministic Audit */
  deterministicAudit: boolean;
  /** Active plugin id or "auto" */
  pluginId: "auto" | "swe" | "blender" | "custom";
  /** [ ] Auto-Repair */
  autoRepair: boolean;
  /** Bounded repair round limit (default 3) */
  maxRepairRounds: number;
  /** [ ] Snapshot & Rollback on Regression */
  snapshotRollback: boolean;
  /** [ ] Contract Replay (exposes check_contract tool + auto-replays registered file-backed checks) */
  contractReplay?: boolean;
  /** [ ] Semantic Self-Review */
  semanticReview: boolean;
  /** In-context warm cache vs fresh independent read-only subagent */
  semanticReviewMode: SemanticReviewMode;
  swe?: SwePluginOptions;
  blender?: BlenderPluginOptions;
  custom?: CustomPluginOptions;
}

export type VerificationPhase =
  | "idle"
  | "auditing"
  | "capturing_previews"
  | "repairing"
  | "rolled_back"
  | "semantic_review"
  | "semantic_fixing"
  | "semantic_cleanup"
  | "passed"
  | "failed"
  | "cancelled";

export interface VerificationRoundRecord {
  id: string;
  stage:
    | "pass1_audit"
    | "repair_round"
    | "repair_rollback"
    | "semantic_review"
    | "semantic_fix"
    | "semantic_cleanup"
    | "semantic_rollback";
  round: number;
  timestamp: number;
  durationMs: number;
  summary: string;
  report?: AuditReportDTO;
  regression?: RegressionResultDTO;
  verdict?: "pass" | "gaps" | "incomplete";
  gapsText?: string;
  restoredCount?: number;
}

export interface VerificationRunState {
  phase: VerificationPhase;
  activePluginId: string | null;
  detectedPluginId: string | null;
  detectedSummary?: string;
  currentRound: number;
  maxRounds: number;
  latestReport: AuditReportDTO | null;
  previews: PreviewArtifactDTO[];
  timeline: VerificationRoundRecord[];
  startedAt?: number;
  finishedAt?: number;
}

export interface VerifierDetectionInfo {
  pluginId: string;
  label: string;
  description: string;
  detected: boolean;
  confidence: number;
  summary?: string;
  suggestedConfig?: Record<string, unknown>;
}

export interface ReplayCheckFileRef {
  file: string;
  path?: Array<string | number>;
  keys?: boolean;
  column?: string;
  sheet?: string;
  cell?: string;
  reduce?: "min" | "max" | "sum";
  unit?: string;
}

export type ReplayCheckInputValue = number | Array<number | string> | ReplayCheckFileRef;

export interface ReplayCheckSpec {
  id: string;
  source: string;
  inputs: Record<string, ReplayCheckInputValue>;
  ids?: [string, string];
  field?: string;
  type?: "number" | "integer" | "string" | "boolean" | "object" | "array";
  enum?: unknown[];
  lhs?: string | number;
  op?: "<=" | ">=" | "==";
  rhs?: string | number;
  tolerance?: number;
  sweep?: Record<string, number[]>;
}

export type ReplayCheckStatus = "PASS" | "SENSITIVE" | "FAIL" | "UNKNOWN";

export interface ReplayCheckOutcome {
  id: string;
  source: string;
  status: ReplayCheckStatus;
  detail: string;
  updatedAt: number;
  spec: ReplayCheckSpec;
}
