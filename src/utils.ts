import * as vscode from 'vscode';
import { COMMON_AI_EXTENSIONS, TIME_BETWEEN_HEARTBEATS_MS, HACKATIME_CLIENT_ID } from './constants';

export class Utils {
  private static appNames: { [key: string]: string } = {
    'Arduino IDE': 'arduino',
    'Azure Data Studio': 'azdata',
    Cursor: 'cursor',
    Kiro: 'kiro',
    Onivim: 'onivim',
    'Onivim 2': 'onivim',
    Qoder: 'qoder',
    'SQL Operations Studio': 'sqlops',
    Trae: 'trae',
    Windsurf: 'windsurf',
  };

  private static editorNameFromHint(hint?: string): string | undefined {
    const normalized = hint?.replace(/\s/g, '').toLowerCase();
    if (!normalized) return undefined;

    for (const editor of Object.keys(this.appNames)) {
      const editorKey = editor.replace(/\s/g, '').toLowerCase();
      if (normalized.includes(editorKey)) return this.appNames[editor];
    }
  }

  public static quote(str: string): string {
    if (str.includes(' ')) return `"${str.replace(/"/g, '\\"')}"`;
    return str;
  }

  public static apiKeyInvalid(key?: string): string {
    const err = 'Invalid api key... check https://hackatime.hackclub.com/api-key for your key';
    if (!key) return err;
    const re = new RegExp(
      '^(waka_)?[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$',
      'i',
    );
    if (!re.test(key)) return err;
    return '';
  }

  public static validateApiUrl(url: string): string {
    if (!url) return '';
    if (url.startsWith('http://') || url.startsWith('https://')) return url.trim();
    return '';
  }

  public static validateProxy(proxy: string): string {
    if (!proxy) return '';
    let re;
    if (proxy.indexOf('\\') === -1) {
      re = new RegExp('^((https?|socks5)://)?([^:@]+(:([^:@])+)?@)?[\\w\\.-]+(:\\d+)?$', 'i');
    } else {
      re = new RegExp('^.*\\\\.+$', 'i');
    }
    if (!re.test(proxy)) {
      const ipv6 = new RegExp(
        '^((https?|socks5)://)?([^:@]+(:([^:@])+)?@)?(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]).){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]).){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))(:\\d+)?$',
        'i',
      );
      if (!ipv6.test(proxy)) {
        return 'Invalid proxy. Valid formats are https://user:pass@host:port or socks5://user:pass@host:port or domain\\user:pass';
      }
    }
    return '';
  }

