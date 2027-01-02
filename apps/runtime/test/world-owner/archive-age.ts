/** Restore an archive timestamp inside an existing disposable fixture transaction. */
export function fixtureArchiveAgeSql(
  branch: string,
  age: "6 days 23 hours" | "6 days 23:59:59.999999" | "7 days" | "7 days 1 minute" | "8 days",
) {
  return `ALTER TABLE clockgrove.timelines DISABLE TRIGGER timelines_guard_fork;
    UPDATE clockgrove.timelines SET archived_at=statement_timestamp()-interval '${age}'
      WHERE timeline_id='${branch}' AND kind='branch' AND state='archived';
    ALTER TABLE clockgrove.timelines ENABLE TRIGGER timelines_guard_fork;`;
}
