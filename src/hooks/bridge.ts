/**
 * Hook Bridge - TypeScript logic invoked by shell scripts
 *
 * This module provides the main entry point for shell hooks to call TypeScript
 * for complex processing. The shell script reads stdin, passes it to this module,
 * and writes the JSON output to stdout.
 *
 * Usage from shell:
 * ```bash
 * #!/bin/bash
 * INPUT=$(cat)
 * echo "$INPUT" | node ~/.factory/omd/hook-bridge.mjs --hook=keyword-detector
 * ```
 */

import { detectKeywordsWithType, removeCodeBlocks, getPrimaryKeyword, getAllKeywords } from './keyword-detector/index.js';
import { readRalphState, incrementRalphIteration, clearRalphState, createRalphLoopHook } from './ralph/index.js';
import { processOrchestratorPreTool } from './omd-orchestrator/index.js';
import { addBackgroundTask, completeBackgroundTask } from '../hud/background-tasks.js';
import {
  readVerificationState,
  getArchitectVerificationPrompt,
  clearVerificationState
} from './ralph/index.js';
import { checkIncompleteTodos, StopContext, isContextLimitStop, isUserAbort } from './todo-continuation/index.js';
import { checkPersistentModes, createHookOutput } from './persistent-mode/index.js';
import { activateUltrawork, readUltraworkState } from './ultrawork/index.js';
import {
  readAutopilotState,
  isAutopilotActive,
  getPhasePrompt,
  transitionPhase,
  formatCompactSummary
} from './autopilot/index.js';
import {
  ULTRAWORK_MESSAGE,
  ULTRATHINK_MESSAGE,
  SEARCH_MESSAGE,
  ANALYZE_MESSAGE,
  TODO_CONTINUATION_PROMPT,
  RALPH_MESSAGE
} from '../installer/hooks.js';

// New async hook imports
import {
  processSubagentStop,
  type SubagentStopInput
} from './subagent-tracker/index.js';
import {
  processPreCompact,
  type PreCompactInput
} from './pre-compact/index.js';
import {
  handlePermissionRequest,
  type PermissionRequestInput
} from './permission-handler/index.js';
import {
  handleSessionEnd,
  type SessionEndInput
} from './session-end/index.js';
import {
  handleRecovery,
  handleEditErrorRecovery
} from './recovery/index.js';

/**
 * Input format from Factory Droid hooks (via stdin)
 */
export interface HookInput {
  /** Session identifier */
  sessionId?: string;
  /** User prompt text */
  prompt?: string;
  /** Message content (alternative to prompt) */
  message?: {
    content?: string;
  };
  /** Message parts (alternative structure) */
  parts?: Array<{
    type: string;
    text?: string;
  }>;
  /** Tool name (for tool hooks) */
  toolName?: string;
  /** Tool input parameters */
  toolInput?: unknown;
  /** Tool output (for post-tool hooks) */
  toolOutput?: unknown;
  /** Error raised by the session or an API call (for the recovery hook) */
  error?: unknown;
  /** Working directory */
  directory?: string;
}

/**
 * Output format for Factory Droid hooks (to stdout)
 */
export interface HookOutput {
  /** Whether to continue with the operation */
  continue: boolean;
  /** Optional message to inject into context */
  message?: string;
  /** Reason for blocking (when continue=false) */
  reason?: string;
  /** Modified tool input (for pre-tool hooks) */
  modifiedInput?: unknown;
}

/**
 * Hook types that can be processed
 */
export type HookType =
  | 'keyword-detector'
  | 'stop-continuation'
  | 'ralph'
  | 'persistent-mode'
  | 'session-start'
  | 'session-end'          // NEW: Cleanup and metrics on session end
  | 'pre-tool-use'
  | 'post-tool-use'
  | 'autopilot'
  | 'subagent-stop'
  | 'pre-compact'
  | 'permission-request'
  | 'recovery';            // Context limit / session / edit error recovery

/**
 * Extract prompt text from various input formats
 */
function getPromptText(input: HookInput): string {
  if (input.prompt) {
    return input.prompt;
  }
  if (input.message?.content) {
    return input.message.content;
  }
  if (input.parts) {
    return input.parts
      .filter(p => p.type === 'text' && p.text)
      .map(p => p.text)
      .join(' ');
  }
  return '';
}

/**
 * Process keyword detection hook
 * Detects magic keywords and returns injection message
 * Also activates persistent state for modes that require it (ralph, ultrawork)
 */
