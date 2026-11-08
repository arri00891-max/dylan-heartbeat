# Placeholder-image compatibility

Some compatible upstreams interpret Markdown image examples in message text as actual attachments. An inline image whose Base64 payload is only an ellipsis can therefore fail with an invalid-media error; assistant-side attachment restrictions can produce a different error for the same example.

The outbound guard neutralizes only Markdown image Data URIs whose payload is exactly three dots or a Unicode ellipsis, by replacing the URI scheme with `data-example:`. This preserves the example as readable text.

- Chat: applies to assistant text on APIA Argon routes. User/tool messages and other routes are unchanged.
- Wake-up: applies the same narrow text guard to the flattened transcript sent to the configured wake model, including text carried in the user/system roles.
- Stored history, memories, valid image blocks, tool-call arguments, normal URLs and model selection are unchanged.

Regression checks cover code-fenced examples, case variations, real image URLs, role/provider scope, tool linkage, immutability and idempotence. Run `npm test` or `node --test`.

This does not repair unrelated channel parameter overrides or arbitrary malformed media. It addresses the reproducible placeholder-image trigger without removing conversation history.
