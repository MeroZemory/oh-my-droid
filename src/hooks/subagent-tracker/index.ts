/**
 * Subagent Tracker Hook Module
 *
 * Tracks SubagentStop events for comprehensive agent monitoring.
 * Features:
 * - Records subagent task completion / failure
 * - Truncates output summaries
 * - Manages ring buffer of completed subagent history
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { join } from 'path';

// ============================================================================
// Types
// ============================================================================

export interface SubagentInfo {
  agent_id: string;
  agent_type: string;
  started_at: string;
  parent_mode: string;
  task_description?: string;
  file_ownership?: string[];
  /**
   * 'unknown': Droid reported the stop but not its outcome. The current
   * SubagentStop payload carries no task_result / task_error.
   */
  status: 'running' | 'completed' | 'failed' | 'unknown';
  completed_at?: string;
  duration_ms?: number;
  output_summary?: string;
}

export interface SubagentTrackingState {
  agents: SubagentInfo[];
  total_spawned: number;
  total_completed: number;
  total_failed: number;
  /** Stops whose outcome Droid did not report. Absent in older state files. */
  total_unknown?: number;
  last_updated: string;
}

export interface SubagentStopInput {
  session_id: string;
  transcript_path?: string;
  cwd: string;
  permission_mode?: string;
  hook_event_name?: 'SubagentStop';
  stop_hook_active?: boolean;
  /** Current payload: the parent session that started this subagent. */
  calling_session_id?: string;
  tool_execution_count?: number;
  elapsed_time?: number;
  /** Legacy (CLI 1.28.0 parent-session payload only). */
  task_name?: string;
  /** Legacy (CLI 1.28.0 parent-session payload only). */
  task_result?: string;
  /** Legacy (CLI 1.28.0 parent-session payload only). */
  task_error?: string;
}

export interface HookOutput {
  continue: boolean;
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext?: string;
    agent_count?: number;
  };
}

// ============================================================================
// Constants
// ============================================================================

const STATE_FILE = 'subagent-tracking.json';
const MAX_COMPLETED_AGENTS = 100;
const LOCK_TIMEOUT_MS = 5000; // 5 second lock timeout
const LOCK_RETRY_MS = 50; // Retry every 50ms

/**
 * Synchronous sleep using Atomics.wait
 * Avoids CPU-spinning busy-wait loops
 */
function syncSleep(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  const view = new Int32Array(buffer);
  Atomics.wait(view, 0, 0, ms);
}

// ============================================================================
// State Management
// ============================================================================

/**
 * Acquire file lock with timeout and stale lock detection
 */
function acquireLock(directory: string): boolean {
  const lockPath = join(directory, '.omd', 'state', 'subagent-tracker.lock');
  const lockDir = join(directory, '.omd', 'state');

  if (!existsSync(lockDir)) {
    mkdirSync(lockDir, { recursive: true });
  }

  const startTime = Date.now();

  while (Date.now() - startTime < LOCK_TIMEOUT_MS) {
    try {
      // Check for stale lock (older than timeout)
      if (existsSync(lockPath)) {
        const lockContent = readFileSync(lockPath, 'utf-8');
        const lockTime = parseInt(lockContent, 10);
        if (Date.now() - lockTime > LOCK_TIMEOUT_MS) {
          // Stale lock, remove it
          try { unlinkSync(lockPath); } catch { /* ignore */ }
        } else {
          // Lock is held, wait and retry
          syncSleep(LOCK_RETRY_MS);
          continue;
        }
      }

      // Try to create lock atomically
      writeFileSync(lockPath, String(Date.now()), { flag: 'wx' });
      return true;
    } catch (e: any) {
      if (e.code === 'EEXIST') {
        // Lock exists, retry
        syncSleep(LOCK_RETRY_MS);
        continue;
      }
      return false;
    }
  }

  return false; // Timeout
}

/**
 * Release file lock
 */
function releaseLock(directory: string): void {
  const lockPath = join(directory, '.omd', 'state', 'subagent-tracker.lock');
  try {
    unlinkSync(lockPath);
  } catch {
    // Ignore errors
  }
}

/**
 * Get the state file path
 */
export function getStateFilePath(directory: string): string {
  const stateDir = join(directory, '.omd', 'state');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  return join(stateDir, STATE_FILE);
}

/**
 * Read tracking state from file
 */
