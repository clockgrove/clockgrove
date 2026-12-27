import {decodeOpaqueId} from "@clockgrove/contracts";
import { findEntity, type GameDeclaration, type GamePerson, gamePhase, type OpenGame, samePerson, turnRefusal,type GameCondition, MAX_GAME_CONDITIONS,type VisitorIdentity,type WorldState } from "@clockgrove/domain";
import {canonicalBytes, characterSeat, holdingView,sha256Hex} from "@clockgrove/kernel";
import type {VisitorAct} from "../visitor/act.js";
import {isRecord} from "../visitor/reading.js";
import {visitorScene} from "../visitor/offers.js";
import {type Acting, actFor, admittedOrder, withActs} from "./acting.js";
import {characterChoices, type CharacterModel} from "./game-character.js";
import {orderKind} from "./round-orders.js";
import type {WorldCommandAppend} from "./types.js";

type Turns=NonNullable<GameDeclaration["turns"]>;
type Seat=NonNullable<Turns["characters"]>[number];
type Move=NonNullable<Seat["moves"]>[number];
const commons=(kind:string,fields:object):Move=>({type:"visitor.commons",payload:{schemaVersion:1,action:{kind,...fields}}});

// Only a position for the visitor rules. No membership, persistent body or borrowed roles.
export function residentBody(state:WorldState,who:GamePerson){
  const identity=characterSeat(who.personaId);
  if(!samePerson(identity,who)) return undefined;
  const spaceId=findEntity(state.entities,who.personaId)?.spaceId;
  if(!spaceId) return undefined;
  return {...identity as VisitorIdentity,spaceId};
}

// A named meld is one move. No search over permutations of a hidden deck.
function melds(condition:GameCondition):readonly (readonly string[])[]{
 switch(condition.is){
 case "move-is":return [condition.pieces];
 case "all":case "any":return condition.of.flatMap(melds);
 case "not":return melds(condition.of);
 default:return [];
 }
}

function onPiece(turns:Turns,move:Move){
 const {payload}=move;
 const fields=isRecord(payload.action)?payload.action:payload;
 return Object.values(fields).some(value=>typeof value==="string" && turns.pieces.includes(value));
}

function choicesFor(acting:Acting,step:WorldCommandAppend,game:GameDeclaration,open:OpenGame,seat:Seat,used:Set<string>){
 const after=step.after!;
 const {state}=after;
 const {gameId}=open;
 const phase=gamePhase(game,open)!;
 const who=characterSeat(seat.actorId);
 const player=open.players.find(p=>samePerson(p,who)&&p.status==="playing");
 if(!player || open.since===undefined) return;
 const sealed=phase.rule==="sealed";
 if(sealed ? !open.turn?.waits || open.turn.closed || !open.turn.seats.some(s=>samePerson(s,who)&&!s.done) : turnRefusal(game,open,who,0)) return;
 const cause=step.events.at(-1)!.eventId;
 const body=residentBody(state,who);
 if(!body) return;
 const attempt=(act:Move,inspect?:(act:VisitorAct)=>void)=>actFor(acting,after,step.events.length,{body,roles:[],act,cause,...(inspect&&{inspect})});
 const round=open.turn?.round;
 const pass=sealed?commons("game-orders",{gameId,round,orders:[]}):commons("game-pass",{gameId});
 const hand=holdingView(acting.installed.policy.holdings,state.privateHoldings?.filter(deck=>deck.gameId===gameId),who,[]);
 const turns=game.turns!;
 const candidates:{move:Move;kind:string;says:string}[]=[];
 const add=(move:Move,says?:string)=>{
   const kind=orderKind(turns.acts,move.type,move.payload);
   if(kind==="game-agree" && player.agrees)return;
   if(kind && kind!=="game-pass") candidates.push({move,kind,says:says??JSON.stringify(move.payload)});
 };
 const submissions: typeof candidates=[];
 for(const {type,payload} of seat.moves??[]){
   const action=payload.action;
   const move={type,payload:{schemaVersion:1,...payload} as Record<string,unknown>};
   if(type==="visitor.commons" && isRecord(action)){
     const {kind}=action;
     if(kind==="game-orders"||kind==="game-choose"){
       if(sealed)submissions.push({move:commons(kind,{...action,gameId,round}),kind,says:JSON.stringify(action)});
       continue;
     }
     if(kind==="lay"||kind==="draw-card"||"gameId" in action)move.payload.action={...action,gameId};
   }
   add(move);
 }
 const people=open.players.filter(p=>!samePerson(p,who)&&p.status==="playing").map(p=>({id:p.personaId,name:p.personaId}));
 let seen:unknown;
 const passed=attempt(pass,act=>{
   const scene=visitorScene(act,"",{people,residents:[],passed:[]});
   if(!scene)return;
   seen=scene.things.map(({name,description})=>({name,description}));
   for(const offer of act.offers(scene)) if(!offer.asks && !offer.whole && !offer.act.kind.startsWith("game-")) add({type:offer.type,payload:offer.payload},offer.says);
 });
 if(!player.agrees) add(commons("game-agree",{gameId}),"Agree to end this game");
 for(const {id:pieceId,name} of hand?.pieces??[]){
   add(commons("play",{pieceId}),"Play "+name);
   for(const {id:personId} of people) for(const kind of ["pass","show"]) add(commons(kind,{pieceId,personId}),kind+" "+name+" to "+personId);
 }
 for(const {holdingId,piles} of hand?.tables??[]) for(const {id:pileId} of piles){
   const target={gameId,holdingId,pileId};
   add(commons("draw-card",target),"Draw from "+pileId);
   if(pileId==="draw")continue;
   for(const rule of game.actRules??[]){
     if(rule.act!=="lay" || rule.pile && rule.pile!==pileId)continue;
     for(const pieceIds of melds(rule.when)){
       const own=pieceIds.map(id=>hand?.pieces.find(piece=>piece.id===id));
       if(own.every(Boolean))add(commons("lay",{...target,pieceIds}),"Lay "+own.map(piece=>piece!.name).join(", ")+" on "+pileId);
     }
   }
   for(const piece of hand?.pieces??[]) add(commons("lay",{...target,pieceIds:[piece.id]}),"Lay "+piece.name+" on "+pileId);
 }
 if(sealed){
   const ordinary=candidates.splice(0);
   candidates.push(...submissions);
   ordinary.sort((a,b)=>Number(onPiece(turns,b.move))-Number(onPiece(turns,a.move)));
   if(phase.choose){
     const options=phase.choose.by==="bid"?[0,phase.choose.most].map(n=>({id:String(n),name:String(n)})):phase.choose.options;
     for(const {id:option,name} of options)candidates.push({move:commons("game-choose",{gameId,round,option}),kind:"game-choose",says:name});
   }else for(const {kind,move,says} of ordinary) if(phase.orders?.kinds.includes(kind))
     candidates.push({move:commons("game-orders",{gameId,round,orders:[move]}),kind,says});
 }
 // Keep descriptions, never a world's worth of changed state per option.
 const legal=new Map<string,{move:Move;kind:string;says:string}>();
 const checked=new Set<string>();
 for(const {move,kind,says} of candidates){
   const label="act_"+sha256Hex(canonicalBytes(move)).slice(0,24);
   if(checked.has(label)|| (used.has(label) && !(phase.rule==="ordered" && "count" in phase.end)))continue;
   checked.add(label);
   let admitted;
   try{admitted=admittedOrder(move,acting.installed,body.personaId);}catch{continue;}
   if(!admitted) continue;
   const done=attempt(move);
   if(done.outcome==="committed" && done.after && (sealed||done.gameMoves?.some(m=>m.gameId===gameId)))legal.set(label,{move,kind,says});
 }
 if(passed.outcome==="committed" && passed.after)legal.set("game-pass",{move:pass,kind:"game-pass",says:"Pass this turn"});
 const entries=[...legal];
 const preferences=typeof seat.fallback==="string"?[seat.fallback]:seat.fallback;
 const preferred=preferences.filter(kind=>kind!=="game-pass").map(kind=>entries.find(([,one])=>one.kind===kind)).find(Boolean);
 const options=Object.fromEntries(entries.filter(([,one])=>!seat.model?.options||seat.model.options.includes(one.kind)).map(([label,one])=>[label,one.says]));
 const context=JSON.stringify({game:game.name,about:game.about,phase:phase.id,side:player.sideId,hand,seen});
 return {options,context,legal,attempt,fallback:(preferred??entries[0])?.[0]};
}

