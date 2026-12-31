// import * as azdata from 'azdata';
import * as child_process from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { extensionId as liveShareExtensionId, getApi, LiveShare, Role } from 'vsls/vscode.js';

import {
  HACKATIME_CLIENT_ID,
  HACKATIME_OAUTH_BASE_URL,
  AI_RECENT_PASTES_TIME_MS,
  ALLOWED_SCHEMES,
  AMBIGUOUS_EXTENSIONS,
  CLI_BETA_CHANNEL_URL,
  CLI_BETA_NOTICE,
  CLI_PROBE_TIMEOUT_MS,
  COMMAND_DASHBOARD,
  Heartbeat,
  LogLevel,
  OAUTH_CALLBACK_PORT,
  OAUTH_IDLE_TIMEOUT_MS,
  SEND_BUFFER_SECONDS,
  SYNC_AI_HEARTBEATS_DEBOUNCE_SECONDS,
} from './constants';
import { FileSelectionMap, HumanTypingMap, LineCounts, LinesInFiles } from './types';
import { Utils } from './utils';
import { Options, Setting } from './options';

import { CliFlavor, cliName, setCliFlavor } from './cli-location';
import {
  CliChoice,
  fetchRolloutPercent,
  pickCliFlavor,
  rolloutBucket,
  validPercent,
} from './cli-rollout';
import { Dependencies } from './dependencies';
import { Desktop } from './desktop';
import {
  AI_HEARTBEAT_SOURCE,
  EDIT_HISTORY_FOLDER,
  EditCounter,
  EditHistory,
  HEARTBEAT_SOURCE,
  localHistoryHome,
  MAX_SNAPSHOT_BYTES,
  RECEIPT_INTERVAL_MS,
  requestReceipt,
  SAVE_SOURCE,
} from './edit-history';
import { findGitRoot, isTooBroadGitRoot } from './git-root';
import { Logger } from './logger';
import { discardOfflineQueue, getOfflineCount, getOfflineTimes } from './offline-queue';
import { authorizeUrl, newOAuthAttempt, OAuthAttempt, stateMatches } from './oauth';
import {
  LOGIN_REMINDER,
  NOT_LOGGED_IN_TEXT,
  NOT_LOGGED_IN_TOOLTIP,
  askAboutSavedActivity,
} from './saved-activity';

export class Hackatime {
  private static readonly MAX_PROJECT_SEARCH_DEPTH = 500;

  private editorName: string;
  private extension: any;
  private statusBar?: vscode.StatusBarItem = undefined;
  private statusBarTeamYou?: vscode.StatusBarItem = undefined;
  private statusBarTeamOther?: vscode.StatusBarItem = undefined;
  private disposable: vscode.Disposable;
  private lastFile: string;
  private lastHeartbeat: number = 0;
  private cliChoice?: CliChoice;
  private lastDebug: boolean = false;
  private lastCompile: boolean = false;
  private lastAICodeGenerating: boolean = false;
  private lastCodeReviewing: boolean = false;
  private dedupe: FileSelectionMap = {};
  private debounceId: any = null;
  private debounceMs = 50;
  private AIDebounceId: any = null;
  private AIdebounceMs = 1000;
  private AIdebounceCount = 0;
  private AIrecentPastes: number[] = [];
  private dependencies: Dependencies;
  private options: Options;
  private logger: Logger;
  private fetchTodayInterval: number = 60000;
  private lastFetchToday: number = 0;
  private showStatusBar: boolean;
  private showCodingActivity: boolean;
  private showStatusBarTeam: boolean;
  private hasTeamFeatures: boolean;
  private disabled: boolean = true;
  private extensionPath: string;
  private isCompiling: boolean = false;
  private isDebugging: boolean = false;
  private isAICodeGenerating: boolean = false;
  private hasAICapabilities: boolean = false;
  private currentlyFocusedFile: string;
  private teamDevsForFileCache = {};
  private resourcesLocation: string;
  private lastApiKeyPrompted: number = 0;
  private isMetricsEnabled: boolean = false;
  private heartbeats: Heartbeat[] = [];
  private lastSent: number = 0;
  private linesInFiles: LinesInFiles = {};
  private lineChanges: LineCounts = { ai: {}, human: {} };
  private syncAIHeartbeatsDebounce?: NodeJS.Timeout = undefined;
  private filesWithHumanTyping: HumanTypingMap = {};
  private httpServer: http.Server | null = null;
  private liveShare?: LiveShare;
  private eventListenerVersion = 0;

  private pendingGitRepoPrompt?: string = undefined;
  private editHistory?: EditHistory;
  private editCounter = new EditCounter();
  private receiptTimer?: NodeJS.Timeout;

  constructor(private readonly context: vscode.ExtensionContext, logger: Logger) {
    this.extensionPath = context.extensionPath;
    this.logger = logger;
    this.setResourcesLocation();
    this.options = new Options(logger, this.resourcesLocation);
    if (context.globalStorageUri?.scheme === 'file') {
      this.editHistory = new EditHistory(
        path.join(localHistoryHome(context.globalStorageUri.fsPath), EDIT_HISTORY_FOLDER),
      );
    }
  }

  public initialize(): void {
    this.pruneEditHistory();
    if (this.editHistory) {
      this.receiptTimer = setInterval(() => this.sendEditHistoryReceipt(), RECEIPT_INTERVAL_MS);
    }
    this.resolveCliFlavor(() => this.initializeWithCli());
  }

  private pruneEditHistory(): void {
    const key = 'hackatime.editHistoryPrunedAt';
    const last = this.context.globalState?.get<number>(key) ?? 0;
    if (!this.editHistory || Date.now() - last < 24 * 60 * 60 * 1000) return;
    this.context.globalState?.update(key, Date.now());
    this.editHistory
      .prune(Date.now(), (e) => this.logger.debugException(e))
      .catch((e) => this.logger.debugException(e));
  }

  private async sendEditHistoryReceipt(timeoutMs?: number): Promise<void> {
    if (!this.editHistory) return;
    try {
      const apiUrl = await this.options.getApiUrl();
      if (new URL(apiUrl).origin !== HACKATIME_OAUTH_BASE_URL) return;
      const apiKey = await this.options.getApiKey();
      if (Utils.apiKeyInvalid(apiKey)) return;
      await this.editHistory.sendReceipt((root, install) =>
        requestReceipt(apiKey, root, install, undefined, timeoutMs),
      );
    } catch (e) {
      this.logger.debugException(e);
    }
  }

  private snapshotDocument(doc: vscode.TextDocument, source: string, focused?: boolean): void {
    if (!this.editHistory || doc.isUntitled) return;
    const key = doc.uri.toString();
    const activity = this.editCounter.take(key);
    if (doc.uri.scheme !== 'file' && !Utils.isRemoteUri(doc.uri)) return;
    if (this.requiresLocalActivity(doc)) return;
    const end = doc.lineAt(doc.lineCount - 1).range.end;
    if (doc.offsetAt(end) > MAX_SNAPSHOT_BYTES) return;
    this.pruneEditHistory();
    this.editHistory
      .snapshot(key, path.posix.extname(doc.uri.path), doc.getText(), source, {
        ...activity,
        ...(focused === undefined ? {} : { focused }),
      })
      .catch((e) => this.logger.debugException(e));
  }

  // which cli this window uses, picked once per start so it never changes mid session. a
  // known rollout percent is used right away and refreshed for the next start; on the very
  // first start the percent is fetched first.
  private resolveCliFlavor(callback: () => void): void {
    const setting = vscode.workspace.getConfiguration().get<string>('hackatime.cli');
    const bucket = rolloutBucket(vscode.env.machineId);
    const apply = (percent: number | undefined) => {
      this.cliChoice = pickCliFlavor(setting, percent, bucket);
      setCliFlavor(this.cliChoice.flavor);
      callback();
    };
    if (setting === 'hackatime' || setting === 'wakatime') {
      apply(undefined);
      return;
    }
    this.options.getSetting('internal', 'cli_rollout_percent', true, (stored: Setting) => {
      const known = validPercent(stored.value);
      const refresh = this.refreshRolloutPercent();
      if (known !== undefined) {
        apply(known);
      } else {
        const giveUp = new Promise<undefined>((resolve) => setTimeout(resolve, 2000));
        Promise.race([refresh, giveUp]).then(apply);
      }
    });
  }

  private async refreshRolloutPercent(): Promise<number | undefined> {
    const setting = (key: string) =>
      new Promise<string>((resolve) =>
        this.options.getSetting('settings', key, false, (s: Setting) => resolve(s.value)),
      );
    try {
      const proxy = await setting('proxy');
      const noSSLVerify = await setting('no_ssl_verify');
      const percent = await fetchRolloutPercent({
        proxy: proxy || undefined,
        strictSSL: noSSLVerify !== 'true',
      });
      this.options.setSetting('internal', 'cli_rollout_percent', String(percent), true);
      return percent;
    } catch (e) {
      this.logger.debug(`Could not fetch the cli rollout percent: ${e}`);
      return undefined;
    }
  }

  private useCliFlavor(flavor: CliFlavor): void {
    if (this.cliChoice && this.cliChoice.flavor !== flavor) {
      this.cliChoice = { ...this.cliChoice, flavor, reason: `${this.cliChoice.reason}, fell back` };
    }
    setCliFlavor(flavor);
    this.logger.debug(`Using ${cliName(flavor)} (${this.cliChoice?.reason ?? 'default'})`);
    const choice = this.cliChoice;
    if (flavor === 'hackatime' && choice?.percent !== undefined && choice.bucket < choice.percent) {
      this.showCliBetaNotice();
    }
  }

  // once per install, for people the rollout moved to hackatime-cli
  private showCliBetaNotice(): void {
    this.options.getSetting('internal', 'cli_beta_notice_shown', true, async (shown: Setting) => {
      if (shown.value === 'true') return;
      this.options.setSetting('internal', 'cli_beta_notice_shown', 'true', true);
      const choice = await vscode.window.showInformationMessage(
        CLI_BETA_NOTICE,
        'Open #hackatime-cli',
      );
      if (choice === 'Open #hackatime-cli') {
        vscode.env.openExternal(vscode.Uri.parse(CLI_BETA_CHANNEL_URL));
      }
    });
  }

  private initializeWithCli(): void {
    this.options.getSetting('settings', 'debug', false, (setting: Setting) => {
      if (setting.value === 'true') {
        this.logger.setLevel(LogLevel.DEBUG);
      }
      this.options.getSetting('settings', 'metrics', false, (metrics: Setting) => {
        if (metrics.value === 'true') {
          this.isMetricsEnabled = true;
        }

        this.dependencies = new Dependencies(this.options, this.logger, this.resourcesLocation);

        this.extension = this.context.extension.packageJSON;
        this.editorName = Utils.getEditorName();

        this.hasAICapabilities = Utils.hasAIExtensions();

        this.options.getSetting('settings', 'disabled', false, (disabled: Setting) => {
          this.disabled = disabled.value === 'true';
          if (this.disabled) {
            this.dispose();
            return;
          }

          this.initializeDependencies();
        });
      });
    });
  }

