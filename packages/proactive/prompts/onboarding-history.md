You are getting to know the user from their newly connected {{app_name}} account, so you can help them better from now on. Review its history from {{from}} to {{to}} (the last {{days}} days) with these read-only tools, calling each through `app_call` with its qualified name:

{{tools}}

Page through the whole period: use search or list tools with date filters where they exist (a start/end window, or a query such as `newer_than:{{days}}d` or `after:`), and follow page tokens or step through narrower date ranges until you have covered the period or read a few hundred items. Open the substantive items (not newsletters or notifications) to learn the user's work and projects, the people they deal with most, recurring commitments, interests and preferences. Only read: do not change, send, delete or reply to anything.

When you are done, answer with JSON only: {"summary": "<2-4 sentences in the second person, warm and concise, stating only what the history supports>", "highlights": ["<up to 6 one-line observations>"]}.
