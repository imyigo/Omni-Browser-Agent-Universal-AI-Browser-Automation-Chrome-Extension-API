// Single source of truth for the browser tools.
// Used by the extension (side panel agent + MCP bridge) and by mcp/server.js.
// risk: 'read' (never asks), 'action' (asks in "ask" mode), 'danger' (asks unless "auto").

export const TOOL_DEFS = [
  {
    name: 'read_page',
    risk: 'read',
    description:
      'Read the current page as an accessibility-style tree. Every element gets a stable ref like "e12" that other tools (click, type, form_input, hover, scroll) accept. Use filter "interactive" to list only clickable/typable elements (cheaper). Prefer this over screenshots for understanding structure and text.',
    input_schema: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['interactive', 'all'], description: 'Default "all".' },
        max_chars: { type: 'integer', description: 'Output limit, default 30000.' },
        tabId: { type: 'integer', description: 'Target tab. Defaults to your working tab (the tab the task started in, or the last one you opened/switched to).' },
      },
    },
  },
  {
    name: 'find',
    risk: 'read',
    description:
      'Find elements on the page whose role, label or text contains the query (case-insensitive). Returns up to 25 matches with refs. Example: find({query: "sign in"}).',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to look for.' },
        tabId: { type: 'integer' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_page_text',
    risk: 'read',
    description: 'Get the readable text content of the page (main/article content first). Good for reading articles, emails and documents.',
    input_schema: {
      type: 'object',
      properties: {
        max_chars: { type: 'integer', description: 'Default 40000.' },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'screenshot',
    risk: 'read',
    description:
      'Take a screenshot of the visible part of the tab (activates the tab if needed). Image pixel coordinates are what click/hover/scroll accept in "coordinate".',
    input_schema: {
      type: 'object',
      properties: { tabId: { type: 'integer' } },
    },
  },
  {
    name: 'click',
    risk: 'action',
    description:
      'Click an element. Give either "ref" (from read_page/find, preferred) or "coordinate" [x, y] in screenshot pixels. Uses real (trusted) mouse events.',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref such as "e12".' },
        coordinate: { type: 'array', items: { type: 'number' }, description: '[x, y] in screenshot pixels.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        click_count: { type: 'integer', description: '2 for double click, 3 for triple click.' },
        modifiers: { type: 'string', description: 'e.g. "ctrl", "shift", "ctrl+shift", "meta".' },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'type',
    risk: 'action',
    description:
      'Type text. If "ref" is given the element is focused (clicked) first; set clear=true to replace existing content. Without ref, types into the currently focused element. Does not press Enter; use the key tool for that.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        ref: { type: 'string' },
        clear: { type: 'boolean', description: 'Select all existing text before typing.' },
        tabId: { type: 'integer' },
      },
      required: ['text'],
    },
  },
  {
    name: 'key',
    risk: 'action',
    description:
      'Press keys or shortcuts. Space-separated sequence, "+" for combos. Examples: "Enter", "Tab Tab Enter", "ctrl+a", "shift+Tab", "Escape", "ArrowDown".',
    input_schema: {
      type: 'object',
      properties: {
        keys: { type: 'string' },
        repeat: { type: 'integer', description: 'Repeat the whole sequence N times (max 50).' },
        tabId: { type: 'integer' },
      },
      required: ['keys'],
    },
  },
  {
    name: 'form_input',
    risk: 'action',
    description:
      'Set the value of a form control by ref: text inputs, textareas, selects (option value or visible text), checkboxes/radios (true/false), contenteditable. Fires input/change events (works with React/Vue).',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        value: { description: 'String, number or boolean.', type: ['string', 'number', 'boolean'] },
        tabId: { type: 'integer' },
      },
      required: ['ref', 'value'],
    },
  },
  {
    name: 'scroll',
    risk: 'read',
    description: 'Scroll the page (or the element under the point). Or give "ref" to scroll that element into view.',
    input_schema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', description: 'Wheel ticks, default 5 (~100px each).' },
        coordinate: { type: 'array', items: { type: 'number' } },
        ref: { type: 'string' },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'hover',
    risk: 'read',
    description: 'Move the mouse over an element (ref) or point (coordinate) to reveal menus/tooltips.',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        coordinate: { type: 'array', items: { type: 'number' } },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'navigate',
    risk: 'action',
    description: 'Go to a URL in the tab, or "back", "forward", "reload". Waits for the page to load.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL (https:// added if missing) or back/forward/reload.' },
        tabId: { type: 'integer' },
      },
      required: ['url'],
    },
  },
  {
    name: 'tabs_list',
    risk: 'read',
    description: 'List open tabs (id, title, url) in all normal windows. Marks your working tab (>) and the tab the user is looking at (*).',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'tabs_create',
    risk: 'action',
    description: 'Open a new tab (optionally with a URL) and make it your working tab that later tools use. It opens in the background, in your Omni tab group, so the user is not interrupted.',
    input_schema: {
      type: 'object',
      properties: { url: { type: 'string' } },
    },
  },
  {
    name: 'tabs_switch',
    risk: 'action',
    description: 'Make a tab (by id) your working tab so later tools act on it. Works in the background: the user\'s current tab is not changed.',
    input_schema: {
      type: 'object',
      properties: { tabId: { type: 'integer' } },
      required: ['tabId'],
    },
  },
  {
    name: 'tabs_close',
    risk: 'danger',
    description: 'Close a tab by id.',
    input_schema: {
      type: 'object',
      properties: { tabId: { type: 'integer' } },
      required: ['tabId'],
    },
  },
  {
    name: 'javascript',
    risk: 'danger',
    description:
      'Run JavaScript in the page (main world) and return the value of the last expression (JSON-serialised). Top-level await works. Use for reading data that other tools cannot reach; avoid using it to perform actions.',
    input_schema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        tabId: { type: 'integer' },
      },
      required: ['code'],
    },
  },
  {
    name: 'read_console',
    risk: 'read',
    description:
      'Read console messages and uncaught errors captured from the tab since the agent attached to it. First call starts capturing.',
    input_schema: {
      type: 'object',
      properties: {
        only_errors: { type: 'boolean' },
        pattern: { type: 'string', description: 'Substring filter.' },
        limit: { type: 'integer', description: 'Default 50.' },
        clear: { type: 'boolean', description: 'Clear the buffer after reading.' },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'wait',
    risk: 'read',
    description: 'Wait N seconds (max 30) for the page to settle.',
    input_schema: {
      type: 'object',
      properties: { seconds: { type: 'number' } },
      required: ['seconds'],
    },
  },
];

export const TOOL_RISK = Object.fromEntries(TOOL_DEFS.map((t) => [t.name, t.risk]));