  public dispose(): Promise<void> {
    clearInterval(this.receiptTimer);
    this.eventListenerVersion++;
    if (this.syncAIHeartbeatsDebounce) {
      clearTimeout(this.syncAIHeartbeatsDebounce);
      this.syncAIHeartbeatsDebounce = undefined;
    }
    this.closeCallbackServer();
    this.sendHeartbeats();
    this.statusBar?.dispose();
    this.statusBarTeamYou?.dispose();
    this.statusBarTeamOther?.dispose();
    this.disposable?.dispose();
    return this.sendEditHistoryReceipt(3000);
  }

  private setResourcesLocation() {
    const home = Desktop.getHomeDirectory();
    const folder = path.join(home, '.wakatime');

    try {
      fs.mkdirSync(folder, { recursive: true });
      this.resourcesLocation = folder;
    } catch (e) {
      this.resourcesLocation = this.extensionPath;
    }
  }

  public initializeDependencies(): void {
    this.logger.debug(`Initializing Hackatime v${this.extension.version}`);

    const align = this.options.getStatusBarAlignment();
    const priority = this.options.getStatusBarPriority();

    this.statusBar = vscode.window.createStatusBarItem(
      'com.hackatime.statusbar',
      align,
      priority + 2,
    );
    this.statusBar.name = 'Hackatime';
    this.statusBar.command = COMMAND_DASHBOARD;

    this.statusBarTeamYou = vscode.window.createStatusBarItem(
      'com.hackatime.teamyou',
      align,
      priority + 1,
    );
    this.statusBarTeamYou.name = 'Hackatime Top dev';

    this.statusBarTeamOther = vscode.window.createStatusBarItem(
      'com.hackatime.teamother',
      align,
      priority,
    );
    this.statusBarTeamOther.name = 'Hackatime Team Total';

    this.options.getSetting('settings', 'status_bar_team', false, (statusBarTeam: Setting) => {
      this.showStatusBarTeam = statusBarTeam.value !== 'false';
      this.options.getSetting(
        'settings',
        'status_bar_enabled',
        false,
        (statusBarEnabled: Setting) => {
          this.showStatusBar = statusBarEnabled.value !== 'false';
          this.setStatusBarVisibility(this.showStatusBar);
          this.updateStatusBarText('Hackatime Initializing...');

          this.checkApiKey();
          this.checkUnauthorizedSettings().catch((e) => this.logger.warnException(e));
          this.maybeWarnAboutWakatimeExtension();

          this.setupEventListeners();

          this.options.getSetting(
            'settings',
            'status_bar_coding_activity',
            false,
            (showCodingActivity: Setting) => {
              this.showCodingActivity = showCodingActivity.value !== 'false';

              this.dependencies.checkAndInstallCli((flavor) => {
                this.useCliFlavor(flavor);
                this.forgetCliFlagSupport();
                this.logger.debug('Hackatime initialized');
                // don't overwrite the "not logged in" status checkApiKey just set
                this.options.hasApiKey((hasApiKey) => {
                  if (hasApiKey) {
                    this.updateStatusBarText();
                    this.updateStatusBarTooltip('Hackatime: Initialized');
                  } else {
                    this.updateStatusBarText(NOT_LOGGED_IN_TEXT);
                    this.updateStatusBarTooltip(NOT_LOGGED_IN_TOOLTIP);
                  }
                  this.getCodingActivity();
                });
              });
            },
          );
        },
      );
    });
  }

  private updateStatusBarText(text?: string): void {
    if (!this.statusBar) return;
    if (!text) {
      this.statusBar.text = '$(clockface)';
    } else {
      this.statusBar.text = '$(clockface) ' + text;
    }
  }

  private updateStatusBarTooltip(tooltipText: string): void {
    if (!this.statusBar) return;
    this.statusBar.tooltip = tooltipText;
  }

  private statusBarShowingError(): boolean {
    if (!this.statusBar) return false;
    return this.statusBar.text.indexOf('Error') != -1;
  }

  private updateTeamStatusBarTextForCurrentUser(text?: string): void {
    if (!this.statusBarTeamYou) return;
    if (!text) {
      this.statusBarTeamYou.text = '';
    } else {
      this.statusBarTeamYou.text = text;
    }
  }

  private updateStatusBarTooltipForCurrentUser(tooltipText: string): void {
    if (!this.statusBarTeamYou) return;
    this.statusBarTeamYou.tooltip = tooltipText;
  }

  private updateTeamStatusBarTextForOther(text?: string): void {
    if (!this.statusBarTeamOther) return;
    if (!text) {
      this.statusBarTeamOther.text = '';
    } else {
      this.statusBarTeamOther.text = text;
      this.statusBarTeamOther.tooltip = 'Developer with the most time spent in this file';
    }
  }

  private updateStatusBarTooltipForOther(tooltipText: string): void {
    if (!this.statusBarTeamOther) return;
    this.statusBarTeamOther.tooltip = tooltipText;
  }

  public async loginWithHackatime(): Promise<void> {
    if (vscode.env.remoteName || process.env.CODESPACES === 'true') {
      console.debug(`OAuth flow is not supported in remote environments. Prompting for API key instead.`);
      this.promptForApiKey();
      return;
    }

    const choice = await vscode.window.showInformationMessage(
      'Hackatime needs to open your browser to sign in. Continue?',
      { modal: true },
      'Open Browser',
      'Enter API Key Manually',
    );

    if (choice === 'Enter API Key Manually') {
      this.promptForApiKey();
      return;
    }

    if (choice !== 'Open Browser') {
      this.logger.debug('User cancelled Hackatime OAuth flow');
      return;
    }

    this.logger.debug('Starting Hackatime OAuth flow');

    // a fresh attempt every time: a callback from an older tab no longer matches
    const attempt = newOAuthAttempt();
    this.oauthAttempt = attempt;
    if (!(await this.startCallbackServer())) return;

    const authUrl = authorizeUrl(
      HACKATIME_OAUTH_BASE_URL,
      HACKATIME_CLIENT_ID,
      this.oauthRedirectUri(),
      attempt,
    );
    this.openBrowser(authUrl);
  }

  private oauthAttempt?: OAuthAttempt;
  private oauthIdleTimer?: NodeJS.Timeout;
  private oauthPort?: number;
  private oauthIdleTimeoutMs?: number;

  private oauthRedirectUri(): string {
    return `http://localhost:${this.oauthPort ?? OAUTH_CALLBACK_PORT}/callback`;
  }

  private openBrowser(url: string): void {
    vscode.env.openExternal(vscode.Uri.parse(url));
  }

