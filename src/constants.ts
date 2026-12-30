export const COMMON_AI_EXTENSIONS: AIExtension[] = [
  {
    name: 'codeium',
    extensionIds: ['codeium.codeium'],
  },
  {
    name: 'cody',
    extensionIds: ['sourcegraph.cody-ai'],
  },
  {
    name: 'continue',
    extensionIds: ['continue.continue'],
  },
  {
    name: 'factory',
    extensionIds: [],
  },
  {
    name: 'openclaw',
    extensionIds: [],
  },
  {
    name: 'supermaven',
    extensionIds: ['supermaven.supermaven'],
  },
  {
    name: 'tabnine',
    extensionIds: ['tabnine.tabnine-vscode'],
  },
  {
    name: 'vscode-ai-toolkit',
    extensionIds: ['ms-vscode.vscode-ai-toolkit'],
  },
];

export const HACKATIME_CLIENT_ID = 'd6TwlKUqYWgJSDzROv9v45eFArFhnNmuWVtlTHO5z3s';
export const HACKATIME_OAUTH_BASE_URL = 'https://hackatime.hackclub.com';
export const CLI_BETA_CHANNEL_URL = 'https://hackclub.slack.com/archives/C0CT7UPPJ4V';
export const CLI_BETA_NOTICE =
  "You're in the hackatime-cli beta. It should make your time tracking more accurate and reliable. Please report any issues in #hackatime-cli on Slack.";
// must match the redirect uri registered for the client id above
export const OAUTH_CALLBACK_PORT = 54321;
// how long the login callback server waits for the browser before giving up
export const OAUTH_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export const COMMAND_LOGIN = 'hackatime.login';
export const COMMAND_API_KEY = 'hackatime.apikey';
export const COMMAND_API_URL = 'hackatime.apiurl';
export const COMMAND_CONFIG_FILE = 'hackatime.config_file';
export const COMMAND_DASHBOARD = 'hackatime.dashboard';
export const COMMAND_DEBUG = 'hackatime.debug';
export const COMMAND_DISABLE = 'hackatime.disable';
export const COMMAND_TOGGLE_UNKNOWN_PROJECT_ALERTS = 'hackatime.toggle_unknown_project_alerts';
export const COMMAND_LOG_FILE = 'hackatime.log_file';
export const COMMAND_COPY_DEBUG_INFO = 'hackatime.copy_debug_info';
export const COMMAND_PROXY = 'hackatime.proxy';
export const COMMAND_STATUS_BAR_CODING_ACTIVITY = 'hackatime.status_bar_coding_activity';
export const COMMAND_STATUS_BAR_ENABLED = 'hackatime.status_bar_enabled';
export const COMMAND_AI_TRANSCRIPT_SYNC = 'hackatime.ai_transcript_sync';
export enum LogLevel {
  DEBUG = 0,
  INFO,
  WARN,
  ERROR,
}

export const TIME_BETWEEN_HEARTBEATS_MS = 120000;
export const SEND_BUFFER_SECONDS = 30;
export const AI_RECENT_PASTES_TIME_MS = 500;
export const SYNC_AI_HEARTBEATS_DEBOUNCE_SECONDS = 120;
export const CLI_PROBE_TIMEOUT_MS = 5000;

export interface Heartbeat {
  time: number;
  entity: string;
  entity_type?: 'file' | 'app' | 'domain';
  local_file?: string;
  is_write: boolean;
  lineno?: number;
  cursorpos?: number;
  lines_in_file?: number;
  alternate_project?: string;
  project_folder?: string;
  project_root_count?: number;
  language?: string;
  category?: 'debugging' | 'ai coding' | 'building' | 'code reviewing';
  ai_line_changes?: number;
  human_line_changes?: number;
  agent?: string;
  plugin?: string;
  is_unsaved_entity?: boolean;
}

export interface WebHeartbeat {
  time: number;
  entity: string;
  type?: 'file' | 'app' | 'domain';
  is_write: boolean;
  lineno?: number;
  cursorpos?: number;
  lines?: number;
  project?: string;
  project_root_count?: number;
  language?: string;
  category?: 'debugging' | 'ai coding' | 'building' | 'code reviewing';
  ai_line_changes?: number;
  human_line_changes?: number;
}

export interface AIExtension {
  name:
    | 'claude'
    | 'codeium'
    | 'codex'
    | 'cody'
    | 'continue'
    | 'copilot'
    | 'cursor'
    | 'factory'
    | 'gemini'
    | 'openclaw'
    | 'opencode'
    | 'qoder'
    | 'supermaven'
    | 'tabnine'
    | 'vscode-ai-toolkit';
  extensionIds: string[];
}

// extensions shared by several languages, which the cli tells apart by the file's content
export const AMBIGUOUS_EXTENSIONS = ['.fs', '.gd', '.h', '.m', '.pl', '.v'];

export const ALLOWED_SCHEMES = [
  'file',
  'vscode-chat-code-block',
  'openai-codex',
  'vscode-remote',
  'vscode-vfs',
  'vsls',
  'vsls-scc',
];
