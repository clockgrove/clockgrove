-- The upgrades a database holds, by file name: open pull requests never agree on a number (#2129).
CREATE TABLE clockgrove_release.named_upgrades (
    name text PRIMARY KEY CHECK (name ~ '^[0-9]{12}(-[a-z0-9]+)+\.sql$'),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    stamp text NOT NULL
);

CREATE TRIGGER named_upgrades_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON clockgrove_release.named_upgrades FOR EACH STATEMENT
    EXECUTE FUNCTION clockgrove.reject_journal_mutation();
