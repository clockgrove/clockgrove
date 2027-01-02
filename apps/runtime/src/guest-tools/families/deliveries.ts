import type { GuestFamily } from "../family.js";
import { kind, object, text } from "../schema.js";

declare module "../family.js" {
  interface GuestLook {
    readonly deliveries?: readonly unknown[];
  }
  interface GuestFamilies {
    deliveries: true;
  }
}
const goods = {
  oneOf: [
    object({ objectId: text }),
    object({ kind: text, quantity: { type: "integer", minimum: 1 } }),
  ],
};
const answer = { fields: ["deliveryId"] };
export const deliveriesGuestFamily: GuestFamily<"deliveries"> = {
  id: "deliveries",
  look: {
    fields: {
      deliveries: {
        order: 36,
        value: ({ deliveries }) => (Array.isArray(deliveries) ? deliveries : undefined),
      },
    },
  },
  commons: {
    order: 35,
    actions: {
      "delivery-offer": {
        fields: ["role", "other", "promised", "deadline"],
        optional: ["storeId", "inReturn"],
      },
      "delivery-accept": answer,
      "delivery-decline": answer,
      "delivery-withdraw": answer,
      "delivery-release": answer,
    },
    schemas: {
      role: kind("debtor", "creditor"),
      other: {
        oneOf: [
          object({ kind: kind("persona"), personaId: text }),
          object({ kind: kind("character"), objectId: text }),
        ],
      },
      promised: goods,
      inReturn: goods,
    },
    description:
      "; or agree on a delivery with someone here. Offer as debtor or creditor, naming the other person, promised goods and deadline in simulation milliseconds. Optionally name a receiving store and goods to pass from creditor to debtor at acceptance. Use the delivery id to answer, withdraw or release",
  },
};
