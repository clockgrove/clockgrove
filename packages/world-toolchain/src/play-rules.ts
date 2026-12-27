import {
  type DeclaredRule,
  type DueWorkPorts,
  evaluateRuleTransition,
  executeRuleCommand,
  type JournalEventDraft,
  type RuleFiringCommand,
  ruleChanges,
  ruleTransition,
  type WorldPartitionRequest,
} from "../../application/src/index.js";
import type { CommandId } from "../../contracts/src/index.js";
import type { WorldState } from "../../domain/src/index.js";
import {
  RULE_MAX_FIRINGS,
  type RuleCooldownEntry,
  type WorldPerceptionPolicy,
} from "../../kernel/src/index.js";

export interface PlayRuleState {
  readonly cooldowns: readonly RuleCooldownEntry[];
  readonly depth?: { at: bigint; depth: number };
  readonly sequence: bigint;
}

// One local journal per trial. Submitting a firing can commit another transition.
// Queue its consequences behind the rest of the current command's siblings.
export function playRules(
  rules: readonly DeclaredRule[],
  perception: WorldPerceptionPolicy | undefined,
  request: WorldPartitionRequest,
  prior?: PlayRuleState,
) {
  let state: PlayRuleState = prior ?? { cooldowns: [], sequence: 0n };
  const queue: { command: RuleFiringCommand; depth: number }[] = [];
  let active = 0;
  let stopped: string | undefined;
  const senses = rules.some((r) => r.trigger.kind === "perception");
  async function committed(
    before: WorldState,
    commandId: CommandId,
    type: string,
    events: readonly JournalEventDraft[],
    continued: boolean,
    runtime: DueWorkPorts,
  ) {
    if (stopped) return;
    if (continued) {
      stopped = "unfinished rule transition: " + type;
      return;
    }
    if (!events.length) return;
    let sequence = state.sequence;
    const changes = ruleChanges(
      events.map((event) => ({ ...event, commandId, partitionSequence: ++sequence })),
    );
    state = { ...state, sequence };
    const transition = ruleTransition(
      changes,
      before,
      rules,
      senses ? perception : undefined,
      undefined,
    );
    if (!transition) return;
    const { from, toTime, acted } = transition;
    const carried =
      state.depth?.at === from && (active > 0 || type === "world.advance") ? state.depth.depth : 0;
    const deepest = Math.max(active, from === toTime ? carried : 0);
    const { cooldowns, firings, emitting } = evaluateRuleTransition(transition, {
      commandId,
      line: before.timelineId,
      depth: active,
      startDepth: active || carried,
      holdEnd: false,
      cooldowns: state.cooldowns,
      suppression: undefined,
    });
    state = {
      sequence,
      cooldowns,
      ...(deepest
        ? { depth: { at: toTime, depth: deepest } }
        : acted && state.depth
          ? { depth: state.depth }
          : {}),
    };
    // Spend at most one kernel page of commands across the entire act, including due work.
    if (queue.length + emitting.length > RULE_MAX_FIRINGS) {
      stopped = "rule cascade limit: " + emitting[0]?.commandType;
      return;
    }
    const depths = new Map(firings.map((f) => [f.firingId, f.depth]));
    const start = queue.length;
    for (const command of emitting) queue.push({ command, depth: depths.get(command.firingId)! });
    if (active) return;
    for (let i = start; i < queue.length && !stopped; i++) {
      const firing = queue[i]!;
      active = firing.depth;
      const result = await executeRuleCommand(request, firing.command, runtime);
      active = 0;
      if (result.outcome === "waiting")
        stopped = "pending rule command: " + firing.command.commandType;
    }
  }
  return {
    committed,
    get state() {
      return state;
    },
    get stopped() {
      return stopped;
    },
  };
}
