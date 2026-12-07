export type TaskTrack = 'fast' | 'slow';

export type ModelTier = 'inherit' | 'pro' | 'flash';

export type TaskStatus =
  | 'backlog'
  | 'plan_review'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'archived';

export type TaskPriority = 'urgent' | 'normal' | 'low';

export type IsolationMode = 'worktree' | 'direct';

export type CronPolicy = 'spawn_next' | 'reset_todo';

export type AgentCompletePolicy = 'ui_only' | 'chat_confirmed' | 'auto_on_pass';

export type CompletedSource = 'ui' | 'agent_confirmed' | 'agent_auto';

export interface ChecklistItem {
  id: string;
  text: string;
  checked: boolean;
  evidence?: string;
  checkedBy?: 'agent' | 'user';
  checkedAt?: number;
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

export interface ExecutionReport {
  summary: string;
  files: string[];
  verification: string;
  artifacts?: string[];
  risks?: string;
}