function processKeywordDetector(input: HookInput): HookOutput {
  const promptText = getPromptText(input);
  if (!promptText) {
    return { continue: true };
  }

  // Remove code blocks to prevent false positives
  const cleanedText = removeCodeBlocks(promptText);

  // Get all keywords (supports multiple keywords in one prompt)
  const keywords = getAllKeywords(cleanedText);

  if (keywords.length === 0) {
    return { continue: true };
  }

  const sessionId = input.sessionId;
  const directory = input.directory || process.cwd();
  const messages: string[] = [];

  // Process each keyword and collect messages
  for (const keywordType of keywords) {
    switch (keywordType) {
      case 'ralph': {
        // Activate ralph state which also auto-activates ultrawork
        const hook = createRalphLoopHook(directory);
        hook.startLoop(sessionId || 'cli-session', promptText);
        messages.push(RALPH_MESSAGE);
        break;
      }

      case 'ultrawork':
        // Activate persistent ultrawork state
        activateUltrawork(promptText, sessionId, directory);
        messages.push(ULTRAWORK_MESSAGE);
        break;

      case 'ultrathink':
        messages.push(ULTRATHINK_MESSAGE);
        break;

      case 'deepsearch':
        messages.push(SEARCH_MESSAGE);
        break;

      case 'analyze':
        messages.push(ANALYZE_MESSAGE);
        break;

      // For modes without dedicated message constants, return generic activation message
      // These are handled by UserPromptSubmit hook for skill invocation
      case 'cancel':
      case 'autopilot':
      case 'ultrapilot':
      case 'ecomode':
      case 'swarm':
      case 'pipeline':
      case 'ralplan':
      case 'plan':
      case 'tdd':
      case 'research':
        messages.push(`[MODE: ${keywordType.toUpperCase()}] Skill invocation handled by UserPromptSubmit hook.`);
        break;

      default:
        // Skip unknown keywords
        break;
    }
  }

  // Return combined message with delimiter
  if (messages.length === 0) {
    return { continue: true };
  }

  return {
    continue: true,
    message: messages.join('\n\n---\n\n')
  };
}

/**
 * Process stop continuation hook
 * NOTE: Simplified to always return continue: true (soft enforcement only).
 * All continuation enforcement is now done via message injection, not blocking.
 */
async function processStopContinuation(_input: HookInput): Promise<HookOutput> {
  // Always allow stop - no hard blocking
  return { continue: true };
}

/**
 * Process Ralph hook (session.idle event)
 * Continues work loops until completion promise is detected and architect verifies
 */
async function processRalph(input: HookInput): Promise<HookOutput> {
  const sessionId = input.sessionId;
  const directory = input.directory || process.cwd();

  if (!sessionId) {
    return { continue: true };
  }

  // Read Ralph state
  const state = readRalphState(directory);

  if (!state || !state.active) {
    return { continue: true };
  }

  // Check if this is the right session
  if (state.session_id && state.session_id !== sessionId) {
    return { continue: true };
  }

  // Check for existing verification state (architect verification in progress)
  const verificationState = readVerificationState(directory);

  if (verificationState?.pending) {
    // Check if architect has approved (by looking for the tag in transcript)
    // This is handled more thoroughly in persistent-mode hook
    // Here we just remind to spawn architect if verification is pending
    const verificationPrompt = getArchitectVerificationPrompt(verificationState);
    return {
      continue: true,
      message: verificationPrompt
    };
  }

  // Check max iterations
  if (state.iteration >= state.max_iterations) {
    clearRalphState(directory);
    clearVerificationState(directory);
    return {
      continue: true,
      message: `[RALPH LOOP STOPPED] Max iterations (${state.max_iterations}) reached without completion.`
    };
  }

  // Increment and continue
  const newState = incrementRalphIteration(directory);
  if (!newState) {
    return { continue: true };
  }

  const continuationPrompt = `[RALPH LOOP - ITERATION ${newState.iteration}/${newState.max_iterations}]

The task is NOT complete yet. Continue working.

IMPORTANT:
- Review your progress so far
- Continue from where you left off
- When FULLY complete (after Architect verification), run \`/omd-cancel\` (or \`/cancel\`) to cleanly exit and clean up state files. If cancel fails, retry with \`/omd-cancel --force\`.
- Do not stop until the task is truly done

Original task:
${newState.prompt}`;

  return {
    continue: true,
    message: continuationPrompt
  };
}

/**
 * Process persistent mode hook (enhanced stop continuation)
 * Unified handler for ultrawork, ralph, and todo-continuation
 */
