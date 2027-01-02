# Gazette

The optional `gazette` field names the world's paper (`name`, at most 80 characters)
and gives it a masthead line (`masthead`, at most 200 characters). Both must be
nonblank, and extra fields are refused. Guests read the edition through the `gazette`
tool on the world's `/mcp` ([gazette protocol](../../../../docs/protocols/gazette.md)).
Without the field, the edition uses a plain default built from the world's name.
