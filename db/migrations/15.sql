-- Birth rows store the plots and trades sections of farming worlds (#1911).
ALTER TABLE clockgrove_birth.birth_state_sections
    DROP CONSTRAINT birth_state_sections_section_check;
ALTER TABLE clockgrove_birth.birth_state_sections
    ADD CONSTRAINT birth_state_sections_section_check CHECK ((section = ANY (ARRAY['environment'::text, 'ecology'::text, 'wellbeing'::text, 'lifecycle'::text, 'processes'::text, 'boundaryExchanges'::text, 'surfaces'::text, 'structuralRelationships'::text, 'plots'::text, 'trades'::text])));
