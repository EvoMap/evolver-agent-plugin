// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { distillText } from '../app/commands/distill.js';
import { commandNamed, runCommand } from '../app/commands/index.js';
import { distillSession, postAgentGene } from '../app/distill-session.js';
import { adoptStrategy, lastTurnOf, promptSubmitted, takeWaitingStrategy, turnStarted } from '../app/prompt.js';
import { sessionEnded } from '../app/session-end.js';
import { isNewOwner, sessionStarted } from '../app/session-start.js';
import { adoptOpenedOffers } from '../app/recall-choice.js';
import { recallWhenStuck } from '../app/stuck-recall.js';
import { beforeEdit, toolFinished } from '../app/tool-result.js';
import { closeUnfinishedTurn, turnEnded } from '../app/turn-end.js';
import { sessionEndWaitOf, waitBudgetOf } from '../runtime/budget.js';
import { isVerificationCommand } from '../verification.js';
import { EVENTS, STRATEGY_AT } from './events.js';

// The one place a host's event becomes a use case: the profile reads the payload and shapes the answer, the use
// cases do the work over the ports. Whatever fails answers the profile's empty reply, never an error to the host.

const joined = (...texts) => texts.filter(Boolean).join('\n\n');
async function scheduleTurn(ports, at, expectedTurn) {
  const session = await ports.sessions.read(at.sessionId);
  if (!session.open || session.turnId !== expectedTurn.turnId || session.turn !== expectedTurn.turn || session.sessionEpoch !== expectedTurn.sessionEpoch) return;
  ports.scheduler.schedule([`turn:${JSON.stringify({ ...at, turnId: expectedTurn.turnId, expectedTurn })}`]);
}

const recordReaderOf = (profile, payload, context) =>
  profile.evidence.turnRecord && ((opened) => profile.evidence.turnRecord(payload, { ...context, turnStart: opened.turnStart }));

/**
 * The turn this prompt repeats, if any: the same turn id as the last turn's (a host submitting a generation again),
 * or, where an injection lasts one model call, any call that names no turn. Its strategy is replayed only where an
 * injection lasts one call; elsewhere the conversation already holds it.
 */
async function repeatedTurnOf(profile, ports, sessionId, turnId) {
  const isPerCall = profile.reply.lifetime === 'call';
  if (!turnId && !isPerCall) return null;
  const last = await lastTurnOf(ports, sessionId);
  const isRepeat = turnId ? last?.turnId === turnId : true;
  return isRepeat ? { strategy: isPerCall ? last?.strategy ?? '' : '' } : null;
}

// A command run outside any session (from a terminal) has no conversation whose model would see its strategy.
async function commandAnswer(profile, ports, at, typed, options = {}) {
  const result = await runCommand(ports, { ...at, ...typed, signal: options.signal });
  const reachesSessionModel = profile.commands.answerReachesModel && !at.anySession;
  if (result.strategy && reachesSessionModel) await adoptStrategy(ports, { sessionId: at.sessionId, strategy: result.strategy });
  return result;
}

