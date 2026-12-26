# askvault-node (unofficial sample)

A typed Node client for the [AskVault API](https://docs.askvault.co/developers/). Made from the public docs by Vivek Kumar Sulaniya. Not affiliated with AskVault.

One file, no dependencies. Node 18 or later.

```
npm install github:Vivek300705/askvault-node
```

## Use

```js
import { AskVault } from "askvault-node";

const vault = new AskVault({ apiKey: process.env.ASKVAULT_API_KEY });

const { answer, sources } = await vault.query({ query: "What is your refund policy?", session_id: "shopper_42" });
console.log(sources.length ? answer : "Nothing in the content covers this");

for await (const frame of vault.stream({ query: "How does pricing work?" })) {
  if (frame.token) process.stdout.write(frame.token);
}

const reply = await vault.ask({ message: "Where is my order?", user: { external_id: "42", name: "Jane" } });
if (!reply.answered && !reply.escalated) await vault.escalate(reply.conversation_id, "No answer found");
```

Also `rate`, `resolve` and `capabilities`.

## Webhooks

```js
import { createServer } from "node:http";
import { verifyWebhook } from "askvault-node";

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const event = verifyWebhook(Buffer.concat(chunks), req.headers, process.env.ASKVAULT_WEBHOOK_SECRET);
    console.log(event.event, req.headers["x-askvault-delivery"]); // skip a delivery id that you have seen
    res.writeHead(200).end();
  } catch {
    res.writeHead(400).end();
  }
}).listen(3000);
```

It refuses events older than five minutes, as the docs advise.

## What it takes care of

- **Repeats that help.** Server errors and the per-minute limit are tried again, with a growing wait. A used-up quota, a day limit and a 402 are not, because waiting a minute does not fix them.
- **No credit spent twice behind your back.** When the answer to a question gets lost, it may have used a credit, so the client throws `no_answer` and leaves the choice to you.
- **Whole streams.** Lines and letters that are cut between two network chunks are put together again. An error frame, or a stream that stops before its last frame, throws instead of looking like a short answer.
- **Errors.** `AskVaultError` has `status`, `code`, `detail` and `requestId`.

## Tests

`npm test` runs against a local stand-in server. **It has not been run with a real key yet**, so the answers come from the examples in the docs.
