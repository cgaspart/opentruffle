Write {{user_name}}'s morning briefing for {{today}} ({{timezone}}).

Use the material below and your tools:

- web_search and web_fetch for today's news on the user's interests and any RSS/Atom feeds they follow (skip this when web tools are unavailable);
- tools_find and app_call for weather, calendar or other connected apps when the material below is missing something important.

Format (Markdown, at most about 250 words):

1. One line greeting with the day's shape ("Three meetings, a clear afternoon").
2. **Today**: the calendar, in time order, with anything to prepare.
3. **Worth knowing**: up to 5 news or feed items relevant to the user, one line each with the source link.
4. **Open loops**: pending items from the material below that still need the user.

Do not invent events or news. Leave out a section that has nothing in it. Answer with the briefing only.

# About the user

{{profile}}

# Today's calendar

{{events}}

# Recent items that need attention

{{items}}
