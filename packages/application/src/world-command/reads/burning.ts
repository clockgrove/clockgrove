// visit-after: lifting

import type { VisitRead } from "../visit-rule.js";

const burning: VisitRead = ({ locked }, { referenced }) => {
  for (const id of locked.visitorSenses?.burning ?? []) referenced.add(id);
};
export default burning;
