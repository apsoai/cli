import * as path from "path";
import * as fs from "fs";

const createDir = async (dirname: string): Promise<void> => {
  if (!fs.existsSync(dirname)) {
    await fs.promises.mkdir(dirname, { recursive: true });
  }
};

export const createFile = async (
  file: string,
  content: string
): Promise<void> => {
  const dirname = path.dirname(file);
  await createDir(dirname);
  await fs.promises.writeFile(file, content);
};

// Every file the CLI generates starts with this line (see templates/header.eta).
const APSO_HEADER = "Generated with Apso";

/**
 * Delete files under `dir` that carry the Apso header but are not in `keep`,
 * i.e. files left over from entities removed or renamed in .apsorc. Files
 * without the header (template seeds like .gitkeep, hand-written code) are
 * never touched. Directories emptied this way are removed too. Returns the
 * deleted paths.
 */
export const removeStaleGeneratedFiles = (
  dir: string,
  keep: Set<string>
): string[] => {
  if (!fs.existsSync(dir)) return [];
  const removed: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removed.push(...removeStaleGeneratedFiles(fullPath, keep));
      if (fs.readdirSync(fullPath).length === 0) fs.rmdirSync(fullPath);
    } else if (isStaleGeneratedFile(entry, fullPath, keep)) {
      fs.unlinkSync(fullPath);
      removed.push(fullPath);
    }
  }
  return removed;
};

const isStaleGeneratedFile = (
  entry: fs.Dirent,
  fullPath: string,
  keep: Set<string>
): boolean =>
  entry.isFile() &&
  !keep.has(fullPath) &&
  fs.readFileSync(fullPath, "utf8").includes(APSO_HEADER);

/**
 * The files that removeStaleGeneratedFiles(dir, keep) would delete, without
 * deleting them.
 */
export const findStaleGeneratedFiles = (
  dir: string,
  keep: Set<string>
): string[] => {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findStaleGeneratedFiles(fullPath, keep));
    } else if (isStaleGeneratedFile(entry, fullPath, keep)) {
      found.push(fullPath);
    }
  }
  return found;
};

// Files that tools other than Apso create next to generated code.
const IGNORED_DIRS = new Set(["__pycache__"]);
const IGNORED_FILES = new Set([".DS_Store"]);
const IGNORED_EXTENSIONS = new Set([".pyc", ".pyo"]);

/**
 * List the files under `dir` as absolute, sorted paths. Skips symbolic
 * links, `__pycache__/`, `*.pyc`, `*.pyo` and `.DS_Store`.
 */
export const listGeneratedDirFiles = (dir: string): string[] => {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name))
        found.push(...listGeneratedDirFiles(fullPath));
    } else if (
      entry.isFile() &&
      !IGNORED_FILES.has(entry.name) &&
      !IGNORED_EXTENSIONS.has(path.extname(entry.name))
    ) {
      found.push(fullPath);
    }
  }
  return found.sort();
};

/**
 * Delete a file, then each parent directory that is left empty, up to but
 * not including `stopAt`.
 */
export const removeFileAndEmptyParents = (
  file: string,
  stopAt: string
): void => {
  fs.rmSync(file, { force: true });
  let dir = path.dirname(file);
  const root = path.resolve(stopAt);
  while (
    path.resolve(dir).startsWith(root + path.sep) &&
    fs.existsSync(dir) &&
    fs.readdirSync(dir).length === 0
  ) {
    fs.rmdirSync(dir);
    dir = path.dirname(dir);
  }
};

export const createDirectoryContents = (
  templatePath: string,
  newProjectPath: string,
  apiType: string
): void => {
  const filesToCreate = fs.readdirSync(templatePath);
  const CURR_DIR = process.cwd();

  filesToCreate.forEach((file) => {
    const origFilePath = `${templatePath}/${file}`;
    // get stats about the current file
    const stats = fs.statSync(origFilePath);

    if (stats.isFile()) {
      writeFile(
        file,
        origFilePath,
        `${CURR_DIR}/${newProjectPath}`,
        stats.mode,
        apiType
      );
    } else if (stats.isDirectory()) {
      fs.mkdirSync(`${CURR_DIR}/${newProjectPath}/${file}`);
      // recursive call
      createDirectoryContents(
        `${templatePath}/${file}`,
        `${newProjectPath}/${file}`,
        apiType
      );
    }
  });
};

/* eslint-disable max-params */
const writeFile = (
  fileName: string,
  origFilePath: string,
  writePath: string,
  mode: number,
  apiType: string
) => {
  const contents = fs.readFileSync(origFilePath, "utf8");
  if (fileName.startsWith("app.module") && fileName.includes(apiType)) {
    fileName = "app.module.ts";
    const fileWritePath = `${writePath}/${fileName}`;
    fs.writeFileSync(fileWritePath, contents, "utf8");
    fs.chmodSync(fileWritePath, mode);
  } else if (!fileName.startsWith("app.module")) {
    if (fileName === ".npmignore") fileName = ".gitignore";
    const fileWritePath = `${writePath}/${fileName}`;
    fs.writeFileSync(fileWritePath, contents, "utf8");
    fs.chmodSync(fileWritePath, mode);
  }
};
