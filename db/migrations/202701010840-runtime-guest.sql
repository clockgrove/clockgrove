GRANT USAGE ON SCHEMA clockgrove_management TO clockgrove_runtime;
GRANT EXECUTE ON FUNCTION clockgrove_management.admit_world_guest(text,text,text,text,text) TO clockgrove_runtime;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'clockgrove_guest_admission') THEN
    REVOKE ALL ON FUNCTION clockgrove_management.admit_world_guest(text,text,text,text,text) FROM clockgrove_guest_admission;
    REVOKE USAGE ON SCHEMA clockgrove_management FROM clockgrove_guest_admission;
  END IF;
END $$;