export function readTrackingState(directory: string): SubagentTrackingState {
  const statePath = getStateFilePath(directory);

  if (!existsSync(statePath)) {
    return {
      agents: [],
      total_spawned: 0,
      total_completed: 0,
      total_failed: 0,
      last_updated: new Date().toISOString(),
    };
  }

  try {
    const content = readFileSync(statePath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    console.error('[SubagentTracker] Error reading state:', error);
    return {
      agents: [],
      total_spawned: 0,
      total_completed: 0,
      total_failed: 0,
      last_updated: new Date().toISOString(),
    };
  }
}

/**
 * Write tracking state to file
 */
export function writeTrackingState(directory: string, state: SubagentTrackingState): void {
  const statePath = getStateFilePath(directory);
  state.last_updated = new Date().toISOString();

  try {
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf-8');
  } catch (error) {
    console.error('[SubagentTracker] Error writing state:', error);
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Detect the current parent mode from state files
 */
function detectParentMode(directory: string): string {
  const stateDir = join(directory, '.omd', 'state');

  if (!existsSync(stateDir)) {
    return 'none';
  }

  // Check in order of specificity
  const modeFiles = [
    { file: 'ultrapilot-state.json', mode: 'ultrapilot' },
    { file: 'autopilot-state.json', mode: 'autopilot' },
    { file: 'swarm-state.json', mode: 'swarm' },
    { file: 'ultrawork-state.json', mode: 'ultrawork' },
    { file: 'ralph-state.json', mode: 'ralph' },
  ];

  for (const { file, mode } of modeFiles) {
    const filePath = join(stateDir, file);
    if (existsSync(filePath)) {
      try {
        const content = readFileSync(filePath, 'utf-8');
        const state = JSON.parse(content);
        if (state.active === true || state.status === 'running' || state.status === 'active') {
          return mode;
        }
      } catch {
        continue;
      }
    }
  }

  return 'none';
}

// ============================================================================
// Hook Processors
// ============================================================================

/**
 * Process SubagentStop event
 */
export function processSubagentStop(input: SubagentStopInput): HookOutput {
  if (!acquireLock(input.cwd)) {
    return { continue: true }; // Fail gracefully
  }

  try {
    const state = readTrackingState(input.cwd);
    const taskName =
      typeof input.task_name === 'string' && input.task_name ? input.task_name : undefined;
    // Legacy payloads key by parent session + task name. The current payload
    // has no task name, but session_id is the subagent's own and
    // calling_session_id names the parent.
    const agentKey = taskName
      ? `${input.session_id}:${taskName}`
      : `${input.calling_session_id ?? 'unknown-parent'}:${input.session_id}`;
    const label = taskName ?? `session ${input.session_id ?? 'unknown'}`;
    const now = new Date().toISOString();
    // Only claim an outcome Droid actually reported.
    const status: SubagentInfo['status'] =
      typeof input.task_error === 'string' && input.task_error
        ? 'failed'
        : typeof input.task_result === 'string'
        ? 'completed'
        : 'unknown';

    const outputSummary = input.task_result
      ? input.task_result.substring(0, 500)
      : input.task_error
      ? input.task_error.substring(0, 500)
      : undefined;

    const agentIndex = state.agents.findIndex((a) => a.agent_id === agentKey);

    if (agentIndex !== -1) {
      const agent = state.agents[agentIndex];
      agent.status = status;
      agent.completed_at = now;
      if (outputSummary) {
        agent.output_summary = outputSummary;
      }
      // Counter was already incremented on the insert path; do not re-increment
      // on duplicate stops or total_completed/total_failed would exceed total_spawned.
    } else {
      const parentMode = detectParentMode(input.cwd);

      const agentInfo: SubagentInfo = {
        agent_id: agentKey,
        agent_type: 'Task',
        started_at: now,
        parent_mode: parentMode,
        task_description: taskName ? taskName.substring(0, 200) : undefined,
        status,
        completed_at: now,
        output_summary: outputSummary,
      };

      state.agents.push(agentInfo);
      state.total_spawned++;

      if (status === 'failed') {
        state.total_failed++;
      } else if (status === 'completed') {
        state.total_completed++;
      } else {
        state.total_unknown = (state.total_unknown ?? 0) + 1;
      }
    }

    // Evict oldest completed agents if over limit
    const completedAgents = state.agents.filter(
      (a) => a.status === 'completed' || a.status === 'failed' || a.status === 'unknown'
    );
    if (completedAgents.length > MAX_COMPLETED_AGENTS) {
      completedAgents.sort((a, b) => {
        const timeA = a.completed_at ? new Date(a.completed_at).getTime() : 0;
        const timeB = b.completed_at ? new Date(b.completed_at).getTime() : 0;
        return timeB - timeA; // Newest first
      });

      const toRemove = new Set(completedAgents.slice(MAX_COMPLETED_AGENTS).map(a => a.agent_id));
      state.agents = state.agents.filter(a => !toRemove.has(a.agent_id));
    }

    // Write updated state
    writeTrackingState(input.cwd, state);

    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'SubagentStop',
        additionalContext:
          status === 'unknown'
            ? `Subagent ${label} stopped (outcome not reported)`
            : `Subagent ${label} ${status}`,
        agent_count: state.agents.filter((a) => a.status === 'running').length,
      },
    };
  } finally {
    releaseLock(input.cwd);
  }
}

// ============================================================================
// Query Functions
// ============================================================================

/**
 * Get count of active (running) agents
 */
export function getActiveAgentCount(directory: string): number {
  const state = readTrackingState(directory);
  return state.agents.filter((a) => a.status === 'running').length;
}

/**
 * Get agents by type
 */
export function getAgentsByType(directory: string, agentType: string): SubagentInfo[] {
  const state = readTrackingState(directory);
  return state.agents.filter((a) => a.agent_type === agentType);
}

/**
 * Get all running agents
 */
export function getRunningAgents(directory: string): SubagentInfo[] {
  const state = readTrackingState(directory);
  return state.agents.filter((a) => a.status === 'running');
}

/**
 * Get tracking stats
 */
export function getTrackingStats(directory: string): {
  running: number;
  completed: number;
  failed: number;
  unknown: number;
  total: number;
} {
  const state = readTrackingState(directory);
  return {
    running: state.agents.filter((a) => a.status === 'running').length,
    completed: state.total_completed,
    failed: state.total_failed,
    unknown: state.total_unknown ?? 0,
    total: state.total_spawned,
  };
}

// ============================================================================
// Main Entry Points
// ============================================================================

/**
 * Handle SubagentStop hook
 */
export async function handleSubagentStop(input: SubagentStopInput): Promise<HookOutput> {
  return processSubagentStop(input);
}

/**
 * Clear all tracking state (for testing or cleanup)
 */
export function clearTrackingState(directory: string): void {
  const statePath = getStateFilePath(directory);
  if (existsSync(statePath)) {
    try {
      unlinkSync(statePath);
    } catch (error) {
      console.error('[SubagentTracker] Error clearing state:', error);
    }
  }
}
