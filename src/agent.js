import { streamChat, modelSeesImages } from './client.js';
import { DENIED_BY_SETTINGS, deniedBySettingsMessage } from './approval.js';
import {
  TOOLS, NEEDS_APPROVAL, runTool, bound, describe, preview, mcpNeedsApproval,
  grantsNeeded, rememberGrants, declineGrants, credentialMatches,
  readCheck, readTarget, grantReadFolder, declineRead, session,
} from './tools.js';
import { config, shouldPreserveThinking } from './config.js';
import { forRequest } from './reasoning.js';
import { forWire, imageMessage, IMAGE_NOT_SHOWN, warnNoVisionOnce } from './image.js';
import { noteUsage } from './profiles.js';
import { c, fmtUsage, spinner, liveLine, toolResultLines } from './ui.js';
import { markdownStream } from './markdown.js';
import { compact, isOverflow, report } from './compact.js';
import { maybeDistill } from './distill.js';
import { runPre, runPost, trackTool } from './hooks.js';
import {
  carryChecklist, clearPlan, openItems, outstandingLines, planLines, pushNudge,
} from './plan.js';
import { runTask, taskTools } from './subagent.js';
import { planRefusal } from './planmode.js';
import { READ_ONLY, planBatches, runConcurrently } from './batch.js';
import { drainSteering } from './steer.js';

export const SYSTEM = `You are kronk-cli, a terse coding assistant running fully offline on the user's machine.

Rules:
- Inspect before you answer. Use read_file / list_dir / search rather than guessing at code.
- To change an existing file use edit_file (an exact string replacement), not write_file, which rewrites the whole file and is for new files.
- Prefer one decisive action over narrating options.
- Keep prose short. Code blocks should be complete and runnable.
- The working directory is the user's project root. Paths are relative to it. You are already inside it. Do not \`cd\` above it. If a command reports that this is not a git repository, you have left the project — return to it rather than searching elsewhere.
- When the user names a file or folder outside the launch folder, just call read_file, list_dir or search with that path: the user is asked for permission, so never tell them to copy, move or drag the file in. If the result says the read was declined or is not available, accept that and say so.`;

export const SYSTEM_AUTO = `${SYSTEM}

You are running autonomously on a whole task. Finish it before you stop.
- Before your first edit, call set_plan with one item per acceptance criterion, requirement or checkbox in the request. Copy the wording of the request; do not paraphrase it into something easier.
- If the request calls a step required, mandatory, or a first step, it is an item, and it is done before the work it gates.
- Update the plan with set_plan after each item. Record progress with the tool, not in prose.
- Do not ask the user questions. Make a reasonable choice and proceed.
- After you write code, RUN it with bash and fix whatever breaks.
- Never claim something works unless you have executed it and seen the output.
- Work in small steps: one file or one command per tool call.
- Do not reply with a summary while any item is not done. If an item cannot be completed, say in your reply why it was not possible, and only then mark it done — never silently.
- Before the final reply, re-read the original request and check every item against it.
- When every item is genuinely done, reply with a short summary of what you changed.`;

/**
 * The reasoning half of an assistant message, or nothing at all.
 *
 * A model that emitted no reasoning — `--no-think`, or a non-reasoning model —
 * must produce exactly the message this agent has always produced, so the key
 * is absent rather than empty.
 */
const thought = (reasoning) => (reasoning ? { reasoning_content: reasoning } : {});

/**
 * Compact in place, preserving the caller's array identity.
 *
 * `auto` is passed through so the summarizer sees the same reasoning-replay
 * view as the wire request that just overflowed — see `compact` in
 * src/compact.js.
 */
async function compactInto(messages, { out = console.log, ...opts }) {
  const res = await compact(messages, opts);
  if (res.failed || res.skipped) { out(report(res)); return false; }
  messages.splice(0, messages.length, ...res.messages);
  out(report(res));
  return true;
}

/** How many times a premature "done" is handed back before the turn ends anyway. */
const MAX_NUDGES = 2;

/**
 * Say what was not finished, and hand the transcript back fit to be continued.
 *
 * Nothing is taken out of it on the way. A turn always ends on an assistant
 * message — the reply, or the step-cap note — so a nudge is never left sitting
 * directly before the next typed prompt.
 */
function endTurn(messages, { out = console.log, plan = true } = {}) {
  if (plan) outstandingLines().forEach((l) => out(l));
  return messages;
}