const HANDLERS = {
  async [EVENTS.SESSION_START]({ profile, ports, hostEvent, payload, at }) {
    // Only a host whose new session is a new owner reads the owner here; finding it can take seconds on Windows.
    const notice = await sessionStarted(ports, { ...at, trackOwner: profile.sessionStart === 'owner-change' });
    return notice ? profile.reply.notice(notice, hostEvent, payload) : profile.reply.empty(hostEvent, payload);
  },

  async [EVENTS.PROMPT]({ profile, ports, hostEvent, payload, context, at, waitLeft, options }) {
    const { sessionId, projectDir } = at;
    const prompt = profile.payload.prompt(payload, context);
    const isNewSession = profile.sessionStart === 'owner-change' && (await isNewOwner(ports, sessionId));
    const notice = isNewSession ? await sessionStarted(ports, { sessionId, projectDir }) : null;
    const typed = profile.commands.parse(payload, hostEvent, { ...context, prompt });
    const isIntercepted = Boolean(typed) && profile.commands.entry === 'intercept';
    if (isIntercepted && typed.background) return profile.reply.command(await ports.commandJobs.enqueue({ ...at, ...typed }), hostEvent, payload);
    const isForAgent = Boolean(typed && commandNamed(typed.name)?.forAgent);
    if (isIntercepted && !isForAgent) return profile.reply.command(await commandAnswer(profile, ports, at, typed), hostEvent, payload);
    // Where the host shows the agent only the typed command, the command's prompt rides this turn's context, also when
    // it is typed while a turn runs.
    const checkpointOf = async () => (isIntercepted && isForAgent ? (await commandAnswer(profile, ports, at, typed)).text : '');
    const turnId = profile.payload.turnId(payload, context);
    const repeated = await repeatedTurnOf(profile, ports, sessionId, turnId);
    if (repeated) return profile.reply.context(joined(notice, await checkpointOf(), repeated.strategy), hostEvent, payload);
    await closeUnfinishedTurn(ports, { sessionId, projectDir, recordOf: recordReaderOf(profile, payload, context), ...profile.turnEnd.unclosed });
    const turnStart = profile.evidence.turnStart?.(payload, context) ?? ports.model?.configStamp?.() ?? null;
    const keepLate = typeof profile.reply.late === 'function';
    const hostTurn = profile.payload.hostTurn(payload, context);
    const holdForToolResult = profile.reply.strategyAt === STRATEGY_AT.TOOL_RESULT;
    const lateAtToolResult = typeof profile.reply.lateAtToolResult === 'function';
    const title = profile.payload.title(payload, context) ?? '';
    const { turn, sessionEpoch, injection, late, traced, deferred, skipped } = await promptSubmitted(ports, { sessionId, prompt, projectDir, turnId, turnStart, hostTurn, title, isCommand: Boolean(typed), waitMs: waitLeft(), keepLate, holdForToolResult, lateAtToolResult, choiceModel: profile.payload.choiceModel(payload, context) });
    if (skipped) options.onError?.(skipped);
    if (deferred) ports.scheduler.schedule([`recall:${JSON.stringify({ ...at, turn, sessionEpoch })}`]);
    if (profile.turnEnd.statusRecord && turnId) await scheduleTurn(ports, at, { turn, turnId, sessionEpoch });
    const answer = profile.reply.context(joined(notice, await checkpointOf(), injection), hostEvent, payload);
    return late ? profile.reply.late(answer, late, hostEvent, payload, traced) : answer;
  },

  async [EVENTS.TURN_START]({ profile, ports, hostEvent, payload, context, at }) {
    const turnId = profile.payload.turnId(payload, context);
    const started = turnId && await turnStarted(ports, { sessionId: at.sessionId, turnId, prompt: profile.payload.prompt(payload, context) });
    if (started && profile.turnEnd.statusRecord) await scheduleTurn(ports, at, started);
    return profile.reply.empty(hostEvent, payload);
  },

  async [EVENTS.TOOL_RESULT]({ profile, ports, hostEvent, payload, context, at, waitLeft }) {
    const note = profile.evidence.toolNote(payload, context);
    const turnId = profile.payload.turnId(payload, context);
    const recorded = note && await toolFinished(ports, { sessionId: at.sessionId, turnId, note });
    if (note && !recorded) return profile.reply.empty(hostEvent, payload);
    // The native row may first appear after a long permission prompt or after Stop returns.
    if (recorded && turnId && ports.confirmTurnCompletion
      && (note.kind === 'answer' || (note.kind === 'shell' && !note.running && isVerificationCommand(note.command)))) {
      await scheduleTurn(ports, at, recorded);
    }
    await adoptOpenedOffers(ports, { sessionId: at.sessionId, turnId, seen: () => JSON.stringify(payload) });
    const takesWaiting = profile.reply.lateAtToolResult?.(hostEvent) ?? true;
    const waiting = takesWaiting ? await takeWaitingStrategy(ports, { sessionId: at.sessionId, turnId, expectedTurn: recorded }) : '';
    const reachesModel = profile.reply.toolResultContext || profile.reply.strategyAt === STRATEGY_AT.TOOL_RESULT;
    const stuck = recorded && reachesModel ? await recallWhenStuck(ports, { sessionId: at.sessionId, turnId, expectedTurn: recorded, note, projectDir: at.projectDir, waitMs: waitLeft('toolResult'), choiceModel: profile.payload.choiceModel(payload, context) }) : '';
    const strategy = joined(waiting, stuck);
    return strategy ? profile.reply.context(strategy, hostEvent, payload) : profile.reply.empty(hostEvent, payload);
  },

  async [EVENTS.BEFORE_EDIT]({ profile, ports, hostEvent, payload, context, at }) {
    const turnId = profile.payload.turnId(payload, context);
    for (const file of profile.evidence.editedFiles(payload, context)) await beforeEdit(ports, { sessionId: at.sessionId, turnId, file });
    return profile.reply.empty(hostEvent, payload);
  },

  async [EVENTS.TURN_END]({ profile, ports, hostEvent, payload, context, at, options }) {
    const reason = profile.turnEnd.reason(payload, context);
    if (reason === 'unknown') return profile.reply.empty(hostEvent, payload);
    const recordOf = recordReaderOf(profile, payload, context);
    const ended = await turnEnded(ports, {
      sessionId: at.sessionId,
      turnId: profile.payload.turnId(payload, context),
      reason,
      answer: profile.turnEnd.answer(payload, context),
      model: profile.payload.model(payload, context),
      projectDir: at.projectDir,
      recordOf,
      source: profile.evidence.source,
      discardUndeliveredRecall: profile.turnEnd.discardUndeliveredRecall?.(payload, context),
      retrySettlement: options.retrySettlement,
    });
    if (!ended) return profile.reply.empty(hostEvent, payload);
    const asksForGene = profile.model?.kind === 'in-session' && ended.isDistillable;
    const agentGene = asksForGene ? (await distillSession(ports, { sessionId: at.sessionId })).agentGene : undefined;
    return profile.reply.turnEnd({ ...ended, agentGene }, hostEvent, payload);
  },

  async [EVENTS.SESSION_END]({ profile, ports, hostEvent, payload, context, at, startedAt }) {
    const turnId = profile.payload.turnId(payload, context);
    const settleMs = sessionEndWaitOf(profile.budgets, profile.turnEnd.unclosed?.settleMs ?? 0, { startedAt });
    await sessionEnded(ports, { sessionId: at.sessionId, projectDir: at.projectDir, turnId, settleMs });
    return profile.reply.empty(hostEvent, payload);
  },

  async [EVENTS.COMMAND]({ profile, ports, hostEvent, payload, context, at, options }) {
    const typed = profile.commands.parse(payload, hostEvent, { prompt: profile.payload.prompt(payload, context) });
    if (!typed) return profile.reply.empty(hostEvent, payload);
    return profile.reply.command(await commandAnswer(profile, ports, at, typed, options), hostEvent, payload);
  },

  async [EVENTS.AGENT_GENE]({ profile, ports, hostEvent, payload, context, at }) {
    const outcome = await geneOutcome(ports, at, { gene: profile.payload.gene(payload, context), writtenFor: profile.payload.writtenFor(payload, context) });
    return profile.reply.command(distillText(outcome), hostEvent, payload);
  },
};

