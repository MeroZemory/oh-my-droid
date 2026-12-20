import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import {
  processSubagentStop,
  readTrackingState,
  getTrackingStats,
  type SubagentStopInput,
} from '../index.js';

describe('subagent-tracker', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omd-subagent-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('records successful SubagentStop event', () => {
    const input: SubagentStopInput = {
      session_id: 'session-123',
      cwd: tempDir,
      hook_event_name: 'SubagentStop',
      task_name: 'Task explore codebase',
      task_result: 'Found all necessary files',
    };

    const output = processSubagentStop(input);
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.hookEventName).toBe('SubagentStop');

    const state = readTrackingState(tempDir);
    expect(state.total_spawned).toBe(1);
    expect(state.total_completed).toBe(1);
    expect(state.total_failed).toBe(0);
    expect(state.agents[0].agent_id).toBe('session-123:Task explore codebase');
    expect(state.agents[0].status).toBe('completed');
    expect(state.agents[0].output_summary).toBe('Found all necessary files');
  });

  it('records failed SubagentStop event when task_error is present', () => {
    const input: SubagentStopInput = {
      session_id: 'session-123',
      cwd: tempDir,
      hook_event_name: 'SubagentStop',
      task_name: 'Task run build',
      task_error: 'Command exited with code 1',
    };

    const output = processSubagentStop(input);
    expect(output.continue).toBe(true);

    const state = readTrackingState(tempDir);
    expect(state.total_spawned).toBe(1);
    expect(state.total_completed).toBe(0);
    expect(state.total_failed).toBe(1);
    expect(state.agents[0].status).toBe('failed');
    expect(state.agents[0].output_summary).toBe('Command exited with code 1');
  });

  it('updates existing agent entry if already tracked without inflating counters', () => {
    const input1: SubagentStopInput = {
      session_id: 'session-1',
      cwd: tempDir,
      task_name: 'task-a',
      task_result: 'partial',
    };
    processSubagentStop(input1);

    const input2: SubagentStopInput = {
      session_id: 'session-1',
      cwd: tempDir,
      task_name: 'task-a',
      task_result: 'done',
    };
    processSubagentStop(input2);

    const state = readTrackingState(tempDir);
    expect(state.agents.length).toBe(1);
    expect(state.agents[0].output_summary).toBe('done');
    // Duplicate stops must not double-count: spawned == completed still holds
    expect(state.total_spawned).toBe(1);
    expect(state.total_completed).toBe(1);
    expect(state.total_failed).toBe(0);
    expect(state.total_completed + state.total_failed).toBe(state.total_spawned);
  });

  it('does not count a completed task in both totals when it later reports an error', () => {
    processSubagentStop({
      session_id: 'session-1',
      cwd: tempDir,
      task_name: 'task-b',
      task_result: 'ok',
    });
    processSubagentStop({
      session_id: 'session-1',
      cwd: tempDir,
      task_name: 'task-b',
      task_error: 'late failure',
    });

    const state = readTrackingState(tempDir);
    expect(state.agents.length).toBe(1);
    expect(state.agents[0].status).toBe('failed');
    expect(state.total_spawned).toBe(1);
    expect(state.total_completed + state.total_failed).toBe(state.total_spawned);
  });

  it('provides tracking stats', () => {
    processSubagentStop({
      session_id: 's1',
      cwd: tempDir,
      task_name: 'task-1',
      task_result: 'ok',
    });
    processSubagentStop({
      session_id: 's1',
      cwd: tempDir,
      task_name: 'task-2',
      task_error: 'fail',
    });

    const stats = getTrackingStats(tempDir);
    expect(stats.completed).toBe(1);
    expect(stats.failed).toBe(1);
    expect(stats.total).toBe(2);
  });
});

