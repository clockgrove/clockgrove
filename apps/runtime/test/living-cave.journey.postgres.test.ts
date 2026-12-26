// test-tier: 1
// test-seconds: 60
// test-claim: Every recorded singing stone win plays through a private world and two visitors share its clock.
// test-reason: Guest tools, world birth and steps need the Worker and PostgreSQL.
import {mkdtemp,readdir,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {createPrivateGameWorld} from "@clockgrove/simulator";
import {caveFixture} from "../../../packages/simulator/test/cave-fixture.js";
import {writePack} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import {bundleLocalWorker,type LocalDatabaseFixture} from "../local/world.js";
import {localWorldSource,privateGameDefinition} from "../local/world-pack.js";
import {serving} from "./wickerfold-world.js";

const records=join(import.meta.dirname,"../../../packages/world-toolchain/test/playtest-records/before");
type Act={kind:"move",exit:string}|{kind:"pickup"|"deposit",objectId:string};
function actionOf(action:Act){
 switch(action.kind){
 case "move":return {kind:"go",exit:action.exit};
 case "pickup":case "deposit":return {kind:"carry",act:action.kind==="pickup"?"pickup":"drop",thingId:action.objectId};
 default:throw new Error("Unexpected recorded action");
 }
}
it("wins every recorded cave journey and lets either player move time",async({onTestFinished})=>{
 const work=await mkdtemp(join(tmpdir(),"living-cave-"));
 onTestFinished(()=>rm(work,{recursive:true,force:true}));
 const pack=join(work,"pack");
 await writePack(pack,await caveFixture());
 const published=await privateGameDefinition(await localWorldSource(pack));
 expect(()=>createPrivateGameWorld(published!.definition,{issue:()=>{throw new Error("unexpected issue");}})).toThrow("This pack plays only in a living world.");
 const worker=bundleLocalWorker(work);
 await database.withDisposableDatabase(async(fixture:LocalDatabaseFixture)=>{
 const serve=serving(fixture,worker,pack,join(work,"games"));
 await serve("provision",async(_world,call)=>{
 expect(await call("start_game")).toMatchObject({error:true,value:{error:"living-only"}});
 async function play(name:string,token?:string,args:object={}){
 const {error,value}=await call(name,{...(token&&{token}),...args});
 expect(error,JSON.stringify([name,value.error,value.reason])).toBe(false);
 expect(value.time).toMatchObject({moves:"play"});
 return value;
 }
 const act=async(token:string,action:object)=>{
 const reply=await play("play_act",token,{action});
 expect(reply.outcome.status,reply.outcome.code).toBe("committed");
 return reply;
 };
 const win={result:"win",score:1};
 const files=await readdir(records);
 expect(files).toHaveLength(3);
 for(const file of files){
 const {calls}=JSON.parse(await readFile(join(records,file),"utf8"));
 expect(calls.map((c:{name:string})=>c.name)).toEqual(["start_game","look","act","act","act","act","act"]);
 const before=performance.now();
 const {token}=await play("play_start",undefined,calls[0].input);
 const start=performance.now()-before;
 expect((await play("play_look",token)).look.place.id).toBe("cave.hut");
 const places=[];
 for(const {input} of calls.slice(2)){
 const then=performance.now();
 const answer=await act(token,actionOf(input.action));
 if(!places.length)console.info("Cave start and pickup ms",start,performance.now()-then);
 if(!places.length) console.info("OBS",JSON.stringify(answer.look).slice(0,1400));
 places.push(answer.look.place.id);
 }
 expect(places).toEqual(["cave.hut","cave.mouth","cave.mouth","cave.hut","cave.hut"]);
 expect((await play("play_games",token)).ended).toMatchObject([{ending:"home",says:"The stone sings in the hut.",players:[win]}]);
 }
 const ada=await play("play_start");
 expect((await play("play_hint",ada.token)).hint.text).toBe("Listen for the stone.");
 const go=(token:string,exit:string)=>act(token,{kind:"go",exit});
 await go(ada.token,"mouth");
 expect((await play("play_recap",ada.token)).look.place.id).toBe("cave.mouth");
 expect((await play("play_undo",ada.token)).look.place.id).toBe("cave.hut");
 const bo=await play("play_join",undefined,{invitation:ada.invitation});
 await go(bo.token,"mouth");
 await go(bo.token,"hut");
 const out=await play("play_leave",bo.token,{stepOut:true});
 expect(out.may.act.map((a:Act)=>a.kind)).not.toContain("go");
 const left=await go(ada.token,"mouth");
 expect(left.outcome.others).toEqual([{personaId:bo.personaId,steppedOut:"out"}]);
 await act(ada.token,actionOf({kind:"pickup",objectId:"cave.stone"}));
 const home=await go(ada.token,"hut");
 expect(home.look.elements).toContainEqual(expect.objectContaining({id:"cave.lantern",heat:"cold"}));
 const back=await act(bo.token,{kind:"say",text:"Back."});
 expect(back.look.place.id).toBe("cave.hut");
 expect(back.outcome.clockChanges.length).toBeGreaterThan(0);
 await act(ada.token,actionOf({kind:"deposit",objectId:"cave.stone"}));
 expect((await play("play_games",bo.token)).ended).toMatchObject([{ending:"home",players:[win,win]}]);
 });
 });
});
