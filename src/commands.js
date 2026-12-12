// The lark-cli commands this server offers. Everything else is refused.
//
// To add a command, add a line: [command, 'read' | 'write' | 'delete', short description, scopes it needs].
// Each lark-cli domain (the command's first word) gets up to two tools: <domain>_read for 'read' commands,
// and <domain>_write for 'write' and 'delete' commands.
// 'delete' is for what lark-cli calls high-risk-write (it needs --yes, which <domain>_write adds for these only).
// Access levels and scopes come from lark-cli's own definitions (its shortcuts/ folder, or
// `lark-cli schema <service.resource.method>` for API commands such as 'task tasks delete');
// keep them in step with lark-cli.

const LIST = [
  // calendar
  ['calendar +agenda', 'read', "your agenda (today by default)", ["calendar:calendar.event:read"]],
  ['calendar +search-event', 'read', "search events by keyword, time or attendee", ["calendar:calendar.event:read"]],
  ['calendar +get', 'read', "one event in detail", ["calendar:calendar.event:read"]],
  ['calendar +freebusy', 'read', "people's free/busy times", ["calendar:calendar.free_busy:read"]],
  ['calendar +suggestion', 'read', "suggest meeting times", ["calendar:calendar.free_busy:read"]],
  ['calendar +room-find', 'read', "find free meeting rooms", ["calendar:calendar.free_busy:read"]],
  ['calendar +create', 'write', "create an event and invite people", ["calendar:calendar.event:create", "calendar:calendar.event:update"]],
  ['calendar +update', 'write', "change an event or its attendees", ["calendar:calendar.event:update"]],
  ['calendar +rsvp', 'write', "accept, decline or tentatively accept an event", ["calendar:calendar.event:reply"]],
  ['calendar +delete', 'delete', "delete an event (recurring events need --apply-to)", ["calendar:calendar.event:read", "calendar:calendar.event:delete"]],

  // im
  ['im +chat-search', 'read', "find group chats by name or member", ["im:chat:read"]],
  ['im +chat-list', 'read', "list your chats", ["im:chat:read"]],
  ['im +chat-messages-list', 'read', "read messages in a chat or direct conversation", ["im:message:readonly", "im:message.group_msg:get_as_user", "im:message.p2p_msg:get_as_user", "im:message.reactions:read"]],
  ['im +threads-messages-list', 'read', "read messages in a thread", ["im:message:readonly", "im:message.group_msg:get_as_user", "im:message.p2p_msg:get_as_user", "im:message.reactions:read"]],
  ['im +messages-search', 'read', "search messages across chats", ["search:message", "im:message.reactions:read"]],
  ['im +messages-mget', 'read', "get messages by ID", ["im:message:readonly", "im:message.group_msg:get_as_user", "im:message.p2p_msg:get_as_user", "im:message.reactions:read"]],
  // lark-cli calls this 'write' because it saves a file locally; it changes nothing in Feishu/Lark.
  ['im +messages-resources-download', 'read', "download images/files from a message", ["im:message:readonly"]],
  ['im +messages-send', 'write', "send a message to a chat or person", ["im:message:send_as_bot", "im:message.send_as_user", "im:message"]],
  ['im +messages-reply', 'write', "reply to a message", ["im:message:send_as_bot", "im:message.send_as_user", "im:message"]],
  ['im messages delete', 'delete', "recall (unsend) a message: --message-id", ["im:message:recall", "im:message", "im:message:send_as_bot"]],

  // docs
  ['docs +search', 'read', "search docs, wiki pages and spreadsheets", ["search:docs:read"]],
  ['docs +fetch', 'read', "read a document's content", ["docx:document:readonly"]],
  ['docs +media-download', 'read', "download an image or file from a document", ["docs:document.media:download", "docs:permission.member:auth"]],
  ['docs +create', 'write', "create a document", ["docx:document:create"]],
  ['docs +update', 'write', "edit a document", ["docx:document:write_only", "docx:document:readonly"]],

  // drive
  ['drive +inspect', 'read', "identify a document URL (type, title, token)", ["drive:drive.metadata:readonly", "wiki:node:retrieve"]],
  ['drive +download', 'read', "download a file from Drive", ["drive:file:download", "drive:drive.metadata:readonly", "wiki:node:retrieve", "docs:permission.member:auth"]],
  ['drive +export', 'read', "export a doc/sheet/base to a file (PDF, Word, Excel…)", ["docs:document.content:read", "docs:document:export", "docx:document:readonly", "drive:drive.metadata:readonly", "wiki:node:retrieve"]],
  ['drive +list-comments', 'read', "list comments on a document", ["docs:document.comment:read", "wiki:node:retrieve"]],
  ['drive +upload', 'write', "upload a file to Drive", ["drive:file:upload", "drive:drive.metadata:readonly"]],
  ['drive +add-comment', 'write', "comment on a document", ["drive:drive.metadata:readonly", "docx:document:readonly", "docs:document.comment:create", "docs:document.comment:write_only"]],
  ['drive +delete', 'delete', "delete a file or folder (it goes to the trash)", ["space:document:delete", "drive:drive.metadata:readonly"]],

  // whiteboard (to add a new whiteboard to a document, use docs +create / docs +update with a <whiteboard> block)
  ['whiteboard +export', 'read', "export a whiteboard as an image, SVG, Mermaid/PlantUML source or raw nodes", ["board:whiteboard:node:read"]],
  ['whiteboard +update', 'write', "draw on a whiteboard from Mermaid, PlantUML, SVG or whiteboard DSL", ["board:whiteboard:node:create"]],

  // wiki
  ['wiki +space-list', 'read', "list wiki spaces", ["wiki:space:retrieve"]],
  ['wiki +node-list', 'read', "list pages in a wiki space", ["wiki:node:retrieve"]],
  ['wiki +node-get', 'read', "look up a wiki page", ["wiki:node:retrieve"]],
  ['wiki +node-create', 'write', "create a wiki page", ["wiki:node:create", "wiki:node:read", "wiki:space:read"]],
  ['wiki +node-delete', 'delete', "delete a wiki page (and its children, by default)", ["wiki:node:create", "wiki:node:retrieve"]],

  // sheets
  ['sheets +workbook-info', 'read', "list the sheets in a spreadsheet", ["sheets:spreadsheet:read"]],
  ['sheets +sheet-info', 'read', "a sheet's layout", ["sheets:spreadsheet:read"]],
  ['sheets +cells-get', 'read', "read cell ranges", ["sheets:spreadsheet:read"]],
  ['sheets +csv-get', 'read', "read a range as CSV", ["sheets:spreadsheet:read"]],
  ['sheets +cells-search', 'read', "find cells", ["sheets:spreadsheet:read"]],
  ['sheets +cells-set', 'write', "write cells", ["sheets:spreadsheet:write_only"]],
  ['sheets +workbook-create', 'write', "create a spreadsheet", ["sheets:spreadsheet:create", "sheets:spreadsheet:write_only"]],
  ['sheets +cells-clear', 'delete', "clear cell contents and/or formats in a range", ["sheets:spreadsheet:write_only"]],
  ['sheets +sheet-delete', 'delete', "delete a sheet (tab) from a spreadsheet", ["sheets:spreadsheet:write_only"]],

  // base
  ['base +base-get', 'read', "look up a base", ["base:app:read"]],
  ['base +table-list', 'read', "list tables in a base", ["base:table:read"]],
  ['base +field-list', 'read', "list fields in a table", ["base:field:read"]],
  ['base +record-list', 'read', "list records", ["base:record:read"]],
  ['base +record-search', 'read', "search records", ["base:record:read"]],
  ['base +record-get', 'read', "get records by ID", ["base:record:read"]],
  ['base +record-batch-create', 'write', "add records", ["base:record:create"]],
  ['base +record-batch-update', 'write', "update records", ["base:record:update"]],
  ['base +record-delete', 'delete', "delete records", ["base:record:delete"]],
  ['base +field-delete', 'delete', "delete a field (column)", ["base:field:delete"]],
  ['base +table-delete', 'delete', "delete a table", ["base:table:delete"]],

  // task
  ['task +get-my-tasks', 'read', "tasks assigned to you", ["task:task:read"]],
  ['task +search', 'read', "search tasks", ["task:task:read"]],
  ['task +create', 'write', "create a task", ["task:task:write"]],
  ['task +update', 'write', "change a task", ["task:task:write"]],
  ['task +complete', 'write', "mark a task done", ["task:task:write"]],
  ['task +comment', 'write', "comment on a task", ["task:comment:write"]],
  ['task +assign', 'write', "assign or unassign people", ["task:task:write"]],
  ['task tasks delete', 'delete', "delete a task: --task-guid", ["task:task:delete", "task:task:write"]],

  // mail
  ['mail +triage', 'read', "list and filter your inbox", ["mail:user_mailbox.message:readonly", "mail:user_mailbox.message.address:read", "mail:user_mailbox.message.subject:read", "mail:user_mailbox.message.body:read"]],
  ['mail +message', 'read', "read one email", ["mail:user_mailbox.message:readonly", "mail:user_mailbox.message.address:read", "mail:user_mailbox.message.subject:read", "mail:user_mailbox.message.body:read"]],
  ['mail +messages', 'read', "read several emails", ["mail:user_mailbox.message:readonly", "mail:user_mailbox.message.address:read", "mail:user_mailbox.message.subject:read", "mail:user_mailbox.message.body:read"]],
  ['mail +thread', 'read', "read an email conversation", ["mail:user_mailbox.message:readonly", "mail:user_mailbox.message.address:read", "mail:user_mailbox.message.subject:read", "mail:user_mailbox.message.body:read"]],
  ['mail +draft-create', 'write', "create an email draft", ["mail:user_mailbox.message:modify", "mail:user_mailbox:readonly"]],
  ['mail +send', 'write', "write an email (saved as a draft unless --confirm-send)", ["mail:user_mailbox.message:send", "mail:user_mailbox.message:modify", "mail:user_mailbox:readonly"]],
  ['mail +reply', 'write', "reply to an email (draft unless --confirm-send)", ["mail:user_mailbox.message:modify", "mail:user_mailbox.message:readonly", "mail:user_mailbox:readonly", "mail:user_mailbox.message.address:read", "mail:user_mailbox.message.subject:read", "mail:user_mailbox.message.body:read"]],
  ['mail +reply-all', 'write', "reply to all (draft unless --confirm-send)", ["mail:user_mailbox.message:modify", "mail:user_mailbox.message:readonly", "mail:user_mailbox:readonly", "mail:user_mailbox.message.address:read", "mail:user_mailbox.message.subject:read", "mail:user_mailbox.message.body:read"]],
  ['mail +message-trash', 'delete', "move emails to the trash", ["mail:user_mailbox.message:modify"]],
  ['mail +thread-trash', 'delete', "move email conversations to the trash", ["mail:user_mailbox.message:modify"]],

  // contact
  ['contact +search-user', 'read', "find people", ["contact:user:search"]],
  ['contact +get-user', 'read', "a person's profile (yours if no ID)", ["contact:user.basic_profile:readonly"]],

  // minutes
  ['minutes +search', 'read', "search meeting minutes", ["minutes:minutes.search:read"]],
  ['minutes +detail', 'read', "read minutes: summary, to-dos, chapters, transcript", ["minutes:minutes.basic:read", "minutes:minutes.artifacts:read"]],

  // vc
  ['vc +search', 'read', "search past meetings", ["vc:meeting.search:read"]],
  ['vc +detail', 'read', "meeting details", ["vc:meeting.meetingevent:read", "vc:record:readonly"]],

  // note
  ['note +detail', 'read', "look up meeting notes", ["vc:note:read"]],
  ['note +transcript', 'read', "get a meeting transcript", ["vc:note:read"]],
];

