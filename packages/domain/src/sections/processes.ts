import { ContractDecodeError, decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { decimal, list, object, text } from "../decode.js";
import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart, validateOwnedPart } from "../state-checks.js";
import {
  type ProcessCommandEventData,
  parseProcessCommand,
  validateWorldProcesses,
  validateWorldProcessState,
  type WorldProcess,
  type WorldProcessState,
} from "../world-process.js";

declare module "../section.js" {
  interface WorldSections {
    processes: {
      policy: "processes";
      state: "processes";
      events: ProcessCommandEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    readonly processes?: readonly WorldProcess[];
  }
  interface WorldState {
    readonly processes?: readonly WorldProcessState[];
  }
}

const reduce: SectionReducer<"processes"> = (state, event, advanced) => {
  switch (event.type) {
    case "process.command-attempted": {
      const index =
        state.processes?.findIndex((entry) => entry.processId === event.payload.processId) ?? -1;
      if (index < 0 || state.processes![index]!.nextAt !== event.simulationTime)
        throw new DomainValidationError("event.processId", "process occurrence is not due");
      return {
        ...advanced,
        processes: state.processes!.map((entry, at) =>
          at === index ? { ...entry, nextAt: event.payload.nextAt } : entry,
        ),
      };
    }
  }
};

export const processesSection: WorldSection<"processes"> = {
  id: "processes",
  policy: {
    processes: {
      order: 60,
      check: (policy) => validateWorldProcesses(policy.processes),
      decode: (input, path) =>
        list(input, path, (value, at): WorldProcess => {
          const raw = object(value, ["id", "principalId", "firstAtMs", "periodMs", "command"], at);
          const command = object(raw.command, ["type", "payload"], `${at}.command`);
          const parsed = parseProcessCommand(command, (part) => {
            throw new ContractDecodeError(`${at}.command.${part}`, "invalid process command");
          });
          return {
            id: text(raw.id, `${at}.id`),
            principalId: decodeOpaqueId(raw.principalId, "PrincipalId", `${at}.principalId`),
            firstAtMs: decimal(raw.firstAtMs, `${at}.firstAtMs`),
            periodMs: decimal(raw.periodMs, `${at}.periodMs`),
            command: parsed,
          };
        }),
    },
  },
  state: {
    processes: {
      order: 120,
      check: (state) => validateOwnedPart(state.processes, validateWorldProcessState),
      change: listPart(
        "processes",
        validateWorldProcessState,
        (r: WorldProcessState) => r.processId,
        64,
      ),
      decode: (input, path) =>
        list(input, path, (value, at): WorldProcessState => {
          const entry = object(value, ["processId", "nextAt"], at);
          return {
            processId: text(entry.processId, `${at}.processId`),
            nextAt:
              entry.nextAt === null ? null : (decimal(entry.nextAt, `${at}.nextAt`) as SimTimeMs),
          };
        }),
    },
  },
  events: {
    "process.command-attempted": declare(1, BY_ATTRIBUTION, null, null),
  },
  reduce,
};
