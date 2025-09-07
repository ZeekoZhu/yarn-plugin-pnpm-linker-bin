import { LocatorHash, Plugin, Project, WindowsLinkType } from '@yarnpkg/core';
import { Filename, npath, PortablePath, ppath, xfs } from '@yarnpkg/fslib';
import cmdShim from '@zkochan/cmd-shim';

const NODE_MODULES = 'node_modules';
const DOT_BIN = '.bin';

const customDataKey = JSON.stringify({
  name: `PnpmLinker`,
  version: 3,
});

/**
 * workspace => { binName => binFilePath }
 */
type BinSymbolLinkMap = Map<PortablePath, Map<Filename, PortablePath>>;
export type PnpmCustomData = {
  locatorByPath: Map<string, string>;
  pathsByLocator: Map<LocatorHash, {
    packageLocation: string;
    dependenciesLocation: string | null;
  }>;
};

async function createBinSymlinkMap(project: Project, pnpmLinkerData: PnpmCustomData) {
  const binSymlinkMap: BinSymbolLinkMap = new Map();
  for (const workspace of project.workspaces) {
    const wsBinMap = new Map<Filename, PortablePath>();

    const allDeps = workspace.anchoredPackage.dependencies;
    for (const dep of allDeps.values()) {
      const resolution = project.storedResolutions.get(dep.descriptorHash);
      if (!resolution) {
        continue;
      }
      const pkg = project.storedPackages.get(resolution);
      if (!pkg || pkg.bin.size === 0) {
        continue;
      }
      const pkgLocation = pnpmLinkerData.pathsByLocator.get(resolution)?.packageLocation;
      if (!pkgLocation) {
        continue;
      }
      for (const [ bin, binFilePath ] of pkg.bin) {
        const storePath = ppath.join(pkgLocation as PortablePath, binFilePath);
        wsBinMap.set(bin as Filename, storePath);
      }
    }
    if (wsBinMap.size > 0) {
      binSymlinkMap.set(workspace.relativeCwd, wsBinMap);
    }

  }

  return binSymlinkMap;
}

const symlinkPromise = async (srcPath: PortablePath, dstPath: PortablePath, windowsLinkType: WindowsLinkType) => {
  // use junctions on windows if in classic mode
  if (process.platform === `win32` && windowsLinkType === WindowsLinkType.JUNCTIONS) {
    let stats;
    try {
      stats = await xfs.lstatPromise(srcPath);
    } catch {
    }

    if (!stats || stats.isDirectory()) {
      await xfs.symlinkPromise(srcPath, dstPath, `junction`);
      return;
    }
    // fall through to symlink
  }

  // use symlink if tests for junction case fail
  await xfs.symlinkPromise(ppath.relative(ppath.dirname(dstPath), srcPath), dstPath);
};

async function ensureBinSymlinks(project: Project, binSymlinkMap: BinSymbolLinkMap) {

  const windowsLinkType = project.configuration.get(`winLinkType`) as WindowsLinkType;
  for (const [ workspacePath, binMap ] of binSymlinkMap) {
    const workspaceBinDir = ppath.join(workspacePath, NODE_MODULES, DOT_BIN);
    if (await xfs.existsPromise(workspaceBinDir)) {
      await xfs.removePromise(workspaceBinDir, { recursive: true });
    }
    await xfs.mkdirPromise(workspaceBinDir);
    for (const [ binName, binPath ] of binMap) {
      const symlinkPath = ppath.join(workspaceBinDir, binName);
      if (process.platform === 'win32') {
        await cmdShim(npath.fromPortablePath(binPath), npath.fromPortablePath(symlinkPath), { createPwshFile: false });
      } else {
        await xfs.removePromise(symlinkPath);
        await symlinkPromise(binPath, symlinkPath, windowsLinkType);
        if (ppath.contains(project.cwd, await xfs.realpathPromise(binPath)) !== null) {
          await xfs.chmodPromise(binPath, 0o755);
        }
      }
    }

  }
}

const plugin: Plugin = {
  hooks: {
    afterAllInstalled: async (project: Project) => {
      if (project.configuration.get('nodeLinker') !== 'pnpm') {
        return;
      }
      const pnpmLinkerData = project.linkersCustomData.get(customDataKey) as PnpmCustomData;
      const binSymlinkMap = await createBinSymlinkMap(project, pnpmLinkerData);
      await ensureBinSymlinks(project, binSymlinkMap);
    },
  },
};

export default plugin;
