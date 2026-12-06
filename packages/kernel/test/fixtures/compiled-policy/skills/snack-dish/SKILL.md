## Trigger
Hungry.
## Preconditions
Known dish in view.
## Steps
Seek food.
## Capabilities
- perception.list
## Evidence
- document:fixture-goals@1
## Confidence
0.8
## Owner and scope
Keeper.
## Safety class
actor-write
## Compiled policy
```json
{"schemaVersion":1,"inputs":[
{"kind":"need","name":"appetite","feature":"hunger","bands":["2","3"]},
{"kind":"perceived","name":"visible","targetObjectId":"fixture.snack-dish","bands":["yes","no"]},
{"kind":"belief-confidence","name":"familiar","beliefRef":"learned:belief:48c68890c9bc72810c331fce4e0547713f0c0e49fbbb19fd2012c7d02afc7dc0@1","bands":["3"]}],"rules":[
{"when":[{"field":"appetite","band":"3"},{"field":"visible","band":"yes"},{"field":"familiar","band":"3"}],"proposal":{"kind":"seek-food","targetObjectId":"fixture.snack-dish"}},
{"when":[{"field":"visible","band":"yes"},{"field":"familiar","band":"3"}],"proposal":{"kind":"stay"}}],"fallback":"return-to-cognition"}
```
