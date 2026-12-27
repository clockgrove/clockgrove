import type { DamageNotice } from "@clockgrove/application";
import {decodeCanonicalNode} from "@clockgrove/contracts";
import type {DamageEffects, RecordedUse, visitorItem} from "@clockgrove/kernel";

type Shown = (id:string)=>Promise<ReturnType<typeof visitorItem>>;
type Use = Omit<RecordedUse,"use"> & {
  use?: RecordedUse["use"] | "hit" | "mend";
  kind?: string;
  materialId?: string;
  damage?: readonly unknown[];
  notice?: DamageNotice;
};

const actions = {
  hit: "strikes", strike:"strikes", pry:"pries at", open:"opens", consume:"consumes", mend:"mends", tear:"tears up", shove:"shoves", show:"shows", feed:"feeds", lead:"leads", unlead:"stops leading", bind:"binds"
};

/** Breaks and falls have separate notices with their own sight lines. */
export async function visibleDamage(record:readonly unknown[]|undefined, here:string, shown:Shown){
  if(!record) return "";
  const {changes}=decodeCanonicalNode(record) as DamageEffects;
  let text="";
  for(const change of changes){
    if(change.spaceId!==here || change.to==="broken" || change.to==="fallen") continue;
    const item=await shown(change.objectId);
    const name=item?.name??"Something";
    if(change.how==="mend"){
      if(change.made && change.made!==change.objectId){
        const made=await shown(change.made);
        if(made) text+=` ${made.name} is whole again.`;
      }
      continue;
    }
    text+=` ${name} ${change.to==="cracked"?"cracks":"is marked"}.`;
  }
  return text;
}

export async function visibleUse(payload:unknown,here:string,who:string,shown:Shown,person:(id:string)=>{name:string}){
  const {spaceId,targetId,toolId,materialId,use,kind,notice,condition,toolCondition,damage}=payload as Use;
  if(spaceId!==here || !use || notice) return;
  const target=kind==="strike"? undefined:await shown(targetId);
  const tool=toolId && await shown(toolId);
  const material=materialId && await shown(materialId);
  const what=kind==="strike"?person(targetId).name:target?.name??"something";
  const withTool=toolId?` with ${tool?tool.name:"something"}`:"";
  const using=materialId && materialId!==targetId?`, using up ${material?material.name:"something"}`:"";
  let text=`${who} ${actions[use]} ${what}${withTool}${using}.`;
  if(use==="show") text=`${who} shows ${tool?tool.name:"something"} to ${what}.`;
  if(condition?.broken && use!=="tear") text+=" It breaks.";
  else if(condition?.mark && (use==="strike"||use==="pry")) text+=" It bears a mark.";
  if(toolCondition?.broken) text+=` ${tool?tool.name:"The tool"} breaks.`;
  text+=await visibleDamage(damage,here,shown);
  return {text,targetId:target?.id,related:tool?tool.id:undefined};
}

interface Notice {
  change:{ objectId:string; to:string; on?:string; pieces?:readonly string[] };
  spilled?:readonly string[];
}

export async function visibleNotice(notice:Notice, atLanding:boolean, shown:Shown){
  const {change,spilled}=notice;
  const name=(await shown(change.objectId))?.name??"Something";
  const on=atLanding && change.on && await shown(change.on);
  if(change.to==="fallen") return `${name} falls${on?` onto ${on.name}`:""}.`;
  let text=`${name} breaks.`;
  const parts=new Map<string,number>();
  for(const id of change.pieces??[]){
    const item=await shown(id);
    if(item) parts.set(item.name,(parts.get(item.name)??0)+1);
  }
  const remains=Array.from(parts,([part,count])=>count===1?part:`${count} ${part}s`);
  if(remains.length) text=`${name} breaks into ${remains.join(" and ")}.`;
  for(const id of spilled??[]){
    const item=await shown(id);
    if(item) text+=` ${item.name} comes out.`;
  }
  return text;
}

export function soundOfUse(payload:unknown,notice:Notice|undefined){
  if(notice) return notice.change.to==="fallen"?"a heavy thud":"a crash";
  const {use,condition}=payload as Use;
  if(condition?.broken) return "a crash";
  switch(use){
    case "strike": case "hit": return "a sharp blow";
    case "pry": return "a creak";
    case "mend": return "the tapping of a repair";
    case "tear": return "a ripping sound";
    case "open": return "something opening";
    case "shove": return "a scrape";
    default: return "a rustle";
  }
}
