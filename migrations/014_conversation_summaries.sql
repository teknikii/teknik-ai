-- Chat history policy (Core settings "history"): when "summarize" is on, the oldest turns of a long chat are
-- replaced by a rolling summary made by the Quick model. One cached summary per conversation, covering every
-- message up to and including upto_message_id.
CREATE TABLE IF NOT EXISTS conversation_summaries (
  conversation_id  uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  upto_message_id  bigint NOT NULL,
  summary          text NOT NULL,
  model            text,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
