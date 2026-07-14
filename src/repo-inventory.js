const fs = require('fs/promises');
const path = require('path');

const SKIP_DIRECTORIES = new Set([
  '.git',
  '.github',
  'node_modules',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'target',
  'out',
  'coverage',
  '.idea',
  '.vscode',
]);

const LANGUAGE_BY_EXTENSION = {
  '.c': 'C',
  '.cc': 'C++',
  '.cpp': 'C++',
  '.cs': 'C#',
  '.css': 'CSS',
  '.dart': 'Dart',
  '.go': 'Go',
  '.groovy': 'Groovy',
  '.h': 'C/C++ Header',
  '.hpp': 'C/C++ Header',
  '.html': 'HTML',
  '.java': 'Java',
  '.js': 'JavaScript',
  '.json': 'JSON',
  '.jsx': 'JavaScript',
  '.kt': 'Kotlin',
  '.kts': 'Kotlin',
  '.lua': 'Lua',
  '.m': 'Objective-C',
  '.mm': 'Objective-C++',
  '.php': 'PHP',
  '.pl': 'Perl',
  '.py': 'Python',
  '.r': 'R',
  '.rb': 'Ruby',
  '.rs': 'Rust',
  '.scala': 'Scala',
  '.scss': 'SCSS',
  '.sh': 'Shell',
  '.sql': 'SQL',
  '.swift': 'Swift',
  '.tf': 'Terraform',
  '.toml': 'TOML',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.vb': 'VB.NET',
  '.xml': 'XML',
  '.yaml': 'YAML',
  '.yml': 'YAML',
};

const LANGUAGE_BY_BASENAME = {
  dockerfile: 'Dockerfile',
  jenkinsfile: 'Jenkinsfile',
  makefile: 'Makefile',
};

const PACKAGE_MANAGER_MARKERS = [
  { match: (basename) => basename === 'package.json' || basename === 'package-lock.json', manager: 'npm' },
  { match: (basename) => basename === 'yarn.lock', manager: 'yarn' },
  { match: (basename) => basename === 'pnpm-lock.yaml', manager: 'pnpm' },
  { match: (basename) => basename === 'pom.xml', manager: 'maven' },
  { match: (basename) => basename === 'build.gradle' || basename === 'build.gradle.kts', manager: 'gradle' },
  { match: (basename) => basename === 'settings.gradle' || basename === 'settings.gradle.kts', manager: 'gradle' },
  { match: (basename) => basename === 'build.sbt', manager: 'sbt' },
  { match: (basename) => basename === 'requirements.txt', manager: 'pip' },
  { match: (basename) => basename === 'pipfile' || basename === 'pipfile.lock', manager: 'pipenv' },
  { match: (basename) => basename === 'poetry.lock', manager: 'poetry' },
  { match: (basename) => basename === 'pyproject.toml', manager: 'python-pyproject' },
  { match: (basename) => basename === 'go.mod', manager: 'go-modules' },
  { match: (basename) => basename === 'cargo.toml', manager: 'cargo' },
  { match: (basename) => basename === 'gemfile' || basename === 'gemfile.lock', manager: 'bundler' },
  { match: (basename) => basename === 'composer.json', manager: 'composer' },
  { match: (basename) => basename === 'nuget.config' || basename === 'packages.config', manager: 'nuget' },
  { match: (basename) => basename === 'package.swift', manager: 'swift-package-manager' },
  { match: (basename) => basename === 'mix.exs', manager: 'mix' },
  { match: (basename) => basename === 'pubspec.yaml', manager: 'pub' },
  { match: (_basename, extension) => extension === '.csproj' || extension === '.fsproj' || extension === '.vbproj', manager: 'nuget/msbuild' },
];

