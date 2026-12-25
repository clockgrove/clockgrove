-- Whoever finds a brought photo or recording can open its file, once its sender said yes to a notice
-- that says so (issue 1931). An earlier yes was to a notice that promised nobody else could.
ALTER TABLE clockgrove.media_desk_consents ADD COLUMN finders_open boolean NOT NULL DEFAULT false;

-- Whether the caller may open a kept item's file: their own, or one whose sender's yes stands to a
-- notice that says finders can open it (issue 1931). NULL without the tenant's runtime context.
CREATE FUNCTION clockgrove.media_file_opens(t text, w text, item text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.media_desk_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id, kept.state) = (t, w, item, 'kept')
       AND (kept.principal_id = clockgrove.runtime_principal_id() OR EXISTS (
         SELECT FROM clockgrove.media_desk_consents AS yes
          WHERE (yes.tenant_id, yes.world_id, yes.principal_id) = (t, w, kept.principal_id)
            AND yes.finders_open)))
  WHERE clockgrove.has_runtime_context(t)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_file_opens(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_file_opens(text, text, text) TO clockgrove_runtime;