async function processPersistentMode(input: HookInput): Promise<HookOutput> {
  const sessionId = input.sessionId;
  const directory = input.directory || process.cwd();

  // Extract stop context for abort detection (supports both camelCase and snake_case)
  const stopContext: StopContext = {
    stop_reason: (input as Record<string, unknown>).stop_reason as string | undefined,
    stopReason: (input as Record<string, unknown>).stopReason as string | undefined,
    end_turn_reason: (input as Record<string, unknown>).end_turn_reason as string | undefined,
    endTurnReason: (input as Record<string, unknown>).endTurnReason as string | undefined,
    user_requested: (input as Record<string, unknown>).user_requested as boolean | undefined,
    userRequested: (input as Record<string, unknown>).userRequested as boolean | undefined,
  };

  const result = await checkPersistentModes(sessionId, directory, stopContext);
  return createHookOutput(result);
}

/**
 * Process session start hook
 * Restores persistent mode states and injects context if needed
 */
async function processSessionStart(input: HookInput): Promise<HookOutput> {
  const sessionId = input.sessionId;
  const directory = input.directory || process.cwd();

  const messages: string[] = [];

  // Check for active autopilot state
  const autopilotState = readAutopilotState(directory);
  if (autopilotState?.active) {
    messages.push(`<session-restore>

[AUTOPILOT MODE RESTORED]

You have an active autopilot session from ${autopilotState.started_at}.
Original idea: ${autopilotState.originalIdea}
Current phase: ${autopilotState.phase}

Continue autopilot execution until complete.

</session-restore>

---

`);
  }

  // Check for active ultrawork state
  const ultraworkState = readUltraworkState(directory);
  if (ultraworkState?.active) {
    messages.push(`<session-restore>

[ULTRAWORK MODE RESTORED]

You have an active ultrawork session from ${ultraworkState.started_at}.
Original task: ${ultraworkState.original_prompt}

Continue working in ultrawork mode until all tasks are complete.

</session-restore>

---

`);
  }

  // Check for incomplete todos
  const todoResult = await checkIncompleteTodos(sessionId, directory);
  if (todoResult.count > 0) {
    messages.push(`<session-restore>

[PENDING TASKS DETECTED]

You have ${todoResult.count} incomplete tasks from a previous session.
Please continue working on these tasks.

</session-restore>

---

`);
  }

  if (messages.length > 0) {
    return {
      continue: true,
      message: messages.join('\n')
    };
  }

  return { continue: true };
}

/**
 * Process pre-tool-use hook
 * Checks delegation enforcement and tracks background tasks
 */
function processPreToolUse(input: HookInput): HookOutput {
  const directory = input.directory || process.cwd();

  // Check delegation enforcement FIRST
  const enforcementResult = processOrchestratorPreTool({
    toolName: input.toolName || '',
    toolInput: (input.toolInput as Record<string, unknown>) || {},
    sessionId: input.sessionId,
    directory,
  });

  // If enforcement blocks, return immediately
  if (!enforcementResult.continue) {
    return {
      continue: false,
      reason: enforcementResult.reason,
      message: enforcementResult.message,
    };
  }

  // Warn about pkill -f self-termination risk (issue #210)
  // Matches: pkill -f, pkill -9 -f, pkill --full, etc.
  if (input.toolName === 'Execute' || input.toolName === 'Bash') {
    const command = (input.toolInput as { command?: string })?.command ?? '';
    if (/\bpkill\b.*\s-f\b/.test(command) || /\bpkill\b.*--full\b/.test(command)) {
      return {
        continue: true,
        message: [
          'WARNING: `pkill -f` matches its own process command line and will self-terminate the shell (exit code 144 = SIGTERM).',
          'Safer alternatives:',
          '  - `pkill <exact-process-name>` (without -f)',
          '  - `kill $(pgrep -f "pattern")` (pgrep does not kill itself)',
          'Proceeding anyway, but the command may kill this shell session.',
        ].join('\n'),
      };
    }
  }

  // Track Task tool invocations for HUD background tasks display
  if (input.toolName === 'Task') {
    const toolInput = input.toolInput as {
      description?: string;
      subagent_type?: string;
      run_in_background?: boolean;
    } | undefined;

    if (toolInput?.description) {
      const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      addBackgroundTask(
        taskId,
        toolInput.description,
        toolInput.subagent_type,
        directory
      );
    }
  }

  // Return enforcement message if present (warning), otherwise continue silently
  return enforcementResult.message
    ? { continue: true, message: enforcementResult.message }
    : { continue: true };
}

/**
 * Read a tool name from either the SDK's snake_case payload or the legacy
 * camelCase shape used by callers of this module.
 */
function getToolName(input: HookInput): string {
  const raw = (input as Record<string, unknown>).tool_name ?? input.toolName;
  return typeof raw === 'string' ? raw : '';
}

