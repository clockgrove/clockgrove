// visit-after: lifting

import type { VisitRead } from "../visit-rule.js";

const holdings: VisitRead = ({ locked }, { receivers, named }) => {
  for (const { objectId, holder } of locked.holdings?.possessions ?? [])
    if (receivers.has(holder.kind === "persona" ? holder.personaId : holder.objectId))
      named.add(objectId);
};
export default holdings;
