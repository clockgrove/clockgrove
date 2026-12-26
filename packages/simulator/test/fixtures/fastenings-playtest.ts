import {decodeOpaqueId} from "@clockgrove/contracts";

const chair=decodeOpaqueId("beacon.chair","ObjectId");
const hammer=decodeOpaqueId("beacon.hammer","ObjectId");
export const massSum=[
 ["bo",{kind:"move",exit:"north"}],
 ["ada",{kind:"pickup",objectId:chair}],
 ["ada",{kind:"pickup",objectId:hammer}],
 ["ada",{kind:"brace",objectId:chair,exit:"north"}],
 ["ada",{kind:"brace",objectId:hammer,exit:"north"}],
 ["bo",{kind:"force",target:"south"}],
] as const;
