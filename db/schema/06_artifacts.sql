-- The artifact store.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE TABLE clockgrove.artifact_data_keys (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    privacy_class text NOT NULL,
    key_version integer NOT NULL,
    kek_id text NOT NULL,
    wrapped_key bytea NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT artifact_data_keys_kek_id CHECK ((kek_id ~ '^[a-z0-9-]{1,64}$'::text)),
    CONSTRAINT artifact_data_keys_key_version CHECK ((key_version >= 1)),
    CONSTRAINT artifact_data_keys_private_class CHECK ((privacy_class = ANY (ARRAY['private_cognition'::text, 'conversation'::text, 'operator_evidence'::text]))),
    CONSTRAINT artifact_data_keys_wrapped_key CHECK ((octet_length(wrapped_key) = 61))
);

ALTER TABLE ONLY clockgrove.artifact_data_keys FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.artifact_references (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    artifact_id text NOT NULL,
    content_hash text NOT NULL,
    media_type text NOT NULL,
    storage_key text,
    byte_length bigint NOT NULL,
    privacy_class text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    inline_content bytea,
    retention_class text NOT NULL,
    encryption text NOT NULL,
    data_key_version integer,
    erased_at timestamp with time zone,
    CONSTRAINT artifact_references_byte_length_check CHECK ((byte_length >= 0)),
    CONSTRAINT artifact_references_content_hash CHECK ((content_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT artifact_references_data_key_version CHECK (((encryption = 'none'::text) = (data_key_version IS NULL))),
    CONSTRAINT artifact_references_encryption CHECK ((encryption = ANY (ARRAY['none'::text, 'aes-256-gcm-v1'::text]))),
    CONSTRAINT artifact_references_envelope CHECK (((encryption = 'none'::text) OR ((byte_length >= 29) AND ((inline_content IS NULL) OR (substr(inline_content, 1, 1) = '\x01'::bytea))))),
    CONSTRAINT artifact_references_inline_bytes CHECK (((inline_content IS NULL) OR ((octet_length(inline_content) = byte_length) AND (byte_length <= 131072) AND (content_hash = ('sha256:'::text || encode(sha256(inline_content), 'hex'::text)))))),
    CONSTRAINT artifact_references_no_credential CHECK ((privacy_class <> 'credential'::text)),
    CONSTRAINT artifact_references_one_location CHECK ((((inline_content IS NULL) <> (storage_key IS NULL)) OR ((erased_at IS NOT NULL) AND (inline_content IS NULL)))),
    CONSTRAINT artifact_references_privacy_class_check CHECK ((privacy_class = ANY (ARRAY['public_scene'::text, 'private_cognition'::text, 'conversation'::text, 'credential'::text, 'operator_evidence'::text]))),
    CONSTRAINT artifact_references_private_encrypted CHECK (((privacy_class = 'public_scene'::text) = (encryption = 'none'::text))),
    CONSTRAINT artifact_references_retention_class CHECK ((retention_class = ANY (ARRAY['durable'::text, 'ephemeral'::text]))),
    CONSTRAINT artifact_references_storage_key CHECK (((storage_key IS NULL) OR (storage_key = ((((retention_class || '/'::text) || encode(convert_to(tenant_id, 'UTF8'::name), 'hex'::text)) || '/sha256/'::text) || substr(content_hash, 8)))))
);

ALTER TABLE ONLY clockgrove.artifact_references FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.artifact_tombstones (
    tenant_id text NOT NULL,
    artifact_id text NOT NULL,
    world_id text NOT NULL,
    privacy_class text NOT NULL,
    request_id text NOT NULL,
    principal_id text NOT NULL,
    tombstoned_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT artifact_tombstones_artifact_id_check CHECK (("left"(artifact_id, 17) = 'ingestion-source:'::text))
);

ALTER TABLE ONLY clockgrove.artifact_tombstones FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.artifact_data_keys
    ADD CONSTRAINT artifact_data_keys_pkey PRIMARY KEY (tenant_id, world_id, privacy_class, key_version);

ALTER TABLE ONLY clockgrove.artifact_references
    ADD CONSTRAINT artifact_references_class_key UNIQUE (tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.artifact_references
    ADD CONSTRAINT artifact_references_pkey PRIMARY KEY (tenant_id, artifact_id);

ALTER TABLE ONLY clockgrove.artifact_references
    ADD CONSTRAINT artifact_references_snapshot_target UNIQUE (tenant_id, artifact_id, world_id, timeline_id, partition_id, space_id, privacy_class);

ALTER TABLE ONLY clockgrove.artifact_tombstones
    ADD CONSTRAINT artifact_tombstones_pkey PRIMARY KEY (tenant_id, artifact_id);

CREATE TRIGGER artifact_tombstones_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.artifact_tombstones FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER artifact_tombstones_immutable_truncate BEFORE TRUNCATE ON clockgrove.artifact_tombstones FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.artifact_data_keys
    ADD CONSTRAINT artifact_data_keys_tenant_id_world_id_fkey FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id);

ALTER TABLE ONLY clockgrove.artifact_references
    ADD CONSTRAINT artifact_references_data_key FOREIGN KEY (tenant_id, world_id, privacy_class, data_key_version) REFERENCES clockgrove.artifact_data_keys(tenant_id, world_id, privacy_class, key_version);

ALTER TABLE ONLY clockgrove.artifact_references
    ADD CONSTRAINT artifact_references_tenant_id_world_id_timeline_id_partiti_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE ONLY clockgrove.artifact_tombstones
    ADD CONSTRAINT artifact_tombstones_tenant_id_artifact_id_privacy_class_fkey FOREIGN KEY (tenant_id, artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.snapshots
    ADD CONSTRAINT snapshots_artifact_target FOREIGN KEY (tenant_id, artifact_id, world_id, timeline_id, partition_id, space_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, world_id, timeline_id, partition_id, space_id, privacy_class);

ALTER TABLE clockgrove.artifact_data_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.artifact_references ENABLE ROW LEVEL SECURITY;

CREATE POLICY artifact_tombstone_reader ON clockgrove.artifact_tombstones FOR SELECT USING (clockgrove.runtime_can_access(tenant_id, privacy_class));

ALTER TABLE clockgrove.artifact_tombstones ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_privacy_isolation ON clockgrove.artifact_data_keys USING (clockgrove.runtime_can_access(tenant_id, privacy_class)) WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class));

CREATE POLICY tenant_privacy_isolation ON clockgrove.artifact_references USING (clockgrove.runtime_can_access(tenant_id, privacy_class)) WITH CHECK (clockgrove.runtime_can_access(tenant_id, privacy_class));

GRANT SELECT,INSERT ON TABLE clockgrove.artifact_data_keys TO clockgrove_runtime;

GRANT UPDATE(kek_id) ON TABLE clockgrove.artifact_data_keys TO clockgrove_runtime;

GRANT UPDATE(wrapped_key) ON TABLE clockgrove.artifact_data_keys TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.artifact_references TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.artifact_tombstones TO clockgrove_runtime;