/**
 * Current Factory Droid SubagentStop payload. Field list from
 * https://docs.factory.com/reference/hooks-reference (checked 2026-12-21):
 * common fields (session_id, transcript_path, cwd, permission_mode,
 * hook_event_name) are the subagent's own, plus stop_hook_active,
 * tool_execution_count, elapsed_time and calling_session_id. There is no
 * agent_type, and task_name / task_result / task_error "existed only in CLI
 * 1.28.0's parent-session version".
 */
describe('subagent-tracker with the current SubagentStop payload', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omd-subagent-current-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function currentPayload(overrides: Record<string, unknown> = {}): SubagentStopInput {
    return {
      session_id: 'sub-session-7',
      transcript_path: path.join(tempDir, 'sub-session-7.jsonl'),
      cwd: tempDir,
      permission_mode: 'auto-low',
      hook_event_name: 'SubagentStop',
      stop_hook_active: false,
      tool_execution_count: 4,
      elapsed_time: 1234,
      calling_session_id: 'parent-session-1',
      ...overrides,
    } as SubagentStopInput;
  }

  it('records an unknown outcome instead of claiming completion', () => {
    const output = processSubagentStop(currentPayload());

    expect(output.continue).toBe(true);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('undefined');
    expect(context).not.toContain('completed');
    expect(context).toContain('sub-session-7');

    const state = readTrackingState(tempDir);
    expect(state.agents).toHaveLength(1);
    expect(state.agents[0].status).toBe('unknown');
    expect(state.agents[0].agent_id).toBe('parent-session-1:sub-session-7');
    expect(state.agents[0].task_description).toBeUndefined();
    expect(state.total_spawned).toBe(1);
    expect(state.total_completed).toBe(0);
    expect(state.total_failed).toBe(0);
    expect(state.total_unknown).toBe(1);
  });

  it('keeps distinct subagents apart and does not double count a repeated stop', () => {
    processSubagentStop(currentPayload());
    processSubagentStop(currentPayload());
    processSubagentStop(currentPayload({ session_id: 'sub-session-8' }));

    const state = readTrackingState(tempDir);
    expect(state.agents).toHaveLength(2);
    expect(state.total_spawned).toBe(2);
    expect(state.total_unknown).toBe(2);
    expect(state.total_completed + state.total_failed + (state.total_unknown ?? 0)).toBe(
      state.total_spawned
    );
  });

  it('does not treat a legacy name without a result as completed', () => {
    processSubagentStop({ session_id: 's1', cwd: tempDir, task_name: 'task-x' });

    const state = readTrackingState(tempDir);
    expect(state.agents[0].status).toBe('unknown');
    expect(state.agents[0].task_description).toBe('task-x');
    expect(state.total_completed).toBe(0);
    expect(state.total_unknown).toBe(1);
  });

  it('loads a state file written before total_unknown existed', () => {
    fs.mkdirSync(path.join(tempDir, '.omd', 'state'), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, '.omd', 'state', 'subagent-tracking.json'),
      JSON.stringify({
        agents: [],
        total_spawned: 3,
        total_completed: 2,
        total_failed: 1,
        last_updated: '2026-09-01T00:00:00.000Z',
      })
    );

    processSubagentStop(currentPayload());

    const stats = getTrackingStats(tempDir);
    expect(stats.total).toBe(4);
    expect(stats.completed).toBe(2);
    expect(stats.failed).toBe(1);
    expect(stats.unknown).toBe(1);
  });

  it('runs the tracked wrapper against bridge/hooks.cjs with the current payload', () => {
    const result = spawnSync(
      process.execPath,
      [path.join(process.cwd(), 'scripts', 'subagent-tracker.mjs')],
      {
        input: JSON.stringify(currentPayload()),
        encoding: 'utf8',
        env: { ...process.env, HOME: tempDir, USERPROFILE: tempDir },
      }
    );

    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput.additionalContext).not.toContain('undefined');
    expect(readTrackingState(tempDir).agents[0].status).toBe('unknown');
  });
});
