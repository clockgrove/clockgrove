import { playerDeliveries } from "../../visitor-deliveries.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    deliveries: true;
  }
  interface LookFields {
    readonly deliveries: ReturnType<typeof playerDeliveries>;
  }
}

export const deliveriesLookFamily: LookFamily<"deliveries"> = {
  id: "deliveries",
  looks: [
    {
      order: 70,
      playerOnly: true,
      show({ state, visitor, sight }) {
        const deliveries = playerDeliveries(state, sight.policy, visitor.personaId);
        return deliveries.length ? { deliveries } : {};
      },
    },
  ],
};
