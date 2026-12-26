# Call the private GroveIndex server over HTTP

Decision for #1936. GroveIndex 1.0.0 publishes its fetch client in the server package. Installing it also installs native model and database binaries and the install scripts of onnxruntime-node and protobufjs. There is no separate client package. This conflicts with the workspace dependency policy.

Use Worker fetch and the existing contract decoders for the v1 collection operations. Supply GroveConvert's canonical document directly from screened segment offsets. Test the wire contract against the separately installed GroveIndex 1.0.0 server with scripts disabled. Reconsider when a client-only SDK ships.