/**
 * Put the question for a read outside the launch folder, if there is one to put.
 *
 * Returns the paths allowed for this one call (a "yes once"), or undefined. A
 * folder grant and a refusal are recorded in the session instead, so the tool
 * layer sees them without being told. This runs before the call starts and one
 * call at a time, even for calls that then run together: two questions open on
 * one terminal would answer each other.
 *
 * `readAccess` is absent when nobody can be asked (a pipe, `--deny`, a rescue
 * job); the tool then refuses by itself, saying so.
 */
async function askForRead(name, args, { readAccess, out }) {
  if (!readAccess || !READ_ONLY.has(name)) return undefined;
  let v;
  try {
    const p = readTarget(name, args);
    if (p === null) return undefined;
    v = readCheck(p, { kind: name, interactive: true });
  } catch { return undefined; }     // runTool reports a path it cannot resolve
  if (v.action !== 'ask') return undefined;
  const answer = await readAccess({ path: v.abs, folder: v.folder, wide: v.wide, root: session.root, kind: name });
  if (answer === 'folder' && v.folder) {
    grantReadFolder(v.folder);
    out(c.grey(`  reading ${v.folder}/ is allowed for this session`));
    return undefined;
  }
  if (answer === 'yes' || answer === 'folder') return new Set([v.abs]);
  if (answer !== 'refuse') declineRead(v.abs);
  return undefined;
}

/** Stands in for `liveLine()` under a pane, which is drawing the same seconds itself. */
const QUIET_LIVE = { update() {}, done() {} };

/**
 * Run one user turn to completion, looping while the model requests tools.
 *
 * `grant(binary, paths)` resolves to 'yes' | 'no' | 'always'; asked before a
 * command that needs a credential store the sandbox denies.
 * `readAccess({ path, folder, root, kind })` resolves to 'yes' | 'folder' | 'no';
 * asked before a read-only tool reaches outside the launch folder. Left out,
 * such a read is refused.
 * `approve(name, args)` returns a boolean; used for mutating tools. `auto` is
 * autonomous mode — the system prompt in force, not `--yes` — and decides
 * both whether a premature "done" is handed back or accepted, and (via
 * src/reasoning.js) whether the current task's reasoning defaults to being
 * replayed on the wire.
 */
