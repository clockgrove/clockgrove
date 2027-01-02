-- The abuse check is out of play, so nothing records a dispute of its refusals.
DROP FUNCTION clockgrove.dispute_refusal(text,text,text,uuid);
