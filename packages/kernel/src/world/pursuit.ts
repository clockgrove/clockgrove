import type { ObjectId, SimTimeMs, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { entityIsActive, isCharacter, type Pursuit, type PursuitEventData, type WorldEntity, type WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { resolveVisitorSpeechAudience } from "../perception/resolver.js";
import { sensesOf, visitorsOf } from "../visitor/bodies.js";
import { lighting } from "../visitor/light.js";
import { bodyKind, type CarryingMap, visitorFact } from "../visitor/loads.js";
import { visitorItemById } from "../visitor/things.js";
import { MAX_TIME } from "./limits.js";

interface Signal {
 readonly cause:string;
 readonly personaId: WorldPersonaId;
 readonly spaceId: SpaceId | undefined;
 readonly coverId?: ObjectId|undefined;
 readonly heard?: ReadonlySet<string>;
}

function observe(state:WorldState, map:CarryingMap, actor:WorldEntity, signal:Signal, perception?:WorldPerceptionPolicy): Pick<Pursuit,"spaceId"|"sense"|"sourceId"> | undefined {
 const {personaId,spaceId,coverId,heard}=signal;
 if (!spaceId || !isCharacter(actor) || actor.containment?.containerId) return;
 const local = actor.spaceId === spaceId;
 const senses = visitorFact(map,bodyKind(actor),"senses");
 const uses=(sense:string)=>!Array.isArray(senses)||senses.includes(sense);
 const held = state.entities.filter(thing => thing.heldBy?.kind==="persona" && thing.heldBy.personaId===personaId && entityIsActive(thing) && !thing.containment?.containerId);
 if (uses("sight") && (!perception || perception.actors.includes(actor.objectId))) {
   const flame=held.find(thing=>thing.burning);
   if (flame && (local || map.spaces.find(room=>room.id===spaceId)?.lights?.includes(actor.spaceId)))
     return {spaceId,sense:"light",sourceId:flame.objectId};
   const screened=coverId && state.entities.some(thing=>thing.objectId===coverId && thing.spaceId===spaceId && !thing.heldBy && !thing.containment?.containerId && entityIsActive(thing));
   if(local && !screened && !lighting(map,state,sensesOf(visitorsOf(state),undefined)).dark(spaceId) &&
      (!perception || resolveVisitorSpeechAudience(state,spaceId,personaId,"sight",perception.policy).has(actor.objectId)))
     return {spaceId,sense:"sight"};
 }
 if (uses("hearing") && heard?.has(actor.objectId)) return {spaceId,sense:"sound"};
 if(local && uses("smell")){
    const scent=held.find(thing=>visitorItemById(map,thing.objectId)?.smell);
    if(scent) return {spaceId,sense:"smell",sourceId:scent.objectId};
 }
 return;
}

function lost(last:Pursuit, reason:string):PursuitEventData{
 return {type:"pursuit.lost",payload:{...last,status:"lost",nextAt:null,reason}};
}

function notice(state:WorldState,map:CarryingMap,actor:WorldEntity,signal:Signal,pace:number,last:Pursuit|undefined,stepping:boolean,perception?:WorldPerceptionPolicy):PursuitEventData|undefined {
 const {objectId}=actor;
 const clue=observe(state,map,actor,signal,perception);
 const same=last?.personaId===signal.personaId ? last : undefined;
 if (!clue && (!same || same.status==="lost")) return;
 if (!clue && same && stepping && actor.spaceId===same.spaceId) return lost(same,"trail-ended");
 const observation = clue ? {objectId,personaId:signal.personaId,...clue} : same!;
 const found = clue && actor.spaceId===clue.spaceId;
 const status=found?"found":"searching";
 if(!stepping && same && same.status===status && same.spaceId===observation.spaceId && same.sense===observation.sense && same.sourceId===observation.sourceId) return;
 // A new cue can redirect the next stride, never postpone or accelerate it.
 const due=(!stepping && same?.nextAt) || state.simulationTime+BigInt(pace);
 if(!found && due>MAX_TIME) return lost({...observation,cause:signal.cause,nextAt:null,status},"end-of-time");
 return {type:found && same?.status!=="found"?"pursuit.found":"pursuit.tracked",payload:{
 ...observation,cause:signal.cause,status,nextAt:found?null:due as SimTimeMs,reason:clue?.sense ?? (stepping?"search":"last-known-place")
 }};
}

/** Only the acting visitor can leave a new cue. An unheard, unseen crossing never supplies a destination. */
// package-export
export function pursuitSignals(state:WorldState,map:CarryingMap,signal:Signal,perception?:WorldPerceptionPolicy):PursuitEventData[]{
 const events:PursuitEventData[]=[];
 for(const {id,pursuitMs} of map.entities){
  if(!pursuitMs) continue;
  const actor=state.entities.find(thing=>thing.objectId===id);
  if(!isCharacter(actor)) continue;
  const last=state.pursuits?.find(p=>p.objectId===id);
  if(last && last.status!=="lost" && last.personaId!==signal.personaId) continue;
  const event=notice(state,map,actor,signal,pursuitMs,last,false,perception);
  if(event) events.push(event);
 }
 return events;
}

export function nextPursuit(state:WorldState,through:bigint){
 let next:Pursuit|undefined;
 for(const row of state.pursuits??[]) if(row.nextAt!==null && row.nextAt<=through && (!next || row.nextAt<next.nextAt!)) next=row;
 return next;
}

export function afterSearch(state:WorldState,last:Pursuit,map:CarryingMap|undefined,blocked:boolean,perception?:WorldPerceptionPolicy){
 const actor=state.entities.find(thing=>thing.objectId===last.objectId);
 const pace=map && visitorItemById(map,last.objectId)?.pursuitMs;
 if (!map || !pace || !isCharacter(actor) || blocked) return lost(last,"blocked");
 const body=state.visitors?.find(body=>body.personaId===last.personaId && body.spaceId);
 return notice(state,map,actor,{cause:last.cause,personaId:last.personaId,spaceId:body?.spaceId??undefined,coverId:body?.coverId},pace,last,true,perception)!;
}
