import { READ_ONLY } from './batch.js';

/**
 * `/plan <task>`: one turn that may only look, then a question, then the work.
 *
 * The approval boundary lives here as a pure decision. The planning turn is
 * handed the read-only tools plus `set_plan` and nothing else — no MCP tools
 * (their side effects cannot be known), no `task` (a sub-agent could be given a
 * writing role), no `bash`. The agent loop also refuses by name any call that
 * is not in this set, so a model that invents a `write_file` call is stopped
 * even under --auto, where approval would otherwise say yes.
 */

/** The only tool names a planning turn may run. Built from the existing read-only set. */
export const PLAN_TOOLS = new Set([...READ_ONLY, 'set_plan']);

/** Whether a tool call is allowed in the planning phase. Mode-independent on purpose. */
export const planPhaseAllows = (name) => PLAN_TOOLS.has(name);

/** The tool definitions offered during the planning turn. */
export const planPhaseTools = (tools) => tools.filter((t) => planPhaseAllows(t.function.name));

/** What a refused call in the planning phase is told. */
export const planRefusal = (name) =>
  `error: ${name} is not available while planning. Only read-only tools and set_plan are. `
  + 'Finish exploring and record the steps with set_plan; nothing is changed until the plan is approved.';

/** The task out of `/plan <task>`: a string (possibly empty) or null when the input is not /plan. */
export function parsePlanCommand(input) {
  const m = /^\/plan(?:\s+([\s\S]*))?$/.exec(input.trim());
  return m ? (m[1] ?? '').trim() : null;
}

/** The message that opens the planning turn. */
export function planPrompt(task) {
  return [
    `Plan this task. Do not do it yet.`,
    '',
    `Task: ${task}`,
    '',
    'You may only read: read_file, list_dir and search. Nothing can be written or run until the user approves.',
    'Look at what you need, then finish by calling set_plan once with the whole checklist: one concrete, ordered',
    'item per step, naming the files involved. Keep every item "todo". After set_plan, reply with one short sentence.',
  ].join('\n');
}

/** `y` keeps the conversation, `c` clears it first, anything else cancels. */
export function parsePlanAnswer(raw) {
  const a = String(raw ?? '').trim().toLowerCase();
  if (a === 'y' || a === 'yes') return 'keep';
  if (a === 'c' || a === 'clear') return 'clear';
  return 'cancel';
}

/** The plan as a numbered list, for the screen and for the implementation message. */
export const planText = (items) => items.map((i, n) => `${n + 1}. ${i.text}`).join('\n');

/**
 * The message that starts the work. With a cleared context it is the whole
 * conversation, so it carries the task and the plan and nothing else.
 */
export function implementPrompt(task, items) {
  return [
    `Task: ${task}`,
    '',
    'The user approved this plan. Carry it out, in order:',
    planText(items),
    '',
    'Start by calling set_plan with these steps, then work through them and mark each one done as you finish it.',
  ].join('\n');
}

/**
 * Leave the terminal idle when the approval question ends without a turn
 * after it (cancelled, or Ctrl-C). An accepted plan starts a turn, which
 * marks the terminal working by itself.
 */
export function settlePlanAnswer(term, choice) {
  if (choice === 'cancel') term.ready();
}
