import type {
  AuditFinding,
  AuditReportDTO,
  PreviewArtifactDTO,
  RegressionResultDTO,
  SemanticReviewMode,
  TodoItem,
  VerificationConfig,
  VerificationRunState,
} from "@pi-workbench/shared";

export interface ExecResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

export type ExecFn = (
  command: string,
  opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal },
) => Promise<ExecResult>;

export interface AuditReport {
  readonly pluginId: string;
  readonly checkedFiles: string[];
  readonly missingTargets: string[];
  readonly findings: AuditFinding[];
  readonly metrics: Record<string, number>;
  readonly durationMs: number;
  readonly hasErrors: boolean;
  errorCount(): number;
  warningCount(): number;
  summaryLine(): string;
  formatForAgent(maxFindings?: number): string;
  toDTO(): AuditReportDTO;
}

export interface SnapshotHandle {
  id: string;
  strategy: "git" | "file-manifest";
  createdAt: number;
  meta: Record<string, unknown>;
}

export interface RestoreResult {
  restoredCount: number;
  removedCount: number;
  summary: string;
}

export interface SnapshotStrategy {
  readonly kind: "git" | "file-manifest";
  capture(workspaceDir: string, opts?: { includePaths?: string[] }): Promise<SnapshotHandle>;
  restore(workspaceDir: string, handle: SnapshotHandle): Promise<RestoreResult>;
  cleanup(handle: SnapshotHandle): Promise<void>;
}

export interface VerifierContext {
  workspaceDir: string;
  sessionDir: string;
  previewDir: string;
  instruction: string;
  finalMessage: string;
  touchedFiles: string[];
  exec: ExecFn;
  pluginConfig: Record<string, unknown>;
  signal: AbortSignal;
}

export interface VerifierDetectionResult {
  detected: boolean;
  confidence: number;
  summary?: string;
  suggestedConfig?: Record<string, unknown>;
}

export interface SemanticReviewAugmentation {
  rubricPrompt?: string;
  structuredSummary?: string;
  unopenedSources?: string[];
}

export interface VerifierPlugin {
  readonly id: string;
  readonly label: string;
  readonly description: string;

  detect(workspaceDir: string): Promise<VerifierDetectionResult>;

  snapshot(ctx: VerifierContext, report?: AuditReport): Promise<SnapshotHandle>;
  restore(ctx: VerifierContext, handle: SnapshotHandle): Promise<RestoreResult>;
  cleanupSnapshot(ctx: VerifierContext, handle: SnapshotHandle): Promise<void>;

  audit(ctx: VerifierContext): Promise<AuditReport>;

  regressed(before: AuditReport, after: AuditReport): RegressionResultDTO;

  capturePreviews?(ctx: VerifierContext, report: AuditReport): Promise<PreviewArtifactDTO[]>;

  semanticReviewContext?(
    ctx: VerifierContext,
    report: AuditReport,
  ): Promise<SemanticReviewAugmentation>;
}

export interface WorkerTurnResult {
  finalMessage: string;
  producedTokens: boolean;
  aborted?: boolean;
}

export type WorkerContinuationFn = (params: {
  prompt: string;
  tag: "repair" | "semantic_fix" | "semantic_cleanup";
  round: number;
  images?: PreviewArtifactDTO[];
}) => Promise<WorkerTurnResult>;

export type SemanticReviewFn = (params: {
  mode: SemanticReviewMode;
  systemPrompt: string;
  prompt: string;
  images?: PreviewArtifactDTO[];
}) => Promise<{ rawText: string; aborted?: boolean }>;

export interface VerificationPipelineOptions {
  config: VerificationConfig;
  plugin: VerifierPlugin;
  workspaceDir: string;
  sessionDir: string;
  previewDir: string;
  instruction: string;
  initialFinalMessage: string;
  touchedFiles: string[];
  todos?: TodoItem[];
  exec: ExecFn;
  pluginConfig?: Record<string, unknown>;
  continueWorker: WorkerContinuationFn;
  runSemanticReview?: SemanticReviewFn;
  /** Optional cross-plugin audit pass (e.g. file-backed Contract Replay + explicit task contracts). */
  extraAudit?: (ctx: VerifierContext, report: AuditReport) => Promise<AuditFinding[]>;
  onStateChange?: (state: VerificationRunState) => void;
  signal: AbortSignal;
}

export interface VerificationPipelineResult {
  finalMessage: string;
  state: VerificationRunState;
  latestReport: AuditReport | null;
}