  // listens for the browser coming back from Hackatime. resolves false if the port can't
  // be used. if this window is already listening (an earlier login tab was closed), the
  // same server is reused and only the attempt changes, instead of failing on the port.
  private startCallbackServer(): Promise<boolean> {
    this.resetOAuthIdleTimer();
    if (this.httpServer?.listening) return Promise.resolve(true);

    const port = this.oauthPort ?? OAUTH_CALLBACK_PORT;
    const server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
      const page = (status: number, html: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=UTF-8' });
        res.end(html);
      };

      const url = new URL(req.url || '/', `http://localhost:${port}`);
      if (url.pathname !== '/callback') return page(404, 'Not found');

      // only the attempt this window started may finish a login. anything else (an old
      // tab, or another page trying to log this window into a different account) is
      // turned away without ending the attempt that's still waiting.
      const attempt = this.oauthAttempt;
      if (!attempt || !stateMatches(attempt.state, url.searchParams.get('state'))) {
        this.logger.warn('Ignored an OAuth callback that was not from this login attempt');
        return page(
          400,
          '<h1>Authorization Failed</h1><p>This login link is out of date or was not started by your editor. Run "Hackatime: Login" again.</p>',
        );
      }

      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');

      if (error) {
        this.logger.error(`OAuth error: ${error}`);
        // the error comes straight from the query string, so escape it before echoing it back
        page(400, `<h1>Authorization Failed</h1><p>Error: ${Utils.escapeHtml(error)}</p>`);
        this.closeCallbackServer();
        return;
      }

      if (!code) {
        return page(400, '<h1>Authorization Failed</h1><p>No authorization code received</p>');
      }

      page(200, '<h1>✓ Authorization successful!</h1><p>You can now close this page...</p>');
      this.logger.debug('Received authorization code');
      this.closeCallbackServer();
      this.exchangeCodeForApiKey(code, attempt.codeVerifier);
    });
    this.httpServer = server;

    return new Promise((resolve) => {
      server.on('error', (err) => {
        this.logger.error(`OAuth server error: ${err}`);
        vscode.window.showErrorMessage('Failed to start OAuth callback server');
        if (this.httpServer === server) this.closeCallbackServer();
        resolve(false);
      });
      server.listen(port, () => {
        this.logger.debug(`OAuth callback server listening on port ${port}`);
        resolve(true);
      });
    });
  }

  // gives up on a login nobody finished, so the port is free again
  private resetOAuthIdleTimer(): void {
    if (this.oauthIdleTimer) clearTimeout(this.oauthIdleTimer);
    this.oauthIdleTimer = setTimeout(() => {
      this.logger.debug('Login was not finished in time, closing the OAuth callback server');
      this.closeCallbackServer();
    }, this.oauthIdleTimeoutMs ?? OAUTH_IDLE_TIMEOUT_MS);
    this.oauthIdleTimer.unref?.();
  }

  private closeCallbackServer(): void {
    if (this.oauthIdleTimer) clearTimeout(this.oauthIdleTimer);
    this.oauthIdleTimer = undefined;
    this.oauthAttempt = undefined;
    this.httpServer?.close();
    this.httpServer = null;
  }

  private async exchangeCodeForApiKey(authCode: string, codeVerifier: string): Promise<void> {
    try {
      const apiUrl = HACKATIME_OAUTH_BASE_URL;
      const redirectUri = this.oauthRedirectUri();

      this.logger.debug('Exchanging authorization code for access token');
      const token = await Utils.exchangeCodeForToken(apiUrl, authCode, redirectUri, codeVerifier);

      this.logger.debug('Fetching API key using access token');
      const apiKey = await Utils.fetchApiKeyWithToken(apiUrl, token);

      this.logger.debug('Successfully obtained API key from OAuth');
      if (!(await this.confirmSavedActivityBeforeLogin())) return;
      const settings = [
        { key: 'api_url', value: apiUrl + '/api/hackatime/v1' },
        { key: 'api_key', value: apiKey },
        { key: 'heartbeat_rate_limit_seconds', value: '30' },
        { key: 'exclude_unknown_project', value: 'true' },
      ] as Setting[];
      this.options.setSettings('settings', settings, false);
      vscode.window.showInformationMessage('Successfully logged in to Hackatime!');
      this.updateStatusBarText('Hackatime: Logged in!');
    } catch (error) {
      this.logger.error(`OAuth login failed: ${error}`);
      vscode.window.showErrorMessage(
        `Failed to complete login: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  public async promptForApiKey(hidden: boolean = true): Promise<void> {
    const apiKeyUrl = 'https://hackatime.hackclub.com/api-key';
    const choice = await vscode.window.showInformationMessage(
      'You need a Hackatime API key to continue. Open the setup page in your browser to get one?',
      { modal: true },
      'Get API Key',
      'I Have My API Key',
    );

    if (choice === undefined) {
      this.updateStatusBarText('Hackatime api key not provided');
      this.updateStatusBarTooltip('Hackatime api key not provided');
      return;
    }

    if (choice === 'Get API Key') {
      await vscode.env.openExternal(vscode.Uri.parse(apiKeyUrl));
    }

    let defaultVal = await this.options.getApiKey();
    if (Utils.apiKeyInvalid(defaultVal ?? undefined)) defaultVal = '';
    const promptOptions = {
      prompt: 'Hackatime Api Key',
      placeHolder: `Enter your api key from ${apiKeyUrl}`,
      value: defaultVal!,
      ignoreFocusOut: true,
      password: hidden,
      validateInput: Utils.apiKeyInvalid.bind(this),
    };
    vscode.window.showInputBox(promptOptions).then(async (val) => {
      if (val != undefined) {
        const invalid = Utils.apiKeyInvalid(val);
        if (!invalid) {
          if (!(await this.confirmSavedActivityBeforeLogin())) return;
          this.options.setSetting('settings', 'api_key', val, false);
          this.updateStatusBarText();
          this.updateStatusBarTooltip('Hackatime: Initialized');
        } else {
          this.updateStatusBarText('Invalid Hackatime api key');
          this.updateStatusBarTooltip(invalid);
        }
      } else {
        this.updateStatusBarText('Hackatime api key not provided');
      }
    });
  }

  public async promptForApiUrl(): Promise<void> {
    const apiUrl = await this.options.getApiUrl();
    const promptOptions = {
      prompt: 'Hackatime Api Url (Defaults to https://hackatime.hackclub.com/api/hackatime/v1)',
      placeHolder: 'https://hackatime.hackclub.com/api/hackatime/v1',
      value: apiUrl,
      ignoreFocusOut: true,
      validateInput: Utils.validateApiUrl.bind(this),
    };
    vscode.window.showInputBox(promptOptions).then((val) => {
      if (val) {
        this.options.setSetting('settings', 'api_url', val, false);
      }
    });
  }

  public promptForProxy(): void {
    this.options.getSetting('settings', 'proxy', false, (proxy: Setting) => {
      let defaultVal = proxy.value;
      if (!defaultVal) defaultVal = '';
      const promptOptions = {
        prompt: 'Hackatime Proxy',
        placeHolder: `Proxy format is https://user:pass@host:port (current value \"${defaultVal}\")`,
        value: defaultVal,
        ignoreFocusOut: true,
        validateInput: Utils.validateProxy.bind(this),
      };
      vscode.window.showInputBox(promptOptions).then((val) => {
        if (val || val === '') this.options.setSetting('settings', 'proxy', val, false);
      });
    });
  }

  public promptForDebug(): void {
    this.options.getSetting('settings', 'debug', false, (debug: Setting) => {
      let defaultVal = debug.value;
      if (!defaultVal || defaultVal !== 'true') defaultVal = 'false';
      const items: string[] = ['true', 'false'];
      const promptOptions = {
        placeHolder: `true or false (current value \"${defaultVal}\")`,
        value: defaultVal,
        ignoreFocusOut: true,
      };
      vscode.window.showQuickPick(items, promptOptions).then((newVal) => {
        if (newVal == null) return;
        this.options.setSetting('settings', 'debug', newVal, false);
        if (newVal === 'true') {
          this.logger.setLevel(LogLevel.DEBUG);
          this.logger.debug('Debug enabled');
        } else {
          this.logger.setLevel(LogLevel.INFO);
        }
      });
    });
  }

  public async toggleUnknownProjectAlerts(): Promise<void> {
    const isEnabled = vscode.workspace.getConfiguration().get<boolean>('hackatime.unknownProjectPrompt.status') ?? true;
    const newState = !isEnabled;
    await vscode.workspace.getConfiguration().update('hackatime.unknownProjectPrompt.status', newState, vscode.ConfigurationTarget.Global);
    if (newState) {
      vscode.window.showInformationMessage('Unknown project alerts have been re-enabled.');
    } else {
      vscode.window.showInformationMessage('Unknown project alerts have been disabled.');
    }
  }

  // F1 > "Hackatime: AI Transcript Sync", the same switch as the hackatime.aiTranscriptSync.enabled setting
  public async promptAiTranscriptSync(): Promise<void> {
    const enabled = this.isAiTranscriptSyncEnabled();
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: 'Disable',
          description: enabled ? undefined : '(current)',
          detail: "Don't read AI coding tools' transcripts. The default.",
          enable: false,
        },
        {
          label: 'Enable',
          description: enabled ? '(current)' : undefined,
          detail:
            'Let hackatime-cli read local Claude Code, Codex, Cursor, Amp and other AI tool transcripts and send the AI activity it finds to Hackatime.',
          enable: true,
        },
      ],
      {
        placeHolder: `AI transcript sync is currently ${enabled ? 'enabled' : 'disabled'}`,
        ignoreFocusOut: true,
      },
    );
    if (!choice || choice.enable === enabled) return;
    await vscode.workspace
      .getConfiguration()
      .update('hackatime.aiTranscriptSync.enabled', choice.enable, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(
      choice.enable ? 'AI transcript sync enabled.' : 'AI transcript sync disabled.',
    );
  }

  public promptToDisable(): void {
    this.options.getSetting('settings', 'disabled', false, (setting: Setting) => {
      const previousValue = this.disabled;
      let currentVal = setting.value;
      if (!currentVal || currentVal !== 'true') currentVal = 'false';
      const items: string[] = ['disable', 'enable'];
      const helperText = currentVal === 'true' ? 'disabled' : 'enabled';
      const promptOptions = {
        placeHolder: `disable or enable (extension is currently "${helperText}")`,
        ignoreFocusOut: true,
      };
      vscode.window.showQuickPick(items, promptOptions).then((newVal) => {
        if (newVal !== 'enable' && newVal !== 'disable') return;
        this.disabled = newVal === 'disable';
        if (this.disabled != previousValue) {
          if (this.disabled) {
            this.options.setSetting('settings', 'disabled', 'true', false);
            this.logger.debug('Extension disabled, will not report code stats to dashboard');
            this.dispose();
          } else {
            this.options.setSetting('settings', 'disabled', 'false', false);
            this.initializeDependencies();
          }
        }
      });
    });
  }

  public promptStatusBarIcon(): void {
    this.options.getSetting('settings', 'status_bar_enabled', false, (setting: Setting) => {
      let defaultVal = setting.value;
      if (!defaultVal || defaultVal !== 'false') defaultVal = 'true';
      const items: string[] = ['true', 'false'];
      const promptOptions = {
        placeHolder: `true or false (current value \"${defaultVal}\")`,
        value: defaultVal,
        ignoreFocusOut: true,
      };
      vscode.window.showQuickPick(items, promptOptions).then((newVal) => {
        if (newVal !== 'true' && newVal !== 'false') return;
        this.options.setSetting('settings', 'status_bar_enabled', newVal, false);
        this.showStatusBar = newVal === 'true'; // cache setting to prevent reading from disc too often
        this.setStatusBarVisibility(this.showStatusBar);
      });
    });
  }

  public promptStatusBarCodingActivity(): void {
    this.options.getSetting('settings', 'status_bar_coding_activity', false, (setting: Setting) => {
      let defaultVal = setting.value;
      if (!defaultVal || defaultVal !== 'false') defaultVal = 'true';
      const items: string[] = ['true', 'false'];
      const promptOptions = {
        placeHolder: `true or false (current value \"${defaultVal}\")`,
        value: defaultVal,
        ignoreFocusOut: true,
      };
      vscode.window.showQuickPick(items, promptOptions).then((newVal) => {
        if (newVal !== 'true' && newVal !== 'false') return;
        this.options.setSetting('settings', 'status_bar_coding_activity', newVal, false);
        if (newVal === 'true') {
          this.logger.debug('Coding activity in status bar has been enabled');
          this.showCodingActivity = true;
          this.getCodingActivity();
        } else {
          this.logger.debug('Coding activity in status bar has been disabled');
          this.showCodingActivity = false;
          if (!this.statusBarShowingError()) {
            this.updateStatusBarText();
          }
        }
      });
    });
  }

  public async openDashboardWebsite(): Promise<void> {
    const apiUrl = await this.options.getApiUrl();
    const dashboardUrl = Utils.apiUrlToDashboardUrl(apiUrl);
    vscode.env.openExternal(vscode.Uri.parse(dashboardUrl));
  }

  public openConfigFile(): void {
    const path = this.options.getConfigFile(false);
    if (path) {
      const uri = vscode.Uri.file(path);
      vscode.window.showTextDocument(uri);
    }
  }

  public async copyDebugInfo(): Promise<void> {
    await vscode.env.clipboard.writeText(await this.debugInfo());
    vscode.window.showInformationMessage('Debug information copied');
  }

  // only allowlisted fields, never the api key or file and project names
  public async debugInfo(): Promise<string> {
    const home = os.homedir();
    const tidy = (p: string) => (home && p.startsWith(home) ? '~' + p.slice(home.length) : p);
    const when = (ms: number) => (ms ? new Date(ms).toISOString() : 'never');
    const hostOf = (url: string) => {
      try {
        return new URL(url).host || 'set';
      } catch {
        return 'set';
      }
    };
    const setting = (key: string) =>
      new Promise<string>((resolve) =>
        this.options.getSetting('settings', key, false, (s: Setting) => resolve(s.value || '')),
      );

    const choice = this.cliChoice;
    const binary = this.dependencies?.getCliLocation();
    const installed = !!binary && !!this.dependencies?.isCliInstalled();
    const version = installed ? ` ${await this.cliVersion(binary)}` : ' (not installed)';
    const remote = vscode.env.remoteName ? `, remote ${vscode.env.remoteName}` : '';
    const lines = [
      `Hackatime ${this.extension?.version ?? 'unknown'}`,
      `CLI: ${cliName()}${version}${choice ? ` (${choice.reason})` : ''}`,
      `Editor: ${vscode.env.appName} ${vscode.version}${remote}`,
      `OS: ${os.platform()} ${os.release()} ${os.arch()}`,
      `Rollout bucket: ${choice?.bucket ?? 'unknown'}`,
    ];
    if (binary) {
      const fromPath = this.dependencies?.getCliLocationGlobal() ? ', from PATH' : '';
      lines.push(`CLI path: ${tidy(binary)}${fromPath}`);
    }
    if (binary && installed) {
      const options = {
        ...Desktop.buildOptions(),
        timeout: 5000,
      } as child_process.ExecFileOptions;
      const queued = await getOfflineCount(binary, options).catch(() => 'unknown');
      lines.push(`Offline queue: ${queued}`);
    }
    const proxy = await setting('proxy');
    lines.push(
      `API URL: ${hostOf(await this.options.getApiUrl())}`,
      `Proxy: ${proxy ? hostOf(proxy) : 'not set'}`,
      `Debug logging: ${(await setting('debug')) === 'true' ? 'on' : 'off'}`,
      `AI transcript sync: ${this.isAiTranscriptSyncEnabled() ? 'on' : 'off'}`,
      `Extension disabled: ${this.disabled ? 'yes' : 'no'}`,
      `Last heartbeat: ${when(this.lastHeartbeat)}`,
      `Last sent to the cli: ${when(this.lastSent)}`,
    );
    return lines.join('\n') + '\n';
  }

  private cliVersion(binary: string): Promise<string> {
    return new Promise((resolve) => {
      try {
        const options = { ...Desktop.buildOptions(), timeout: 5000 };
        child_process.execFile(binary, ['--version'], options, (error, stdout, stderr) => {
          const out = (String(stdout || '') + String(stderr || '')).trim();
          resolve(error && !out ? 'unknown' : out);
        });
      } catch {
        resolve('unknown');
      }
    });
  }

  public openLogFile(): void {
    const path = this.options.getLogFile();
    if (path) {
      const uri = vscode.Uri.file(path);
      vscode.window.showTextDocument(uri);
    }
  }

  private checkApiKey(): void {
    this.options.hasApiKey((hasApiKey) => {
      if (!hasApiKey) this.remindToLogin();
    });
  }

  // a normal toast instead of a modal, since tracking keeps working while logged out
  private async remindToLogin(): Promise<void> {
    if (this.showStatusBar) {
      this.updateStatusBarText(NOT_LOGGED_IN_TEXT);
      this.updateStatusBarTooltip(NOT_LOGGED_IN_TOOLTIP);
    }
    const choice = await vscode.window.showInformationMessage(LOGIN_REMINDER, 'Log in', 'Later');
    if (choice === 'Log in') await this.loginWithHackatime();
  }

  // asks before a fresh login picks up activity saved while logged out, which on a shared
  // computer may belong to someone else. returns false if the key shouldn't be saved.
  private async confirmSavedActivityBeforeLogin(): Promise<boolean> {
    if (!Utils.apiKeyInvalid(await this.options.getApiKey())) return true; // not a fresh login
    if (!this.dependencies?.isCliInstalled()) return true;

    const binary = this.dependencies.getCliLocation();
    const options = Desktop.buildOptions() as child_process.ExecFileOptions;
    let count = 0;
    try {
      count = await getOfflineCount(binary, options);
    } catch (e) {
      this.logger.warnException(e);
      return true; // can't tell if anything is queued, so don't block login over it
    }
    if (count === 0) return true;

    // something is queued, so always ask, even if the times can't be read
    let times: number[] = [];
    try {
      times = await getOfflineTimes(binary, count, options);
    } catch (e) {
      this.logger.warnException(e);
    }

    const choice = await askAboutSavedActivity(
      (message, detail, ...items) =>
        vscode.window.showWarningMessage(message, { modal: true, detail }, ...items),
      count,
      times,
    );

    if (choice === 'add') return true;
    if (choice === 'discard') {
      try {
        await discardOfflineQueue(binary, options);
        return true;
      } catch (e) {
        this.logger.warnException(e);
        vscode.window.showErrorMessage(
          "Hackatime couldn't clear the saved activity, so you weren't logged in. Close other editors using Hackatime or WakaTime and try again.",
        );
        return false;
      }
    }
    vscode.window.showInformationMessage(
      'Login cancelled. The saved activity is still on this computer.',
    );
    return false;
  }

  private async checkUnauthorizedSettings(): Promise<void> {
    const unauthorizedSettings = [
      'hide_file_names',
      'hide_project_names'
    ]

    // wait for every read before checking, getSetting reports back asynchronously
    const values = await Promise.all(
      unauthorizedSettings.map((settingName) =>
        this.options.getSettingAsync<string>('settings', settingName).catch(() => null),
      ),
    );
    const found = unauthorizedSettings.filter((_, i) => values[i] === 'true');

    if (found.length > 0) {
      vscode.window.showWarningMessage(
        `The following settings are not allowed by Hack Club programs:\n - ${found.join('\n - ')}`,
        { modal: true },
        'Ignore (NOT RECOMMENDED)',
        'Fix Settings',
      ).then((choice) => {
        if (choice === 'Fix Settings') {
          for (const settingName of found) {
            this.options.setSetting('settings', settingName, 'false', false);
          }
          vscode.window.showInformationMessage('Fixed unauthorized settings!');
        } else {
          this.logger.warn(`User chose to ignore unauthorized settings: ${found.join(', ')}`);
        }
      });
    }
  }

  private setStatusBarVisibility(isVisible: boolean): void {
    if (isVisible) {
      this.statusBar?.show();
      this.statusBarTeamYou?.show();
      this.statusBarTeamOther?.show();
      this.logger.debug('Status bar icon enabled.');
    } else {
      this.statusBar?.hide();
      this.statusBarTeamYou?.hide();
      this.statusBarTeamOther?.hide();
      this.logger.debug('Status bar icon disabled.');
    }
  }

  private async setupEventListeners(): Promise<void> {
    const version = ++this.eventListenerVersion;
    // resolve session state before subscribing: host documents still use file: uris.
    try {
      const api = await getApi(this.context.extension.id);
      if (version !== this.eventListenerVersion) return;
      if (!api && vscode.extensions.getExtension(liveShareExtensionId)) {
        throw new Error('The installed Live Share extension did not expose its attribution API.');
      }
      this.liveShare = api ?? undefined;
    } catch (error) {
      if (version !== this.eventListenerVersion) return;
      this.logger.debugException(error);
      vscode.window.showWarningMessage(
        'Hackatime could not initialise Live Share activity attribution. Reload VS Code to resume tracking safely.',
      );
      return;
    }
    // subscribe to selection change and editor activation events
    const subscriptions: vscode.Disposable[] = [];
    this.liveShare?.onDidChangeSession(
      () => {
        clearTimeout(this.debounceId);
        clearTimeout(this.AIDebounceId);
        this.isAICodeGenerating = false;
        this.filesWithHumanTyping = {};
        this.lineChanges = { ai: {}, human: {} };
        this.linesInFiles = {};
      },
      undefined,
      subscriptions,
    );
    vscode.window.onDidChangeTextEditorSelection(this.onChangeSelection, this, subscriptions);
    vscode.window.onDidChangeTextEditorVisibleRanges(
      this.onDidChangeTextEditorVisibleRanges,
      this,
      subscriptions,
    );
    vscode.workspace.onDidChangeTextDocument(this.onChangeTextDocument, this, subscriptions);
    vscode.window.onDidChangeActiveTextEditor(this.onChangeTab, this, subscriptions);
    vscode.window.onDidChangeVisibleTextEditors(
      this.onDidChangeVisibleTextEditors,
      this,
      subscriptions,
    );
    vscode.window.tabGroups.onDidChangeTabs(this.onDidChangeTabs, this, subscriptions);
    vscode.window.onDidChangeWindowState(this.onDidChangeWindowState, this, subscriptions);
    vscode.workspace.onDidSaveTextDocument(this.onSave, this, subscriptions);

    vscode.workspace.onDidChangeNotebookDocument(this.onChangeNotebook, this, subscriptions);
    vscode.window.onDidChangeNotebookEditorSelection(
      this.onDidChangeNotebookEditorSelection,
      this,
      subscriptions,
    );
    vscode.workspace.onDidSaveNotebookDocument(this.onSaveNotebook, this, subscriptions);

    vscode.window.onDidChangeActiveTerminal(this.onDidChangeActiveTerminal, this, subscriptions);
    vscode.window.onDidOpenTerminal(this.onDidOpenTerminal, this, subscriptions);

    vscode.tasks.onDidStartTask(this.onDidStartTask, this, subscriptions);
    vscode.tasks.onDidEndTask(this.onDidEndTask, this, subscriptions);

    vscode.debug.onDidChangeActiveDebugSession(this.onDebuggingChanged, this, subscriptions);
    vscode.debug.onDidChangeBreakpoints(this.onDebuggingChanged, this, subscriptions);
    vscode.debug.onDidStartDebugSession(this.onDidStartDebugSession, this, subscriptions);
    vscode.debug.onDidTerminateDebugSession(this.onDidTerminateDebugSession, this, subscriptions);
    vscode.lm.onDidChangeChatModels(this.onDidChangeChatModels, this, subscriptions);

    // create a combined disposable for all event subscriptions
    this.disposable = vscode.Disposable.from(...subscriptions);
  }

  private onDebuggingChanged(): void {
    this.logger.debug('onDebuggingChanged');
    this.syncAIHeartbeatsDebounced();
    this.updateLineNumbers();
    this.onEvent(false);
  }

  private onDidStartDebugSession(): void {
    this.logger.debug('onDidStartDebugSession');
    this.syncAIHeartbeatsDebounced();
    this.isDebugging = true;
    this.isAICodeGenerating = false;
    this.updateLineNumbers();
    this.onEvent(false);
  }

  private onDidTerminateDebugSession(): void {
    this.logger.debug('onDidTerminateDebugSession');
    this.syncAIHeartbeatsDebounced();
    this.isDebugging = false;
    this.updateLineNumbers();
    this.onEvent(false);
  }

  private onDidStartTask(e: vscode.TaskStartEvent): void {
    this.logger.debug('onDidStartTask');
    this.syncAIHeartbeatsDebounced();
    if (e.execution.task.isBackground) return;
    if (e.execution.task.detail && e.execution.task.detail.indexOf('watch') !== -1) return;
    this.isCompiling = true;
    this.isAICodeGenerating = false;
    this.updateLineNumbers();
    this.onEvent(false);
  }

  private onDidEndTask(): void {
    this.logger.debug('onDidEndTask');
    this.syncAIHeartbeatsDebounced();
    this.isCompiling = false;
    this.updateLineNumbers();
    this.onEvent(false);
  }

  private requiresLocalActivity(document: vscode.TextDocument): boolean {
    // external files can also be shared by a host, so protect all host file documents.
    return (
      Utils.isLiveShareUri(document.uri) ||
      (this.liveShare?.session.role === Role.Host &&
        (document.uri.scheme === 'file' || Utils.isRemoteUri(document.uri)))
    );
  }

  private onChangeSelection(e: vscode.TextEditorSelectionChangeEvent): void {
    this.syncAIHeartbeatsDebounced();
    if (!ALLOWED_SCHEMES.includes(e.textEditor?.document?.uri?.scheme)) return;
    if (e.kind === vscode.TextEditorSelectionChangeKind.Command) return;
    // live share also moves selections when following another participant.
    if (this.requiresLocalActivity(e.textEditor.document) && e.kind === undefined) return;
    this.logger.debug('onChangeSelection');
    if (Utils.isAIChatSidebar(e.textEditor?.document?.uri)) {
      this.isAICodeGenerating = true;
    }
    this.updateLineNumbers();
    this.onEvent(false, e.textEditor.document);
  }

  private async onChangeTextDocument(e: vscode.TextDocumentChangeEvent): Promise<void> {
    this.syncAIHeartbeatsDebounced();
    if (!ALLOWED_SCHEMES.includes(e.document?.uri?.scheme)) return;
    const shared = this.requiresLocalActivity(e.document);
    if (shared) {
      if (!this.liveShare || e.contentChanges.length === 0) return;
      const { id, peerNumber } = this.liveShare.session;
      const version = this.eventListenerVersion;
      try {
        const peer = await this.liveShare.getPeerForTextDocumentChangeEvent(e);
        if (
          version !== this.eventListenerVersion ||
          this.liveShare.session.id !== id ||
          peer.peerNumber !== peerNumber
        )
          return;
      } catch (error) {
        this.logger.debugException(error);
        return; // unknown origin must not be credited to this participant.
      }
    }
    this.logger.debug('onChangeTextDocument');
    if (!shared && this.editHistory)
      this.editCounter.record(
        e.document.uri.toString(),
        e.contentChanges,
        e.reason === vscode.TextDocumentChangeReason.Undo,
      );

    if (e.contentChanges.find((v) => v.text.length === 1)) {
      const file = Utils.getFocusedFile(e.document);
      if (file) {
        this.filesWithHumanTyping[file] = true;
      }
    }

    if (Utils.isAIChatSidebar(e.document?.uri)) {
      this.isAICodeGenerating = true;
      this.AIdebounceCount = 0;
    } else if (Utils.isPossibleAICodeInsert(e)) {
      const now = Date.now();
      if (this.recentlyAIPasted(now) && this.hasAICapabilities) {
        this.isAICodeGenerating = true;
        this.AIdebounceCount = 0;
      }
      this.AIrecentPastes.push(now);
    } else if (Utils.isPossibleHumanCodeInsert(e)) {
      this.AIrecentPastes = [];
      if (this.isAICodeGenerating) {
        this.AIdebounceCount++;
        clearTimeout(this.AIDebounceId);
        this.AIDebounceId = setTimeout(() => {
          if (this.AIdebounceCount > 1) {
            this.isAICodeGenerating = false;
          }
        }, this.AIdebounceMs);
      }
    } else if (this.isAICodeGenerating) {
      this.AIdebounceCount = 0;
      clearTimeout(this.AIDebounceId);
      this.updateLineNumbers();
    }

    if (shared) {
      // attribute only this participant's changes, never the aggregate shared buffer delta.
      const file = Utils.getFocusedFile(e.document);
      if (file) {
        const delta = e.contentChanges.reduce(
          (sum, change) =>
            sum +
            change.text.split(/\r\n|\r|\n/).length -
            1 -
            (change.range.end.line - change.range.start.line),
          0,
        );
        const changes = this.isAICodeGenerating ? this.lineChanges.ai : this.lineChanges.human;
        changes[file] = (changes[file] ?? 0) + delta;
      }
      return; // document changes alone never establish local activity in a shared session.
    }

    if (!this.isAICodeGenerating) return;

    this.onEvent(false);
  }

  private onChangeTab(e: vscode.TextEditor | undefined): void {
    this.syncAIHeartbeatsDebounced();
    if (!ALLOWED_SCHEMES.includes(e?.document?.uri?.scheme ?? '')) return;
    this.logger.debug('onChangeTab');
    this.isAICodeGenerating = false;
    this.updateLineNumbers();
    // following the host can open tabs without any activity from this guest.
    if (e && this.requiresLocalActivity(e.document)) return;
    this.onEvent(false);
  }

  private onDidChangeTabs(e: vscode.TabChangeEvent): void {
    this.logger.debug('onDidChangeTabs');
    this.syncAIHeartbeatsDebounced();
    if (Utils.isCodexCodeReview(e)) {
      this.appendCodeReviewHeartbeat();
      return;
    }
    if (!this.isAICodeGenerating) return;
    this.updateLineNumbers();
    this.onEvent(false);
  }

  private async appendCodeReviewHeartbeat(): Promise<void> {
    if (this.disabled) return;
    if (!this.dependencies.isCliInstalled()) return;

    const time = Date.now();
    if (this.lastCodeReviewing && !Utils.enoughTimePassed(this.lastHeartbeat, time)) return;

    const editor = vscode.window.activeTextEditor;
    const doc = editor?.document;
    const file = doc ? Utils.getFocusedFile(doc) : undefined;
    const entity = file ?? 'Codex Diff';

    const heartbeat: Heartbeat = {
      entity,
      time: time / 1000,
      is_write: false,
      category: 'code reviewing',
    };

    if (doc) {
      heartbeat.lines_in_file = doc.lineCount;
      if (editor) {
        heartbeat.lineno = editor.selection.start.line + 1;
        heartbeat.cursorpos = editor.selection.start.character + 1;
      }
      const project = this.getProjectName(doc.uri);
      if (project) heartbeat.alternate_project = project;
      const folder = this.getProjectFolder(doc.uri);
      if (folder) heartbeat.project_folder = folder;
      if (doc.isUntitled || Utils.isVirtualFsUri(doc.uri)) heartbeat.is_unsaved_entity = true;
    } else {
      heartbeat.entity_type = 'app';
      const wsf = vscode.workspace.workspaceFolders?.[0];
      if (wsf) {
        heartbeat.alternate_project = wsf.name;
        const folder = this.getProjectFolder(wsf.uri);
        if (folder) heartbeat.project_folder = folder;
      }
    }

    this.lastFile = entity;
    this.lastHeartbeat = time;
    this.lastCodeReviewing = true;

    this.logger.debug(
      `Appending code-reviewing heartbeat to local buffer: ${JSON.stringify(heartbeat, null, 2)}`,
    );
    this.heartbeats.push(heartbeat);

    await this.sendHeartbeatsIfNecessary();
  }

  private onSave(e: vscode.TextDocument | undefined): void {
    // a shared save does not establish that this participant was active.
    if (e && this.requiresLocalActivity(e)) return;
    this.logger.debug('onSave');
    if (e) this.snapshotDocument(e, SAVE_SOURCE);

    const file = Utils.getFocusedFile(e);
    if (file) {
      this.filesWithHumanTyping[file] = true;
    }

    this.syncAIHeartbeatsDebounced();
    this.isAICodeGenerating = false;
    this.updateLineNumbers();
    this.onEvent(true);
  }

  private onChangeNotebook(_e: vscode.NotebookDocumentChangeEvent): void {
    this.logger.debug('onChangeNotebook');
    this.syncAIHeartbeatsDebounced();
    this.updateLineNumbers();
    this.onEvent(false);
  }

  private onSaveNotebook(_e: vscode.NotebookDocument | undefined): void {
    this.logger.debug('onSaveNotebook');
    this.syncAIHeartbeatsDebounced();
    this.updateLineNumbers();
    this.onEvent(true);
  }

  private onDidChangeTextEditorVisibleRanges(_e: vscode.TextEditorVisibleRangesChangeEvent): void {
    this.logger.debug('onDidChangeTextEditorVisibleRanges');
    this.syncAIHeartbeatsDebounced();
  }

  private onDidChangeVisibleTextEditors(_e: readonly vscode.TextEditor[]): void {
    this.logger.debug('onDidChangeVisibleTextEditors');
    this.syncAIHeartbeatsDebounced();
  }

  private onDidChangeWindowState(e: vscode.WindowState): void {
    if (!e.focused) return;
    this.logger.debug('onDidChangeWindowState');
    this.syncAIHeartbeatsDebounced();
  }

  private onDidChangeNotebookEditorSelection(_e: vscode.NotebookEditorSelectionChangeEvent): void {
    this.logger.debug('onDidChangeNotebookEditorSelection');
    this.syncAIHeartbeatsDebounced();
  }

  private onDidChangeActiveTerminal(_e: vscode.Terminal | undefined): void {
    this.logger.debug('onDidChangeActiveTerminal');
    this.syncAIHeartbeatsDebounced();
  }

  private onDidOpenTerminal(_e: vscode.Terminal): void {
    this.logger.debug('onDidOpenTerminal');
    this.syncAIHeartbeatsDebounced();
  }

  private onDidChangeChatModels(): void {
    this.logger.debug('onDidChangeChatModels');
    this.syncAIHeartbeatsDebounced();
  }

  private updateLineNumbers(): void {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc) return;
    if (this.requiresLocalActivity(doc)) return;
    const file = Utils.getFocusedFile(doc);
    if (!file) return;

    const now = Date.now();
    const current = doc.lineCount;
    if (this.linesInFiles[file] === undefined) {
      this.linesInFiles[file] = { lines: current, updatedAt: now };
    }

    const prev = this.linesInFiles[file] ?? { lines: current, updatedAt: now };
    let delta = current - prev.lines;

    // prevent counting large copy/paste as human typed lines of code
    if (delta > 50 && Math.abs(now - prev.updatedAt) < 60000) {
      delta = 0;
    }

    const changes = this.isAICodeGenerating ? this.lineChanges.ai : this.lineChanges.human;
    changes[file] = (changes[file] ?? 0) + delta;

    this.linesInFiles[file] = { lines: current, updatedAt: now };
  }

  private onEvent(isWrite: boolean, localDocument?: vscode.TextDocument): void {
    // background saves/tasks and live share follow events are not guest activity.
    const activeDocument = vscode.window.activeTextEditor?.document;
    if (
      activeDocument &&
      this.requiresLocalActivity(activeDocument) &&
      activeDocument !== localDocument
    )
      return;
    this.sendHeartbeatsIfNecessary();

    clearTimeout(this.debounceId);
    this.debounceId = setTimeout(() => {
      if (this.disabled) return;
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const doc = editor.document;
        if (doc) {
          if (this.requiresLocalActivity(doc) && doc !== localDocument) return;
          const file = Utils.getFocusedFile(doc);
          if (!file) {
            return;
          }
          if (this.currentlyFocusedFile !== file) {
            this.updateTeamStatusBarFromJson();
            this.updateTeamStatusBar(doc);
          }

          const time: number = Date.now();
          if (
            isWrite ||
            Utils.enoughTimePassed(this.lastHeartbeat, time) ||
            this.lastFile !== file ||
            this.lastDebug !== this.isDebugging ||
            this.lastCompile !== this.isCompiling ||
            this.lastAICodeGenerating !== this.isAICodeGenerating
          ) {
            this.appendHeartbeat(
              doc,
              time,
              editor.selection.start,
              isWrite,
              this.isCompiling,
              this.isDebugging,
              this.isAICodeGenerating,
            );
            this.lastFile = file;
            this.lastHeartbeat = time;
            this.lastDebug = this.isDebugging;
            this.lastCompile = this.isCompiling;
            this.lastAICodeGenerating = this.isAICodeGenerating;
          }
        }
      }
    }, this.debounceMs);
  }

  private async appendHeartbeat(
    doc: vscode.TextDocument,
    time: number,
    selection: vscode.Position,
    isWrite: boolean,
    isCompiling: boolean,
    isDebugging: boolean,
    isAICoding: boolean,
  ): Promise<void> {
    if (!isWrite)
      this.snapshotDocument(
        doc,
        isAICoding ? AI_HEARTBEAT_SOURCE : HEARTBEAT_SOURCE,
        vscode.window.state.focused,
      );
    if (!this.dependencies.isCliInstalled()) return;

    const file = Utils.getFocusedFile(doc);
    if (!file) return;

    // prevent sending the same heartbeat (https://github.com/hackatime/vscode-hackatime/issues/163)
    if (isWrite && this.isDuplicateHeartbeat(file, time, selection)) return;

    const now = Date.now();

    const heartbeat: Heartbeat = {
      entity: file,
      time: now / 1000,
      is_write: isWrite,
      lineno: selection.line + 1,
      cursorpos: selection.character + 1,
      lines_in_file: doc.lineCount,
      ai_line_changes: this.lineChanges.ai[file],
      human_line_changes: this.lineChanges.human[file],
    };

    // Remove human line changes if we never detected human typing
    if (!this.filesWithHumanTyping[file]) heartbeat.human_line_changes = 0;
    this.filesWithHumanTyping[file] = false;

    this.lineChanges = { ai: {}, human: {} };

    if (isDebugging) {
      heartbeat.category = 'debugging';
    } else if (isCompiling) {
      heartbeat.category = 'building';
    } else if (isAICoding) {
      heartbeat.category = 'ai coding';
    } else if (Utils.isPullRequest(doc.uri)) {
      heartbeat.category = 'code reviewing';
    }
    this.lastCodeReviewing = heartbeat.category === 'code reviewing';

    const project = this.getProjectName(doc.uri);
    if (project) heartbeat.alternate_project = project;

    const folder = this.getProjectFolder(doc.uri);
    if (folder) heartbeat.project_folder = folder;

    if (doc.isUntitled) heartbeat.is_unsaved_entity = true;

    // not awaited: the toast stays open until clicked, and heartbeats shouldn't wait on it
    this.maybePromptForGitRepoIssues(folder, project).catch((e) =>
      this.logger.debugException(e),
    );

    // the cli skips files that aren't on disk unless they're marked as unsaved
    if (Utils.isVirtualFsUri(doc.uri)) heartbeat.is_unsaved_entity = true;

    const extension = path.extname(doc.uri.path);
    if (
      Utils.isRemoteUri(doc.uri) ||
      Utils.isLiveShareUri(doc.uri) ||
      (Utils.isVirtualFsUri(doc.uri) && AMBIGUOUS_EXTENSIONS.includes(extension.toLowerCase()))
    ) {
      try {
        const suffix = Utils.isRemoteUri(doc.uri) ? '' : extension;
        const tmpFile = path.join(
          os.tmpdir(),
          `hackatime-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`,
        );
        await fs.promises.writeFile(tmpFile, doc.getText(), 'utf8');
        heartbeat.local_file = tmpFile;
        if (!Utils.isLiveShareUri(doc.uri)) heartbeat.entity = doc.fileName;
      } catch (e) {
        this.logger.debugException(e);
      }
    }

    this.logger.debug(`Appending heartbeat to local buffer: ${JSON.stringify(heartbeat, null, 2)}`);
    this.heartbeats.push(heartbeat);

    await this.sendHeartbeatsIfNecessary();
  }

  private async sendHeartbeatsIfNecessary() {
    if (Date.now() - this.lastSent > SEND_BUFFER_SECONDS * 1000) {
      await this.sendHeartbeats();
    }
  }

  private async sendHeartbeats(): Promise<void> {
    // sent even without an api key: hackatime-cli exits with 104 but keeps them in its
    // offline queue, and they sync once the user logs in
    await this._sendHeartbeats();
  }

  // reading AI tools' transcripts (Claude Code, Codex, Cursor, Amp...) is opt-in
  private isAiTranscriptSyncEnabled(): boolean {
    return (
      vscode.workspace.getConfiguration().get<boolean>('hackatime.aiTranscriptSync.enabled') ===
      true
    );
  }

  // whether this hackatime-cli build knows a flag, checked via --help. the pinned cli for
  // old macOS predates newer flags and would fail on an unknown one. only a clean --help
  // answer is cached: if it fails or hangs (mid update, antivirus holding the exe), the
  // answer is "yes" for that call and the next call asks again. that fails closed, so an
  // opt-out flag like --sync-ai-disabled is never dropped just because the check broke.
  private cliFlagSupport?: Record<string, Promise<boolean>>;
  private cliProbeTimeoutMs?: number;
  private cliSupportsFlag(binary: string, flag: string): Promise<boolean> {
    this.cliFlagSupport ??= {};
    const key = `${binary}\n${flag}`;
    const cached = this.cliFlagSupport[key];
    if (cached) return cached;
    // cached before the probe starts, so a probe that fails right away can still uncache it
    let resolve!: (supported: boolean) => void;
    const probe = new Promise<boolean>((r) => (resolve = r));
    this.cliFlagSupport[key] = probe;
    const forget = () => {
      if (this.cliFlagSupport?.[key] === probe) delete this.cliFlagSupport[key];
      resolve(true);
    };
    try {
      const options = {
        ...Desktop.buildOptions(),
        timeout: this.cliProbeTimeoutMs ?? CLI_PROBE_TIMEOUT_MS,
      };
      child_process.execFile(binary, ['--help'], options, (error, stdout) => {
        const help = String(stdout || '');
        // some builds print their help but exit non-zero, which is still an answer.
        // no output (missing binary, crash) or a timeout kill is not.
        if (error && (error.killed || !help.trim())) {
          this.logger.debug(`hackatime-cli --help failed, retrying next time: ${error.message}`);
          forget();
        } else {
          resolve(help.includes(flag));
        }
      });
    } catch (e) {
      this.logger.debugException(e);
      forget();
    }
    return probe;
  }

  // the binary may have just been replaced by an update, so ask it again
  private forgetCliFlagSupport(): void {
    this.cliFlagSupport = {};
  }

  private syncAIHeartbeatsDebounced(): void {
    if (this.disabled || !this.isAiTranscriptSyncEnabled()) return;
    if (this.syncAIHeartbeatsDebounce) clearTimeout(this.syncAIHeartbeatsDebounce);

    this.syncAIHeartbeatsDebounce = setTimeout(() => {
      this.syncAIHeartbeatsDebounce = undefined;
      this.syncAIHeartbeats();
    }, SYNC_AI_HEARTBEATS_DEBOUNCE_SECONDS * 1000);
  }

  private async syncAIHeartbeats(): Promise<void> {
    if (!this.isAiTranscriptSyncEnabled()) return;
    if (!this.dependencies.isCliInstalled()) return;

    const user_agent =
      this.editorName + '/' + vscode.version + ' vscode-hackatime/' + this.extension.version;
    const args = ['--sync-ai-activity', '--plugin', Utils.quote(user_agent)];

    if (this.isMetricsEnabled) args.push('--metrics');

    const doc = vscode.window.activeTextEditor?.document;
    if (doc) {
      const project = this.getProjectName(doc.uri);
      if (project) {
        args.push('--alternate-project');
        args.push(project);
      }
      const folder = this.getProjectFolder(doc.uri);
      if (folder) {
        args.push('--project-folder');
        args.push(folder);
      }
    }

    const apiKey = await this.options.getApiKey();
    if (!Utils.apiKeyInvalid(apiKey)) args.push('--key', Utils.quote(apiKey));

    const apiUrl = await this.options.getApiUrl();
    if (apiUrl) args.push('--api-url', Utils.quote(apiUrl));

    if (Desktop.isWindows() || Desktop.isPortable()) {
      args.push(
        '--config',
        Utils.quote(this.options.getConfigFile(false)),
        '--log-file',
        Utils.quote(this.options.getLogFile()),
      );
    }

    const binary = this.dependencies.getCliLocation();
    this.logger.debug(`Syncing AI heartbeats: ${Utils.formatArguments(binary, args)}`);
    const options = Desktop.buildOptions();

    try {
      child_process.execFile(binary, args, options, (error, stdout, stderr) => {
        if (error != null) {
          if (stderr && stderr.toString() != '') this.logger.debug(stderr.toString());
          if (stdout && stdout.toString() != '') this.logger.debug(stdout.toString());
          this.logger.debug(error.toString());
        }
      });
    } catch (e) {
      this.logger.debugException(e);
    }
  }

  private async _sendHeartbeats(): Promise<void> {
    if (!this.dependencies.isCliInstalled()) return;

    const heartbeat = this.heartbeats.shift();
    if (!heartbeat) return;

    this.lastSent = Date.now();

    const args: string[] = [];

    args.push('--entity', Utils.quote(heartbeat.entity));

    if (heartbeat.entity_type) {
      args.push('--entity-type', heartbeat.entity_type);
    }

    args.push('--time', String(heartbeat.time));

    // hackatime-cli parses AI transcripts on every heartbeat unless told not to
    if (
      !this.isAiTranscriptSyncEnabled() &&
      (await this.cliSupportsFlag(this.dependencies.getCliLocation(), '--sync-ai-disabled'))
    ) {
      args.push('--sync-ai-disabled');
    }

    if (heartbeat.plugin) {
      args.push('--plugin', Utils.quote(heartbeat.plugin));
    } else {
      args.push(
        '--plugin',
        Utils.quote(
          Utils.buildUserAgentString(this.editorName, this.extension.version, heartbeat.agent),
        ),
      );
    }

    if (heartbeat.lineno) args.push('--lineno', String(heartbeat.lineno));
    if (heartbeat.cursorpos) args.push('--cursorpos', String(heartbeat.cursorpos));
    if (heartbeat.lines_in_file) args.push('--lines-in-file', String(heartbeat.lines_in_file));
    if (heartbeat.category) {
      args.push('--category', heartbeat.category);
    }

    if (heartbeat.ai_line_changes) {
      args.push('--ai-line-changes', String(heartbeat.ai_line_changes));
    }
    if (heartbeat.human_line_changes) {
      args.push('--human-line-changes', String(heartbeat.human_line_changes));
    }

    if (this.isMetricsEnabled) args.push('--metrics');

    const apiKey = await this.options.getApiKey();
    if (!Utils.apiKeyInvalid(apiKey)) args.push('--key', Utils.quote(apiKey));

    const apiUrl = await this.options.getApiUrl();
    if (apiUrl) args.push('--api-url', Utils.quote(apiUrl));

    if (heartbeat.alternate_project) {
      args.push('--alternate-project', Utils.quote(heartbeat.alternate_project));
    }

    if (heartbeat.project_folder) {
      args.push('--project-folder', Utils.quote(heartbeat.project_folder));
    }

    if (heartbeat.is_write) args.push('--write');

    if (Desktop.isWindows() || Desktop.isPortable()) {
      args.push(
        '--config',
        Utils.quote(this.options.getConfigFile(false)),
        '--log-file',
        Utils.quote(this.options.getLogFile()),
      );
    }

    if (heartbeat.is_unsaved_entity) args.push('--is-unsaved-entity');

    const cleanup: string[] = [];
    if (heartbeat.local_file) {
      args.push('--local-file');
      args.push(Utils.quote(heartbeat.local_file));
      cleanup.push(heartbeat.local_file);
    }

    const extraHeartbeats = this.getExtraHeartbeats();
    if (extraHeartbeats.length > 0) args.push('--extra-heartbeats');

    const binary = this.dependencies.getCliLocation();
    this.logger.debug(`Sending heartbeat: ${Utils.formatArguments(binary, args)}`);
    const options = Desktop.buildOptions(extraHeartbeats.length > 0);
    const proc = child_process.execFile(binary, args, options, (error, stdout, stderr) => {
      if (error != null) {
        if (stderr && stderr.toString() != '') this.logger.error(stderr.toString());
        if (stdout && stdout.toString() != '') this.logger.error(stdout.toString());
        this.logger.error(error.toString());
      }
    });

    // send any extra heartbeats. the cli only reads stdin with --extra-heartbeats, and it
    // can exit before reading it, so a closed pipe gets logged instead of thrown. the main
    // heartbeat of that failed run is lost too, so the extras aren't requeued: a cli that
    // keeps failing would just resend them forever.
    if (proc.stdin) {
      proc.stdin.on('error', (e) =>
        this.logger.warn(
          `hackatime-cli exited before reading ${extraHeartbeats.length} extra heartbeats: ${e.message}`,
        ),
      );
      if (extraHeartbeats.length > 0) {
        // the cli reads an extra heartbeat's line count from `lines`. without it the cli
        // counts the file's lines itself, from the saved copy on disk.
        const payload = extraHeartbeats.map(({ lines_in_file, ...h }) =>
          lines_in_file === undefined ? h : { ...h, lines: lines_in_file },
        );
        proc.stdin.write(JSON.stringify(payload) + '\n');
        cleanup.push(...(extraHeartbeats.map((h) => h.local_file).filter(Boolean) as string[]));
      }
      proc.stdin.end();
    } else if (extraHeartbeats.length > 0) {
      this.logger.error('Unable to set stdio[0] to pipe');
      this.heartbeats.push(...extraHeartbeats);
    }

    proc.on('close', async (code, _signal) => {
      if (code == 0) {
        if (this.showStatusBar) this.getCodingActivity();
      } else if (code == 102 || code == 112) {
        if (this.showStatusBar) {
          if (!this.showCodingActivity) this.updateStatusBarText();
          this.updateStatusBarTooltip(
            'Hackatime: working offline... coding activity will sync next time we are online',
          );
        }
        this.logger.warn(
          `Working offline (${code}); Check your ${this.options.getLogFile()} file for more details`,
        );
      } else if (code == 103) {
        const error_msg = `Config parsing error (103); Check your ${this.options.getLogFile()} file for more details`;
        if (this.showStatusBar) {
          this.updateStatusBarText('Hackatime Error');
          this.updateStatusBarTooltip(`Hackatime: ${error_msg}`);
        }
        this.logger.error(error_msg);
      } else if (code == 104 && Utils.apiKeyInvalid(apiKey)) {
        // not logged in: the cli queued the heartbeats, so just say so instead of nagging
        if (this.showStatusBar) {
          this.updateStatusBarText(NOT_LOGGED_IN_TEXT);
          this.updateStatusBarTooltip(NOT_LOGGED_IN_TOOLTIP);
        }
        this.logger.debug('Not logged in (104); heartbeats saved to the offline queue');
      } else if (code == 104) {
        const error_msg = 'Invalid Api Key (104); Make sure your Api Key is correct!';
        if (this.showStatusBar) {
          this.updateStatusBarText('Hackatime Error');
          this.updateStatusBarTooltip(`Hackatime: ${error_msg}`);
        }
        this.logger.error(error_msg);
        const now: number = Date.now();
        if (this.lastApiKeyPrompted < now - 86400000) {
          // only prompt once per day
          await this.promptForApiKey(false);
          this.lastApiKeyPrompted = now;
        }
      } else {
        const error_msg = `Unknown Error (${code}); Check your ${this.options.getLogFile()} file for more details`;
        if (this.showStatusBar) {
          this.updateStatusBarText('Hackatime Error');
          this.updateStatusBarTooltip(`Hackatime: ${error_msg}`);
        }
        this.logger.error(error_msg);
      }

      cleanup.map((tmpfile) => {
        try {
          fs.unlinkSync(tmpfile);
        } catch (_) {}
      });
    });
  }

  private getExtraHeartbeats() {
    const heartbeats: Heartbeat[] = [];
    while (true) {
      const h = this.heartbeats.shift();
      if (!h) return heartbeats;
      heartbeats.push(h);
    }
  }

  private async getCodingActivity() {
    if (!this.showStatusBar) return;

    const cutoff = Date.now() - this.fetchTodayInterval;
    if (this.lastFetchToday > cutoff) return;

    this.lastFetchToday = Date.now();

    const apiKey = await this.options.getApiKey();
    if (!apiKey) return;

    await this._getCodingActivity();
  }

  private async _getCodingActivity() {
    if (!this.dependencies.isCliInstalled()) return;

    const user_agent =
      this.editorName + '/' + vscode.version + ' vscode-hackatime/' + this.extension.version;
    const args = ['--today', '--output', 'json', '--plugin', Utils.quote(user_agent)];

    if (this.isMetricsEnabled) args.push('--metrics');

    const apiKey = await this.options.getApiKey();
    if (!Utils.apiKeyInvalid(apiKey)) args.push('--key', Utils.quote(apiKey));

    const apiUrl = await this.options.getApiUrl();
    if (apiUrl) args.push('--api-url', Utils.quote(apiUrl));

    if (Desktop.isWindows()) {
      args.push(
        '--config',
        Utils.quote(this.options.getConfigFile(false)),
        '--logfile',
        Utils.quote(this.options.getLogFile()),
      );
    }

    const binary = this.dependencies.getCliLocation();
    this.logger.debug(
      `Fetching coding activity for Today from api: ${Utils.formatArguments(binary, args)}`,
    );
    const options = Desktop.buildOptions();

    try {
      const proc = child_process.execFile(binary, args, options, (error, stdout, stderr) => {
        if (error != null) {
          if (stderr && stderr.toString() != '') this.logger.debug(stderr.toString());
          if (stdout && stdout.toString() != '') this.logger.debug(stdout.toString());
          this.logger.debug(error.toString());
        }
      });
      let output = '';
      if (proc.stdout) {
        proc.stdout.on('data', (data: string | null) => {
          if (data) output += data;
        });
      }
      proc.on('close', (code, _signal) => {
        if (code == 0) {
          if (this.showStatusBar) {
            if (output) {
              let jsonData: any;
              try {
                jsonData = JSON.parse(output);
              } catch (e) {
                this.logger.debug(
                  `Error parsing today coding activity as json:\n${output}\nCheck your ${this.options.getLogFile()} file for more details.`,
                );
              }
              if (jsonData) this.hasTeamFeatures = jsonData?.has_team_features;
              if (jsonData?.text) {
                if (this.showCodingActivity) {
                  this.updateStatusBarText(jsonData.text.trim());
                  this.updateStatusBarTooltip(
                    'Hackatime: Today’s coding time. Click to visit dashboard.',
                  );
                } else {
                  this.updateStatusBarText();
                  this.updateStatusBarTooltip(jsonData.text.trim());
                }
              } else {
                this.updateStatusBarText();
                this.updateStatusBarTooltip(
                  'Hackatime: Calculating time spent today in background...',
                );
              }
              this.updateTeamStatusBar();
            } else {
              this.updateStatusBarText();
              this.updateStatusBarTooltip(
                'Hackatime: Calculating time spent today in background...',
              );
            }
          }
        } else if (code == 102 || code == 112) {
          // noop, working offline
        } else {
          this.logger.debug(
            `Error fetching today coding activity (${code}); Check your ${this.options.getLogFile()} file for more details.`,
          );
        }
      });
    } catch (e) {
      this.logger.debugException(e);
    }
  }

  private async updateTeamStatusBar(doc?: vscode.TextDocument) {
    if (!this.showStatusBarTeam) return;
    if (!this.hasTeamFeatures) return;
    if (!this.dependencies.isCliInstalled()) return;

    if (!doc) {
      doc = vscode.window.activeTextEditor?.document;
      if (!doc) return;
    }

    const file = Utils.getFocusedFile(doc);
    if (!file) {
      return;
    }

    this.currentlyFocusedFile = file;

    // TODO: expire cached text after some hours
    if (this.teamDevsForFileCache[file]) {
      this.updateTeamStatusBarFromJson(this.teamDevsForFileCache[file]);
      return;
    }

    const user_agent =
      this.editorName + '/' + vscode.version + ' vscode-hackatime/' + this.extension.version;
    const args = ['--output', 'json', '--plugin', Utils.quote(user_agent)];

    args.push('--file-experts', Utils.quote(file));

    args.push('--entity', Utils.quote(file));

    if (this.isMetricsEnabled) args.push('--metrics');

    const apiKey = await this.options.getApiKey();
    if (!Utils.apiKeyInvalid(apiKey)) args.push('--key', Utils.quote(apiKey));

    const apiUrl = await this.options.getApiUrl();
    if (apiUrl) args.push('--api-url', Utils.quote(apiUrl));

    const project = this.getProjectName(doc.uri);
    if (project) args.push('--alternate-project', Utils.quote(project));

    const folder = this.getProjectFolder(doc.uri);
    if (folder) args.push('--project-folder', Utils.quote(folder));

    if (Desktop.isWindows()) {
      args.push(
        '--config',
        Utils.quote(this.options.getConfigFile(false)),
        '--logfile',
        Utils.quote(this.options.getLogFile()),
      );
    }

    if (doc.isUntitled) args.push('--is-unsaved-entity');

    const binary = this.dependencies.getCliLocation();
    this.logger.debug(`Fetching devs for file from api: ${Utils.formatArguments(binary, args)}`);
    const options = Desktop.buildOptions();

    try {
      const proc = child_process.execFile(binary, args, options, (error, stdout, stderr) => {
        if (error != null) {
          if (stderr && stderr.toString() != '') this.logger.debug(stderr.toString());
          if (stdout && stdout.toString() != '') this.logger.debug(stdout.toString());
          this.logger.debug(error.toString());
        }
      });
      let output = '';
      if (proc.stdout) {
        proc.stdout.on('data', (data: string | null) => {
          if (data) output += data;
        });
      }
      proc.on('close', (code, _signal) => {
        if (code == 0) {
          if (output && output.trim()) {
            let jsonData;
            try {
              jsonData = JSON.parse(output);
            } catch (e) {
              this.logger.debug(
                `Error parsing devs for file as json:\n${output}\nCheck your ${this.options.getLogFile()} file for more details.`,
              );
            }

            if (jsonData) this.teamDevsForFileCache[file!] = jsonData;

            // make sure this file is still the currently focused file
            if (file !== this.currentlyFocusedFile) {
              return;
            }

            this.updateTeamStatusBarFromJson(jsonData);
          } else {
            this.updateTeamStatusBarTextForCurrentUser();
            this.updateTeamStatusBarTextForOther();
          }
        } else if (code == 102 || code == 112) {
          // noop, working offline
        } else {
          this.logger.debug(
            `Error fetching devs for file (${code}); Check your ${this.options.getLogFile()} file for more details.`,
          );
        }
      });
    } catch (e) {
      this.logger.debugException(e);
    }
  }

  private updateTeamStatusBarFromJson(jsonData?: any) {
    if (!jsonData) {
      this.updateTeamStatusBarTextForCurrentUser();
      this.updateTeamStatusBarTextForOther();
      return;
    }

    const you = jsonData.you;
    const other = jsonData.other;

    if (you) {
      this.updateTeamStatusBarTextForCurrentUser('You: ' + you.total.text);
      this.updateStatusBarTooltipForCurrentUser('Your total time spent in this file');
    } else {
      this.updateTeamStatusBarTextForCurrentUser();
    }
    if (other) {
      this.updateTeamStatusBarTextForOther(other.user.name + ': ' + other.total.text);
      this.updateStatusBarTooltipForOther(
        other.user.long_name + '’s total time spent in this file',
      );
    } else {
      this.updateTeamStatusBarTextForOther();
    }
  }

  private recentlyAIPasted(time: number): boolean {
    this.AIrecentPastes = this.AIrecentPastes.filter((x) => x + AI_RECENT_PASTES_TIME_MS >= time);
    return this.AIrecentPastes.length > 3;
  }

  private isDuplicateHeartbeat(file: string, time: number, selection: vscode.Position): boolean {
    let duplicate = false;
    const minutes = 10;
    const milliseconds = minutes * 60000;
    if (
      this.dedupe[file] &&
      this.dedupe[file].lastHeartbeatAt + milliseconds > time &&
      this.dedupe[file].selection.line == selection.line &&
      this.dedupe[file].selection.character == selection.character
    ) {
      duplicate = true;
    }
    this.dedupe[file] = {
      selection: selection,
      lastHeartbeatAt: time,
    };
    return duplicate;
  }

  private getProjectName(uri: vscode.Uri): string {
    if (!vscode.workspace) return '';
    const folder = this.getProjectFolder(uri);
    const projectName = this.getProjectNameFromWakatimeProject(folder);
    if (projectName) return projectName;

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (workspaceFolder) {
      try {
        return workspaceFolder.name;
      } catch (e) {}
    }
    if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length) {
      return vscode.workspace.workspaceFolders[0].name;
    }
    return vscode.workspace.name || '';
  }

  private getProjectFolder(uri: vscode.Uri): string {
    // live share and remote repository paths belong to a virtual filesystem, not this
    // machine, so there's no folder to find a project or git repo in.
    const isVirtual = (u: vscode.Uri) => Utils.isLiveShareUri(u) || Utils.isVirtualFsUri(u);
    if (isVirtual(uri)) return '';
    if (!vscode.workspace) return '';
    // a local or untitled file can be open in a window whose workspace is virtual
    const folder =
      vscode.workspace.getWorkspaceFolder(uri) ?? vscode.workspace.workspaceFolders?.[0];
    if (!folder || isVirtual(folder.uri)) return '';
    return folder.uri.fsPath;
  }

  private normalizeProjectKey(folder: string): string {
    const resolved = path.resolve(folder);
    return Desktop.isWindows() ? resolved.toLowerCase() : resolved;
  }

  private getProjectNameFromWakatimeProject(folder: string): string {
    if (!folder) return '';

    const wakatimeProjectFile = this.getWakatimeProjectFile(folder);
    try {
      const contents = fs.readFileSync(wakatimeProjectFile, 'utf8');
      const firstNonEmptyLine = contents
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);

      return firstNonEmptyLine || '';
    } catch (error) {
      this.logger.debug(`Unable to read .wakatime-project from ${folder}: ${error}`);
      return '';
    }
  }

  private getDismissedUnknownProjectFolders(): string[] {
    return vscode.workspace.getConfiguration().get<string[]>('hackatime.unknownProjectPrompt.dismissedProjects') || [];
  }

  private isUnknownProjectPromptDisabled(): boolean {
    const isEnabled =
      vscode.workspace.getConfiguration().get<boolean>('hackatime.unknownProjectPrompt.status') ??
      true;
    return !isEnabled;
  }

  private async maybeWarnAboutWakatimeExtension(): Promise<void> {
    const extension = vscode.extensions.getExtension('WakaTime.vscode-wakatime');
    if (extension === undefined || !extension.isActive) return;
    const choice = await vscode.window.showWarningMessage(
      'We noticed you have the WakaTime extension installed alongside the Hackatime extension. This may cause duplicate time tracking. We STRONGLY recommend uninstalling the WakaTime extension for the best experience with Hackatime. Do you want to uninstall WakaTime extension now?',
      { modal: true },
      'Uninstall WakaTime Extension',
    );

    if (choice === 'Uninstall WakaTime Extension') {
      await vscode.commands.executeCommand(
        'workbench.extensions.search',
        '@id:WakaTime.vscode-wakatime',
      );
      vscode.window.showInformationMessage(
        'Please uninstall the WakaTime extension.',
      );
    }
  }

  // warns when a project has no git repo, or only sits inside one that's too broad to be a
  // project (a `git init` in the home folder or Desktop), since hackatime-cli names the project
  // after the nearest repo and would credit all the time to that folder instead.
  private async maybePromptForGitRepoIssues(folder: string, project: string): Promise<void> {
    if (!folder || !project) return;
    if (this.isUnknownProjectPromptDisabled()) return;

    const projectKey = this.normalizeProjectKey(folder);
    if (this.getDismissedUnknownProjectFolders().includes(projectKey)) return;

    // one toast at a time, heartbeats keep coming while it's open
    if (this.pendingGitRepoPrompt) return;

    // a .wakatime-project file wins over git when hackatime-cli picks the project
    if (this.getWakatimeProjectFile(folder)) return;

    const gitRoot = findGitRoot(folder, Hackatime.MAX_PROJECT_SEARCH_DEPTH);
    const broadRoot = !!gitRoot && isTooBroadGitRoot(gitRoot, os.homedir(), Desktop.isWindows());
    if (gitRoot && !broadRoot) return;

    this.pendingGitRepoPrompt = projectKey;

    try {
      const gitInstalled = await this.isGitInstalled();
      const initLabel = broadRoot ? 'Initialize repository here' : 'Initialize repository';
      const actions = gitInstalled
        ? [initLabel, 'Ignore for project', 'Disable alerts']
        : ['Install Git', 'Ignore for project', 'Disable alerts'];
      const choice = broadRoot
        ? await vscode.window.showWarningMessage(
            `Hackatime is tracking "${project}" as "${path.basename(gitRoot) || gitRoot}" because of a Git repository in ${gitRoot}. Initialize a repository for this project to track its time separately.`,
            ...actions,
          )
        : await vscode.window.showInformationMessage(
            `Hackatime may not be properly tracking time in "${project}". No Git repository was found.`,
            ...actions,
          );

      if (choice === initLabel && gitInstalled) {
        await this.initGitRepository(folder);
        // only stop asking once the project really is its own repo root
        const newRoot = findGitRoot(folder);
        if (newRoot && this.normalizeProjectKey(newRoot) === projectKey) {
          await this.dismissUnknownProjectPromptForProject(projectKey);
        }
        return;
      }

      if (choice === 'Install Git') {
        await vscode.env.openExternal(vscode.Uri.parse('https://git-scm.com/install/'));
        return;
      }

      if (choice === 'Ignore for project') {
        await this.dismissUnknownProjectPromptForProject(projectKey);
        return;
      }

      if (choice === 'Disable alerts') {
        await vscode.workspace.getConfiguration().update('hackatime.unknownProjectPrompt.status', false, vscode.ConfigurationTarget.Global);
      }
    } finally {
      if (this.pendingGitRepoPrompt === projectKey) {
        this.pendingGitRepoPrompt = undefined;
      }
    }
  }

  private async isGitInstalled(): Promise<boolean> {
    return await new Promise((resolve) => {
      child_process.execFile('git', ['--version'], (error) => {
        const err = error as NodeJS.ErrnoException | undefined;
        if (err?.code === 'ENOENT') {
          resolve(false);
          return;
        }
        resolve(true);
      });
    });
  }

  private getWakatimeProjectFile(folder: string): string {
    let current = path.resolve(folder);
    let depth = 0;

    while (depth < Hackatime.MAX_PROJECT_SEARCH_DEPTH) {
      const filePath = path.join(current, '.wakatime-project');
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        return filePath;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return '';
      }
      current = parent;
      depth += 1;
    }

    return '';
  }

  private async initGitRepository(folder: string): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        child_process.execFile('git', ['init'], { cwd: folder }, (error, stdout, stderr) => {
          if (stdout && stdout.toString().trim()) {
            this.logger.debug(stdout.toString().trim());
          }
          if (stderr && stderr.toString().trim()) {
            this.logger.debug(stderr.toString().trim());
          }
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });

      vscode.window.showInformationMessage('Initialized Git repository for this project!');
    } catch (error) {
      const err = error as NodeJS.ErrnoException | undefined;
      if (err?.code === 'ENOENT') {
        this.logger.error('Failed to initialize Git repository: Git is not installed');
        const choice = await vscode.window.showErrorMessage(
          'Failed to initialize Git repository: Git is not installed. Please install Git and restart VS Code.',
          'Open Git Install Page',
        );
        if (choice === 'Open Git Install Page') {
          await vscode.env.openExternal(vscode.Uri.parse('https://git-scm.com/install/'));
        }
        return;
      }
      this.logger.error(`Failed to initialize Git repository: ${error}`);
      vscode.window.showErrorMessage(
        `Failed to initialize Git repository: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async dismissUnknownProjectPromptForProject(projectKey: string): Promise<void> {
    const dismissed = this.getDismissedUnknownProjectFolders();
    if (!dismissed.includes(projectKey)) {
      dismissed.push(projectKey);
      await vscode.workspace.getConfiguration().update('hackatime.unknownProjectPrompt.dismissedProjects', dismissed, vscode.ConfigurationTarget.Global);
    }
  }
}
