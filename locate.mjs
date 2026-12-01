/**
 * 本机可执行文件定位：只做存在性检查，不执行任何命令，也不读取任何配置文件。
 *
 * 供两处使用：环境扫描（新机器上装了哪些 Agent、命令行是否可用）与派发技能包的依赖检查 / 脚本模板。
 * 查找顺序与 skills-installer.mjs 生成的派发脚本保持一致：环境变量指定 → 应用包内置 → 用户目录 → PATH 上的同名命令
 * （Gemini 桌面版只在 macOS 的应用包里找内置的 agy，不查 PATH）；
 * Windows 上 Codex 在 PATH 之后还补查常见安装位置。
 * 所有路径都由传入的用户主目录拼出来，文件里不写死任何一台机器的路径。
 */
import fs from 'node:fs';
import path from 'node:path';

const isFile = (target) => {
  try { return fs.statSync(target).isFile(); } catch { return false; }
};
const isDir = (target) => {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
};

/** Windows 上没有可执行位（accessSync 的 X_OK 在那里只等于「文件存在」），按「是文件 + 可执行扩展名」判断。 */
const WINDOWS_EXEC_EXTS = Object.freeze(['.exe', '.cmd', '.bat']);

const isExecutableFile = (target, platform) => {
  try {
    if (!fs.statSync(target).isFile()) return false;
    if (platform === 'win32') return WINDOWS_EXEC_EXTS.includes(path.extname(target).toLowerCase());
    fs.accessSync(target, fs.constants.X_OK);
    return true;
  } catch { return false; }
};

/** 应用包可能装在系统级 /Applications 或用户级 ~/Applications（macOS）。 */
const defaultAppRoots = (home) => ['/Applications', path.join(home, 'Applications')];

/** Windows 上 ZCode 桌面版的常见安装位置（安装根目录，含 resources\ 的那一层）：当前用户级（安装器的默认位置）与系统级。 */
const defaultWindowsAppDirs = (env) => [
  env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'ZCode') : null,
  env.ProgramFiles ? path.join(env.ProgramFiles, 'ZCode') : null,
].filter(Boolean);

/** Windows 上 Codex CLI 的常见安装位置（不在 PATH 里时补查）：npm 全局目录、WinGet 的 Links 目录。 */
const defaultWindowsCodexDirs = (env) => [
  env.APPDATA ? path.join(env.APPDATA, 'npm') : null,
  env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links') : null,
].filter(Boolean);

/** Windows 上 Antigravity 桌面版的常见安装位置（与 ZCode 同在 Programs 下）：当前用户级与系统级。 */
const defaultWindowsAntigravityDirs = (env) => [
  env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'Antigravity') : null,
  env.ProgramFiles ? path.join(env.ProgramFiles, 'Antigravity') : null,
].filter(Boolean);

