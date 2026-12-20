/** Canonical transport instructions for the project-owned v1 proposal contract. Validation
 * remains authoritative: these instructions give the model vocabulary, never permission. */
export const AUTHORING_OUTPUT_CONTRACT = `
Canonical-node transport: null=["null"], boolean=["boolean",value], string=["string",value],
safe integer=["integer",decimal-string], bigint=["bigint",decimal-string],
array=["array",nodes], object=["record",[[key,node],...]] with keys sorted lexicographically.
Encode every nested value. Return exactly one JSON object with the key changeset, whose value is
the JSON text of the encoded WorldChangeset node.
The decoded WorldChangeset has exactly these fields (no schemaVersion field):
changesetId:string, source:{kind:"compiler",authorRef:creator-id}, base:the supplied base,
intentSummary:string, assumptions:[{id:string,text:string}],
questions:[{id:string,text:string,options:[{id:string,label:string}],answer:null}],
operations:[], requiredGrants:[{grant:string}],
expectedEffects:[{id:string,summary:string,operationIds:[opId]}],
risks:[{id:string,level:"low"|"medium"|"high",summary:string}],
compiler:{name:"world-changeset",version:"1"}.
For an ambiguous reference or missing choice, emit a question with explicit options and no
operation depending on the unanswered question. Never manufacture an existing ID.
References are exactly {id:string} or {symbol:string}; only creates declare symbols.
CRUD operations share opId:string, action:"create"|"update"|"remove", target below.
Create requires id:string and symbol:string|null. Update/remove require id:reference.
Remove has no payload. Create/update require all of their target's payload fields:
entity: archetypeId:string, spaceId:reference, locationId:reference|null;
component: entityId:reference, componentType:string, componentVersion:integer, value:plain-data;
relationship: kind:string, fromId:reference, toId:reference;
rule: rule:complete installed RuleDefinition shape, with its id matching operation id;
schedule: everyMs:bigint, offsetMs:bigint, commandType:string, commandVersion:integer;
space: region:complete installed spatial region shape, regionId matching operation id;
portal: fromSpaceId:reference, toSpaceId:reference;
asset-binding: subjectId:reference, assetId:string;
policy-reference: policyRef:string (installed name@version).
Other operations:
{opId,action:"move",entityId:reference,toSpaceId:reference,toLocationId:reference|null,
 occupancy:"carry"|"evict"|null};
{opId,action:"seed",kind:"resource",entityId:reference,quantity:bigint};
{opId,action:"seed",kind:"environment",field:"weather.rainIntensity",value:integer}.
Use installed declarations for rule and region payload structure; ask instead if unavailable.
requiredGrants is exactly the unique set required by operations:
entity/component/relationship/move -> world.author.entities;
rule -> world.author.rules; schedule -> world.author.schedules;
space/portal -> world.author.spaces; asset-binding -> world.author.assets;
policy-reference -> world.author.policies; seed -> world.author.resources.
Limits: 256 operations, 256 KiB canonical bytes, 64 entries per other list,
16 question options, 128 characters per ID, 1000 per text, 2000 for intentSummary.
Use only commands and effects supplied by the authorized catalog.
`;