function geneOutcome(ports, at, { gene, writtenFor }) {
  const text = typeof gene === 'string' ? gene : JSON.stringify(gene ?? null);
  return postAgentGene(ports, { sessionId: at.sessionId, text, writtenFor, anySession: at.anySession });
}

// The events where a host is asked what version it is: often enough to follow an upgrade, never on every tool call.
const VERSION_EVENTS = new Set([EVENTS.SESSION_START, EVENTS.PROMPT, EVENTS.TURN_END]);
const TRANSCRIPT_HEAD_BYTES = 64 * 1024;

/**
 * A driver for one agent over its ports. `transcripts` reads a host's transcript for the profile, so the agent's
 * own code stays free of IO, and `env` is the environment the host gave this event, which some hosts use to say
 * what the payload does not; `lifetime` and `startedAt` size how long a prompt may still wait for recall once the
 * last turn is settled and a session started, and how long a session end may wait for the last turn's end, so the
 * hook answers within the host's timeout.
 */
export function createDriver({ profile, ports, transcripts, env = process.env, lifetime, startedAt = Date.now() }) {
  const contextOf = (payload, hostEvent) => {
    const file = profile.payload.transcriptPath(payload);
    return { env, hostEvent, recordScope: ports.turnStatus?.scope, transcriptSize: () => transcripts.size(file), transcriptSince: (offset) => transcripts.readSince(file, offset), transcriptHead: () => transcripts.head(file, TRANSCRIPT_HEAD_BYTES), modelRecord: key => ports.modelRecord?.(key) };
  };
  return {
    /**
     * For a channel that reads its own input rather than a host payload (a command script): runs `command`
     * (`{ name, args }`) or posts `gene` for the range whose reference is `writtenFor`, in `at` (`{ sessionId,
     * projectDir, anySession }`; `anySession` lets a command with no session of its own act on the newest range). Answers
     * the use case's `{ ok, text, … }`; a failure is an answer too.
     */
    async direct(at, { command, gene, writtenFor }) {
      try {
        if (command) return await commandAnswer(profile, ports, at, command);
        return distillText(await geneOutcome(ports, at, { gene, writtenFor }));
      } catch (error) {
        return { ok: false, text: `Evolver failed: ${String(error?.message ?? error)}` };
      }
    },
    async handle(hostEvent, payload = {}, options = {}) {
      try {
        const event = profile.events[hostEvent];
        const context = contextOf(payload, hostEvent);
        if (!event || profile.payload.isIgnored(payload, context)) return profile.reply.empty(hostEvent, payload);
        const sessionId = profile.payload.sessionId(payload, context);
        if (!sessionId) return profile.reply.empty(hostEvent, payload);
        const at = { sessionId, projectDir: profile.payload.projectDir(payload, context) };
        if (VERSION_EVENTS.has(event)) ports.client?.rememberAgentVersion(profile.payload.agentVersion(payload, context));
        const waitLeft = (budgetOf = 'prompt') => waitBudgetOf(profile.budgets, budgetOf, { lifetime, startedAt });
        return await HANDLERS[event]({ profile, ports, hostEvent, payload, context, at, waitLeft, startedAt, options });
      } catch (error) {
        options.onError?.(error);
        return profile.reply.empty(hostEvent, payload);
      }
    },
  };
}
