// Single source of truth for the browser tools.
// Used by the extension (side panel agent + MCP bridge) and by mcp/server.js.
// risk: 'read' (never asks), 'action' (asks in "ask" mode), 'danger' (asks unless "auto").

export const TOOL_DEFS = [
  {
    name: 'read_page',
    risk: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      'Take a screenshot of the visible part of the tab (activates the tab if needed). Clickable elements are outlined in pink and labeled with their ref (e.g. e12): pass that label as "ref" to click/type/hover — refs keep working after scrolling. Image pixel coordinates are what click/hover/scroll accept in "coordinate".',
    input_schema: {
      type: 'object',
      properties: {
        tabId: { type: 'integer' },
        labels: { type: 'boolean', description: 'Draw ref labels on clickable elements (default true). Set false for a clean image.' },
      },
    },
  },
  {
    name: 'click',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      'Click an element. Give either "ref" (preferred: the pink label on a screenshot, or a ref from read_page/find — it keeps working after scrolling) or "coordinate" [x, y] in pixels of your latest screenshot. Uses real (trusted) mouse events. The result says what changed ([PAGE CHANGE]) or warns that nothing did ([NO VISIBLE CHANGE]), and includes a screenshot of the outcome.',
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description:
      'Type text. If "ref" is given the element is focused (clicked) first; set clear=true to replace existing content. Without ref, types into the currently focused element (refused if the user moved the focus since your previous step). Does not press Enter; use the key tool for that.',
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      'Set the value of a form control by ref: text inputs, textareas, selects (option value or visible text), checkboxes/radios (true/false), contenteditable. Fires input/change events (works with React/Vue).',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        value: {
          description: 'String, number or boolean.',
          anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }],
        },
        tabId: { type: 'integer' },
      },
      required: ['ref', 'value'],
    },
  },
  {
    name: 'scroll',
    risk: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'List open tabs (id, group, title, url, pinned/muted/audible) in all normal windows. Marks your working tab (>), your other tabs (+) and the tab the user is looking at (*).',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'tabs_create',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      'Open or reuse a tab for a task (optionally with a URL) and make it your working tab inside a task-specific Chrome tab group. If a tab already exists for that task or URL, it reuses that existing tab instead of opening a duplicate on top of it (unless force_new=true).',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open (https:// added if missing).' },
        task: { type: 'string', description: 'Short task name for the task-specific tab group (e.g. "YouTube", "Flight search").' },
        force_new: { type: 'boolean', description: 'Default false. Set true only if you explicitly need a second tab for the same task/URL.' },
      },
    },
  },
  {
    name: 'tabs_switch',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'Make a tab (by id) your working tab so later tools act on it. Works in the background: the user\'s current tab is not changed.',
    input_schema: {
      type: 'object',
      properties: {
        tabId: { type: 'integer' },
        task: { type: 'string', description: 'Optional task name to bind/label the tab group.' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'tabs_close',
    risk: 'danger',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description: 'Close a tab by id.',
    input_schema: {
      type: 'object',
      properties: { tabId: { type: 'integer' } },
      required: ['tabId'],
    },
  },
  {
    name: 'tab_manage',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Control Chrome tab properties: pin, unpin, mute, unmute, duplicate, reload (with optional bypassCache), move (index/windowId), zoom (zoomFactor 0.25-5.0), or print_pdf (returns PDF base64/size info).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['pin', 'unpin', 'mute', 'unmute', 'duplicate', 'reload', 'move', 'zoom', 'print_pdf'] },
        tabId: { type: 'integer' },
        index: { type: 'integer', description: 'Target tab index for move.' },
        windowId: { type: 'integer', description: 'Target windowId for move.' },
        zoomFactor: { type: 'number', description: 'Zoom factor for zoom (e.g. 1.0, 1.25, 0.8).' },
        bypassCache: { type: 'boolean', description: 'Hard reload bypassing cache.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'tab_groups',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Manage Chrome tab groups: list all groups, create a group, update title/color/collapsed, ungroup tabs, or set_task to name/bind the current task\'s tab group.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'ungroup', 'set_task'] },
        groupId: { type: 'integer' },
        tabIds: { type: 'array', items: { type: 'integer' }, description: 'Tab IDs to group or ungroup.' },
        title: { type: 'string', description: 'Group title or task name.' },
        color: { type: 'string', enum: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] },
        collapsed: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'windows',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: 'Manage Chrome browser windows: list windows, create a new window (normal/incognito), focus, update (state: normal/minimized/maximized/fullscreen, width/height/left/top), or close.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'focus', 'update', 'close'] },
        windowId: { type: 'integer' },
        url: { type: 'string', description: 'Initial URL for create.' },
        incognito: { type: 'boolean', description: 'Open incognito window for create.' },
        state: { type: 'string', enum: ['normal', 'minimized', 'maximized', 'fullscreen'] },
        width: { type: 'integer' },
        height: { type: 'integer' },
        left: { type: 'integer' },
        top: { type: 'integer' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bookmarks',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: 'Use Chrome bookmarks: search, list tree, recent bookmarks, create a bookmark/folder, update title/url, or remove.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'tree', 'recent', 'create', 'update', 'remove'] },
        query: { type: 'string' },
        id: { type: 'string' },
        parentId: { type: 'string' },
        title: { type: 'string' },
        url: { type: 'string' },
        limit: { type: 'integer', description: 'Max items to return (default 30).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'history',
    risk: 'read',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: 'Search Chrome browsing history, list top_sites, or delete_url from history.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'top_sites', 'delete_url'] },
        query: { type: 'string', description: 'Search text (empty string returns most recent).' },
        maxResults: { type: 'integer', description: 'Default 30.' },
        days: { type: 'number', description: 'How many days back to search (default 30).' },
        url: { type: 'string', description: 'URL for delete_url.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'downloads',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Manage Chrome downloads: list recent downloads, download a URL, pause, resume, cancel, open a finished file, or show in folder.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'download', 'pause', 'resume', 'cancel', 'open', 'show'] },
        url: { type: 'string' },
        filename: { type: 'string', description: 'Optional relative filename for download.' },
        downloadId: { type: 'integer' },
        query: { type: 'string' },
        limit: { type: 'integer', description: 'Default 20.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'sessions',
    risk: 'read',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'List recently closed Chrome tabs/windows ("recent") or restore one by sessionId ("restore", or omits sessionId to restore the most recent).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['recent', 'restore'] },
        sessionId: { type: 'string' },
        limit: { type: 'integer', description: 'Default 15.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'cookies',
    risk: 'danger',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: 'Inspect or modify Chrome cookies for a URL/domain: list, get, set, or remove.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'set', 'remove'] },
        url: { type: 'string', description: 'Page URL (defaults to current working tab URL).' },
        domain: { type: 'string' },
        name: { type: 'string' },
        value: { type: 'string' },
        path: { type: 'string' },
        secure: { type: 'boolean' },
        httpOnly: { type: 'boolean' },
        expirationDate: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'drag',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Drag and drop from a source element/coordinate to a target element/coordinate using real mouse events.',
    input_schema: {
      type: 'object',
      properties: {
        from_ref: { type: 'string' },
        from_coordinate: { type: 'array', items: { type: 'number' } },
        to_ref: { type: 'string' },
        to_coordinate: { type: 'array', items: { type: 'number' } },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'dialog',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Accept or dismiss a JavaScript browser dialog (alert, confirm, prompt, beforeunload) on the tab, or check if one is open.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['accept', 'dismiss', 'status'] },
        promptText: { type: 'string', description: 'Text to enter if it is a prompt() dialog.' },
        tabId: { type: 'integer' },
      },
      required: ['action'],
    },
  },
  {
    name: 'dismiss_popups',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'Detect and automatically dismiss blocking popups, modals, newsletter overlays, or cookie consent banners on the page (clicks visible close/accept/reject/skip buttons or presses Escape).',
    input_schema: {
      type: 'object',
      properties: {
        prefer: { type: 'string', enum: ['close', 'accept', 'reject'], description: 'Preference for cookie/consent banners (default "close" — closes popups or rejects/accepts cookie banners).' },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'read_network',
    risk: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'Read network requests and HTTP responses captured from the tab since the agent attached to it. First call starts capturing.',
    input_schema: {
      type: 'object',
      properties: {
        only_errors: { type: 'boolean', description: 'Show only failed or >= 400 status requests.' },
        pattern: { type: 'string', description: 'URL substring filter.' },
        limit: { type: 'integer', description: 'Default 50.' },
        clear: { type: 'boolean', description: 'Clear buffer after reading.' },
        tabId: { type: 'integer' },
      },
    },
  },
  {
    name: 'upload_file',
    risk: 'action',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Upload one or more local files to an <input type="file"> element identified by ref.',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref of the file input.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute local file paths to attach.' },
        tabId: { type: 'integer' },
      },
      required: ['ref', 'files'],
    },
  },
  {
    name: 'notify',
    risk: 'read',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Show a Chrome desktop notification to the user.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['message'],
    },
  },
  {
    name: 'update_user',
    risk: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description:
      'Send a short live progress message to the user while you work (like a chat update): it appears instantly in the Omni side panel and on the working tab. Use it before and after meaningful steps, e.g. "Opening the cart to check the total" or "Found 3 matching flights; the cheapest is 1.240 TL". One or two sentences, in the user\'s language. For multi-step tasks also pass "plan" (the whole checklist with each step\'s status): it is shown in the panel and returned by agent_status, so you can recover where you were. Returns any feedback the user queued.',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'What you are doing now, what you just found, or what you will do next.' },
        plan: {
          type: 'array',
          description: 'Optional full task checklist, e.g. [{"step":"Search flights","status":"done"},{"step":"Compare prices","status":"doing"},{"step":"Report the cheapest","status":"todo"}].',
          items: {
            type: 'object',
            properties: {
              step: { type: 'string' },
              status: { type: 'string', enum: ['done', 'doing', 'todo'] },
            },
            required: ['step'],
          },
        },
        tabId: { type: 'integer', description: 'Tab to show it on (default: your working tab).' },
      },
      required: ['message'],
    },
  },
  {
    name: 'javascript',
    risk: 'danger',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      'Wait for the page. With until_text / until_text_gone / until_url it returns as soon as the condition is true (checked every 0.3s; "seconds" is then the maximum, default 10) and attaches a screenshot; otherwise it simply waits "seconds" (max 30).',
    input_schema: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: 'Seconds to wait, or the maximum wait when a condition is given (max 30).' },
        until_text: { type: 'string', description: 'Return once this text is visible on the page (case-insensitive).' },
        until_text_gone: { type: 'string', description: 'Return once this text is no longer on the page (e.g. "Loading").' },
        until_url: { type: 'string', description: 'Return once the tab URL contains this.' },
        tabId: { type: 'integer' },
      },
    },
  },
];

export const TOOL_RISK = Object.fromEntries(TOOL_DEFS.map((t) => [t.name, t.risk]));
