// test-tier: 0
// test-seconds: 6
// test-claim: Living play branches at a draw and a resident reply and follows confirmed death through recovery or final loss.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installToolchain } from "./installed-runtime.js";

it("checks seeded starts, resident replies and confirmed death through living commands", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-branches-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const cli = createRequire(join(cwd, "test.js")).resolve("clockgrove/clockgrove");
  const run = (command: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [cli, "pack", command, "--pack", ".", "--game", "race", ...args],
      { cwd, encoding: "utf8" },
    );
    expect(stderr).toBe("");
    const reply = JSON.parse(stdout);
    expect(status).toBe(reply.exitCode);
    return reply;
  };
  const hall = "beacon.hall", gallery = "beacon.gallery", tower = "beacon.tower";
  const at = (space:string) => ({is:"player-in",space});
  const goal = {id:"home", name:"Home", how:"Reach home.", says:"Safe.",result:"win"};
  const hammer = "beacon.hammer";
  async function pack(mode:"draw"|"resident"|"final"|"setback") {
    const danger = mode==="final" || mode==="setback";
    await writePack(cwd, await editVisitorPolicy(await privateLighthouseSource(),policy=>({
      ...policy,livingOnly:true,maximumPlayers:2,
      spaces:policy.spaces.map(({denyEntry:_,...s})=>({...s,exits:s.exits.filter(e=>danger && e.name==="north")})),
      mobility:{...policy.mobility,archetypes:policy.mobility!.archetypes.map(a=>mode==="resident"&&a.id==="beacon.hammer-kind"?a:{...a,mobility:"anchored"})},
      ...(danger && {game:{harm:true},actLengths:{care:1,move:1000},playerNeeds:{
        dangers:[hall,gallery].map(spaceId=>({spaceId,warnings:[{afterMs:0,text:"Smoke."}],fatalAfterMs:500})),
        ...(mode==="setback" && {setback:{wakeSpaceId:tower,drop:"all",healthCost:100,extinguish:true}})
      }}),
      games:[{id:"race",name:"Race",about:"Get home.",start:{on:"players"},
        players:{min:mode==="resident"?2:1,max:danger?1:2},
        ...(mode==="draw" && {starts:{allocation:{by:"seeded",stream:"weather"},initial:[{id:"one",place:hall},{id:"two",place:gallery}],late:{refuse:"Full."}}}),
        ...(mode==="resident" && {turns:{acts:["take"],pieces:[hammer],leaveOnExit:false,
          characters:[{actorId:"beacon.master", model:{alias:"choose",maxCostMicrousd:1}}],
          phases:[{id:"take",rule:"ordered",end:{count:1}}]}}),
        endings:mode==="draw"?[{...goal,when:at(gallery)},{...goal,id:"lost",result:"loss",when:at(hall)}]:
          [{...goal,when:danger?at(tower):{is:"player-holds",thing:hammer}}]
      }]
    })));
  }
  await pack("draw");
  const draw=run("winnability");
  expect(draw).toMatchObject({result:{complete:true,forcedWin:false,positions:3}});
  expect(draw.result.routes.edges.map((e:{step:unknown})=>e.step)).toEqual([0,1].map(n=>({kind:"setup",player:1,outcomes:[n]})));
  const replay=(steps:unknown)=>run("walkthrough","--steps",JSON.stringify(steps));
  expect(replay(draw.result.walkthrough)).toMatchObject({status:"ok",result:{ending:"home"}});
  expect(replay(draw.result.loss)).toMatchObject({result:{ending:"lost"}});
  expect(run("winnability","--max-positions","2")).toMatchObject({result:{complete:false,forcedWin:null}});
  await pack("resident");
  const resident=run("winnability","--max-positions","12");
  const pass={kind:"game-pass",player:1};
  expect(resident.result.routes.edges.filter((e:{from:number;step:{kind:string}})=>e.from===0 && e.step.kind==="game-pass").map((e:{step:unknown})=>e.step)).toEqual([0,1].map(n=>({...pass,outcomes:[n]})));
  expect(resident.result.walkthrough).toEqual([{player:1,kind:"pickup",objectId:hammer}]);
  expect(replay([{...pass,outcomes:[0]}])).toMatchObject({refusal:{code:"NOT_WON"},result:{ending:"home"}});
  expect(replay([{...pass,outcomes:[1]},...resident.result.walkthrough])).toMatchObject({status:"ok"});
  await pack("setback");
  const back=run("winnability","--max-positions","20");
  const route=[{player:1,kind:"move",exit:"north"},{player:1,kind:"fatal"}];
  expect(back.result.walkthrough).toEqual(route);
  expect(back.result.routes.edges[0].fatalFor).toEqual([1]);
  expect(back.result.deaths).toContainEqual({edge:1,death:"setback",canWin:true,forcedWin:true});
  expect(replay(route)).toMatchObject({status:"ok",result:{ending:"home"}});
  await pack("final");
  const final=run("winnability","--max-positions","20");
  expect(final.result.deaths).toContainEqual({edge:1,death:"final"});
  expect(final.result.walkthrough).toBeNull();
});
