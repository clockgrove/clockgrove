// visit-after: perception
import { visitorStops } from "@clockgrove/kernel";
import type { VisitRead } from "../visit-rule.js";

const stops: VisitRead = ({ stops, behavior, locked }, place) => {
  if (!stops) return;
  const seeds = visitorStops(behavior, locked.document.schedules);
  if (seeds.timed) place.timed = true;
  for (const id of seeds.referenced ?? []) place.referenced.add(id);
};
export default stops;