// How each domain is named in tool titles. A domain missing here is shown by its lark-cli name.
export const DOMAIN_LABELS = {
  calendar: 'Calendar',
  im: 'Messages',
  docs: 'Docs',
  drive: 'Drive',
  whiteboard: 'Whiteboards',
  wiki: 'Wiki',
  sheets: 'Sheets',
  base: 'Base',
  task: 'Tasks',
  mail: 'Mail',
  contact: 'People',
  minutes: 'Minutes',
  vc: 'Meetings',
  note: 'Meeting notes',
};

export const COMMANDS = new Map(LIST.map(([name, access, summary, scopes]) => [name, { access, summary, scopes }]));

// User scopes the commands above need (asked for at sign-in, if the app has them enabled).
// Scopes for sending as the bot are left out: users sign in as themselves.
export const NEEDED_SCOPES = new Set(LIST.flatMap(([, , , scopes]) => scopes).filter((s) => !s.includes('as_bot')));

// The commands grouped into tools: [{ domain, kind: 'read' | 'write', commands: [{ name, sub, access, summary }] }],
// in list order. 'delete' commands go in the domain's 'write' tool.
// `sub` is the command without its domain ('+agenda' for 'calendar +agenda'); the tools take that.
export function toolGroups() {
  const groups = new Map();
  for (const [name, access, summary] of LIST) {
    const [domain, ...rest] = name.split(' ');
    const kind = access === 'read' ? 'read' : 'write';
    const key = `${domain}_${kind}`;
    if (!groups.has(key)) groups.set(key, { domain, kind, commands: [] });
    groups.get(key).commands.push({ name, sub: rest.join(' '), access, summary });
  }
  return [...groups.values()];
}
