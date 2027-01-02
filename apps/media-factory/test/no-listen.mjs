import { Server } from "node:net";

// Node's permission model already denies file writes.
Server.prototype.listen = () => {
  throw new Error("A job may not listen");
};