export function playResidents(acting:Acting, step:WorldCommandAppend, settle:(step:WorldCommandAppend)=>WorldCommandAppend,model:CharacterModel|undefined){
 const {request,locked,installed}=acting;
 const choices=characterChoices(request.command.commandId,String(locked.revision),model,locked.characterAnswers);
 let current=step;
 for(const start of step.after?.state.games?.open??[]){
   const game=installed.policy.games?.find(g=>g.id===start.game);
   const seats=game?.turns?.characters;
   const phase=game && gamePhase(game,start);
   if(!game||!seats||!phase)continue;
   if((phase.rule==="together"||phase.rule==="free")&&!start.turn?.seats.length)continue;
   const remaining=new Set(seats);
   while(remaining.size){
     const open=current.after?.state.games?.open.find(g=>g.gameId===start.gameId);
     if(!open||gamePhase(game,open)!==phase)break;
     const seat=[...remaining].find(s=>phase.rule!=="ordered"||!turnRefusal(game,open,characterSeat(s.actorId),0));
     if(!seat)break;
     remaining.delete(seat);
     const used=new Set<string>();
     // Bound chains even for free phases whose acts can create new operands.
     for(let n=0;n<MAX_GAME_CONDITIONS;n++){
       const now=current.after?.state.games?.open.find(g=>g.gameId===start.gameId);
       if(!now||gamePhase(game,now)!==phase)break;
       const menu=choicesFor(acting,current,game,now,seat,used);
       if(!menu?.fallback)break;
       const picked=!used.size && choices.chooseCharacter(seat,now.gameId,phase.id,menu.context,menu.options);
       const label=picked && Object.hasOwn(menu.options,picked)?picked:menu.fallback;
       const {move}=menu.legal.get(label)!;
       const done=menu.attempt(move);
       used.add(label);
       current=settle(withActs(acting,current,[done],{after:done.after!,state:done.state!,events:[...current.events,...done.events.map(event=>event.type.startsWith("pursuit.")?event:{...event,causationId:decodeOpaqueId(current.events.at(-1)!.eventId,"CausationId")})],privateResponses:[...current.privateResponses??[],...done.events.map(event=>event.eventId)]}));
       if(phase.rule==="sealed"||label==="game-pass")break;
       const next=current.after?.state.games?.open.find(g=>g.gameId===start.gameId);
       if(!next?.turn?.seats.some(s=>samePerson(s,characterSeat(seat.actorId))&&!s.done))break;
     }
   }
 }
 choices.prepare();
 return current;
}
