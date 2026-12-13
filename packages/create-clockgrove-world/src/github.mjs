import { Octokit } from "@octokit/rest";

export class GitHubPublisher {
  constructor(token, options = {}) {
    this.client = new Octokit({
      auth: token,
      ...options,
      // Provider failures are reported only through the publisher's redacted errors.
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
  }
  async user() {
    const { data } = await this.client.rest.users.getAuthenticated();
    return { login: data.login, id: data.id };
  }
  async repository(owner, name, login) {
    let data;
    try {
      ({ data } = await this.client.rest.repos.get({ owner, repo: name }));
    } catch (error) {
      if (error.status !== 404) throw error;
      ({ data } =
        owner.toLowerCase() === login.toLowerCase()
          ? await this.client.rest.repos.createForAuthenticatedUser({
              name,
              private: true,
              auto_init: false,
            })
          : await this.client.rest.repos.createInOrg({
              org: owner,
              name,
              private: true,
              auto_init: false,
            }));
    }
    if (
      !Number.isSafeInteger(data.id) ||
      data.id <= 0 ||
      !data.private ||
      data.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase()
    )
      throw new Error("Publishing requires the requested private repository.");
    return { id: data.id, fullName: data.full_name };
  }
  async main(owner, repo) {
    try {
      const { data } = await this.client.rest.git.getRef({ owner, repo, ref: "heads/main" });
      return data.object.sha;
    } catch (error) {
      if (error.status === 404 || error.status === 409) return null;
      throw error;
    }
  }
  async markers(owner, repo) {
    const markers = new Set();
    for await (const response of this.client.paginate.iterator(
      this.client.rest.issues.listForRepo,
      { owner, repo, state: "all", per_page: 100 },
    )) {
      for (const issue of response.data) {
        if (issue.pull_request) continue;
        const match = issue.body?.match(/\n<!-- clockgrove-feedback:v1:([a-f0-9]{64}) -->\s*$/u);
        if (match) markers.add(match[1]);
      }
    }
    return markers;
  }
  async feedback(owner, repo, title, body) {
    const { data } = await this.client.rest.issues.create({ owner, repo, title, body });
    return data.number;
  }
}
