// test-tier: 1
// test-seconds: 20
// test-claim: A witness sees a laden player bring light from another place and hears their steps.
// test-reason: Real place owners deliver the departure before the receiving guest reads the journal.
import {expect,it} from "vitest";
import {guestWorlds} from "./guest-shared-world.js";
it("hears and sees a laden arrival across places",{timeout:60000},async({onTestFinished})=>{
const hammer="beacon.hammer",hall="beacon.hall",gallery="beacon.gallery";
const {call}=await (await guestWorlds(onTestFinished))("arrival",true,undefined,{
 behavior:{places:[{placeId:"beacon.below",spaces:[gallery,hall]},{placeId:"beacon.above",spaces:["beacon.store","beacon.tower"]}]},
 policy:({spaces,entities})=>({carrying:true,spaces:spaces.map(room=>room.id==="beacon.tower"?{...room,dark:true}:room),entities:entities.map(item=>item.id===hammer?{...item,light:true}:item)}),
 facts:[{subject:hammer,fact:"mass",value:15000}]
});
const join=async()=>(await call("shared_join")).value;
const a=await join(),b=await join();
const go=async(token:string)=>{
 await call("shared_go",{token,exit:"north"}); const {value}=await call("shared_go",{token,exit:"up"});
 expect(value.outcome,value.outcome?.reason).toMatchObject({status:"committed"});
 return value.token??token;
};
const token=await go(b.token);
await call("shared_carry",{token:a.token,act:"pickup",thingId:hammer});
await call("play_act",{token:a.token,action:{kind:"light",target:hammer}});
await go(a.token);
const {value}=await call("shared_look",{token});
const who="Guest "+a.personaId.slice(14,20);
expect(value.perceived,value.error).toEqual([`${who} carries a light in. Light reaches you now.`,`${who} moved into Lantern room. You hear heavy footsteps.`]);
});
