export type OfferId = "notes" | "pictures" | "art" | "sound" | "github" | "pendulum";

export interface OfferSnapshot {
  presentations: number;
  used: boolean;
  lastSession: number | null;
}

export interface SessionSnapshot {
  format: string;
  offeredThisReply: OfferId | null;
  offers: Record<OfferId, OfferSnapshot>;
}

export interface SessionEvidence {
  before: SessionSnapshot;
  afterPlay: SessionSnapshot;
  afterLook: SessionSnapshot;
  play: string;
  look: string;
  image: string;
}

export function assertSession(evidence: SessionEvidence): {
  imageSupported: boolean;
  operatorReviewRequired: true;
};

export function harnessCommand(
  harness: string,
  options: {
    prompt: string;
    workspace: string;
    plugin: string;
    picture?: string;
    response: string;
    commands?: Record<string, string[]>;
    toolDirectories?: string[];
  },
): string[];

export function qualify(options: {
  harness: string;
  output: string;
}): Promise<void>;

export function qualificationEnvironment(
  inherited: Record<string, string | undefined>,
  options: { workspace: string; tools: string },
): Promise<Record<string, string>>;

export function qualificationCandidate(source: string, expected?: string): string;

export function qualificationToolDirectories(
  inherited?: Record<string, string | undefined>,
  workspace?: string,
): string[];

export function qualificationDestination(output: string): Promise<string>;
