// test-tier: 1
// test-seconds: 30
// test-claim: Play tools finish a card hand and a fight against a seated resident.
// test-reason: Check the real Worker, installed declarations, guest tools and committed events.
import {expect,it} from "vitest";
import {guestWorlds} from "./guest-shared-world.js";
import {truthOf} from "./world-fixture.js";

const cards=["red","blue"];
const hammer="beacon.hammer";
const shield="beacon.glass";
const actorId="beacon.master";
for(const name of ["cards","fight"])it(`plays ${name} to an end against the keeper`,async({onTestFinished})=>{
 const start=await guestWorlds(onTestFinished);
 const fight=name==="fight";
 const when=fight?{is:"thing-state",thing:shield,state:"broken"}:{is:"any",of:cards.map(piece=>({is:"player-laid",piece,pile:"attack"}))};
 const {call,fixture}=await start(name,true,undefined,{time:"play",policy:{
 steppedOutBody:"out",
 ...(!fight&&{holdings:[{id:"deck",stream:"weather",game:name,deal:1,outside:"count",pieces:cards.map(id=>({id,name:id})),piles:[{id:"defend",face:"up"},{id:"attack",face:"up"}]}]}),
 games:[{id:name,name,about:fight?"Break the opposing shield.":"Defend or attack.",start:{on:"world"},players:{min:1,max:2},
 turns:{pieces:fight?[hammer,shield,"beacon.desk"]:cards,acts:fight?["take","strike"]:["lay"],leaveOnExit:false,
 characters:[{actorId,fallback:fight?["strike","take"]:["lay"],moves:fight?[{type:"visitor.use",payload:{toolId:hammer,targetId:shield,use:"strike"}}]:cards.map(id=>({type:"visitor.commons",payload:{action:{kind:"lay",holdingId:"deck",pileId:"attack",pieceIds:[id]}}}))}],
 phases:[{id:"duel",rule:"ordered",end:{count:1}}]},
 endings:[{id:"won",name:"Won",how:"Attack.",says:"Hit.",when,result:"win",others:"loss"}]}]
 }});
 const {token,world}= (await call("start_world",{entry:"one"})).value;
 const games=async()=>(await call("shared_games",{token})).value;
 const gameId=(await games()).playing[0].id;
 const play=async(fields:object)=>(await call("shared_commons",{token,gameId,...fields})).value.outcome;
 if(fight){
 expect((await call("shared_use",{token,toolId:hammer,targetId:"beacon.desk",use:"strike"})).value.outcome).toMatchObject({status:"committed"});
 }else{
 const {holding}=(await call("shared_look",{token})).value;
 expect(await play({kind:"lay",holdingId:"deck",pileId:"defend",pieceIds:[holding.pieces[0].id]})).toMatchObject({status:"committed"});
 }

 const {perceived}= (await call("shared_wait",{token})).value;
 expect(perceived).toEqual(expect.arrayContaining([expect.stringMatching(fight?/glass/i:/laid .* face up/i)]));
 const sql=truthOf(fixture as never);
 expect((await games()).ended[0]).toMatchObject({ending:"won"});
 expect(await sql(`SELECT count(*) FROM clockgrove.events WHERE world_id='${world.worldId}' AND attribution->>'personaId'='beacon.master' AND ${fight?"payload->>'use'='strike'":"payload#>>'{fact,action}'='play'"}`)).toBe("1");
});
