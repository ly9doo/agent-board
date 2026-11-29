/**
 * 本机可执行文件定位：只做存在性检查，不执行任何命令，也不读取任何配置文件。
 *
 * 供两处使用：环境扫描（新机器上装了哪些 Agent、命令行是否可用）与派发技能包的依赖检查 / 脚本模板。
 * 查找顺序与 skills-installer.mjs 生成的 bash 脚本保持一致：环境变量指定 → 应用包内置 → 用户目录 → PATH 上的同名命令。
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
const isExecutableFile = (target) => {
  try {
    if (!fs.statSync(target).isFile()) return false;
    fs.accessSync(target, fs.constants.X_OK);
    return true;
  } catch { return false; }
};

/** 应用包可能装在系统级 /Applications 或用户级 ~/Applications。 */
const defaultAppRoots = (home) => ['/Applications', path.join(home, 'Applications')];

/** 在 PATH 里从前往后找可执行文件；Windows 同时试常见的可执行扩展名。相对路径的条目跳过（结果不随当前目录变化）。 */
function findOnPath(name, env, platform) {
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

const CODEX_BUNDLE_REL = ['Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'];
const ZCODE_CLI_REL = ['Contents', 'Resources', 'glm', 'zcode.cjs'];

/**
 * 建一组绑定到某个用户主目录的定位函数。自测时注入 platform / appRoots / env，结果就不依赖跑测试的那台机器装了什么。
 *
 * @param {object} [options]
 * @param {string} options.home 用户主目录
 * @param {object} [options.env] 环境变量
 * @param {string} [options.platform] 操作平台（process.platform）
 * @param {string[]} [options.appRoots] 查找应用包的目录
 */
export function createLocator({ home, env = process.env, platform = process.platform, appRoots = defaultAppRoots(home) } = {}) {
  if (!home) throw new TypeError('定位可执行文件需要用户主目录（home）');
  const roots = appRoots;

  /** 桌面应用包（macOS）：应用目录下的 <name>.app。其它系统没有应用包，一律返回 null。 */
  const macApp = (name) => (platform === 'darwin' ? roots.map((root) => path.join(root, name)).find(isDir) ?? null : null);
  /** Codex CLI：CODEX_BIN 指定的 → ChatGPT.app 内置的那份（与桌面端同一份）→ PATH 上的 codex。 */
  const codexCli = () => {
    if (env.CODEX_BIN && isExecutableFile(env.CODEX_BIN)) return { path: env.CODEX_BIN, source: 'env', ready: true };
    const bundled = roots.map((root) => path.join(root, 'ChatGPT.app', ...CODEX_BUNDLE_REL)).find(isExecutableFile) ?? null;
    if (bundled) return { path: bundled, source: 'bundle', ready: true };
    const onPath = findOnPath('codex', env, platform);
    return { path: onPath, source: onPath ? 'path' : null, ready: Boolean(onPath) };
  };

  /**
   * ZCode 桌面版内置的 CLI 入口（zcode.cjs）：AGENT_BOARD_ZCODE_APP → ZCode.app。
   * providerDir 是入口脚本依赖的模型配置目录（只记录路径，不读取内容）。
   */
  const zcodeCli = () => {
    const candidates = [
      ...(env.AGENT_BOARD_ZCODE_APP ? [{ app: env.AGENT_BOARD_ZCODE_APP, source: 'env' }] : []),
      ...roots.map((root) => ({ app: path.join(root, 'ZCode.app'), source: 'bundle' })),
    ];
    for (const { app, source } of candidates) {
      const entry = path.join(app, ...ZCODE_CLI_REL);
      if (isFile(entry)) {
        return { app, path: entry, providerDir: path.join(app, 'Contents', 'Resources', 'config', 'provider'), source, ready: true };
      }
    }
    return { app: null, path: null, providerDir: null, source: null, ready: false };
  };

  /** 运行 zcode.cjs 用的 Node：AGENT_BOARD_NODE → ~/.local/bin/node → PATH 上的 node。 */
  const node = () => {
    if (env.AGENT_BOARD_NODE && isExecutableFile(env.AGENT_BOARD_NODE)) return { path: env.AGENT_BOARD_NODE, source: 'env', ready: true };
    const preferred = path.join(home, '.local', 'bin', 'node');
    if (isExecutableFile(preferred)) return { path: preferred, source: 'home', ready: true };
    const onPath = findOnPath('node', env, platform);
    return { path: onPath, source: onPath ? 'path' : null, ready: Boolean(onPath) };
  };

  return { hasDesktopApps: platform === 'darwin', macApp, codexCli, zcodeCli, node };
}

export const locateMacApp = (name, options) => createLocator(options).macApp(name);
export const locateCodexCli = (options) => createLocator(options).codexCli();
export const locateZcodeCli = (options) => createLocator(options).zcodeCli();
export const locateNode = (options) => createLocator(options).node();
