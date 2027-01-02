import { type ContainmentPayload, purchaseCommandId } from "@clockgrove/domain";
import { thingsScope } from "../scopes.js";
import type { WorldActs } from "./acts.js";
import { withoutVersion } from "./events.js";
import { active } from "./things.js";

export const purchaseActs: WorldActs = {
  acts: {
    "purchase.grant": {
      scope: thingsScope("objectId"),
      emits: ["resource.purchase-granted"],
      run: ({ payload, emit }) => {
        emit({ type: "resource.purchase-granted", payload: withoutVersion(payload) });
      },
    },
    "purchase.refund": {
      scope: thingsScope("objectId"),
      emits: ["resource.purchase-refunded"],
      run: ({ state, payload, emit }) => {
        // A refund removes what is left of the grant in its holder: never more, never below zero.
        const p = payload as ContainmentPayload<"purchase.refund">;
        const holder = state.entities.find((entity) => entity.objectId === p.objectId);
        const left =
          holder !== undefined && active(holder) && holder.resource?.kind === p.kind
            ? holder.resource.quantity
            : 0;
        emit({
          type: "resource.purchase-refunded",
          payload: { ...(withoutVersion(payload) as object), quantity: Math.min(p.quantity, left) },
        });
      },
    },
  },
  checks: [
    // One purchase id is one journal command ID, so the journal's command identity grants it once.
    {
      order: 160,
      register: ({ registerPre }) =>
        registerPre("resource.purchase-identity", ({ payload, command }) =>
          (command.type === "purchase.grant" || command.type === "purchase.refund") &&
          command.commandId !==
            purchaseCommandId(
              command.type,
              (payload as ContainmentPayload<"purchase.grant">).purchaseId,
            )
            ? "commandId"
            : undefined,
        ),
    },
  ],
};
