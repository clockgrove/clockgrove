// test-tier: 1
// test-seconds: 12
// test-claim: One act retains only local changes and historical cuts respect overlapping transactions.
// test-reason: Provisioning 200 real places exercises the production journal and row stores.

import { withAtomicWorldCommands } from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { coin, placeOwners, placesWorld, satchel } from "./places-fixture.js";
import { type DatabaseFixture, provisionTestWorld, truthOf, withClient } from "./world-fixture.js";

async function town<T>(places:number, run:(fixture:DatabaseFixture, world:Awaited<ReturnType<typeof provisionTestWorld>>)=>Promise<T>):Promise<T> {
  const source=await placesWorld({places});
  return database.withDisposableDatabase(async(fixture:DatabaseFixture)=>{
    await database.applyMigrations(fixture.tools,fixture.environment);
    return run(fixture,await provisionTestWorld(fixture,source,"principal-places"));
  });
}

async function put(owners:ReturnType<typeof placeOwners>,index:number){
  const result=await owners.act(index,`put-${index}`,"containment.put",{objectId:coin(index),containerId:satchel(index)});
  expect(result.value.status).toBe("committed");
}

it("writes the same rows and bytes for one act among one or 200 places",async()=>{
  const measure=(places:number)=>town(places,async(fixture,world)=>{
    const sql=truthOf(fixture);
    expect(await sql("SELECT count(*) FROM clockgrove.partition_states")).toBe(String(places));
    await withClient(fixture.environment,client=>put(placeOwners(client,world,sql),0));
    return JSON.parse(await sql(`WITH act AS (SELECT DISTINCT transaction_id AS xid FROM clockgrove.events WHERE command_id='put-0')
    SELECT json_build_object('points',count(*),'bytes',sum(pg_column_size(p)),
      'changes',(SELECT count(*) FROM clockgrove.fork_row_changes JOIN act USING(xid)),
      'changeBytes',(SELECT sum(pg_column_size(c)) FROM clockgrove.fork_row_changes c JOIN act USING(xid)))
      FROM clockgrove.fork_points p JOIN act USING(xid)`));
  });
  const small=await measure(1);
  const large=await measure(200);
  expect(small.points).toBe(1);
  expect(small.changes).toBeGreaterThan(0);
  expect(large).toEqual(small);
});

it("reconstructs both places atomically when another command commits between their writes",async()=>{
  await town(12,async(fixture,world)=>{
    const sql=truthOf(fixture);
    const current=()=>sql(`SELECT jsonb_object_agg(partition_id,jsonb_build_array(state_hash,revision,
      (SELECT jsonb_agg(jsonb_build_array(collection,row_key,value) ORDER BY collection,row_key)
      FROM clockgrove.partition_state_rows r WHERE r.partition_id=s.partition_id))) FROM clockgrove.partition_states s`);
    const at=(index:number)=>sql(`WITH point AS (
      SELECT clockgrove.fork_cut_at(p.tenant_id,p.world_id,p.timeline_id,p.xid,btrim(p.barrier->>'snapshot')::pg_snapshot) AS b
      FROM clockgrove.fork_points p JOIN clockgrove.events e ON p.xid=e.transaction_id WHERE command_id='put-${index}' LIMIT 1)
      SELECT jsonb_object_agg(key,jsonb_build_array(value->>'state_hash',(value->>'revision')::bigint,value->'rows'))
        FROM point,jsonb_each(b->'states')`);
    let middle="";
    await withClient(fixture.environment,client=>withAtomicWorldCommands(client,world.authorization,async scoped=>{
      const group=placeOwners(scoped,world,sql);
      await put(group,0);
      await withClient(fixture.environment,other=>put(placeOwners(other,world,sql),2));
      middle=await current();
      await put(group,1);
    }));
    const both=await current();
    expect(middle).not.toEqual(both);
    await withClient(fixture.environment,client=>put(placeOwners(client,world,sql),3));
    expect(await at(2)).toEqual(middle);
    expect(await at(0)).toEqual(both);
    expect(await at(1)).toEqual(both);
  });
});
