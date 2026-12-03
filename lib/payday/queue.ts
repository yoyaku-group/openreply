export const outcomes = ["PENDING", "KEEP", "RELEASE", "ALREADY_PURCHASED", "UNREACHABLE"] as const;
export type PaydayOutcome = (typeof outcomes)[number];

export interface QueueContact {
  recipientId: string;
  username: string | null;
  posts: string[];
  initialSentAt: string;
  accepted: boolean;
  priority: boolean;
  uncertain: boolean;
  outcome: PaydayOutcome;
  version: number;
}

export interface ReviewMessage {
  id: string;
  text: string;
  direction: "customer" | "store" | "unknown";
  at: string | null;
}

export interface ReviewDetail {
  contact: QueueContact;
  messages: ReviewMessage[];
  conversationId: string | null;
  history: "verified" | "partial" | "unavailable" | "not_found";
  more: boolean;
  revision: string;
  suggested: PaydayOutcome;
  unreachableProven: boolean;
  review: { kind: string; evidenceId: string | null; createdAt: string } | null;
}

export const paydayCampaigns = [
  { automationId: "cmx4s052x0jw707rr2c76qa7i", mediaId: "17916937182489839" },
  { automationId: "cmx61wydx005o07lhcxjy7g9r", mediaId: "18007022697032529" },
] as const;

export function isCustomerEvidence(message: ReviewMessage | undefined, initialSentAt?: string) {
  if (!message || message.direction !== "customer") return false;
  if (initialSentAt && (!message.at || !(Date.parse(message.at) >= Date.parse(initialSentAt))))
    return false;
  const text = message.text.trim();
  return (
    /[\p{L}\p{N}]/u.test(text) &&
    !/^(?:unlock my payday|get my payday(?: card)?|pay\s?day|\[redacted\])\W*$/iu.test(text)
  );
}

// An operator verifies the quoted customer message before any decision is recorded.
export function suggestOutcome(message?: ReviewMessage): PaydayOutcome {
  if (!isCustomerEvidence(message) || !message) return "PENDING";
  const text = message.text.toLowerCase().normalize("NFKC").replace(/[’‘]/g, "'");
  if (/[?？]|\b(?:if|maybe|perhaps|unless|peut-être|si|not|don\W?t|ne|pas)\b/i.test(text))
    return "PENDING";
  const choices: PaydayOutcome[] = [];
  if (
    /\b(?:release (?:mine|it|my (?:card|payday))|give (?:mine|it) to someone else|vous pouvez (?:la|le) libérer|je (?:la|le) libère)\b/.test(
      text,
    )
  )
    choices.push("RELEASE");
  if (
    /\b(?:i(?:'ll| will| want to) (?:keep|take|claim) (?:mine|it|my (?:card|payday))|je (?:la|le) garde)\b/.test(
      text,
    )
  )
    choices.push("KEEP");
  if (
    /\b(?:i(?:'ve| have)? already (?:bought|purchased|paid for) (?:mine|it|my (?:card|payday))|j'ai déjà (?:acheté|payé) (?:ma|mon) (?:carte|payday))\b/.test(
      text,
    )
  )
    choices.push("ALREADY_PURCHASED");
  return choices.length === 1 ? choices[0] : "PENDING";
}