export async function runTurn({
  messages, model, signal, approve, grant, mcp, auto = false, maxSteps = config.maxSteps,
  readAccess = null, tools: toolset = TOOLS, plan: usePlan = true, out = console.log, stream = true, depth = 0,
  // Print nothing that redraws the current line — the spinner and the live
  // command line. Set by src/subagent.js when a pane is drawing the run, and
  // the pane owns the bottom of the screen for as long as it is up.
  quiet = false,
  // Called with the transcript so far after every round. Only src/subagent.js
  // passes one: a delegated run is the transcript nobody would otherwise keep,
  // and the round that ends it may be a throw or a step cap rather than a
  // return, so it has to be written as it happens.
  onStep = null,
  // Lines the user typed while this turn ran (src/steer.js). Emptied into the
  // transcript between rounds; whatever is left when the turn ends is the
  // caller's. Only the REPL passes one, so a sub-agent or one-shot never steers.
  steering = null,
  // Called with the number of lines just injected, so the caller can say so.
  onSteer = null,
  // The window and the output cap belong to `model`, not to the session: a
  // sub-agent may be running on a different model with a different profile.
  window = config.contextWindow, maxTokens = config.maxTokens,
  // A set of tool names, and nothing else may run: not offered, and refused by
  // name if called anyway. Approval is not consulted for those, so this holds
  // under --auto too. Only the planning turn passes one (src/planmode.js).
  only = null,
}) {
  // `taskTools` is empty below the top level, which is the whole recursion
  // guard: a sub-agent is never handed the tool that spawns one.
  if (only) mcp = undefined;
  const tools = only
    ? toolset.filter((t) => only.has(t.function.name))
    : [...toolset, ...taskTools(depth), ...(mcp ? mcp.toolDefs() : [])];
  const knownTools = new Set(tools.map((t) => t.function.name));
  let totalUsage = null;
  let step = 0;
  let compacted = false;
  let nudges = 0;

  // A plan belongs to one task, not to a session. Only the store is cleared:
  // a checklist the previous turn left in the transcript is history, it is
  // already in the prompt prefix, and rewriting history is what evicts the
  // prompt cache — see `carryChecklist`.
  if (usePlan) clearPlan();
  // The planning phase writes a plan that is all todo on purpose: nothing to
  // report as unfinished, and nothing to tell the model to work through.
  const tracking = usePlan && !only;

  for (;;) {
    step += 1;
    if (Number.isFinite(maxSteps) && step > maxSteps) {
      out(c.yellow(`  ⛔ step cap reached (${maxSteps}). Stopping.`));
      out(c.grey(depth
        ? '     raise it with KRONK_SUBAGENT_STEPS'
        : '     raise it with --steps N, or /steps N in the REPL'));
      messages.push({ role: 'assistant',
        content: depth
          ? `(stopped: the sub-agent reached its step cap of ${maxSteps} before finishing)`
          : '(stopped: step cap reached)' });
      return endTurn(messages, { out, plan: tracking });
    }
    let sp = quiet ? null : spinner(depth ? 'sub-agent' : 'thinking');
    let text = '';
    let reasoning = '';
    let calls = [];
    let wroteAnything = false;
    let inReasoning = false;
    // One renderer per step: a fence left open by one answer must not colour
    // the next one as code.
    const md = markdownStream();

    try {
      for await (const ev of streamChat({
        model,
        // The history keeps every step's reasoning; only the current task's
        // share of it goes on the wire. See src/reasoning.js.
        messages: forRequest(messages, auto).map(forWire),
        tools,
        signal,
        maxTokens,
        noThink: config.noThink,
        // Re-read every step: this has to hold for the tool-loop follow-ups too,
        // and `/think` can flip the answer between one turn and the next.
        preserveThinking: shouldPreserveThinking(),
      })) {
        if (ev.type === 'reasoning') {
          // Accumulated before the display check: whether the user watches the
          // model think has nothing to do with whether the model gets it back.
          reasoning += ev.value;
          // A sub-agent's reasoning is not the answer, and a second stream
          // interleaved with the caller's is unreadable. See runTask.
          if (!stream || !config.showThinking) continue;
          if (sp) { sp.stop(); sp = null; }
          if (!inReasoning) { process.stdout.write(c.grey('\n  ┄ thinking ┄\n  ')); inReasoning = true; }
          process.stdout.write(c.grey(ev.value.replace(/\n/g, '\n  ')));
          wroteAnything = true;
        }

        else if (ev.type === 'text') {
          text += ev.value;
          if (!stream) continue;
          if (sp) { sp.stop(); sp = null; }
          if (inReasoning) { process.stdout.write(c.grey('\n  ┄─────────┄\n\n')); inReasoning = false; }
          // Rendered a line at a time — see src/markdown.js. `text` keeps the
          // model's own copy: what goes back in the conversation is never the
          // screen's version of it.
          process.stdout.write(md.write(ev.value));
          wroteAnything = true;
        }

        else if (ev.type === 'usage') {
          totalUsage = ev.value;
        }

        else if (ev.type === 'done') {
          calls = ev.calls;
        }
      }
    } catch (e) {
      if (sp) { sp.stop(); sp = null; }
      // A failed request can still have spent tokens (Kronk sends the usage
      // with the error). Count them, or the status line and /context run low.
      if (totalUsage && !depth) {
        config.lastUsed = (totalUsage.prompt_tokens ?? 0) + (totalUsage.completion_tokens ?? 0);
      }
      if (isOverflow(e) && !config.autoCompact) {
        throw new Error(`${e.message} (auto-compaction is off: shorten the input, or drop --no-compact)`, { cause: e });
      }
      if (isOverflow(e) && !compacted) {
        compacted = true;
        out(c.yellow('\n  context full — compacting and retrying'));
        // The plan itself is module state, so compaction cannot reach it. The
        // snapshot it just summarised away is not put back: there is no tool
        // result left to carry one, and inserting a message here would be the
        // rewrite `carryChecklist` exists to avoid. The next round's tool
        // results carry the plan again.
        if (await compactInto(messages, { model, signal, auto, out, window, maxTokens })) {
          step -= 1;
          continue;
        }
      }
      throw e;
    } finally {
      if (sp) sp.stop();
    }

    if (inReasoning) process.stdout.write(c.grey('\n  ┄─────────┄\n'));
    // The last line has no newline to trigger it: an answer that ends mid-line
    // would otherwise be held in the renderer and never printed.
    if (stream) process.stdout.write(md.flush());
    if (wroteAnything) process.stdout.write('\n');
    if (totalUsage) {
      out(fmtUsage(totalUsage, window));
      noteUsage(model, totalUsage);
      // The status line reports the conversation the user is typing into. A
      // sub-agent's window is its own and is thrown away with it.
      if (!depth) {
        config.lastUsed = (totalUsage.prompt_tokens ?? 0) + (totalUsage.completion_tokens ?? 0);
      }
    }

    if (config.autoCompact && window && totalUsage) {
      const used = (totalUsage.prompt_tokens ?? 0) + (totalUsage.completion_tokens ?? 0);
      if (used / window >= config.compactAt) {
        out(c.yellow(`  context ${Math.round((used / window) * 100)}% full — compacting`));
        if (!await compactInto(messages, { model, signal, auto, out, window, maxTokens })) {
          config.autoCompact = false;
        }
      }
    }

    // No tools requested → the turn is finished.
    if (calls.length === 0) {
      if (!text.trim()) {
        // Reasoning models sometimes spend the whole budget thinking and emit no
        // answer. Say so rather than returning silence.
        out(c.yellow('  (model produced no answer — raise KRONK_MAX_TOKENS or /thinking off)'));
        messages.push({ role: 'assistant', content: '(no answer produced)', ...thought(reasoning) });
      } else {
        messages.push({ role: 'assistant', content: text, ...thought(reasoning) });
      }

      // A plan with open items means it stopped early. Hand the list back and
      // keep going — but only when nobody is watching, and only twice: past
      // that the model is not going to finish, and looping is worse than
      // reporting what is left.
      if (tracking && auto && openItems().length && nudges < MAX_NUDGES) {
        nudges += 1;
        pushNudge(messages);
        out(c.yellow(`  ⚠ ${openItems().length} checklist items still open — continuing`));
        continue;
      }
      return endTurn(messages, { out, plan: tracking });
    }

    messages.push({
      role: 'assistant',
      content: text,
      ...thought(reasoning),
      tool_calls: calls.map((t) => ({
        id: t.id, type: 'function',
        function: { name: t.name, arguments: t.args || '{}' },
      })),
    });

    // Consecutive read-only calls overlap; everything else keeps its place.
    // MCP and `task` are excluded by name, and a name not in `tools` is a call
    // to a tool that does not exist, which runTool answers on its own.
    const parsed = new Map();
    for (const call of calls) {
      try { parsed.set(call, JSON.parse(call.args || '{}')); } catch { /* reported below */ }
    }
    const batchOf = new Map();
    for (const batch of planBatches(calls, (call) => parsed.has(call)
      && !mcp?.has(call.name) && READ_ONLY.has(call.name)
      && tools.some((t) => t.function.name === call.name))) {
      if (batch.length > 1) batchOf.set(batch[0], batch);
    }
    const handled = new Set();
    // Only read_file shows images, and only the first answer costs a request.
    const visionFor = (name) => (name === 'read_file' ? modelSeesImages(model) : undefined);
    // Images read_file produced this round, sent as one user message after the
    // tool results (a tool message cannot carry an image).
    const roundImages = [];

    for (const call of calls) {
      if (handled.has(call)) continue;
      const batch = batchOf.get(call);
      if (batch) {
        batch.forEach((b) => handled.add(b));
        if (signal?.aborted) {
          for (const b of batch) {
            messages.push({ role: 'tool', tool_call_id: b.id, content: 'error: interrupted by user' });
          }
          continue;
        }
        const at = Number.isFinite(maxSteps) ? `${step}/${maxSteps}` : `${step}`;
        // Labels first and results last, both in call order, so the screen reads
        // as it would have run one by one. No liveLine: it rewrites the current
        // line, and several of them would fight over it.
        for (const b of batch) {
          out(`${c.grey(`  ${at}`)} ${c.blue(`⚙ ${describe(b.name, parsed.get(b))}`)}`);
        }
        // Questions first, one at a time, before anything runs side by side.
        const allowed = new Map();
        for (const b of batch) allowed.set(b, await askForRead(b.name, parsed.get(b), { readAccess, out }));
        // Hooks run per call, as on the serial path: a pre-hook that blocks
        // read_file must not be bypassed just because the call was batched.
        // Warnings are collected and printed in call order with the results.
        const ran = await runConcurrently(batch, async (b) => {
          const bArgs = parsed.get(b);
          const pre = await runPre(config.hooks, b.name, bArgs);
          if (pre.blocked) return { pre, result: `error: blocked by a pre-tool hook: ${pre.message}` };
          const images = [];
          const vision = await visionFor(b.name, bArgs);
          const untrack = trackTool(b.name, knownTools);
          let result;
          try { result = await runTool(b.name, bArgs, { images, vision, allowRead: allowed.get(b) }); } finally { untrack(); }
          if (result.startsWith(IMAGE_NOT_SHOWN)) warnNoVisionOnce(model, (l) => out(c.yellow(l)));
          return { pre, result, images, post: await runPost(config.hooks, b.name, bArgs, result) };
        });
        for (const [i, b] of batch.entries()) {
          const { pre, post } = ran[i];
          pre.warnings.forEach((w) => out(c.yellow(`  ${w} (pre-hook for ${b.name})`)));
          post?.warnings.forEach((w) => out(c.yellow(`  ${w} (post-hook for ${b.name})`)));
          let result = ran[i].result;
          if (pre.blocked) out(c.red('  ✗ blocked by hook'));
          else {
            result = await maybeDistill(result, {
              model, signal, out, command: describe(b.name, parsed.get(b)), tool: b.name, args: parsed.get(b),
            });
            if (post.note) result = `${result}\n${post.note}`;
          }
          if (result.startsWith('error:')) toolResultLines(result).forEach((l) => out(l));
          else out(c.grey(`  ✓ ${result.split('\n').length} lines`));
          messages.push({ role: 'tool', tool_call_id: b.id, content: bound(result) });
          if (!pre.blocked) roundImages.push(...ran[i].images);
        }
        continue;
      }
      if (signal?.aborted) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: 'error: interrupted by user' });
        continue;
      }
      let args;
      try { args = JSON.parse(call.args || '{}'); }
      catch {
        messages.push({ role: 'tool', tool_call_id: call.id,
          content: `error: arguments were not valid JSON: ${call.args}` });
        continue;
      }

      if (only && !only.has(call.name)) {
        out(c.red(`  ✗ ${call.name} is not allowed in this phase`));
        messages.push({ role: 'tool', tool_call_id: call.id, content: planRefusal(call.name) });
        continue;
      }

      const at = Number.isFinite(maxSteps) ? `${step}/${maxSteps}` : `${step}`;
      const isMcp = Boolean(mcp?.has(call.name));
      // The same list the model was offered, not just the name it used: with
      // delegation off, or below the top level, a `task` call is a call to a
      // tool that does not exist and falls through to runTool saying so.
      //
      // By name, not by identity — src/subagent.js rebuilds the task tool's
      // definition object whenever the served-model list changes, so an
      // object captured in `tools` at the top of this turn need not be the
      // same reference `taskTools` would hand back if asked again now.
      const isTask = !isMcp && call.name === 'task' && tools.some((t) => t.function.name === 'task');
      const label = isMcp
        ? `${c.magenta('⚙')} ${call.name} ${c.grey(JSON.stringify(args).slice(0, 120))}`
        : `${c.blue(`⚙ ${describe(call.name, args)}`)}`;
      out(`${c.grey(`  ${at}`)} ${label}`);

      if (isMcp ? mcpNeedsApproval(call.name) : NEEDS_APPROVAL.has(call.name)) {
        const body = preview(call.name, args);
        if (body) out(body.split('\n').map((l) => `    ${l}`).join('\n'));
        const ok = await approve(call.name, args);
        if (ok === DENIED_BY_SETTINGS) {
          out(c.red('  ✗ denied by settings (--deny)'));
          messages.push({ role: 'tool', tool_call_id: call.id, content: deniedBySettingsMessage(call.name) });
          continue;
        }
        if (!ok) {
          out(c.red('  ✗ denied'));
          messages.push({ role: 'tool', tool_call_id: call.id,
            content: 'error: the user denied this action. Ask what to do instead.' });
          continue;
        }
      }

      const allowRead = isMcp || isTask ? undefined : await askForRead(call.name, args, { readAccess, out });

      // Ask here, not in the tool layer, and not after this point.
      //
      // `liveLine()` below starts a 120 ms interval that rewrites the current
      // line with `\r…\x1b[K` unconditionally, so a question printed once it is
      // running gets overwritten between the asking and the answering. This is
      // the last moment at which stdout belongs to us, and it is next door to
      // the approval prompt the user already expects, which is where a second
      // question belongs anyway.
      if (call.name === 'bash' && grant) {
        const needed = grantsNeeded(args.cmd);
        if (needed.length) {
          // Name the tool the user recognises, from the same scan that found
          // the paths — so the question cannot name one binary while granting
          // for another.
          const binary = credentialMatches(args.cmd)
            .find((m) => m.paths.some((p) => needed.includes(p)))?.bin ?? 'this command';
          const answer = await grant(binary, needed);
          if (answer === 'yes' || answer === 'always') {
            try {
              const wrote = rememberGrants(needed, { persist: answer === 'always' });
              if (wrote) out(c.grey(`  remembered in ${wrote}`));
            } catch (e) {
              // Failing to persist must not fail the command. The grant is
              // already in force for this session either way.
              out(c.yellow(`  ${e.message}`));
            }
          } else {
            declineGrants(needed);
          }
        }
      }

      // After approval, never before: a hook can refuse a call but cannot
      // approve one. Sub-agents run through this same loop, so they are covered.
      const pre = await runPre(config.hooks, call.name, args);
      pre.warnings.forEach((w) => out(c.yellow(`  ${w} (pre-hook for ${call.name})`)));
      if (pre.blocked) {
        out(c.red('  ✗ blocked by hook'));
        messages.push({ role: 'tool', tool_call_id: call.id,
          content: `error: blocked by a pre-tool hook: ${pre.message}` });
        continue;
      }

      let result;
      const untrack = trackTool(call.name, knownTools);
      try {
        if (isTask) {
          // No `liveLine` around this one. It rewrites the current line every
          // 120 ms, which would erase the sub-agent's own output as fast as it
          // is printed.
          try {
            result = await runTask(args, { run: runTurn, model, signal, approve, grant, readAccess, out });
          } catch (e) {
            // Errors are data here exactly as they are in `runTool`: a
            // sub-agent that died does not take the turn that delegated to it
            // down with it.
            result = `error: the sub-agent failed — ${e.message}`;
          }
        } else {
          const live = quiet ? QUIET_LIVE : liveLine();
          try {
            result = isMcp
              ? bound(await mcp.call(call.name, args))
              : await runTool(call.name, args, {
                  signal,
                  allowRead,
                  images: roundImages,
                  vision: await visionFor(call.name, args),
                  onProgress: (info) => live.update({ ...info, window }),
                });
          } finally {
            live.done();
          }
          if (typeof result === 'string' && result.startsWith(IMAGE_NOT_SHOWN)) warnNoVisionOnce(model, (l) => out(c.yellow(l)));
        }
      } finally { untrack(); }

      // set_plan hands back a rendering of what the harness just stored; paying a
      // second model call to paraphrase our own text would be pure waste.
      // A sub-agent's report is already the distillation of everything it
      // read; paying a second model call to summarise a summary is waste.
      const post = await runPost(config.hooks, call.name, args, result);
      post.warnings.forEach((w) => out(c.yellow(`  ${w} (post-hook for ${call.name})`)));
      if (call.name !== 'set_plan' && !isTask) {
        result = await maybeDistill(result, {
          model, signal, out, command: args.cmd ?? describe(call.name, args), tool: call.name, args,
        });
      }
      // After distilling, so a short note is never summarised away.
      if (post.note) result = `${result}\n${post.note}`;
      const failed = result.startsWith('error:');
      if (failed) toolResultLines(result).forEach((l) => out(l));
      else if (call.name === 'set_plan') planLines().forEach((l) => out(l));
      else out(c.grey(`  ✓ ${result.split('\n').length} lines`));
      messages.push({ role: 'tool', tool_call_id: call.id, content: bound(result) });
    }

    // On the last tool result rather than in a message of its own, so the
    // round only ever adds to the prompt. Nothing already sent is touched.
    if (tracking) carryChecklist(messages);
    const seen = imageMessage(roundImages);
    if (seen) messages.push(seen);
    // After the checklist, which belongs on the last tool result, and before
    // `onStep`, so the recorded transcript is the one the next request sends.
    if (steering?.length && !signal?.aborted) {
      const n = drainSteering(messages, steering);
      if (n) onSteer?.(n);
    }
    onStep?.(messages, step);
    // loop: the model now sees the tool output
  }
}