/** 在 PATH 里从前往后找可执行文件；Windows 同时试常见的可执行扩展名。相对路径的条目跳过（结果不随当前目录变化）。 */
function findOnPath(name, env, platform) {
  const exts = platform === 'win32' ? WINDOWS_EXEC_EXTS : [''];
  for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/** 在几个固定目录里按扩展名顺序找，返回第一个存在的可执行文件。 */
function findInDirs(dirs, name, platform) {
  const exts = platform === 'win32' ? WINDOWS_EXEC_EXTS : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

const CODEX_BUNDLE_REL = ['Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'];
const ZCODE_CLI_REL = ['Contents', 'Resources', 'glm', 'zcode.cjs'];
const ZCODE_PROVIDER_REL = ['Contents', 'Resources', 'config', 'provider'];
/** Windows 的 ZCode 桌面版没有应用包：安装根目录下的 resources\ 与 macOS 应用包里的 Contents/Resources 一一对应。 */
const ZCODE_WIN_CLI_REL = ['resources', 'glm', 'zcode.cjs'];
const ZCODE_WIN_PROVIDER_REL = ['resources', 'config', 'provider'];
/** Antigravity 的程序文件（模型目录从它里面取显示名）：macOS 在应用包里，Windows 在安装根目录的 resources\bin 下。 */
const ANTIGRAVITY_SERVER_REL = ['Contents', 'Resources', 'bin', 'language_server'];
/** Gemini 桌面版内置的命令行入口 agy（仅 macOS）：原生会话派发（ACP）与 MCP 注册都通过它。 */
const GEMINI_CLI_REL = ['Contents', 'Helpers', 'agy'];
const ANTIGRAVITY_WIN_SERVER_REL = ['resources', 'bin', 'language_server.exe'];

/**
 * 建一组绑定到某个用户主目录的定位函数。自测时注入 platform / appRoots / env，结果就不依赖跑测试的那台机器装了什么。
 *
 * @param {object} [options]
 * @param {string} options.home 用户主目录
 * @param {object} [options.env] 环境变量
 * @param {string} [options.platform] 操作平台（process.platform）
 * @param {string[]} [options.appRoots] 查找应用包的目录（macOS）
 * @param {string[]} [options.windowsAppDirs] 查找 ZCode 安装根目录的目录（Windows）
 * @param {string[]} [options.windowsCodexDirs] PATH 之外补查 Codex CLI 的目录（Windows）
 * @param {string[]} [options.windowsAntigravityDirs] 查找 Antigravity 安装根目录的目录（Windows）
 */
export function createLocator({
  home, env = process.env, platform = process.platform, appRoots = defaultAppRoots(home),
  windowsAppDirs = defaultWindowsAppDirs(env), windowsCodexDirs = defaultWindowsCodexDirs(env), windowsAntigravityDirs = defaultWindowsAntigravityDirs(env),
} = {}) {
  if (!home) throw new TypeError('定位可执行文件需要用户主目录（home）');
  const roots = appRoots;
  const isWin = platform === 'win32';

  /** 桌面应用包（macOS）：应用目录下的 <name>.app。其它系统没有应用包，一律返回 null。 */
  const macApp = (name) => (platform === 'darwin' ? roots.map((root) => path.join(root, name)).find(isDir) ?? null : null);

  /** Antigravity 的程序文件 language_server：只记录路径（模型目录从它里面读显示名），绝不执行。没有桌面应用的系统返回 null。 */
  const antigravityServer = () => {
    if (platform === 'darwin') {
      const app = macApp('Antigravity.app');
      return app ? path.join(app, ...ANTIGRAVITY_SERVER_REL) : null;
    }
    if (isWin) return windowsAntigravityDirs.map((dir) => path.join(dir, ...ANTIGRAVITY_WIN_SERVER_REL)).find(isFile) ?? null;
    return null;
  };
  /**
   * Gemini 桌面版内置的命令行 agy：AGENT_BOARD_GEMINI_APP → 应用目录里的 Gemini.app（仅 macOS）。
   * 不去 PATH 上找：同名命令可能是不带桌面端会话的其它版本，不能当作 Gemini 桌面端的入口；Windows / Linux 没有可验证的安装布局，一律未就绪。
   */
  const geminiCli = () => {
    if (platform !== 'darwin') return { app: null, path: null, source: null, ready: false };
    const candidates = [
      ...(env.AGENT_BOARD_GEMINI_APP ? [{ app: env.AGENT_BOARD_GEMINI_APP, source: 'env' }] : []),
      ...roots.map((root) => ({ app: path.join(root, 'Gemini.app'), source: 'bundle' })),
    ];
    for (const { app, source } of candidates) {
      const entry = path.join(app, ...GEMINI_CLI_REL);
      if (isExecutableFile(entry, platform)) return { app, path: entry, source, ready: true };
    }
    return { app: null, path: null, source: null, ready: false };
  };

  /** Codex CLI：CODEX_BIN 指定的 → ChatGPT.app 内置的那份（与桌面端同一份，仅 macOS）→ PATH 上的 codex → Windows 上的常见安装位置。 */
  const codexCli = () => {
    if (env.CODEX_BIN && isExecutableFile(env.CODEX_BIN, platform)) return { path: env.CODEX_BIN, source: 'env', ready: true };
    const bundled = roots.map((root) => path.join(root, 'ChatGPT.app', ...CODEX_BUNDLE_REL)).find((target) => isExecutableFile(target, platform)) ?? null;
    if (bundled) return { path: bundled, source: 'bundle', ready: true };
    const onPath = findOnPath('codex', env, platform);
    if (onPath) return { path: onPath, source: 'path', ready: true };
    const installed = isWin ? findInDirs(windowsCodexDirs, 'codex', platform) : null;
    return installed ? { path: installed, source: 'installed', ready: true } : { path: null, source: null, ready: false };
  };

  /**
   * ZCode 桌面版内置的 CLI 入口（zcode.cjs）：AGENT_BOARD_ZCODE_APP → 应用目录。
   * macOS 是 ZCode.app（/Applications、~/Applications）；Windows 是安装根目录（含 resources\ 的那一层，默认在
   * %LOCALAPPDATA%\Programs 与 %ProgramFiles% 下找），两个平台的环境变量都指向这个「应用目录」。
   * providerDir 是入口脚本依赖的内置提供方模板目录（只记录路径，不读取内容）。
   */
  const zcodeCli = () => {
    const [cliRel, providerRel] = isWin ? [ZCODE_WIN_CLI_REL, ZCODE_WIN_PROVIDER_REL] : [ZCODE_CLI_REL, ZCODE_PROVIDER_REL];
    const candidates = [
      ...(env.AGENT_BOARD_ZCODE_APP ? [{ app: env.AGENT_BOARD_ZCODE_APP, source: 'env' }] : []),
      ...(isWin ? windowsAppDirs.map((app) => ({ app, source: 'bundle' })) : roots.map((root) => ({ app: path.join(root, 'ZCode.app'), source: 'bundle' }))),
    ];
    for (const { app, source } of candidates) {
      const entry = path.join(app, ...cliRel);
      if (isFile(entry)) {
        return { app, path: entry, providerDir: path.join(app, ...providerRel), source, ready: true };
      }
    }
    return { app: null, path: null, providerDir: null, source: null, ready: false };
  };

  /** 运行 zcode.cjs 用的 Node：AGENT_BOARD_NODE → ~/.local/bin/node → PATH 上的 node。 */
  const node = () => {
    if (env.AGENT_BOARD_NODE && isExecutableFile(env.AGENT_BOARD_NODE, platform)) return { path: env.AGENT_BOARD_NODE, source: 'env', ready: true };
    const preferred = path.join(home, '.local', 'bin', 'node');
    if (isExecutableFile(preferred, platform)) return { path: preferred, source: 'home', ready: true };
    const onPath = findOnPath('node', env, platform);
    return { path: onPath, source: onPath ? 'path' : null, ready: Boolean(onPath) };
  };

  // hasDesktopApps：只有 macOS 有应用包；hasBundledServer：有应用包或 Windows 安装目录的平台上，能找到 Antigravity 的程序文件
  return { platform, hasDesktopApps: platform === 'darwin', hasBundledServer: platform === 'darwin' || isWin, macApp, antigravityServer, geminiCli, codexCli, zcodeCli, node };
}

/**
 * 找不到命令行时的提示：按这个平台的查找顺序写明装在哪、用哪个环境变量指定。只是文字，不做任何检查；供向导与面板显示。
 */
export function cliLookupHelp(agent, platform = process.platform) {
  if (agent === 'codex') {
    return platform === 'win32'
      ? '让看板找到 Codex 命令行：安装独立版 Codex CLI（npm 全局安装在 %APPDATA%\\npm，WinGet 安装在 %LOCALAPPDATA%\\Microsoft\\WinGet\\Links，也可以直接加入 PATH），或把环境变量 CODEX_BIN 设成 codex 可执行文件（.exe / .cmd / .bat）的完整路径；设置后重启看板'
      : '让看板找到 Codex 命令行：安装 Codex CLI 或 ChatGPT 桌面版，或把环境变量 CODEX_BIN 设成 codex 可执行文件的完整路径；设置后重启看板';
  }
  if (agent === 'zcode') {
    return platform === 'win32'
      ? '让看板找到 ZCode 命令行：安装 ZCode 桌面版（默认装在 %LOCALAPPDATA%\\Programs\\ZCode），或把环境变量 AGENT_BOARD_ZCODE_APP 设成安装根目录（含 resources\\ 的那一层）；设置后重启看板'
      : '让看板找到 ZCode 命令行：安装 ZCode 桌面版（/Applications 或 ~/Applications 下的 ZCode.app），或把环境变量 AGENT_BOARD_ZCODE_APP 设成 ZCode.app 的路径；设置后重启看板';
  }
  if (agent === 'gemini') {
    return platform === 'darwin'
      ? '让看板找到 Gemini 命令行：安装 Gemini 桌面版（/Applications 或 ~/Applications 下的 Gemini.app，命令行在其 Contents/Helpers/agy），或把环境变量 AGENT_BOARD_GEMINI_APP 设成 Gemini.app 的路径；设置后重启看板'
      : 'Gemini 桌面版与它内置的命令行目前只在 macOS 上能被看板定位，Windows / Linux 暂不支持；需要派发给 Gemini 时请换用 macOS，或把这一步改由主 Agent 自己执行';
  }
  return null;
}

export const locateMacApp = (name, options) => createLocator(options).macApp(name);
export const locateGeminiCli = (options) => createLocator(options).geminiCli();
export const locateCodexCli = (options) => createLocator(options).codexCli();
export const locateZcodeCli = (options) => createLocator(options).zcodeCli();
export const locateNode = (options) => createLocator(options).node();
