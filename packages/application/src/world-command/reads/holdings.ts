// visit-after: lifting

import type { VisitRead } from "../visit-rule.js";

const holdings: VisitRead = ({ locked }, { receivers, named, personas }) => {
  const recipient = locked.holdings?.presentRecipient;
  if (recipient) personas.push(recipient.recipientPersonaId);
  for (const { objectId, holder } of locked.holdings?.possessions ?? [])
    if (receivers.has(holder.kind === "persona" ? holder.personaId : holder.objectId))
      named.add(objectId);
};
export default holdings;
