// visit-after: lifting

import type { VisitRead } from "../visit-rule.js";

const burning: VisitRead = ({ locked }, place) => {
  place.flames = true;
  for (const id of locked.visitorSenses?.burning ?? []) place.referenced.add(id);
};
export default burning;
