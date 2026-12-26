import { pursuersOf } from "@clockgrove/kernel";
import type { VisitRead } from "../visit-rule.js";

/** Whoever may go after the visitor, wherever they are. */
const pursuers: VisitRead = ({ policy }, { referenced }) => {
  for (const { id } of pursuersOf(policy)) referenced.add(id);
};
export default pursuers;
