import { createWorldState, findEntity, visitorKey, type VisitorIdentity, type WorldState } from "@clockgrove/domain";
import { type MobilityAction, sensesOf, visitorsOf, visitorItem, visitorItemById, visitorDark } from "@clockgrove/kernel";
import {computePayloadHash} from "../journal-verification.js";
import {refused,type VisitorAct,type Held} from "./act.js";
import {VISITOR_MOBILITY} from "./events.js";
import {recordFact} from "./facts.js";
import {movePossessions,moveThing,refusedMovement,publicVisitorInventory} from "./mobility.js";
import {offer,type VisitorScene} from "./offers.js";

type Gift=NonNullable<WorldState["gifts"]>[number];
type Give=Extract<MobilityAction,{kind:"give"}>;
export type Reply={kind:"accept-gift"|"decline-gift"|"withdraw-gift";giftId:string};
type GiftFact={kind:"gift";action:"offer"|"decline"|"withdraw";gift:Gift};

const identity=({principalId,worldMembershipId,personaId}:VisitorIdentity)=>({principalId,worldMembershipId,personaId});
const same=(a:VisitorIdentity,b:VisitorIdentity)=>visitorKey(a)===visitorKey(b);
export function giftFact(value:unknown){
 const fact=value as GiftFact|undefined;
 return fact?.kind==="gift"?fact:undefined;
}
function keeping(state:WorldState,gifts:readonly Gift[]){
 if(gifts.length)return createWorldState({...state,gifts});
 const {gifts:_,...rest}=state;
 return createWorldState(rest);
}
export function applyGift(state:WorldState,{action,gift}:GiftFact){
 const others=(state.gifts??[]).filter(g=>!same(g.from,gift.from)||!same(g.to,gift.to));
 return keeping(state,action==="offer"?[...others,gift]:others);
}

// A place can be loaded only in part. Only retire an offer for a row this act actually changed.
export function remainingGifts(before:WorldState,after:WorldState){
 if(!after.gifts)return after;
 const stays=(who:VisitorIdentity,space:string)=>{
 const body=visitorsOf(after).body(who);
 return body?body.spaceId===space&&!body.steppedOut&&!body.needs?.diedBy:!visitorsOf(before).body(who);
 };
 const gifts=after.gifts.filter(({from,to,spaceId,objectId})=>{
 const thing=findEntity(after.entities,objectId);
 return stays(from,spaceId)&&stays(to,spaceId)&&(thing?thing.heldBy?.kind==="persona"&&thing.heldBy.personaId===from.personaId:!findEntity(before.entities,objectId));
 });
 return gifts.length===after.gifts.length?after:keeping(after,gifts);
}

export function propose(act:VisitorAct,held:Held,give:Give){
 const {recipient,objectId}=give;
 if(recipient.kind!=="persona") throw new TypeError("visitor gift expected");
 const target=held.holdings.presentRecipient;
 const to=target?{principalId:target.recipientPrincipalId,worldMembershipId:target.recipientWorldMembershipId,personaId:target.recipientPersonaId}:visitorsOf(act.state).using(recipient.personaId).find(b=>b.spaceId===act.spaceId);
 if(!to||to.personaId!==recipient.personaId||!held.holdings.presentPersonas.includes(to.personaId)||to.personaId===act.personaId)return refused({code:"absent",reason:"Choose another visitor in this room."});
 const check=movePossessions(act,held,give);
 // A recipient may free their hands before saying yes.
 if(!check.ok&&check.code!=="too-much")return refusedMovement(check);
 return {from:identity(act),to:identity(to),id:computePayloadHash(act.eventId),objectId,spaceId:act.spaceId};
}

function tell(act:VisitorAct,gift:Gift,action:GiftFact["action"]){
 const fact:GiftFact={kind:"gift",action,gift};
 return recordFact(act,{ok:true,state:applyGift(act.state,fact),fact},{receipt:{giftId:gift.id,inventory:publicVisitorInventory(act.policy,act.current,act.spaceId,act)}});
}
export function offerGift(act:VisitorAct,held:Held,give:Give){
 const gift=propose(act,held,give);
 return "outcome" in gift?gift:tell(act,gift,"offer");
}

export function replies({state,act,people,policy,spaceId}:VisitorScene){
 return (state.gifts??[]).flatMap(({from,to,objectId,id,spaceId:here})=>{
 const incoming=same(to,act);
 if(here!==spaceId||(!incoming&&!same(from,act)))return [];
 const other=incoming?from:to;
 const name=people.find(p=>p.id===other.personaId)?.name??"someone";
 const item=visitorItemById(policy,objectId);
 const what=item&&visitorItem(policy,act,item,!visitorDark(policy,spaceId,state,act.senses));
 const reply=(kind:Reply["kind"],verb:string)=>offer({kind,personId:other.personaId},`${verb} ${what?.name??"something"} ${incoming?"from":"to"} ${name}`,VISITOR_MOBILITY,{action:{kind,giftId:id}});
 return incoming?[reply("accept-gift","accept"),reply("decline-gift","decline")]:[reply("withdraw-gift","withdraw the offer of")];
 });
}
export function answerGift(act:VisitorAct,held:Held,reply:Reply){
 const gift=act.state.gifts?.find(g=>g.id===reply.giftId);
 const ended=()=>refused({code:"gift-refused",reason:"That offer is no longer open."});
 const withdraw=reply.kind==="withdraw-gift";
 if(!gift||gift.spaceId!==act.spaceId||!same(withdraw?gift.from:gift.to,act))return ended();
 if(reply.kind!=="accept-gift")return tell(act,gift,withdraw?"withdraw":"decline");
 const {from,to,objectId}=gift;
 const visitors=visitorsOf(act.state);
 const body=visitors.body(from);
 const roles=act.locked.visitorRoles?.[visitorKey(from)];
 if(act.locked.players&&!act.locked.players.some(p=>same(p,from)))return ended();
 if(!body||body.spaceId!==act.spaceId||body.steppedOut||body.needs?.diedBy||(act.locked.visitorRoles&&!roles))return ended();
 const giver={...act,...from,standingRoles:roles??[],senses:sensesOf(visitors,from)};
 const holdings={...held.holdings,presentPersonas:[to.personaId],presentRecipient:{recipientPersonaId:to.personaId,recipientPrincipalId:to.principalId,recipientWorldMembershipId:to.worldMembershipId}};
 return moveThing(giver,{...held,holdings},{kind:"give",objectId,recipient:{kind:"persona",personaId:to.personaId}},undefined,act);
}
