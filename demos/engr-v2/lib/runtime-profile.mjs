// Generic RuntimeProfile auto-detection & persistence for any imported multi-repo project.
// Priority: manual (never overwritten) > preset > detected from repo files > remote_only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveRuntimePreset } from './runtime-presets.mjs';

const PROD_HOST_PATTERNS = [
  /(^|\.)prod(\.|-|$)/i,
  /(^|\.)production(\.|-|$)/i,
  /(^|\.)www\./i,
  /(^|\.)api\.(?!test\.|staging\.|dev\.|local\.)/i,
  /(^|\.)app\.(?!test\.|staging\.|dev\.|local\.)/i,
];

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

export function isLikelyProdHost(hostOrUrl) {
  const raw = String(hostOrUrl || '').trim();
  if (!raw) return false;
  let host = raw;
  try {
    if (/^https?:\/\//i.test(raw)) host = new URL(raw).hostname;
    else host = raw.split('/')[0].split(':')[0];
  } catch {
    host = raw.split('/')[0].split(':')[0];
  }
  const h = host.toLowerCase();
  if (!h || h === '127.0.0.1' || h === 'localhost' || h === '::1') return false;
  if (/(^|\.)(test|staging|stage|uat|dev|qa|sandbox|pre)\./i.test(h)) return false;
  return PROD_HOST_PATTERNS.some((re) => re.test(h));
}

export function computeCapabilityFingerprint(profile) {
  const canonical = {
    envClass: profile?.envClass || 'unknown',
    surfaces: (profile?.surfaces || []).map((s) => ({
      id: s.id,
      entryUrl: s.entryUrl || '',
      startMode: s.startMode || '',
      backendDeps: [...(s.backendDeps || [])].sort(),
      versionProof: s.versionProof || null,
    })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    egressPolicy: {
      approvedOrigins: [...(profile?.egressPolicy?.approvedOrigins || [])].sort(),
      allowedHosts: [...(profile?.egressPolicy?.allowedHosts || [])].sort(),
      blockedHosts: [...(profile?.egressPolicy?.blockedHosts || [])].sort(),
      allowedModes: [...(profile?.egressPolicy?.allowedModes || [])].sort(),
      readOnlyRules: profile?.egressPolicy?.readOnlyRules || [],
    },
    credentialRefs: [...(profile?.credentialRefs || [])].sort(),
    realWriteEnabled: Boolean(profile?.realWriteEnabled),
  };
  return `sha256:${sha256Short(JSON.stringify(canonical))}`;
}

export function buildProjectCapabilityProfile(bundle) {
  const existing = bundle?.capabilityProfile && typeof bundle.capabilityProfile === 'object'
    ? bundle.capabilityProfile
    : null;
  const repos = Array.isArray(bundle?.repos) ? bundle.repos : [];
  const surfaces = [];
  const backendDeps = new Set();

  for (const r of repos) {
    const rp = r?.runtimeProfile || detectRuntimeProfile(r);
    if (!rp) continue;
    if (rp.kind === 'frontend_spa') {
      const sKey = rp.surfaceKey || sanitizeSurfaceKey(r.name);
      const remoteOrigin = rp.proxy?.remoteOrigin || '';
      surfaces.push({
        id: sKey,
        name: r.name || sKey,
        repoId: r.id,
        entryUrl: rp.proxy?.prefix || `/${sKey}`,
        remoteOrigin: remoteOrigin || null,
        startMode: rp.build ? 'local_build' : 'remote_only',
        backendDeps: rp.proxy?.remoteOrigin ? [rp.proxy.remoteOrigin] : [],
        versionProof: {
          type: 'local_build_hash',
          endpoint: '/__verify_manifest.json',
          field: 'commitSha',
        },
      });
    } else if (rp.kind === 'local_backend') {
      backendDeps.add(r.name || r.id);
    }
  }

  // Merge sandbox surfaces if present
  const sbSurfaces = Array.isArray(bundle?.sandboxConfig?.surfaces) ? bundle.sandboxConfig.surfaces : [];
  for (const s of sbSurfaces) {
    const sid = String(s.id || s.surfaceKey || '').trim();
    if (!sid) continue;
    if (!surfaces.some((x) => x.id === sid)) {
      surfaces.push({
        id: sid,
        name: s.name || sid,
        repoId: s.repoId || null,
        entryUrl: s.entryUrl || `/${sid}`,
        remoteOrigin: bundle?.sandboxConfig?.remoteUpstreamUrl || null,
        startMode: 'docker_sandbox',
        backendDeps: [...backendDeps],
        versionProof: {
          type: 'local_build_hash',
          endpoint: '/__verify_manifest.json',
          field: 'commitSha',
        },
      });
    }
  }

  const remoteUrl = bundle?.sandboxConfig?.remoteUpstreamUrl || surfaces.find((s) => s.remoteOrigin)?.remoteOrigin || '';
  const inferredEnvClass = existing?.envClass || (remoteUrl && isLikelyProdHost(remoteUrl) ? 'prod' : 'unknown');

  const defaultReadOnlyRules = [];

  // Never store plaintext credentials — only reference keys!
  const credRefs = Array.isArray(existing?.credentialRefs)
    ? existing.credentialRefs.map((x) => String(x || '').trim()).filter(Boolean)
    : (Array.isArray(bundle?.sandboxConfig?.credentialSpec)
      ? bundle.sandboxConfig.credentialSpec.map((c) => String(c.key || '').trim()).filter(Boolean)
      : []);

  const merged = {
    version: 1,
    envClass: inferredEnvClass, // 'prod' | 'staging' | 'local' | 'frontend_only' | 'no_ui' | 'unknown'
    surfaces: Array.isArray(existing?.surfaces) && existing.surfaces.length ? existing.surfaces : surfaces,
    backendDeps: Array.isArray(existing?.backendDeps) ? existing.backendDeps : [...backendDeps],
    dataSources: Array.isArray(existing?.dataSources) ? existing.dataSources : [],
    credentialRefs: credRefs,
    egressPolicy: {
      approvedOrigins: existing?.egressPolicy?.approvedOrigins || [],
      allowedHosts: Array.isArray(existing?.egressPolicy?.allowedHosts) && existing.egressPolicy.allowedHosts.length
        ? existing.egressPolicy.allowedHosts
        : [],
      blockedHosts: Array.isArray(existing?.egressPolicy?.blockedHosts) ? existing.egressPolicy.blockedHosts : [],
      // v1 hard default: real_write is NEVER enabled unless explicitly confirmed with tenant+side-effect+cleanup proofs
      allowedModes: Array.isArray(existing?.egressPolicy?.allowedModes) && existing.egressPolicy.allowedModes.length
        ? existing.egressPolicy.allowedModes.filter((m) => m !== 'real_write' || existing?.realWriteEnabled === true)
        : (inferredEnvClass === 'prod' || inferredEnvClass === 'unknown'
          ? ['mock_write']
          : ['read_only', 'mock_write']),
      readOnlyRules: Array.isArray(existing?.egressPolicy?.readOnlyRules) && existing.egressPolicy.readOnlyRules.length
        ? existing.egressPolicy.readOnlyRules
        : defaultReadOnlyRules,
    },
    realWriteEnabled: Boolean(existing?.realWriteEnabled === true
      && existing?.realWriteConfirmation?.isolatedTenant
      && existing?.realWriteConfirmation?.externalSideEffectsIsolated
      && existing?.realWriteConfirmation?.cleanupPlan),
    realWriteConfirmation: existing?.realWriteConfirmation || null,
    confirmedBy: existing?.confirmedBy || null,
    confirmedAt: existing?.confirmedAt || null,
    confirmedFingerprint: existing?.confirmedFingerprint || null,
  };

  const configFingerprint = computeCapabilityFingerprint(merged);
  const needsReconfirm = Boolean(!merged.confirmedAt || merged.confirmedFingerprint !== configFingerprint);
  return {
    ...merged,
    configFingerprint,
    needsReconfirm,
  };
}

function readJsonSafeSync(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafeSync(filePath, maxBytes = 16384) {
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8').slice(0, maxBytes);
  } catch {
    return '';
  }
}

function sanitizeSurfaceKey(repoName) {
  const s = String(repoName || 'app')
    .toLowerCase()
    .replace(/^borui[a-z]*[-_]/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'app';
}

function detectAuthProbeFromSource(repoPath, apiPrefix) {
  if (!repoPath || !fs.existsSync(repoPath)) return null;
  const sessionCandidates = [
    'src/utils/session.ts',
    'src/utils/session.js',
    'src/utils/auth.ts',
    'src/utils/auth.js',
    'src/stores/auth.ts',
  ];
  const authApiCandidates = [
    'src/api/auth.ts',
    'src/api/auth.js',
    'src/services/auth.ts',
  ];

  let tokenStorageKey = '';
  let tokenJsonPath = '';
  for (const rel of sessionCandidates) {
    const txt = readTextSafeSync(path.join(repoPath, rel));
    if (!txt) continue;
    const mSession = txt.match(/SESSION_STORAGE_KEY\s*=\s*['"`]([^'"`]+)['"`]/);
    if (mSession) {
      tokenStorageKey = mSession[1];
      if (/\.accessToken\b/.test(txt)) tokenJsonPath = 'accessToken';
      break;
    }
    const mTok = txt.match(/TOKEN_KEY\s*=\s*['"`]([^'"`]+)['"`]/);
    if (mTok) {
      tokenStorageKey = mTok[1];
      break;
    }
  }

  let authMePath = '';
  for (const rel of authApiCandidates) {
    const txt = readTextSafeSync(path.join(repoPath, rel));
    if (!txt) continue;
    if (/['"`]\/auth\/me['"`]/.test(txt)) {
      authMePath = `${apiPrefix.replace(/\/+$/, '')}/auth/me`;
      break;
    }
  }

  if (!authMePath) return null;
  return {
    path: authMePath,
    method: 'GET',
    credential: tokenStorageKey ? 'bearer' : 'cookie',
    ...(tokenStorageKey ? { tokenStorageKey } : {}),
    ...(tokenJsonPath ? { tokenJsonPath } : {}),
    successStatuses: [200],
    unauthorizedStatuses: [401, 403],
  };
}

function detectMavenFinalName(pomText) {
  const m = String(pomText || '').match(/<finalName>\s*([^<\s]+)\s*<\/finalName>/);
  return m ? `${m[1]}.jar` : '';
}

export function detectRuntimeProfile(repo) {
  if (!repo) return null;
  // Never overwrite manual user configuration
  if (repo.runtimeProfile && repo.runtimeProfile.source === 'manual' && repo.runtimeProfile.version === 1) {
    return repo.runtimeProfile;
  }

  const repoPath = String(repo.path || '');
  const baseBranch = String(repo.branch || 'master');

  // 1. Preset match (enriched with real repo files if present)
  const preset = resolveRuntimePreset(repo);
  if (preset) {
    if (preset.kind === 'frontend_spa' && repoPath && fs.existsSync(repoPath)) {
      const pkg = readJsonSafeSync(path.join(repoPath, 'package.json'));
      const scripts = pkg?.scripts || {};
      if (!scripts['type-check'] && !scripts.typecheck && preset.build?.typecheckArgv) {
        preset.build = { ...preset.build, typecheckArgv: undefined };
      }
      if (!preset.authProbe && preset.proxy?.prefix) {
        preset.authProbe = detectAuthProbeFromSource(repoPath, `${preset.proxy.prefix}/api`);
      }
    }
    return { ...preset, baseBranch };
  }

  // 2. Generic detection from repo files on disk
  if (repoPath && fs.existsSync(repoPath)) {
    const pkg = readJsonSafeSync(path.join(repoPath, 'package.json'));
    if (pkg && pkg.scripts) {
      const scripts = pkg.scripts;
      const hasBuildH5 = Boolean(scripts['build:h5']);
      const hasViteOrSpaBuild = Boolean(
        scripts.build && (
          pkg.dependencies?.vue || pkg.dependencies?.react || pkg.devDependencies?.vite
          || pkg.devDependencies?.['@vitejs/plugin-vue'] || pkg.devDependencies?.['@vitejs/plugin-react']
        ),
      );
      if (hasBuildH5 || hasViteOrSpaBuild) {
        const surfKey = sanitizeSurfaceKey(repo.name);
        const prefix = `/${surfKey}`;
        const typecheckArgv = scripts['type-check']
          ? ['npm', 'run', 'type-check']
          : (scripts.typecheck ? ['npm', 'run', 'typecheck'] : undefined);
        return {
          version: 1,
          kind: 'frontend_spa',
          source: 'detected',
          surfaceKey: surfKey,
          baseBranch,
          cwd: '.',
          build: {
            argv: ['npm', 'run', hasBuildH5 ? 'build:h5' : 'build'],
            ...(typecheckArgv ? { typecheckArgv } : {}),
            artifacts: hasBuildH5 ? ['dist/build/h5', 'dist'] : ['dist', 'build'],
            timeoutMs: 180000,
          },
          start: null,
          proxy: {
            prefix,
            stripPrefix: prefix,
            remoteOrigin: null,
          },
          authProbe: detectAuthProbeFromSource(repoPath, `${prefix}/api`),
        };
      }
    }

    const pomPath = path.join(repoPath, 'pom.xml');
    if (fs.existsSync(pomPath)) {
      const pom = readTextSafeSync(pomPath, 32768);
      const isSpringBoot = /spring-boot-maven-plugin|spring-boot-starter-web/.test(pom);
      const finalJar = detectMavenFinalName(pom);
      return {
        version: 1,
        kind: 'remote_only',
        source: 'detected',
        surfaceKey: null,
        baseBranch,
        cwd: '.',
        build: isSpringBoot ? {
          argv: ['mvn', '-q', '-Dmaven.test.skip=true', 'package'],
          artifacts: finalJar ? [`target/${finalJar}`, 'target/*.jar'] : ['target/*.jar'],
          timeoutMs: 240000,
        } : null,
        start: null,
        proxy: null,
        authProbe: null,
        reason: isSpringBoot
          ? '后端微服务需远端依赖/数据库，未配置本地启动端口与代理前缀，默认按远端服务处理'
          : 'Maven 依赖库或非可执行服务，无本地运行入口',
      };
    }
  }

  // 3. Fallback: remote_only with explicit reason (never silently skipped!)
  return {
    version: 1,
    kind: 'remote_only',
    source: 'detected',
    surfaceKey: null,
    baseBranch,
    cwd: '.',
    build: null,
    start: null,
    proxy: null,
    authProbe: null,
    reason: '未识别到可本地构建/启动的前后端运行时画像，按远端服务处理',
  };
}

export function ensureRuntimeProfiles(bundle) {
  let changed = false;
  for (const repo of (bundle?.repos || [])) {
    if (!repo) continue;
    if (repo.runtimeProfile && repo.runtimeProfile.source === 'manual' && repo.runtimeProfile.version === 1) continue;
    const detected = detectRuntimeProfile(repo);
    const prevJson = JSON.stringify(repo.runtimeProfile || null);
    const nextJson = JSON.stringify(detected || null);
    if (prevJson !== nextJson) {
      repo.runtimeProfile = detected;
      changed = true;
    }
  }
  return changed;
}
