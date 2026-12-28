import {
  AnswerHistory,
  type PrivateGameAnswer,
  type SettingsView,
  sameVisitor,
} from "@clockgrove/client";

// Exercise the upload service's remaining direct routes only inside its tests.
interface Options {
  deskUrl?: string | null | undefined;
  fetch?: typeof fetch;
  waitMs?: number;
  now?: () => number;
}
type Settings = Pick<SettingsView, "media" | "forms"> & { mediaPass?: string };
export class DeskFixture {
  settings?: Settings;
  history = new AnswerHistory();
  constructor(readonly options: Options) {}
  useSettings(settings: Settings) {
    this.settings = settings;
  }
  body(
    answer: PrivateGameAnswer,
    before?: PrivateGameAnswer,
  ): {
    answer: PrivateGameAnswer;
    before: PrivateGameAnswer | undefined;
    seen: ReturnType<AnswerHistory["add"]>;
  } {
    const seen = this.history.add(answer, before);
    return { answer, before: before && sameVisitor(before, answer) ? before : undefined, seen };
  }
  async post<T>(
    route: string,
    kind: keyof Settings["media"],
    body: object,
    signal?: AbortSignal,
  ): Promise<T | null> {
    const { deskUrl, fetch: send = fetch, waitMs } = this.options;
    const pass = this.settings?.media[kind].allowed && this.settings.mediaPass;
    if (!deskUrl?.trim() || !pass) return null;
    try {
      const url = new URL(deskUrl);
      url.pathname = url.pathname.replace(/\/+$/u, "") + "/" + route;
      const response = await send(url, {
        method: "POST",
        headers: { authorization: "Bearer " + pass, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: signal ?? (waitMs ? AbortSignal.timeout(waitMs) : null),
      });
      if (response.status === 402) return { why: "budget" } as T;
      return response.ok ? ((await response.json()) as T) : null;
    } catch {
      return null;
    }
  }
}
