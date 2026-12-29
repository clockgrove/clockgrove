DROP FUNCTION clockgrove.media_file_opens(text, text, text);

-- Whether the caller may open a kept item's file: their own, or one whose sender's yes stands to the
-- current notice that says finders can open it (issue 1931). Nobody opens one that is being erased, as a torn
-- one is (issue 1932). NULL without the tenant's runtime context.
CREATE FUNCTION clockgrove.media_file_opens(t text, w text, item text, current_notice text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.media_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id, kept.state) = (t, w, item, 'kept')
       AND (kept.principal_id = clockgrove.runtime_principal_id() OR EXISTS (
         SELECT FROM clockgrove.media_consents AS yes
          WHERE (yes.tenant_id, yes.world_id, yes.principal_id) = (t, w, kept.principal_id)
            AND yes.finders_open AND yes.notice = current_notice))
       AND NOT EXISTS (SELECT FROM clockgrove.media_gone AS gone
         WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)))
  WHERE clockgrove.has_runtime_context(t)
$$;
REVOKE ALL ON FUNCTION clockgrove.media_file_opens(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_file_opens(text, text, text, text) TO clockgrove_runtime;
