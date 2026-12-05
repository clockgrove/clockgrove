import assert from "node:assert/strict";

// A release candidate must be a commit that landed on main. A dispatched run's head_branch is only a
// ref name, which a dispatch on a tag or another ref called "main" reproduces without a merge, so
// the candidate's commit is checked against the main branch's head through the API (issue 725).
// `api(suffix)` reads `repos/<owner>/<repo>/<suffix>` with the release workflow's token.
export async function assertCommitOnMain(api, sha) {
  assert(/^[a-f0-9]{40}$/u.test(sha), "invalid candidate commit");
  const tip = (await api("branches/main"))?.commit?.sha;
  assert(/^[a-f0-9]{40}$/u.test(tip ?? ""), "candidate selection: main branch head unavailable");
  // compare/<base>...<head> is "identical" or "ahead" with <base> as merge base only when <base> is
  // an ancestor of <head>.
  const comparison = await api(`compare/${sha}...${tip}`);
  assert(
    ["identical", "ahead"].includes(comparison?.status) &&
      comparison.merge_base_commit?.sha === sha,
    "candidate commit is not on main",
  );
}
