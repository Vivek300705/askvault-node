export class AskVaultError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  /** "messages_exhausted" or "model_locked" at a 402. From this client: "no_answer", "not_read", "cut_off", "stream_error" or "bad_signature". */
  code?: string;
  /** AskVault's own words. */
  detail?: string;
  /** AskVault support asks for this. */
  requestId?: string;
}

export interface Question {
  /** Up to 4,000 characters. */
  query: string;
  /** Your own id for the person who asks. Keeps each person's conversation apart. */
  session_id?: string;
  /** 1 to 20. Default 8. */
  top_k?: number;
  conversation_id?: string;
}

export interface Source {
  document_name: string;
  chunk_text?: string;
  relevance_score: number;
  url: string | null;
}

export interface Answer {
  answer: string;
  /** Empty when nothing in your content matched. */
  sources: Source[];
  tokens_used: number;
  query_id: string;
  conversation_id: string | null;
}

export interface AgentQuestion {
  /** Up to 8,000 characters. */
  message: string;
  session_id?: string;
  conversation_id?: string;
  user?: { external_id?: string; email?: string; name?: string; plan?: string };
  top_k?: number;
}

export interface AgentAnswer {
  answer: string;
  sources: Source[];
  confidence: number | null;
  answered: boolean;
  escalated: boolean;
  conversation_id: string;
  message_id: string;
  tokens_used: number;
}

export interface Frame {
  /** The next piece of the answer. */
  token?: string;
  done?: boolean;
  /** "status" while the agent works. */
  event?: string;
  stage?: "understanding" | "search" | "read" | "write";
  text?: string;
  /** On the last frame of a normal answer. */
  sources?: Source[];
  tokens_used?: number;
  conversation_id?: string | null;
  message_id?: string;
  [more: string]: unknown;
}

export interface ClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Milliseconds for one try, a whole streamed answer included. Default 60,000. */
  timeout?: number;
  /** Default 3. */
  maxRetries?: number;
  /** Milliseconds before the first repeat. Default 1,000. */
  retryBase?: number;
}

export class AskVault {
  constructor(options: ClientOptions);
  /** One question, one whole answer. */
  query(question: Question): Promise<Answer>;
  /** The frames of an answer as they arrive. Throws when AskVault sends an error frame or the answer breaks off. */
  stream(question: Question): AsyncGenerator<Frame, void, undefined>;
  /** Like query, but you can say who is asking, and the answer says whether a person is needed. */
  ask(question: AgentQuestion): Promise<AgentAnswer>;
  /** Hands the conversation to your team. */
  escalate(conversationId: string, reason?: string): Promise<{ conversation_id: string; status: string; escalated: true }>;
  /** 1 to 5. A rating that the customer already gave stays: that is a 409. */
  rate(conversationId: string, score: 1 | 2 | 3 | 4 | 5, comment?: string): Promise<{ score: number; [more: string]: unknown }>;
  /** False hands the conversation to a person. */
  resolve(conversationId: string, resolved: boolean): Promise<{ resolution_state: string; [more: string]: unknown }>;
  capabilities(): Promise<Record<string, unknown>>;
}

export interface WebhookEvent {
  event: string;
  timestamp: string;
  /** Missing on knowledge.gap_detected, which has its fields at the top. */
  data?: any;
  [more: string]: unknown;
}

/** Returns the event when the signature is right and fresh, and throws otherwise. rawBody is the body as it arrived. */
export function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: Headers | Record<string, string | string[] | undefined>,
  secret: string,
  options?: { /** Seconds. Default 300. */ tolerance?: number },
): WebhookEvent;