const NON_GITHUB_BUILD_DEFINITIONS = [
  { type: 'Jenkins', match: ({ basename }) => basename === 'jenkinsfile' },
  { type: 'GitLab CI', match: ({ basename }) => basename === '.gitlab-ci.yml' },
  { type: 'Azure Pipelines', match: ({ basename }) => basename === 'azure-pipelines.yml' || basename === 'azure-pipelines.yaml' },
  { type: 'Bitbucket Pipelines', match: ({ basename }) => basename === 'bitbucket-pipelines.yml' },
  { type: 'CircleCI', match: ({ relPath }) => relPath.endsWith('.circleci/config.yml') || relPath.endsWith('.circleci/config.yaml') },
  { type: 'Buildkite', match: ({ relPath }) => relPath.endsWith('.buildkite/pipeline.yml') || relPath.endsWith('.buildkite/pipeline.yaml') },
  { type: 'Travis CI', match: ({ basename }) => basename === '.travis.yml' },
  { type: 'TeamCity', match: ({ relPath }) => relPath.endsWith('.teamcity/settings.kts') },
];

function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/');
}

function getLanguageForFile(filePath) {
  const basename = path.basename(filePath).toLowerCase();
  const extension = path.extname(basename);
  return LANGUAGE_BY_BASENAME[basename] || LANGUAGE_BY_EXTENSION[extension] || null;
}

function maybeDetectPackageManager({ basename, extension, packageManagers }) {
  for (const marker of PACKAGE_MANAGER_MARKERS) {
    if (marker.match(basename, extension)) {
      packageManagers.add(marker.manager);
    }
  }
}

function maybeDetectBuildDefinition({ relPath, basename, foundBuildDefinitions }) {
  for (const signature of NON_GITHUB_BUILD_DEFINITIONS) {
    if (signature.match({ relPath, basename })) {
      foundBuildDefinitions.push({
        type: signature.type,
        path: relPath,
      });
    }
  }
}

async function inventoryRepository(rootPath) {
  const languageBytes = {};
  const packageManagers = new Set();
  const foundBuildDefinitions = [];
  const buildDefinitionDedupe = new Set();
  const filesToVisit = [rootPath];
  let scannedFileCount = 0;

  while (filesToVisit.length > 0) {
    const currentPath = filesToVisit.pop();
    const directoryEntries = await fs.readdir(currentPath, { withFileTypes: true });

    for (const entry of directoryEntries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const absolutePath = path.join(currentPath, entry.name);
      const relativePath = toPosix(path.relative(rootPath, absolutePath));
      const basename = entry.name.toLowerCase();

      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(basename)) {
          continue;
        }
        filesToVisit.push(absolutePath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      scannedFileCount += 1;
      const extension = path.extname(basename);
      maybeDetectPackageManager({ basename, extension, packageManagers });

      maybeDetectBuildDefinition({
        relPath: relativePath,
        basename,
        foundBuildDefinitions,
      });

      const language = getLanguageForFile(absolutePath);
      if (!language) {
        continue;
      }

      const { size } = await fs.stat(absolutePath);
      languageBytes[language] = (languageBytes[language] || 0) + size;
    }
  }

  const sortedLanguageEntries = Object.entries(languageBytes).sort((a, b) => b[1] - a[1]);
  const sortedLanguages = Object.fromEntries(sortedLanguageEntries);

  const dedupedBuildDefinitions = foundBuildDefinitions
    .filter((definition) => {
      const key = `${definition.type}:${definition.path}`;
      if (buildDefinitionDedupe.has(key)) {
        return false;
      }
      buildDefinitionDedupe.add(key);
      return true;
    })
    .sort((a, b) => {
      if (a.type === b.type) {
        return a.path.localeCompare(b.path);
      }
      return a.type.localeCompare(b.type);
    });

  return {
    languageBytes: sortedLanguages,
    packageManagers: Array.from(packageManagers).sort((a, b) => a.localeCompare(b)),
    nonGithubBuildDefinitions: dedupedBuildDefinitions,
    scannedFileCount,
  };
}

module.exports = {
  inventoryRepository,
};