/**
 * Normalise tool output to a string. The SDK sends `tool_response`, which may
 * be either a string or a structured object.
 */
function getToolOutput(input: HookInput): string {
  const raw =
    (input as Record<string, unknown>).tool_response ?? input.toolOutput ?? '';
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

/**
 * Process post-tool-use hook
 * Injects a corrective reminder when the Edit tool failed on a stale assumption
 */
function processPostToolUse(input: HookInput): HookOutput {
  const toolName = getToolName(input);
  const toolOutput = getToolOutput(input);

  // Edit error recovery: surface a corrective reminder when the Edit tool
  // failed because the model's assumption about the file was wrong.
  if (toolName && toolOutput) {
    const editResult = handleEditErrorRecovery(toolName, toolOutput);
    if (editResult.attempted && editResult.success) {
      return {
        continue: true,
        message: editResult.message
      };
    }
  }

  return { continue: true };
}

/**
 * Process recovery hook
 * Routes a session or API error through the unified recovery module and
 * injects the corrective guidance for the next turn.
 */
async function processRecovery(input: HookInput): Promise<HookOutput> {
  const toolName = getToolName(input);
  const toolOutput = getToolOutput(input);

  const result = await handleRecovery({
    sessionId: input.sessionId || 'cli-session',
    error: input.error,
    toolName: toolName || undefined,
    toolOutput: toolOutput || undefined
  });

  if (result.attempted && result.success && result.message) {
    return {
      continue: true,
      message: result.message
    };
  }

  return { continue: true };
}

/**
 * Process autopilot hook
 * Manages autopilot state and injects phase prompts
 */
function processAutopilot(input: HookInput): HookOutput {
  const directory = input.directory || process.cwd();

  const state = readAutopilotState(directory);

  if (!state || !state.active) {
    return { continue: true };
  }

  // Check phase and inject appropriate prompt
  const context = {
    idea: state.originalIdea,
    specPath: state.expansion.spec_path || '.omd/autopilot/spec.md',
    planPath: state.planning.plan_path || '.omd/plans/autopilot-impl.md'
  };

  const phasePrompt = getPhasePrompt(state.phase, context);

  if (phasePrompt) {
    return {
      continue: true,
      message: `[AUTOPILOT - Phase: ${state.phase.toUpperCase()}]\n\n${phasePrompt}`
    };
  }

  return { continue: true };
}

/**
 * Main hook processor
 * Routes to specific hook handler based on type
 */
export async function processHook(
  hookType: HookType,
  input: HookInput
): Promise<HookOutput> {
  try {
    switch (hookType) {
      case 'keyword-detector':
        return processKeywordDetector(input);

      case 'stop-continuation':
        return await processStopContinuation(input);

      case 'ralph':
        return await processRalph(input);

      case 'persistent-mode':
        return await processPersistentMode(input);

      case 'session-start':
        return await processSessionStart(input);

      case 'pre-tool-use':
        return processPreToolUse(input);

      case 'post-tool-use':
        return processPostToolUse(input);

      case 'autopilot':
        return processAutopilot(input);

      // New async hook types
      case 'session-end':
        return await handleSessionEnd(input as unknown as SessionEndInput);

      case 'subagent-stop':
        return processSubagentStop(input as unknown as SubagentStopInput);

      case 'pre-compact':
        return await processPreCompact(input as unknown as PreCompactInput);

      case 'permission-request':
        return await handlePermissionRequest(input as unknown as PermissionRequestInput);

      case 'recovery':
        return await processRecovery(input);

      default:
        return { continue: true };
    }
  } catch (error) {
    // Log error but don't block execution
    console.error(`[hook-bridge] Error in ${hookType}:`, error);
    return { continue: true };
  }
}

/**
 * CLI entry point for shell script invocation
 * Reads JSON from stdin, processes hook, writes JSON to stdout
 */
export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const hookArg = args.find(a => a.startsWith('--hook='));

  if (!hookArg) {
    console.error('Usage: node hook-bridge.mjs --hook=<type>');
    process.exit(1);
  }

  const hookType = hookArg.split('=')[1] as HookType;

  // Read stdin
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  const inputStr = Buffer.concat(chunks).toString('utf-8');

  let input: HookInput;
  try {
    input = JSON.parse(inputStr);
  } catch {
    input = {};
  }

  // Process hook
  const output = await processHook(hookType, input);

  // Write output to stdout
  console.log(JSON.stringify(output));
}

// Run if called directly
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error('[hook-bridge] Fatal error:', err);
    process.exit(1);
  });
}
