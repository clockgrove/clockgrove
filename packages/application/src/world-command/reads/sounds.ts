// visit-after: burning

import type { VisitRead } from "../visit-rule.js";

const sounds: VisitRead = ({ policy }, { referenced }) => {
  for (const { entityId } of policy.standingSounds ?? [])
    if (entityId !== undefined) referenced.add(entityId);
};
export default sounds;
