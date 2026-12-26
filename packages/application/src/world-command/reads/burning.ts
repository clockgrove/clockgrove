// visit-after: lifting

import type { VisitRead } from "../visit-rule.js";

const burning: VisitRead = ({ locked }, place) => {
  place.flames = true;
  // An absent caller has empty senses until restored inside the selected place.
  const burning = locked.live?.visitors.burning() ?? locked.visitorSenses?.burning ?? [];
  for (const id of burning) place.referenced.add(id);
};
export default burning;