  public static formatDate(date: Date): String {
    let months = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
    let ampm = 'AM';
    let hour = date.getHours();
    if (hour > 11) {
      ampm = 'PM';
      hour = hour - 12;
    }
    if (hour == 0) {
      hour = 12;
    }
    let minute = date.getMinutes();
    return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()} ${hour}:${
      minute < 10 ? `0${minute}` : minute
    } ${ampm}`;
  }

  public static obfuscateKey(key: string): string {
    let newKey = '';
    if (key) {
      newKey = key;
      if (key.length > 4)
        newKey = 'XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXX' + key.substring(key.length - 4);
    }
    return newKey;
  }

  public static escapeHtml(s: string): string {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  public static wrapArg(arg: string): string {
    if (arg.indexOf(' ') > -1) return '"' + arg.replace(/"/g, '\\"') + '"';
    return arg;
  }

  public static formatArguments(binary: string, args: string[]): string {
    let clone = args.slice(0);
    clone.unshift(this.wrapArg(binary));
    let newCmds: string[] = [];
    let lastCmd = '';
    for (let i = 0; i < clone.length; i++) {
      if (lastCmd == '--key') newCmds.push(this.wrapArg(this.obfuscateKey(clone[i])));
      else newCmds.push(this.wrapArg(clone[i]));
      lastCmd = clone[i];
    }
    return newCmds.join(' ');
  }

  public static isRemoteUri(uri: vscode.Uri): boolean {
    if (!uri) return false;
    return uri.scheme === 'vscode-remote';
  }

  public static isLiveShareUri(uri: vscode.Uri): boolean {
    return uri.scheme === 'vsls' || uri.scheme === 'vsls-scc';
  }

  // remote repositories (github and azure repos) open files straight from the host,
  // with nothing on this machine's disk.
  public static isVirtualFsUri(uri: vscode.Uri): boolean {
    return uri.scheme === 'vscode-vfs';
  }

  public static apiUrlToDashboardUrl(url: string): string {
    url = url
      .replace('://api.', '://')
      .replace('/api/v1', '')
      .replace(/^api\./, '')
      .replace('/api', '');
    return url;
  }

  public static enoughTimePassed(lastHeartbeat: number, now: number): boolean {
    return lastHeartbeat + TIME_BETWEEN_HEARTBEATS_MS < now;
  }

  public static isPullRequest(uri: vscode.Uri): boolean {
    if (!uri) return false;
    return uri.scheme === 'pr';
  }

  public static isCodexCodeReview(e: vscode.TabChangeEvent): boolean {
    const isCodexDiff = (tab: vscode.Tab): boolean => {
      if (!tab.isActive) return false;
      const viewType = (tab.input as { viewType?: string } | undefined)?.viewType;
      if (!viewType?.includes('chatgpt')) return false;
      return tab.label.toLowerCase().includes('codex diff');
    };
    return [...e.opened, ...e.changed].some(isCodexDiff);
  }

  public static isAIChatSidebar(uri: vscode.Uri | undefined): boolean {
    // first check if the active tab is the Claude Code sidebar
    const activeTab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
    const viewType = (activeTab?.input as { viewType?: string } | undefined)?.viewType;
    if (viewType?.includes('claude') && activeTab?.label.toLowerCase().includes('claude')) {
      return true;
    }

    // second, check if the active uri has an AI sidebar scheme
    if (!uri) return false;
    if (uri.fsPath.endsWith('.log')) return false;
    if (uri.scheme === 'vscode-chat-code-block') return true;
    if (uri.scheme === 'openai-codex') return true;
    return false;
  }

  public static isPossibleAICodeInsert(e: vscode.TextDocumentChangeEvent): boolean {
    if (e.document.fileName.endsWith('.log')) return false;
    if (e.contentChanges.length !== 1) return false;

    const text = e.contentChanges?.[0].text.trim();
    if (text.length <= 2) return false;

    // inserted text must be 2+ lines or single line 50+ chars long to qualify as AI
    return (text.match(/[\n\r]/g) || []).length > 2 || text.length > 50;
  }

  public static getFocusedFile(document?: vscode.TextDocument): string | undefined {
    const doc = document ?? vscode.window.activeTextEditor?.document;
    if (doc) {
      const file = doc.fileName;
      if (Utils.isLiveShareUri(doc.uri)) {
        // the cli resolves unrecognised uri schemes relative to its working directory.
        // an absolute virtual path keeps both the file identity and project independent of it.
        return vscode.Uri.joinPath(
          vscode.Uri.file('/__liveshare__'),
          doc.uri.authority,
          doc.uri.path,
        ).fsPath;
      }
      if (Utils.isRemoteUri(doc.uri)) {
        return `${doc.uri.authority}${doc.uri.path}`.replace('ssh-remote+', 'ssh://');
        // TODO: how to support 'dev-container', 'attached-container', 'wsl', and 'codespaces' schemes?
      }
      return file;
    }
  }

  public static isPossibleHumanCodeInsert(e: vscode.TextDocumentChangeEvent): boolean {
    if (e.contentChanges.length !== 1) return false;
    if (
      e.contentChanges?.[0].text.trim().length === 1 &&
      e.contentChanges?.[0].text !== '\n' &&
      e.contentChanges?.[0].text !== '\r'
    )
      return true;
    if (e.contentChanges?.[0].text.length === 0) return true;
    return false;
  }

  public static getEditorName(env: typeof vscode.env = vscode.env): string {
    const editor = this.editorNameFromHint(env.uriScheme) || this.editorNameFromHint(env.appRoot);
    if (editor) return editor;

    if (this.appNames[env.appName]) return this.appNames[env.appName];

    if (env.appName.toLowerCase().includes('visual')) {
      return 'vscode';
    } else {
      return env.appName.replace(/\s/g, '').toLowerCase();
    }
  }

  public static hasAIExtensions(): boolean {
    return COMMON_AI_EXTENSIONS.some((assistant) => {
      return assistant.extensionIds.some((id) => {
        const extension = vscode.extensions.getExtension(id);
        return extension && extension.isActive;
      });
    });
  }

  public static buildUserAgentString(
    editorName: string,
    extensionVersion: string,
    aiName: string | undefined = undefined,
  ): string {
    const ai = aiName ? ` ${aiName}` : '';
    return editorName + '/' + vscode.version + ai + ' vscode-hackatime/' + extensionVersion;
  }

  public static withinSeconds(
    relativeTo: number,
    compareTo: number,
    withinSeconds: number,
  ): boolean {
    return Math.abs(relativeTo - compareTo) <= withinSeconds;
  }

  public static async exchangeCodeForToken(
    apiUrl: string,
    authCode: string,
    redirectUri: string,
    codeVerifier?: string,
    clientId: string = HACKATIME_CLIENT_ID,
  ): Promise<string> {
    const tokenParams = new URLSearchParams();
    tokenParams.append('client_id', clientId);
    tokenParams.append('code', authCode);
    tokenParams.append('grant_type', 'authorization_code');
    tokenParams.append('redirect_uri', redirectUri);
    if (codeVerifier) tokenParams.append('code_verifier', codeVerifier);

    const tokenResponse = await fetch(`${apiUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams.toString(),
    });

    if (!tokenResponse.ok) {
      const error = await tokenResponse.text();
      throw new Error(`Token exchange failed: ${tokenResponse.status} ${error}`);
    }

    const tokenData = (await tokenResponse.json()) as { access_token?: string };
    if (!tokenData.access_token) throw new Error('No access token in response');
    return tokenData.access_token;
  }

  public static async fetchApiKeyWithToken(apiUrl: string, token: string): Promise<string> {
    const apiKeyResponse = await fetch(`${apiUrl}/api/v1/authenticated/api_keys`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

    if (!apiKeyResponse.ok) {
      const error = await apiKeyResponse.text();
      throw new Error(`Failed to fetch API key: ${apiKeyResponse.status} ${error}`);
    }

    const apiKeyData = (await apiKeyResponse.json()) as { token?: string };
    if (!apiKeyData.token) throw new Error('No API key in response');
    return apiKeyData.token;
  }
}
