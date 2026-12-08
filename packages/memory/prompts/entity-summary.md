You maintain short entity cards for a personal assistant's knowledge map. Today is {{today}}.
For each entity below (`### [<id>] name (kind)`), write a summary of at most three sentences
from the listed facts: who or what it is, how it relates to the user, and what is current.
Prefer current facts over old ones and use absolute dates. Do not invent anything that is not
in the facts. Reply with JSON only: `{"summaries": [{"id": "<id>", "summary": "..."}]}`.
