CREATE SCHEMA clockgrove_release;

CREATE TABLE clockgrove_release.schema_upgrades (
    version integer PRIMARY KEY CHECK (version > 0),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$')
);

CREATE TRIGGER schema_upgrades_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON clockgrove_release.schema_upgrades FOR EACH STATEMENT
    EXECUTE FUNCTION clockgrove.reject_journal_mutation();
