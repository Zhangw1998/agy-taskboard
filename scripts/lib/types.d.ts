export type TaskTrack = 'fast' | 'slow';

export type ModelTier = 'inherit' | 'pro' | 'flash';

export type TaskStatus =
  | 'pending'
  | 'in_progress'
  | 'review'
  | 'done'
  | 'archived';

export type TaskPriority = 'urgent' | 'normal' | 'low';

export type IsolationMode = 'worktree' | 'direct';

export type CronPolicy = 'spawn_next' | 'reset_todo';

export type AgentCompletePolicy = 'ui_only' | 'chat_confirmed' | 'auto_on_pass';

export type CompletedSource = 'ui' | 'agent_confirmed' | 'agent_auto';

export type RiskLevel = 'low' | 'medium' | 'high';

export type QualityGateStatus = 'passed' | 'failed' | 'none';

export type ReviewVerdict = 'approve' | 'request_changes' | 'comment';

export interface ChecklistItem {
  id: string;
  text: string;
  checked: boolean;
  evidence?: string;
  checkedBy?: 'agent' | 'user';
  checkedAt?: number;
}

export interface TaskDiffSummary {
  filesChanged: number;
  insertions: number;
  deletions: number;
  commitsCount: number;
}

export interface RepoWorktreeEntry {
  relPath: string;
  sourceRepoPath: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

export interface WorktreeMirrorMap {
  mode: 'single' | 'mirror' | 'degraded_direct';
  rootWorktreeDir: string;
  repos: RepoWorktreeEntry[];
  degradedReason?: string;
  createdAt: number;
}

export interface ItemEvidence {
  itemId: string;
  gateId: string;
  detail: string;
}

export interface AcceptanceRun {
  runId: string;
  stamp: string | null;
  at: number;
  required: string[];
  verdict: 'passed' | 'pending' | 'failed';
  items: Array<{ id: string; text: string; gateId?: string; detail?: string; passed: boolean }>;
  gates: Array<{ id: string; name: string; command: string; required: boolean; passed: boolean;
    exitCode: number; durationMs: number; timedOut?: boolean }>;
}

export interface ExecutionReport {
  acceptance?: AcceptanceRun;
  summary: string;
  files: string[];
  verification: string;
  artifacts?: string[];
  risks?: string;
  lessonsLearned?: string;
  specUpdated?: boolean;
}
